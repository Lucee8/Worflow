/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import { normalizeLoginId, toInternalStaffAuthEmail } from './loginIdUtils.js';
import type {
  StaffPasswordAuthUserRecord,
  StaffPasswordFirestoreLike,
} from './setStaffLoginPassword.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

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
  createCustomToken(uid: string): Promise<string>;
}

export type PasswordVerifyOutcome =
  | { ok: true; localId: string }
  | { ok: false; reason: 'INVALID_CREDENTIALS' | 'USER_DISABLED' | 'TOO_MANY_ATTEMPTS' | 'CONFIG_ERROR'; detail?: string };

export interface AuthenticateWithLoginIdDeps {
  db: StaffPasswordFirestoreLike;
  auth: LoginAuthAdminLike;
  verifyPassword: (email: string, password: string) => Promise<PasswordVerifyOutcome>;
  nowMs?: () => number;
}

export interface AuthenticateWithLoginIdResult {
  ok: true;
  customToken: string;
  uid: string;
  userId: string;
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

async function recordLoginAudit(
  deps: Pick<AuthenticateWithLoginIdDeps, 'db' | 'nowMs'>,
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
  });
}

/**
 * Verifies a password directly against Firebase Auth Identity Toolkit REST API.
 * Never validates passwords against Firestore documents.
 */
