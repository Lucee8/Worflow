/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import { normalizeLoginId, toInternalStaffAuthEmail } from './loginIdUtils.js';
import {
  buildStaffCustomClaims,
  checkRateLimit,
  clearRateLimit,
  computeNextRateLimitRecord,
  hasMatchingStaffCustomClaims,
  hashRateLimitKey,
  mergeStaffCustomClaims,
  normalizeClientIp,
  RateLimitRecord,
  RateLimitStore,
  recordFailedAttempt,
  resolveCustomRoleIdFromUserData,
  verifyPasswordScrypt,
} from './passwordCredentials.js';
import type {
  StaffPasswordAuthUserRecord,
  StaffPasswordFirestoreLike,
} from './setStaffLoginPassword.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const GENERIC_AUTH_ERROR = 'Invalid User ID or password.';

export type LoginAuthErrorCode =
  | 'invalid-argument'
  | 'unauthenticated'
  | 'permission-denied'
  | 'failed-precondition'
  | 'resource-exhausted'
  | 'internal';

export class ServerLoginAuthError extends Error {
  public readonly code: LoginAuthErrorCode;
  constructor(code: LoginAuthErrorCode, message: string) {
    super(message);
    this.name = 'ServerLoginAuthError';
    this.code = code;
  }
}

export interface LoginAuthAdminLike {
  getUser(uid: string): Promise<StaffPasswordAuthUserRecord>;
  getUserByEmail(email: string): Promise<StaffPasswordAuthUserRecord>;
  createCustomToken(uid: string, developerClaims?: Record<string, unknown>): Promise<string>;
  setCustomUserClaims?(uid: string, claims: Record<string, unknown> | null): Promise<void>;
}

export interface AuthenticateWithLoginIdDeps {
  db: StaffPasswordFirestoreLike;
  auth: LoginAuthAdminLike;
  clientIp?: string | null;
  serverTimestamp?: () => unknown;
  nowMs?: () => number;
}

export interface AuthenticateWithLoginIdResult {
  ok: true;
  customToken: string;
  uid: string;
  userId: string;
  mustChangePassword: boolean;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeRole(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
}

function normalizeStatus(data: Record<string, unknown>): string {
  if (typeof data.status === 'string' && data.status.trim()) {
    return data.status.trim().toUpperCase();
  }
  return data.is_active !== false ? 'ACTIVE' : 'INACTIVE';
}

function isUserNotFoundAuthError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return code === 'auth/user-not-found' || msg.includes('auth/user-not-found');
}

function createFirestoreRateLimitStore(db: StaffPasswordFirestoreLike): RateLimitStore {
  return {
    async get(key: string): Promise<RateLimitRecord | null> {
      const snap = await db.doc(`authRateLimits/${key}`).get();
      if (!snap.exists) return null;
      return (snap.data() || null) as unknown as RateLimitRecord | null;
    },
    async set(key: string, value: RateLimitRecord): Promise<void> {
      await db.doc(`authRateLimits/${key}`).set({ ...value });
    },
    async delete(key: string): Promise<void> {
      const ref = db.doc(`authRateLimits/${key}`);
      if (typeof ref.delete === 'function') {
        await ref.delete().catch(() => {});
      }
    },
  };
}

async function recordLoginAudit(
  deps: Pick<AuthenticateWithLoginIdDeps, 'db' | 'nowMs' | 'serverTimestamp'>,
  entry: {
    eventType: 'LOGIN_DENIED' | 'LOGIN_SUCCESS';
    userId?: string;
    userEmail?: string;
    userRole?: string;
    details: string;
  }
): Promise<void> {
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const auditId = `audit_${Date.now()}_${randomBytes(5).toString('hex')}`;
  await deps.db.doc(`auditLogs/${auditId}`).set({
    id: auditId,
    event_type: entry.eventType,
    ...(entry.userId ? { user_id: entry.userId.slice(0, 128) } : {}),
    ...(entry.userEmail ? { user_email: entry.userEmail.slice(0, 180) } : {}),
    ...(entry.userRole ? { user_role: entry.userRole.slice(0, 64) } : {}),
    details: entry.details.slice(0, 1000),
    timestamp: nowIso,
    ...(deps.serverTimestamp ? { created_at_server: deps.serverTimestamp() } : {}),
  });
}

