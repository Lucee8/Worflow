/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeAssignUserRole,
  executeCreateCustomRole,
  executeDuplicateCustomRole,
  executeListRolesAndAssignments,
  executeUpdateCustomRole,
  type RbacAuthAdminLike,
  type RbacDocRefLike,
  type RbacDocSnapshotLike,
  type RbacFirestoreLike,
  type RbacOpsDeps,
} from './functions/src/rbacOps.ts';
import { RBAC_ACTIONS, RBAC_MODULES } from './functions/src/rbacTypes.ts';
import {
  BUILT_IN_ROLE_DEFINITIONS,
  canUserAccessModuleViaRole,
  evaluateModuleActionPermission,
  isPermissionWithinActorAuthority,
  type CustomRoleDefinition,
} from './src/rbac.ts';
import {
  getDefaultTabForRole,
  getRoleDisplayName,
  isUserAuthorized,
} from './src/permissions.ts';
import { getNavItemsForUser } from './src/components/Sidebar.tsx';
import { formatStaffLifecycleError } from './src/db/staffAuthService.ts';

function createMemoryRbacEnv(seed: Record<string, Record<string, unknown>>) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, structuredClone(v));
  }

  const authUsers = new Map<string, { uid: string; customClaims?: Record<string, unknown> }>();
  const revokedUids: string[] = [];
  let failClaimsSync = false;
  let failRevoke = false;

  const makeSnap = (path: string): RbacDocSnapshotLike => {
    const id = path.split('/').pop() || '';
    const data = store.get(path);
    return {
      exists: Boolean(data),
      id,
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeRef = (path: string): RbacDocRefLike => ({
    path,
    id: path.split('/').pop() || '',
    async get() {
      return makeSnap(path);
    },
    async set(data, options) {
      if (options?.merge && store.has(path)) {
        store.set(path, { ...store.get(path)!, ...structuredClone(data) });
      } else {
        store.set(path, structuredClone(data));
      }
    },
    async update(data) {
      const prev = store.get(path);
      if (!prev) throw new Error(`Doc not found: ${path}`);
      store.set(path, { ...prev, ...structuredClone(data) });
    },
  });

  const db: RbacFirestoreLike = {
    doc: (path) => makeRef(path),
    collection: (colPath) => ({
      async get() {
        const prefix = `${colPath}/`;
        const docs: RbacDocSnapshotLike[] = [];
        for (const key of store.keys()) {
          if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
            docs.push(makeSnap(key));
          }
        }
        return { docs };
      },
    }),
    async runTransaction(fn) {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: RbacDocRefLike) => makeSnap(ref.path),
        set: (ref: RbacDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }) => {
          writes.push(() => {
            if (options?.merge && store.has(ref.path)) {
              store.set(ref.path, { ...store.get(ref.path)!, ...structuredClone(data) });
            } else {
              store.set(ref.path, structuredClone(data));
            }
          });
        },
        update: (ref: RbacDocRefLike, data: Record<string, unknown>) => {
          writes.push(() => {
            const prev = store.get(ref.path);
            if (!prev) throw new Error(`Tx doc not found: ${ref.path}`);
            store.set(ref.path, { ...prev, ...structuredClone(data) });
          });
        },
      };
      const result = await fn(tx);
      for (const w of writes) w();
      return result;
    },
  };

  const auth: RbacAuthAdminLike = {
    async getUser(uid) {
      return structuredClone(authUsers.get(uid) || { uid, customClaims: {} });
    },
    async setCustomUserClaims(uid, claims) {
      if (failClaimsSync) throw new Error('simulated claims error');
      authUsers.set(uid, { uid, customClaims: structuredClone(claims) });
    },
    async revokeRefreshTokens(uid) {
      if (failRevoke) throw new Error('simulated revoke error');
      revokedUids.push(uid);
    },
  };

  const deps: RbacOpsDeps = {
    db,
    auth,
    serverTimestamp: () => 'SERVER_TS',
    nowMs: () => Date.UTC(2026, 11, 22, 12, 0, 0),
  };

  return {
    store,
    authUsers,
    revokedUids,
    deps,
    setFailClaimsSync: (v: boolean) => {
      failClaimsSync = v;
    },
    setFailRevoke: (v: boolean) => {
      failRevoke = v;
    },
  };
}

