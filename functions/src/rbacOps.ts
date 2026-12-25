/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import {
  OWNER_ACCOUNT_EMAIL,
  type CallableAuthContext,
} from './softDeleteCRMQuotation.js';
import { buildStaffCustomClaims, mergeStaffCustomClaims } from './passwordCredentials.js';
import { OWNER_USER_ID } from './staffAccountTypes.js';
import {
  isValidDocId,
  normalizeRole,
  normalizeUserStatus,
} from './staffAccountValidation.js';
import {
  BUILT_IN_ROLE_MAP,
  BUILT_IN_ROLES,
  RBAC_ACTIONS,
  RBAC_MODULES,
  ServerRbacError,
  buildPermissionCatalog,
  normalizeRoleSlug,
  sanitizePermissionMatrix,
  type PermissionCatalogRecord,
  type RbacAction,
  type RbacModule,
  type RbacPermissionMatrix,
  type RoleAssignedUserSummary,
  type RoleDefinitionRecord,
  type RoleScope,
  type RoleWithUsersRecord,
} from './rbacTypes.js';

export interface RbacDocSnapshotLike {
  exists: boolean;
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface RbacDocRefLike {
  path: string;
  id: string;
  get(): Promise<RbacDocSnapshotLike>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  update(data: Record<string, unknown>): Promise<unknown>;
  delete?(): Promise<unknown>;
}

export interface RbacCollectionSnapshotLike {
  docs: RbacDocSnapshotLike[];
}

export interface RbacCollectionRefLike {
  get(): Promise<RbacCollectionSnapshotLike>;
}

export interface RbacTransactionLike {
  get(ref: RbacDocRefLike): Promise<RbacDocSnapshotLike>;
  set(ref: RbacDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }): void;
  update(ref: RbacDocRefLike, data: Record<string, unknown>): void;
  delete?(ref: RbacDocRefLike): void;
}

export interface RbacFirestoreLike {
  doc(path: string): RbacDocRefLike;
  collection(path: string): RbacCollectionRefLike;
  runTransaction<T>(fn: (tx: RbacTransactionLike) => Promise<T>): Promise<T>;
}

export interface RbacAuthAdminLike {
  getUser(uid: string): Promise<{ uid: string; customClaims?: Record<string, unknown> }>;
  setCustomUserClaims(uid: string, claims: Record<string, unknown>): Promise<void>;
  revokeRefreshTokens(uid: string): Promise<void>;
}

export interface RbacOpsDeps {
  db: RbacFirestoreLike;
  auth: RbacAuthAdminLike;
  serverTimestamp: () => unknown;
  nowMs?: () => number;
}

export interface RbacPartialFailure {
  step: 'claims_sync' | 'session_revocation' | 'audit_log' | 'activity_timeline';
  message: string;
  recoverable: boolean;
}

export interface VerifiedRbacCaller {
  uid: string;
  userId: string;
  name: string;
  email: string;
  roleId: string;
  isSuperAdmin: boolean;
  isVerifiedOwner: boolean;
  roleDef: RoleDefinitionRecord;
}

export interface ListRolesAndAssignmentsResult {
  ok: true;
  roles: RoleWithUsersRecord[];
  permissionsCatalog: PermissionCatalogRecord[];
  modules: readonly RbacModule[];
  actions: readonly RbacAction[];
}

export interface CreateCustomRoleRequest {
  name?: unknown;
  slug?: unknown;
  description?: unknown;
  permissions?: unknown;
  scope?: unknown;
  department?: unknown;
}

export interface UpdateCustomRoleRequest {
  roleId?: unknown;
  name?: unknown;
  description?: unknown;
  permissions?: unknown;
  scope?: unknown;
  department?: unknown;
  isActive?: unknown;
}

export interface DuplicateCustomRoleRequest {
  sourceRoleId?: unknown;
  name?: unknown;
  slug?: unknown;
  description?: unknown;
}

export interface AssignUserRoleRequest {
  userId?: unknown;
  roleId?: unknown;
  department?: unknown;
  reason?: unknown;
}

export interface DeleteCustomRoleRequest {
  roleId?: unknown;
}

export interface DeleteCustomRoleResult {
  ok: true;
  roleId: string;
  roleName: string;
}