async function recordFailureRateLimits(
  db: StaffPasswordFirestoreLike,
  store: RateLimitStore,
  loginIdKey: string,
  ipKey: string | null,
  nowMs: number
): Promise<void> {
  const incrementBucket = async (bucket: 'login_id' | 'ip', key: string): Promise<void> => {
    if (typeof db.runTransaction === 'function') {
      const ref = db.doc(`authRateLimits/${key}`);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const existing = snap.exists ? ((snap.data() || null) as unknown as RateLimitRecord | null) : null;
        const next = computeNextRateLimitRecord(bucket, existing, nowMs);
        tx.set(ref, { ...next });
      });
      return;
    }
    await recordFailedAttempt(store, bucket, key, nowMs);
  };

  await incrementBucket('login_id', loginIdKey);
  if (ipKey) {
    await incrementBucket('ip', ipKey);
  }
}

async function resolveUserRecordByLoginId(
  db: StaffPasswordFirestoreLike,
  normalizedInput: string
): Promise<{ userId: string; data: Record<string, unknown> } | null> {
  // 1. Primary lookup: privacy-preserving hashed Login ID index (/userLoginIds/{sha256(loginId)})
  const loginHash = sha256Hex(normalizedInput);
  const indexSnap = await db.doc(`userLoginIds/${loginHash}`).get();
  if (indexSnap.exists) {
    const indexData = indexSnap.data() || {};
    const indexNorm = normalizeLoginId(indexData.login_id_normalized);
    if (indexNorm && indexNorm !== normalizedInput) {
      return null;
    }
    const mappedUserId = typeof indexData.userId === 'string' ? indexData.userId.trim() : '';
    if (mappedUserId && VALID_DOC_ID_RE.test(mappedUserId)) {
      const userSnap = await db.doc(`users/${mappedUserId}`).get();
      if (userSnap.exists) {
        return { userId: userSnap.id, data: userSnap.data() || {} };
      }
    }
  }

  // 2. Secondary lookup: /users query by login_id_normalized (safe duplicate detection)
  const byLoginIdSnap = await db
    .collection('users')
    .where('login_id_normalized', '==', normalizedInput)
    .limit(2)
    .get();
  if (!byLoginIdSnap.empty) {
    if (byLoginIdSnap.docs.length > 1) {
      throw new ServerLoginAuthError(
        'failed-precondition',
        'Duplicate Login ID configuration detected. Contact your Super Admin.'
      );
    }
    const docSnap = byLoginIdSnap.docs[0];
    return { userId: docSnap.id, data: docSnap.data() || {} };
  }

  // 3. Legacy migration fallback ONLY for users without an assigned login_id yet
  const candidateEmails = normalizedInput.includes('@')
    ? [normalizedInput]
    : [toInternalStaffAuthEmail(normalizedInput)];

  for (const candidateEmail of candidateEmails) {
    const byEmailSnap = await db
      .collection('users')
      .where('email', '==', candidateEmail)
      .limit(2)
      .get();
    if (!byEmailSnap.empty) {
      const docSnap = byEmailSnap.docs[0];
      const data = docSnap.data() || {};
      const existingAssignedLoginId = normalizeLoginId(data.login_id_normalized || data.login_id);
      if (!existingAssignedLoginId || existingAssignedLoginId === normalizedInput) {
        return { userId: docSnap.id, data };
      }
    }
  }

  return null;
}

/**
 * Authenticates staff using normalized User ID + password verified strictly against
 * server-only versioned scrypt credentials in `/userCredentials/{userId}`.
 *
 * - Enforces brute-force protection via server-only `/authRateLimits/{sha256Key}`.
 * - Uses generic error messages for invalid User ID / password to avoid account enumeration.
 * - Preserves existing Firebase Auth UIDs and synchronizes custom claims.
 * - Mints a Firebase Custom Token carrying staff claims (`bhisezStaff`, `staffActive`,
 *   `staffRole`, `staffUserId`, `authMethod: 'uid_password'`).
 */
