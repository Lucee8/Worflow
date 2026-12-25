/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  executeCreateStaffAccount,
  executeDeactivateStaffAccount,
  executeDeleteStaffAccount,
  executeReactivateStaffAccount,
  executeRevokeStaffSessions,
  executeUpdateStaffAccount,
  type StaffAccountLifecycleExtendedDeps,
} from './functions/src/staffAccountOps.ts';
import {
  validateCreateStaffAccountInput,
  validateUpdateStaffAccountInput,
} from './functions/src/staffAccountValidation.ts';
import {
  executeAssignUserRole,
  executeCreateCustomRole,
  type RbacOpsDeps,
} from './functions/src/rbacOps.ts';
import {
  executeAuthenticateWithLoginId,
  type AuthenticateWithLoginIdDeps,
} from './functions/src/authenticateWithLoginId.ts';
import { validatePasswordPolicy } from './functions/src/passwordCredentials.ts';
import type {
  StaffAccountAuthAdminLike,
  StaffAccountCollectionRef,
  StaffAccountDocRef,
  StaffAccountFirestoreLike,
} from './functions/src/staffAccountTypes.ts';
import {
  formatStaffLifecyclePartialFailures,
  staffAccountSummaryToUser,
  validateStaffPasswordPolicy,
} from './src/db/staffAuthService.ts';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const DELETE_SENTINEL = Symbol('deleteField');

function applyPatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_SENTINEL) {
      delete next[key];
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next;
}

interface AuthRec {
  uid: string;
  disabled: boolean;
  displayName?: string;
  email?: string;
  emailVerified: boolean;
  providerData: Array<{ providerId: string }>;
  customClaims?: Record<string, unknown>;
}