export interface AssignUserRoleResult {
  ok: true;
  userId: string;
  roleId: string;
  roleName: string;
  previousRoleId: string;
  department?: string;
  version: number;
  claimsSynced: boolean;
  sessionsRevoked: boolean;
  partialFailure: boolean;
  partialFailures: RbacPartialFailure[];
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString('hex')}`;
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || 'Unknown error');
}

function normalizeScope(raw: unknown, fallback: RoleScope = 'all'): RoleScope {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'all' || s === 'assigned' || s === 'department') return s;
  return fallback;
}

function normalizeCanonicalRoleId(raw: unknown): string {
  const norm = normalizeRoleSlug(raw);
  if (norm === 'cnc_manager') return 'cnc_workshop';
  if (norm === 'operator') return 'cnc_operator';
  return norm;
}

function countMatrixActions(matrix: RbacPermissionMatrix): number {
  let count = 0;
  for (const actions of Object.values(matrix)) {
    if (Array.isArray(actions)) count += actions.length;
  }
  return count;
}

function hydrateRoleRecord(id: string, data: Record<string, unknown>): RoleDefinitionRecord {
  const builtIn = BUILT_IN_ROLE_MAP.get(id);
  const name =
    typeof data.name === 'string' && data.name.trim()
      ? data.name.trim().slice(0, 64)
      : builtIn?.name || id;
  const description =
    typeof data.description === 'string'
      ? data.description.trim().slice(0, 300)
      : builtIn?.description || '';
  const permissions =
    data.permissions && typeof data.permissions === 'object'
      ? sanitizePermissionMatrix(data.permissions)
      : builtIn?.permissions || {};
  const scope = normalizeScope(data.scope, builtIn?.scope || 'all');
  const department =
    typeof data.department === 'string' && data.department.trim()
      ? data.department.trim().slice(0, 64)
      : builtIn?.department;

  // Protected super_admin can never be downgraded or deactivated via Firestore data
  if (id === 'super_admin' && builtIn) {
    return { ...builtIn };
  }

  return {
    id,
    name,
    slug: id,
    description,
    permissions: id === 'admin' && builtIn && countMatrixActions(permissions) === 0 ? builtIn.permissions : permissions,
    scope,
    ...(department ? { department } : {}),
    isSystem: builtIn ? true : Boolean(data.isSystem),
    isProtected: builtIn?.isProtected ? true : Boolean(data.isProtected),
    isActive: builtIn?.isProtected ? true : data.isActive !== false,
    ...(builtIn?.isWildcard ? { isWildcard: true } : {}),
    ...(typeof data.createdAt === 'string' ? { createdAt: data.createdAt } : {}),
    ...(typeof data.updatedAt === 'string' ? { updatedAt: data.updatedAt } : {}),
    ...(typeof data.createdBy === 'string' ? { createdBy: data.createdBy } : {}),
    ...(typeof data.updatedBy === 'string' ? { updatedBy: data.updatedBy } : {}),
  };
}

export function callerHasModuleAction(
  caller: VerifiedRbacCaller,
  module: RbacModule,
  action: RbacAction
): boolean {
  if (caller.isSuperAdmin || caller.roleDef.isWildcard) return true;
  if (!caller.roleDef.isActive) return false;
  const allowed = caller.roleDef.permissions[module];
  return Array.isArray(allowed) && allowed.includes(action);
}

function assertMatrixWithinAuthority(
  caller: VerifiedRbacCaller,
  matrix: RbacPermissionMatrix
): void {
  if (caller.isSuperAdmin) return;
  for (const [mod, actions] of Object.entries(matrix) as Array<[RbacModule, RbacAction[] | undefined]>) {
    if (!Array.isArray(actions)) continue;
    for (const action of actions) {
      if (mod === 'role_management' && (action === 'manage' || action === 'delete')) {
        throw new ServerRbacError(
          'permission-denied',
          `Only an active Super Admin can grant role_management:${action}.`
        );
      }
      if (!callerHasModuleAction(caller, mod, action)) {
        throw new ServerRbacError(
          'permission-denied',
          `You cannot grant ${mod}:${action} because your own role does not hold that permission.`
        );
      }
    }
  }
}

function stripOutOfAuthorityPermissions(
  caller: VerifiedRbacCaller,
  matrix: RbacPermissionMatrix
): { permissions: RbacPermissionMatrix; strippedCount: number } {
  if (caller.isSuperAdmin) {
    return { permissions: sanitizePermissionMatrix(matrix), strippedCount: 0 };
  }
  const clean: RbacPermissionMatrix = {};
  let strippedCount = 0;
  for (const [mod, actions] of Object.entries(matrix) as Array<[RbacModule, RbacAction[] | undefined]>) {
    if (!Array.isArray(actions)) continue;
    const kept: RbacAction[] = [];
    for (const action of actions) {
      const reservedForSuperAdmin =
        mod === 'role_management' && (action === 'manage' || action === 'delete');
      if (!reservedForSuperAdmin && callerHasModuleAction(caller, mod, action)) {
        kept.push(action);
      } else {
        strippedCount += 1;
      }
    }
    if (kept.length > 0) {
      clean[mod] = kept;
    }
  }
  return { permissions: clean, strippedCount };
}

async function resolveRoleById(
  db: RbacFirestoreLike,
  rawRoleId: string
): Promise<RoleDefinitionRecord | null> {
  const roleId = normalizeCanonicalRoleId(rawRoleId);
  if (!roleId) return null;
  if (roleId === 'super_admin') {
    return BUILT_IN_ROLE_MAP.get('super_admin') || null;
  }
  const snap = await db.doc(`roles/${roleId}`).get();
  if (snap.exists) {
    return hydrateRoleRecord(roleId, snap.data() || {});
  }
  return BUILT_IN_ROLE_MAP.get(roleId) || null;
}

export async function resolveVerifiedRbacCaller(
  authCtx: CallableAuthContext | null | undefined,
  deps: RbacOpsDeps
): Promise<VerifiedRbacCaller> {
  if (!authCtx || !authCtx.uid || !isValidDocId(authCtx.uid)) {
    throw new ServerRbacError('unauthenticated', 'Authentication is required.');
  }
  if (authCtx.token?.bhisezStaff === true && authCtx.token?.staffActive === false) {
    throw new ServerRbacError('permission-denied', 'Caller staff session is inactive.');
  }

  const tokenEmail =
    typeof authCtx.token?.email === 'string' ? authCtx.token.email.trim().toLowerCase() : '';
  const isVerifiedOwnerGoogle =
    tokenEmail === OWNER_ACCOUNT_EMAIL && authCtx.token?.email_verified === true;

  const mapSnap = await deps.db.doc(`userAuthMap/${authCtx.uid}`).get();
  if (!mapSnap.exists) {
    if (isVerifiedOwnerGoogle) {
      const superDef = BUILT_IN_ROLE_MAP.get('super_admin')!;
      return {
        uid: authCtx.uid,
        userId: OWNER_USER_ID,
        name: OWNER_ACCOUNT_EMAIL,
        email: OWNER_ACCOUNT_EMAIL,
        roleId: 'super_admin',
        isSuperAdmin: true,
        isVerifiedOwner: true,
        roleDef: superDef,
      };
    }
    throw new ServerRbacError(
      'permission-denied',
      'Caller account mapping was not found. Sign in with an active authorized account.'
    );
  }

  const mapData = mapSnap.data() || {};
  const mapStatus = String(mapData.status || '').toUpperCase();
  const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';
  const userId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
  const mapEmail = typeof mapData.email === 'string' ? mapData.email.trim().toLowerCase() : '';

  if (mapStatus !== 'ACTIVE' || !isValidDocId(userId)) {
    throw new ServerRbacError('permission-denied', 'Caller account mapping is inactive or invalid.');
  }
  if (mapAuthUid && mapAuthUid !== authCtx.uid) {
    throw new ServerRbacError('permission-denied', 'Caller auth UID does not match mapping.');
  }
  if (mapEmail && tokenEmail && mapEmail !== tokenEmail) {
    throw new ServerRbacError('permission-denied', 'Authenticated email mismatch.');
  }

  const userSnap = await deps.db.doc(`users/${userId}`).get();
  if (!userSnap.exists) {
    throw new ServerRbacError('permission-denied', 'Caller staff profile not found.');
  }

  const userData = userSnap.data() || {};
  const userStatus = normalizeUserStatus(userData);
  const userEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
  const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
  const userDocId = typeof userData.id === 'string' ? userData.id.trim() : '';

  if (
    userData.deleted === true ||
    userData.is_deleted === true ||
    userStatus !== 'ACTIVE' ||
    userData.is_active === false
  ) {
    throw new ServerRbacError(
      'permission-denied',
      userData.deleted === true || userData.is_deleted === true
        ? 'Caller account has been deleted.'
        : `Caller account is ${userStatus}.`
    );
  }
  if (userAuthUid && userAuthUid !== authCtx.uid) {
    throw new ServerRbacError('permission-denied', 'Caller profile UID does not match session.');
  }
  if (userEmail && tokenEmail && userEmail !== tokenEmail) {
    throw new ServerRbacError('permission-denied', 'Authenticated email does not match profile.');
  }

  // Identity-bound UID+Password Owner check (parity with hardwareServerOps, setStaffLoginPassword, staffAccountOps, softDeleteCRMQuotation)
  const authMethod =
    typeof authCtx.token?.authMethod === 'string'
      ? authCtx.token.authMethod.trim().toLowerCase()
      : '';
  const isVerifiedUidPasswordStaffClaims =
    authMethod === 'uid_password' &&
    authCtx.token?.bhisezStaff === true &&
    authCtx.token?.staffActive === true &&
    typeof authCtx.token?.staffUserId === 'string' &&
    authCtx.token.staffUserId.trim() === userId;
  const isVerifiedOwnerUidPassword =
    isVerifiedUidPasswordStaffClaims &&
    userId === OWNER_USER_ID &&
    (!userDocId || userDocId === OWNER_USER_ID) &&
    userAuthUid === authCtx.uid &&
    userEmail === OWNER_ACCOUNT_EMAIL &&
    (!mapEmail || mapEmail === OWNER_ACCOUNT_EMAIL);
  const isVerifiedOwner = isVerifiedOwnerGoogle || isVerifiedOwnerUidPassword;

  // Authoritative role resolution: /userRoleAssignments/{userId} -> users.custom_role_id -> users.role
  const assignmentSnap = await deps.db.doc(`userRoleAssignments/${userId}`).get();
  const assignmentRoleId = assignmentSnap.exists
    ? normalizeCanonicalRoleId(assignmentSnap.data()?.roleId)
    : '';
  const userCustomRoleId = normalizeCanonicalRoleId(userData.custom_role_id);
  const userLegacyRoleId = normalizeCanonicalRoleId(userData.role || mapData.role);
  const effectiveRoleId = isVerifiedOwner
    ? 'super_admin'
    : assignmentRoleId || userCustomRoleId || userLegacyRoleId || 'staff';

  const isSuperAdmin = isVerifiedOwner || effectiveRoleId === 'super_admin';
  const resolvedRoleDef = isSuperAdmin
    ? BUILT_IN_ROLE_MAP.get('super_admin')!
    : (await resolveRoleById(deps.db, effectiveRoleId)) || {
        id: effectiveRoleId,
        name: effectiveRoleId,
        slug: effectiveRoleId,
        description: '',
        permissions: {},
        scope: 'assigned' as RoleScope,
        isSystem: false,
        isProtected: false,
        isActive: false,
      };

  const callerName =
    (typeof userData.name === 'string' && userData.name.trim()) ||
    (typeof mapData.name === 'string' && mapData.name.trim()) ||
    userEmail ||
    userId;

  return {
    uid: authCtx.uid,
    userId,
    name: callerName,
    email: userEmail || mapEmail,
    roleId: isSuperAdmin ? 'super_admin' : resolvedRoleDef.id,
    isSuperAdmin,
    isVerifiedOwner,
    roleDef: resolvedRoleDef,
  };
}

export function assertCallerPermission(
  caller: VerifiedRbacCaller,
  module: RbacModule,
  action: RbacAction,
  message?: string
): void {
  if (!callerHasModuleAction(caller, module, action)) {
    throw new ServerRbacError(
      'permission-denied',
      message || `Permission denied: requires ${module}:${action}.`
    );
  }
}

async function writeRbacAuditLog(
  deps: RbacOpsDeps,
  caller: VerifiedRbacCaller,
  eventType: 'ROLE_CHANGED' | 'PERMISSION_CHANGED',
  targetResource: string,
  details: string,
  partialFailures?: RbacPartialFailure[]
): Promise<void> {
  try {
    const id = generateId('audit');
    const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
    await deps.db.doc(`auditLogs/${id}`).set({
      id,
      event_type: eventType,
      user_id: caller.userId,
      user_email: caller.email.slice(0, 180),
      user_role: caller.roleId,
      target_resource: targetResource.slice(0, 128),
      details: details.slice(0, 1000),
      timestamp: nowIso,
      created_at_server: deps.serverTimestamp(),
    });
  } catch (err) {
    if (partialFailures) {
      partialFailures.push({
        step: 'audit_log',
        message: `Audit log write failed: ${safeErrorMessage(err)}`,
        recoverable: true,
      });
    }
  }
}

async function loadMergedRolesMap(db: RbacFirestoreLike): Promise<Map<string, RoleDefinitionRecord>> {
  const map = new Map<string, RoleDefinitionRecord>();
  for (const builtIn of BUILT_IN_ROLES) {
    map.set(builtIn.id, { ...builtIn });
  }
  const snap = await db.collection('roles').get();
  for (const doc of snap.docs) {
    if (!doc.exists) continue;
    const roleId = normalizeCanonicalRoleId(doc.id);
    if (!roleId) continue;
    map.set(roleId, hydrateRoleRecord(roleId, doc.data() || {}));
  }
  return map;
}

export async function executeListRolesAndAssignments(
  authCtx: CallableAuthContext | null | undefined,
  deps: RbacOpsDeps
): Promise<ListRolesAndAssignmentsResult> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'view',
    'Only authorized administrators can view role definitions and assignments.'
  );

  const [rolesMap, usersSnap, assignmentsSnap] = await Promise.all([
    loadMergedRolesMap(deps.db),
    deps.db.collection('users').get(),
    deps.db.collection('userRoleAssignments').get(),
  ]);

  const assignmentByUser = new Map<string, { roleId: string; department?: string }>();
  for (const doc of assignmentsSnap.docs) {
    if (!doc.exists) continue;
    const d = doc.data() || {};
    const rid = normalizeCanonicalRoleId(d.roleId);
    if (rid) {
      assignmentByUser.set(doc.id, {
        roleId: rid,
        ...(typeof d.department === 'string' && d.department.trim()
          ? { department: d.department.trim() }
          : {}),
      });
    }
  }

  const usersByRole = new Map<string, RoleAssignedUserSummary[]>();
  for (const doc of usersSnap.docs) {
    if (!doc.exists) continue;
    const u = doc.data() || {};
    const assignment = assignmentByUser.get(doc.id);
    const isOwnerDoc =
      doc.id === OWNER_USER_ID ||
      (typeof u.email === 'string' && u.email.trim().toLowerCase() === OWNER_ACCOUNT_EMAIL);
    const resolvedRoleId = isOwnerDoc
      ? 'super_admin'
      : assignment?.roleId ||
        normalizeCanonicalRoleId(u.custom_role_id) ||
        normalizeCanonicalRoleId(u.role) ||
        'staff';

    if (!rolesMap.has(resolvedRoleId)) {
      rolesMap.set(resolvedRoleId, {
        id: resolvedRoleId,
        name: resolvedRoleId.replace(/_/g, ' '),
        slug: resolvedRoleId,
        description: 'Legacy role discovered from existing staff records.',
        permissions: {},
        scope: 'assigned',
        isSystem: false,
        isProtected: false,
        isActive: true,
      });
    }

    const status = normalizeUserStatus(u);
    const summary: RoleAssignedUserSummary = {
      id: doc.id,
      name: typeof u.name === 'string' && u.name.trim() ? u.name.trim() : doc.id,
      ...(typeof u.login_id === 'string' && u.login_id.trim()
        ? { loginId: u.login_id.trim() }
        : {}),
      status,
      ...(assignment?.department || (typeof u.department === 'string' && u.department.trim())
        ? { department: assignment?.department || String(u.department).trim() }
        : {}),
    };
    const bucket = usersByRole.get(resolvedRoleId) || [];
    bucket.push(summary);
    usersByRole.set(resolvedRoleId, bucket);
  }

  const roles: RoleWithUsersRecord[] = Array.from(rolesMap.values())
    .map((role) => {
      const assignedUsers = (usersByRole.get(role.id) || []).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      const activeUserCount = assignedUsers.filter((u) => u.status === 'ACTIVE').length;
      return {
        ...role,
        assignedUserCount: assignedUsers.length,
        activeUserCount,
        assignedUsers,
      };
    })
    .sort((a, b) => {
      if (a.isSystem !== b.isSystem) return a.isSystem ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  return {
    ok: true,
    roles,
    permissionsCatalog: buildPermissionCatalog(),
    modules: RBAC_MODULES,
    actions: RBAC_ACTIONS,
  };
}

export async function executeCreateCustomRole(
  authCtx: CallableAuthContext | null | undefined,
  rawData: CreateCustomRoleRequest,
  deps: RbacOpsDeps
): Promise<{ ok: true; role: RoleDefinitionRecord }> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'create',
    'You do not have permission to create roles.'
  );

  const name = typeof rawData?.name === 'string' ? rawData.name.trim().slice(0, 64) : '';
  if (name.length < 2) {
    throw new ServerRbacError('invalid-argument', 'Role name must be at least 2 characters.');
  }

  const rawSlug = typeof rawData?.slug === 'string' && rawData.slug.trim() ? rawData.slug : name;
  const roleId = normalizeCanonicalRoleId(rawSlug);
  if (!roleId || roleId.length < 2 || !isValidDocId(roleId)) {
    throw new ServerRbacError('invalid-argument', 'Role slug must contain valid alphanumeric characters.');
  }
  if (roleId === 'super_admin' || roleId === 'admin' || BUILT_IN_ROLE_MAP.has(roleId)) {
    throw new ServerRbacError(
      'already-exists',
      `Role ID "${roleId}" is reserved by a built-in system role.`
    );
  }

  const existingSnap = await deps.db.doc(`roles/${roleId}`).get();
  if (existingSnap.exists) {
    throw new ServerRbacError('already-exists', `A role with ID "${roleId}" already exists.`);
  }

  const permissions = sanitizePermissionMatrix(rawData?.permissions);
  if (countMatrixActions(permissions) === 0) {
    throw new ServerRbacError('invalid-argument', 'Select at least one permission for the new role.');
  }
  assertMatrixWithinAuthority(caller, permissions);

  const description =
    typeof rawData?.description === 'string' ? rawData.description.trim().slice(0, 300) : '';
  const scope = normalizeScope(rawData?.scope, 'all');
  const department =
    typeof rawData?.department === 'string' && rawData.department.trim()
      ? rawData.department.trim().slice(0, 64)
      : undefined;

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const roleRecord: RoleDefinitionRecord = {
    id: roleId,
    name,
    slug: roleId,
    description,
    permissions,
    scope,
    ...(department ? { department } : {}),
    isSystem: false,
    isProtected: false,
    isActive: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: caller.userId,
    updatedBy: caller.userId,
  };

  await deps.db.doc(`roles/${roleId}`).set({
    ...roleRecord,
    updatedAtServer: deps.serverTimestamp(),
  });

  await writeRbacAuditLog(
    deps,
    caller,
    'ROLE_CHANGED',
    `roles/${roleId}`,
    `Created custom role "${name}" (${roleId}) with ${countMatrixActions(permissions)} granted permission actions.`
  );

  return { ok: true, role: roleRecord };
}

export async function executeUpdateCustomRole(
  authCtx: CallableAuthContext | null | undefined,
  rawData: UpdateCustomRoleRequest,
  deps: RbacOpsDeps
): Promise<{ ok: true; role: RoleDefinitionRecord }> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'edit',
    'You do not have permission to modify roles.'
  );

  const roleId = normalizeCanonicalRoleId(rawData?.roleId);
  if (!roleId || !isValidDocId(roleId)) {
    throw new ServerRbacError('invalid-argument', 'Valid roleId is required.');
  }

  if (roleId === 'super_admin') {
    throw new ServerRbacError(
      'permission-denied',
      'The Super Admin role is permanently protected and cannot be modified or deactivated.'
    );
  }

  const builtIn = BUILT_IN_ROLE_MAP.get(roleId);
  if (roleId === 'admin' && !caller.isSuperAdmin) {
    throw new ServerRbacError(
      'permission-denied',
      'Only an active Super Admin can modify the built-in Admin role.'
    );
  }

  const roleRef = deps.db.doc(`roles/${roleId}`);
  const existingSnap = await roleRef.get();
  if (!existingSnap.exists && !builtIn) {
    throw new ServerRbacError('not-found', `Role "${roleId}" was not found.`);
  }

  const current: RoleDefinitionRecord = existingSnap.exists
    ? hydrateRoleRecord(roleId, existingSnap.data() || {})
    : { ...builtIn! };

  // Prevent non-Super-Admin from modifying a role whose existing permissions exceed their own authority
  if (!caller.isSuperAdmin) {
    assertMatrixWithinAuthority(caller, current.permissions);
  }

  const wantsActiveChange =
    typeof rawData?.isActive === 'boolean' && rawData.isActive !== current.isActive;
  if (wantsActiveChange && rawData.isActive === false) {
    if (current.isProtected || builtIn?.isProtected || current.isSystem || builtIn) {
      throw new ServerRbacError(
        'permission-denied',
        `Role "${current.name}" is a protected system role and cannot be deactivated.`
      );
    }
    // Block deactivating any role that still has active users assigned
    const [usersSnap, assignmentsSnap] = await Promise.all([
      deps.db.collection('users').get(),
      deps.db.collection('userRoleAssignments').get(),
    ]);
    const assignedRoleMap = new Map<string, string>();
    for (const d of assignmentsSnap.docs) {
      if (d.exists) {
        const rid = normalizeCanonicalRoleId(d.data()?.roleId);
        if (rid) assignedRoleMap.set(d.id, rid);
      }
    }
    const activeCount = usersSnap.docs.filter((doc) => {
      if (!doc.exists) return false;
      const u = doc.data() || {};
      if (u.deleted === true || u.is_deleted === true) return false;
      if (normalizeUserStatus(u) !== 'ACTIVE' || u.is_active === false) return false;
      const effectiveRole =
        assignedRoleMap.get(doc.id) ||
        normalizeCanonicalRoleId(u.custom_role_id) ||
        normalizeCanonicalRoleId(u.role);
      return effectiveRole === roleId;
    }).length;

    if (activeCount > 0) {
      throw new ServerRbacError(
        'failed-precondition',
        `Cannot deactivate "${current.name}" because ${activeCount} active user(s) are still assigned to it. Reassign those users first.`
      );
    }
  }

  const nextName =
    typeof rawData?.name === 'string' && rawData.name.trim()
      ? rawData.name.trim().slice(0, 64)
      : current.name;
  const nextDescription =
    typeof rawData?.description === 'string'
      ? rawData.description.trim().slice(0, 300)
      : current.description;
  const nextScope = normalizeScope(rawData?.scope, current.scope);
  const nextDepartment =
    rawData?.department !== undefined
      ? typeof rawData.department === 'string' && rawData.department.trim()
        ? rawData.department.trim().slice(0, 64)
        : undefined
      : current.department;

  let nextPermissions = current.permissions;
  if (rawData?.permissions !== undefined) {
    nextPermissions = sanitizePermissionMatrix(rawData.permissions);
    if (countMatrixActions(nextPermissions) === 0) {
      throw new ServerRbacError('invalid-argument', 'Role must keep at least one permission.');
    }
    assertMatrixWithinAuthority(caller, nextPermissions);
  }

  const nextIsActive =
    builtIn?.isProtected || builtIn || current.isSystem
      ? true
      : typeof rawData?.isActive === 'boolean'
        ? rawData.isActive
        : current.isActive;

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const updated: RoleDefinitionRecord = {
    id: roleId,
    name: nextName,
    slug: roleId,
    description: nextDescription,
    permissions: nextPermissions,
    scope: nextScope,
    ...(nextDepartment ? { department: nextDepartment } : {}),
    isSystem: current.isSystem || Boolean(builtIn),
    isProtected: current.isProtected || Boolean(builtIn?.isProtected),
    isActive: nextIsActive,
    ...(current.createdAt ? { createdAt: current.createdAt } : { createdAt: nowIso }),
    updatedAt: nowIso,
    ...(current.createdBy ? { createdBy: current.createdBy } : { createdBy: caller.userId }),
    updatedBy: caller.userId,
  };

  await roleRef.set({
    ...updated,
    updatedAtServer: deps.serverTimestamp(),
  });

  await writeRbacAuditLog(
    deps,
    caller,
    rawData?.permissions !== undefined ? 'PERMISSION_CHANGED' : 'ROLE_CHANGED',
    `roles/${roleId}`,
    `Updated role "${updated.name}" (${roleId}): active=${updated.isActive}, scope=${updated.scope}, permissions=${countMatrixActions(updated.permissions)}.`
  );

  return { ok: true, role: updated };
}

export async function executeDuplicateCustomRole(
  authCtx: CallableAuthContext | null | undefined,
  rawData: DuplicateCustomRoleRequest,
  deps: RbacOpsDeps
): Promise<{ ok: true; role: RoleDefinitionRecord; strippedPermissionCount: number }> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'create',
    'You do not have permission to duplicate roles.'
  );

  const sourceRoleId = normalizeCanonicalRoleId(rawData?.sourceRoleId);
  if (!sourceRoleId) {
    throw new ServerRbacError('invalid-argument', 'sourceRoleId is required.');
  }

  const sourceRole = await resolveRoleById(deps.db, sourceRoleId);
  if (!sourceRole) {
    throw new ServerRbacError('not-found', `Source role "${sourceRoleId}" was not found.`);
  }

  const newName =
    typeof rawData?.name === 'string' && rawData.name.trim()
      ? rawData.name.trim().slice(0, 64)
      : `${sourceRole.name} Copy`.slice(0, 64);
  const newSlug = normalizeCanonicalRoleId(
    typeof rawData?.slug === 'string' && rawData.slug.trim() ? rawData.slug : newName
  );
  if (!newSlug || newSlug.length < 2 || !isValidDocId(newSlug)) {
    throw new ServerRbacError('invalid-argument', 'New role slug is invalid.');
  }
  if (newSlug === 'super_admin' || newSlug === 'admin' || BUILT_IN_ROLE_MAP.has(newSlug)) {
    throw new ServerRbacError('already-exists', `Role ID "${newSlug}" is reserved.`);
  }
  const existingSnap = await deps.db.doc(`roles/${newSlug}`).get();
  if (existingSnap.exists) {
    throw new ServerRbacError('already-exists', `Role "${newSlug}" already exists.`);
  }

  const { permissions, strippedCount } = stripOutOfAuthorityPermissions(
    caller,
    sourceRole.permissions
  );
  if (countMatrixActions(permissions) === 0) {
    throw new ServerRbacError(
      'permission-denied',
      'None of the source role permissions fall within your delegable authority.'
    );
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();
  const cloned: RoleDefinitionRecord = {
    id: newSlug,
    name: newName,
    slug: newSlug,
    description:
      typeof rawData?.description === 'string' && rawData.description.trim()
        ? rawData.description.trim().slice(0, 300)
        : `Duplicated from ${sourceRole.name}.`,
    permissions,
    scope: sourceRole.scope,
    ...(sourceRole.department ? { department: sourceRole.department } : {}),
    isSystem: false,
    isProtected: false,
    isActive: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: caller.userId,
    updatedBy: caller.userId,
  };

  await deps.db.doc(`roles/${newSlug}`).set({
    ...cloned,
    updatedAtServer: deps.serverTimestamp(),
  });

  await writeRbacAuditLog(
    deps,
    caller,
    'ROLE_CHANGED',
    `roles/${newSlug}`,
    `Duplicated role "${sourceRole.name}" (${sourceRoleId}) into "${newName}" (${newSlug})${strippedCount > 0 ? ` (${strippedCount} restricted permissions stripped)` : ''}.`
  );

  return { ok: true, role: cloned, strippedPermissionCount: strippedCount };
}

export async function executeAssignUserRole(
  authCtx: CallableAuthContext | null | undefined,
  rawData: AssignUserRoleRequest,
  deps: RbacOpsDeps
): Promise<AssignUserRoleResult> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'assign',
    'You do not have permission to assign user roles.'
  );

  const targetUserId = typeof rawData?.userId === 'string' ? rawData.userId.trim() : '';
  const rawRoleId = typeof rawData?.roleId === 'string' ? rawData.roleId.trim() : '';
  if (!rawRoleId || !/^[a-zA-Z0-9 _-]{2,64}$/.test(rawRoleId)) {
    throw new ServerRbacError('invalid-argument', 'Valid roleId is required.');
  }
  const targetRoleId = normalizeCanonicalRoleId(rawRoleId);
  if (!isValidDocId(targetUserId)) {
    throw new ServerRbacError('invalid-argument', 'Valid userId is required.');
  }
  if (!targetRoleId || !isValidDocId(targetRoleId)) {
    throw new ServerRbacError('invalid-argument', 'Valid roleId is required.');
  }

  const targetRole = await resolveRoleById(deps.db, targetRoleId);
  if (!targetRole) {
    throw new ServerRbacError('not-found', `Role "${targetRoleId}" was not found.`);
  }
  if (!targetRole.isActive) {
    throw new ServerRbacError(
      'failed-precondition',
      `Role "${targetRole.name}" is inactive and cannot be assigned.`
    );
  }

  // Prevent privilege escalation on role assignment
  if (targetRoleId === 'super_admin' && !caller.isSuperAdmin) {
    throw new ServerRbacError(
      'permission-denied',
      'Only an active Super Admin can assign the Super Admin role.'
    );
  }
  if (!caller.isSuperAdmin) {
    assertMatrixWithinAuthority(caller, targetRole.permissions);
  }

  const reason =
    typeof rawData?.reason === 'string' ? rawData.reason.trim().slice(0, 300) : '';
  const requestedDept =
    typeof rawData?.department === 'string' && rawData.department.trim()
      ? rawData.department.trim().slice(0, 64)
      : targetRole.department;

  const isBuiltInTargetRole = BUILT_IN_ROLE_MAP.has(targetRoleId);
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();

  const txResult = await deps.db.runTransaction(async (tx) => {
    const userRef = deps.db.doc(`users/${targetUserId}`);
    const assignmentRef = deps.db.doc(`userRoleAssignments/${targetUserId}`);

    const [userSnap, assignmentSnap] = await Promise.all([
      tx.get(userRef),
      tx.get(assignmentRef),
    ]);

    if (!userSnap.exists) {
      throw new ServerRbacError('not-found', `Staff account "${targetUserId}" was not found.`);
    }

    const userData = userSnap.data() || {};
    if (userData.deleted === true || userData.is_deleted === true) {
      throw new ServerRbacError(
        'failed-precondition',
        `Cannot assign a role to deleted staff account "${targetUserId}".`
      );
    }
    const targetEmail =
      typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
    const targetCurrentRole =
      (assignmentSnap.exists
        ? normalizeCanonicalRoleId(assignmentSnap.data()?.roleId)
        : '') ||
      normalizeCanonicalRoleId(userData.custom_role_id) ||
      normalizeCanonicalRoleId(userData.role) ||
      'staff';

    const targetIsProtectedSuper =
      targetUserId === OWNER_USER_ID ||
      targetEmail === OWNER_ACCOUNT_EMAIL ||
      targetCurrentRole === 'super_admin';

    if (targetIsProtectedSuper && !caller.isSuperAdmin) {
      throw new ServerRbacError(
        'permission-denied',
        'Admins cannot change the role of a Super Admin or owner account.'
      );
    }

    // Block self-promotion / self-role mutation to prevent escalation or accidental lockout
    if (caller.userId === targetUserId && targetRoleId !== targetCurrentRole) {
      throw new ServerRbacError(
        'permission-denied',
        'You cannot change your own role. Ask another authorized Super Admin.'
      );
    }

    // Preserve Owner account privilege ceiling
    if (
      (targetUserId === OWNER_USER_ID || targetEmail === OWNER_ACCOUNT_EMAIL) &&
      targetRoleId !== 'super_admin' &&
      targetRoleId !== 'admin'
    ) {
      throw new ServerRbacError(
        'failed-precondition',
        'The canonical owner account cannot be downgraded below Admin/Super Admin.'
      );
    }

    const prevVersion =
      assignmentSnap.exists && typeof assignmentSnap.data()?.version === 'number'
        ? Number(assignmentSnap.data()?.version)
        : 0;
    const nextVersion = prevVersion + 1;

    const authUid =
      typeof userData.auth_uid === 'string' && userData.auth_uid.trim()
        ? userData.auth_uid.trim()
        : '';

    let mapSnap: RbacDocSnapshotLike | null = null;
    const mapRef = authUid ? deps.db.doc(`userAuthMap/${authUid}`) : null;
    if (mapRef) {
      mapSnap = await tx.get(mapRef);
    }

    const userUpdate: Record<string, unknown> = {
      role: targetRoleId,
      custom_role_id: isBuiltInTargetRole ? '' : targetRoleId,
      custom_role_name: isBuiltInTargetRole ? '' : targetRole.name,
      ...(requestedDept ? { department: requestedDept } : {}),
      role_updated_at: nowIso,
      role_updated_by: caller.userId,
    };
    tx.update(userRef, userUpdate);

    tx.set(assignmentRef, {
      userId: targetUserId,
      roleId: targetRoleId,
      roleName: targetRole.name,
      previousRoleId: targetCurrentRole,
      ...(requestedDept ? { department: requestedDept } : {}),
      assignedAt: nowIso,
      assignedBy: caller.userId,
      assignedByRole: caller.roleId,
      ...(reason ? { reason } : {}),
      version: nextVersion,
      updatedAtServer: deps.serverTimestamp(),
    });

    if (mapRef && mapSnap?.exists) {
      tx.update(mapRef, {
        role: targetRoleId,
        custom_role_id: isBuiltInTargetRole ? '' : targetRoleId,
        updated_at: nowIso,
      });
    }

    return {
      targetName: typeof userData.name === 'string' ? userData.name : targetUserId,
      targetStatus: normalizeUserStatus(userData),
      authUid,
      previousRoleId: targetCurrentRole,
      version: nextVersion,
      authMethod: userData.password_configured ? 'uid_password' : undefined,
    };
  });

  // Post-commit best-effort Auth claim sync & session revocation so new role applies everywhere
  const partialFailures: RbacPartialFailure[] = [];
  let claimsSynced = false;
  let sessionsRevoked = false;

  if (txResult.authUid) {
    try {
      const authRecord = await deps.auth.getUser(txResult.authUid);
      const staffClaims = buildStaffCustomClaims({
        userId: targetUserId,
        role: normalizeRole(targetRoleId) || targetRoleId,
        active: txResult.targetStatus === 'ACTIVE',
        customRoleId: isBuiltInTargetRole ? null : targetRoleId,
      });
      const merged = mergeStaffCustomClaims(authRecord.customClaims, staffClaims);
      if (!txResult.authMethod) {
        if (typeof authRecord.customClaims?.authMethod === 'string') {
          merged.authMethod = authRecord.customClaims.authMethod;
        } else {
          delete merged.authMethod;
        }
      }
      await deps.auth.setCustomUserClaims(txResult.authUid, merged);
      claimsSynced = true;
    } catch (err) {
      partialFailures.push({
        step: 'claims_sync',
        message: `Role saved, but Auth custom claims sync failed: ${safeErrorMessage(err)}`,
        recoverable: true,
      });
    }

    try {
      await deps.auth.revokeRefreshTokens(txResult.authUid);
      sessionsRevoked = true;
    } catch (err) {
      partialFailures.push({
        step: 'session_revocation',
        message: `Role saved, but session revocation failed: ${safeErrorMessage(err)}`,
        recoverable: true,
      });
    }
  }

  await writeRbacAuditLog(
    deps,
    caller,
    'ROLE_CHANGED',
    `users/${targetUserId}`,
    `Assigned role "${targetRole.name}" (${targetRoleId}) to ${txResult.targetName} (was ${txResult.previousRoleId}, v${txResult.version})${reason ? `. Reason: ${reason}` : ''}.`,
    partialFailures
  );

  try {
    const actId = generateId('act');
    await deps.db.doc(`activityTimeline/${actId}`).set({
      id: actId,
      module: 'users',
      action: 'UPDATE',
      entityType: 'user',
      entityId: targetUserId,
      entityLabel: txResult.targetName.slice(0, 200),
      actorAuthUid: caller.uid,
      actorUserId: caller.userId,
      actorName: caller.name.slice(0, 120),
      actorEmail: caller.email.slice(0, 180),
      actorRole: caller.roleId,
      summary: `Changed role from ${txResult.previousRoleId} to ${targetRole.name} (${targetRoleId}).`,
      proof: { collection: 'userRoleAssignments', documentId: targetUserId },
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    });
  } catch (err) {
    partialFailures.push({
      step: 'activity_timeline',
      message: `Activity timeline write failed: ${safeErrorMessage(err)}`,
      recoverable: true,
    });
  }

  return {
    ok: true,
    userId: targetUserId,
    roleId: targetRoleId,
    roleName: targetRole.name,
    previousRoleId: txResult.previousRoleId,
    ...(requestedDept ? { department: requestedDept } : {}),
    version: txResult.version,
    claimsSynced,
    sessionsRevoked,
    partialFailure: partialFailures.length > 0,
    partialFailures,
  };
}

export async function executeDeleteCustomRole(
  authCtx: CallableAuthContext | null | undefined,
  rawData: DeleteCustomRoleRequest,
  deps: RbacOpsDeps
): Promise<DeleteCustomRoleResult> {
  const caller = await resolveVerifiedRbacCaller(authCtx, deps);
  assertCallerPermission(
    caller,
    'role_management',
    'delete',
    'Only an active Super Admin can delete custom roles.'
  );

  const rawRoleId = typeof rawData?.roleId === 'string' ? rawData.roleId.trim() : '';
  if (!rawRoleId || !/^[a-zA-Z0-9 _-]{2,64}$/.test(rawRoleId)) {
    throw new ServerRbacError('invalid-argument', 'Valid roleId is required.');
  }
  const roleId = normalizeCanonicalRoleId(rawRoleId);
  if (!roleId || !isValidDocId(roleId)) {
    throw new ServerRbacError('invalid-argument', 'Valid roleId is required.');
  }

  if (roleId === 'super_admin' || roleId === 'admin' || BUILT_IN_ROLE_MAP.has(roleId)) {
    throw new ServerRbacError(
      'permission-denied',
      `Built-in system role "${roleId}" is protected and cannot be deleted.`
    );
  }

  const roleRef = deps.db.doc(`roles/${roleId}`);
  const roleSnap = await roleRef.get();
  if (!roleSnap.exists) {
    throw new ServerRbacError('not-found', `Custom role "${roleId}" was not found.`);
  }

  const roleRecord = hydrateRoleRecord(roleId, roleSnap.data() || {});
  if (roleRecord.isSystem || roleRecord.isProtected) {
    throw new ServerRbacError(
      'permission-denied',
      `Role "${roleRecord.name}" is protected and cannot be deleted.`
    );
  }

  // Block deleting if any user (active or inactive) still references this role to avoid dangling assignments
  const [usersSnap, assignmentsSnap] = await Promise.all([
    deps.db.collection('users').get(),
    deps.db.collection('userRoleAssignments').get(),
  ]);

  const assignedRoleByUser = new Map<string, string>();
  let danglingAssignmentCount = 0;
  for (const doc of assignmentsSnap.docs) {
    if (!doc.exists) continue;
    const rid = normalizeCanonicalRoleId(doc.data()?.roleId);
    if (rid) assignedRoleByUser.set(doc.id, rid);
  }

  let activeAssignedCount = 0;
  let totalAssignedCount = 0;
  const seenUserIds = new Set<string>();

  for (const doc of usersSnap.docs) {
    if (!doc.exists) continue;
    seenUserIds.add(doc.id);
    const u = doc.data() || {};
    const effectiveRole =
      assignedRoleByUser.get(doc.id) ||
      normalizeCanonicalRoleId(u.custom_role_id) ||
      normalizeCanonicalRoleId(u.role);
    const hasDirectRef =
      normalizeCanonicalRoleId(u.custom_role_id) === roleId ||
      normalizeCanonicalRoleId(u.role) === roleId;
    if (effectiveRole === roleId || hasDirectRef) {
      totalAssignedCount += 1;
      if (
        u.deleted !== true &&
        u.is_deleted !== true &&
        normalizeUserStatus(u) === 'ACTIVE' &&
        u.is_active !== false
      ) {
        activeAssignedCount += 1;
      }
    }
  }

  for (const [userId, rid] of assignedRoleByUser.entries()) {
    if (rid === roleId && !seenUserIds.has(userId)) {
      danglingAssignmentCount += 1;
    }
  }

  if (totalAssignedCount > 0 || danglingAssignmentCount > 0) {
    const details =
      activeAssignedCount > 0
        ? `${activeAssignedCount} active user(s) (${totalAssignedCount + danglingAssignmentCount} total assignment(s))`
        : `${totalAssignedCount + danglingAssignmentCount} user assignment(s)`;
    throw new ServerRbacError(
      'failed-precondition',
      `Cannot delete "${roleRecord.name}" because it still has ${details}. Reassign all users to another role first.`
    );
  }

  if (typeof roleRef.delete !== 'function') {
    throw new ServerRbacError(
      'internal',
      'Firestore adapter does not support role deletion.'
    );
  }
  await roleRef.delete();

  await writeRbacAuditLog(
    deps,
    caller,
    'ROLE_CHANGED',
    `roles/${roleId}`,
    `Deleted custom role "${roleRecord.name}" (${roleId}).`
  );

  try {
    const actId = generateId('act');
    await deps.db.doc(`activityTimeline/${actId}`).set({
      id: actId,
      module: 'users',
      action: 'DELETE',
      entityType: 'role',
      entityId: roleId,
      entityLabel: roleRecord.name.slice(0, 200),
      actorAuthUid: caller.uid,
      actorUserId: caller.userId,
      actorName: caller.name.slice(0, 120),
      actorEmail: caller.email.slice(0, 180),
      actorRole: caller.roleId,
      summary: `Deleted custom role "${roleRecord.name}" (${roleId}).`,
      proof: { collection: 'roles', documentId: roleId },
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    });
  } catch {
    // Non-fatal: role deletion & audit log already completed
  }

  return {
    ok: true,
    roleId,
    roleName: roleRecord.name,
  };
}