export async function verifyPasswordWithIdentityToolkit(
  email: string,
  password: string,
  webApiKey: string
): Promise<PasswordVerifyOutcome> {
  const cleanKey = (webApiKey || '').trim();
  if (!cleanKey) {
    return {
      ok: false,
      reason: 'CONFIG_ERROR',
      detail: 'FIREBASE_WEB_API_KEY is not configured on the authentication service.',
    };
  }

  const endpoint = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(
    cleanKey
  )}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      returnSecureToken: false,
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    localId?: string;
    error?: { message?: string };
  };

  if (response.ok && payload.localId) {
    return { ok: true, localId: payload.localId };
  }

  const errMsg = String(payload?.error?.message || '').toUpperCase();
  if (errMsg.includes('USER_DISABLED')) {
    return { ok: false, reason: 'USER_DISABLED' };
  }
  if (errMsg.includes('TOO_MANY_ATTEMPTS_TRY_LATER')) {
    return { ok: false, reason: 'TOO_MANY_ATTEMPTS' };
  }
  if (
    errMsg.includes('CONFIGURATION_NOT_FOUND') ||
    errMsg.includes('OPERATION_NOT_ALLOWED') ||
    errMsg.includes('API_KEY_INVALID')
  ) {
    return { ok: false, reason: 'CONFIG_ERROR', detail: errMsg };
  }

  return { ok: false, reason: 'INVALID_CREDENTIALS' };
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
    const mappedUserId = typeof indexData.userId === 'string' ? indexData.userId.trim() : '';
    if (mappedUserId && VALID_DOC_ID_RE.test(mappedUserId)) {
      const userSnap = await db.doc(`users/${mappedUserId}`).get();
      if (userSnap.exists) {
        return { userId: userSnap.id, data: userSnap.data() || {} };
      }
    }
  }

  // 2. Direct /users query by login_id_normalized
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

  // 3. Safe migration fallback ONLY for legacy users who have not been assigned a login_id yet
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
 * Resolves a User ID to its linked Firebase Auth account, verifies the password via Firebase Auth,
 * enforces ACTIVE status & non-disabled state, and returns a Firebase Custom Token for the preserved UID.
 * - Never stores or compares passwords in Firestore.
 * - Never returns other users' emails or password metadata to the client.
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

  const resolved = await resolveUserRecordByLoginId(deps.db, normalizedInput);
  if (!resolved) {
    throw new ServerLoginAuthError('unauthenticated', 'Invalid User ID or password.');
  }

  const { userId, data: userData } = resolved;
  const userStatus = normalizeStatus(userData);
  const userRole = normalizeRole(userData.role) || 'carpenter';
  const storedAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
  const storedEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';

  // Resolve authoritative Firebase Auth account while preserving existing UID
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

  if (!authUser || !authUser.email) {
    throw new ServerLoginAuthError(
      'unauthenticated',
      'Invalid User ID or password. Ask your Super Admin if your password has not been assigned yet.'
    );
  }

  // Verify password strictly against Firebase Authentication (never Firestore)
  const verification = await deps.verifyPassword(authUser.email, password);
  if (verification.ok === false) {
    const failureReason = 'reason' in verification ? verification.reason : 'INVALID_CREDENTIALS';
    if (failureReason === 'USER_DISABLED') {
      await recordLoginAudit(deps, {
        eventType: 'LOGIN_DENIED',
        userId,
        userEmail: storedEmail || authUser.email,
        userRole,
        details: `Login rejected for User ID "${normalizedInput}": Firebase Auth account is disabled.`,
      }).catch(() => {});
      throw new ServerLoginAuthError(
        'permission-denied',
        'Access denied: Your account has been disabled. Contact an Administrator.'
      );
    }
    if (failureReason === 'TOO_MANY_ATTEMPTS') {
      throw new ServerLoginAuthError(
        'resource-exhausted',
        'Too many unsuccessful login attempts. Please wait a few minutes before trying again.'
      );
    }
    if (failureReason === 'CONFIG_ERROR') {
      throw new ServerLoginAuthError(
        'failed-precondition',
        'Authentication service is not fully configured yet. Contact your Super Admin.'
      );
    }

    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || authUser.email,
      userRole,
      details: `Invalid password attempt for User ID "${normalizedInput}".`,
    }).catch(() => {});
    throw new ServerLoginAuthError('unauthenticated', 'Invalid User ID or password.');
  }

  // Enforce active Firebase Auth & Firestore status AFTER password verification
  if (authUser.disabled) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || authUser.email,
      userRole,
      details: `Login rejected for User ID "${normalizedInput}": Firebase Auth account disabled.`,
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'permission-denied',
      'Access denied: Your account has been disabled. Contact an Administrator.'
    );
  }

  if (userStatus !== 'ACTIVE' || userData.is_active === false) {
    await recordLoginAudit(deps, {
      eventType: 'LOGIN_DENIED',
      userId,
      userEmail: storedEmail || authUser.email,
      userRole,
      details: `Login rejected for User ID "${normalizedInput}": staff status is ${userStatus}.`,
    }).catch(() => {});
    throw new ServerLoginAuthError(
      'permission-denied',
      `Access denied: Your account status is currently ${userStatus}. Contact an Administrator to reactivate access.`
    );
  }

  const mapRef = deps.db.doc(`userAuthMap/${authUser.uid}`);
  const mapSnap = await mapRef.get();
  if (mapSnap.exists) {
    const mapData = mapSnap.data() || {};
    const mapStatus = String(mapData.status || 'ACTIVE').toUpperCase();
    if (mapStatus !== 'ACTIVE') {
      await recordLoginAudit(deps, {
        eventType: 'LOGIN_DENIED',
        userId,
        userEmail: storedEmail || authUser.email,
        userRole,
        details: `Login rejected for User ID "${normalizedInput}": userAuthMap status is ${mapStatus}.`,
      }).catch(() => {});
      throw new ServerLoginAuthError(
        'permission-denied',
        `Access denied: Your account status is currently ${mapStatus}. Contact an Administrator to reactivate access.`
      );
    }
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();

  // Preserve existing UID and keep userAuthMap / users.auth_uid synchronized
  if (!storedAuthUid || storedAuthUid !== authUser.uid) {
    await deps.db.doc(`users/${userId}`).update({
      auth_uid: authUser.uid,
    });
  }

  const assignedLoginId =
    typeof userData.login_id === 'string' && userData.login_id.trim()
      ? userData.login_id.trim()
      : normalizeLoginId(userData.login_id_normalized) || undefined;

  await mapRef.set(
    {
      auth_uid: authUser.uid,
      userId,
      email: storedEmail || authUser.email.trim().toLowerCase(),
      ...(assignedLoginId ? { login_id: assignedLoginId } : {}),
      name:
        (typeof userData.name === 'string' && userData.name.trim()) ||
        assignedLoginId ||
        'Staff User',
      role: userRole,
      status: userStatus,
      updated_at: nowIso,
    },
    { merge: true }
  );

  const customToken = await deps.auth.createCustomToken(authUser.uid);

  return {
    ok: true,
    customToken,
    uid: authUser.uid,
    userId,
  };
}