function createStage3Env(seed: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, structuredClone(v));
  }

  let authCounter = 1;
  const authUsers = new Map<string, AuthRec>();
  const revokedUids: string[] = [];
  const issuedTokens: Array<{ uid: string; claims?: Record<string, unknown> }> = [];
  let now = Date.UTC(2026, 11, 24, 10, 0, 0);

  const makeSnap = (path: string) => {
    const id = path.split('/').pop() || '';
    const data = store.get(path);
    return {
      exists: Boolean(data),
      id,
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const makeQuery = (
    colPath: string,
    filters: Array<{ field: string; value: unknown }> = [],
    maxCount?: number
  ) => ({
    where(field: string, _op: string, value: unknown) {
      return makeQuery(colPath, [...filters, { field, value }], maxCount);
    },
    limit(n: number) {
      return makeQuery(colPath, filters, n);
    },
    async get() {
      const prefix = `${colPath}/`;
      const matched = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) continue;
        if (filters.every((f) => v[f.field] === f.value)) {
          matched.push(makeSnap(k));
        }
      }
      const docs = typeof maxCount === 'number' ? matched.slice(0, maxCount) : matched;
      return { docs, size: docs.length, empty: docs.length === 0 };
    },
  });

  const makeRef = (path: string): StaffAccountDocRef => ({
    path,
    id: path.split('/').pop() || '',
    async get() {
      return makeSnap(path);
    },
    async set(data, options) {
      if (options?.merge && store.has(path)) {
        store.set(path, applyPatch(store.get(path)!, data));
      } else {
        store.set(path, applyPatch({}, data));
      }
    },
    async update(data) {
      const prev = store.get(path);
      if (!prev) throw new Error(`Missing doc: ${path}`);
      store.set(path, applyPatch(prev, data));
    },
    async delete() {
      store.delete(path);
    },
    collection(sub: string): StaffAccountCollectionRef {
      const colPath = `${path}/${sub}`;
      return {
        doc: (id: string) => makeRef(`${colPath}/${id}`),
        where: (field: string, op: string, value: unknown) =>
          makeQuery(colPath, [{ field, value }]),
        limit: (n: number) => makeQuery(colPath, [], n),
        async get() {
          return makeQuery(colPath).get();
        },
      } as unknown as StaffAccountCollectionRef;
    },
  });

  const db: StaffAccountFirestoreLike = {
    doc: (path: string) => makeRef(path),
    collection: (colPath: string) =>
      ({
        doc: (id: string) => makeRef(`${colPath}/${id}`),
        where: (field: string, op: string, value: unknown) =>
          makeQuery(colPath, [{ field, value }]),
        limit: (n: number) => makeQuery(colPath, [], n),
        async get() {
          return makeQuery(colPath).get();
        },
      }) as unknown as StaffAccountCollectionRef,
    async runTransaction(fn) {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: { path: string }) => makeSnap(ref.path),
        set: (
          ref: { path: string },
          data: Record<string, unknown>,
          options?: { merge?: boolean }
        ) => {
          writes.push(() => {
            if (options?.merge && store.has(ref.path)) {
              store.set(ref.path, applyPatch(store.get(ref.path)!, data));
            } else {
              store.set(ref.path, applyPatch({}, data));
            }
          });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          writes.push(() => {
            const prev = store.get(ref.path);
            if (!prev) throw new Error(`Tx doc missing: ${ref.path}`);
            store.set(ref.path, applyPatch(prev, data));
          });
        },
        delete: (ref: { path: string }) => {
          writes.push(() => {
            store.delete(ref.path);
          });
        },
      };
      const out = await fn(tx);
      for (const w of writes) w();
      return out;
    },
  };

  const auth: StaffAccountAuthAdminLike & {
    createCustomToken: (uid: string, claims?: Record<string, unknown>) => Promise<string>;
  } = {
    async getUser(uid) {
      const u = authUsers.get(uid);
      if (!u) {
        const err = new Error('auth/user-not-found') as Error & { code: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return structuredClone(u);
    },
    async getUserByEmail(email) {
      const lower = email.trim().toLowerCase();
      for (const u of authUsers.values()) {
        if (u.email?.toLowerCase() === lower) return structuredClone(u);
      }
      const err = new Error('auth/user-not-found') as Error & { code: string };
      err.code = 'auth/user-not-found';
      throw err;
    },
    async createUser(props) {
      const uid = `uid_s3_${authCounter++}`;
      const rec: AuthRec = {
        uid,
        disabled: Boolean(props.disabled),
        displayName: props.displayName,
        email: props.email,
        emailVerified: false,
        providerData: [],
        customClaims: {},
      };
      authUsers.set(uid, rec);
      return structuredClone(rec);
    },
    async updateUser(uid, props) {
      const prev = authUsers.get(uid);
      if (!prev) throw new Error(`Auth user missing: ${uid}`);
      const next: AuthRec = {
        ...prev,
        ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
        ...(props.displayName !== undefined ? { displayName: props.displayName } : {}),
      };
      authUsers.set(uid, next);
      return structuredClone(next);
    },
    async deleteUser(uid) {
      authUsers.delete(uid);
    },
    async setCustomUserClaims(uid, claims) {
      const prev = authUsers.get(uid) || {
        uid,
        disabled: false,
        emailVerified: false,
        providerData: [],
      };
      authUsers.set(uid, { ...prev, customClaims: structuredClone(claims) });
    },
    async revokeRefreshTokens(uid) {
      revokedUids.push(uid);
    },
    async createCustomToken(uid, claims) {
      issuedTokens.push({ uid, claims: claims ? structuredClone(claims) : undefined });
      return `custom-token:${uid}:${String(claims?.staffCustomRoleId ?? '')}`;
    },
  };

  const superAdminCtx = {
    uid: 'uid_super',
    token: {
      email: 'luceecode@gmail.com',
      email_verified: true,
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_lucee_gmail',
      staffCustomRoleId: null,
    },
  };

  authUsers.set('uid_super', {
    uid: 'uid_super',
    disabled: false,
    email: 'luceecode@gmail.com',
    emailVerified: true,
    providerData: [],
    customClaims: {
      authMethod: 'login_id',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_lucee_gmail',
      staffCustomRoleId: null,
    },
  });

  store.set('users/user_lucee_gmail', {
    id: 'user_lucee_gmail',
    name: 'Lucee Owner',
    email: 'luceecode@gmail.com',
    login_id: 'owner.admin',
    login_id_normalized: 'owner.admin',
    role: 'super_admin',
    initials: 'LO',
    status: 'ACTIVE',
    is_active: true,
    auth_uid: 'uid_super',
  });
  store.set('userAuthMap/uid_super', {
    auth_uid: 'uid_super',
    userId: 'user_lucee_gmail',
    email: 'luceecode@gmail.com',
    login_id: 'owner.admin',
    role: 'super_admin',
    status: 'ACTIVE',
  });

  const deps: StaffAccountLifecycleExtendedDeps = {
    db,
    auth,
    serverTimestamp: () => 'SERVER_TS',
    fromMillis: (ms: number) => ({ __type: 'Timestamp', ms }),
    deleteField: () => DELETE_SENTINEL,
    nowMs: () => now,
  };

  const rbacDeps: RbacOpsDeps = {
    db: db as unknown as RbacOpsDeps['db'],
    auth: auth as unknown as RbacOpsDeps['auth'],
    serverTimestamp: () => 'SERVER_TS',
    nowMs: () => now,
  };

  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: db as unknown as AuthenticateWithLoginIdDeps['db'],
    auth,
    nowMs: () => now,
  };

  return {
    store,
    authUsers,
    revokedUids,
    issuedTokens,
    superAdminCtx,
    deps,
    rbacDeps,
    loginDeps,
    advanceMs: (ms: number) => {
      now += ms;
    },
  };
}

