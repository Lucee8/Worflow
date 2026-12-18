import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  executeSetStaffLoginPassword,
  ServerStaffPasswordError,
  type SetStaffLoginPasswordDeps,
  type StaffPasswordAuthAdminLike,
  type StaffPasswordAuthUserRecord,
  type StaffPasswordCollectionRef,
  type StaffPasswordDocRef,
  type StaffPasswordFirestoreLike,
  type StaffPasswordQueryRef,
} from './functions/src/setStaffLoginPassword';
import {
  executeAuthenticateWithLoginId,
  ServerLoginAuthError,
  type AuthenticateWithLoginIdDeps,
  type LoginAuthAdminLike,
} from './functions/src/authenticateWithLoginId';
import { isSuperAdminUser } from './src/permissions';
import { formatStaffPasswordUpdateError, formatUserIdSignInError } from './src/db/staffAuthService';
import {
  getDisplayContactEmail,
  getDisplayLoginId,
  toInternalStaffAuthEmail,
} from './src/db/loginIdUtils';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function createInMemoryFirestore(initialDocs: Record<string, Record<string, unknown>> = {}): {
  db: StaffPasswordFirestoreLike;
  docs: Map<string, Record<string, unknown>>;
} {
  const docs = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initialDocs)) {
    docs.set(k, { ...v });
  }

  const makeDocRef = (path: string): StaffPasswordDocRef => {
    const parts = path.split('/').filter(Boolean);
    const id = parts[parts.length - 1] || '';
    return {
      id,
      path,
      async get() {
        const data = docs.get(path);
        return {
          id,
          exists: Boolean(data),
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
        if (options?.merge && docs.has(path)) {
          docs.set(path, { ...(docs.get(path) || {}), ...data });
        } else {
          docs.set(path, { ...data });
        }
      },
      async update(data: Record<string, unknown>) {
        if (!docs.has(path)) {
          throw new Error(`Document missing for update: ${path}`);
        }
        docs.set(path, { ...(docs.get(path) || {}), ...data });
      },
      async delete() {
        docs.delete(path);
      },
    };
  };

  const makeQueryRef = (
    colPath: string,
    filters: Array<{ field: string; value: unknown }> = [],
    maxCount?: number
  ): StaffPasswordQueryRef => {
    const q: StaffPasswordQueryRef = {
      where(fieldPath: string, _opStr: '==', value: unknown) {
        return makeQueryRef(colPath, [...filters, { field: fieldPath, value }], maxCount);
      },
      limit(limitCount: number) {
        return makeQueryRef(colPath, filters, limitCount);
      },
      async get() {
        const matched = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(`${colPath}/`)) continue;
          const rest = k.slice(colPath.length + 1);
          if (rest.includes('/')) continue;
          if (filters.every((f) => v[f.field] === f.value)) {
            matched.push({
              id: rest,
              exists: true,
              data: () => ({ ...v }),
            });
          }
        }
        const sliced = typeof maxCount === 'number' ? matched.slice(0, maxCount) : matched;
        return {
          docs: sliced,
          empty: sliced.length === 0,
        };
      },
    };
    return q;
  };

  const db: StaffPasswordFirestoreLike = {
    collection(colPath: string): StaffPasswordCollectionRef {
      return {
        ...makeQueryRef(colPath),
        doc(id: string) {
          return makeDocRef(`${colPath}/${id}`);
        },
      };
    },
    doc(path: string) {
      return makeDocRef(path);
    },
  };

  return { db, docs };
}

