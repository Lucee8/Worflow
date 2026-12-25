/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeAssignUserRole,
  executeCreateCustomRole,
  executeDeleteCustomRole,
  executeDuplicateCustomRole,
  executeUpdateCustomRole,
  resolveVerifiedRbacCaller,
  type RbacDocRefLike,
  type RbacFirestoreLike,
  type RbacOpsDeps,
} from './functions/src/rbacOps.ts';
import { ServerRbacError } from './functions/src/rbacTypes.ts';
import {
  executeSoftDeleteCRMQuotation,
  ServerSoftDeleteError,
  type ServerFirestoreLike,
} from './functions/src/softDeleteCRMQuotation.ts';
import {
  executeUpdateStaffAccount,
  type StaffAccountLifecycleExtendedDeps,
} from './functions/src/staffAccountOps.ts';
import { ServerStaffAccountError } from './functions/src/staffAccountTypes.ts';
import { isUserAuthorized, getDefaultTabForRole } from './src/permissions.ts';
import { BUILT_IN_ROLE_DEFINITIONS, getCustomRoleDefaultTab, type CustomRoleDefinition } from './src/rbac.ts';
import { getNavItemsForUser } from './src/components/Sidebar.tsx';

function createMemoryRbacEnv() {
  const docs = new Map<string, Record<string, unknown>>();
  const claimsByUid = new Map<string, Record<string, unknown>>();
  const revokedUids: string[] = [];

  const clone = (val: Record<string, unknown>) => structuredClone(val);

  const makeRef = (path: string): RbacDocRefLike => ({
    path,
    id: path.split('/').pop() || path,
    async get() {
      const data = docs.get(path);
      return {
        exists: Boolean(data),
        id: path.split('/').pop() || path,
        data: () => (data ? clone(data) : undefined),
      };
    },
    async set(data, options) {
      if (options?.merge && docs.has(path)) {
        docs.set(path, { ...docs.get(path)!, ...clone(data) });
      } else {
        docs.set(path, clone(data));
      }
    },
    async update(data) {
      if (!docs.has(path)) throw new Error(`Missing doc ${path}`);
      docs.set(path, { ...docs.get(path)!, ...clone(data) });
    },
    async delete() {
      docs.delete(path);
    },
  });

  const db: RbacFirestoreLike = {
    doc: (path) => makeRef(path),
    collection: (prefix) => ({
      async get() {
        const prefixWithSlash = `${prefix}/`;
        const matched = Array.from(docs.entries())
          .filter(([k]) => k.startsWith(prefixWithSlash) && !k.slice(prefixWithSlash.length).includes('/'))
          .map(([k, v]) => ({
            exists: true,
            id: k.slice(prefixWithSlash.length),
            data: () => clone(v),
          }));
        return { docs: matched };
      },
    }),
    async runTransaction(fn) {
      const pending: Array<() => void> = [];
      const tx = {
        get: async (ref: RbacDocRefLike) => ref.get(),
        set: (ref: RbacDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }) => {
          pending.push(() => {
            if (options?.merge && docs.has(ref.path)) {
              docs.set(ref.path, { ...docs.get(ref.path)!, ...clone(data) });
            } else {
              docs.set(ref.path, clone(data));
            }
          });
        },
        update: (ref: RbacDocRefLike, data: Record<string, unknown>) => {
          pending.push(() => {
            if (!docs.has(ref.path)) throw new Error(`Missing doc ${ref.path}`);
            docs.set(ref.path, { ...docs.get(ref.path)!, ...clone(data) });
          });
        },
        delete: (ref: RbacDocRefLike) => {
          pending.push(() => {
            docs.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      for (const op of pending) op();
      return result;
    },
  };

  const deps: RbacOpsDeps = {
    db,
    auth: {
      async getUser(uid) {
        return { uid, customClaims: claimsByUid.get(uid) || {} };
      },
      async setCustomUserClaims(uid, claims) {
        claimsByUid.set(uid, clone(claims));
      },
      async revokeRefreshTokens(uid) {
        revokedUids.push(uid);
      },
    },
    serverTimestamp: () => 'SERVER_TS',
    nowMs: () => 1_765_000_000_000,
  };

  // Seed canonical Owner (Super Admin), Admin, and Worker
  docs.set('userAuthMap/uid_owner', {
    auth_uid: 'uid_owner',
    userId: 'user_lucee_gmail',
    email: 'luceecode@gmail.com',
    name: 'Owner',
    role: 'super_admin',
    status: 'ACTIVE',
  });
  docs.set('users/user_lucee_gmail', {
    id: 'user_lucee_gmail',
    auth_uid: 'uid_owner',
    email: 'luceecode@gmail.com',
    name: 'Owner',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
    password_configured: true,
  });

  docs.set('userAuthMap/uid_admin', {
    auth_uid: 'uid_admin',
    userId: 'user_admin',
    email: 'admin@test.local',
    name: 'Admin One',
    role: 'admin',
    status: 'ACTIVE',
  });
  docs.set('users/user_admin', {
    id: 'user_admin',
    auth_uid: 'uid_admin',
    email: 'admin@test.local',
    name: 'Admin One',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
    password_configured: true,
  });

  docs.set('userAuthMap/uid_staff', {
    auth_uid: 'uid_staff',
    userId: 'user_staff',
    email: 'staff@test.local',
    name: 'Staff One',
    role: 'carpenter',
    status: 'ACTIVE',
  });
  docs.set('users/user_staff', {
    id: 'user_staff',
    auth_uid: 'uid_staff',
    email: 'staff@test.local',
    name: 'Staff One',
    role: 'carpenter',
    status: 'ACTIVE',
    is_active: true,
    password_configured: true,
  });

  const ownerCtx = {
    uid: 'uid_owner',
    token: {
      email: 'luceecode@gmail.com',
      email_verified: true,
      authMethod: 'uid_password',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_lucee_gmail',
    },
  };
  const adminCtx = {
    uid: 'uid_admin',
    token: {
      email: 'admin@test.local',
      authMethod: 'uid_password',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_admin',
    },
  };

  return { docs, claimsByUid, revokedUids, deps, ownerCtx, adminCtx };
}

test('Stage 4: blocks role alias shadowing on create and duplicate, persists department on all scopes', async () => {
  const { deps, ownerCtx } = createMemoryRbacEnv();

  await assert.rejects(
    () =>
      executeCreateCustomRole(
        ownerCtx,
        { name: 'Fake CNC', slug: 'cnc_manager', permissions: { orders: ['view'] } },
        deps
      ),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'already-exists'
  );

  await assert.rejects(
    () =>
      executeDuplicateCustomRole(
        ownerCtx,
        { sourceRoleId: 'carpenter', name: 'Fake Operator', slug: 'operator' },
        deps
      ),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'already-exists'
  );

  const created = await executeCreateCustomRole(
    ownerCtx,
    {
      name: 'Quotation Reviewer',
      slug: 'quotation_reviewer',
      description: 'Reviews and deletes draft quotations',
      scope: 'all',
      department: 'Sales Ops',
      permissions: { quotations: ['view', 'edit', 'delete'], crm: ['view'] },
    },
    deps
  );
  assert.equal(created.role.department, 'Sales Ops');

  const updated = await executeUpdateCustomRole(
    ownerCtx,
    { roleId: 'quotation_reviewer', department: 'Commercial' },
    deps
  );
  assert.equal(updated.role.department, 'Commercial');

  const cleared = await executeUpdateCustomRole(
    ownerCtx,
    { roleId: 'quotation_reviewer', department: '' },
    deps
  );
  assert.equal(cleared.role.department, undefined);
});

test('Stage 4: blocks deactivating any system role and blocks non-Super-Admin editing role above authority', async () => {
  const { docs, deps, ownerCtx, adminCtx } = createMemoryRbacEnv();

  await assert.rejects(
    () => executeUpdateCustomRole(ownerCtx, { roleId: 'carpenter', isActive: false }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'permission-denied'
  );

  docs.set('roles/super_helper', {
    id: 'super_helper',
    name: 'Super Helper',
    slug: 'super_helper',
    description: 'Has role_management:delete',
    permissions: { role_management: ['view', 'delete'] },
    scope: 'all',
    isSystem: false,
    isProtected: false,
    isActive: true,
  });

  await assert.rejects(
    () => executeUpdateCustomRole(adminCtx, { roleId: 'super_helper', name: 'Hijacked' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'permission-denied'
  );
});

test('Stage 4: deleteCustomRole enforces auth, role_management:delete, system protection, active assignment block, and clean deletion', async () => {
  const { docs, deps, ownerCtx, adminCtx } = createMemoryRbacEnv();

  await executeCreateCustomRole(
    ownerCtx,
    {
      name: 'Temp Auditor',
      slug: 'temp_auditor',
      permissions: { reports: ['view', 'export'] },
    },
    deps
  );

  // Unauthenticated denied
  await assert.rejects(
    () => executeDeleteCustomRole(null, { roleId: 'temp_auditor' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'unauthenticated'
  );

  // Admin lacks role_management:delete -> denied
  await assert.rejects(
    () => executeDeleteCustomRole(adminCtx, { roleId: 'temp_auditor' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'permission-denied'
  );

  // Protected/system roles cannot be deleted
  for (const sysRole of ['super_admin', 'admin', 'manager', 'carpenter']) {
    await assert.rejects(
      () => executeDeleteCustomRole(ownerCtx, { roleId: sysRole }, deps),
      (err: unknown) => err instanceof ServerRbacError && err.code === 'permission-denied'
    );
  }

  // Assign active user -> delete blocked
  await executeAssignUserRole(ownerCtx, { userId: 'user_staff', roleId: 'temp_auditor' }, deps);
  await assert.rejects(
    () => executeDeleteCustomRole(ownerCtx, { roleId: 'temp_auditor' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'failed-precondition'
  );

  // Reassign user away -> delete succeeds
  await executeAssignUserRole(ownerCtx, { userId: 'user_staff', roleId: 'carpenter' }, deps);
  const deleted = await executeDeleteCustomRole(ownerCtx, { roleId: 'temp_auditor' }, deps);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.roleId, 'temp_auditor');
  assert.equal(docs.has('roles/temp_auditor'), false);

  const auditEntries = Array.from(docs.entries()).filter(([k]) => k.startsWith('auditLogs/'));
  assert.ok(auditEntries.some(([, v]) => v.target_resource === 'roles/temp_auditor'));

  // Deleting again -> not-found
  await assert.rejects(
    () => executeDeleteCustomRole(ownerCtx, { roleId: 'temp_auditor' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'not-found'
  );
});

test('Stage 4: soft-deleted callers and targets are rejected across RBAC, staff lifecycle, and quotation soft-delete', async () => {
  const { docs, deps, ownerCtx } = createMemoryRbacEnv();

  // Soft-deleted target cannot receive role assignment
  docs.set('users/user_deleted', {
    id: 'user_deleted',
    auth_uid: 'uid_deleted',
    email: 'del@test.local',
    name: 'Deleted User',
    role: 'carpenter',
    status: 'ACTIVE',
    is_active: true,
    deleted: true,
  });
  docs.set('userAuthMap/uid_deleted', {
    auth_uid: 'uid_deleted',
    userId: 'user_deleted',
    email: 'del@test.local',
    role: 'admin',
    status: 'ACTIVE',
  });

  await assert.rejects(
    () => executeAssignUserRole(ownerCtx, { userId: 'user_deleted', roleId: 'carpenter' }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'failed-precondition'
  );

  // Soft-deleted caller rejected in RBAC
  await assert.rejects(
    () => resolveVerifiedRbacCaller({ uid: 'uid_deleted', token: { email: 'del@test.local' } }, deps),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'permission-denied'
  );

  // Soft-deleted caller rejected in staffAccountOps
  await assert.rejects(
    () =>
      executeUpdateStaffAccount(
        { uid: 'uid_deleted', token: { email: 'del@test.local' } },
        { userId: 'user_staff', name: 'Nope' },
        {
          db: deps.db as unknown as StaffAccountLifecycleExtendedDeps['db'],
          auth: deps.auth as unknown as StaffAccountLifecycleExtendedDeps['auth'],
          serverTimestamp: () => 'SERVER_TS',
          fromMillis: (ms) => ({ __type: 'Timestamp', ms }),
          nowMs: () => 1_765_000_000_000,
        }
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );

  // Demoted admin in userRoleAssignments cannot invoke staffAccountOps despite stale users.role='admin'
  docs.set('userRoleAssignments/user_admin', {
    userId: 'user_admin',
    roleId: 'carpenter',
    version: 2,
  });
  await assert.rejects(
    () =>
      executeUpdateStaffAccount(
        { uid: 'uid_admin', token: { email: 'admin@test.local' } },
        { userId: 'user_staff', name: 'Blocked Demoted Admin' },
        {
          db: deps.db as unknown as StaffAccountLifecycleExtendedDeps['db'],
          auth: deps.auth as unknown as StaffAccountLifecycleExtendedDeps['auth'],
          serverTimestamp: () => 'SERVER_TS',
          fromMillis: (ms) => ({ __type: 'Timestamp', ms }),
          nowMs: () => 1_765_000_000_000,
        }
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
});

test('Stage 4: softDeleteCRMQuotation honors custom role permissions and blocks demoted manager', async () => {
  const { docs, deps } = createMemoryRbacEnv();

  docs.set('crmQuotations/q_1', {
    id: 'q_1',
    customer_name: 'Test Customer',
    status: 'Draft',
    totalAmount: 1500,
  });
  docs.set('roles/quote_deleter', {
    id: 'quote_deleter',
    name: 'Quote Deleter',
    slug: 'quote_deleter',
    permissions: { quotations: ['view', 'delete'] },
    isActive: true,
    isSystem: false,
    isProtected: false,
  });
  docs.set('roles/quote_viewer', {
    id: 'quote_viewer',
    name: 'Quote Viewer',
    slug: 'quote_viewer',
    permissions: { quotations: ['view'] },
    isActive: true,
    isSystem: false,
    isProtected: false,
  });

  // Assign user_staff to quote_viewer -> DENIED
  docs.set('userRoleAssignments/user_staff', { userId: 'user_staff', roleId: 'quote_viewer' });
  await assert.rejects(
    () =>
      executeSoftDeleteCRMQuotation(
        { uid: 'uid_staff', token: { email: 'staff@test.local' } },
        { quotationId: 'q_1' },
        {
          db: deps.db as unknown as ServerFirestoreLike,
          serverTimestamp: () => 'SERVER_TS',
          fromMillis: (ms) => ({ __type: 'Timestamp', ms }),
          nowMs: () => 1_765_000_000_000,
        }
      ),
    (err: unknown) => err instanceof ServerSoftDeleteError && err.code === 'permission-denied'
  );

  // Stale manager demoted via userRoleAssignments to quote_viewer -> DENIED
  docs.set('userAuthMap/uid_mgr', {
    auth_uid: 'uid_mgr',
    userId: 'user_mgr',
    email: 'mgr@test.local',
    role: 'manager',
    status: 'ACTIVE',
  });
  docs.set('users/user_mgr', {
    id: 'user_mgr',
    auth_uid: 'uid_mgr',
    email: 'mgr@test.local',
    name: 'Demoted Manager',
    role: 'manager',
    status: 'ACTIVE',
    is_active: true,
  });
  docs.set('userRoleAssignments/user_mgr', { userId: 'user_mgr', roleId: 'quote_viewer' });
  await assert.rejects(
    () =>
      executeSoftDeleteCRMQuotation(
        { uid: 'uid_mgr', token: { email: 'mgr@test.local' } },
        { quotationId: 'q_1' },
        {
          db: deps.db as unknown as ServerFirestoreLike,
          serverTimestamp: () => 'SERVER_TS',
          fromMillis: (ms) => ({ __type: 'Timestamp', ms }),
          nowMs: () => 1_765_000_000_000,
        }
      ),
    (err: unknown) => err instanceof ServerSoftDeleteError && err.code === 'permission-denied'
  );

  // Custom role with quotations:delete -> ALLOWED
  docs.set('userRoleAssignments/user_staff', { userId: 'user_staff', roleId: 'quote_deleter' });
  const res = await executeSoftDeleteCRMQuotation(
    { uid: 'uid_staff', token: { email: 'staff@test.local' } },
    { quotationId: 'q_1' },
    {
      db: deps.db as unknown as ServerFirestoreLike,
      serverTimestamp: () => 'SERVER_TS',
      fromMillis: (ms) => ({ __type: 'Timestamp', ms }),
      nowMs: () => 1_765_000_000_000,
    }
  );
  assert.equal(res.status, 'IN_TRASH');
  assert.ok(res.trashId);
  assert.equal(docs.has('crmQuotations/q_1'), false);
});

test('Stage 4: frontend RBAC fails closed on deleted/inactive custom roles, honors overrides, and defaults unknown roles to profile', () => {
  const customRoles: CustomRoleDefinition[] = [
    ...BUILT_IN_ROLE_DEFINITIONS,
    {
      id: 'billing_clerk',
      name: 'Billing Clerk',
      slug: 'billing_clerk',
      description: 'CRM read-only',
      permissions: { crm: ['view'] },
      scope: 'all',
      isSystem: false,
      isProtected: false,
      isActive: true,
    },
    {
      id: 'inactive_clerk',
      name: 'Inactive Clerk',
      slug: 'inactive_clerk',
      description: 'Inactive custom role',
      permissions: { crm: ['view'], orders: ['view'] },
      scope: 'all',
      isSystem: false,
      isProtected: false,
      isActive: false,
    },
    {
      id: 'minimal_role',
      name: 'Minimal Role',
      slug: 'minimal_role',
      description: 'Reports export only (no mapped sidebar module)',
      permissions: { audit_logs: ['view'] },
      scope: 'all',
      isSystem: false,
      isProtected: false,
      isActive: true,
    },
  ];

  // Explicit custom role overrides stale legacy built-in role
  const switchedUser = {
    id: 'u1',
    role: 'manager',
    custom_role_id: 'billing_clerk',
    status: 'ACTIVE',
    is_active: true,
  };
  assert.equal(isUserAuthorized(switchedUser, 'crm', customRoles), true);
  assert.equal(isUserAuthorized(switchedUser, 'orders', customRoles), false);

  // Deleted custom role fails closed (does not fall back to manager)
  const deletedRoleUser = {
    id: 'u2',
    role: 'manager',
    custom_role_id: 'deleted_role_xyz',
    status: 'ACTIVE',
    is_active: true,
  };
  assert.equal(isUserAuthorized(deletedRoleUser, 'orders', customRoles), false);

  // Inactive custom role fails closed
  const inactiveRoleUser = {
    id: 'u3',
    role: 'manager',
    custom_role_id: 'inactive_clerk',
    status: 'ACTIVE',
    is_active: true,
  };
  assert.equal(isUserAuthorized(inactiveRoleUser, 'crm', customRoles), false);

  // Built-in role override (with updatedAt) revokes tab access
  const overriddenRoles: CustomRoleDefinition[] = BUILT_IN_ROLE_DEFINITIONS.map((r) =>
    r.id === 'manager'
      ? {
          ...r,
          permissions: { orders: ['view'] },
          updatedAt: '2026-12-24T00:00:00.000Z',
        }
      : r
  );
  const mgr = { id: 'u4', role: 'manager', status: 'ACTIVE', is_active: true };
  assert.equal(isUserAuthorized(mgr, 'orders', overriddenRoles), true);
  assert.equal(isUserAuthorized(mgr, 'crm', overriddenRoles), false);

  // Unknown roles land on least-privilege 'profile' tab
  assert.equal(getDefaultTabForRole('completely_unknown_role'), 'profile');
  assert.equal(getCustomRoleDefaultTab('completely_unknown_role', customRoles), 'profile');

  // Worker switched to custom role gets custom role nav, not legacy worker nav
  const workerWithCustomRole = {
    id: 'u5',
    role: 'carpenter',
    custom_role_id: 'billing_clerk',
    status: 'ACTIVE',
    is_active: true,
  };
  const navIds = getNavItemsForUser(workerWithCustomRole, undefined, false, customRoles).map((n) => n.id);
  assert.deepEqual(navIds, ['crm']);

  // Minimal custom role with zero mapped tabs still gets profile nav
  const minimalUser = {
    id: 'u6',
    role: 'minimal_role',
    custom_role_id: 'minimal_role',
    status: 'ACTIVE',
    is_active: true,
  };
  const minimalNav = getNavItemsForUser(minimalUser, undefined, false, customRoles).map((n) => n.id);
  assert.deepEqual(minimalNav, ['profile']);
});
