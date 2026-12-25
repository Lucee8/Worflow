/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import type { CallableAuthContext } from './softDeleteCRMQuotation.js';
import {
  buildStaffCustomClaims,
  hashPasswordScrypt,
  mergeStaffCustomClaims,
  resolveCustomRoleIdFromUserData,
  validatePasswordPolicy,
  verifyPasswordScrypt,
} from './passwordCredentials.js';
import type {
  StaffPasswordAuthAdminLike,
  StaffPasswordFirestoreLike,
  StaffPasswordTransactionLike,
} from './setStaffLoginPassword.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export type ChangeOwnPasswordErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
  | 'failed-precondition'
  | 'internal';

export class ServerChangePasswordError extends Error {
  public readonly code: ChangeOwnPasswordErrorCode;
  constructor(code: ChangeOwnPasswordErrorCode, message: string) {
    super(message);
    this.name = 'ServerChangePasswordError';
    this.code = code;
  }
}

export interface ChangeOwnPasswordDeps {
  db: StaffPasswordFirestoreLike;
  auth: Pick<
    StaffPasswordAuthAdminLike,
    'getUser' | 'setCustomUserClaims' | 'revokeRefreshTokens'
  >;
  serverTimestamp?: () => unknown;
  nowMs?: () => number;
}

export interface ChangeOwnPasswordResult {
  ok: true;
  userId: string;
  uid: string;
  mustChangePassword: false;
  sessionsRevoked: boolean;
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

async function runWithOptionalTransaction<T>(
  db: StaffPasswordFirestoreLike,
  fn: (tx: StaffPasswordTransactionLike) => Promise<T>
): Promise<T> {
  if (typeof db.runTransaction === 'function') {
    return db.runTransaction(fn);
  }
  const fallbackTx: StaffPasswordTransactionLike = {
    get: (ref) => ref.get(),
    set: (ref, data, options) => ref.set(data, options),
    update: (ref, data) => ref.update(data),
    delete: (ref) => (typeof ref.delete === 'function' ? ref.delete() : Promise.resolve()),
  };
  return fn(fallbackTx);
}

/**
 * Self-service password change endpoint (including forced first-login password change).
 *
 * Security guarantees:
 * - Authenticates strictly via verified Firebase Auth `auth.uid`.
 * - Resolves authoritative `/userAuthMap/{uid}` + `/users/{userId}` binding.
 * - Verifies `currentPassword` against server-only `/userCredentials/{userId}` via scrypt + timingSafeEqual.
 * - Enforces password policy and rejects reusing the current password.
 * - Atomically replaces the versioned scrypt credential and clears `must_change_password`.
 * - Never allows modifying own `role`, `status`, `is_active`, or `auth_uid`.
 * - Revokes refresh tokens so existing sessions must re-authenticate (ID tokens expire within up to 1 hour).
 * - Never logs passwords, hashes, or salts.
 */
export async function executeChangeOwnPassword(
  authCtx: CallableAuthContext | null | undefined,
  rawData: { currentPassword?: unknown; newPassword?: unknown } | null | undefined,
  deps: ChangeOwnPasswordDeps
): Promise<ChangeOwnPasswordResult> {
  if (!authCtx || !authCtx.uid || !VALID_DOC_ID_RE.test(authCtx.uid)) {
    throw new ServerChangePasswordError('unauthenticated', 'Authentication is required.');
  }
  if (authCtx.token?.bhisezStaff === true && authCtx.token?.staffActive === false) {
    throw new ServerChangePasswordError('permission-denied', 'Staff account session is inactive.');
  }

  const currentPassword =
    typeof rawData?.currentPassword === 'string' ? rawData.currentPassword : '';
  const newPassword = typeof rawData?.newPassword === 'string' ? rawData.newPassword : '';

  if (!currentPassword || currentPassword.length > 128) {
    throw new ServerChangePasswordError('invalid-argument', 'Current password is required.');
  }

  const policy = validatePasswordPolicy(newPassword);
  if (!policy.valid) {
    throw new ServerChangePasswordError(
      'invalid-argument',
      policy.error || 'New password does not meet security requirements.'
    );
  }

  if (newPassword === currentPassword) {
    throw new ServerChangePasswordError(
      'invalid-argument',
      'New password must be different from your current password.'
    );
  }

  // Resolve authoritative mapping & user profile
  const mapSnap = await deps.db.doc(`userAuthMap/${authCtx.uid}`).get();
  if (!mapSnap.exists) {
    throw new ServerChangePasswordError(
      'permission-denied',
      'Account mapping not found. Contact an Administrator.'
    );
  }

  const mapData = mapSnap.data() || {};
  const mapStatus = String(mapData.status || '').toUpperCase();
  const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';
  const userId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';

  if (
    mapStatus !== 'ACTIVE' ||
    !userId ||
    !VALID_DOC_ID_RE.test(userId) ||
    (mapAuthUid && mapAuthUid !== authCtx.uid)
  ) {
    throw new ServerChangePasswordError(
      'permission-denied',
      'Account mapping is inactive or invalid.'
    );
  }

  const userRef = deps.db.doc(`users/${userId}`);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    throw new ServerChangePasswordError(
      'permission-denied',
      'Staff profile not found. Contact an Administrator.'
    );
  }

  const userData = userSnap.data() || {};
  const userStatus = normalizeStatus(userData);
  const userRole = normalizeRole(userData.role) || 'staff';
  const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
  const userEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';

  if (
    userData.deleted === true ||
    userData.is_deleted === true ||
    userStatus !== 'ACTIVE' ||
    userData.is_active === false
  ) {
    throw new ServerChangePasswordError(
      'permission-denied',
      userData.deleted === true || userData.is_deleted === true
        ? 'Your account has been deleted. Contact an Administrator.'
        : 'Your account is inactive. Contact an Administrator.'
    );
  }

