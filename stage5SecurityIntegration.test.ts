/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPasswordScrypt } from './functions/src/passwordCredentials.ts';
import {
  executeAuthenticateWithLoginId,
  ServerLoginAuthError,
} from './functions/src/authenticateWithLoginId.ts';
import {
  executeChangeOwnPassword,
  ServerChangePasswordError,
} from './functions/src/changeOwnPassword.ts';
import {
  executeSetStaffLoginPassword,
  ServerStaffPasswordError,
  type StaffPasswordAuthUserRecord,
  type StaffPasswordDocRef,
  type StaffPasswordFirestoreLike,
  type StaffPasswordQueryRef,
} from './functions/src/setStaffLoginPassword.ts';
import {
  executeGetHardwareDashboardProjection,
  executeUpsertHardwareUserPermissions,
  type HardwareServerFirestoreLike,
} from './functions/src/hardwareServerOps.ts';
import {
  executeSoftDeleteCRMQuotation,
  ServerSoftDeleteError,
  type ServerFirestoreLike,
} from './functions/src/softDeleteCRMQuotation.ts';
import {
  executeAssignUserRole,
  executeDeleteCustomRole,
  type RbacFirestoreLike,
} from './functions/src/rbacOps.ts';
import { ServerRbacError } from './functions/src/rbacTypes.ts';

