/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import {
  OWNER_ACCOUNT_EMAIL,
  type CallableAuthContext,
} from './softDeleteCRMQuotation.js';
import { normalizeLoginId } from './loginIdUtils.js';
import {
  buildStaffCustomClaims,
  mergeStaffCustomClaims,
  resolveCustomRoleIdFromUserData,
} from './passwordCredentials.js';
import {
  executeSetStaffLoginPassword,
  ServerStaffPasswordError,
} from './setStaffLoginPassword.js';
import {
  OWNER_USER_ID,
  ServerStaffAccountError,
  TRASH_CHUNK_MAX_BYTES,
  TRASH_INLINE_MAX_BYTES,
  TRASH_RETENTION_DAYS,
  type CreateStaffAccountRequest,
  type CreateStaffAccountResult,
  type DeactivateStaffAccountRequest,
  type DeactivateStaffAccountResult,
  type DeleteStaffAccountRequest,
  type DeleteStaffAccountResult,
  type LifecycleSyncStatus,
  type PartialFailureDetail,
  type ReactivateStaffAccountRequest,
  type ReactivateStaffAccountResult,
  type RevokeStaffSessionsRequest,
  type RevokeStaffSessionsResult,
  type StaffAccountLifecycleDeps,
  type StaffAccountRole,
  type StaffAccountStatus,
  type StaffAccountSummary,
  type StaffLifecycleAuditEventType,
  type TrashRelatedRecordDraft,
  type UpdateStaffAccountRequest,
  type UpdateStaffAccountResult,
  type VerifiedLifecycleCaller,
} from './staffAccountTypes.js';
import {
  assertCallerCanManageTarget,
  isPlaceholderEmail,
  isValidDocId,
  normalizeRole,
  normalizeUserStatus,
  resolveCanonicalAuthEmail,
  sanitizeValueForTrashSnapshot,
  sha256Hex,
  splitUtf8IntoTrashChunks,
  validateCreateStaffAccountInput,
  validateDeactivateStaffAccountInput,
  validateDeleteStaffAccountInput,
  validateReactivateStaffAccountInput,
  validateRevokeStaffSessionsInput,
  validateUpdateStaffAccountInput,
} from './staffAccountValidation.js';

export interface StaffAccountLifecycleExtendedDeps extends StaffAccountLifecycleDeps {
  deleteField?: () => unknown;
}

const IDEMPOTENCY_COLLECTION = 'authAccountIdempotency';

function generateSafeId(prefix: string): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safePrefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || 'Unknown error');
}

function isUserNotFoundAuthError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = errorMessage(err);
  return code === 'auth/user-not-found' || msg.includes('auth/user-not-found');
}

function mapPasswordError(err: ServerStaffPasswordError): ServerStaffAccountError {
  return new ServerStaffAccountError(err.code, err.message);
}

function buildUserSummary(userId: string, data: Record<string, unknown>): StaffAccountSummary {
  const status = normalizeUserStatus(data);
  const role = (normalizeRole(data.role) || 'carpenter') as StaffAccountRole;
  const loginId =
    typeof data.login_id === 'string' && data.login_id.trim()
      ? data.login_id.trim()
      : typeof data.login_id_normalized === 'string'
      ? data.login_id_normalized.trim()
      : '';
  const authUid =
    typeof data.auth_uid === 'string' && data.auth_uid.trim()
      ? data.auth_uid.trim()
      : undefined;
  const activationStatus =
    data.activation_status === 'ACTIVE' ? 'ACTIVE' : 'PENDING_ACTIVATION';

  return {
    id: userId,
    name: typeof data.name === 'string' ? data.name : '',
    email: typeof data.email === 'string' ? data.email : '',
    loginId,
    role,
    initials: typeof data.initials === 'string' ? data.initials : '',
    status,
    isActive: data.is_active !== false && status === 'ACTIVE',
    ...(authUid ? { authUid } : {}),
    passwordConfigured: Boolean(data.password_configured),
    mustChangePassword: Boolean(data.must_change_password),
    activationStatus,
    googleLinked: Boolean(data.google_linked),
    ...(typeof data.phone === 'string' && data.phone ? { phone: data.phone } : {}),
    ...(typeof data.hourly_rate === 'number' ? { hourlyRate: data.hourly_rate } : {}),
    ...(typeof data.notes === 'string' && data.notes ? { notes: data.notes } : {}),
    ...(Array.isArray(data.permissions)
      ? { permissions: data.permissions.filter((p): p is string => typeof p === 'string') }
      : {}),
    ...(typeof data.created_at === 'string' ? { createdAt: data.created_at } : {}),
    ...(typeof data.created_by === 'string' ? { createdBy: data.created_by } : {}),
    ...(typeof data.password_updated_at === 'string'
      ? { passwordUpdatedAt: data.password_updated_at }
      : {}),
    ...(typeof data.custom_role_id === 'string' ? { customRoleId: data.custom_role_id } : {}),
    ...(typeof data.custom_role_name === 'string' ? { customRoleName: data.custom_role_name } : {}),
    ...(typeof data.department === 'string' && data.department
      ? { department: data.department }
      : {}),
    ...(typeof data.role_updated_at === 'string' ? { roleUpdatedAt: data.role_updated_at } : {}),
    ...(typeof data.role_updated_by === 'string' ? { roleUpdatedBy: data.role_updated_by } : {}),
  };
}

function buildAuditDoc(
  deps: Pick<StaffAccountLifecycleDeps, 'nowMs' | 'serverTimestamp'>,
  entry: {
    eventType: StaffLifecycleAuditEventType;
    userId?: string;
    userEmail?: string;
    userRole?: string;
    targetResource?: string;
    details: string;
  }
): { id: string; data: Record<string, unknown> } {
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const id = generateSafeId('audit');
  return {
    id,
    data: {
      id,
      event_type: entry.eventType,
      ...(entry.userId ? { user_id: entry.userId.slice(0, 128) } : {}),
      ...(entry.userEmail ? { user_email: entry.userEmail.slice(0, 180) } : {}),
      ...(entry.userRole ? { user_role: entry.userRole.slice(0, 64) } : {}),
      ...(entry.targetResource ? { target_resource: entry.targetResource.slice(0, 128) } : {}),
      details: entry.details.slice(0, 1000),
      timestamp: nowIso,
      created_at_server: deps.serverTimestamp(),
    },
  };
}

function buildActivityDoc(
  deps: Pick<StaffAccountLifecycleDeps, 'serverTimestamp'>,
  params: {
    caller: VerifiedLifecycleCaller;
    action: 'CREATE' | 'UPDATE' | 'DELETE' | 'STATUS_CHANGE';
    targetUserId: string;
    targetLabel: string;
    summary: string;
    trashId?: string;
    metadata?: Record<string, string | number | boolean | null>;
  }
): { id: string; data: Record<string, unknown> } {
  const id = generateSafeId('act');
  return {
    id,
    data: {
      id,
      module: 'users',
      action: params.action,
      entityType: 'user',
      entityId: params.targetUserId,
      entityLabel: params.targetLabel.slice(0, 200),
      actorAuthUid: params.caller.uid,
      actorUserId: params.caller.userId,
      actorName: params.caller.name.slice(0, 120),
      actorEmail: params.caller.email.slice(0, 180),
      actorRole: params.caller.role,
      summary: params.summary.slice(0, 500),
      proof: {
        collection: 'users',
        documentId: params.targetUserId,
        ...(params.trashId ? { trashId: params.trashId } : {}),
      },
      ...(params.metadata ? { metadata: params.metadata } : {}),
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    },
  };
}

async function recordAuditBestEffort(
  deps: StaffAccountLifecycleExtendedDeps,
  entry: Parameters<typeof buildAuditDoc>[1],
  partialFailures?: PartialFailureDetail[]
): Promise<void> {
  try {
    const doc = buildAuditDoc(deps, entry);
    await deps.db.doc(`auditLogs/${doc.id}`).set(doc.data);
  } catch (err) {
    if (partialFailures) {
      partialFailures.push({
        step: 'audit_log',
        message: `Failed to write audit log (${entry.eventType}): ${errorMessage(err)}`,
        recoverable: true,
      });
    }
  }
}

function buildOperatorInviteDoc(params: {
  userId: string;
  name: string;
  initials: string;
  role: StaffAccountRole;
  status: StaffAccountStatus;
  passwordConfigured: boolean;
  nowIso: string;
}): Record<string, unknown> {
  return {
    userId: params.userId,
    name: params.name.slice(0, 120),
    initials: params.initials.slice(0, 6),
    role: params.role,
    status: params.status,
    password_configured: params.passwordConfigured,
    is_operator: params.role === 'cnc_operator',
    updated_at: params.nowIso,
  };
}

