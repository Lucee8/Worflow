/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  CallableAuthContext,
  OWNER_ACCOUNT_EMAIL,
} from './softDeleteCRMQuotation.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type StaffPasswordAdminErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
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
    properties: { password?: string; displayName?: string }
  ): Promise<StaffPasswordAuthUserRecord>;
  createUser(properties: {
    email: string;
    password: string;
    displayName?: string;
    disabled: false;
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
        details: 'Unauthorized attempt to set/reset a staff login password (Super Admin required).',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Only an active Super Admin can set or reset staff login passwords.'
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
    details: 'Unmapped or non-Super-Admin account attempted to set/reset a staff login password.',
  });
  throw new ServerStaffPasswordError(
    'permission-denied',
    'Only an active Super Admin can set or reset staff login passwords.'
  );
}

/**
 * Super Admin ONLY endpoint to assign or update a staff member's Firebase Email/Password login.
 * - Never stores plaintext passwords in Firestore, audit logs, or metadata.
 * - Updates existing Firebase Auth UID when present (preserving Google Sign-In provider).
 * - Creates a Firebase Auth account only if none exists and links its UID to `/users/{userId}` and `/userAuthMap/{uid}`.
 */
export async function executeSetStaffLoginPassword(
  authCtx: CallableAuthContext | null | undefined,
  rawData: { userId?: unknown; newPassword?: unknown } | null | undefined,
  deps: SetStaffLoginPasswordDeps
): Promise<SetStaffLoginPasswordResult> {
  const caller = await resolveVerifiedSuperAdminCaller(authCtx, deps);

  const targetUserId = typeof rawData?.userId === 'string' ? rawData.userId.trim() : '';
  if (!targetUserId || !VALID_DOC_ID_RE.test(targetUserId)) {
    throw new ServerStaffPasswordError('invalid-argument', 'A valid staff user ID is required.');
  }

  const newPassword = typeof rawData?.newPassword === 'string' ? rawData.newPassword : '';
  if (newPassword.length < 8 || newPassword.length > 128 || !newPassword.trim()) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Login password must be between 8 and 128 characters.'
    );
  }

  const targetRef = deps.db.doc(`users/${targetUserId}`);
  const targetSnap = await targetRef.get();
  if (!targetSnap.exists) {
    throw new ServerStaffPasswordError('not-found', `Staff user "${targetUserId}" not found.`);
  }

  const targetData = targetSnap.data() || {};
  const targetEmail =
    typeof targetData.email === 'string' ? targetData.email.trim().toLowerCase() : '';
  if (!targetEmail || targetEmail.length > 180 || !EMAIL_RE.test(targetEmail)) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Target staff user must have a valid email address before assigning a password.'
    );
  }
  if (targetEmail.endsWith('@example.com')) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Placeholder @example.com emails cannot be provisioned in Firebase Auth.'
    );
  }

  const targetName =
    (typeof targetData.name === 'string' && targetData.name.trim()) || targetEmail;
  const targetRole = normalizeRole(targetData.role) || 'carpenter';
  const targetStatus = normalizeStatus(targetData);
  const existingUserDocAuthUid =
    typeof targetData.auth_uid === 'string' ? targetData.auth_uid.trim() : '';

  let existingAuthUser: StaffPasswordAuthUserRecord | null = null;
  try {
    existingAuthUser = await deps.auth.getUserByEmail(targetEmail);
  } catch (err) {
    if (!isUserNotFoundAuthError(err)) {
      throw err;
    }
  }

  if (!existingAuthUser && existingUserDocAuthUid) {
    try {
      const byUid = await deps.auth.getUser(existingUserDocAuthUid);
      const byUidEmail = (byUid.email || '').trim().toLowerCase();
      if (!byUidEmail || byUidEmail === targetEmail) {
        existingAuthUser = byUid;
      }
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  let finalAuthUser: StaffPasswordAuthUserRecord;
  let action: 'updated_existing_uid' | 'created_new_uid';

  if (existingAuthUser) {
    // Update existing UID (adds 'password' provider alongside 'google.com' without removing Google Sign-In)
    finalAuthUser = await deps.auth.updateUser(existingAuthUser.uid, {
      password: newPassword,
    });
    action = 'updated_existing_uid';
  } else {
    finalAuthUser = await deps.auth.createUser({
      email: targetEmail,
      password: newPassword,
      displayName: targetName.slice(0, 120),
      disabled: false,
    });
    action = 'created_new_uid';
  }

  const hasGoogleProvider =
    finalAuthUser.providerData.some((p) => p.providerId === 'google.com') ||
    Boolean(targetData.google_linked);

  await targetRef.update({
    auth_uid: finalAuthUser.uid,
    password_configured: true,
    activation_status: 'ACTIVE',
    google_linked: hasGoogleProvider,
  });

  await deps.db.doc(`userAuthMap/${finalAuthUser.uid}`).set(
    {
      auth_uid: finalAuthUser.uid,
      userId: targetUserId,
      email: targetEmail,
      name: targetName.slice(0, 120),
      role: targetRole,
      status: targetStatus,
      updated_at: nowIso,
    },
    { merge: true }
  );

  const inviteId = sha256Hex(targetEmail);
  const inviteRef = deps.db.doc(`operatorInvites/${inviteId}`);
  const inviteSnap = await inviteRef.get();
  if (inviteSnap.exists) {
    await inviteRef.update({
      password_configured: true,
      updated_at: nowIso,
    });
  }

  await recordAudit(deps, {
    eventType: 'SENSITIVE_ACTION',
    userId: caller.userId,
    userEmail: caller.email,
    userRole: caller.role,
    targetResource: targetUserId,
    details:
      action === 'updated_existing_uid'
        ? `Super Admin updated Email/Password credentials for ${targetEmail} on existing UID ${finalAuthUser.uid} (Google Sign-In preserved: ${hasGoogleProvider}).`
        : `Super Admin created Firebase Auth credentials for ${targetEmail} and linked UID ${finalAuthUser.uid}.`,
  });

  return {
    ok: true,
    userId: targetUserId,
    uid: finalAuthUser.uid,
    email: targetEmail,
    action,
    preservedGoogleProvider: hasGoogleProvider,
  };
}