function createFakeAuth(initialUsers: StaffPasswordAuthUserRecord[] = []) {
  const byUid = new Map<string, StaffPasswordAuthUserRecord>();
  const lastPasswordByUid = new Map<string, string>();
  const updateCalls: Array<{ uid: string; hasPassword: boolean }> = [];
  const createCalls: Array<{ email: string; displayName?: string }> = [];
  let seq = 1;

  for (const u of initialUsers) {
    byUid.set(u.uid, { ...u, providerData: [...u.providerData] });
  }

  const findByEmail = (email: string): StaffPasswordAuthUserRecord | null => {
    const clean = email.trim().toLowerCase();
    for (const u of byUid.values()) {
      if ((u.email || '').trim().toLowerCase() === clean) {
        return u;
      }
    }
    return null;
  };

  const auth: StaffPasswordAuthAdminLike = {
    async getUserByEmail(email: string) {
      const found = findByEmail(email);
      if (!found) {
        const err = new Error('There is no user record corresponding to the provided identifier.') as Error & {
          code?: string;
        };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { ...found, providerData: [...found.providerData] };
    },
    async getUser(uid: string) {
      const found = byUid.get(uid);
      if (!found) {
        const err = new Error('There is no user record corresponding to the provided identifier.') as Error & {
          code?: string;
        };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { ...found, providerData: [...found.providerData] };
    },
    async updateUser(uid: string, properties: { password?: string; displayName?: string; disabled?: boolean }) {
      const existing = byUid.get(uid);
      if (!existing) {
        const err = new Error('auth/user-not-found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      updateCalls.push({ uid, hasPassword: typeof properties.password === 'string' });
      const nextProviders = [...existing.providerData];
      if (properties.password && !nextProviders.some((p) => p.providerId === 'password')) {
        nextProviders.push({ providerId: 'password', email: existing.email });
      }
      if (properties.password) {
        lastPasswordByUid.set(uid, properties.password);
      }
      const updated: StaffPasswordAuthUserRecord = {
        ...existing,
        ...(properties.displayName ? { displayName: properties.displayName } : {}),
        ...(typeof properties.disabled === 'boolean' ? { disabled: properties.disabled } : {}),
        providerData: nextProviders,
      };
      byUid.set(uid, updated);
      return { ...updated, providerData: [...updated.providerData] };
    },
    async createUser(properties) {
      const emailLower = properties.email.trim().toLowerCase();
      if (findByEmail(emailLower)) {
        const err = new Error('auth/email-already-exists') as Error & { code?: string };
        err.code = 'auth/email-already-exists';
        throw err;
      }
      const uid = `created_uid_${seq++}`;
      createCalls.push({ email: emailLower, displayName: properties.displayName });
      lastPasswordByUid.set(uid, properties.password);
      const created: StaffPasswordAuthUserRecord = {
        uid,
        email: emailLower,
        emailVerified: false,
        disabled: Boolean(properties.disabled),
        displayName: properties.displayName,
        providerData: [{ providerId: 'password', email: emailLower }],
      };
      byUid.set(uid, created);
      return { ...created, providerData: [...created.providerData] };
    },
  };

  const loginAuth: LoginAuthAdminLike = {
    getUser: auth.getUser,
    getUserByEmail: auth.getUserByEmail,
    async createCustomToken(uid: string) {
      return `custom_token_for_${uid}_${seq++}`;
    },
  };

  const verifyPassword = async (email: string, password: string) => {
    const found = findByEmail(email);
    if (!found) return { ok: false as const, reason: 'INVALID_CREDENTIALS' as const };
    const expected = lastPasswordByUid.get(found.uid);
    if (!expected || expected !== password) {
      return { ok: false as const, reason: 'INVALID_CREDENTIALS' as const };
    }
    if (found.disabled) {
      return { ok: false as const, reason: 'USER_DISABLED' as const };
    }
    return { ok: true as const, localId: found.uid };
  };

  return { auth, loginAuth, verifyPassword, byUid, lastPasswordByUid, updateCalls, createCalls };
}

function buildBaseEnv(extraUsers: StaffPasswordAuthUserRecord[] = []) {
  const { db, docs } = createInMemoryFirestore({
    'users/user_super_1': {
      id: 'user_super_1',
      name: 'Super Boss',
      email: 'super@gmail.com',
      role: 'super_admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_super_1',
    },
    'userAuthMap/uid_super_1': {
      auth_uid: 'uid_super_1',
      userId: 'user_super_1',
      email: 'super@gmail.com',
      role: 'super_admin',
      status: 'ACTIVE',
    },
    'users/user_lucee_gmail': {
      id: 'user_lucee_gmail',
      name: 'Owner Legacy Admin',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_owner',
    },
    'userAuthMap/uid_owner': {
      auth_uid: 'uid_owner',
      userId: 'user_lucee_gmail',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/user_admin_1': {
      id: 'user_admin_1',
      name: 'Standard Admin',
      email: 'stdadmin@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_admin_1',
    },
    'userAuthMap/uid_admin_1': {
      auth_uid: 'uid_admin_1',
      userId: 'user_admin_1',
      email: 'stdadmin@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/user_manager_1': {
      id: 'user_manager_1',
      name: 'Floor Manager',
      email: 'manager@gmail.com',
      role: 'manager',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_manager_1',
    },
    'userAuthMap/uid_manager_1': {
      auth_uid: 'uid_manager_1',
      userId: 'user_manager_1',
      email: 'manager@gmail.com',
      role: 'manager',
      status: 'ACTIVE',
    },
    'users/user_carp_google': {
      id: 'user_carp_google',
      name: 'Ramesh Carpenter',
      email: 'ramesh@gmail.com',
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
      google_linked: true,
      auth_uid: 'uid_ramesh_existing',
    },
    'users/user_cnc_new': {
      id: 'user_cnc_new',
      name: 'Kiran CNC',
      email: 'kiran.cnc@gmail.com',
      role: 'cnc_operator',
      status: 'ACTIVE',
      is_active: true,
      google_linked: false,
      password_configured: false,
    },
    [`operatorInvites/${sha256('kiran.cnc@gmail.com')}`]: {
      emailHash: sha256('kiran.cnc@gmail.com'),
      userId: 'user_cnc_new',
      role: 'cnc_operator',
      status: 'ACTIVE',
      password_configured: false,
    },
  });

  const fakeAuth = createFakeAuth([
    {
      uid: 'uid_ramesh_existing',
      email: 'ramesh@gmail.com',
      emailVerified: true,
      disabled: false,
      displayName: 'Ramesh Carpenter',
      providerData: [{ providerId: 'google.com', email: 'ramesh@gmail.com' }],
    },
    ...extraUsers,
  ]);

  const deps: SetStaffLoginPasswordDeps = {
    db,
    auth: fakeAuth.auth,
    nowMs: () => Date.UTC(2026, 11, 18, 10, 0, 0),
  };

  return { docs, fakeAuth, deps };
}

test('Super Admin updates password for Google-only Auth user while preserving UID and Google Sign-In', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();
  const secret = 'Workshop#2026Pass';

  const res = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', newPassword: secret },
    deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.uid, 'uid_ramesh_existing');
  assert.equal(res.action, 'updated_existing_uid');
  assert.equal(res.preservedGoogleProvider, true);
  assert.equal(fakeAuth.createCalls.length, 0);
  assert.equal(fakeAuth.updateCalls.length, 1);
  assert.equal(fakeAuth.lastPasswordByUid.get('uid_ramesh_existing'), secret);

  const authRecord = fakeAuth.byUid.get('uid_ramesh_existing')!;
  const providerIds = authRecord.providerData.map((p) => p.providerId);
  assert.ok(providerIds.includes('google.com'));
  assert.ok(providerIds.includes('password'));

  const userDoc = docs.get('users/user_carp_google')!;
  assert.equal(userDoc.auth_uid, 'uid_ramesh_existing');
  assert.equal(userDoc.password_configured, true);
  assert.equal(userDoc.google_linked, true);

  // Plaintext password must NEVER appear anywhere in Firestore docs or auditLogs
  const serializedAll = JSON.stringify(Array.from(docs.entries()));
  assert.equal(serializedAll.includes(secret), false);
});

test('Verified owner account (luceecode@gmail.com with stored role=admin) is authorized to set staff passwords', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();
  const secret = 'OwnerAssigned99!';

  const res = await executeSetStaffLoginPassword(
    { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
    { userId: 'user_cnc_new', newPassword: secret },
    deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.action, 'created_new_uid');
  assert.equal(res.preservedGoogleProvider, false);
  assert.equal(fakeAuth.createCalls.length, 1);
  assert.equal(fakeAuth.lastPasswordByUid.get(res.uid), secret);

  const userDoc = docs.get('users/user_cnc_new')!;
  assert.equal(userDoc.auth_uid, res.uid);
  assert.equal(userDoc.password_configured, true);
  assert.equal(userDoc.activation_status, 'ACTIVE');

  const mapDoc = docs.get(`userAuthMap/${res.uid}`)!;
  assert.equal(mapDoc.userId, 'user_cnc_new');
  assert.equal(mapDoc.role, 'cnc_operator');
  assert.equal(mapDoc.status, 'ACTIVE');

  const inviteDoc = docs.get(`operatorInvites/${sha256('kiran.cnc@gmail.com')}`)!;
  assert.equal(inviteDoc.password_configured, true);

  const serializedAll = JSON.stringify(Array.from(docs.entries()));
  assert.equal(serializedAll.includes(secret), false);
});

test('Non-Super-Admin accounts (standard admin, manager, unauthenticated) are rejected and logged', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();

  await assert.rejects(
    executeSetStaffLoginPassword(null, { userId: 'user_carp_google', newPassword: 'ValidPassword1' }, deps),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'unauthenticated'
  );

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', newPassword: 'ValidPassword1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_manager_1', token: { email: 'manager@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', newPassword: 'ValidPassword1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Also reject unverified owner token if mapped role is only admin
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: false } },
      { userId: 'user_carp_google', newPassword: 'ValidPassword1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  assert.equal(fakeAuth.updateCalls.length, 0);
  assert.equal(fakeAuth.createCalls.length, 0);

  const auditEntries = Array.from(docs.entries())
    .filter(([k]) => k.startsWith('auditLogs/'))
    .map(([, v]) => v);
  assert.equal(auditEntries.length, 3);
  assert.ok(auditEntries.every((e) => e.event_type === 'ACCESS_DENIED'));
});

test('Rejects invalid passwords, missing targets, and placeholder @example.com emails cleanly', async () => {
  const { fakeAuth, deps } = buildBaseEnv();

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', newPassword: 'short' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'invalid-argument'
  );

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', newPassword: '        ' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'invalid-argument'
  );

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'nonexistent_user', newPassword: 'ValidPassword1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'not-found'
  );

  deps.db.doc('users/user_placeholder').set({
    id: 'user_placeholder',
    name: 'Demo Staff',
    email: 'demo@example.com',
    role: 'carpenter',
    status: 'ACTIVE',
  });

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_placeholder', newPassword: 'ValidPassword1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'failed-precondition'
  );

  assert.equal(fakeAuth.updateCalls.length, 0);
  assert.equal(fakeAuth.createCalls.length, 0);
});