function baseSeed() {
  return {
    'users/user_lucee_gmail': {
      id: 'user_lucee_gmail',
      name: 'Owner',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_owner',
      login_id: 'owner1',
      password_configured: true,
    },
    'userAuthMap/uid_owner': {
      userId: 'user_lucee_gmail',
      auth_uid: 'uid_owner',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/u_admin': {
      id: 'u_admin',
      name: 'Office Admin',
      email: 'admin@bhisez.local',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_admin',
      login_id: 'officeadmin',
    },
    'userAuthMap/uid_admin': {
      userId: 'u_admin',
      auth_uid: 'uid_admin',
      email: 'admin@bhisez.local',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/u_staff': {
      id: 'u_staff',
      name: 'Floor Worker',
      email: 'worker@bhisez.local',
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_staff',
      login_id: 'worker1',
      password_configured: true,
    },
    'userAuthMap/uid_staff': {
      userId: 'u_staff',
      auth_uid: 'uid_staff',
      email: 'worker@bhisez.local',
      role: 'carpenter',
      status: 'ACTIVE',
    },
    'users/u_manager': {
      id: 'u_manager',
      name: 'Sales Manager',
      email: 'mgr@bhisez.local',
      role: 'manager',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_mgr',
      login_id: 'salesmgr',
    },
    'userAuthMap/uid_mgr': {
      userId: 'u_manager',
      auth_uid: 'uid_mgr',
      email: 'mgr@bhisez.local',
      role: 'manager',
      status: 'ACTIVE',
    },
  };
}

const OWNER_UID_PW_AUTH = {
  uid: 'uid_owner',
  token: {
    authMethod: 'uid_password',
    bhisezStaff: true,
    staffActive: true,
    staffUserId: 'user_lucee_gmail',
  },
};

const ADMIN_AUTH = {
  uid: 'uid_admin',
  token: {
    email: 'admin@bhisez.local',
    email_verified: true,
  },
};

const MANAGER_AUTH = {
  uid: 'uid_mgr',
  token: {
    email: 'mgr@bhisez.local',
    email_verified: true,
  },
};

test('RBAC catalog exposes 19 modules x 8 actions (152 permissions)', () => {
  assert.equal(RBAC_MODULES.length, 19);
  assert.equal(RBAC_ACTIONS.length, 8);
  assert.equal(RBAC_MODULES.length * RBAC_ACTIONS.length, 152);
});

test('listRolesAndAssignments merges built-in roles, computes user counts, and recognizes identity-bound Owner UID+Password', async () => {
  const env = createMemoryRbacEnv(baseSeed());
  const res = await executeListRolesAndAssignments(OWNER_UID_PW_AUTH, env.deps);
  assert.equal(res.ok, true);
  assert.equal(res.permissionsCatalog.length, 152);

  const superRole = res.roles.find((r) => r.id === 'super_admin');
  assert.ok(superRole);
  assert.equal(superRole.assignedUserCount, 1);
  assert.equal(superRole.assignedUsers[0]?.id, 'user_lucee_gmail');

  const carpenterRole = res.roles.find((r) => r.id === 'carpenter');
  assert.ok(carpenterRole);
  assert.equal(carpenterRole.assignedUserCount, 1);
});

