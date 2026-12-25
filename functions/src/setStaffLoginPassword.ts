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
import {
  buildStaffCustomClaims,
  hashPasswordScrypt,
  mergeStaffCustomClaims,
  resolveCustomRoleIdFromUserData,
  validatePasswordPolicy,
} from './passwordCredentials.js';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OWNER_USER_ID = 'user_lucee_gmail';
const ALLOWED_ROLES = new Set([
  'super_admin',
  'admin',
  'manager',
  'staff',
  'wood_tab_manager',
  'cnc_workshop',
  'cnc_operator',
  'carpenter',
  'polish_person',
  'qc_staff',
  'cnc_manager',
]);
const ALLOWED_STATUSES = new Set(['ACTIVE', 'INACTIVE', 'SUSPENDED', 'LOCKED']);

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

export interface StaffPasswordTransactionLike {
  get(ref: StaffPasswordDocRef): Promise<StaffPasswordDocSnapshot>;
  set(
    ref: StaffPasswordDocRef,
    data: Record<string, unknown>,
    options?: { merge?: boolean }
  ): unknown;
  update(ref: StaffPasswordDocRef, data: Record<string, unknown>): unknown;
  delete?(ref: StaffPasswordDocRef): unknown;
}

export interface StaffPasswordFirestoreLike {
  collection(path: string): StaffPasswordCollectionRef;
  doc(path: string): StaffPasswordDocRef;
  runTransaction?<T>(fn: (tx: StaffPasswordTransactionLike) => Promise<T>): Promise<T>;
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
  customClaims?: Record<string, unknown>;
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
    password?: string;
    displayName?: string;
    disabled: boolean;
  }): Promise<StaffPasswordAuthUserRecord>;
  setCustomUserClaims?(uid: string, claims: Record<string, unknown> | null): Promise<void>;
  revokeRefreshTokens?(uid: string): Promise<void>;
}

export interface SetStaffLoginPasswordDeps {
  db: StaffPasswordFirestoreLike;
  auth: StaffPasswordAuthAdminLike;
  serverTimestamp?: () => unknown;
  nowMs?: () => number;
}

export interface SetStaffLoginPasswordRequest {
  userId?: unknown;
  loginId?: unknown;
  newPassword?: unknown;
  mustChangePassword?: unknown;
  role?: unknown;
  status?: unknown;
  isActive?: unknown;
}

export interface SetStaffLoginPasswordPartialFailure {
  step: 'auth_update' | 'claims_sync' | 'session_revocation' | 'audit_log';
  message: string;
  recoverable: boolean;
}

export interface SetStaffLoginPasswordSyncStatus {
  authUpdated: boolean;
  claimsSynced: boolean;
  sessionsRevoked: boolean;
}

export interface SetStaffLoginPasswordResult {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  loginId?: string;
  role: string;
  status: string;
  mustChangePassword: boolean;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
  sessionsRevoked: boolean;
  claimsSynced: boolean;
  partialFailure: boolean;
  partialFailures: SetStaffLoginPasswordPartialFailure[];
  syncStatus: SetStaffLoginPasswordSyncStatus;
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
  deps: Pick<SetStaffLoginPasswordDeps, 'db' | 'nowMs' | 'serverTimestamp'>,
  entry: {
    eventType:
      | 'PASSWORD_RESET'
      | 'ACCOUNT_DEACTIVATED'
      | 'ACCOUNT_ACTIVATED'
      | 'ACCESS_DENIED'
      | 'SENSITIVE_ACTION';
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
    ...(deps.serverTimestamp ? { created_at_server: deps.serverTimestamp() } : {}),
  });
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

interface VerifiedAdminCaller {
  uid: string;
  userId: string;
  email: string;
  role: 'admin' | 'super_admin';
  isVerifiedOwner: boolean;
}