test('Stage 3: create staff user with staff role, department, hourlyRate, notes, initial password, and no secret leaks', async () => {
  const env = createStage3Env();

  const createRes = await executeCreateStaffAccount(
    env.superAdminCtx,
    {
      userId: 'user_staff_01',
      name: 'Anita Sharma',
      loginId: 'anita.staff',
      role: 'staff',
      initials: 'AS',
      status: 'ACTIVE',
      phone: '9876500001',
      department: 'Production',
      hourlyRate: 275,
      notes: 'Morning shift coordinator',
      initialPassword: 'TempPassword1!',
      mustChangePassword: true,
      idempotencyKey: 'crt_s3_01',
    },
    env.deps
  );

  assert.equal(createRes.ok, true);
  assert.equal(createRes.role, 'staff');
  assert.equal(createRes.passwordConfigured, true);
  assert.equal(createRes.mustChangePassword, true);
  assert.equal(createRes.user.department, 'Production');
  assert.equal(createRes.user.hourlyRate, 275);
  assert.equal(createRes.user.notes, 'Morning shift coordinator');

  // Verify Firestore profile & absence of plaintext password / hash / salt
  const userDoc = env.store.get('users/user_staff_01')!;
  assert.equal(userDoc.role, 'staff');
  assert.equal(userDoc.department, 'Production');
  assert.equal(userDoc.hourly_rate, 275);
  assert.equal(userDoc.notes, 'Morning shift coordinator');
  assert.equal(userDoc.must_change_password, true);
  assert.equal('password' in userDoc, false);
  assert.equal('password_hash' in userDoc, false);
  assert.equal('password_salt' in userDoc, false);
  assert.equal(JSON.stringify(userDoc).includes('TempPassword1!'), false);

  // Verify login index & authMap
  assert.equal(env.store.get(`userLoginIds/${sha256('anita.staff')}`)?.userId, 'user_staff_01');
  const authUid = createRes.authUid!;
  assert.equal(env.store.get(`userAuthMap/${authUid}`)?.role, 'staff');
  assert.equal(env.store.get(`userAuthMap/${authUid}`)?.custom_role_id, '');

  // Verify frontend summary mapper preserves all fields
  const mapped = staffAccountSummaryToUser(createRes.user);
  assert.equal(mapped.role, 'staff');
  assert.equal(mapped.department, 'Production');
  assert.equal(mapped.hourly_rate, 275);
  assert.equal(mapped.notes, 'Morning shift coordinator');
  assert.equal(mapped.must_change_password, true);

  // Duplicate Login ID must be rejected
  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        env.superAdminCtx,
        {
          userId: 'user_staff_02',
          name: 'Duplicate Anita',
          loginId: 'ANITA.STAFF',
          role: 'staff',
          initials: 'DA',
        },
        env.deps
      ),
    /already assigned/i
  );
});