export async function executeAuthenticateWithLoginId(
  rawData: { loginId?: unknown; password?: unknown } | null | undefined,
  deps: AuthenticateWithLoginIdDeps
): Promise<AuthenticateWithLoginIdResult> {
  const normalizedInput = normalizeLoginId(rawData?.loginId);
  const password = typeof rawData?.password === 'string' ? rawData.password : '';

  if (!normalizedInput || normalizedInput.length < 2 || normalizedInput.length > 180) {
    throw new ServerLoginAuthError('invalid-argument', 'Please enter your assigned User ID.');
  }
  if (!password || password.length > 128) {
    throw new ServerLoginAuthError('invalid-argument', 'Please enter your password.');
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const rlStore = createFirestoreRateLimitStore(deps.db);
  const loginIdKey = hashRateLimitKey('login_id', normalizedInput);
  const normalizedIp = normalizeClientIp(deps.clientIp);
  const ipKey = normalizedIp ? hashRateLimitKey('ip', normalizedIp) : null;

  const loginRl = await checkRateLimit(rlStore, loginIdKey, nowMs);
  if (!loginRl.allowed) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      details: 'Login blocked temporarily due to repeated failed attempts (login_id rate limit).',
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'resource-exhausted',
      'Too many unsuccessful login attempts. Please wait a few minutes before trying again.'
    );
  }
  if (ipKey) {
    const ipRl = await checkRateLimit(rlStore, ipKey, nowMs);
    if (!ipRl.allowed) {
      await recordLoginAudit(deps, {
        eventType: 'LOGIN_DENIED',
        details: 'Login blocked temporarily due to repeated failed attempts (ip rate limit).',
      }).catch(() => {});
      throw new ServerLoginAuthError(
        'resource-exhausted',
        'Too many unsuccessful login attempts. Please wait a few minutes before trying again.'
      );
    }
  }

  const resolved = await resolveUserRecordByLoginId(deps.db, normalizedInput);
  if (!resolved) {
    await recordFailureRateLimits(deps.db, rlStore, loginIdKey, ipKey, nowMs);
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      details: 'Login failed for unrecognized User ID.',
    }).catch(() => {});
    throw new ServerLoginAuthError('unauthenticated', GENERIC_AUTH_ERROR);
  }

  const { userId, data: userData } = resolved;
  const userStatus = normalizeStatus(userData);
  const userRole = normalizeRole(userData.role) || 'staff';
  const storedAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
  const storedEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';

  // Verify password against server-only versioned scrypt credential in /userCredentials/{userId}
  const credSnap = await deps.db.doc(`userCredentials/${userId}`).get();
  if (!credSnap.exists) {
    await recordFailureRateLimits(deps.db, rlStore, loginIdKey, ipKey, nowMs);
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userRole,
      details: 'Login failed: no server credential configured for User ID.',
    }).catch(() => {});
    throw new ServerLoginAuthError('unauthenticated', GENERIC_AUTH_ERROR);
  }

  const credData = credSnap.data() || {};
  const passwordValid = await verifyPasswordScrypt(password, credData);
  if (!passwordValid) {
    await recordFailureRateLimits(deps.db, rlStore, loginIdKey, ipKey, nowMs);
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || undefined,
      userRole,
      details: 'Invalid password attempt for User ID.',
    }).catch(() => {});
    throw new ServerLoginAuthError('unauthenticated', GENERIC_AUTH_ERROR);
  }

  // Enforce active account status & activation state AFTER password verification
  if (
    userData.deleted === true ||
    userData.is_deleted === true ||
    userStatus !== 'ACTIVE' ||
    userData.is_active === false
  ) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || undefined,
      userRole,
      details: `Login rejected: staff status is ${userData.deleted === true || userData.is_deleted === true ? 'DELETED' : userStatus}.`,
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'permission-denied',
      'Access denied: Your account is currently inactive. Contact an Administrator.'
    );
  }

  const activationStatus =
    typeof userData.activation_status === 'string'
      ? userData.activation_status.trim().toUpperCase()
      : '';
  if (activationStatus === 'PENDING_ACTIVATION') {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || undefined,
      userRole,
      details: 'Login rejected: account activation is pending.',
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'permission-denied',
      'Access denied: Your account activation is pending. Contact an Administrator.'
    );
  }

  // Resolve authoritative Firebase Auth account preserving existing UID
  let authUser: StaffPasswordAuthUserRecord | null = null;
  if (storedAuthUid && VALID_DOC_ID_RE.test(storedAuthUid)) {
    try {
      authUser = await deps.auth.getUser(storedAuthUid);
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }
  if (!authUser && storedEmail) {
    try {
      authUser = await deps.auth.getUserByEmail(storedEmail);
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  if (!authUser) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userRole,
      details: 'Login rejected: linked authentication identity not found.',
    }).catch(() => {});
    throw new ServerLoginAuthError('unauthenticated', GENERIC_AUTH_ERROR);
  }

  if (authUser.disabled) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || authUser.email,
      userRole,
      details: 'Login rejected: authentication account is disabled.',
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'permission-denied',
      'Access denied: Your account has been disabled. Contact an Administrator.'
    );
  }

  const mapRef = deps.db.doc(`userAuthMap/${authUser.uid}`);
  const mapSnap = await mapRef.get();
  if (mapSnap.exists) {
    const mapData = mapSnap.data() || {};
    const mapStatus = String(mapData.status || 'ACTIVE').toUpperCase();
    const mapUserId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
    const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';

    if (mapStatus !== 'ACTIVE' || (mapUserId && mapUserId !== userId) || (mapAuthUid && mapAuthUid !== authUser.uid)) {
      await recordLoginAudit(deps, {
        eventType: 'LOGIN_DENIED',
        userId,
        userEmail: storedEmail || authUser.email,
        userRole,
        details: 'Login rejected: userAuthMap status or UID binding invalid.',
      }).catch(() => {});
      throw new ServerLoginAuthError(
        'permission-denied',
        'Access denied: Your account mapping is inactive or invalid. Contact an Administrator.'
      );
    }
  }

  const nowIso = new Date(nowMs).toISOString();

  // Preserve existing UID & synchronize users.auth_uid only if missing
  if (!storedAuthUid || storedAuthUid !== authUser.uid) {
    await deps.db.doc(`users/${userId}`).update({
      auth_uid: authUser.uid,
    });
  }

  const assignedLoginId =
    typeof userData.login_id === 'string' && userData.login_id.trim()
      ? userData.login_id.trim()
      : normalizeLoginId(userData.login_id_normalized) || undefined;

  // Authoritative RBAC resolution: /userRoleAssignments/{userId} takes precedence over stale profile fields
  let effectiveRole = userRole;
  let customRoleId = resolveCustomRoleIdFromUserData(userData);
  const assignmentSnap = await deps.db.doc(`userRoleAssignments/${userId}`).get();
  if (assignmentSnap?.exists) {
    const assignedRole = normalizeRole(assignmentSnap.data()?.roleId);
    if (assignedRole) {
      effectiveRole = assignedRole;
      customRoleId = resolveCustomRoleIdFromUserData({ role: assignedRole });
    }
  }

  await mapRef.set(
    {
      auth_uid: authUser.uid,
      userId,
      email: storedEmail || (authUser.email || '').trim().toLowerCase(),
      ...(assignedLoginId ? { login_id: assignedLoginId } : {}),
      name:
        (typeof userData.name === 'string' && userData.name.trim()) ||
        assignedLoginId ||
        'Staff User',
      role: effectiveRole,
      custom_role_id: customRoleId ?? '',
      status: userStatus,
      updated_at: nowIso,
    },
    { merge: true }
  );

  // Sync Firebase Auth custom claims (preserving unrelated claims)
  const staffClaims = buildStaffCustomClaims({
    role: effectiveRole,
    userId,
    active: true,
    customRoleId,
  });

  if (
    typeof deps.auth.setCustomUserClaims === 'function' &&
    !hasMatchingStaffCustomClaims(authUser.customClaims, staffClaims)
  ) {
    const mergedClaims = mergeStaffCustomClaims(authUser.customClaims, staffClaims);
    await deps.auth.setCustomUserClaims(authUser.uid, mergedClaims);
  }

  // Clear Login ID rate limit on successful verification
  await clearRateLimit(rlStore, loginIdKey);

  const customToken = await deps.auth.createCustomToken(authUser.uid, {
    ...staffClaims,
  });

  const mustChangePassword = Boolean(
    credData.must_change_password === true || userData.must_change_password === true
  );

  await recordLoginAudit(deps, {
    eventType: 'LOGIN_SUCCESS',
    userId,
    userEmail: storedEmail || authUser.email,
    userRole,
    details: `UID + password authentication succeeded (must_change_password=${mustChangePassword}).`,
  }).catch(() => {});

  return {
    ok: true,
    customToken,
    uid: authUser.uid,
    userId,
    mustChangePassword,
  };
}
