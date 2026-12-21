/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from 'firebase/firestore';
import {
  OWNER_ACCOUNT_EMAIL,
  OWNER_USER_ID,
  canAssignStaffRole,
  canAutoInitializeBom,
  canCreateStandaloneOrder,
  canDeactivateStaffTarget,
  canDeleteStaffTarget,
  canManageStaffCredentials,
  canManageStaffTarget,
  canMoveModuleRecordToTrash,
  canPermanentlyDeleteTrash,
  canRestoreRecentlyDeleted,
  canSoftDeleteCRMQuotation,
  canViewActivityTimeline,
  canViewRecentlyDeleted,
  getEffectiveUserRole,
  isProtectedOwnerTarget,
  isProtectedSuperAdminTarget,
  isSuperAdminUser,
  isUserAuthorized,
  isWoodMrpOperator,
} from './src/permissions';
import {
  createEmptyHardwarePermissions,
  isVerifiedHardwareSuperAdminBinding,
  validateHardwarePermissionMutation,
} from './src/components/hardwarePermissions';
import {
  clearHardwareTestAuthSession,
  clearHardwareVerifiedTokenClaims,
  extractVerifiedHardwareSessionClaims,
  fetchMyHardwarePermissions,
  refreshHardwareAuthTokenClaims,
  resolveHardwareAuthSession,
  resolveVerifiedHardwareAuthSession,
  setHardwareTestAuthSession,
} from './src/db/hardwarePermissionService';
import { auth } from './src/db/firebase';
import {
  formatStaffLifecycleError,
  formatStaffLifecyclePartialFailures,
  formatStaffPasswordUpdateError,
  staffAccountSummaryToUser,
} from './src/db/staffAuthService';
import type { User } from './src/types';