  if (userAuthUid && userAuthUid !== authCtx.uid) {
    throw new ServerChangePasswordError(
      'permission-denied',
      'Authenticated UID does not match staff profile.'
    );
  }

  // Verify current password strictly against server-only scrypt credential
  const credRef = deps.db.doc(`userCredentials/${userId}`);
  const credSnap = await credRef.get();
  if (!credSnap.exists) {
    throw new ServerChangePasswordError(
      'failed-precondition',
      'No server password credential is configured for this account. Contact an Administrator.'
    );
  }

  const existingCred = credSnap.data() || {};
  const currentValid = await verifyPasswordScrypt(currentPassword, existingCred);
  if (!currentValid) {
    throw new ServerChangePasswordError('permission-denied', 'Current password is incorrect.');
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const prevVersion =
    typeof existingCred.password_version === 'number' ? existingCred.password_version : 1;

  const updatedCredential = await hashPasswordScrypt(newPassword, {
    mustChangePassword: false,
    passwordVersion: prevVersion + 1,
    updatedAt: nowIso,
    updatedBy: userId,
  });

  // Atomically verify active status, UID binding, and unchanged password_version before committing
  // so concurrent Admin password resets or account deactivations cannot be overwritten.
  const mapRef = deps.db.doc(`userAuthMap/${authCtx.uid}`);
  await runWithOptionalTransaction(deps.db, async (tx) => {
    const [txMapSnap, txUserSnap, txCredSnap] = await Promise.all([
      tx.get(mapRef),
      tx.get(userRef),
      tx.get(credRef),
    ]);
    if (!txMapSnap.exists || !txUserSnap.exists || !txCredSnap.exists) {
      throw new ServerChangePasswordError(
        'permission-denied',
        'Account state changed during password update. Please try again.'
      );
    }
    const txMapData = txMapSnap.data() || {};
    const txUserData = txUserSnap.data() || {};
    const txCredData = txCredSnap.data() || {};
    const txMapStatus = String(txMapData.status || '').toUpperCase();
    const txUserStatus = normalizeStatus(txUserData);
    const txCredVersion =
      typeof txCredData.password_version === 'number' ? txCredData.password_version : 1;

    if (
      txMapStatus !== 'ACTIVE' ||
      String(txMapData.userId || '').trim() !== userId ||
      (txMapData.auth_uid && String(txMapData.auth_uid).trim() !== authCtx.uid) ||
      txUserData.deleted === true ||
      txUserData.is_deleted === true ||
      txUserStatus !== 'ACTIVE' ||
      txUserData.is_active === false ||
      (txUserData.auth_uid && String(txUserData.auth_uid).trim() !== authCtx.uid)
    ) {
      throw new ServerChangePasswordError(
        'permission-denied',
        'Your account was deactivated or updated. Contact an Administrator.'
      );
    }

    if (txCredVersion !== prevVersion) {
      throw new ServerChangePasswordError(
        'failed-precondition',
        'Your password was updated concurrently. Please sign in again and retry.'
      );
    }

    tx.set(credRef, { ...updatedCredential });
    tx.update(userRef, {
      must_change_password: false,
      password_configured: true,
      password_updated_at: nowIso,
      activation_status: 'ACTIVE',
    });
  });

  // Sync custom claims (preserving unrelated claims and honoring authoritative userRoleAssignments)
  let effectiveClaimRole = userRole;
  let effectiveClaimCustomRoleId = resolveCustomRoleIdFromUserData(userData);
  const assignmentSnap = await deps.db.doc(`userRoleAssignments/${userId}`).get();
  if (assignmentSnap?.exists) {
    const assignedRole = normalizeRole(assignmentSnap.data()?.roleId);
    if (assignedRole) {
      effectiveClaimRole = assignedRole;
      effectiveClaimCustomRoleId = resolveCustomRoleIdFromUserData({ role: assignedRole });
    }
  }
  if (typeof deps.auth.setCustomUserClaims === 'function') {
    const authUser = await deps.auth.getUser(authCtx.uid);
    const staffClaims = buildStaffCustomClaims({
      role: effectiveClaimRole,
      userId,
      active: true,
      customRoleId: effectiveClaimCustomRoleId,
    });
    const mergedClaims = mergeStaffCustomClaims(authUser.customClaims, staffClaims);
    await deps.auth.setCustomUserClaims(authCtx.uid, mergedClaims);
  }

  // Revoke refresh tokens so other/old sessions cannot refresh
  let sessionsRevoked = false;
  if (typeof deps.auth.revokeRefreshTokens === 'function') {
    await deps.auth.revokeRefreshTokens(authCtx.uid);
    sessionsRevoked = true;
  }

  const auditId = `audit_${Date.now()}_${randomBytes(5).toString('hex')}`;
  await deps.db.doc(`auditLogs/${auditId}`).set({
    id: auditId,
    event_type: 'PASSWORD_CHANGED',
    user_id: userId,
    ...(userEmail ? { user_email: userEmail.slice(0, 180) } : {}),
    user_role: userRole,
    target_resource: userId,
    details: `Staff member changed their own password (must_change_password cleared, sessionsRevoked=${sessionsRevoked}).`,
    timestamp: nowIso,
    ...(deps.serverTimestamp ? { created_at_server: deps.serverTimestamp() } : {}),
  });

  return {
    ok: true,
    userId,
    uid: authCtx.uid,
    mustChangePassword: false,
    sessionsRevoked,
  };
}