test('isSuperAdminUser helper grants access only to active super_admin and active owner email', () => {
  assert.equal(
    isSuperAdminUser({ role: 'super_admin', email: 'super@gmail.com', status: 'ACTIVE', is_active: true }),
    true
  );
  assert.equal(
    isSuperAdminUser({ role: 'admin', email: 'luceecode@gmail.com', status: 'ACTIVE', is_active: true }),
    true
  );
  assert.equal(
    isSuperAdminUser({ role: 'admin', email: 'otheradmin@gmail.com', status: 'ACTIVE', is_active: true }),
    false
  );
  assert.equal(
    isSuperAdminUser({ role: 'super_admin', email: 'super@gmail.com', status: 'SUSPENDED', is_active: false }),
    false
  );
});

test('formatStaffPasswordUpdateError maps internal/missing deployment, permissions, invalid input, and server failures without leaking secrets', () => {
  // 1. Raw Firebase Functions SDK "internal" (undeployed endpoint / CORS 404)
  const rawInternal = Object.assign(new Error('internal'), { code: 'functions/internal' });
  const msgInternal = formatStaffPasswordUpdateError(rawInternal);
  assert.notEqual(msgInternal, 'internal');
  assert.match(msgInternal, /not deployed or could not be reached/i);
  assert.match(msgInternal, /profile changes were saved/i);

  // 2. Unimplemented / endpoint not-found
  const notFoundEndpoint = Object.assign(new Error('not-found'), { code: 'functions/not-found' });
  assert.match(formatStaffPasswordUpdateError(notFoundEndpoint), /not deployed yet/i);

  // 3. Target staff user missing
  const missingUser = Object.assign(new Error('Staff user "user_123" not found.'), {
    code: 'functions/not-found',
  });
  assert.match(formatStaffPasswordUpdateError(missingUser), /staff profile could not be found/i);

  // 4. Permission / session errors
  const denied = Object.assign(new Error('Only Super Admin allowed'), { code: 'functions/permission-denied' });
  assert.match(formatStaffPasswordUpdateError(denied), /permission denied/i);

  const unauth = Object.assign(new Error('Unauthenticated'), { code: 'functions/unauthenticated' });
  assert.match(formatStaffPasswordUpdateError(unauth), /sign out, sign back in/i);

  // 5. Invalid input / failed precondition
  const badPassword = Object.assign(new Error('Login password must be between 8 and 128 characters.'), {
    code: 'functions/invalid-argument',
  });
  assert.match(formatStaffPasswordUpdateError(badPassword), /8 to 128 characters/i);

  const placeholderEmail = Object.assign(new Error('Placeholder @example.com emails cannot be provisioned.'), {
    code: 'functions/failed-precondition',
  });
  assert.match(formatStaffPasswordUpdateError(placeholderEmail), /@example\.com/i);

  // 6. Unexpected server error must scrub technical stack/IAM strings & passwords
  const serverCrash = Object.assign(
    new Error('7 PERMISSION_DENIED on service account secrets/vaibhavmestry@938 at projects/myworkshop-orderflow'),
    { code: 'functions/internal' }
  );
  const crashMsg = formatStaffPasswordUpdateError(serverCrash);
  assert.match(crashMsg, /unexpected server failure/i);
  assert.equal(crashMsg.includes('vaibhavmestry@938'), false);
  assert.equal(crashMsg.includes('PERMISSION_DENIED'), false);
  assert.equal(crashMsg.includes('projects/'), false);

  // 7. Network / unavailable errors
  const offlineErr = Object.assign(new Error('Failed to fetch'), { code: 'functions/unavailable' });
  assert.match(formatStaffPasswordUpdateError(offlineErr), /internet connection/i);

  // 8. Duplicate Login ID
  const dupLoginId = Object.assign(new Error('Login ID "ramesh.carp" is already assigned to another staff account.'), {
    code: 'functions/already-exists',
  });
  assert.match(formatStaffPasswordUpdateError(dupLoginId), /already assigned/i);
});

