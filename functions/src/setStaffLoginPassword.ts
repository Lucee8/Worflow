/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  CallableAuthContext,
  OWNER_ACCOUNT_EMAIL,
} from './softDeleteCRMQuotation.js';
import {
  isValidAssignedLoginId,
  normalizeLoginId,
  toInternalStaffAuthEmail,
} from './loginIdUtils.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type StaffPasswordAdminErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
  | 'already-exists'
  | 'failed-precondition'
  | 'not-found'
  | 'internal';

export class ServerStaffPasswordError extends Error {
  public readonly code: StaffPasswordAdminErrorCode;
  constructor(code: StaffPasswordAdminErrorCode, message: string) {
    super(message);
    this.name = 'ServerStaffPasswordError';
    this.code = code;
  }
}

export interface StaffPasswordDocSnapshot {
  id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface StaffPasswordQuerySnapshot {
  docs: StaffPasswordDocSnapshot[];
  empty: boolean;
}

export interface StaffPasswordDocRef {
  id: string;
  path: string;
  get(): Promise<StaffPasswordDocSnapshot>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  update(data: Record<string, unknown>): Promise<unknown>;
  delete?(): Promise<unknown>;
}

export interface StaffPasswordQueryRef {
  where(fieldPath: string, opStr: '==', value: unknown): StaffPasswordQueryRef;
  limit(limitCount: number): StaffPasswordQueryRef;
  get(): Promise<StaffPasswordQuerySnapshot>;
}

export interface StaffPasswordCollectionRef extends StaffPasswordQueryRef {
  doc(id: string): StaffPasswordDocRef;
}

export interface StaffPasswordFirestoreLike {
  collection(path: string): StaffPasswordCollectionRef;
  doc(path: string): StaffPasswordDocRef;
}

export interface StaffPasswordAuthProviderInfo {
  providerId: string;
  email?: string;
}

export interface StaffPasswordAuthUserRecord {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  displayName?: string;
  providerData: StaffPasswordAuthProviderInfo[];
}

export interface StaffPasswordAuthAdminLike {
  getUserByEmail(email: string): Promise<StaffPasswordAuthUserRecord>;
  getUser(uid: string): Promise<StaffPasswordAuthUserRecord>;
  updateUser(
    uid: string,
    properties: { password?: string; displayName?: string; disabled?: boolean }
  ): Promise<StaffPasswordAuthUserRecord>;
  createUser(properties: {
    email: string;
    password: string;
    displayName?: string;
    disabled: boolean;
  }): Promise<StaffPasswordAuthUserRecord>;
}

export interface SetStaffLoginPasswordDeps {
  db: StaffPasswordFirestoreLike;
  auth: StaffPasswordAuthAdminLike;
  nowMs?: () => number;
}

export interface SetStaffLoginPasswordResult {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  loginId?: string;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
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

function generateAuditId(): string {
  return `audit_${Date.now()}_${randomBytes(5).toString('hex')}`;
}

async function recordAudit(
  deps: SetStaffPasswordDepsLite,
  entry: {
    eventType: string;
    userId?: string;
    userEmail?: string;
    userRole?: string;
    targetResource?: string;
    details: string;
  }
): Promise<void> {
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const auditId = generateAuditId();
  await deps.db.doc(`auditLogs/${auditId}`).set({
    id: auditId,
    event_type: entry.eventType,
    ...(entry.userId ? { user_id: entry.userId.slice(0, 128) } : {}),
    ...(entry.userEmail ? { user_email: entry.userEmail.slice(0, 180) } : {}),
    ...(entry.userRole ? { user_role: entry.userRole.slice(0, 64) } : {}),
    ...(entry.targetResource ? { target_resource: entry.targetResource.slice(0, 128) } : {}),
    details: entry.details.slice(0, 1000),
    timestamp: nowIso,
  });
}

type SetStaffPasswordDepsLite = Pick<SetStaffLoginPasswordDeps, 'db' | 'nowMs'>;

async function resolveVerifiedSuperAdminCaller(
  authCtx: CallableAuthContext | null | undefined,
  deps: SetStaffLoginPasswordDeps
): Promise<{
  uid: string;
  userId: string;
  email: string;
  role: 'super_admin';
}> {
  if (!authCtx || !authCtx.uid || !VALID_DOC_ID_RE.test(authCtx.uid)) {
    throw new ServerStaffPasswordError('unauthenticated', 'Authentication is required.');
  }

  const tokenEmail =
    typeof authCtx.token?.email === 'string' ? authCtx.token.email.trim().toLowerCase() : '';
  const isVerifiedOwner =
    tokenEmail === OWNER_ACCOUNT_EMAIL && authCtx.token?.email_verified === true;

  const mapSnap = await deps.db.doc(`userAuthMap/${authCtx.uid}`).get();
  if (mapSnap.exists) {
    const mapData = mapSnap.data() || {};
    const mapStatus = String(mapData.status || '').toUpperCase();
    const userId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
    const mapEmail = typeof mapData.email === 'string' ? mapData.email.trim().toLowerCase() : '';
    const mapRole = normalizeRole(mapData.role);

    if (mapStatus !== 'ACTIVE' || !userId || !VALID_DOC_ID_RE.test(userId)) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Caller account mapping is inactive or invalid.'
      );
    }
    if (mapEmail && tokenEmail && mapEmail !== tokenEmail) {
      throw new ServerStaffPasswordError('permission-denied', 'Authenticated email mismatch.');
    }