function makeUser(overrides: Partial<User> & { id: string; role: User['role'] }): User {
  return {
    name: 'Test User',
    email: `${overrides.id}@staff.invalid`,
    initials: 'TU',
    status: 'ACTIVE',
    is_active: true,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMockFirestore(): Firestore {
  return {} as Firestore;
}

function withMockCurrentUser<T>(
  mockUser: unknown,
  fn: () => Promise<T> | T
): Promise<T> {
  const originalDesc = Object.getOwnPropertyDescriptor(auth, 'currentUser');
  Object.defineProperty(auth, 'currentUser', {
    configurable: true,
    get: () => mockUser,
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      clearHardwareVerifiedTokenClaims();
      if (originalDesc) {
        Object.defineProperty(auth, 'currentUser', originalDesc);
      } else {
        delete (auth as unknown as Record<string, unknown>).currentUser;
      }
    });
}

test('extractVerifiedHardwareSessionClaims extracts all four lifecycle claims and preserves staffActive: false', () => {
  const activeClaims = extractVerifiedHardwareSessionClaims(
    {
      uid: 'auth_owner_1',
      email: 'user_lucee_gmail@staff.bhisez.local',
      emailVerified: false,
    },
    {
      claims: {
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: true,
        staffUserId: OWNER_USER_ID,
      },
    }
  );
  assert.deepEqual(activeClaims, {
    uid: 'auth_owner_1',
    email: 'user_lucee_gmail@staff.bhisez.local',
    emailVerified: false,
    authMethod: 'uid_password',
    bhisezStaff: true,
    staffActive: true,
    staffUserId: OWNER_USER_ID,
  });

  const inactiveClaims = extractVerifiedHardwareSessionClaims(
    { uid: 'auth_staff_2', email: 'staff2@staff.bhisez.local', emailVerified: false },
    {
      claims: {
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: false,
        staffUserId: 'user_staff_2',
      },
    }
  );
  assert.equal(inactiveClaims.staffActive, false);
  assert.equal(inactiveClaims.bhisezStaff, true);

  const malformedClaims = extractVerifiedHardwareSessionClaims(
    { uid: 'auth_bad', email: 'bad@example.com', emailVerified: true },
    {
      claims: {
        authMethod: '   ',
        bhisezStaff: 'true',
        staffActive: 1,
        staffUserId: '',
      },
    }
  );
  assert.equal('authMethod' in malformedClaims, false);
  assert.equal('bhisezStaff' in malformedClaims, false);
  assert.equal('staffActive' in malformedClaims, false);
  assert.equal('staffUserId' in malformedClaims, false);
});

test('resolveVerifiedHardwareAuthSession caches claims, refreshes after lifecycle change, and discards stale UID races', async () => {
  let tokenVersion = 0;
  const mockOwnerUser = {
    uid: 'uid_owner_live',
    email: 'owner.login@staff.bhisez.local',
    emailVerified: false,
    getIdTokenResult: async (forceRefresh?: boolean) => {
      if (forceRefresh) tokenVersion += 1;
      return {
        claims: {
          authMethod: 'uid_password',
          bhisezStaff: true,
          staffActive: tokenVersion === 0,
          staffUserId: OWNER_USER_ID,
        },
      };
    },
  };

  await withMockCurrentUser(mockOwnerUser, async () => {
    const resolved = await resolveVerifiedHardwareAuthSession();
    assert.ok(resolved);
    assert.equal(resolved.authMethod, 'uid_password');
    assert.equal(resolved.bhisezStaff, true);
    assert.equal(resolved.staffActive, true);
    assert.equal(resolved.staffUserId, OWNER_USER_ID);

    // Synchronous helper reuses verified cached claims for matching UID
    const cached = resolveHardwareAuthSession(undefined as unknown as Firestore);
    assert.equal(cached?.staffActive, true);
    assert.equal(cached?.staffUserId, OWNER_USER_ID);

    // Token refresh after deactivation flips cached claim to false immediately
    const refreshed = await refreshHardwareAuthTokenClaims();
    assert.equal(refreshed?.staffActive, false);
    const afterRefreshSync = resolveHardwareAuthSession(undefined as unknown as Firestore);
    assert.equal(afterRefreshSync?.staffActive, false);
  });

  // Race guard: UID changes while getIdTokenResult is in-flight
  let resolveSlowToken!: (value: { claims: Record<string, unknown> }) => void;
  let activeMock: unknown = {
    uid: 'uid_first',
    email: 'first@staff.invalid',
    emailVerified: false,
    getIdTokenResult: () =>
      new Promise<{ claims: Record<string, unknown> }>((resolve) => {
        resolveSlowToken = resolve;
      }),
  };

  await withMockCurrentUser(null, async () => {
    Object.defineProperty(auth, 'currentUser', {
      configurable: true,
      get: () => activeMock,
    });
    const pending = resolveVerifiedHardwareAuthSession();
    activeMock = {
      uid: 'uid_second',
      email: 'second@staff.invalid',
      emailVerified: true,
      getIdTokenResult: async () => ({
        claims: {
          authMethod: 'uid_password',
          bhisezStaff: true,
          staffActive: true,
          staffUserId: 'user_second',
        },
      }),
    };
    resolveSlowToken({
      claims: {
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: true,
        staffUserId: OWNER_USER_ID,
      },
    });
    assert.equal(await pending, null);
    const second = await resolveVerifiedHardwareAuthSession();
    assert.equal(second?.uid, 'uid_second');
    assert.equal(second?.staffUserId, 'user_second');
  });

  // Revocation error clears cache and fails closed (returns null)
  const revokedUser = {
    uid: 'uid_revoked',
    email: 'revoked@staff.invalid',
    emailVerified: false,
    getIdTokenResult: async () => {
      const err = new Error('Token revoked') as Error & { code: string };
      err.code = 'auth/id-token-revoked';
      throw err;
    },
  };
  await withMockCurrentUser(revokedUser, async () => {
    assert.equal(await resolveVerifiedHardwareAuthSession(), null);
  });
});

test('isVerifiedHardwareSuperAdminBinding rejects inactive staffActive claims and forged Owner claims', () => {
  const ownerProfile = makeUser({
    id: OWNER_USER_ID,
    email: OWNER_ACCOUNT_EMAIL,
    role: 'admin',
    auth_uid: 'uid_owner',
  });
  const ownerMap = {
    auth_uid: 'uid_owner',
    userId: OWNER_USER_ID,
    email: OWNER_ACCOUNT_EMAIL,
    role: 'admin',
    status: 'ACTIVE',
  };

  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: {
        uid: 'uid_owner',
        email: OWNER_ACCOUNT_EMAIL,
        emailVerified: false,
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: true,
        staffUserId: OWNER_USER_ID,
      },
      authMap: ownerMap,
      userDoc: ownerProfile,
    }),
    true
  );

  // Revoked token claim MUST fail closed even for canonical Owner or explicit super_admin
  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: {
        uid: 'uid_owner',
        email: OWNER_ACCOUNT_EMAIL,
        emailVerified: true,
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: false,
        staffUserId: OWNER_USER_ID,
      },
      authMap: ownerMap,
      userDoc: ownerProfile,
    }),
    false
  );

  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: {
        uid: 'uid_sa',
        email: 'sa@company.com',
        emailVerified: false,
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: false,
        staffUserId: 'user_sa',
      },
      authMap: {
        auth_uid: 'uid_sa',
        userId: 'user_sa',
        email: 'sa@company.com',
        role: 'super_admin',
        status: 'ACTIVE',
      },
      userDoc: makeUser({ id: 'user_sa', email: 'sa@company.com', role: 'super_admin', auth_uid: 'uid_sa' }),
    }),
    false
  );

  // Unverified email without uid_password claims rejected
  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: {
        uid: 'uid_owner',
        email: OWNER_ACCOUNT_EMAIL,
        emailVerified: false,
      },
      authMap: ownerMap,
      userDoc: ownerProfile,
    }),
    false
  );

  // Mock Firestore test registry stays isolated and fails closed on staffActive: false
  const mockFs = makeMockFirestore();
  setHardwareTestAuthSession(mockFs, {
    uid: 'uid_test',
    email: 'test@staff.invalid',
    bhisezStaff: true,
    staffActive: false,
    staffUserId: 'user_test',
  });
  return fetchMyHardwarePermissions(mockFs)
    .then((snap) => {
      assert.equal(snap.status, 'UNMAPPED');
      assert.equal(snap.isVerifiedSuperAdmin, false);
    })
    .finally(() => {
      clearHardwareTestAuthSession(mockFs);
    });
});

