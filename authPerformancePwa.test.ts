import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolvePersistedStaffSession,
  resolveTabFromLocation,
  findMatchingLocalStaffUser,
} from './src/db/authSessionHelpers';
import {
  getRequiredSyncCollections,
  diffSyncCollections,
} from './src/db/moduleSyncHelpers';
import {
  isFirebaseSessionInvalidError,
  isFirebaseTransientError,
} from './src/db/firebase';
import type { User } from './src/types';

const ACTIVE_ADMIN: User = {
  id: 'user_lucee_gmail',
  name: 'Lucee Code Administrator',
  email: 'luceecode@gmail.com',
  role: 'admin',
  initials: 'LC',
  status: 'ACTIVE',
  is_active: true,
  created_at: '2026-06-02T18:22:29Z',
};

const ACTIVE_MANAGER: User = {
  id: 'user_yogesh_mgr',
  name: 'Yogesh',
  email: 'yogesh@gmail.com',
  role: 'manager',
  initials: 'YG',
  status: 'ACTIVE',
  is_active: true,
  created_at: '2026-07-04T02:00:00Z',
};

const SUSPENDED_USER: User = {
  id: 'user_suspended_sample',
  name: 'Suspended User',
  email: 'suspended_user@gmail.com',
  role: 'carpenter',
  initials: 'SU',
  status: 'SUSPENDED',
  is_active: false,
  created_at: '2026-07-04T02:00:00Z',
};

test('resolvePersistedStaffSession restores active user on browser refresh without signing out', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_123',
      email: 'yogesh@gmail.com',
      getIdTokenResult: async () => ({ token: 'valid' }),
    },
    {
      resolveFromRemote: async () => ACTIVE_MANAGER,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => null,
      localUsers: [],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'authenticated');
  assert.equal(outcome.shouldSignOut, false);
  assert.equal(outcome.user?.id, ACTIVE_MANAGER.id);
  assert.equal(outcome.user?.role, 'manager');
  assert.equal(outcome.user?.auth_uid, 'uid_123');
});

test('resolvePersistedStaffSession handles unauthenticated null user cleanly without error', async () => {
  const outcome = await resolvePersistedStaffSession(null, {
    resolveFromRemote: async () => ACTIVE_ADMIN,
    isInvalidSessionError: isFirebaseSessionInvalidError,
    isTransientError: isFirebaseTransientError,
    readCachedHint: () => null,
    localUsers: [],
    isOnline: true,
  });

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.user, null);
  assert.equal(outcome.shouldSignOut, false);
});

test('resolvePersistedStaffSession terminates expired or revoked Firebase Auth tokens', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_revoked',
      email: 'yogesh@gmail.com',
      getIdTokenResult: async () => {
        const err = new Error('Token revoked') as Error & { code: string };
        err.code = 'auth/id-token-revoked';
        throw err;
      },
    },
    {
      resolveFromRemote: async () => ACTIVE_MANAGER,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => ACTIVE_MANAGER,
      localUsers: [ACTIVE_MANAGER],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);
  assert.match(outcome.reason || '', /expired|revoked/i);
});

test('resolvePersistedStaffSession blocks suspended/inactive accounts even with valid Firebase Auth token', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_susp',
      email: 'suspended_user@gmail.com',
      getIdTokenResult: async () => ({ token: 'valid' }),
    },
    {
      resolveFromRemote: async () => SUSPENDED_USER,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => null,
      localUsers: [],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);
  assert.match(outcome.reason || '', /SUSPENDED/);
});

test('resolvePersistedStaffSession blocks unlisted unauthorized emails when online', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_stranger',
      email: 'stranger@gmail.com',
      getIdTokenResult: async () => ({ token: 'valid' }),
    },
    {
      resolveFromRemote: async () => null,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => ACTIVE_ADMIN, // Must NOT use cached hint when online lookup says unlisted
      localUsers: [ACTIVE_ADMIN],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);
  assert.match(outcome.reason || '', /not authorized/i);
});

test('resolvePersistedStaffSession restores cached verified session when offline or Firestore unavailable', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_offline',
      email: 'luceecode@gmail.com',
      getIdTokenResult: async () => {
        const err = new Error('Network failed') as Error & { code: string };
        err.code = 'auth/network-request-failed';
        throw err;
      },
    },
    {
      resolveFromRemote: async () => {
        const err = new Error('Client is offline') as Error & { code: string };
        err.code = 'unavailable';
        throw err;
      },
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: (uid, email) =>
        uid === 'uid_offline' && email === 'luceecode@gmail.com' ? ACTIVE_ADMIN : null,
      localUsers: [],
      isOnline: false,
    }
  );

  assert.equal(outcome.status, 'authenticated');
  assert.equal(outcome.shouldSignOut, false);
  assert.equal(outcome.user?.email, 'luceecode@gmail.com');
});