    const userSnap = await deps.db.doc(`users/${userId}`).get();
    if (!userSnap.exists) {
      throw new ServerStaffPasswordError('permission-denied', 'Caller staff profile not found.');
    }
    const userData = userSnap.data() || {};
    const userStatus = normalizeStatus(userData);
    const userRole = normalizeRole(userData.role);
    const userEmail =
      typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';

    if (userStatus !== 'ACTIVE' || userData.is_active === false) {
      throw new ServerStaffPasswordError('permission-denied', `Caller account is ${userStatus}.`);
    }
    if (userEmail && tokenEmail && userEmail !== tokenEmail) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Authenticated email does not match caller profile.'
      );
    }

    const isSuperAdmin =
      isVerifiedOwner || (mapRole === 'super_admin' && userRole === 'super_admin');

    if (!isSuperAdmin) {
      await recordAudit(deps, {
        eventType: 'ACCESS_DENIED',
        userId,
        userEmail: userEmail || tokenEmail,
        userRole: userRole || mapRole || 'unknown',
        details: 'Unauthorized attempt to set/reset staff login credentials (Super Admin required).',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Only an active Super Admin can manage staff Login IDs or passwords.'
      );
    }

    return {
      uid: authCtx.uid,
      userId,
      email: userEmail || tokenEmail,
      role: 'super_admin',
    };
  }

  if (isVerifiedOwner) {
    return {
      uid: authCtx.uid,
      userId: 'user_lucee_gmail',
      email: OWNER_ACCOUNT_EMAIL,
      role: 'super_admin',
    };
  }

  await recordAudit(deps, {
    eventType: 'ACCESS_DENIED',
    userId: authCtx.uid,
    userEmail: tokenEmail || undefined,
    details: 'Unmapped or non-Super-Admin account attempted to set/reset staff login credentials.',
  });
  throw new ServerStaffPasswordError(
    'permission-denied',
    'Only an active Super Admin can manage staff Login IDs or passwords.'
  );
}

async function assertLoginIdIsUnique(
  db: StaffPasswordFirestoreLike,
  loginIdNormalized: string,
  targetUserId: string
): Promise<void> {
  const loginHash = sha256Hex(loginIdNormalized);
  const indexSnap = await db.doc(`userLoginIds/${loginHash}`).get();
  if (indexSnap.exists) {
    const ownerUserId = String(indexSnap.data()?.userId || '').trim();
    if (ownerUserId && ownerUserId !== targetUserId) {
      throw new ServerStaffPasswordError(
        'already-exists',
        `Login ID "${loginIdNormalized}" is already assigned to another user.`
      );
    }
  }

  const usersWithLoginId = await db
    .collection('users')
    .where('login_id_normalized', '==', loginIdNormalized)
    .limit(5)
    .get();
  for (const docSnap of usersWithLoginId.docs) {
    if (docSnap.id !== targetUserId) {
      throw new ServerStaffPasswordError(
        'already-exists',
        `Login ID "${loginIdNormalized}" is already assigned to another user.`
      );
    }
  }
}

/**
 * Super Admin ONLY endpoint to manage a staff member's Login ID and Firebase Auth password.
 * - Never stores plaintext passwords in Firestore, audit logs, or metadata.
 * - Enforces unique Login IDs across `/userLoginIds` and `/users`.
 * - Preserves existing Firebase Auth UIDs and existing Auth emails/providers.
 * - Allows provisioning new staff via Login ID without requiring a Gmail address.
 */