test('role and staff account lifecycle matrix matches backend rules across all roles', () => {
  const superAdmin = makeUser({ id: 'user_sa', email: 'sa@company.com', role: 'super_admin' });
  const legacyOwner = makeUser({ id: OWNER_USER_ID, email: OWNER_ACCOUNT_EMAIL, role: 'admin' });
  const ordinaryAdmin = makeUser({ id: 'user_admin', email: 'admin@company.com', role: 'admin' });
  const manager = makeUser({ id: 'user_mgr', email: 'mgr@company.com', role: 'manager' });
  const managerWithMrp = makeUser({
    id: 'user_mgr_mrp',
    email: 'mgrmrp@company.com',
    role: 'manager',
    permissions: ['mrp'],
  });
  const cncWorkshop = makeUser({ id: 'user_cnc_mgr', email: 'cncmgr@company.com', role: 'cnc_workshop' });
  const cncOperator = makeUser({ id: 'user_cnc_op', email: 'cncop@company.com', role: 'cnc_operator' });
  const carpenter = makeUser({ id: 'user_carp', email: 'carp@company.com', role: 'carpenter' });

  // Owner identity elevation & protection
  assert.equal(isSuperAdminUser(legacyOwner), true);
  assert.equal(getEffectiveUserRole(legacyOwner), 'super_admin');
  assert.equal(isProtectedOwnerTarget(legacyOwner), true);
  assert.equal(isProtectedSuperAdminTarget(superAdmin), true);
  assert.equal(isProtectedSuperAdminTarget(ordinaryAdmin), false);

  // Super Admin & Legacy Owner can manage/assign/delete other accounts but never self-deactivate/delete
  for (const actor of [superAdmin, legacyOwner]) {
    assert.equal(canManageStaffTarget(actor, ordinaryAdmin), true);
    assert.equal(canManageStaffTarget(actor, carpenter), true);
    assert.equal(canAssignStaffRole(actor, 'super_admin'), true);
    assert.equal(canManageStaffCredentials(actor, ordinaryAdmin), true);
    assert.equal(canDeactivateStaffTarget(actor, actor), false);
    assert.equal(canDeleteStaffTarget(actor, actor), false);
    assert.equal(canDeactivateStaffTarget(actor, carpenter), true);
    assert.equal(canDeleteStaffTarget(actor, carpenter), true);
    assert.equal(canPermanentlyDeleteTrash(actor), true);
    assert.equal(canViewActivityTimeline(actor), true);
  }

  // Standard Admin can manage non-protected staff & credentials, NEVER Super Admin/Owner/self
  assert.equal(isSuperAdminUser(ordinaryAdmin), false);
  assert.equal(canManageStaffTarget(ordinaryAdmin, carpenter), true);
  assert.equal(canManageStaffTarget(ordinaryAdmin, manager), true);
  assert.equal(canManageStaffTarget(ordinaryAdmin, cncOperator), true);
  assert.equal(canManageStaffCredentials(ordinaryAdmin), true);
  assert.equal(canManageStaffCredentials(ordinaryAdmin, carpenter), true);
  assert.equal(canManageStaffTarget(ordinaryAdmin, superAdmin), false);
  assert.equal(canManageStaffTarget(ordinaryAdmin, legacyOwner), false);
  assert.equal(canManageStaffCredentials(ordinaryAdmin, superAdmin), false);
  assert.equal(canManageStaffCredentials(ordinaryAdmin, legacyOwner), false);
  assert.equal(canAssignStaffRole(ordinaryAdmin, 'super_admin'), false);
  assert.equal(canAssignStaffRole(ordinaryAdmin, 'admin'), true);
  assert.equal(canAssignStaffRole(ordinaryAdmin, 'manager'), true);
  assert.equal(canDeactivateStaffTarget(ordinaryAdmin, ordinaryAdmin), false);
  assert.equal(canDeleteStaffTarget(ordinaryAdmin, ordinaryAdmin), false);
  assert.equal(canDeactivateStaffTarget(ordinaryAdmin, superAdmin), false);
  assert.equal(canDeleteStaffTarget(ordinaryAdmin, legacyOwner), false);
  assert.equal(canViewRecentlyDeleted(ordinaryAdmin), true);
  assert.equal(canRestoreRecentlyDeleted(ordinaryAdmin), true);
  assert.equal(canPermanentlyDeleteTrash(ordinaryAdmin), false);

  // Manager restrictions
  assert.equal(isUserAuthorized(manager, 'crm'), true);
  assert.equal(isUserAuthorized(manager, 'orders'), true);
  assert.equal(isUserAuthorized(manager, 'create_order'), true);
  assert.equal(canAutoInitializeBom(manager), true);
  assert.equal(canSoftDeleteCRMQuotation(manager), true);
  assert.equal(isUserAuthorized(manager, 'users'), false);
  assert.equal(isUserAuthorized(manager, 'wood_management'), false);
  assert.equal(isWoodMrpOperator(manager), false);
  assert.equal(isUserAuthorized(manager, 'cnc_workshop'), false);
  assert.equal(canViewRecentlyDeleted(manager), false);
  assert.equal(canViewActivityTimeline(manager), false);
  assert.equal(canCreateStandaloneOrder(manager), false);
  assert.equal(canMoveModuleRecordToTrash(manager, 'users', 'user'), false);
  assert.equal(canManageStaffTarget(manager, carpenter), false);
  assert.equal(canAssignStaffRole(manager, 'carpenter'), false);
  assert.equal(canManageStaffCredentials(manager, carpenter), false);
  assert.equal(canDeactivateStaffTarget(manager, carpenter), false);
  assert.equal(canDeleteStaffTarget(manager, carpenter), false);

  // Manager with explicit custom `mrp` permission gains Wood MRP only
  assert.equal(isWoodMrpOperator(managerWithMrp), true);
  assert.equal(isUserAuthorized(managerWithMrp, 'users'), false);
  assert.equal(canPermanentlyDeleteTrash(managerWithMrp), false);

  // CNC roles
  assert.equal(canManageStaffCredentials(cncWorkshop, cncOperator), false);
  assert.equal(canMoveModuleRecordToTrash(cncWorkshop, 'cnc_workshop', 'cnc_job'), true);
  assert.equal(canMoveModuleRecordToTrash(cncWorkshop, 'users', 'user'), false);
  assert.equal(canMoveModuleRecordToTrash(cncOperator, 'cnc_workshop', 'cnc_program_file'), true);
  assert.equal(canMoveModuleRecordToTrash(cncOperator, 'cnc_workshop', 'cnc_job'), false);
});