test('Existing staff migrated with Login ID logs in case-insensitively across devices while preserving UID & contact Gmail', async () => {
  const { db, docs, fakeAuth, deps } = (() => {
    const base = buildBaseEnv();
    return { db: depsDb(base.deps), ...base };
  })();
  function depsDb(d: SetStaffLoginPasswordDeps) {
    return d.db;
  }

  const loginDeps: AuthenticateWithLoginIdDeps = {
    db,
    auth: fakeAuth.loginAuth,
    verifyPassword: fakeAuth.verifyPassword,
    nowMs: () => Date.UTC(2026, 11, 18, 12, 0, 0),
  };

  // Super Admin assigns Login ID + password to legacy Google staff (Ramesh) without erasing Gmail or UID
  const provisioned = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'Ramesh.Carp', newPassword: 'Ramesh#Login26' },
    deps
  );

  assert.equal(provisioned.uid, 'uid_ramesh_existing');
  assert.equal(provisioned.loginId, 'ramesh.carp');

  const rameshDoc = docs.get('users/user_carp_google')!;
  assert.equal(rameshDoc.email, 'ramesh@gmail.com'); // Gmail preserved for contact/business
  assert.equal(rameshDoc.login_id_normalized, 'ramesh.carp');
  assert.ok(docs.has(`userLoginIds/${sha256('ramesh.carp')}`));

  // Device 1 login with uppercase User ID variant
  const device1 = await executeAuthenticateWithLoginId(
    { loginId: 'RAMESH.CARP', password: 'Ramesh#Login26' },
    loginDeps
  );
  assert.equal(device1.ok, true);
  assert.equal(device1.uid, 'uid_ramesh_existing');
  assert.equal(device1.userId, 'user_carp_google');
  assert.equal('email' in device1, false); // Never leaks auth email to client

  // Device 2 login with same credentials yields same UID and userId
  const device2 = await executeAuthenticateWithLoginId(
    { loginId: 'ramesh.carp', password: 'Ramesh#Login26' },
    loginDeps
  );
  assert.equal(device2.uid, 'uid_ramesh_existing');
  assert.equal(device2.userId, 'user_carp_google');

  // userAuthMap remains synced with login_id and role
  const mapDoc = docs.get('userAuthMap/uid_ramesh_existing')!;
  assert.equal(mapDoc.userId, 'user_carp_google');
  assert.equal(mapDoc.role, 'carpenter');
  assert.equal(mapDoc.login_id, 'ramesh.carp');
});