test('resolveTabFromLocation preserves direct URL paths and query tabs on refresh', () => {
  assert.equal(resolveTabFromLocation('/orders', ''), 'orders');
  assert.equal(resolveTabFromLocation('/crm', '?crmTab=quotations'), 'crm');
  assert.equal(resolveTabFromLocation('/cnc-workshop', ''), 'cnc_workshop');
  assert.equal(resolveTabFromLocation('/work-orders', ''), 'create_order');
  assert.equal(resolveTabFromLocation('/', '?tab=wood_management'), 'wood_management');
  assert.equal(resolveTabFromLocation('/', ''), null);
});

test('findMatchingLocalStaffUser matches by auth_uid, login_id_normalized, or case-insensitive email', () => {
  const matchedByEmail = findMatchingLocalStaffUser([ACTIVE_MANAGER], 'uid_x', 'YOGESH@GMAIL.COM');
  assert.equal(matchedByEmail?.id, ACTIVE_MANAGER.id);

  const staffWithLoginId: User = {
    ...ACTIVE_MANAGER,
    id: 'user_swapnil_op',
    login_id: 'Swapnil.CNC',
    login_id_normalized: 'swapnil.cnc',
    email: 'swapnil.cnc@staff.bhisesworkshop.local',
  };
  const matchedBySyntheticLoginId = findMatchingLocalStaffUser(
    [staffWithLoginId],
    'uid_new_device',
    'swapnil.cnc@staff.bhisesworkshop.local'
  );
  assert.equal(matchedBySyntheticLoginId?.id, staffWithLoginId.id);
});

test('resolvePersistedStaffSession masks internal synthetic auth domain in denial reason', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_unlisted_internal',
      email: 'unknown.staff@staff.bhisesworkshop.local',
      getIdTokenResult: async () => ({ token: 'valid' }),
    },
    {
      resolveFromRemote: async () => null,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => null,
      localUsers: [],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);
  assert.equal((outcome.reason || '').includes('staff.bhisesworkshop.local'), false);
  assert.match(outcome.reason || '', /unknown\.staff/);
});

test('getRequiredSyncCollections avoids loading all 16 collections on startup dashboard', () => {
  const dashboardCols = getRequiredSyncCollections(ACTIVE_ADMIN, 'dashboard');
  assert.equal(dashboardCols.includes('users'), true);
  assert.equal(dashboardCols.includes('orders'), true);
  assert.equal(dashboardCols.includes('customers'), true);
  assert.equal(dashboardCols.includes('crmQuotations'), true);
  assert.equal(dashboardCols.includes('crmNotes'), false);
  assert.equal(dashboardCols.includes('crmAttachments'), false);
  assert.equal(dashboardCols.includes('cncJobs'), false);
  assert.equal(dashboardCols.includes('auditLogs'), false);
  assert.equal(dashboardCols.includes('statusLogs'), false);
});

test('getRequiredSyncCollections restricts operators, wood managers, and carpenters strictly to required collections', () => {
  const opCols = getRequiredSyncCollections({ id: 'op1', role: 'cnc_operator' }, 'cnc_workshop');
  assert.deepEqual(opCols, ['users_operator', 'cncJobs_operator', 'cncTools']);

  const woodCols = getRequiredSyncCollections({ id: 'w1', role: 'wood_tab_manager' }, 'wood_management');
  assert.deepEqual(woodCols, ['users', 'orders', 'customers']);

  const carpCols = getRequiredSyncCollections({ id: 'c1', role: 'carpenter' }, 'my_orders');
  assert.deepEqual(carpCols, ['users', 'orders', 'customers', 'statusLogs']);
});

test('diffSyncCollections avoids duplicate listeners and detaches module-only listeners on tab switch', () => {
  const crmCols = getRequiredSyncCollections(ACTIVE_ADMIN, 'crm');
  const cncCols = getRequiredSyncCollections(ACTIVE_ADMIN, 'cnc_workshop');

  const { toRemove, toAdd } = diffSyncCollections(crmCols, cncCols);
  assert.equal(toRemove.includes('crmCustomers'), true);
  assert.equal(toRemove.includes('crmAttachments'), true);
  assert.equal(toRemove.includes('orders'), false);
  assert.equal(toAdd.includes('cncJobs'), true);
  assert.equal(toAdd.includes('cncTools'), true);
  assert.equal(toAdd.includes('statusLogs'), false); // Already subscribed in CRM -> reused without duplicate listener!
  assert.equal(toAdd.includes('users'), false);
});

test('getRequiredSyncCollections includes crmCustomers for both super_admin and manager while gating auditLogs to admins', () => {
  const superAdminCrm = getRequiredSyncCollections({ id: 'sa1', role: 'super_admin' }, 'crm');
  assert.equal(superAdminCrm.includes('crmCustomers'), true);
  assert.equal(superAdminCrm.includes('auditLogs'), true);

  const managerCrm = getRequiredSyncCollections(ACTIVE_MANAGER, 'crm');
  assert.equal(managerCrm.includes('crmCustomers'), true);
  assert.equal(managerCrm.includes('crmQuotations'), true);
  assert.equal(managerCrm.includes('auditLogs'), false);
});