async function resolveVerifiedCredentialCaller(
  authCtx: CallableAuthContext | null | undefined,
  deps: SetStaffLoginPasswordDeps
): Promise<VerifiedAdminCaller> {
  if (!authCtx || !authCtx.uid || !VALID_DOC_ID_RE.test(authCtx.uid)) {
    throw new ServerStaffPasswordError('unauthenticated', 'Authentication is required.');
  }
  if (authCtx.token?.bhisezStaff === true && authCtx.token?.staffActive === false) {
    throw new ServerStaffPasswordError('permission-denied', 'Caller staff session is inactive.');
  }

  const tokenEmail =
    typeof authCtx.token?.email === 'string' ? authCtx.token.email.trim().toLowerCase() : '';
  const isVerifiedOwner =
    tokenEmail === OWNER_ACCOUNT_EMAIL && authCtx.token?.email_verified === true;

  const mapSnap = await deps.db.doc(`userAuthMap/${authCtx.uid}`).get();
  if (mapSnap.exists) {
    const mapData = mapSnap.data() || {};
    const mapStatus = String(mapData.status || '').toUpperCase();
    const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';
    const userId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
    const mapEmail = typeof mapData.email === 'string' ? mapData.email.trim().toLowerCase() : '';
    const mapRole = normalizeRole(mapData.role);

    if (mapStatus !== 'ACTIVE' || !userId || !VALID_DOC_ID_RE.test(userId)) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Caller account mapping is inactive or invalid.'
      );
    }
    if (mapAuthUid && mapAuthUid !== authCtx.uid) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Caller auth UID does not match account mapping.'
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
    const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';

    if (
      userData.deleted === true ||
      userData.is_deleted === true ||
      userStatus !== 'ACTIVE' ||
      userData.is_active === false
    ) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        userData.deleted === true || userData.is_deleted === true
          ? 'Caller account has been deleted.'
          : `Caller account is ${userStatus}.`
      );
    }
    if (userAuthUid && userAuthUid !== authCtx.uid) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Caller profile UID does not match session.'
      );
    }
    if (userEmail && tokenEmail && userEmail !== tokenEmail) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Authenticated email does not match caller profile.'
      );
    }

    const authMethod =
      typeof authCtx.token?.authMethod === 'string'
        ? authCtx.token.authMethod.trim().toLowerCase()
        : '';
    const bhisezStaff = authCtx.token?.bhisezStaff === true;
    const staffActive = authCtx.token?.staffActive === true;
    const staffUserId =
      typeof authCtx.token?.staffUserId === 'string' ? authCtx.token.staffUserId.trim() : '';
    const userDocId = typeof userData.id === 'string' ? userData.id.trim() : '';
    const isVerifiedUidPasswordStaffClaims =
      authMethod === 'uid_password' &&
      bhisezStaff &&
      staffActive &&
      staffUserId === userId;
    const isVerifiedOwnerUidPassword =
      isVerifiedUidPasswordStaffClaims &&
      userId === OWNER_USER_ID &&
      (!userDocId || userDocId === OWNER_USER_ID) &&
      userAuthUid === authCtx.uid &&
      userEmail === OWNER_ACCOUNT_EMAIL &&
      (!mapEmail || mapEmail === OWNER_ACCOUNT_EMAIL);
    const isVerifiedOwnerCaller = isVerifiedOwner || isVerifiedOwnerUidPassword;
    const isCanonicalOwnerIdentity =
      tokenEmail === OWNER_ACCOUNT_EMAIL ||
      mapEmail === OWNER_ACCOUNT_EMAIL ||
      userEmail === OWNER_ACCOUNT_EMAIL ||
      userId === OWNER_USER_ID;

    if (
      mapRole &&
      userRole &&
      mapRole !== userRole &&
      !(isVerifiedOwnerCaller && ['admin', 'super_admin'].includes(userRole))
    ) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Caller role mismatch between auth mapping and staff profile.'
      );
    }

    // Authoritative RBAC assignment check: prevent demoted admins from managing staff credentials
    const assignmentSnap = await deps.db.doc(`userRoleAssignments/${userId}`).get();
    const assignmentRoleRaw = assignmentSnap?.exists
      ? normalizeRole(assignmentSnap.data()?.roleId)
      : '';
    const userCustomRoleRaw = normalizeRole(userData.custom_role_id);
    const authoritativeNonOwnerRole = assignmentRoleRaw || userCustomRoleRaw;
    if (
      !isVerifiedOwnerCaller &&
      authoritativeNonOwnerRole &&
      !['admin', 'super_admin'].includes(authoritativeNonOwnerRole)
    ) {
      await recordAudit(deps, {
        eventType: 'ACCESS_DENIED',
        userId,
        userEmail: userEmail || tokenEmail,
        userRole: authoritativeNonOwnerRole,
        details: 'Unauthorized attempt to manage staff credentials (authoritative role lacks Admin access).',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        `Permission Denied: Role '${authoritativeNonOwnerRole}' is not authorized to manage staff credentials.`
      );
    }

    const effectiveRole = isVerifiedOwnerCaller
      ? 'super_admin'
      : userRole === 'super_admin' &&
          mapRole === 'super_admin' &&
          (!assignmentRoleRaw || assignmentRoleRaw === 'super_admin') &&
          (!isCanonicalOwnerIdentity ||
            authCtx.token?.email_verified === true ||
            isVerifiedUidPasswordStaffClaims)
      ? 'super_admin'
      : userRole === 'admin' &&
          (!mapRole || mapRole === 'admin') &&
          (!assignmentRoleRaw || assignmentRoleRaw === 'admin')
      ? 'admin'
      : null;

    if (!effectiveRole) {
      await recordAudit(deps, {
        eventType: 'ACCESS_DENIED',
        userId,
        userEmail: userEmail || tokenEmail,
        userRole: userRole || mapRole || 'unknown',
        details: 'Unauthorized attempt to manage staff credentials (Admin or Super Admin required).',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Only an active Admin or Super Admin can manage staff Login IDs or passwords.'
      );
    }

    return {
      uid: authCtx.uid,
      userId,
      email: userEmail || tokenEmail,
      role: effectiveRole,
      isVerifiedOwner: isVerifiedOwnerCaller,
    };
  }

  if (isVerifiedOwner) {
    return {
      uid: authCtx.uid,
      userId: OWNER_USER_ID,
      email: OWNER_ACCOUNT_EMAIL,
      role: 'super_admin',
      isVerifiedOwner: true,
    };
  }

  await recordAudit(deps, {
    eventType: 'ACCESS_DENIED',
    userId: authCtx.uid,
    userEmail: tokenEmail || undefined,
    details: 'Unmapped account attempted to manage staff login credentials.',
  });
  throw new ServerStaffPasswordError(
    'permission-denied',
    'Only an active Admin or Super Admin can manage staff Login IDs or passwords.'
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
 * Server-authorized endpoint for Admins and Super Admins to manage staff Login IDs,
 * server-side scrypt password credentials, account status, and role synchronization.
 *
 * Security guarantees:
 * - Preserves existing Firebase Auth UIDs strictly (never orphans or recreates existing Auth users).
 * - Stores versioned scrypt password verifiers ONLY in server-only `/userCredentials/{userId}`.
 * - Never stores plaintext passwords or returns password hashes/salts.
 * - Enforces strict Admin vs Super Admin boundaries (Admins cannot touch Super Admin/owner accounts,
 *   cannot promote to Super Admin, and cannot modify/deactivate their own privileged role/status).
 * - Safely renames `/userLoginIds/{sha256(loginId)}` by writing the new index BEFORE deleting the old one.
 * - Synchronizes Firebase Auth custom claims (preserving unrelated claims) and revokes refresh tokens
 *   on password resets, deactivation, and security-sensitive credential changes.
 */
export async function executeSetStaffLoginPassword(
  authCtx: CallableAuthContext | null | undefined,
  rawData: SetStaffLoginPasswordRequest | null | undefined,
  deps: SetStaffLoginPasswordDeps
): Promise<SetStaffLoginPasswordResult> {
  const caller = await resolveVerifiedCredentialCaller(authCtx, deps);

  const targetUserId = typeof rawData?.userId === 'string' ? rawData.userId.trim() : '';
  if (!targetUserId || !VALID_DOC_ID_RE.test(targetUserId)) {
    throw new ServerStaffPasswordError('invalid-argument', 'A valid staff user ID is required.');
  }

  const hasLoginIdParam =
    rawData?.loginId !== undefined &&
    rawData?.loginId !== null &&
    String(rawData.loginId).trim() !== '';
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
  if (hasNewPassword) {
    const policy = validatePasswordPolicy(newPassword);
    if (!policy.valid) {
      throw new ServerStaffPasswordError(
        'invalid-argument',
        policy.error || 'Password does not meet security requirements.'
      );
    }
  }

  const hasRoleParam =
    rawData?.role !== undefined && rawData?.role !== null && String(rawData.role).trim() !== '';
  const requestedRole = hasRoleParam ? normalizeRole(rawData?.role) : '';
  if (hasRoleParam && !ALLOWED_ROLES.has(requestedRole)) {
    throw new ServerStaffPasswordError('invalid-argument', 'Invalid staff role specified.');
  }

  const hasStatusParam =
    rawData?.status !== undefined &&
    rawData?.status !== null &&
    String(rawData.status).trim() !== '';
  const requestedStatus = hasStatusParam ? String(rawData?.status).trim().toUpperCase() : '';
  if (hasStatusParam && !ALLOWED_STATUSES.has(requestedStatus)) {
    throw new ServerStaffPasswordError('invalid-argument', 'Invalid account status specified.');
  }

  const hasIsActiveParam = typeof rawData?.isActive === 'boolean';
  const requestedIsActive = hasIsActiveParam ? (rawData?.isActive as boolean) : undefined;

  if (!hasLoginIdParam && !hasNewPassword && !hasRoleParam && !hasStatusParam && !hasIsActiveParam) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Provide a Login ID, password, role, or status change to update.'
    );
  }

  const targetRef = deps.db.doc(`users/${targetUserId}`);
  const targetSnap = await targetRef.get();
  if (!targetSnap.exists) {
    throw new ServerStaffPasswordError('not-found', `Staff user "${targetUserId}" not found.`);
  }

  const targetData = targetSnap.data() || {};
  if (targetData.deleted === true || targetData.is_deleted === true) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      `Cannot set or reset credentials for deleted staff account "${targetUserId}".`
    );
  }
  const currentTargetRole = normalizeRole(targetData.role) || 'staff';
  const currentTargetStatus = normalizeStatus(targetData);
  const currentIsActive = targetData.is_active !== false && currentTargetStatus === 'ACTIVE';
  const rawTargetEmail =
    typeof targetData.email === 'string' ? targetData.email.trim().toLowerCase() : '';
  const isTargetOwnerAccount =
    targetUserId === OWNER_USER_ID || rawTargetEmail === OWNER_ACCOUNT_EMAIL;
  const isTargetSuperAdmin = currentTargetRole === 'super_admin' || isTargetOwnerAccount;
  const isSelf = caller.userId === targetUserId;

  // Enforce strict Admin vs Super Admin authorization boundaries server-side
  const effectiveRole = hasRoleParam ? requestedRole : currentTargetRole;
  const roleChanged = effectiveRole !== currentTargetRole;

  let effectiveStatus = currentTargetStatus;
  if (hasStatusParam) {
    effectiveStatus = requestedStatus;
  } else if (hasIsActiveParam) {
    effectiveStatus = requestedIsActive ? 'ACTIVE' : 'INACTIVE';
  }
  const effectiveIsActive =
    hasIsActiveParam && !hasStatusParam
      ? Boolean(requestedIsActive)
      : effectiveStatus === 'ACTIVE';
  const statusChanged =
    effectiveStatus !== currentTargetStatus || effectiveIsActive !== currentIsActive;

  if (caller.role === 'admin') {
    if (isTargetSuperAdmin) {
      await recordAudit(deps, {
        eventType: 'ACCESS_DENIED',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: 'Admin attempted to modify a Super Admin or owner account.',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Admins cannot modify Super Admin or owner accounts.'
      );
    }
    if (hasRoleParam && requestedRole === 'super_admin') {
      await recordAudit(deps, {
        eventType: 'ACCESS_DENIED',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: 'Admin attempted to promote an account to Super Admin.',
      });
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Only a Super Admin can assign the Super Admin role.'
      );
    }
    if (isSelf && roleChanged) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Admins cannot modify their own role.'
      );
    }
    if (isSelf && (!effectiveIsActive || effectiveStatus !== 'ACTIVE')) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'Admins cannot deactivate or lock their own account.'
      );
    }
  } else {
    // Even Super Admins cannot accidentally demote or deactivate the protected owner account or themselves
    if (isTargetOwnerAccount && (!effectiveIsActive || effectiveStatus !== 'ACTIVE' || (hasRoleParam && requestedRole !== 'super_admin'))) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'The primary owner account cannot be deactivated or demoted.'
      );
    }
    if (isSelf && (roleChanged || !effectiveIsActive || effectiveStatus !== 'ACTIVE')) {
      throw new ServerStaffPasswordError(
        'permission-denied',
        'You cannot demote or deactivate your own active Super Admin account.'
      );
    }
  }

  const previousLoginIdNorm = normalizeLoginId(
    targetData.login_id_normalized || targetData.login_id
  );
  const effectiveLoginId = hasLoginIdParam ? requestedLoginId : previousLoginIdNorm;

  if (hasLoginIdParam) {
    await assertLoginIdIsUnique(deps.db, requestedLoginId, targetUserId);
  }

  if (rawTargetEmail.endsWith('@example.com') && !hasLoginIdParam && !effectiveLoginId) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Placeholder @example.com emails cannot be provisioned without a Login ID.'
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

  if (!resolvedProvisionEmail && !targetData.auth_uid) {
    throw new ServerStaffPasswordError(
      'failed-precondition',
      'Assign a Login ID or valid email address before provisioning login credentials.'
    );
  }

  const targetName =
    (typeof targetData.name === 'string' && targetData.name.trim()) ||
    effectiveLoginId ||
    resolvedProvisionEmail ||
    targetUserId;
  const shouldDisableAuth = effectiveStatus !== 'ACTIVE' || !effectiveIsActive;
  const existingUserDocAuthUid =
    typeof targetData.auth_uid === 'string' ? targetData.auth_uid.trim() : '';

  // FIX UID-ORPHANING BUG: Always preserve an existing Firebase Auth user matched by auth_uid,
  // regardless of whether the user has a synthetic email or their Login ID is being renamed.
  let existingAuthUser: StaffPasswordAuthUserRecord | null = null;
  if (existingUserDocAuthUid && VALID_DOC_ID_RE.test(existingUserDocAuthUid)) {
    try {
      existingAuthUser = await deps.auth.getUser(existingUserDocAuthUid);
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  if (!existingAuthUser && resolvedProvisionEmail) {
    try {
      existingAuthUser = await deps.auth.getUserByEmail(resolvedProvisionEmail);
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  if (!existingAuthUser && !hasNewPassword && !hasRoleParam && !hasStatusParam && !hasIsActiveParam) {
    throw new ServerStaffPasswordError(
      'invalid-argument',
      'Enter an initial login password (8 to 128 characters) to activate this Login ID.'
    );
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  let finalAuthUser: StaffPasswordAuthUserRecord;
  let action: 'updated_existing_uid' | 'created_new_uid';
  let needsExistingAuthUpdate = false;

  if (existingAuthUser) {
    // Defer Auth updateUser until after the Firestore transaction commits so a rolled-back
    // uniqueness/concurrency conflict cannot accidentally disable an existing account.
    finalAuthUser = existingAuthUser;
    needsExistingAuthUpdate = true;
    action = 'updated_existing_uid';
  } else {
    if (!resolvedProvisionEmail) {
      throw new ServerStaffPasswordError(
        'failed-precondition',
        'Assign a Login ID or valid email address before creating an authentication identity.'
      );
    }
    finalAuthUser = await deps.auth.createUser({
      email: resolvedProvisionEmail,
      displayName: targetName.slice(0, 120),
      disabled: shouldDisableAuth,
    });
    action = 'created_new_uid';
  }

  const hasGoogleProvider =
    finalAuthUser.providerData.some((p) => p.providerId === 'google.com') ||
    Boolean(targetData.google_linked);

  const authMapEmail = (
    hasRealTargetEmail
      ? rawTargetEmail
      : finalAuthUser.email || resolvedProvisionEmail
  )
    .trim()
    .toLowerCase();

  // Compute versioned scrypt credential BEFORE entering the transaction so CPU work stays outside tx.
  const credRef = deps.db.doc(`userCredentials/${targetUserId}`);
  const existingCredSnap = await credRef.get();
  const prevVersion =
    existingCredSnap.exists &&
    typeof existingCredSnap.data()?.password_version === 'number'
      ? (existingCredSnap.data()?.password_version as number)
      : 0;

  const mustChangePassword =
    hasNewPassword
      ? rawData?.mustChangePassword === false
        ? false
        : true
      : Boolean(
          existingCredSnap.exists
            ? existingCredSnap.data()?.must_change_password
            : targetData.must_change_password
        );

  const newCredentialRecord = hasNewPassword
    ? await hashPasswordScrypt(newPassword, {
        mustChangePassword,
        passwordVersion: prevVersion + 1,
        updatedAt: nowIso,
        updatedBy: caller.userId,
      })
    : null;

  const newLoginHash = hasLoginIdParam ? sha256Hex(requestedLoginId) : '';
  const oldLoginHash =
    hasLoginIdParam && previousLoginIdNorm && previousLoginIdNorm !== requestedLoginId
      ? sha256Hex(previousLoginIdNorm)
      : '';

  const nextCustomRoleId = roleChanged ? null : resolveCustomRoleIdFromUserData(targetData);

  const userUpdatePayload: Record<string, unknown> = {
    auth_uid: finalAuthUser.uid,
    google_linked: hasGoogleProvider,
    ...(hasLoginIdParam
      ? { login_id: requestedLoginId, login_id_normalized: requestedLoginId }
      : {}),
    ...(hasNewPassword
      ? {
          password_configured: true,
          must_change_password: mustChangePassword,
          password_updated_at: nowIso,
          activation_status: 'ACTIVE',
        }
      : {}),
    ...(hasRoleParam
      ? {
          role: effectiveRole,
          ...(roleChanged ? { custom_role_id: '', custom_role_name: '' } : {}),
        }
      : {}),
    ...(hasStatusParam || hasIsActiveParam
      ? { status: effectiveStatus, is_active: effectiveIsActive }
      : {}),
    ...(rawTargetEmail.endsWith('@example.com') || !rawTargetEmail
      ? authMapEmail
        ? { email: authMapEmail }
        : {}
      : {}),
  };

  const authMapPayload: Record<string, unknown> = {
    auth_uid: finalAuthUser.uid,
    userId: targetUserId,
    ...(authMapEmail ? { email: authMapEmail } : {}),
    ...(effectiveLoginId ? { login_id: effectiveLoginId } : {}),
    name: targetName.slice(0, 120),
    role: effectiveRole,
    custom_role_id: nextCustomRoleId ?? '',
    status: effectiveStatus,
    updated_at: nowIso,
  };

  // Transactional read-check-write:
  // 1. Re-verify Login ID index ownership atomically to prevent concurrent duplicate assignment.
  // 2. Re-verify password_version atomically to prevent overwriting a concurrent password update.
  // 3. Write new login index, credential, user doc, and auth map atomically.
  // 4. Delete old login index ONLY if still owned by targetUserId (inside the same transaction).
  const newLoginIndexRef = newLoginHash ? deps.db.doc(`userLoginIds/${newLoginHash}`) : null;
  const oldLoginIndexRef = oldLoginHash ? deps.db.doc(`userLoginIds/${oldLoginHash}`) : null;

  await runWithOptionalTransaction(deps.db, async (tx) => {
    const [txTargetSnap, txCredSnap, txNewIdxSnap, txOldIdxSnap] = await Promise.all([
      tx.get(targetRef),
      tx.get(credRef),
      newLoginIndexRef ? tx.get(newLoginIndexRef) : Promise.resolve(null),
      oldLoginIndexRef ? tx.get(oldLoginIndexRef) : Promise.resolve(null),
    ]);

    if (!txTargetSnap.exists) {
      throw new ServerStaffPasswordError('not-found', `Staff user "${targetUserId}" not found.`);
    }

    if (newLoginIndexRef && txNewIdxSnap && txNewIdxSnap.exists) {
      const existingOwner = String(txNewIdxSnap.data()?.userId || '').trim();
      if (existingOwner && existingOwner !== targetUserId) {
        throw new ServerStaffPasswordError(
          'already-exists',
          `Login ID "${requestedLoginId}" is already assigned to another user.`
        );
      }
    }

    const txCredPrevVersion =
      txCredSnap.exists && typeof txCredSnap.data()?.password_version === 'number'
        ? (txCredSnap.data()?.password_version as number)
        : 0;
    if (newCredentialRecord && txCredPrevVersion !== prevVersion) {
      throw new ServerStaffPasswordError(
        'failed-precondition',
        'Password credential was updated concurrently. Please retry.'
      );
    }

    // All writes follow after all reads (required by Firestore transactions)
    if (newLoginIndexRef) {
      tx.set(
        newLoginIndexRef,
        {
          login_id_hash: newLoginHash,
          login_id_normalized: requestedLoginId,
          userId: targetUserId,
          auth_uid: finalAuthUser.uid,
          updated_at: nowIso,
        },
        { merge: true }
      );
    }

    if (newCredentialRecord) {
      tx.set(credRef, { ...newCredentialRecord });
    }

    tx.update(targetRef, userUpdatePayload);
    tx.set(deps.db.doc(`userAuthMap/${finalAuthUser.uid}`), authMapPayload, { merge: true });

    if (oldLoginIndexRef && txOldIdxSnap && txOldIdxSnap.exists) {
      const oldOwner = String(txOldIdxSnap.data()?.userId || '').trim();
      if (!oldOwner || oldOwner === targetUserId) {
        if (typeof tx.delete === 'function') {
          tx.delete(oldLoginIndexRef);
        }
      }
    }
  });

  const partialFailures: SetStaffLoginPasswordPartialFailure[] = [];
  const formatErr = (err: unknown): string =>
    err instanceof Error && err.message ? err.message : String(err || 'Unknown error');

  // Apply Auth disabled/displayName update strictly AFTER Firestore transaction commits
  let authUpdated = !needsExistingAuthUpdate;
  if (needsExistingAuthUpdate) {
    try {
      finalAuthUser = await deps.auth.updateUser(finalAuthUser.uid, {
        disabled: shouldDisableAuth,
        displayName: finalAuthUser.displayName || targetName.slice(0, 120),
      });
      authUpdated = true;
    } catch (err) {
      partialFailures.push({
        step: 'auth_update',
        message: `Failed to update Firebase Auth account state: ${formatErr(err)}`,
        recoverable: true,
      });
    }
  }

  // Synchronize Firebase Auth custom claims while preserving unrelated existing claims
  let claimsSynced = false;
  if (typeof deps.auth.setCustomUserClaims === 'function') {
    try {
      const staffClaims = buildStaffCustomClaims({
        role: effectiveRole,
        userId: targetUserId,
        active: !shouldDisableAuth,
        customRoleId: nextCustomRoleId,
      });
      const mergedClaims = mergeStaffCustomClaims(finalAuthUser.customClaims, staffClaims);
      await deps.auth.setCustomUserClaims(finalAuthUser.uid, mergedClaims);
      claimsSynced = true;
    } catch (err) {
      partialFailures.push({
        step: 'claims_sync',
        message: `Failed to sync Firebase Auth custom claims: ${formatErr(err)}`,
        recoverable: true,
      });
    }
  }

  // Revoke refresh tokens on password reset, deactivation, or security-sensitive role/status changes
  const shouldRevokeSessions =
    hasNewPassword ||
    (statusChanged && shouldDisableAuth) ||
    roleChanged;

  let sessionsRevoked = false;
  if (shouldRevokeSessions && typeof deps.auth.revokeRefreshTokens === 'function') {
    try {
      await deps.auth.revokeRefreshTokens(finalAuthUser.uid);
      sessionsRevoked = true;
    } catch (err) {
      partialFailures.push({
        step: 'session_revocation',
        message: `Failed to revoke existing sessions: ${formatErr(err)}`,
        recoverable: true,
      });
    }
  }

  // Server-side audit logging (best-effort after commit; never logs passwords, hashes, or salts)
  try {
    if (hasNewPassword) {
      await recordAudit(deps, {
        eventType: 'PASSWORD_RESET',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} set/reset password${effectiveLoginId ? ` (Login ID: ${effectiveLoginId})` : ''} for ${targetName} on UID ${finalAuthUser.uid} (must_change_password=${mustChangePassword}, sessionsRevoked=${sessionsRevoked}, partialFailure=${partialFailures.length > 0}).`,
      });
    }

    if (statusChanged) {
      await recordAudit(deps, {
        eventType: shouldDisableAuth ? 'ACCOUNT_DEACTIVATED' : 'ACCOUNT_ACTIVATED',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} changed account status for ${targetName} from ${currentTargetStatus} to ${effectiveStatus} (sessionsRevoked=${sessionsRevoked}, partialFailure=${partialFailures.length > 0}).`,
      });
    }

    if (!hasNewPassword && !statusChanged) {
      await recordAudit(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} updated account metadata${effectiveLoginId ? ` (Login ID: ${effectiveLoginId})` : ''}${roleChanged ? ` (role: ${currentTargetRole} -> ${effectiveRole})` : ''} for ${targetName} on UID ${finalAuthUser.uid} (partialFailure=${partialFailures.length > 0}).`,
      });
    }
  } catch (err) {
    partialFailures.push({
      step: 'audit_log',
      message: `Failed to record audit log: ${formatErr(err)}`,
      recoverable: true,
    });
  }

  return {
    ok: true,
    userId: targetUserId,
    uid: finalAuthUser.uid,
    email: authMapEmail,
    ...(effectiveLoginId ? { loginId: effectiveLoginId } : {}),
    role: effectiveRole,
    status: effectiveStatus,
    mustChangePassword,
    action,
    preservedGoogleProvider: hasGoogleProvider,
    sessionsRevoked,
    claimsSynced,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus: {
      authUpdated,
      claimsSynced,
      sessionsRevoked,
    },
  };
}