test('New staff without Gmail logs in using Login ID only and hides synthetic internal domain from UI helpers', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    verifyPassword: fakeAuth.verifyPassword,
  };

  await deps.db.doc('users/user_new_no_gmail').set({
    id: 'user_new_no_gmail',
    name: 'Mahesh Polish',
    login_id: 'mahesh.polish',
    login_id_normalized: 'mahesh.polish',
    email: toInternalStaffAuthEmail('mahesh.polish'),
    role: 'polish_person',
    initials: 'MP',
    status: 'ACTIVE',
    is_active: true,
    password_configured: false,
  });

  const provisioned = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_new_no_gmail', loginId: 'mahesh.polish', newPassword: 'Polish#Pass88' },
    deps
  );

  assert.equal(provisioned.ok, true);
  assert.equal(provisioned.action, 'created_new_uid');
  assert.equal(
    getDisplayLoginId(docs.get('users/user_new_no_gmail') as Record<string, string>),
    'mahesh.polish'
  );
  assert.equal(
    getDisplayContactEmail(docs.get('users/user_new_no_gmail') as Record<string, string>),
    ''
  );

  const authRes = await executeAuthenticateWithLoginId(
    { loginId: 'mahesh.polish', password: 'Polish#Pass88' },
    loginDeps
  );
  assert.equal(authRes.ok, true);
  assert.equal(authRes.uid, provisioned.uid);
  assert.equal(authRes.userId, 'user_new_no_gmail');
});