test('manager without role_management permission cannot list or create roles', async () => {
  const env = createMemoryRbacEnv(baseSeed());
  await assert.rejects(
    () => executeListRolesAndAssignments(MANAGER_AUTH, env.deps),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );
  await assert.rejects(
    () =>
      executeCreateCustomRole(
        MANAGER_AUTH,
        { name: 'Rogue Role', permissions: { orders: ['view'] } },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );
});

test('custom role lifecycle: create, edit, rename, duplicate, assign, block deactivation while active, allow once reassigned', async () => {
  const env = createMemoryRbacEnv(baseSeed());
  env.authUsers.set('uid_staff', {
    uid: 'uid_staff',
    customClaims: { unrelatedClaim: 'keep-me', bhisezStaff: true, staffActive: true },
  });

  // 1. Admin creates custom role "Accounts Executive"
  const created = await executeCreateCustomRole(
    ADMIN_AUTH,
    {
      name: 'Accounts Executive',
      description: 'Payments & reports operator',
      scope: 'department',
      department: 'Accounts',
      permissions: {
        payments: ['view', 'create', 'export'],
        reports: ['view', 'export'],
        customers: ['view'],
      },
    },
    env.deps
  );
  assert.equal(created.ok, true);
  assert.equal(created.role.id, 'accounts_executive');
  assert.equal(created.role.isSystem, false);
  assert.equal(created.role.department, 'Accounts');

  // 2. Rename & update permissions
  const updated = await executeUpdateCustomRole(
    ADMIN_AUTH,
    {
      roleId: 'accounts_executive',
      name: 'Senior Accounts',
      permissions: {
        payments: ['view', 'create', 'edit', 'export'],
        reports: ['view', 'export'],
      },
    },
    env.deps
  );
  assert.equal(updated.role.name, 'Senior Accounts');

  // 3. Assign to staff user -> updates userRoleAssignments, users, userAuthMap, Auth claims, revokes sessions
  const assigned = await executeAssignUserRole(
    ADMIN_AUTH,
    {
      userId: 'u_staff',
      roleId: 'accounts_executive',
      reason: 'Transferred to Accounts',
    },
    env.deps
  );
  assert.equal(assigned.ok, true);
  assert.equal(assigned.previousRoleId, 'carpenter');
  assert.equal(assigned.version, 1);
  assert.equal(assigned.claimsSynced, true);
  assert.equal(assigned.sessionsRevoked, true);
  assert.equal(env.store.get('users/u_staff')?.custom_role_id, 'accounts_executive');
  assert.equal(env.store.get('userRoleAssignments/u_staff')?.roleId, 'accounts_executive');
  assert.equal(env.store.get('userAuthMap/uid_staff')?.custom_role_id, 'accounts_executive');
  assert.equal(env.authUsers.get('uid_staff')?.customClaims?.unrelatedClaim, 'keep-me');
  assert.equal(env.authUsers.get('uid_staff')?.customClaims?.staffCustomRoleId, 'accounts_executive');
  assert.ok(env.revokedUids.includes('uid_staff'));

  // 4. Cannot deactivate role while active user is assigned
  await assert.rejects(
    () =>
      executeUpdateCustomRole(
        ADMIN_AUTH,
        { roleId: 'accounts_executive', isActive: false },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'failed-precondition'
  );

  // 5. Reassign user back to carpenter, then deactivate role succeeds
  await executeAssignUserRole(
    ADMIN_AUTH,
    { userId: 'u_staff', roleId: 'carpenter' },
    env.deps
  );
  const deactivated = await executeUpdateCustomRole(
    ADMIN_AUTH,
    { roleId: 'accounts_executive', isActive: false },
    env.deps
  );
  assert.equal(deactivated.role.isActive, false);

  // 6. Duplicate super_admin as Admin strips non-delegable role_management:manage / delete
  const dup = await executeDuplicateCustomRole(
    ADMIN_AUTH,
    { sourceRoleId: 'super_admin', name: 'Delegated Ops' },
    env.deps
  );
  assert.equal(dup.ok, true);
  assert.equal(dup.role.isProtected, false);
  assert.equal(dup.role.isSystem, false);
  assert.ok(dup.strippedPermissionCount >= 2);
  assert.ok(!dup.role.permissions.role_management?.includes('manage'));
  assert.ok(!dup.role.permissions.role_management?.includes('delete'));
});

test('privilege escalation guards: protect super_admin, block Admin self-promotion & non-delegable grants', async () => {
  const env = createMemoryRbacEnv(baseSeed());

  // Protected super_admin cannot be modified even by Owner
  await assert.rejects(
    () =>
      executeUpdateCustomRole(
        OWNER_UID_PW_AUTH,
        { roleId: 'super_admin', name: 'Hacked' },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );

  // Admin cannot grant role_management:manage
  await assert.rejects(
    () =>
      executeCreateCustomRole(
        ADMIN_AUTH,
        {
          name: 'Escalated Admin',
          permissions: { role_management: ['view', 'manage'] },
        },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );

  // Admin cannot assign super_admin to anyone
  await assert.rejects(
    () =>
      executeAssignUserRole(
        ADMIN_AUTH,
        { userId: 'u_staff', roleId: 'super_admin' },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );

  // Admin cannot change own role (self-promotion / self-modification blocked)
  await assert.rejects(
    () =>
      executeAssignUserRole(
        ADMIN_AUTH,
        { userId: 'u_admin', roleId: 'manager' },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );

  // Admin cannot touch Owner account role
  await assert.rejects(
    () =>
      executeAssignUserRole(
        ADMIN_AUTH,
        { userId: 'user_lucee_gmail', roleId: 'manager' },
        env.deps
      ),
    (err: unknown) => (err as { code?: string }).code === 'permission-denied'
  );
});

test('assignUserRole reports recoverable partialFailures without rolling back committed assignment', async () => {
  const env = createMemoryRbacEnv(baseSeed());
  env.setFailClaimsSync(true);
  env.setFailRevoke(true);

  const res = await executeAssignUserRole(
    ADMIN_AUTH,
    { userId: 'u_staff', roleId: 'manager' },
    env.deps
  );
  assert.equal(res.ok, true);
  assert.equal(res.partialFailure, true);
  assert.equal(res.claimsSynced, false);
  assert.equal(res.sessionsRevoked, false);
  assert.equal(res.partialFailures.length, 2);
  assert.equal(env.store.get('userRoleAssignments/u_staff')?.roleId, 'manager');
});

test('frontend RBAC evaluation integrates custom roles cleanly with permissions.ts and Sidebar navigation', () => {
  const customRoles: CustomRoleDefinition[] = [
    ...BUILT_IN_ROLE_DEFINITIONS,
    {
      id: 'dispatch_lead',
      name: 'Dispatch Lead',
      slug: 'dispatch_lead',
      description: 'Orders & customers coordinator',
      permissions: {
        orders: ['view', 'edit', 'export'],
        customers: ['view'],
      },
      scope: 'department' as const,
      department: 'Dispatch',
      isSystem: false,
      isProtected: false,
      isActive: true,
    },
  ];

  const dispatchUser = {
    id: 'u_disp',
    role: 'dispatch_lead',
    custom_role_id: 'dispatch_lead',
    status: 'ACTIVE',
    is_active: true,
  };

  assert.equal(evaluateModuleActionPermission(dispatchUser, 'orders', 'export', customRoles), true);
  assert.equal(evaluateModuleActionPermission(dispatchUser, 'orders', 'delete', customRoles), false);
  assert.equal(canUserAccessModuleViaRole(dispatchUser, 'orders', customRoles), true);
  assert.equal(canUserAccessModuleViaRole(dispatchUser, 'users', customRoles), false);
  assert.equal(isUserAuthorized(dispatchUser, 'orders', customRoles), true);
  assert.equal(isUserAuthorized(dispatchUser, 'users', customRoles), false);
  assert.equal(getDefaultTabForRole('dispatch_lead', customRoles), 'orders');
  assert.equal(getRoleDisplayName('dispatch_lead', customRoles), 'Dispatch Lead');

  const navIds = getNavItemsForUser(dispatchUser, undefined, false, customRoles).map((i) => i.id);
  assert.ok(navIds.includes('orders'));
  assert.ok(navIds.includes('customers'));
  assert.ok(!navIds.includes('users'));
  assert.ok(!navIds.includes('settings'));

  // Non-super-admin Admin cannot delegate role_management:manage
  const adminUser = { id: 'u_admin', role: 'admin', status: 'ACTIVE', is_active: true };
  assert.equal(isPermissionWithinActorAuthority(adminUser, 'role_management', 'manage', customRoles), false);
  assert.equal(isPermissionWithinActorAuthority(adminUser, 'role_management', 'create', customRoles), true);
});

test('formatStaffLifecycleError accurately differentiates missing deployment vs internal server error vs network vs permission denied', () => {
  const bareInternal = formatStaffLifecycleError({ code: 'functions/internal', message: 'internal' }, 'delete this account');
  assert.match(bareInternal, /internal error/i);
  assert.doesNotMatch(bareInternal, /Deploy Stage 1 Cloud Functions/i);

  const specificInternal = formatStaffLifecycleError({ code: 'internal', message: 'Firestore transaction aborted' }, 'delete this account');
  assert.match(specificInternal, /Firestore transaction aborted/);

  const corsErr = formatStaffLifecycleError({ code: 'internal', message: 'CORS preflight blocked' }, 'delete this account');
  assert.match(corsErr, /CORS/i);

  const notFoundAccount = formatStaffLifecycleError({ code: 'not-found', message: 'Staff account not found' }, 'delete this account');
  assert.match(notFoundAccount, /could not be found/i);

  const unimpl = formatStaffLifecycleError({ code: 'unimplemented', message: 'not implemented' }, 'delete this account');
  assert.match(unimpl, /not implemented or not deployed yet/i);

  const netErr = formatStaffLifecycleError({ code: 'unavailable', message: 'Failed to fetch' }, 'delete this account');
  assert.match(netErr, /check your connection/i);

  const denied = formatStaffLifecycleError({ code: 'permission-denied', message: 'Admins cannot delete Super Admin.' }, 'delete this account');
  assert.match(denied, /Admins cannot delete Super Admin/i);
});