test('Stage 3: create user -> assign custom role -> update profile fields -> preserve untouched fields -> switch back to built-in role', async () => {
  const env = createStage3Env();

  // Create custom role
  const roleRes = await executeCreateCustomRole(
    env.superAdminCtx,
    {
      name: 'Billing Clerk',
      slug: 'billing_clerk',
      scope: 'global',
      department: 'Finance',
      permissions: {
        crm: ['view', 'export'],
      },
    },
    env.rbacDeps
  );
  assert.equal(roleRes.role.id, 'billing_clerk');

  // Step 1: Create account with baseline 'staff' role
  const created = await executeCreateStaffAccount(
    env.superAdminCtx,
    {
      userId: 'user_billing_01',
      name: 'Rohan Patel',
      loginId: 'rohan.bill',
      role: 'staff',
      initials: 'RP',
      department: 'Accounts',
      hourlyRate: 300,
      notes: 'Invoice desk',
      initialPassword: 'SafePassword9!',
      mustChangePassword: true,
    },
    env.deps
  );

  // Step 2: Assign custom role immediately (same flow as UsersTab create modal)
  const assigned = await executeAssignUserRole(
    env.superAdminCtx,
    {
      userId: 'user_billing_01',
      roleId: 'billing_clerk',
      department: 'Finance',
    },
    env.rbacDeps
  );
  assert.equal(assigned.roleId, 'billing_clerk');
  assert.equal(assigned.roleName, 'Billing Clerk');
  assert.equal(env.store.get('users/user_billing_01')?.custom_role_id, 'billing_clerk');
  assert.equal(env.store.get('users/user_billing_01')?.custom_role_name, 'Billing Clerk');
  assert.equal(env.store.get(`userAuthMap/${created.authUid}`)?.custom_role_id, 'billing_clerk');
  assert.equal(
    env.authUsers.get(created.authUid!)?.customClaims?.staffCustomRoleId,
    'billing_clerk'
  );

  // Step 3: Edit only hourlyRate & notes — preserve custom role, name, initials, department
  const updated = await executeUpdateStaffAccount(
    env.superAdminCtx,
    {
      userId: 'user_billing_01',
      hourlyRate: 350,
      notes: 'Senior invoice desk',
    },
    env.deps
  );
  assert.equal(updated.role, 'billing_clerk');
  assert.equal(updated.user.customRoleId, 'billing_clerk');
  assert.equal(updated.user.customRoleName, 'Billing Clerk');
  assert.equal(updated.user.department, 'Finance');
  assert.equal(updated.user.hourlyRate, 350);
  assert.equal(updated.user.notes, 'Senior invoice desk');
  assert.equal(env.store.get(`userAuthMap/${created.authUid}`)?.custom_role_id, 'billing_clerk');

  // Step 4: Switch custom role back to built-in role 'staff' and clear notes
  const switched = await executeUpdateStaffAccount(
    env.superAdminCtx,
    {
      userId: 'user_billing_01',
      role: 'staff',
      notes: null,
      department: null,
    },
    env.deps
  );
  assert.equal(switched.roleChanged, true);
  assert.equal(switched.role, 'staff');
  assert.equal(switched.user.customRoleId, '');
  assert.equal(switched.user.customRoleName, '');
  assert.equal(env.store.get('users/user_billing_01')?.custom_role_id, '');
  assert.equal(env.store.get('users/user_billing_01')?.custom_role_name, '');
  assert.equal(env.store.get('users/user_billing_01')?.department, undefined);
  assert.equal(env.store.get('users/user_billing_01')?.notes, undefined);
  assert.equal(env.store.get(`userAuthMap/${created.authUid}`)?.custom_role_id, '');
  assert.equal(env.authUsers.get(created.authUid!)?.customClaims?.staffCustomRoleId, null);

  // Verify summary mapper clears custom_role_id / custom_role_name cleanly
  const mappedBack = staffAccountSummaryToUser(switched.user, {
    ...staffAccountSummaryToUser(updated.user),
    custom_role_id: 'billing_clerk',
    custom_role_name: 'Billing Clerk',
  });
  assert.equal(mappedBack.custom_role_id, '');
  assert.equal(mappedBack.custom_role_name, '');
});