test('delegated Hardware MRP permissions protect permissions.manage, self, and Super Admin targets', () => {
  const target = makeUser({ id: 'user_target', email: 'target@company.com', role: 'carpenter' });
  const owner = makeUser({ id: OWNER_USER_ID, email: OWNER_ACCOUNT_EMAIL, role: 'admin' });
  const delegatePerms = {
    ...createEmptyHardwarePermissions(),
    'permissions.manage': true,
    'dashboard.view': true,
  };
  const nextWithDashboardView = {
    ...createEmptyHardwarePermissions(),
    'dashboard.view': true,
  };
  const nextWithPermManage = {
    ...createEmptyHardwarePermissions(),
    'permissions.manage': true,
  };

  // Delegate cannot grant permissions.manage
  assert.throws(
    () =>
      validateHardwarePermissionMutation({
        callerUserId: 'user_delegate',
        callerIsVerifiedSuperAdmin: false,
        callerPermissions: delegatePerms,
        targetUser: target,
        beforePermissions: createEmptyHardwarePermissions(),
        afterPermissions: nextWithPermManage,
        reason: 'Trying to delegate permissions.manage',
      }),
    /Super Admin/i
  );

  // Delegate cannot modify self
  assert.throws(
    () =>
      validateHardwarePermissionMutation({
        callerUserId: 'user_target',
        callerIsVerifiedSuperAdmin: false,
        callerPermissions: delegatePerms,
        targetUser: target,
        beforePermissions: createEmptyHardwarePermissions(),
        afterPermissions: nextWithDashboardView,
        reason: 'Self mutation attempt',
      }),
    /self|own/i
  );

  // Delegate cannot modify canonical Owner
  assert.throws(
    () =>
      validateHardwarePermissionMutation({
        callerUserId: 'user_delegate',
        callerIsVerifiedSuperAdmin: false,
        callerPermissions: delegatePerms,
        targetUser: owner,
        beforePermissions: createEmptyHardwarePermissions(),
        afterPermissions: nextWithDashboardView,
        reason: 'Owner override attempt',
      }),
    /Super Admin/i
  );

  // Verified Super Admin can grant delegated capabilities cleanly
  const valid = validateHardwarePermissionMutation({
    callerUserId: OWNER_USER_ID,
    callerIsVerifiedSuperAdmin: true,
    callerPermissions: delegatePerms,
    targetUser: target,
    beforePermissions: createEmptyHardwarePermissions(),
    afterPermissions: nextWithDashboardView,
    reason: 'Grant read-only hardware dashboard view',
  });
  assert.equal(valid.changedKeys.length, 1);
  assert.equal(valid.changedKeys[0].key, 'dashboard.view');
});