export async function executeSetStaffLoginPassword(
  authCtx: CallableAuthContext | null | undefined,
  rawData: { userId?: unknown; loginId?: unknown; newPassword?: unknown } | null | undefined,
  deps: SetStaffLoginPasswordDeps
): Promise<SetStaffLoginPasswordResult> {
  const caller = await resolveVerifiedSuperAdminCaller(authCtx, deps);

  const targetUserId = typeof rawData?.userId === 'string' ? rawData.userId.trim() : '';
  if (!targetUserId || !VALID_DOC_ID_RE.test(targetUserId)) {
    throw new ServerStaffPasswordError('invalid-argument', 'A valid staff user ID is required.');
  }

  const hasLoginIdParam = rawData?.loginId !== undefined && rawData?.loginId !== null && String(rawData.loginId).trim() !== '';
  const requestedLoginId = hasLoginIdParam ? normalizeLoginId(rawData?.loginId) : '';
  if (hasLoginIdParam && !isValidAssignedLoginId(requestedLoginId)) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Login ID must be 3 to 64 characters using only letters, numbers, dots, underscores, or hyphens.'
    );
  }

  const hasNewPassword =
    typeof rawData?.newPassword === 'string' && rawData.newPassword.length > 0;
  const newPassword = typeof rawData?.newPassword === 'string' ? rawData.newPassword : '';
  if (hasNewPassword && (newPassword.length < 8 || newPassword.length > 128 || !newPassword.trim())) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Login password must be between 8 and 128 characters.'
    );
  }

  if (!hasLoginIdParam && !hasNewPassword) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Provide a Login ID or a new password (8 to 128 characters) to update.'
    );
  }

  const targetRef = deps.db.doc(`users/${targetUserId}`);
  const targetSnap = await targetRef.get();
  if (!targetSnap.exists) {
    throw new ServerStaffPasswordError('not-found', `Staff user "${targetUserId}" not found.`);
  }

  const targetData = targetSnap.data() || {};
  const previousLoginIdNorm = normalizeLoginId(
    targetData.login_id_normalized || targetData.login_id
  );
  const effectiveLoginId = hasLoginIdParam ? requestedLoginId : previousLoginIdNorm;

  if (hasLoginIdParam) {
    await assertLoginIdIsUnique(deps.db, requestedLoginId, targetUserId);
  }

  const rawTargetEmail =
    typeof targetData.email === 'string' ? targetData.email.trim().toLowerCase() : '';
  if (rawTargetEmail.endsWith('@example.com') && !hasLoginIdParam) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Placeholder @example.com emails cannot be provisioned in Firebase Auth.'
    );
  }

  const hasRealTargetEmail =
    Boolean(rawTargetEmail) &&
    rawTargetEmail.length <= 180 &&
    EMAIL_RE.test(rawTargetEmail) &&
    !rawTargetEmail.endsWith('@example.com');

  const resolvedProvisionEmail = hasRealTargetEmail
    ? rawTargetEmail
    : effectiveLoginId
    ? toInternalStaffAuthEmail(effectiveLoginId)
    : '';

  if (!resolvedProvisionEmail) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Assign a Login ID or valid email address before provisioning login credentials.'
    );
  }

  const targetName =
    (typeof targetData.name === 'string' && targetData.name.trim()) ||
    effectiveLoginId ||
    resolvedProvisionEmail;
  const targetRole = normalizeRole(targetData.role) || 'carpenter';
  const targetStatus = normalizeStatus(targetData);
  const shouldDisableAuth = targetStatus !== 'ACTIVE' || targetData.is_active === false;
  const existingUserDocAuthUid =
    typeof targetData.auth_uid === 'string' ? targetData.auth_uid.trim() : '';

  let existingAuthUser: StaffPasswordAuthUserRecord | null = null;
  if (existingUserDocAuthUid) {
    try {
      const byUid = await deps.auth.getUser(existingUserDocAuthUid);
      const byUidEmail = (byUid.email || '').trim().toLowerCase();
      if (!byUidEmail || byUidEmail === resolvedProvisionEmail || hasRealTargetEmail) {
        existingAuthUser = byUid;
      }
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  if (!existingAuthUser) {
    try {
      existingAuthUser = await deps.auth.getUserByEmail(resolvedProvisionEmail);
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  if (!existingAuthUser && !hasNewPassword) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Enter an initial login password (8 to 128 characters) to activate this Login ID.'
    );
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  let finalAuthUser: StaffPasswordAuthUserRecord;
  let action: 'updated_existing_uid' | 'created_new_uid';

  if (existingAuthUser) {
    if (hasNewPassword) {
      finalAuthUser = await deps.auth.updateUser(existingAuthUser.uid, {
        password: newPassword,
        disabled: shouldDisableAuth,
      });
    } else {
      finalAuthUser = await deps.auth.updateUser(existingAuthUser.uid, {
        disabled: shouldDisableAuth,
      });
    }
    action = 'updated_existing_uid';
  } else {
    finalAuthUser = await deps.auth.createUser({
      email: resolvedProvisionEmail,
      password: newPassword,
      displayName: targetName.slice(0, 120),
      disabled: shouldDisableAuth,
    });
    action = 'created_new_uid';
  }

  const hasGoogleProvider =
    finalAuthUser.providerData.some((p) => p.providerId === 'google.com') ||
    Boolean(targetData.google_linked);

  // Update unique /userLoginIds index atomically when Login ID is assigned or changed
  if (hasLoginIdParam) {
    if (previousLoginIdNorm && previousLoginIdNorm !== requestedLoginId) {
      const oldIndexRef = deps.db.doc(`userLoginIds/${sha256Hex(previousLoginIdNorm)}`);
      if (typeof oldIndexRef.delete === 'function') {
        await oldIndexRef.delete().catch(() => {});
      }
    }
    const newHash = sha256Hex(requestedLoginId);
    await deps.db.doc(`userLoginIds/${newHash}`).set(
      {
        login_id_hash: newHash,
        login_id_normalized: requestedLoginId,
        userId: targetUserId,
        auth_uid: finalAuthUser.uid,
        updated_at: nowIso,
      },
      { merge: true }
    );
  }

  const userUpdatePayload: Record<string, unknown> = {
    auth_uid: finalAuthUser.uid,
    google_linked: hasGoogleProvider,
    ...(hasLoginIdParam
      ? { login_id: requestedLoginId, login_id_normalized: requestedLoginId }
      : {}),
    ...(hasNewPassword
      ? { password_configured: true, activation_status: 'ACTIVE' }
      : {}),
    ...(rawTargetEmail.endsWith('@example.com') || !rawTargetEmail
      ? { email: resolvedProvisionEmail }
      : {}),
  };

  await targetRef.update(userUpdatePayload);

  const authMapEmail = (hasRealTargetEmail ? rawTargetEmail : finalAuthUser.email || resolvedProvisionEmail)
    .trim()
    .toLowerCase();

  await deps.db.doc(`userAuthMap/${finalAuthUser.uid}`).set(
    {
      auth_uid: finalAuthUser.uid,
      userId: targetUserId,
      email: authMapEmail,
      ...(effectiveLoginId ? { login_id: effectiveLoginId } : {}),
      name: targetName.slice(0, 120),
      role: targetRole,
      status: targetStatus,
      updated_at: nowIso,
    },
    { merge: true }
  );

  if (rawTargetEmail && !rawTargetEmail.endsWith('@example.com')) {
    const inviteId = sha256Hex(rawTargetEmail);
    const inviteRef = deps.db.doc(`operatorInvites/${inviteId}`);
    const inviteSnap = await inviteRef.get();
    if (inviteSnap.exists && hasNewPassword) {
      await inviteRef.update({
        password_configured: true,
        updated_at: nowIso,
      });
    }
  }

  await recordAudit(deps, {
    eventType: 'SENSITIVE_ACTION',
    userId: caller.userId,
    userEmail: caller.email,
    userRole: caller.role,
    targetResource: targetUserId,
    details:
      action === 'updated_existing_uid'
        ? `Super Admin updated credentials${effectiveLoginId ? ` (Login ID: ${effectiveLoginId})` : ''} for ${targetName} on existing UID ${finalAuthUser.uid}.`
        : `Super Admin created Firebase Auth credentials${effectiveLoginId ? ` (Login ID: ${effectiveLoginId})` : ''} for ${targetName} and linked UID ${finalAuthUser.uid}.`,
  });

  return {
    ok: true,
    userId: targetUserId,
    uid: finalAuthUser.uid,
    email: authMapEmail,
    ...(effectiveLoginId ? { loginId: effectiveLoginId } : {}),
    action,
    preservedGoogleProvider: hasGoogleProvider,
  };
}