test('Stage 3: full user lifecycle — login -> deactivate -> login rejected -> reactivate -> login allowed -> revoke -> soft-delete -> login rejected & trash preserved', async () => {
  const env = createStage3Env();

  const created = await executeCreateStaffAccount(
    env.superAdminCtx,
    {
      userId: 'user_life_01',
      name: 'Vikram Rao',
      loginId: 'vikram.ops',
      role: 'carpenter',
      initials: 'VR',
      department: 'Workshop',
      initialPassword: 'WorkshopPassword1!',
      mustChangePassword: false,
    },
    env.deps
  );
  const authUid = created.authUid!;

  // 1. Active user can authenticate
  const loginOk = await executeAuthenticateWithLoginId(
    { loginId: 'vikram.ops', password: 'WorkshopPassword1!' },
    env.loginDeps
  );
  assert.equal(loginOk.ok, true);
  assert.equal(loginOk.userId, 'user_life_01');

  // 2. Deactivate user -> revokes sessions & blocks login
  const deact = await executeDeactivateStaffAccount(
    env.superAdminCtx,
    { userId: 'user_life_01', status: 'INACTIVE', reason: 'On extended leave' },
    env.deps
  );
  assert.equal(deact.status, 'INACTIVE');
  assert.equal(env.revokedUids.includes(authUid), true);
  assert.equal(env.authUsers.get(authUid)?.customClaims?.staffActive, false);

  await assert.rejects(
    () =>
      executeAuthenticateWithLoginId(
        { loginId: 'vikram.ops', password: 'WorkshopPassword1!' },
        env.loginDeps
      ),
    /inactive|disabled|denied/i
  );

  // 3. Reactivate user -> login works again
  const react = await executeReactivateStaffAccount(
    env.superAdminCtx,
    { userId: 'user_life_01', reason: 'Returned from leave' },
    env.deps
  );
  assert.equal(react.status, 'ACTIVE');
  assert.equal(env.authUsers.get(authUid)?.customClaims?.staffActive, true);

  const loginAgain = await executeAuthenticateWithLoginId(
    { loginId: 'vikram.ops', password: 'WorkshopPassword1!' },
    env.loginDeps
  );
  assert.equal(loginAgain.ok, true);

  // 4. Revoke active sessions manually
  const revCountBefore = env.revokedUids.length;
  const revRes = await executeRevokeStaffSessions(
    env.superAdminCtx,
    { userId: 'user_life_01', reason: 'Security refresh' },
    env.deps
  );
  assert.equal(revRes.sessionsRevoked, true);
  assert.equal(env.revokedUids.length, revCountBefore + 1);

  // 5. Soft-delete user -> archived in Trash, auth disabled, login rejected
  const delRes = await executeDeleteStaffAccount(
    env.superAdminCtx,
    { userId: 'user_life_01', reason: 'Offboarded', disableAuth: true },
    env.deps
  );
  assert.equal(delRes.ok, true);
  assert.equal(delRes.status, 'IN_TRASH');
  assert.ok(env.store.has(`recentlyDeleted/${delRes.trashId}`));
  assert.equal(env.authUsers.get(authUid)?.disabled, true);
  assert.equal(env.store.has('users/user_life_01'), false);

  await assert.rejects(
    () =>
      executeAuthenticateWithLoginId(
        { loginId: 'vikram.ops', password: 'WorkshopPassword1!' },
        env.loginDeps
      ),
    /invalid|inactive|disabled|denied/i
  );
});

test('Stage 3: department validation, password policy parity, and activity_timeline partial failure label', () => {
  // Valid department on create & update
  const validCreate = validateCreateStaffAccountInput({
    userId: 'u_dept',
    name: 'Dept Tester',
    loginId: 'dept.test',
    role: 'staff',
    initials: 'DT',
    department: '  Finishing  ',
    hourlyRate: 180,
    notes: 'Notes here',
  });
  assert.equal(validCreate.department, 'Finishing');
  assert.equal(validCreate.hourlyRate, 180);
  assert.equal(validCreate.notes, 'Notes here');

  // Too-long department rejected
  assert.throws(
    () =>
      validateUpdateStaffAccountInput({
        userId: 'u_dept',
        department: 'x'.repeat(65),
      }),
    /64 characters/i
  );

  // Null department clears
  const clearDept = validateUpdateStaffAccountInput({
    userId: 'u_dept',
    department: null,
  });
  assert.equal(clearDept.department, null);

  // Password policy parity across frontend & backend
  const samples = [
    '',
    'short1A',
    '        ',
    'alllowercase',
    '1234567890',
    'ALLUPPERCASE',
    'LowerAnd1',
    'Strong!Pass2026',
    'a'.repeat(129) + '1',
  ];
  for (const s of samples) {
    assert.equal(
      validateStaffPasswordPolicy(s).valid,
      validatePasswordPolicy(s).valid,
      `Mismatch for password sample length=${s.length}`
    );
  }

  // Partial failure formatter handles activity_timeline cleanly
  const msg = formatStaffLifecyclePartialFailures([
    { step: 'activity_timeline', message: 'skipped', recoverable: true },
  ]);
  assert.ok(msg && msg.includes('activity timeline recording'));
});