async function resolveVerifiedLifecycleCaller(
  authCtx: CallableAuthContext | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps,
  attemptedAction: string
): Promise<VerifiedLifecycleCaller> {
  if (!authCtx || !authCtx.uid || !isValidDocId(authCtx.uid)) {
    throw new ServerStaffAccountError('unauthenticated', 'Authentication is required.');
  }
  if (authCtx.token?.bhisezStaff === true && authCtx.token?.staffActive === false) {
    throw new ServerStaffAccountError('permission-denied', 'Caller staff session is inactive.');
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

    if (mapStatus !== 'ACTIVE' || !isValidDocId(userId)) {
      throw new ServerStaffAccountError(
        'permission-denied',
        'Caller account mapping is inactive or invalid.'
      );
    }
    if (mapAuthUid && mapAuthUid !== authCtx.uid) {
      throw new ServerStaffAccountError(
        'permission-denied',
        'Caller auth UID does not match account mapping.'
      );
    }
    if (mapEmail && tokenEmail && mapEmail !== tokenEmail) {
      throw new ServerStaffAccountError('permission-denied', 'Authenticated email mismatch.');
    }

    const userSnap = await deps.db.doc(`users/${userId}`).get();
    if (!userSnap.exists) {
      throw new ServerStaffAccountError('permission-denied', 'Caller staff profile not found.');
    }
    const userData = userSnap.data() || {};
    const userStatus = normalizeUserStatus(userData);
    const userRole = normalizeRole(userData.role);
    const userEmail =
      typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
    const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
    const userName =
      (typeof userData.name === 'string' && userData.name.trim()) ||
      (typeof mapData.name === 'string' && mapData.name.trim()) ||
      userEmail ||
      userId;

    if (
      userData.deleted === true ||
      userData.is_deleted === true ||
      userStatus !== 'ACTIVE' ||
      userData.is_active === false
    ) {
      throw new ServerStaffAccountError(
        'permission-denied',
        userData.deleted === true || userData.is_deleted === true
          ? 'Caller account has been deleted.'
          : `Caller account is ${userStatus}.`
      );
    }
    if (userAuthUid && userAuthUid !== authCtx.uid) {
      throw new ServerStaffAccountError(
        'permission-denied',
        'Caller profile UID does not match session.'
      );
    }
    if (userEmail && tokenEmail && userEmail !== tokenEmail) {
      throw new ServerStaffAccountError(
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
      throw new ServerStaffAccountError(
        'permission-denied',
        'Caller role mismatch between auth mapping and staff profile.'
      );
    }

    // Authoritative RBAC assignment check: prevent demoted admins from exercising stale role claims
    const assignmentSnap = await deps.db.doc(`userRoleAssignments/${userId}`).get();
    const assignmentRoleRaw = assignmentSnap.exists
      ? String(assignmentSnap.data()?.roleId || '').trim().toLowerCase()
      : '';
    const userCustomRoleRaw =
      typeof userData.custom_role_id === 'string' ? userData.custom_role_id.trim().toLowerCase() : '';
    const authoritativeNonOwnerRole = assignmentRoleRaw || userCustomRoleRaw;
    if (
      !isVerifiedOwnerCaller &&
      authoritativeNonOwnerRole &&
      !['admin', 'super_admin'].includes(authoritativeNonOwnerRole)
    ) {
      await recordAuditBestEffort(deps, {
        eventType: 'ACCESS_DENIED',
        userId,
        userEmail: userEmail || tokenEmail,
        userRole: authoritativeNonOwnerRole,
        details: `Unauthorized attempt to execute ${attemptedAction} (authoritative role '${authoritativeNonOwnerRole}' lacks Admin access).`,
      });
      throw new ServerStaffAccountError(
        'permission-denied',
        `Permission Denied: Role '${authoritativeNonOwnerRole}' is not authorized to manage staff accounts.`
      );
    }

    const effectiveRole: 'admin' | 'super_admin' | null = isVerifiedOwnerCaller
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
      await recordAuditBestEffort(deps, {
        eventType: 'ACCESS_DENIED',
        userId,
        userEmail: userEmail || tokenEmail,
        userRole: userRole || mapRole || 'unknown',
        details: `Unauthorized attempt to execute ${attemptedAction} (Admin or Super Admin required).`,
      });
      throw new ServerStaffAccountError(
        'permission-denied',
        'Only an active Admin or Super Admin can manage staff accounts.'
      );
    }

    return {
      uid: authCtx.uid,
      userId,
      name: userName,
      email: userEmail || tokenEmail,
      role: effectiveRole,
      isVerifiedOwner: isVerifiedOwnerCaller,
    };
  }

  if (isVerifiedOwner) {
    return {
      uid: authCtx.uid,
      userId: OWNER_USER_ID,
      name: 'Owner Administrator',
      email: OWNER_ACCOUNT_EMAIL,
      role: 'super_admin',
      isVerifiedOwner: true,
    };
  }

  await recordAuditBestEffort(deps, {
    eventType: 'ACCESS_DENIED',
    userId: authCtx.uid,
    userEmail: tokenEmail || undefined,
    details: `Unmapped account attempted to execute ${attemptedAction}.`,
  });
  throw new ServerStaffAccountError(
    'permission-denied',
    'Only an active Admin or Super Admin can manage staff accounts.'
  );
}

function makeIdempotencyDocId(
  action: string,
  callerUserId: string,
  idempotencyKey: string
): string {
  return sha256Hex(`${action}:${callerUserId}:${idempotencyKey}`);
}

function fingerprintPayload(payload: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify(payload));
}