function createSecurityMemoryEnv() {
  const docs = new Map<string, Record<string, unknown>>();
  const authUsers = new Map<string, StaffPasswordAuthUserRecord>();
  const lastTokenClaims = new Map<string, Record<string, unknown>>();
  const revokedUids: string[] = [];

  const clone = <T,>(val: T): T => structuredClone(val);

  const makeDocRef = (path: string): StaffPasswordDocRef => ({
    id: path.split('/').pop() || path,
    path,
    async get() {
      const data = docs.get(path);
      return {
        id: path.split('/').pop() || path,
        exists: Boolean(data),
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

  const makeQuery = (
    prefix: string,
    filters: Array<{ field: string; value: unknown }> = [],
    lim = Infinity
  ): StaffPasswordQueryRef => ({
    where(field, _op, value) {
      return makeQuery(prefix, [...filters, { field, value }], lim);
    },
    limit(n) {
      return makeQuery(prefix, filters, n);
    },
    async get() {
      const prefixSlash = `${prefix}/`;
      const matched = Array.from(docs.entries())
        .filter(([k]) => k.startsWith(prefixSlash) && !k.slice(prefixSlash.length).includes('/'))
        .filter(([, v]) => filters.every((f) => v[f.field] === f.value))
        .slice(0, lim)
        .map(([k, v]) => ({
          id: k.slice(prefixSlash.length),
          exists: true,
          data: () => clone(v),
        }));
      return { docs: matched, empty: matched.length === 0 };
    },
  });

  const db: StaffPasswordFirestoreLike = {
    doc: (path) => makeDocRef(path),
    collection: (prefix) => ({
      ...makeQuery(prefix),
      doc: (id: string) => makeDocRef(`${prefix}/${id}`),
    }),
    async runTransaction(fn) {
      const pending: Array<() => void> = [];
      const tx = {
        get: async (ref: StaffPasswordDocRef) => ref.get(),
        set: (ref: StaffPasswordDocRef, data: Record<string, unknown>, options?: { merge?: boolean }) => {
          pending.push(() => {
            if (options?.merge && docs.has(ref.path)) {
              docs.set(ref.path, { ...docs.get(ref.path)!, ...clone(data) });
            } else {
              docs.set(ref.path, clone(data));
            }
          });
        },
        update: (ref: StaffPasswordDocRef, data: Record<string, unknown>) => {
          pending.push(() => {
            if (!docs.has(ref.path)) throw new Error(`Missing doc ${ref.path}`);
            docs.set(ref.path, { ...docs.get(ref.path)!, ...clone(data) });
          });
        },
        delete: (ref: StaffPasswordDocRef) => {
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

  const auth = {
    async getUser(uid: string) {
      const u = authUsers.get(uid);
      if (!u) {
        const err = new Error(`auth/user-not-found: ${uid}`) as Error & { code: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return clone(u);
    },
    async getUserByEmail(email: string) {
      const lower = email.toLowerCase();
      for (const u of authUsers.values()) {
        if ((u.email || '').toLowerCase() === lower) return clone(u);
      }
      const err = new Error(`auth/user-not-found: ${email}`) as Error & { code: string };
      err.code = 'auth/user-not-found';
      throw err;
    },
    async createUser(props: { email: string; displayName?: string; disabled: boolean }) {
      const uid = `uid_new_${authUsers.size + 1}`;
      const rec: StaffPasswordAuthUserRecord = {
        uid,
        email: props.email,
        emailVerified: false,
        disabled: props.disabled,
        displayName: props.displayName,
        customClaims: {},
        providerData: [],
      };
      authUsers.set(uid, rec);
      return clone(rec);
    },
    async updateUser(uid: string, props: { disabled?: boolean; displayName?: string }) {
      const existing = authUsers.get(uid);
      if (!existing) throw new Error(`Missing auth user ${uid}`);
      const next = {
        ...existing,
        ...(typeof props.disabled === 'boolean' ? { disabled: props.disabled } : {}),
        ...(typeof props.displayName === 'string' ? { displayName: props.displayName } : {}),
      };
      authUsers.set(uid, next);
      return clone(next);
    },
    async setCustomUserClaims(uid: string, claims: Record<string, unknown> | null) {
      const existing = authUsers.get(uid);
      if (!existing) throw new Error(`Missing auth user ${uid}`);
      existing.customClaims = claims ? clone(claims) : {};
    },
    async revokeRefreshTokens(uid: string) {
      revokedUids.push(uid);
    },
    async createCustomToken(uid: string, claims?: Record<string, unknown>) {
      lastTokenClaims.set(uid, claims ? clone(claims) : {});
      return `mock_token_${uid}`;
    },
  };

  return { docs, authUsers, lastTokenClaims, revokedUids, db, auth };
}

test('Stage 5: changeOwnPassword blocks soft-deleted users and syncs authoritative userRoleAssignments claims', async () => {
  const env = createSecurityMemoryEnv();
  const initialCred = await hashPasswordScrypt('OldPass@123', {
    mustChangePassword: true,
    passwordVersion: 1,
  });

  env.authUsers.set('uid_del', {
    uid: 'uid_del',
    email: 'del@staff.local',
    emailVerified: false,
    disabled: false,
    customClaims: {},
    providerData: [],
  });
  env.docs.set('userAuthMap/uid_del', {
    auth_uid: 'uid_del',
    userId: 'user_del',
    email: 'del@staff.local',
    role: 'carpenter',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_del', {
    id: 'user_del',
    auth_uid: 'uid_del',
    email: 'del@staff.local',
    name: 'Soft Deleted',
    role: 'carpenter',
    status: 'ACTIVE',
    is_active: true,
    deleted: true,
  });
  env.docs.set('userCredentials/user_del', { ...initialCred });

  await assert.rejects(
    () =>
      executeChangeOwnPassword(
        { uid: 'uid_del', token: { email: 'del@staff.local' } },
        { currentPassword: 'OldPass@123', newPassword: 'NewPass@456' },
        { db: env.db, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerChangePasswordError && err.code === 'permission-denied'
  );

  // Active user with stale users.role='admin' reassigned to custom role 'billing_clerk'
  env.authUsers.set('uid_u1', {
    uid: 'uid_u1',
    email: 'u1@staff.local',
    emailVerified: false,
    disabled: false,
    customClaims: {},
    providerData: [],
  });
  env.docs.set('userAuthMap/uid_u1', {
    auth_uid: 'uid_u1',
    userId: 'user_u1',
    email: 'u1@staff.local',
    role: 'admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_u1', {
    id: 'user_u1',
    auth_uid: 'uid_u1',
    email: 'u1@staff.local',
    name: 'Reassigned User',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
    must_change_password: true,
  });
  env.docs.set('userCredentials/user_u1', { ...initialCred });
  env.docs.set('userRoleAssignments/user_u1', {
    userId: 'user_u1',
    roleId: 'billing_clerk',
  });

  const res = await executeChangeOwnPassword(
    { uid: 'uid_u1', token: { email: 'u1@staff.local' } },
    { currentPassword: 'OldPass@123', newPassword: 'NewPass@456' },
    { db: env.db, auth: env.auth, serverTimestamp: () => 'TS' }
  );
  assert.equal(res.ok, true);
  assert.equal(res.mustChangePassword, false);
  assert.equal(res.sessionsRevoked, true);
  assert.equal(env.authUsers.get('uid_u1')?.customClaims?.staffRole, 'billing_clerk');
  assert.equal(env.authUsers.get('uid_u1')?.customClaims?.staffCustomRoleId, 'billing_clerk');
});

test('Stage 5: setStaffLoginPassword blocks soft-deleted callers/targets and demoted admins', async () => {
  const env = createSecurityMemoryEnv();

  // Seed soft-deleted admin caller
  env.docs.set('userAuthMap/uid_del_admin', {
    auth_uid: 'uid_del_admin',
    userId: 'user_del_admin',
    email: 'deladmin@test.local',
    role: 'admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_del_admin', {
    id: 'user_del_admin',
    auth_uid: 'uid_del_admin',
    email: 'deladmin@test.local',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
    is_deleted: true,
  });

  // Seed demoted admin caller (stale users.role='admin' vs userRoleAssignments='carpenter')
  env.docs.set('userAuthMap/uid_demoted_admin', {
    auth_uid: 'uid_demoted_admin',
    userId: 'user_demoted_admin',
    email: 'demoted@test.local',
    role: 'admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_demoted_admin', {
    id: 'user_demoted_admin',
    auth_uid: 'uid_demoted_admin',
    email: 'demoted@test.local',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
  });
  env.docs.set('userRoleAssignments/user_demoted_admin', {
    userId: 'user_demoted_admin',
    roleId: 'carpenter',
  });

  // Seed active owner and soft-deleted target
  env.docs.set('userAuthMap/uid_owner', {
    auth_uid: 'uid_owner',
    userId: 'user_lucee_gmail',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_lucee_gmail', {
    id: 'user_lucee_gmail',
    auth_uid: 'uid_owner',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
  });
  env.docs.set('users/user_target_del', {
    id: 'user_target_del',
    name: 'Deleted Target',
    email: 'tdel@test.local',
    role: 'carpenter',
    status: 'INACTIVE',
    is_active: false,
    deleted: true,
  });

  await assert.rejects(
    () =>
      executeSetStaffLoginPassword(
        { uid: 'uid_del_admin', token: { email: 'deladmin@test.local' } },
        { userId: 'user_target_del', newPassword: 'ValidPass@9' },
        { db: env.db, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  await assert.rejects(
    () =>
      executeSetStaffLoginPassword(
        { uid: 'uid_demoted_admin', token: { email: 'demoted@test.local' } },
        { userId: 'user_target_del', newPassword: 'ValidPass@9' },
        { db: env.db, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  await assert.rejects(
    () =>
      executeSetStaffLoginPassword(
        {
          uid: 'uid_owner',
          token: { email: 'luceecode@gmail.com', email_verified: true },
        },
        { userId: 'user_target_del', newPassword: 'ValidPass@9' },
        { db: env.db, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'failed-precondition'
  );
});

test('Stage 5: authenticateWithLoginId uses authoritative userRoleAssignments claims and blocks duplicate Login IDs', async () => {
  const env = createSecurityMemoryEnv();
  const cred = await hashPasswordScrypt('LoginPass@123', {
    mustChangePassword: false,
    passwordVersion: 1,
  });

  env.authUsers.set('uid_login', {
    uid: 'uid_login',
    email: 'stafflogin@internal.local',
    emailVerified: false,
    disabled: false,
    customClaims: {},
    providerData: [],
  });
  env.docs.set('users/user_login', {
    id: 'user_login',
    auth_uid: 'uid_login',
    login_id: 'staff.one',
    login_id_normalized: 'staff.one',
    email: 'stafflogin@internal.local',
    name: 'Staff One',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
  });
  env.docs.set('userCredentials/user_login', { ...cred });
  env.docs.set('userRoleAssignments/user_login', {
    userId: 'user_login',
    roleId: 'dispatch_lead',
  });

  const res = await executeAuthenticateWithLoginId(
    { loginId: 'staff.one', password: 'LoginPass@123' },
    { db: env.db, auth: env.auth, clientIp: '127.0.0.1', serverTimestamp: () => 'TS' }
  );
  assert.equal(res.ok, true);
  assert.equal(env.lastTokenClaims.get('uid_login')?.staffRole, 'dispatch_lead');
  assert.equal(env.lastTokenClaims.get('uid_login')?.staffCustomRoleId, 'dispatch_lead');
  assert.equal(env.docs.get('userAuthMap/uid_login')?.role, 'dispatch_lead');

  // Duplicate login_id_normalized without index entry -> failed-precondition
  env.docs.set('users/user_dup_1', {
    id: 'user_dup_1',
    login_id_normalized: 'dup.id',
    role: 'staff',
    status: 'ACTIVE',
    is_active: true,
  });
  env.docs.set('users/user_dup_2', {
    id: 'user_dup_2',
    login_id_normalized: 'dup.id',
    role: 'staff',
    status: 'ACTIVE',
    is_active: true,
  });
  await assert.rejects(
    () =>
      executeAuthenticateWithLoginId(
        { loginId: 'dup.id', password: 'LoginPass@123' },
        { db: env.db, auth: env.auth, clientIp: '127.0.0.1', serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'failed-precondition'
  );
});

test('Stage 5: hardwareServerOps blocks demoted non-owner super_admin and rejects malformed payloads', async () => {
  const env = createSecurityMemoryEnv();
  env.docs.set('userAuthMap/uid_sa2', {
    auth_uid: 'uid_sa2',
    userId: 'user_sa2',
    email: 'sa2@test.local',
    role: 'super_admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_sa2', {
    id: 'user_sa2',
    auth_uid: 'uid_sa2',
    email: 'sa2@test.local',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
  });
  env.docs.set('userRoleAssignments/user_sa2', {
    userId: 'user_sa2',
    roleId: 'carpenter',
  });

  await assert.rejects(
    () =>
      executeGetHardwareDashboardProjection(
        { uid: 'uid_sa2', token: { email: 'sa2@test.local' } },
        { db: env.db as unknown as HardwareServerFirestoreLike, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerSoftDeleteError && err.code === 'permission-denied'
  );

  // Invalid document IDs & malformed payloads rejected across protected callables
  await assert.rejects(
    () =>
      executeUpsertHardwareUserPermissions(
        { uid: 'uid_sa2', token: { email: 'sa2@test.local' } },
        { target_user_id: '../etc/passwd', permissions: {}, reason: 'bad path' },
        { db: env.db as unknown as HardwareServerFirestoreLike, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerSoftDeleteError && err.code === 'invalid-argument'
  );

  await assert.rejects(
    () =>
      executeSoftDeleteCRMQuotation(
        { uid: 'uid_sa2', token: { email: 'sa2@test.local' } },
        { quotationId: 'bad/id/path' },
        {
          db: env.db as unknown as ServerFirestoreLike,
          serverTimestamp: () => 'TS',
          fromMillis: (ms) => ({ ms }),
        }
      ),
    (err: unknown) => err instanceof ServerSoftDeleteError && err.code === 'invalid-argument'
  );

  env.docs.set('userAuthMap/uid_owner', {
    auth_uid: 'uid_owner',
    userId: 'user_lucee_gmail',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
  });
  env.docs.set('users/user_lucee_gmail', {
    id: 'user_lucee_gmail',
    auth_uid: 'uid_owner',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
  });

  await assert.rejects(
    () =>
      executeAssignUserRole(
        { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
        { userId: 'a/b/c', roleId: 'carpenter' },
        { db: env.db as unknown as RbacFirestoreLike, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'invalid-argument'
  );

  await assert.rejects(
    () =>
      executeDeleteCustomRole(
        { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
        { roleId: '../../roles/admin' },
        { db: env.db as unknown as RbacFirestoreLike, auth: env.auth, serverTimestamp: () => 'TS' }
      ),
    (err: unknown) => err instanceof ServerRbacError && err.code === 'invalid-argument'
  );
});