test('Enforces Login ID uniqueness, supports Login ID rename cleanup, and supports password changes without changing UID', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    verifyPassword: fakeAuth.verifyPassword,
  };

  // Assign Login ID to Ramesh
  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'workshop.shared', newPassword: 'FirstPassword1!' },
    deps
  );

  // Attempting to assign same Login ID to Kiran MUST fail with already-exists
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_cnc_new', loginId: 'WORKSHOP.SHARED', newPassword: 'SecondPassword2!' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'already-exists'
  );

  // Super Admin renames Ramesh's Login ID -> old index deleted, new index created, existing password still works
  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.v2' },
    deps
  );
  assert.equal(docs.has(`userLoginIds/${sha256('workshop.shared')}`), false);
  assert.equal(docs.has(`userLoginIds/${sha256('ramesh.v2')}`), true);

  // Old Login ID is now rejected; new Login ID works
  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'workshop.shared', password: 'FirstPassword1!' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
  );

  // Password change by Super Admin preserves UID, rejects old password, accepts new password
  const pwReset = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.v2', newPassword: 'ChangedPass#2027' },
    deps
  );
  assert.equal(pwReset.uid, 'uid_ramesh_existing');

  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'ramesh.v2', password: 'FirstPassword1!' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
  );

  const okAfterReset = await executeAuthenticateWithLoginId(
    { loginId: 'ramesh.v2', password: 'ChangedPass#2027' },
    loginDeps
  );
  assert.equal(okAfterReset.uid, 'uid_ramesh_existing');
});

test('Rejects disabled or inactive accounts without leaking password status on wrong password', async () => {
  const { fakeAuth, deps } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    verifyPassword: fakeAuth.verifyPassword,
  };

  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.login', newPassword: 'ActivePassword99' },
    deps
  );

  // Deactivate user in Firestore -> Super Admin sync sets Auth disabled = true
  await deps.db.doc('users/user_carp_google').update({
    status: 'INACTIVE',
    is_active: false,
  });
  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.login' },
    deps
  );
  assert.equal(fakeAuth.byUid.get('uid_ramesh_existing')?.disabled, true);

  // Wrong password on disabled account returns generic unauthenticated (no account-status leak)
  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'ramesh.login', password: 'WrongPassword00' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
  );

  // Valid password on disabled account is rejected with permission-denied
  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'ramesh.login', password: 'ActivePassword99' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'permission-denied'
  );

  // Re-enable Auth, but keep userAuthMap SUSPENDED -> still rejected with permission-denied
  await fakeAuth.auth.updateUser('uid_ramesh_existing', { disabled: false });
  await deps.db.doc('users/user_carp_google').update({ status: 'ACTIVE', is_active: true });
  await deps.db.doc('userAuthMap/uid_ramesh_existing').set({ status: 'SUSPENDED' }, { merge: true });

  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'ramesh.login', password: 'ActivePassword99' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'permission-denied'
  );

  // Format user-friendly sign-in error helper checks
  assert.equal(
    formatUserIdSignInError(Object.assign(new Error('invalid'), { code: 'functions/unauthenticated' }))
      .isAccessDenied,
    false
  );
  assert.equal(
    formatUserIdSignInError(Object.assign(new Error('Disabled'), { code: 'functions/permission-denied' }))
      .isAccessDenied,
    true
  );
});