async function checkExistingIdempotency<T>(
  deps: StaffAccountLifecycleExtendedDeps,
  action: string,
  callerUserId: string,
  idempotencyKey: string | undefined,
  requestFingerprint: string
): Promise<T | null> {
  if (!idempotencyKey) return null;
  const idempId = makeIdempotencyDocId(action, callerUserId, idempotencyKey);
  const snap = await deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`).get();
  if (!snap.exists) return null;

  const data = snap.data() || {};
  if (typeof data.request_hash === 'string' && data.request_hash !== requestFingerprint) {
    throw new ServerStaffAccountError(
      'failed-precondition',
      'Idempotency key was already used with a different request payload.'
    );
  }
  if (data.state === 'COMPLETED' && data.result && typeof data.result === 'object') {
    return data.result as T;
  }
  if (data.state === 'IN_PROGRESS') {
    throw new ServerStaffAccountError(
      'failed-precondition',
      'A request with this idempotency key is currently in progress. Please retry shortly.'
    );
  }
  return null;
}

async function synchronizePostCommitAuthState(
  deps: StaffAccountLifecycleExtendedDeps,
  params: {
    authUid: string;
    targetUserId: string;
    targetName: string;
    role: StaffAccountRole;
    customRoleId?: string | null;
    isActive: boolean;
    updateAuthUser: boolean;
    syncClaims: boolean;
    revokeTokens: boolean;
  }
): Promise<{
  syncStatus: LifecycleSyncStatus;
  partialFailures: PartialFailureDetail[];
}> {
  const syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  };
  const partialFailures: PartialFailureDetail[] = [];

  let existingClaims: Record<string, unknown> | undefined;
  let currentAuthDisplayName: string | undefined;

  if (params.updateAuthUser || params.syncClaims) {
    try {
      const authRecord = await deps.auth.getUser(params.authUid);
      existingClaims = authRecord.customClaims;
      currentAuthDisplayName = authRecord.displayName;
    } catch (err) {
      const authMissing = isUserNotFoundAuthError(err);
      if (authMissing) {
        partialFailures.push({
          step: 'auth_update',
          message: `Firebase Auth user "${params.authUid}" was already missing (auth/user-not-found); no Auth disable or session revocation required.`,
          recoverable: true,
        });
        return { syncStatus, partialFailures };
      }
      if (params.updateAuthUser) {
        partialFailures.push({
          step: 'auth_update',
          message: `Could not load Firebase Auth user "${params.authUid}": ${errorMessage(err)}`,
          recoverable: true,
        });
      }
      if (params.syncClaims) {
        partialFailures.push({
          step: 'claims_sync',
          message: `Skipped custom claims sync because Auth user "${params.authUid}" could not be loaded: ${errorMessage(err)}`,
          recoverable: true,
        });
      }
      if (params.revokeTokens && typeof deps.auth.revokeRefreshTokens === 'function') {
        try {
          await deps.auth.revokeRefreshTokens(params.authUid);
          syncStatus.sessionsRevoked = true;
        } catch (revErr) {
          if (!isUserNotFoundAuthError(revErr)) {
            partialFailures.push({
              step: 'session_revocation',
              message: `Failed to revoke refresh tokens: ${errorMessage(revErr)}`,
              recoverable: true,
            });
          }
        }
      }
      return { syncStatus, partialFailures };
    }
  }

  if (params.updateAuthUser) {
    try {
      await deps.auth.updateUser(params.authUid, {
        disabled: !params.isActive,
        displayName: params.targetName.slice(0, 120) || currentAuthDisplayName,
      });
      syncStatus.authUpdated = true;
    } catch (err) {
      partialFailures.push({
        step: 'auth_update',
        message: `Failed to update Firebase Auth user state: ${errorMessage(err)}`,
        recoverable: true,
      });
    }
  }

  if (params.syncClaims) {
    if (typeof deps.auth.setCustomUserClaims === 'function') {
      try {
        const staffClaims = buildStaffCustomClaims({
          role: params.role,
          userId: params.targetUserId,
          active: params.isActive,
          customRoleId: params.customRoleId,
        });
        const mergedClaims = mergeStaffCustomClaims(existingClaims, staffClaims);
        await deps.auth.setCustomUserClaims(params.authUid, mergedClaims);
        syncStatus.claimsSynced = true;
      } catch (err) {
        partialFailures.push({
          step: 'claims_sync',
          message: `Failed to synchronize custom claims: ${errorMessage(err)}`,
          recoverable: true,
        });
      }
    } else {
      partialFailures.push({
        step: 'claims_sync',
        message: 'Custom claims service is unavailable on Auth admin dependency.',
        recoverable: true,
      });
    }
  }

  if (params.revokeTokens) {
    if (typeof deps.auth.revokeRefreshTokens === 'function') {
      try {
        await deps.auth.revokeRefreshTokens(params.authUid);
        syncStatus.sessionsRevoked = true;
      } catch (err) {
        partialFailures.push({
          step: 'session_revocation',
          message: `Failed to revoke refresh tokens: ${errorMessage(err)}`,
          recoverable: true,
        });
      }
    } else {
      partialFailures.push({
        step: 'session_revocation',
        message: 'Refresh token revocation is unavailable on Auth admin dependency.',
        recoverable: true,
      });
    }
  }

  return { syncStatus, partialFailures };
}

async function assertContactEmailUnique(
  deps: StaffAccountLifecycleExtendedDeps,
  email: string,
  excludeUserId?: string
): Promise<void> {
  if (!email || isPlaceholderEmail(email)) return;
  const querySnap = await deps.db
    .collection('users')
    .where('email', '==', email)
    .limit(5)
    .get();
  for (const docSnap of querySnap.docs) {
    if (!excludeUserId || docSnap.id !== excludeUserId) {
      throw new ServerStaffAccountError(
        'already-exists',
        `Contact email "${email}" is already assigned to another staff account.`
      );
    }
  }
}

async function assertLoginIdUnique(
  deps: StaffAccountLifecycleExtendedDeps,
  loginIdNormalized: string,
  excludeUserId?: string
): Promise<void> {
  const loginHash = sha256Hex(loginIdNormalized);
  const idxSnap = await deps.db.doc(`userLoginIds/${loginHash}`).get();
  if (idxSnap.exists) {
    const owner = String(idxSnap.data()?.userId || '').trim();
    if (owner && (!excludeUserId || owner !== excludeUserId)) {
      throw new ServerStaffAccountError(
        'already-exists',
        `Login ID "${loginIdNormalized}" is already assigned to another user.`
      );
    }
  }

  const querySnap = await deps.db
    .collection('users')
    .where('login_id_normalized', '==', loginIdNormalized)
    .limit(5)
    .get();
  for (const docSnap of querySnap.docs) {
    if (!excludeUserId || docSnap.id !== excludeUserId) {
      throw new ServerStaffAccountError(
        'already-exists',
        `Login ID "${loginIdNormalized}" is already assigned to another user.`
      );
    }
  }
}

// ===========================================================================
// 1. createStaffAccount
// ===========================================================================

export async function executeCreateStaffAccount(
  authCtx: CallableAuthContext | null | undefined,
  rawData: CreateStaffAccountRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<CreateStaffAccountResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'createStaffAccount');
  const input = validateCreateStaffAccountInput(rawData);

  const targetUserId = input.userId || `user_${randomBytes(4).toString('hex')}`;

  const authz = assertCallerCanManageTarget({
    caller,
    targetUserId,
    targetEmail: input.contactEmail,
    requestedRole: input.role,
    requestedStatus: input.status,
    action: 'create',
  });
  if (authz.deniedReason) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: targetUserId,
      details: authz.deniedReason,
    });
    throw new ServerStaffAccountError('permission-denied', authz.deniedReason);
  }

  const canonicalEmail = resolveCanonicalAuthEmail({
    contactEmail: input.contactEmail,
    loginIdNormalized: input.loginIdNormalized,
  });

  const requestFingerprint = fingerprintPayload({
    op: 'createStaffAccount',
    userId: input.userId || null,
    name: input.name,
    loginIdNormalized: input.loginIdNormalized,
    email: canonicalEmail,
    role: input.role,
    initials: input.initials,
    status: input.status,
    hasPassword: Boolean(input.initialPassword),
    mustChangePassword: input.mustChangePassword,
  });

  const replayed = await checkExistingIdempotency<CreateStaffAccountResult>(
    deps,
    'createStaffAccount',
    caller.userId,
    input.idempotencyKey,
    requestFingerprint
  );
  if (replayed) {
    return { ...replayed, idempotentReplay: true };
  }

  // Pre-flight uniqueness checks before starting any Auth/Firestore writes
  await assertLoginIdUnique(deps, input.loginIdNormalized);
  if (input.contactEmail) {
    await assertContactEmailUnique(deps, input.contactEmail);
  }

  // Check whether an Auth account already existed for this email so rollback never deletes a pre-existing identity
  let authUserExistedBefore = false;
  if (input.initialPassword) {
    try {
      await deps.auth.getUserByEmail(canonicalEmail);
      authUserExistedBefore = true;
    } catch (err) {
      if (!isUserNotFoundAuthError(err)) {
        throw err;
      }
    }
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const loginHash = sha256Hex(input.loginIdNormalized);
  const inviteHash = input.contactEmail ? sha256Hex(input.contactEmail) : null;
  const idempId = input.idempotencyKey
    ? makeIdempotencyDocId('createStaffAccount', caller.userId, input.idempotencyKey)
    : null;

  const userRef = deps.db.doc(`users/${targetUserId}`);
  const loginIdxRef = deps.db.doc(`userLoginIds/${loginHash}`);
  const inviteRef = inviteHash ? deps.db.doc(`operatorInvites/${inviteHash}`) : null;
  const idempRef = idempId ? deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`) : null;

  const isActive = input.status === 'ACTIVE';
  const newUserDoc: Record<string, unknown> = {
    id: targetUserId,
    name: input.name,
    email: canonicalEmail,
    login_id: input.loginId,
    login_id_normalized: input.loginIdNormalized,
    role: input.role,
    initials: input.initials,
    status: input.status,
    is_active: isActive,
    password_configured: false,
    activation_status: 'PENDING_ACTIVATION',
    google_linked: false,
    last_seen: 'Never active yet',
    created_at: nowIso,
    created_by: caller.userId,
    ...(input.phone ? { phone: input.phone } : {}),
    ...(input.department ? { department: input.department } : {}),
    ...(input.hourlyRate !== undefined ? { hourly_rate: input.hourlyRate } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
    ...(input.permissions ? { permissions: input.permissions } : {}),
  };

  // Phase 1: Atomically create /users, reserve /userLoginIds, optional /operatorInvites, and idempotency lock
  await deps.db.runTransaction(async (tx) => {
    const [existingUserSnap, existingIdxSnap, existingInviteSnap, existingIdempSnap] =
      await Promise.all([
        tx.get(userRef),
        tx.get(loginIdxRef),
        inviteRef ? tx.get(inviteRef) : Promise.resolve(null),
        idempRef ? tx.get(idempRef) : Promise.resolve(null),
      ]);

    if (existingIdempSnap && existingIdempSnap.exists) {
      const idempData = existingIdempSnap.data() || {};
      if (idempData.request_hash !== requestFingerprint) {
        throw new ServerStaffAccountError(
          'failed-precondition',
          'Idempotency key was already used with a different request payload.'
        );
      }
      throw new ServerStaffAccountError(
        'failed-precondition',
        'Duplicate request detected for this idempotency key.'
      );
    }

    if (existingUserSnap.exists) {
      throw new ServerStaffAccountError(
        'already-exists',
        `A staff account with user ID "${targetUserId}" already exists.`
      );
    }

    if (existingIdxSnap.exists) {
      const owner = String(existingIdxSnap.data()?.userId || '').trim();
      if (owner && owner !== targetUserId) {
        throw new ServerStaffAccountError(
          'already-exists',
          `Login ID "${input.loginIdNormalized}" is already assigned to another user.`
        );
      }
    }

    // All writes follow after all reads
    tx.set(userRef, newUserDoc);
    tx.set(loginIdxRef, {
      login_id_hash: loginHash,
      login_id_normalized: input.loginIdNormalized,
      userId: targetUserId,
      updated_at: nowIso,
    });

    if (inviteRef && input.contactEmail && (!existingInviteSnap || !existingInviteSnap.exists)) {
      tx.set(
        inviteRef,
        buildOperatorInviteDoc({
          userId: targetUserId,
          name: input.name,
          initials: input.initials,
          role: input.role,
          status: input.status,
          passwordConfigured: false,
          nowIso,
        })
      );
    }

    if (idempRef) {
      tx.set(idempRef, {
        action: 'createStaffAccount',
        caller_user_id: caller.userId,
        request_hash: requestFingerprint,
        state: 'IN_PROGRESS',
        target_user_id: targetUserId,
        updated_at: nowIso,
      });
    }
  });

  // Phase 2: If initialPassword is provided, delegate Auth + credential provisioning to setStaffLoginPassword
  const partialFailures: PartialFailureDetail[] = [];
  let syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  };
  let finalAuthUid: string | undefined;
  let authAccountCreated = false;
  let passwordConfigured = false;
  let mustChangePassword = false;
  let activationStatus: 'ACTIVE' | 'PENDING_ACTIVATION' = 'PENDING_ACTIVATION';

  if (input.initialPassword) {
    try {
      const credResult = await executeSetStaffLoginPassword(
        authCtx,
        {
          userId: targetUserId,
          loginId: input.loginIdNormalized,
          newPassword: input.initialPassword,
          mustChangePassword: input.mustChangePassword,
          role: input.role,
          status: input.status,
          isActive,
        },
        deps
      );

      finalAuthUid = credResult.uid;
      authAccountCreated = credResult.action === 'created_new_uid';
      passwordConfigured = true;
      mustChangePassword = credResult.mustChangePassword;
      activationStatus = 'ACTIVE';
      syncStatus = {
        authUpdated: true,
        claimsSynced: credResult.claimsSynced,
        sessionsRevoked: credResult.sessionsRevoked,
      };

      if (!credResult.claimsSynced) {
        partialFailures.push({
          step: 'claims_sync',
          message: 'Account was created, but custom claims were not synchronized.',
          recoverable: true,
        });
      }

      if (inviteRef && input.contactEmail) {
        await inviteRef.set(
          buildOperatorInviteDoc({
            userId: targetUserId,
            name: input.name,
            initials: input.initials,
            role: input.role,
            status: input.status,
            passwordConfigured: true,
            nowIso,
          }),
          { merge: true }
        );
      }
    } catch (credErr) {
      // Compensating rollback for cross-service failure
      const rollbackErrors: string[] = [];

      // 1. Delete newly created Firebase Auth user if it did not exist before this call
      if (!authUserExistedBefore && typeof deps.auth.deleteUser === 'function') {
        try {
          const orphanAuth = await deps.auth.getUserByEmail(canonicalEmail);
          const orphanStaffUserId =
            typeof orphanAuth.customClaims?.staffUserId === 'string'
              ? orphanAuth.customClaims.staffUserId
              : '';
          if (!orphanStaffUserId || orphanStaffUserId === targetUserId) {
            await deps.auth.deleteUser(orphanAuth.uid);
          }
        } catch (authRbErr) {
          if (!isUserNotFoundAuthError(authRbErr)) {
            rollbackErrors.push(`Auth rollback failed: ${errorMessage(authRbErr)}`);
          }
        }
      }

      // 2. Delete newly created Firestore draft documents inside a transaction
      try {
        await deps.db.runTransaction(async (tx) => {
          const [rbUserSnap, rbIdxSnap, rbInviteSnap, rbCredSnap, rbIdempSnap] =
            await Promise.all([
              tx.get(userRef),
              tx.get(loginIdxRef),
              inviteRef ? tx.get(inviteRef) : Promise.resolve(null),
              tx.get(deps.db.doc(`userCredentials/${targetUserId}`)),
              idempRef ? tx.get(idempRef) : Promise.resolve(null),
            ]);

          const rbUserData = rbUserSnap.exists ? rbUserSnap.data() || {} : null;
          const isOurDraft =
            rbUserData !== null &&
            rbUserData.created_at === nowIso &&
            rbUserData.created_by === caller.userId;

          if (isOurDraft) {
            const linkedUid =
              typeof rbUserData.auth_uid === 'string' && rbUserData.auth_uid.trim()
                ? rbUserData.auth_uid.trim()
                : '';
            if (linkedUid && !authUserExistedBefore) {
              tx.delete(deps.db.doc(`userAuthMap/${linkedUid}`));
            }
            if (rbCredSnap.exists) {
              tx.delete(deps.db.doc(`userCredentials/${targetUserId}`));
            }
            tx.delete(userRef);
          }

          if (rbIdxSnap.exists && String(rbIdxSnap.data()?.userId || '') === targetUserId) {
            tx.delete(loginIdxRef);
          }

          if (
            inviteRef &&
            rbInviteSnap &&
            rbInviteSnap.exists &&
            String(rbInviteSnap.data()?.userId || '') === targetUserId &&
            rbInviteSnap.data()?.updated_at === nowIso
          ) {
            tx.delete(inviteRef);
          }

          if (idempRef && rbIdempSnap && rbIdempSnap.exists) {
            tx.delete(idempRef);
          }
        });
      } catch (fsRbErr) {
        rollbackErrors.push(`Firestore rollback failed: ${errorMessage(fsRbErr)}`);
      }

      const baseErr =
        credErr instanceof ServerStaffPasswordError
          ? mapPasswordError(credErr)
          : new ServerStaffAccountError(
              'internal',
              `Failed to provision login credentials: ${errorMessage(credErr)}`
            );

      await recordAuditBestEffort(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: targetUserId,
        details: `createStaffAccount failed during credential provisioning and triggered rollback (${rollbackErrors.length ? `partial rollback errors: ${rollbackErrors.join('; ')}` : 'clean rollback completed'}). Reason: ${baseErr.message}`,
      });

      if (rollbackErrors.length > 0) {
        throw new ServerStaffAccountError(
          baseErr.code,
          `${baseErr.message} Warning: compensating rollback encountered errors: ${rollbackErrors.join('; ')}`,
          {
            rolledBack: false,
            rollbackErrors,
            userId: targetUserId,
          }
        );
      }

      throw new ServerStaffAccountError(baseErr.code, baseErr.message, {
        rolledBack: true,
        userId: targetUserId,
      });
    }
  }

  // Finalize snapshot, audit trail, activity timeline, and idempotency result
  const finalUserSnap = await userRef.get();
  const finalUserData = finalUserSnap.data() || newUserDoc;
  const userSummary = buildUserSummary(targetUserId, finalUserData);

  const result: CreateStaffAccountResult = {
    ok: true,
    userId: targetUserId,
    ...(finalAuthUid ? { authUid: finalAuthUid } : {}),
    loginId: input.loginIdNormalized,
    email: userSummary.email || canonicalEmail,
    role: input.role,
    status: input.status,
    passwordConfigured,
    mustChangePassword,
    activationStatus,
    authAccountCreated,
    idempotentReplay: false,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus,
    user: userSummary,
  };

  try {
    const auditDoc = buildAuditDoc(deps, {
      eventType: 'USER_CREATED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: targetUserId,
      details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} created staff account "${input.name}" (Login ID: ${input.loginIdNormalized}, role: ${input.role}, status: ${input.status}, passwordConfigured=${passwordConfigured}${finalAuthUid ? `, authUid=${finalAuthUid}` : ''}).`,
    });
    const activityDoc = buildActivityDoc(deps, {
      caller,
      action: 'CREATE',
      targetUserId,
      targetLabel: `${input.name} (${input.loginIdNormalized})`,
      summary: `Created staff account ${input.name} (${input.role}, ${input.status})`,
      metadata: {
        role: input.role,
        status: input.status,
        passwordConfigured,
        authAccountCreated,
      },
    });
    await deps.db.runTransaction(async (tx) => {
      tx.set(deps.db.doc(`auditLogs/${auditDoc.id}`), auditDoc.data);
      tx.set(deps.db.doc(`activityTimeline/${activityDoc.id}`), activityDoc.data);
      if (idempRef) {
        tx.set(idempRef, {
          action: 'createStaffAccount',
          caller_user_id: caller.userId,
          request_hash: requestFingerprint,
          state: 'COMPLETED',
          target_user_id: targetUserId,
          result,
          updated_at: nowIso,
        });
      }
    });
  } catch (err) {
    result.partialFailure = true;
    result.partialFailures.push({
      step: 'audit_log',
      message: `Account was created, but failed to persist audit/idempotency record: ${errorMessage(err)}`,
      recoverable: true,
    });
  }

  return result;
}

// ===========================================================================
// 2. updateStaffAccount
// ===========================================================================

export async function executeUpdateStaffAccount(
  authCtx: CallableAuthContext | null | undefined,
  rawData: UpdateStaffAccountRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<UpdateStaffAccountResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'updateStaffAccount');
  const input = validateUpdateStaffAccountInput(rawData);

  const requestFingerprint = fingerprintPayload({
    op: 'updateStaffAccount',
    ...input,
  });
  const replayed = await checkExistingIdempotency<UpdateStaffAccountResult>(
    deps,
    'updateStaffAccount',
    caller.userId,
    input.idempotencyKey,
    requestFingerprint
  );
  if (replayed) {
    return { ...replayed, idempotentReplay: true };
  }

  const targetRef = deps.db.doc(`users/${input.userId}`);
  const initialSnap = await targetRef.get();
  if (!initialSnap.exists) {
    throw new ServerStaffAccountError('not-found', `Staff user "${input.userId}" not found.`);
  }
  const initialData = initialSnap.data() || {};
  const initialRole = (normalizeRole(initialData.role) || 'carpenter') as StaffAccountRole;
  const initialEmail =
    typeof initialData.email === 'string' ? initialData.email.trim().toLowerCase() : '';

  const authz = assertCallerCanManageTarget({
    caller,
    targetUserId: input.userId,
    targetEmail: initialEmail,
    currentTargetRole: initialRole,
    requestedRole: input.role,
    requestedStatus: input.status,
    requestedIsActive: input.isActive,
    action: 'update',
  });
  if (authz.deniedReason) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: authz.deniedReason,
    });
    throw new ServerStaffAccountError('permission-denied', authz.deniedReason);
  }

  // Uniqueness pre-checks
  if (input.loginIdNormalized) {
    await assertLoginIdUnique(deps, input.loginIdNormalized, input.userId);
  }
  if (typeof input.contactEmail === 'string' && input.contactEmail) {
    await assertContactEmailUnique(deps, input.contactEmail, input.userId);
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const idempId = input.idempotencyKey
    ? makeIdempotencyDocId('updateStaffAccount', caller.userId, input.idempotencyKey)
    : null;
  const idempRef = idempId ? deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`) : null;

  const deleteSentinel = deps.deleteField ? deps.deleteField() : undefined;

  const txOutcome = await deps.db.runTransaction(async (tx) => {
    const txTargetSnap = await tx.get(targetRef);
    if (!txTargetSnap.exists) {
      throw new ServerStaffAccountError('not-found', `Staff user "${input.userId}" not found.`);
    }
    const currentData = txTargetSnap.data() || {};
    const prevRole = (normalizeRole(currentData.role) || 'carpenter') as StaffAccountRole;
    const prevStatus = normalizeUserStatus(currentData);
    const prevIsActive = currentData.is_active !== false && prevStatus === 'ACTIVE';
    const prevLoginNorm = normalizeLoginId(
      currentData.login_id_normalized || currentData.login_id
    );
    const prevEmail =
      typeof currentData.email === 'string' ? currentData.email.trim().toLowerCase() : '';
    const authUid =
      typeof currentData.auth_uid === 'string' && currentData.auth_uid.trim()
        ? currentData.auth_uid.trim()
        : undefined;

    // Re-check authorization inside transaction against live target state
    const txAuthz = assertCallerCanManageTarget({
      caller,
      targetUserId: input.userId,
      targetEmail: prevEmail,
      currentTargetRole: prevRole,
      requestedRole: input.role,
      requestedStatus: input.status,
      requestedIsActive: input.isActive,
      action: 'update',
    });
    if (txAuthz.deniedReason) {
      throw new ServerStaffAccountError('permission-denied', txAuthz.deniedReason);
    }

    const effectiveLoginNorm =
      input.loginIdNormalized !== undefined ? input.loginIdNormalized : prevLoginNorm;
    const loginIdChanged =
      input.loginIdNormalized !== undefined && input.loginIdNormalized !== prevLoginNorm;

    const newLoginHash = input.loginIdNormalized ? sha256Hex(input.loginIdNormalized) : '';
    const oldLoginHash =
      loginIdChanged && prevLoginNorm ? sha256Hex(prevLoginNorm) : '';

    const nextEmail =
      input.contactEmail !== undefined || loginIdChanged
        ? resolveCanonicalAuthEmail({
            contactEmail: input.contactEmail,
            existingEmail: prevEmail,
            loginIdNormalized: effectiveLoginNorm || undefined,
          })
        : prevEmail;
    const emailChanged = Boolean(nextEmail) && nextEmail !== prevEmail;

    const newInviteHash =
      emailChanged && nextEmail && !isPlaceholderEmail(nextEmail)
        ? sha256Hex(nextEmail)
        : '';
    const oldInviteHash =
      emailChanged && prevEmail && !isPlaceholderEmail(prevEmail)
        ? sha256Hex(prevEmail)
        : '';

    const newLoginRef = newLoginHash ? deps.db.doc(`userLoginIds/${newLoginHash}`) : null;
    const oldLoginRef = oldLoginHash ? deps.db.doc(`userLoginIds/${oldLoginHash}`) : null;
    const authMapRef = authUid ? deps.db.doc(`userAuthMap/${authUid}`) : null;
    const newInviteRef = newInviteHash ? deps.db.doc(`operatorInvites/${newInviteHash}`) : null;
    const oldInviteRef = oldInviteHash ? deps.db.doc(`operatorInvites/${oldInviteHash}`) : null;

    // Reads before writes
    const [newIdxSnap, oldIdxSnap, authMapSnap, oldInviteSnap] = await Promise.all([
      newLoginRef ? tx.get(newLoginRef) : Promise.resolve(null),
      oldLoginRef ? tx.get(oldLoginRef) : Promise.resolve(null),
      authMapRef ? tx.get(authMapRef) : Promise.resolve(null),
      oldInviteRef ? tx.get(oldInviteRef) : Promise.resolve(null),
    ]);

    if (newLoginRef && newIdxSnap && newIdxSnap.exists) {
      const owner = String(newIdxSnap.data()?.userId || '').trim();
      if (owner && owner !== input.userId) {
        throw new ServerStaffAccountError(
          'already-exists',
          `Login ID "${input.loginIdNormalized}" is already assigned to another user.`
        );
      }
    }

    const effectiveRole: StaffAccountRole = input.role ?? prevRole;
    const roleChanged = effectiveRole !== prevRole;

    let effectiveStatus: StaffAccountStatus = prevStatus;
    if (input.status !== undefined) {
      effectiveStatus = input.status;
    } else if (input.isActive !== undefined) {
      effectiveStatus = input.isActive ? 'ACTIVE' : 'INACTIVE';
    }
    const effectiveIsActive =
      input.isActive !== undefined && input.status === undefined
        ? input.isActive
        : effectiveStatus === 'ACTIVE';
    const statusChanged = effectiveStatus !== prevStatus || effectiveIsActive !== prevIsActive;

    const effectiveName = input.name ?? (typeof currentData.name === 'string' ? currentData.name : '');
    const effectiveInitials =
      input.initials ?? (typeof currentData.initials === 'string' ? currentData.initials : '');
    const nameChanged = input.name !== undefined && input.name !== currentData.name;
    const initialsChanged =
      input.initials !== undefined && input.initials !== currentData.initials;

    const userUpdate: Record<string, unknown> = {};
    const changedFields: string[] = [];

    if (nameChanged) {
      userUpdate.name = effectiveName;
      changedFields.push('name');
    }
    if (input.loginId !== undefined && input.loginIdNormalized !== undefined) {
      if (loginIdChanged || currentData.login_id !== input.loginId) {
        userUpdate.login_id = input.loginId;
        userUpdate.login_id_normalized = input.loginIdNormalized;
        changedFields.push('login_id');
      }
    }
    if (emailChanged) {
      userUpdate.email = nextEmail;
      changedFields.push('email');
    }
    if (roleChanged) {
      userUpdate.role = effectiveRole;
      userUpdate.custom_role_id = '';
      userUpdate.custom_role_name = '';
      changedFields.push('role');
    }
    if (initialsChanged) {
      userUpdate.initials = effectiveInitials;
      changedFields.push('initials');
    }
    if (statusChanged) {
      userUpdate.status = effectiveStatus;
      userUpdate.is_active = effectiveIsActive;
      changedFields.push('status');
    }
    if (input.phone !== undefined) {
      if (input.phone === null) {
        if (currentData.phone !== undefined) {
          userUpdate.phone = deleteSentinel !== undefined ? deleteSentinel : '';
          changedFields.push('phone');
        }
      } else if (input.phone !== currentData.phone) {
        userUpdate.phone = input.phone;
        changedFields.push('phone');
      }
    }
    if (input.department !== undefined) {
      if (input.department === null) {
        if (currentData.department !== undefined) {
          userUpdate.department = deleteSentinel !== undefined ? deleteSentinel : '';
          changedFields.push('department');
        }
      } else if (input.department !== currentData.department) {
        userUpdate.department = input.department;
        changedFields.push('department');
      }
    }
    if (input.hourlyRate !== undefined) {
      if (input.hourlyRate === null) {
        if (currentData.hourly_rate !== undefined && deleteSentinel !== undefined) {
          userUpdate.hourly_rate = deleteSentinel;
          changedFields.push('hourly_rate');
        }
      } else if (input.hourlyRate !== currentData.hourly_rate) {
        userUpdate.hourly_rate = input.hourlyRate;
        changedFields.push('hourly_rate');
      }
    }
    if (input.notes !== undefined) {
      if (input.notes === null) {
        if (currentData.notes !== undefined) {
          userUpdate.notes = deleteSentinel !== undefined ? deleteSentinel : '';
          changedFields.push('notes');
        }
      } else if (input.notes !== currentData.notes) {
        userUpdate.notes = input.notes;
        changedFields.push('notes');
      }
    }
    if (input.permissions !== undefined) {
      const prevPerms = Array.isArray(currentData.permissions) ? currentData.permissions : [];
      if (JSON.stringify(prevPerms) !== JSON.stringify(input.permissions)) {
        userUpdate.permissions = input.permissions;
        changedFields.push('permissions');
      }
    }

    const changed = changedFields.length > 0;
    const nextMergedUserData: Record<string, unknown> = { ...currentData };
    for (const [k, v] of Object.entries(userUpdate)) {
      if (deleteSentinel !== undefined && v === deleteSentinel) {
        delete nextMergedUserData[k];
      } else {
        nextMergedUserData[k] = v;
      }
    }

    const needsAuthMapSync =
      Boolean(authMapRef) &&
      (changed || !authMapSnap || !authMapSnap.exists);

    if (changed) {
      tx.update(targetRef, userUpdate);
    }

    // Write new login index BEFORE deleting old login index
    if (newLoginRef && (loginIdChanged || !newIdxSnap || !newIdxSnap.exists)) {
      tx.set(
        newLoginRef,
        {
          login_id_hash: newLoginHash,
          login_id_normalized: input.loginIdNormalized,
          userId: input.userId,
          ...(authUid ? { auth_uid: authUid } : {}),
          updated_at: nowIso,
        },
        { merge: true }
      );
    }
    if (oldLoginRef && oldIdxSnap && oldIdxSnap.exists) {
      const oldOwner = String(oldIdxSnap.data()?.userId || '').trim();
      if (!oldOwner || oldOwner === input.userId) {
        tx.delete(oldLoginRef);
      }
    }

    // Keep /userAuthMap/{authUid} strictly consistent when auth_uid exists
    if (authMapRef && authUid && needsAuthMapSync) {
      const mapPayload: Record<string, unknown> = {
        auth_uid: authUid,
        userId: input.userId,
        ...(nextEmail ? { email: nextEmail } : {}),
        ...(effectiveLoginNorm ? { login_id: effectiveLoginNorm } : {}),
        name: effectiveName.slice(0, 120),
        role: effectiveRole,
        custom_role_id: roleChanged ? '' : resolveCustomRoleIdFromUserData(nextMergedUserData) ?? '',
        status: effectiveStatus,
        updated_at: nowIso,
      };
      tx.set(authMapRef, mapPayload, { merge: true });
    }

    // Update operator invite if real contact email exists
    if (changed && nextEmail && !isPlaceholderEmail(nextEmail)) {
      const inviteRef = newInviteRef || deps.db.doc(`operatorInvites/${sha256Hex(nextEmail)}`);
      tx.set(
        inviteRef,
        buildOperatorInviteDoc({
          userId: input.userId,
          name: effectiveName,
          initials: effectiveInitials,
          role: effectiveRole,
          status: effectiveStatus,
          passwordConfigured: Boolean(currentData.password_configured),
          nowIso,
        }),
        { merge: true }
      );
    }
    if (
      oldInviteRef &&
      oldInviteSnap &&
      oldInviteSnap.exists &&
      String(oldInviteSnap.data()?.userId || '') === input.userId
    ) {
      tx.delete(oldInviteRef);
    }

    if (changed) {
      const eventType: StaffLifecycleAuditEventType = statusChanged
        ? effectiveIsActive
          ? 'ACCOUNT_ACTIVATED'
          : 'ACCOUNT_DEACTIVATED'
        : roleChanged
        ? 'ROLE_CHANGED'
        : 'USER_MODIFIED';

      const auditDoc = buildAuditDoc(deps, {
        eventType,
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} updated staff account "${effectiveName}" (fields: ${changedFields.join(', ')}; role: ${prevRole}->${effectiveRole}; status: ${prevStatus}->${effectiveStatus}).`,
      });
      const activityDoc = buildActivityDoc(deps, {
        caller,
        action: statusChanged ? 'STATUS_CHANGE' : 'UPDATE',
        targetUserId: input.userId,
        targetLabel: `${effectiveName} (${effectiveLoginNorm || input.userId})`,
        summary: `Updated staff account ${effectiveName} (${changedFields.join(', ')})`,
        metadata: {
          changedFields: changedFields.join(','),
          role: effectiveRole,
          status: effectiveStatus,
          roleChanged,
          statusChanged,
          loginIdChanged,
        },
      });
      tx.set(deps.db.doc(`auditLogs/${auditDoc.id}`), auditDoc.data);
      tx.set(deps.db.doc(`activityTimeline/${activityDoc.id}`), activityDoc.data);
    }

    return {
      authUid,
      effectiveLoginNorm,
      effectiveName,
      effectiveRole,
      effectiveStatus,
      effectiveIsActive,
      changed,
      roleChanged,
      statusChanged,
      loginIdChanged,
      nameChanged,
      nextMergedUserData,
    };
  });

  let syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  };
  let partialFailures: PartialFailureDetail[] = [];

  if (
    txOutcome.authUid &&
    (txOutcome.roleChanged || txOutcome.statusChanged || txOutcome.nameChanged)
  ) {
    const syncRes = await synchronizePostCommitAuthState(deps, {
      authUid: txOutcome.authUid,
      targetUserId: input.userId,
      targetName: txOutcome.effectiveName,
      role: txOutcome.effectiveRole,
      customRoleId: txOutcome.roleChanged
        ? null
        : resolveCustomRoleIdFromUserData(txOutcome.nextMergedUserData),
      isActive: txOutcome.effectiveIsActive,
      updateAuthUser: txOutcome.statusChanged || txOutcome.nameChanged,
      syncClaims: txOutcome.roleChanged || txOutcome.statusChanged,
      revokeTokens: txOutcome.roleChanged || (txOutcome.statusChanged && !txOutcome.effectiveIsActive),
    });
    syncStatus = syncRes.syncStatus;
    partialFailures = syncRes.partialFailures;

    if (partialFailures.length > 0) {
      await recordAuditBestEffort(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `updateStaffAccount Firestore commit succeeded, but Auth sync reported partial failures: ${partialFailures.map((f) => `${f.step}: ${f.message}`).join(' | ')}`,
      });
    }
  }

  const result: UpdateStaffAccountResult = {
    ok: true,
    userId: input.userId,
    ...(txOutcome.authUid ? { authUid: txOutcome.authUid } : {}),
    ...(txOutcome.effectiveLoginNorm ? { loginId: txOutcome.effectiveLoginNorm } : {}),
    role: txOutcome.effectiveRole,
    status: txOutcome.effectiveStatus,
    isActive: txOutcome.effectiveIsActive,
    changed: txOutcome.changed,
    roleChanged: txOutcome.roleChanged,
    statusChanged: txOutcome.statusChanged,
    loginIdChanged: txOutcome.loginIdChanged,
    idempotentReplay: false,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus,
    user: buildUserSummary(input.userId, txOutcome.nextMergedUserData),
  };

  if (idempRef && !result.partialFailure) {
    try {
      await idempRef.set({
        action: 'updateStaffAccount',
        caller_user_id: caller.userId,
        request_hash: requestFingerprint,
        state: 'COMPLETED',
        target_user_id: input.userId,
        result,
        updated_at: nowIso,
      });
    } catch (err) {
      result.partialFailure = true;
      result.partialFailures.push({
        step: 'audit_log',
        message: `Failed to store idempotency record: ${errorMessage(err)}`,
        recoverable: true,
      });
    }
  }

  return result;
}

// ===========================================================================
// 3. deactivateStaffAccount
// ===========================================================================

export async function executeDeactivateStaffAccount(
  authCtx: CallableAuthContext | null | undefined,
  rawData: DeactivateStaffAccountRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<DeactivateStaffAccountResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'deactivateStaffAccount');
  const input = validateDeactivateStaffAccountInput(rawData);

  const requestFingerprint = fingerprintPayload({
    op: 'deactivateStaffAccount',
    ...input,
  });
  const replayed = await checkExistingIdempotency<DeactivateStaffAccountResult>(
    deps,
    'deactivateStaffAccount',
    caller.userId,
    input.idempotencyKey,
    requestFingerprint
  );
  if (replayed) {
    return { ...replayed, idempotentReplay: true };
  }

  const targetRef = deps.db.doc(`users/${input.userId}`);
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const idempId = input.idempotencyKey
    ? makeIdempotencyDocId('deactivateStaffAccount', caller.userId, input.idempotencyKey)
    : null;
  const idempRef = idempId ? deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`) : null;

  let deniedReason: string | undefined;
  const txOutcome = await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(targetRef);
    if (!snap.exists) {
      throw new ServerStaffAccountError('not-found', `Staff user "${input.userId}" not found.`);
    }
    const data = snap.data() || {};
    const currentRole = (normalizeRole(data.role) || 'carpenter') as StaffAccountRole;
    const currentStatus = normalizeUserStatus(data);
    const currentIsActive = data.is_active !== false && currentStatus === 'ACTIVE';
    const currentEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const targetName =
      (typeof data.name === 'string' && data.name.trim()) || input.userId;
    const authUid =
      typeof data.auth_uid === 'string' && data.auth_uid.trim()
        ? data.auth_uid.trim()
        : undefined;

    const authz = assertCallerCanManageTarget({
      caller,
      targetUserId: input.userId,
      targetEmail: currentEmail,
      currentTargetRole: currentRole,
      requestedStatus: input.status,
      requestedIsActive: false,
      action: 'deactivate',
    });
    if (authz.deniedReason) {
      deniedReason = authz.deniedReason;
      return null;
    }

    const authMapRef = authUid ? deps.db.doc(`userAuthMap/${authUid}`) : null;
    const authMapSnap = authMapRef ? await tx.get(authMapRef) : null;

    const alreadyDeactivated = currentStatus === input.status && !currentIsActive;

    if (!alreadyDeactivated) {
      tx.update(targetRef, {
        status: input.status,
        is_active: false,
      });

      if (authMapRef && authUid) {
        if (authMapSnap && authMapSnap.exists) {
          tx.update(authMapRef, {
            status: input.status,
            updated_at: nowIso,
          });
        } else {
          const loginNorm = normalizeLoginId(data.login_id_normalized || data.login_id);
          tx.set(
            authMapRef,
            {
              auth_uid: authUid,
              userId: input.userId,
              ...(currentEmail ? { email: currentEmail } : {}),
              ...(loginNorm ? { login_id: loginNorm } : {}),
              name: targetName.slice(0, 120),
              role: currentRole,
              status: input.status,
              updated_at: nowIso,
            },
            { merge: true }
          );
        }
      }

      const auditDoc = buildAuditDoc(deps, {
        eventType: 'ACCOUNT_DEACTIVATED',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} deactivated staff account "${targetName}" (${currentStatus} -> ${input.status})${input.reason ? ` — reason: ${input.reason}` : ''}.`,
      });
      const activityDoc = buildActivityDoc(deps, {
        caller,
        action: 'STATUS_CHANGE',
        targetUserId: input.userId,
        targetLabel: targetName,
        summary: `Deactivated staff account ${targetName} (${input.status})`,
        metadata: {
          previousStatus: currentStatus,
          newStatus: input.status,
          ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
        },
      });
      tx.set(deps.db.doc(`auditLogs/${auditDoc.id}`), auditDoc.data);
      tx.set(deps.db.doc(`activityTimeline/${activityDoc.id}`), activityDoc.data);
    }

    return {
      authUid,
      targetName,
      currentRole,
      customRoleId: resolveCustomRoleIdFromUserData(data),
      alreadyDeactivated,
    };
  });

  if (deniedReason || !txOutcome) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: deniedReason || 'Unauthorized deactivation attempt.',
    });
    throw new ServerStaffAccountError(
      'permission-denied',
      deniedReason || 'Permission denied.'
    );
  }

  let syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  };
  let partialFailures: PartialFailureDetail[] = [];

  if (txOutcome.authUid) {
    const syncRes = await synchronizePostCommitAuthState(deps, {
      authUid: txOutcome.authUid,
      targetUserId: input.userId,
      targetName: txOutcome.targetName,
      role: txOutcome.currentRole,
      customRoleId: txOutcome.customRoleId,
      isActive: false,
      updateAuthUser: true,
      syncClaims: true,
      revokeTokens: true,
    });
    syncStatus = syncRes.syncStatus;
    partialFailures = syncRes.partialFailures;

    if (partialFailures.length > 0) {
      await recordAuditBestEffort(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `deactivateStaffAccount Firestore commit succeeded, but Auth enforcement had partial failures: ${partialFailures.map((f) => `${f.step}: ${f.message}`).join(' | ')}`,
      });
    }
  }

  const result: DeactivateStaffAccountResult = {
    ok: true,
    userId: input.userId,
    ...(txOutcome.authUid ? { authUid: txOutcome.authUid } : {}),
    status: input.status,
    alreadyDeactivated: txOutcome.alreadyDeactivated,
    idempotentReplay: false,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus,
  };

  if (idempRef && !result.partialFailure) {
    await idempRef
      .set({
        action: 'deactivateStaffAccount',
        caller_user_id: caller.userId,
        request_hash: requestFingerprint,
        state: 'COMPLETED',
        target_user_id: input.userId,
        result,
        updated_at: nowIso,
      })
      .catch((err) => {
        result.partialFailure = true;
        result.partialFailures.push({
          step: 'audit_log',
          message: `Failed to persist idempotency record: ${errorMessage(err)}`,
          recoverable: true,
        });
      });
  }

  return result;
}

// ===========================================================================
// 4. reactivateStaffAccount
// ===========================================================================

export async function executeReactivateStaffAccount(
  authCtx: CallableAuthContext | null | undefined,
  rawData: ReactivateStaffAccountRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<ReactivateStaffAccountResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'reactivateStaffAccount');
  const input = validateReactivateStaffAccountInput(rawData);

  const requestFingerprint = fingerprintPayload({
    op: 'reactivateStaffAccount',
    ...input,
  });
  const replayed = await checkExistingIdempotency<ReactivateStaffAccountResult>(
    deps,
    'reactivateStaffAccount',
    caller.userId,
    input.idempotencyKey,
    requestFingerprint
  );
  if (replayed) {
    return { ...replayed, idempotentReplay: true };
  }

  const targetRef = deps.db.doc(`users/${input.userId}`);
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const idempId = input.idempotencyKey
    ? makeIdempotencyDocId('reactivateStaffAccount', caller.userId, input.idempotencyKey)
    : null;
  const idempRef = idempId ? deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`) : null;

  let deniedReason: string | undefined;
  const txOutcome = await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(targetRef);
    if (!snap.exists) {
      throw new ServerStaffAccountError('not-found', `Staff user "${input.userId}" not found.`);
    }
    const data = snap.data() || {};
    const currentRole = (normalizeRole(data.role) || 'carpenter') as StaffAccountRole;
    const currentStatus = normalizeUserStatus(data);
    const currentIsActive = data.is_active !== false && currentStatus === 'ACTIVE';
    const currentEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    const targetName =
      (typeof data.name === 'string' && data.name.trim()) || input.userId;
    const authUid =
      typeof data.auth_uid === 'string' && data.auth_uid.trim()
        ? data.auth_uid.trim()
        : undefined;

    const authz = assertCallerCanManageTarget({
      caller,
      targetUserId: input.userId,
      targetEmail: currentEmail,
      currentTargetRole: currentRole,
      requestedStatus: 'ACTIVE',
      requestedIsActive: true,
      action: 'reactivate',
    });
    if (authz.deniedReason) {
      deniedReason = authz.deniedReason;
      return null;
    }

    const authMapRef = authUid ? deps.db.doc(`userAuthMap/${authUid}`) : null;
    const authMapSnap = authMapRef ? await tx.get(authMapRef) : null;

    const alreadyActive = currentStatus === 'ACTIVE' && currentIsActive;

    if (!alreadyActive) {
      tx.update(targetRef, {
        status: 'ACTIVE',
        is_active: true,
      });

      if (authMapRef && authUid) {
        if (authMapSnap && authMapSnap.exists) {
          tx.update(authMapRef, {
            status: 'ACTIVE',
            updated_at: nowIso,
          });
        } else {
          const loginNorm = normalizeLoginId(data.login_id_normalized || data.login_id);
          tx.set(
            authMapRef,
            {
              auth_uid: authUid,
              userId: input.userId,
              ...(currentEmail ? { email: currentEmail } : {}),
              ...(loginNorm ? { login_id: loginNorm } : {}),
              name: targetName.slice(0, 120),
              role: currentRole,
              status: 'ACTIVE',
              updated_at: nowIso,
            },
            { merge: true }
          );
        }
      }

      const auditDoc = buildAuditDoc(deps, {
        eventType: 'ACCOUNT_ACTIVATED',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} reactivated staff account "${targetName}" (${currentStatus} -> ACTIVE)${input.reason ? ` — reason: ${input.reason}` : ''}.`,
      });
      const activityDoc = buildActivityDoc(deps, {
        caller,
        action: 'STATUS_CHANGE',
        targetUserId: input.userId,
        targetLabel: targetName,
        summary: `Reactivated staff account ${targetName} (ACTIVE)`,
        metadata: {
          previousStatus: currentStatus,
          newStatus: 'ACTIVE',
          ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
        },
      });
      tx.set(deps.db.doc(`auditLogs/${auditDoc.id}`), auditDoc.data);
      tx.set(deps.db.doc(`activityTimeline/${activityDoc.id}`), activityDoc.data);
    }

    return {
      authUid,
      targetName,
      currentRole,
      customRoleId: resolveCustomRoleIdFromUserData(data),
      alreadyActive,
    };
  });

  if (deniedReason || !txOutcome) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: deniedReason || 'Unauthorized reactivation attempt.',
    });
    throw new ServerStaffAccountError(
      'permission-denied',
      deniedReason || 'Permission denied.'
    );
  }

  let syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  };
  let partialFailures: PartialFailureDetail[] = [];

  if (txOutcome.authUid) {
    const syncRes = await synchronizePostCommitAuthState(deps, {
      authUid: txOutcome.authUid,
      targetUserId: input.userId,
      targetName: txOutcome.targetName,
      role: txOutcome.currentRole,
      customRoleId: txOutcome.customRoleId,
      isActive: true,
      updateAuthUser: true,
      syncClaims: true,
      revokeTokens: false,
    });
    syncStatus = syncRes.syncStatus;
    partialFailures = syncRes.partialFailures;

    if (partialFailures.length > 0) {
      await recordAuditBestEffort(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `reactivateStaffAccount Firestore commit succeeded, but Auth sync reported partial failures: ${partialFailures.map((f) => `${f.step}: ${f.message}`).join(' | ')}`,
      });
    }
  }

  const result: ReactivateStaffAccountResult = {
    ok: true,
    userId: input.userId,
    ...(txOutcome.authUid ? { authUid: txOutcome.authUid } : {}),
    status: 'ACTIVE',
    alreadyActive: txOutcome.alreadyActive,
    idempotentReplay: false,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus,
  };

  if (idempRef && !result.partialFailure) {
    await idempRef
      .set({
        action: 'reactivateStaffAccount',
        caller_user_id: caller.userId,
        request_hash: requestFingerprint,
        state: 'COMPLETED',
        target_user_id: input.userId,
        result,
        updated_at: nowIso,
      })
      .catch((err) => {
        result.partialFailure = true;
        result.partialFailures.push({
          step: 'audit_log',
          message: `Failed to persist idempotency record: ${errorMessage(err)}`,
          recoverable: true,
        });
      });
  }

  return result;
}

// ===========================================================================
// 5. revokeStaffSessions
// ===========================================================================

export async function executeRevokeStaffSessions(
  authCtx: CallableAuthContext | null | undefined,
  rawData: RevokeStaffSessionsRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<RevokeStaffSessionsResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'revokeStaffSessions');
  const input = validateRevokeStaffSessionsInput(rawData);

  const targetSnap = await deps.db.doc(`users/${input.userId}`).get();
  if (!targetSnap.exists) {
    throw new ServerStaffAccountError('not-found', `Staff user "${input.userId}" not found.`);
  }

  const data = targetSnap.data() || {};
  const currentRole = (normalizeRole(data.role) || 'carpenter') as StaffAccountRole;
  const currentStatus = normalizeUserStatus(data);
  const currentIsActive = data.is_active !== false && currentStatus === 'ACTIVE';
  const currentEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  const targetName = (typeof data.name === 'string' && data.name.trim()) || input.userId;
  const authUid =
    typeof data.auth_uid === 'string' && data.auth_uid.trim()
      ? data.auth_uid.trim()
      : undefined;

  const authz = assertCallerCanManageTarget({
    caller,
    targetUserId: input.userId,
    targetEmail: currentEmail,
    currentTargetRole: currentRole,
    action: 'revoke_sessions',
  });
  if (authz.deniedReason) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: authz.deniedReason,
    });
    throw new ServerStaffAccountError('permission-denied', authz.deniedReason);
  }

  if (!authUid) {
    return {
      ok: true,
      userId: input.userId,
      sessionsRevoked: false,
      claimsSynced: false,
      reason: 'no_auth_uid',
      partialFailure: false,
      partialFailures: [],
    };
  }

  const syncRes = await synchronizePostCommitAuthState(deps, {
    authUid,
    targetUserId: input.userId,
    targetName,
    role: currentRole,
    customRoleId: resolveCustomRoleIdFromUserData(data),
    isActive: currentIsActive,
    updateAuthUser: false,
    syncClaims: true,
    revokeTokens: true,
  });

  const partialFailures = [...syncRes.partialFailures];
  await recordAuditBestEffort(
    deps,
    {
      eventType: 'SENSITIVE_ACTION',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} revoked active sessions for "${targetName}" (UID: ${authUid}, sessionsRevoked=${syncRes.syncStatus.sessionsRevoked}, claimsSynced=${syncRes.syncStatus.claimsSynced})${input.reason ? ` — reason: ${input.reason}` : ''}.`,
    },
    partialFailures
  );

  return {
    ok: true,
    userId: input.userId,
    authUid,
    sessionsRevoked: syncRes.syncStatus.sessionsRevoked,
    claimsSynced: syncRes.syncStatus.claimsSynced,
    partialFailure: partialFailures.length > 0,
    partialFailures,
  };
}

// ===========================================================================
// 6. deleteStaffAccount (soft-delete to /recentlyDeleted compatible with Trash)
// ===========================================================================

export async function executeDeleteStaffAccount(
  authCtx: CallableAuthContext | null | undefined,
  rawData: DeleteStaffAccountRequest | null | undefined,
  deps: StaffAccountLifecycleExtendedDeps
): Promise<DeleteStaffAccountResult> {
  const caller = await resolveVerifiedLifecycleCaller(authCtx, deps, 'deleteStaffAccount');
  const input = validateDeleteStaffAccountInput(rawData);

  const requestFingerprint = fingerprintPayload({
    op: 'deleteStaffAccount',
    ...input,
  });
  const replayed = await checkExistingIdempotency<DeleteStaffAccountResult>(
    deps,
    'deleteStaffAccount',
    caller.userId,
    input.idempotencyKey,
    requestFingerprint
  );
  if (replayed) {
    return { ...replayed, idempotentReplay: true };
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const trashId = generateSafeId('tr');
  const activityId = generateSafeId('act');
  const expiresAt = deps.fromMillis(nowMs + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const targetRef = deps.db.doc(`users/${input.userId}`);
  const credRef = deps.db.doc(`userCredentials/${input.userId}`);
  const roleAssignRef = deps.db.doc(`userRoleAssignments/${input.userId}`);
  const trashRef = deps.db.doc(`recentlyDeleted/${trashId}`);
  const activityRef = deps.db.doc(`activityTimeline/${activityId}`);
  const idempId = input.idempotencyKey
    ? makeIdempotencyDocId('deleteStaffAccount', caller.userId, input.idempotencyKey)
    : null;
  const idempRef = idempId ? deps.db.doc(`${IDEMPOTENCY_COLLECTION}/${idempId}`) : null;

  let deniedReason: string | undefined;
  let txOutcome: {
    authUid: string | undefined;
    targetName: string;
    currentRole: StaffAccountRole;
    credentialsDeleted: boolean;
    snapshotMode: 'inline' | 'chunked';
    chunkCount: number;
    relatedCount: number;
  } | null = null;
  try {
    txOutcome = await deps.db.runTransaction(async (tx) => {
      const [targetSnap, credSnap, roleAssignSnap] = await Promise.all([
        tx.get(targetRef),
        tx.get(credRef),
        tx.get(roleAssignRef),
      ]);

      if (!targetSnap.exists) {
        throw new ServerStaffAccountError(
          'not-found',
          `Staff user "${input.userId}" not found or already deleted.`,
          { category: 'user_not_found', step: 'firestore_transaction' }
        );
      }

      const rawUser = targetSnap.data() || {};
      const currentRole = (normalizeRole(rawUser.role) || 'carpenter') as StaffAccountRole;
      const currentEmail =
        typeof rawUser.email === 'string' ? rawUser.email.trim().toLowerCase() : '';
      const loginIdNorm = normalizeLoginId(rawUser.login_id_normalized || rawUser.login_id);
      const rawAuthUid =
        typeof rawUser.auth_uid === 'string' && rawUser.auth_uid.trim()
          ? rawUser.auth_uid.trim()
          : undefined;
      const authUid = rawAuthUid && isValidDocId(rawAuthUid) ? rawAuthUid : undefined;
      const targetName =
        (typeof rawUser.name === 'string' && rawUser.name.trim()) || input.userId;

      const authz = assertCallerCanManageTarget({
        caller,
        targetUserId: input.userId,
        targetEmail: currentEmail,
        currentTargetRole: currentRole,
        action: 'delete',
      });
      if (authz.deniedReason) {
        deniedReason = authz.deniedReason;
        return null;
      }

      const loginIdxRef = loginIdNorm
        ? deps.db.doc(`userLoginIds/${sha256Hex(loginIdNorm)}`)
        : null;
      const inviteRef =
        currentEmail && !isPlaceholderEmail(currentEmail)
          ? deps.db.doc(`operatorInvites/${sha256Hex(currentEmail)}`)
          : null;
      const authMapRef = authUid ? deps.db.doc(`userAuthMap/${authUid}`) : null;

      // Reads before writes
      const [loginIdxSnap, inviteSnap, authMapSnap] = await Promise.all([
        loginIdxRef ? tx.get(loginIdxRef) : Promise.resolve(null),
        inviteRef ? tx.get(inviteRef) : Promise.resolve(null),
        authMapRef ? tx.get(authMapRef) : Promise.resolve(null),
      ]);

      const hadPasswordConfigured = Boolean(rawUser.password_configured) || credSnap.exists;

    // Archive user record cleanly: preserve auth_uid/id for recoverable UID continuity,
    // force INACTIVE and clear password_configured so restored users must be re-approved & re-credentialed.
    const sanitizedUserPayload = (sanitizeValueForTrashSnapshot({
      ...rawUser,
      id: input.userId,
      status: 'INACTIVE',
      is_active: false,
      password_configured: false,
      activation_status: 'PENDING_ACTIVATION',
    }) || { id: input.userId }) as Record<string, unknown>;

    const relatedRecords: TrashRelatedRecordDraft[] = [];
    const docsToDelete: Array<{ path: string; ownerMatch: boolean }> = [];

    if (loginIdxRef && loginIdxSnap && loginIdxSnap.exists) {
      const idxData = loginIdxSnap.data() || {};
      const ownerId = String(idxData.userId || '').trim();
      if (!ownerId || ownerId === input.userId) {
        const cleanIdx = (sanitizeValueForTrashSnapshot(idxData) || {}) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'user_login_id',
          originalCollection: 'userLoginIds',
          originalId: loginIdxSnap.id,
          payload: cleanIdx,
          displayLabel: `Login ID (${loginIdNorm})`,
        });
        docsToDelete.push({ path: loginIdxRef.path, ownerMatch: true });
      }
    }

    if (inviteRef && inviteSnap && inviteSnap.exists) {
      const invData = inviteSnap.data() || {};
      const ownerId = String(invData.userId || '').trim();
      if (!ownerId || ownerId === input.userId) {
        const cleanInv = (sanitizeValueForTrashSnapshot({
          ...invData,
          status: 'INACTIVE',
          password_configured: false,
        }) || {}) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'operator_invite',
          originalCollection: 'operatorInvites',
          originalId: inviteSnap.id,
          payload: cleanInv,
          displayLabel: `Invite (${currentEmail})`,
        });
        docsToDelete.push({ path: inviteRef.path, ownerMatch: true });
      }
    }

    if (authMapRef && authMapSnap && authMapSnap.exists) {
      const mapData = authMapSnap.data() || {};
      const ownerId = String(mapData.userId || '').trim();
      if (!ownerId || ownerId === input.userId) {
        const cleanMap = (sanitizeValueForTrashSnapshot({
          ...mapData,
          status: 'INACTIVE',
        }) || {}) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'user_auth_map',
          originalCollection: 'userAuthMap',
          originalId: authMapSnap.id,
          payload: cleanMap,
          displayLabel: `Auth Map (${authUid})`,
        });
        docsToDelete.push({ path: authMapRef.path, ownerMatch: true });
      }
    }

    if (roleAssignSnap.exists) {
      const raData = roleAssignSnap.data() || {};
      const cleanRa = (sanitizeValueForTrashSnapshot(raData) || {}) as Record<string, unknown>;
      relatedRecords.push({
        entityType: 'user_role_assignment',
        originalCollection: 'userRoleAssignments',
        originalId: roleAssignSnap.id,
        payload: cleanRa,
        displayLabel: `Role Assignment (${String(raData.roleName || raData.roleId || input.userId)})`,
      });
      docsToDelete.push({ path: roleAssignRef.path, ownerMatch: true });
    }

    const serialized = JSON.stringify(sanitizedUserPayload);
    const payloadBytes = Buffer.byteLength(serialized, 'utf8');
    const isChunked = payloadBytes > TRASH_INLINE_MAX_BYTES;
    const chunks = isChunked ? splitUtf8IntoTrashChunks(serialized, TRASH_CHUNK_MAX_BYTES) : [];

    const relatedRefs = relatedRecords.slice(0, 50).map((r) => ({
      id: r.originalId,
      collection: r.originalCollection,
      entityType: r.entityType,
      displayLabel: r.displayLabel.slice(0, 120),
    }));

    const subtitleParts = [
      loginIdNorm || currentEmail || undefined,
      currentRole,
    ].filter(Boolean);

    const trashDoc: Record<string, unknown> = {
      id: trashId,
      module: 'users',
      entityType: 'user',
      originalCollection: 'users',
      originalId: input.userId,
      displayTitle: targetName.slice(0, 240),
      ...(subtitleParts.length > 0 ? { displaySubtitle: subtitleParts.join(' • ').slice(0, 320) } : {}),
      snapshotMode: isChunked ? 'chunked' : 'inline',
      ...(isChunked ? {} : { payload: sanitizedUserPayload }),
      payloadBytes,
      chunkCount: chunks.length,
      relatedCount: relatedRecords.length,
      ...(relatedRefs.length > 0 ? { relatedRefs } : {}),
      deletedByAuthUid: caller.uid,
      deletedByUserId: caller.userId,
      deletedByName: caller.name.slice(0, 120),
      deletedByEmail: caller.email.slice(0, 180),
      deletedByRole: caller.role,
      deletedAt: deps.serverTimestamp(),
      expiresAt,
      retentionDays: TRASH_RETENTION_DAYS,
      status: 'IN_TRASH',
    };

    const activityDoc: Record<string, unknown> = {
      id: activityId,
      module: 'users',
      action: 'DELETE',
      entityType: 'user',
      entityId: input.userId,
      entityLabel: targetName.slice(0, 200),
      actorAuthUid: caller.uid,
      actorUserId: caller.userId,
      actorName: caller.name.slice(0, 120),
      actorEmail: caller.email.slice(0, 180),
      actorRole: caller.role,
      summary: `Moved staff account ${targetName} (${currentRole}) to Recently Deleted Trash${relatedRecords.length > 0 ? ` with ${relatedRecords.length} related record(s)` : ''}`,
      proof: {
        collection: 'users',
        documentId: input.userId,
        trashId,
      },
      metadata: {
        trashId,
        snapshotMode: isChunked ? 'chunked' : 'inline',
        payloadBytes,
        relatedCount: relatedRecords.length,
        hadPasswordConfigured,
        credentialsPurged: credSnap.exists,
        ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
      },
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    };

    const auditDoc = buildAuditDoc(deps, {
      eventType: 'USER_DELETED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: `${caller.role === 'super_admin' ? 'Super Admin' : 'Admin'} moved staff account "${targetName}" (${currentRole}${loginIdNorm ? `, Login ID: ${loginIdNorm}` : ''}) to Recently Deleted (trashId=${trashId}, credentialsPurged=${credSnap.exists})${input.reason ? ` — reason: ${input.reason}` : ''}.`,
    });

    // Writes
    tx.set(trashRef, trashDoc);

    chunks.forEach((chunkStr, idx) => {
      const chunkId = `chunk_${idx}`;
      tx.set(trashRef.collection('chunks').doc(chunkId), {
        id: chunkId,
        trashId,
        chunkIndex: idx,
        totalChunks: chunks.length,
        encoding: 'utf-8-json-slice',
        data: chunkStr,
        byteLength: Buffer.byteLength(chunkStr, 'utf8'),
        createdAt: deps.serverTimestamp(),
      });
    });

    relatedRecords.forEach((rel, idx) => {
      const relDocId = `rel_${idx}_${rel.originalId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
      tx.set(trashRef.collection('related').doc(relDocId), {
        id: relDocId,
        trashId,
        entityType: rel.entityType,
        originalCollection: rel.originalCollection,
        originalId: rel.originalId,
        payload: rel.payload,
        payloadBytes: Buffer.byteLength(JSON.stringify(rel.payload), 'utf8'),
        createdAt: deps.serverTimestamp(),
      });
    });

    tx.delete(targetRef);
    if (credSnap.exists) {
      tx.delete(credRef);
    }
    for (const delItem of docsToDelete) {
      tx.delete(deps.db.doc(delItem.path));
    }

    tx.set(activityRef, activityDoc);
    tx.set(deps.db.doc(`auditLogs/${auditDoc.id}`), auditDoc.data);

      return {
        authUid,
        targetName,
        currentRole,
        credentialsDeleted: credSnap.exists,
        snapshotMode: (isChunked ? 'chunked' : 'inline') as 'inline' | 'chunked',
        chunkCount: chunks.length,
        relatedCount: relatedRecords.length,
      };
    });
  } catch (err) {
    if (err instanceof ServerStaffAccountError) {
      throw err;
    }
    const rawCode = String((err as { code?: unknown })?.code ?? '');
    throw new ServerStaffAccountError(
      'internal',
      `Failed to archive and delete staff account in Firestore: ${errorMessage(err)}`,
      {
        category: 'firestore_transaction',
        step: 'firestore_transaction',
        ...(rawCode ? { rawCode } : {}),
      }
    );
  }

  if (deniedReason || !txOutcome) {
    await recordAuditBestEffort(deps, {
      eventType: 'ACCESS_DENIED',
      userId: caller.userId,
      userEmail: caller.email,
      userRole: caller.role,
      targetResource: input.userId,
      details: deniedReason || 'Unauthorized delete attempt.',
    });
    const lowerReason = (deniedReason || '').toLowerCase();
    const denialCategory = lowerReason.includes('own ')
      ? 'self_deletion_blocked'
      : lowerReason.includes('owner') || lowerReason.includes('super admin')
        ? 'protected_account'
        : 'permission_denied';
    throw new ServerStaffAccountError(
      'permission-denied',
      deniedReason || 'Permission denied.',
      { category: denialCategory, step: 'authorization' }
    );
  }

  let syncStatus: LifecycleSyncStatus = {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
    credentialsDeleted: txOutcome.credentialsDeleted,
  };
  let partialFailures: PartialFailureDetail[] = [];

  if (txOutcome.authUid && input.disableAuth) {
    const syncRes = await synchronizePostCommitAuthState(deps, {
      authUid: txOutcome.authUid,
      targetUserId: input.userId,
      targetName: txOutcome.targetName,
      role: txOutcome.currentRole,
      isActive: false,
      updateAuthUser: true,
      syncClaims: true,
      revokeTokens: true,
    });
    syncStatus = {
      ...syncRes.syncStatus,
      credentialsDeleted: txOutcome.credentialsDeleted,
    };
    partialFailures = syncRes.partialFailures;

    if (partialFailures.length > 0) {
      await recordAuditBestEffort(deps, {
        eventType: 'SENSITIVE_ACTION',
        userId: caller.userId,
        userEmail: caller.email,
        userRole: caller.role,
        targetResource: input.userId,
        details: `deleteStaffAccount archived user to Trash (${trashId}), but Auth disable/revocation reported partial failures: ${partialFailures.map((f) => `${f.step}: ${f.message}`).join(' | ')}`,
      });
    }
  }

  const result: DeleteStaffAccountResult = {
    ok: true,
    userId: input.userId,
    ...(txOutcome.authUid ? { authUid: txOutcome.authUid } : {}),
    trashId,
    activityId,
    status: 'IN_TRASH',
    snapshotMode: txOutcome.snapshotMode,
    chunkCount: txOutcome.chunkCount,
    relatedCount: txOutcome.relatedCount,
    idempotentReplay: false,
    partialFailure: partialFailures.length > 0,
    partialFailures,
    syncStatus,
  };

  if (idempRef && !result.partialFailure) {
    await idempRef
      .set({
        action: 'deleteStaffAccount',
        caller_user_id: caller.userId,
        request_hash: requestFingerprint,
        state: 'COMPLETED',
        target_user_id: input.userId,
        result,
        updated_at: nowIso,
      })
      .catch((err) => {
        result.partialFailure = true;
        result.partialFailures.push({
          step: 'audit_log',
          message: `Failed to persist idempotency record: ${errorMessage(err)}`,
          recoverable: true,
        });
      });
  }

  return result;
}
