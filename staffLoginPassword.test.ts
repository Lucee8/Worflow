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
import { isSuperAdminUser } from './src/permissions';
import { formatStaffPasswordUpdateError } from './src/db/staffAuthService';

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
    async updateUser(uid: string, properties: { password?: string; displayName?: string }) {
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
        disabled: false,
        displayName: properties.displayName,
        providerData: [{ providerId: 'password', email: emailLower }],
      };
      byUid.set(uid, created);
      return { ...created, providerData: [...created.providerData] };
    },
  };

  return { auth, byUid, lastPasswordByUid, updateCalls, createCalls };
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
});