test('password update error messages reflect Admin and Super Admin authorization', () => {
  assert.match(
    formatStaffPasswordUpdateError({ code: 'functions/unauthenticated' }),
    /active Admin or Super Admin/i
  );
  assert.match(
    formatStaffPasswordUpdateError({ code: 'functions/permission-denied' }),
    /active Admin \(for non-privileged staff\) or Super Admin/i
  );
});

test('Stage 1 lifecycle summary mapper and formatters preserve fields and never leak fallback behavior', () => {
  const existing = makeUser({
    id: 'user_staff_9',
    email: 'old@company.com',
    role: 'carpenter',
    last_seen: '2026-12-20T09:00:00.000Z',
    permissions: ['mrp'],
  });
  const mapped = staffAccountSummaryToUser(
    {
      id: 'user_staff_9',
      name: 'Ramesh Rao',
      email: 'ramesh@company.com',
      loginId: 'Ramesh.Rao',
      role: 'manager',
      initials: 'RR',
      status: 'ACTIVE',
      isActive: true,
      authUid: 'uid_ramesh',
      passwordConfigured: true,
      mustChangePassword: true,
      activationStatus: 'ACTIVE',
      googleLinked: false,
      phone: '9876543210',
      permissions: ['mrp'],
      createdAt: '2026-01-10T00:00:00.000Z',
      createdBy: OWNER_USER_ID,
      passwordUpdatedAt: '2026-12-21T00:00:00.000Z',
    },
    existing
  );
  assert.equal(mapped.login_id, 'Ramesh.Rao');
  assert.equal(mapped.login_id_normalized, 'ramesh.rao');
  assert.equal(mapped.auth_uid, 'uid_ramesh');
  assert.equal(mapped.password_configured, true);
  assert.equal(mapped.must_change_password, true);
  assert.equal(mapped.activation_status, 'ACTIVE');
  assert.equal(mapped.google_linked, false);
  assert.equal(mapped.last_seen, '2026-12-20T09:00:00.000Z');
  assert.equal(mapped.created_by, OWNER_USER_ID);
  assert.equal(mapped.phone, '9876543210');

  assert.equal(formatStaffLifecyclePartialFailures([]), null);
  assert.equal(formatStaffLifecyclePartialFailures(undefined), null);
  assert.match(
    formatStaffLifecyclePartialFailures([
      { step: 'claims_sync', message: 'timeout', recoverable: true },
      { step: 'session_revocation', message: 'retry', recoverable: true },
      { step: 'claims_sync', message: 'dup', recoverable: true },
    ]) || '',
    /security claim sync, session revocation/i
  );

  assert.match(
    formatStaffLifecycleError({ code: 'functions/unauthenticated' }, 'create this account'),
    /sign back in as an active Admin or Super Admin/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/unimplemented' }, 'delete this account'),
    /not deployed yet/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/not-found', message: 'Function not found' }, 'create this account'),
    /not deployed yet/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/not-found', message: 'Staff profile not found' }, 'update this account'),
    /could not be found/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/internal', message: 'boom' }, 'update this account'),
    /No partial client-side write was performed/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/permission-denied', message: 'Cannot modify Owner' }, 'update this account'),
    /Cannot modify Owner/i
  );
  assert.match(
    formatStaffLifecycleError({ code: 'functions/unavailable' }, 'deactivate this account'),
    /Unable to reach the account management service/i
  );
});
