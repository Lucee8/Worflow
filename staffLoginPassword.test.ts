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
  type StaffPasswordTransactionLike,
} from './functions/src/setStaffLoginPassword';
import {
  executeAuthenticateWithLoginId,
  ServerLoginAuthError,
  type AuthenticateWithLoginIdDeps,
  type LoginAuthAdminLike,
} from './functions/src/authenticateWithLoginId';
import {
  executeChangeOwnPassword,
  ServerChangePasswordError,
} from './functions/src/changeOwnPassword';
import {
  AUTH_RATE_LIMIT_CONFIG,
  hashRateLimitKey,
  isValidScryptCredential,
  validatePasswordPolicy,
  verifyPasswordScrypt,
} from './functions/src/passwordCredentials';
import { executeSoftDeleteCRMQuotation, type ServerFirestoreLike } from './functions/src/softDeleteCRMQuotation';
import {
  executeGetHardwareDashboardProjection,
  type HardwareServerFirestoreLike,
} from './functions/src/hardwareServerOps';
import { isVerifiedHardwareSuperAdminBinding } from './src/components/hardwarePermissions';
import { isSuperAdminUser } from './src/permissions';
import { executeRevokeStaffSessions } from './functions/src/staffAccountOps';
import {
  formatChangePasswordError,
  formatStaffLifecyclePartialFailures,
  formatStaffPasswordUpdateError,
  formatUserIdSignInError,
  validateStaffPasswordPolicy,
} from './src/db/staffAuthService';
import { resolvePersistedStaffSession } from './src/db/authSessionHelpers';
import {
  getDisplayContactEmail,
  getDisplayLoginId,
  toInternalStaffAuthEmail,
} from './src/db/loginIdUtils';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function createInMemoryFirestore(initialDocs: Record<string, Record<string, unknown>> = {}): {
  db: StaffPasswordFirestoreLike & ServerFirestoreLike & HardwareServerFirestoreLike;
  docs: Map<string, Record<string, unknown>>;
  writeOrder: string[];
} {
  const docs = new Map<string, Record<string, unknown>>();
  const writeOrder: string[] = [];
  for (const [k, v] of Object.entries(initialDocs)) {
    docs.set(k, { ...v });
  }

  const makeDocRef = (path: string): StaffPasswordDocRef & { collection: (sub: string) => any } => {
    const parts = path.split('/').filter(Boolean);
    const id = parts[parts.length - 1] || '';
    return {
      id,
      path,
      collection(subPath: string) {
        return makeCollectionRef(`${path}/${subPath}`);
      },
      async get() {
        const data = docs.get(path);
        return {
          id,
          exists: Boolean(data),
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
        writeOrder.push(`set:${path}`);
        if (options?.merge && docs.has(path)) {
          docs.set(path, { ...(docs.get(path) || {}), ...data });
        } else {
          docs.set(path, { ...data });
        }
      },
      async update(data: Record<string, unknown>) {
        writeOrder.push(`update:${path}`);
        if (!docs.has(path)) {
          throw new Error(`Document missing for update: ${path}`);
        }
        docs.set(path, { ...(docs.get(path) || {}), ...data });
      },
      async delete() {
        writeOrder.push(`delete:${path}`);
        docs.delete(path);
      },
    };
  };

  const makeQueryRef = (
    colPath: string,
    filters: Array<{ field: string; value: unknown }> = [],
    maxCount?: number
  ): StaffPasswordQueryRef => {
    const q = {
      where(fieldPath: string, _opStr: '==', value: unknown) {
        return makeQueryRef(colPath, [...filters, { field: fieldPath, value }], maxCount);
      },
      limit(limitCount: number) {
        return makeQueryRef(colPath, filters, limitCount);
      },
      orderBy(_fieldPath: string, _direction?: string) {
        return makeQueryRef(colPath, filters, maxCount);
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

  const makeCollectionRef = (colPath: string): StaffPasswordCollectionRef => ({
    ...makeQueryRef(colPath),
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
  });

  const db = {
    collection(colPath: string) {
      return makeCollectionRef(colPath);
    },
    doc(path: string) {
      return makeDocRef(path);
    },
    async runTransaction<T>(fn: (tx: StaffPasswordTransactionLike & { set: any; delete: any }) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: StaffPasswordDocRef) => ref.get(),
        set: (ref: StaffPasswordDocRef, data: Record<string, unknown>, options?: { merge?: boolean }) =>
          ref.set(data, options),
        update: (ref: StaffPasswordDocRef, data: Record<string, unknown>) => ref.update(data),
        delete: (ref: StaffPasswordDocRef) => (typeof ref.delete === 'function' ? ref.delete() : Promise.resolve()),
      };
      return fn(tx);
    },
  } as unknown as StaffPasswordFirestoreLike & ServerFirestoreLike & HardwareServerFirestoreLike;

  return { db, docs, writeOrder };
}

function createFakeAuth(initialUsers: StaffPasswordAuthUserRecord[] = []) {
  const byUid = new Map<string, StaffPasswordAuthUserRecord>();
  const updateCalls: Array<{ uid: string; hasPassword: boolean }> = [];
  const createCalls: Array<{ email: string; displayName?: string; hasPassword: boolean }> = [];
  const customClaimsCalls: Array<{ uid: string; claims: Record<string, unknown> | null }> = [];
  const customTokenCalls: Array<{ uid: string; claims?: Record<string, unknown> }> = [];
  const revokedUids: string[] = [];
  let seq = 1;

  for (const u of initialUsers) {
    byUid.set(u.uid, {
      ...u,
      customClaims: u.customClaims ? { ...u.customClaims } : undefined,
      providerData: [...u.providerData],
    });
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
        const err = new Error('auth/user-not-found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return {
        ...found,
        customClaims: found.customClaims ? { ...found.customClaims } : undefined,
        providerData: [...found.providerData],
      };
    },
    async getUser(uid: string) {
      const found = byUid.get(uid);
      if (!found) {
        const err = new Error('auth/user-not-found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return {
        ...found,
        customClaims: found.customClaims ? { ...found.customClaims } : undefined,
        providerData: [...found.providerData],
      };
    },
    async updateUser(uid: string, properties: { password?: string; displayName?: string; disabled?: boolean }) {
      const existing = byUid.get(uid);
      if (!existing) {
        const err = new Error('auth/user-not-found') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      updateCalls.push({ uid, hasPassword: typeof properties.password === 'string' });
      const updated: StaffPasswordAuthUserRecord = {
        ...existing,
        ...(properties.displayName ? { displayName: properties.displayName } : {}),
        ...(typeof properties.disabled === 'boolean' ? { disabled: properties.disabled } : {}),
        providerData: [...existing.providerData],
      };
      byUid.set(uid, updated);
      return {
        ...updated,
        customClaims: updated.customClaims ? { ...updated.customClaims } : undefined,
        providerData: [...updated.providerData],
      };
    },
    async createUser(properties) {
      const emailLower = properties.email.trim().toLowerCase();
      if (findByEmail(emailLower)) {
        const err = new Error('auth/email-already-exists') as Error & { code?: string };
        err.code = 'auth/email-already-exists';
        throw err;
      }
      const uid = `created_uid_${seq++}`;
      createCalls.push({
        email: emailLower,
        displayName: properties.displayName,
        hasPassword: typeof properties.password === 'string',
      });
      const created: StaffPasswordAuthUserRecord = {
        uid,
        email: emailLower,
        emailVerified: false,
        disabled: Boolean(properties.disabled),
        displayName: properties.displayName,
        providerData: [],
      };
      byUid.set(uid, created);
      return { ...created, providerData: [] };
    },
    async setCustomUserClaims(uid: string, claims: Record<string, unknown> | null) {
      const existing = byUid.get(uid);
      if (!existing) throw new Error('auth/user-not-found');
      customClaimsCalls.push({ uid, claims: claims ? { ...claims } : null });
      byUid.set(uid, {
        ...existing,
        customClaims: claims ? { ...claims } : undefined,
      });
    },
    async revokeRefreshTokens(uid: string) {
      revokedUids.push(uid);
    },
  };

  const loginAuth: LoginAuthAdminLike = {
    getUser: auth.getUser,
    getUserByEmail: auth.getUserByEmail,
    setCustomUserClaims: auth.setCustomUserClaims,
    async createCustomToken(uid: string, developerClaims?: Record<string, unknown>) {
      customTokenCalls.push({ uid, claims: developerClaims ? { ...developerClaims } : undefined });
      return `custom_token_for_${uid}_${seq++}`;
    },
  };

  return {
    auth,
    loginAuth,
    byUid,
    updateCalls,
    createCalls,
    customClaimsCalls,
    customTokenCalls,
    revokedUids,
  };
}

function buildBaseEnv(extraUsers: StaffPasswordAuthUserRecord[] = []) {
  const { db, docs, writeOrder } = createInMemoryFirestore({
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
      customClaims: { legacyFlag: 'keep_me' },
      providerData: [{ providerId: 'google.com', email: 'ramesh@gmail.com' }],
    },
    ...extraUsers,
  ]);

  let currentTimeMs = Date.UTC(2026, 11, 20, 10, 0, 0);
  const deps: SetStaffLoginPasswordDeps = {
    db,
    auth: fakeAuth.auth,
    nowMs: () => currentTimeMs,
  };

  return {
    db,
    docs,
    writeOrder,
    fakeAuth,
    deps,
    advanceMs: (ms: number) => {
      currentTimeMs += ms;
    },
    getNowMs: () => currentTimeMs,
  };
}

test('Stores versioned scrypt credential in userCredentials only, preserves Google UID/provider, syncs claims, revokes sessions, and never leaks password', async () => {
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
  assert.equal(res.mustChangePassword, true);
  assert.equal(res.sessionsRevoked, true);
  assert.equal(res.claimsSynced, true);

  // Must NOT pass plaintext password to Firebase Auth (single scrypt verifier architecture)
  assert.equal(fakeAuth.createCalls.length, 0);
  assert.equal(fakeAuth.updateCalls.length, 1);
  assert.equal(fakeAuth.updateCalls[0].hasPassword, false);

  // Google provider preserved
  const authRecord = fakeAuth.byUid.get('uid_ramesh_existing')!;
  assert.ok(authRecord.providerData.some((p) => p.providerId === 'google.com'));

  // Unrelated existing custom claim preserved alongside new staff claims
  assert.equal(authRecord.customClaims?.legacyFlag, 'keep_me');
  assert.equal(authRecord.customClaims?.bhisezStaff, true);
  assert.equal(authRecord.customClaims?.staffActive, true);
  assert.equal(authRecord.customClaims?.staffRole, 'carpenter');
  assert.equal(authRecord.customClaims?.staffUserId, 'user_carp_google');
  assert.equal(authRecord.customClaims?.authMethod, 'uid_password');

  // Refresh tokens revoked on password reset
  assert.deepEqual(fakeAuth.revokedUids, ['uid_ramesh_existing']);

  // Versioned scrypt credential saved strictly in /userCredentials/{userId}
  const credDoc = docs.get('userCredentials/user_carp_google')!;
  assert.equal(isValidScryptCredential(credDoc), true);
  assert.equal(credDoc.must_change_password, true);
  assert.equal(await verifyPasswordScrypt(secret, credDoc), true);
  assert.equal(await verifyPasswordScrypt('WrongPass#99', credDoc), false);

  // user doc updated with non-secret metadata only
  const userDoc = docs.get('users/user_carp_google')!;
  assert.equal(userDoc.auth_uid, 'uid_ramesh_existing');
  assert.equal(userDoc.password_configured, true);
  assert.equal(userDoc.must_change_password, true);
  assert.equal(userDoc.google_linked, true);

  // Plaintext password must NEVER appear anywhere in Firestore docs or auditLogs
  const serializedAll = JSON.stringify(Array.from(docs.entries()));
  assert.equal(serializedAll.includes(secret), false);

  const resetAudits = Array.from(docs.entries()).filter(
    ([k, v]) => k.startsWith('auditLogs/') && v.event_type === 'PASSWORD_RESET'
  );
  assert.equal(resetAudits.length, 1);
  assert.equal(JSON.stringify(resetAudits).includes(String(credDoc.hash)), false);
  assert.equal(JSON.stringify(resetAudits).includes(String(credDoc.salt)), false);
});

test('UID-orphaning bug regression: renaming Login ID on synthetic-email staff strictly preserves existing auth_uid', async () => {
  const { docs, writeOrder, fakeAuth, deps } = buildBaseEnv([
    {
      uid: 'uid_synthetic_original',
      email: toInternalStaffAuthEmail('old.operator'),
      emailVerified: false,
      disabled: false,
      displayName: 'Synthetic Staff',
      providerData: [],
    },
  ]);

  await deps.db.doc('users/user_synth_1').set({
    id: 'user_synth_1',
    name: 'Synthetic Staff',
    email: toInternalStaffAuthEmail('old.operator'),
    login_id: 'old.operator',
    login_id_normalized: 'old.operator',
    role: 'cnc_operator',
    status: 'ACTIVE',
    is_active: true,
    auth_uid: 'uid_synthetic_original',
  });
  await deps.db.doc(`userLoginIds/${sha256('old.operator')}`).set({
    login_id_hash: sha256('old.operator'),
    login_id_normalized: 'old.operator',
    userId: 'user_synth_1',
    auth_uid: 'uid_synthetic_original',
  });

  writeOrder.length = 0;
  const res = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_synth_1', loginId: 'new.operator', newPassword: 'NewLogin#2027' },
    deps
  );

  // Existing UID MUST remain authoritative — never create a new Auth user!
  assert.equal(res.uid, 'uid_synthetic_original');
  assert.equal(res.action, 'updated_existing_uid');
  assert.equal(fakeAuth.createCalls.length, 0);
  assert.equal(docs.get('users/user_synth_1')?.auth_uid, 'uid_synthetic_original');

  // New login index written BEFORE old login index deleted
  const newIdxWritePos = writeOrder.indexOf(`set:userLoginIds/${sha256('new.operator')}`);
  const oldIdxDelPos = writeOrder.indexOf(`delete:userLoginIds/${sha256('old.operator')}`);
  assert.ok(newIdxWritePos >= 0);
  assert.ok(oldIdxDelPos > newIdxWritePos);
  assert.equal(docs.has(`userLoginIds/${sha256('old.operator')}`), false);
  assert.equal(docs.has(`userLoginIds/${sha256('new.operator')}`), true);
});

test('Admin vs Super Admin authorization boundaries are enforced strictly server-side', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();

  // Unauthenticated rejected
  await assert.rejects(
    executeSetStaffLoginPassword(null, { userId: 'user_carp_google', newPassword: 'ValidPassword1!' }, deps),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'unauthenticated'
  );

  // Manager rejected and logged
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_manager_1', token: { email: 'manager@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', newPassword: 'ValidPassword1!' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Standard Admin CAN manage subordinate staff (carpenter)
  const adminOk = await executeSetStaffLoginPassword(
    { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', newPassword: 'AdminSet#2026' },
    deps
  );
  assert.equal(adminOk.ok, true);
  assert.equal(adminOk.uid, 'uid_ramesh_existing');

  // Standard Admin CANNOT modify Super Admin account
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_super_1', newPassword: 'HijackPass#1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Standard Admin CANNOT modify owner account (user_lucee_gmail)
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_lucee_gmail', newPassword: 'HijackPass#1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Standard Admin CANNOT promote anyone to super_admin
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', role: 'super_admin' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Standard Admin CANNOT change own role or deactivate self
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_admin_1', role: 'manager' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_admin_1', token: { email: 'stdadmin@gmail.com', email_verified: true } },
      { userId: 'user_admin_1', status: 'INACTIVE' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  // Unverified owner token (stored role='admin') CANNOT touch super_admin account
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: false } },
      { userId: 'user_super_1', newPassword: 'ValidPassword1!' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );

  const deniedAudits = Array.from(docs.entries()).filter(
    ([k, v]) => k.startsWith('auditLogs/') && v.event_type === 'ACCESS_DENIED'
  );
  assert.ok(deniedAudits.length >= 4);
  assert.equal(fakeAuth.createCalls.length, 0);
});

test('Verified owner account (luceecode@gmail.com with stored role=admin) creates Auth UID without passing password to Auth', async () => {
  const { docs, fakeAuth, deps } = buildBaseEnv();
  const secret = 'OwnerAssigned99!';

  const res = await executeSetStaffLoginPassword(
    { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
    { userId: 'user_cnc_new', newPassword: secret },
    deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.action, 'created_new_uid');
  assert.equal(fakeAuth.createCalls.length, 1);
  assert.equal(fakeAuth.createCalls[0].hasPassword, false);

  const credDoc = docs.get('userCredentials/user_cnc_new')!;
  assert.equal(isValidScryptCredential(credDoc), true);
  assert.equal(await verifyPasswordScrypt(secret, credDoc), true);

  const mapDoc = docs.get(`userAuthMap/${res.uid}`)!;
  assert.equal(mapDoc.userId, 'user_cnc_new');
  assert.equal(mapDoc.role, 'cnc_operator');
  assert.equal(mapDoc.status, 'ACTIVE');

  const serializedAll = JSON.stringify(Array.from(docs.entries()));
  assert.equal(serializedAll.includes(secret), false);
});

test('Rejects weak/invalid passwords, missing targets, and placeholder @example.com emails cleanly', async () => {
  const { fakeAuth, deps } = buildBaseEnv();

  for (const badPassword of ['short', '        ', 'onlylowercase', '1234567890']) {
    await assert.rejects(
      executeSetStaffLoginPassword(
        { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
        { userId: 'user_carp_google', newPassword: badPassword },
        deps
      ),
      (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'invalid-argument'
    );
  }

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'nonexistent_user', newPassword: 'ValidPassword1!' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'not-found'
  );

  await deps.db.doc('users/user_placeholder').set({
    id: 'user_placeholder',
    name: 'Demo Staff',
    email: 'demo@example.com',
    role: 'carpenter',
    status: 'ACTIVE',
  });

  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_placeholder', newPassword: 'ValidPassword1!' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'failed-precondition'
  );

  assert.equal(fakeAuth.updateCalls.length, 0);
  assert.equal(fakeAuth.createCalls.length, 0);
});

test('First-login must_change_password & changeOwnPassword flow updates scrypt credential, revokes sessions, logs PASSWORD_CHANGED, and preserves role/uid', async () => {
  const { docs, fakeAuth, deps, getNowMs } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    nowMs: getNowMs,
  };

  // Provision temporary password (mustChangePassword defaults to true)
  const tempPassword = 'TempPassword#1';
  const newPassword = 'Permanent#Password2';

  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.carp', newPassword: tempPassword },
    deps
  );

  const firstLogin = await executeAuthenticateWithLoginId(
    { loginId: 'RAMESH.CARP', password: tempPassword },
    loginDeps
  );
  assert.equal(firstLogin.ok, true);
  assert.equal(firstLogin.uid, 'uid_ramesh_existing');
  assert.equal(firstLogin.mustChangePassword, true);

  // Verify custom token carries required staff claims
  const mintedClaims = fakeAuth.customTokenCalls[fakeAuth.customTokenCalls.length - 1].claims!;
  assert.equal(mintedClaims.bhisezStaff, true);
  assert.equal(mintedClaims.staffActive, true);
  assert.equal(mintedClaims.staffRole, 'carpenter');
  assert.equal(mintedClaims.staffUserId, 'user_carp_google');
  assert.equal(mintedClaims.authMethod, 'uid_password');

  // Unauthenticated changeOwnPassword rejected
  await assert.rejects(
    executeChangeOwnPassword(null, { currentPassword: tempPassword, newPassword }, { db: deps.db, auth: fakeAuth.auth }),
    (err: unknown) => err instanceof ServerChangePasswordError && err.code === 'unauthenticated'
  );

  // Wrong current password rejected
  await assert.rejects(
    executeChangeOwnPassword(
      { uid: 'uid_ramesh_existing' },
      { currentPassword: 'WrongPassword#0', newPassword },
      { db: deps.db, auth: fakeAuth.auth }
    ),
    (err: unknown) => err instanceof ServerChangePasswordError && err.code === 'permission-denied'
  );

  // Reusing current password rejected
  await assert.rejects(
    executeChangeOwnPassword(
      { uid: 'uid_ramesh_existing' },
      { currentPassword: tempPassword, newPassword: tempPassword },
      { db: deps.db, auth: fakeAuth.auth }
    ),
    (err: unknown) => err instanceof ServerChangePasswordError && err.code === 'invalid-argument'
  );

  const revokesBefore = fakeAuth.revokedUids.length;
  const changed = await executeChangeOwnPassword(
    { uid: 'uid_ramesh_existing' },
    { currentPassword: tempPassword, newPassword },
    { db: deps.db, auth: fakeAuth.auth, nowMs: getNowMs }
  );
  assert.equal(changed.ok, true);
  assert.equal(changed.mustChangePassword, false);
  assert.equal(changed.sessionsRevoked, true);
  assert.equal(fakeAuth.revokedUids.length, revokesBefore + 1);

  // Role/status/auth_uid untouched
  const userDoc = docs.get('users/user_carp_google')!;
  assert.equal(userDoc.role, 'carpenter');
  assert.equal(userDoc.status, 'ACTIVE');
  assert.equal(userDoc.auth_uid, 'uid_ramesh_existing');
  assert.equal(userDoc.must_change_password, false);

  // Old password rejected, new password accepted with mustChangePassword=false
  await assert.rejects(
    executeAuthenticateWithLoginId({ loginId: 'ramesh.carp', password: tempPassword }, loginDeps),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
  );

  const afterChangeLogin = await executeAuthenticateWithLoginId(
    { loginId: 'ramesh.carp', password: newPassword },
    loginDeps
  );
  assert.equal(afterChangeLogin.ok, true);
  assert.equal(afterChangeLogin.mustChangePassword, false);

  // Audit log recorded PASSWORD_CHANGED with zero password leakage
  const changeAudits = Array.from(docs.entries()).filter(
    ([k, v]) => k.startsWith('auditLogs/') && v.event_type === 'PASSWORD_CHANGED'
  );
  assert.equal(changeAudits.length, 1);
  const serialized = JSON.stringify(Array.from(docs.entries()));
  assert.equal(serialized.includes(tempPassword), false);
  assert.equal(serialized.includes(newPassword), false);
});

test('Brute-force rate limiting blocks repeated failures temporarily, clears on success, and avoids permanent lockout', async () => {
  const { docs, fakeAuth, deps, advanceMs, getNowMs } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    clientIp: '203.0.113.42',
    nowMs: getNowMs,
  };

  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_carp_google', loginId: 'ramesh.rl', newPassword: 'Correct#Password1', mustChangePassword: false },
    deps
  );

  // Exceed loginIdMaxAttempts (5) with wrong passwords
  for (let i = 0; i < AUTH_RATE_LIMIT_CONFIG.loginIdMaxAttempts; i += 1) {
    await assert.rejects(
      executeAuthenticateWithLoginId({ loginId: 'ramesh.rl', password: `Wrong#Pass${i}` }, loginDeps),
      (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
    );
  }

  // 6th attempt blocked with resource-exhausted (even with valid password during lockout window)
  await assert.rejects(
    executeAuthenticateWithLoginId({ loginId: 'ramesh.rl', password: 'Correct#Password1' }, loginDeps),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'resource-exhausted'
  );

  // Advance past lockout window -> valid password succeeds and clears login_id rate limit bucket
  advanceMs(AUTH_RATE_LIMIT_CONFIG.baseLockoutMs + 1000);
  const ok = await executeAuthenticateWithLoginId(
    { loginId: 'ramesh.rl', password: 'Correct#Password1' },
    loginDeps
  );
  assert.equal(ok.ok, true);
  assert.equal(docs.has(`authRateLimits/${hashRateLimitKey('login_id', 'ramesh.rl')}`), false);
});

test('Enforces Login ID uniqueness, hides synthetic emails, and handles account deactivation/reactivation with revocation and audit logs', async () => {
  const { docs, fakeAuth, deps, getNowMs } = buildBaseEnv();
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: fakeAuth.loginAuth,
    nowMs: getNowMs,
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

  const prov = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_new_no_gmail', loginId: 'mahesh.polish', newPassword: 'Polish#Pass88', mustChangePassword: false },
    deps
  );
  assert.equal(getDisplayLoginId(docs.get('users/user_new_no_gmail') as Record<string, string>), 'mahesh.polish');
  assert.equal(getDisplayContactEmail(docs.get('users/user_new_no_gmail') as Record<string, string>), '');

  // Duplicate Login ID rejected
  await assert.rejects(
    executeSetStaffLoginPassword(
      { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
      { userId: 'user_carp_google', loginId: 'MAHESH.POLISH', newPassword: 'Other#Password1' },
      deps
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'already-exists'
  );

  // Deactivate via server-authorized callable -> Auth disabled, claim staffActive=false, refresh tokens revoked
  const revokesBefore = fakeAuth.revokedUids.length;
  const deact = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_new_no_gmail', status: 'INACTIVE' },
    deps
  );
  assert.equal(deact.status, 'INACTIVE');
  assert.equal(deact.sessionsRevoked, true);
  assert.equal(fakeAuth.byUid.get(prov.uid)?.disabled, true);
  assert.equal(fakeAuth.byUid.get(prov.uid)?.customClaims?.staffActive, false);
  assert.equal(fakeAuth.revokedUids.length, revokesBefore + 1);

  // Wrong password on inactive account returns generic unauthenticated
  await assert.rejects(
    executeAuthenticateWithLoginId({ loginId: 'mahesh.polish', password: 'Wrong#Password0' }, loginDeps),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'unauthenticated'
  );

  // Correct password on inactive account returns permission-denied
  await assert.rejects(
    executeAuthenticateWithLoginId({ loginId: 'mahesh.polish', password: 'Polish#Pass88' }, loginDeps),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'permission-denied'
  );

  // Reactivate -> login works again and ACCOUNT_ACTIVATED audit logged
  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_new_no_gmail', status: 'ACTIVE' },
    deps
  );
  const reactLogin = await executeAuthenticateWithLoginId(
    { loginId: 'mahesh.polish', password: 'Polish#Pass88' },
    loginDeps
  );
  assert.equal(reactLogin.ok, true);

  const eventTypes = new Set(
    Array.from(docs.entries())
      .filter(([k]) => k.startsWith('auditLogs/'))
      .map(([, v]) => String(v.event_type))
  );
  assert.ok(eventTypes.has('ACCOUNT_DEACTIVATED'));
  assert.ok(eventTypes.has('ACCOUNT_ACTIVATED'));
  assert.ok(eventTypes.has('LOGIN_SUCCESS'));
  assert.ok(eventTypes.has('LOGIN_DENIED'));
});

test('Regression: UID+Password users with email_verified=false work in softDeleteCRMQuotation, hardwareServerOps, and isVerifiedHardwareSuperAdminBinding', async () => {
  const { db } = createInMemoryFirestore({
    'users/user_uid_super': {
      id: 'user_uid_super',
      name: 'UID Super Admin',
      email: toInternalStaffAuthEmail('boss.uid'),
      role: 'super_admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_boss_pwd',
    },
    'userAuthMap/uid_boss_pwd': {
      auth_uid: 'uid_boss_pwd',
      userId: 'user_uid_super',
      email: toInternalStaffAuthEmail('boss.uid'),
      role: 'super_admin',
      status: 'ACTIVE',
    },
    'users/user_uid_carp': {
      id: 'user_uid_carp',
      name: 'UID Carpenter',
      email: toInternalStaffAuthEmail('carp.uid'),
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_carp_pwd',
    },
    'userAuthMap/uid_carp_pwd': {
      auth_uid: 'uid_carp_pwd',
      userId: 'user_uid_carp',
      email: toInternalStaffAuthEmail('carp.uid'),
      role: 'carpenter',
      status: 'ACTIVE',
    },
    'crmQuotations/quote_1': {
      id: 'quote_1',
      customer_name: 'Test Buyer',
      grand_total: 1000,
    },
  });

  // 1. softDeleteCRMQuotation succeeds for active mapped super_admin with email_verified=false
  const delRes = await executeSoftDeleteCRMQuotation(
    {
      uid: 'uid_boss_pwd',
      token: {
        email: toInternalStaffAuthEmail('boss.uid'),
        email_verified: false,
        bhisezStaff: true,
        staffActive: true,
      },
    },
    { quotationId: 'quote_1' },
    {
      db,
      serverTimestamp: () => 'SERVER_TS',
      fromMillis: (ms) => new Date(ms).toISOString(),
    }
  );
  assert.equal(delRes.status, 'IN_TRASH');

  // 2. softDeleteCRMQuotation still rejects unauthorized role (carpenter) and inactive claim
  await assert.rejects(
    executeSoftDeleteCRMQuotation(
      {
        uid: 'uid_carp_pwd',
        token: { email: toInternalStaffAuthEmail('carp.uid'), email_verified: false, bhisezStaff: true, staffActive: true },
      },
      { quotationId: 'quote_1' },
      { db, serverTimestamp: () => 'SERVER_TS', fromMillis: (ms) => new Date(ms).toISOString() }
    ),
    /Permission Denied/i
  );

  // 3. hardwareServerOps accepts active mapped super_admin with email_verified=false
  const hwProj = await executeGetHardwareDashboardProjection(
    {
      uid: 'uid_boss_pwd',
      token: {
        email: toInternalStaffAuthEmail('boss.uid'),
        email_verified: false,
        bhisezStaff: true,
        staffActive: true,
      },
    },
    { db, serverTimestamp: () => 'SERVER_TS' }
  );
  assert.equal(hwProj.canViewFinancials, true);
  assert.equal(hwProj.canViewPriceTrends, true);

  // 4. hardwareServerOps still rejects unmapped owner email with email_verified=false
  await assert.rejects(
    executeGetHardwareDashboardProjection(
      { uid: 'uid_fake_owner', token: { email: 'luceecode@gmail.com', email_verified: false } },
      { db, serverTimestamp: () => 'SERVER_TS' }
    ),
    /not registered in \/userAuthMap/i
  );

  // 4b. hardwareServerOps denies super_admin elevation for mapped owner email when email_verified=false and not uid_password
  await db.doc('users/user_lucee_test').set({
    id: 'user_lucee_test',
    name: 'Lucee Unverified',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
    auth_uid: 'uid_lucee_unv',
  });
  await db.doc('userAuthMap/uid_lucee_unv').set({
    auth_uid: 'uid_lucee_unv',
    userId: 'user_lucee_test',
    email: 'luceecode@gmail.com',
    role: 'super_admin',
    status: 'ACTIVE',
  });
  await assert.rejects(
    executeGetHardwareDashboardProjection(
      { uid: 'uid_lucee_unv', token: { email: 'luceecode@gmail.com', email_verified: false } },
      { db, serverTimestamp: () => 'SERVER_TS' }
    ),
    /dashboard\.view/i
  );

  // 5. isVerifiedHardwareSuperAdminBinding allows bound super_admin with emailVerified=false
  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: { uid: 'uid_boss_pwd', email: toInternalStaffAuthEmail('boss.uid'), emailVerified: false },
      authMap: {
        auth_uid: 'uid_boss_pwd',
        userId: 'user_uid_super',
        email: toInternalStaffAuthEmail('boss.uid'),
        role: 'super_admin',
        status: 'ACTIVE',
      },
      userDoc: {
        id: 'user_uid_super',
        email: toInternalStaffAuthEmail('boss.uid'),
        role: 'super_admin',
        status: 'ACTIVE',
        is_active: true,
        auth_uid: 'uid_boss_pwd',
      },
    }),
    true
  );

  // ...but rejects unverified owner email when stored role is only 'admin'
  assert.equal(
    isVerifiedHardwareSuperAdminBinding({
      session: { uid: 'uid_owner_unv', email: 'luceecode@gmail.com', emailVerified: false },
      authMap: {
        auth_uid: 'uid_owner_unv',
        userId: 'user_lucee_gmail',
        email: 'luceecode@gmail.com',
        role: 'admin',
        status: 'ACTIVE',
      },
      userDoc: {
        id: 'user_lucee_gmail',
        email: 'luceecode@gmail.com',
        role: 'admin',
        status: 'ACTIVE',
        is_active: true,
        auth_uid: 'uid_owner_unv',
      },
    }),
    false
  );
});

test('isSuperAdminUser and error formatting helpers work properly without leaking secrets', () => {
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

  const rawInternal = Object.assign(new Error('internal'), { code: 'functions/internal' });
  assert.match(formatStaffPasswordUpdateError(rawInternal), /not deployed or could not be reached/i);

  const serverCrash = Object.assign(
    new Error('7 PERMISSION_DENIED on service account secrets/vaibhavmestry@938 at projects/myworkshop-orderflow'),
    { code: 'functions/internal' }
  );
  const crashMsg = formatStaffPasswordUpdateError(serverCrash);
  assert.equal(crashMsg.includes('vaibhavmestry@938'), false);
  assert.equal(crashMsg.includes('projects/'), false);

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

test('Owner UID+Password identity-bound elevation works in setStaffLoginPassword and staffAccountOps, while forged/unbound claims are rejected', async () => {
  const { db } = createInMemoryFirestore({
    'users/user_lucee_gmail': {
      id: 'user_lucee_gmail',
      name: 'Owner Lucee',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_owner_pwd',
    },
    'userAuthMap/uid_owner_pwd': {
      auth_uid: 'uid_owner_pwd',
      userId: 'user_lucee_gmail',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/user_super_target': {
      id: 'user_super_target',
      name: 'Secondary Super Admin',
      email: 'super2@gmail.com',
      login_id: 'super.two',
      login_id_normalized: 'super.two',
      role: 'super_admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_super_target',
    },
    'userAuthMap/uid_super_target': {
      auth_uid: 'uid_super_target',
      userId: 'user_super_target',
      email: 'super2@gmail.com',
      role: 'super_admin',
      status: 'ACTIVE',
    },
    'users/user_ordinary_admin': {
      id: 'user_ordinary_admin',
      name: 'Ordinary Admin',
      email: 'admin2@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_ordinary_admin',
    },
    'userAuthMap/uid_ordinary_admin': {
      auth_uid: 'uid_ordinary_admin',
      userId: 'user_ordinary_admin',
      email: 'admin2@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
  });

  const { auth, revokedUids } = createFakeAuth([
    {
      uid: 'uid_super_target',
      email: 'super2@gmail.com',
      emailVerified: true,
      disabled: false,
      displayName: 'Secondary Super Admin',
      providerData: [{ providerId: 'google.com', email: 'super2@gmail.com' }],
    },
  ]);

  const ownerUidPwdCtx = {
    uid: 'uid_owner_pwd',
    token: {
      email: 'luceecode@gmail.com',
      email_verified: false,
      authMethod: 'uid_password',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_lucee_gmail',
    },
  };

  // 1. Identity-bound Owner UID+Password session succeeds on Super Admin target in setStaffLoginPassword
  const pwRes = await executeSetStaffLoginPassword(
    ownerUidPwdCtx,
    {
      userId: 'user_super_target',
      loginId: 'super.two',
      newPassword: 'StrongOwnerReset#2026!',
    },
    { db, auth, serverTimestamp: () => 'SERVER_TS' }
  );
  assert.equal(pwRes.ok, true);
  assert.equal(pwRes.partialFailure, false);
  assert.equal(pwRes.syncStatus.authUpdated, true);
  assert.equal(pwRes.syncStatus.claimsSynced, true);
  assert.equal(pwRes.syncStatus.sessionsRevoked, true);

  // 2. Identity-bound Owner UID+Password session succeeds on Super Admin target in staffAccountOps (revokeStaffSessions)
  const revRes = await executeRevokeStaffSessions(
    ownerUidPwdCtx,
    { userId: 'user_super_target', reason: 'Owner security review' },
    {
      db: db as any,
      auth: auth as any,
      serverTimestamp: () => 'SERVER_TS',
      fromMillis: (ms: number) => ({ toMillis: () => ms }),
    }
  );
  assert.equal(revRes.ok, true);
  assert.equal(revRes.sessionsRevoked, true);
  assert.equal(revRes.claimsSynced, true);
  assert.ok(revokedUids.includes('uid_super_target'));

  // 3. Forged/unmapped UID+Password Owner claims are strictly rejected in both modules
  const forgedUnmappedCtx = {
    uid: 'uid_attacker_fake',
    token: {
      email: 'luceecode@gmail.com',
      email_verified: false,
      authMethod: 'uid_password',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_lucee_gmail',
    },
  };
  await assert.rejects(
    executeSetStaffLoginPassword(
      forgedUnmappedCtx,
      { userId: 'user_super_target', newPassword: 'AttackerPassword#2026!' },
      { db, auth, serverTimestamp: () => 'SERVER_TS' }
    ),
    /Only an active Admin or Super Admin/i
  );
  await assert.rejects(
    executeRevokeStaffSessions(
      forgedUnmappedCtx,
      { userId: 'user_super_target' },
      {
        db: db as any,
        auth: auth as any,
        serverTimestamp: () => 'SERVER_TS',
        fromMillis: (ms: number) => ({ toMillis: () => ms }),
      }
    ),
    /Only an active Admin or Super Admin/i
  );

  // 4. Ordinary Admin with uid_password claims cannot manage Super Admin target
  const ordinaryAdminCtx = {
    uid: 'uid_ordinary_admin',
    token: {
      email: 'admin2@gmail.com',
      email_verified: false,
      authMethod: 'uid_password',
      bhisezStaff: true,
      staffActive: true,
      staffUserId: 'user_ordinary_admin',
    },
  };
  await assert.rejects(
    executeSetStaffLoginPassword(
      ordinaryAdminCtx,
      { userId: 'user_super_target', newPassword: 'Unauthorized#2026!' },
      { db, auth, serverTimestamp: () => 'SERVER_TS' }
    ),
    (err: unknown) => err instanceof ServerStaffPasswordError && err.code === 'permission-denied'
  );
  await assert.rejects(
    executeRevokeStaffSessions(
      ordinaryAdminCtx,
      { userId: 'user_super_target' },
      {
        db: db as any,
        auth: auth as any,
        serverTimestamp: () => 'SERVER_TS',
        fromMillis: (ms: number) => ({ toMillis: () => ms }),
      }
    ),
    /Admins cannot manage Super Admin or owner accounts/i
  );

  // 5. Mapped Owner with inactive staffActive=false cannot elevate (or execute)
  await assert.rejects(
    executeSetStaffLoginPassword(
      {
        uid: 'uid_owner_pwd',
        token: {
          email: 'luceecode@gmail.com',
          email_verified: false,
          authMethod: 'uid_password',
          bhisezStaff: true,
          staffActive: false,
          staffUserId: 'user_lucee_gmail',
        },
      },
      { userId: 'user_super_target', newPassword: 'InactiveAttempt#2026!' },
      { db, auth, serverTimestamp: () => 'SERVER_TS' }
    ),
    /inactive/i
  );
});

test('setStaffLoginPassword reports recoverable partial failures after Firestore commit and retries cleanly without duplicate Auth users', async () => {
  const { db } = createInMemoryFirestore({
    'users/user_owner_google': {
      id: 'user_owner_google',
      name: 'Owner Google',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_owner_google',
    },
    'userAuthMap/uid_owner_google': {
      auth_uid: 'uid_owner_google',
      userId: 'user_owner_google',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/user_carpenter_pf': {
      id: 'user_carpenter_pf',
      name: 'Ramesh Carpenter',
      email: '',
      login_id: 'ramesh.carp',
      login_id_normalized: 'ramesh.carp',
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_carpenter_pf',
    },
    'userAuthMap/uid_carpenter_pf': {
      auth_uid: 'uid_carpenter_pf',
      userId: 'user_carpenter_pf',
      email: toInternalStaffAuthEmail('ramesh.carp'),
      role: 'carpenter',
      status: 'ACTIVE',
    },
  });

  const baseAuth = createFakeAuth([
    {
      uid: 'uid_carpenter_pf',
      email: toInternalStaffAuthEmail('ramesh.carp'),
      emailVerified: false,
      disabled: false,
      displayName: 'Ramesh Carpenter',
      providerData: [],
    },
  ]);

  let failPostCommit = true;
  const flakyAuth: StaffPasswordAuthAdminLike = {
    getUserByEmail: (email) => baseAuth.auth.getUserByEmail(email),
    getUser: (uid) => baseAuth.auth.getUser(uid),
    createUser: (props) => baseAuth.auth.createUser(props),
    async updateUser(uid, props) {
      if (failPostCommit) throw new Error('Transient auth_update outage');
      return baseAuth.auth.updateUser(uid, props);
    },
    async setCustomUserClaims(uid, claims) {
      if (failPostCommit) throw new Error('Transient claims_sync outage');
      return baseAuth.auth.setCustomUserClaims!(uid, claims);
    },
    async revokeRefreshTokens(uid) {
      if (failPostCommit) throw new Error('Transient revokeRefreshTokens outage');
      return baseAuth.auth.revokeRefreshTokens!(uid);
    },
  };

  const callerCtx = {
    uid: 'uid_owner_google',
    token: { email: 'luceecode@gmail.com', email_verified: true },
  };

  const partialRes = await executeSetStaffLoginPassword(
    callerCtx,
    {
      userId: 'user_carpenter_pf',
      loginId: 'ramesh.carp',
      newPassword: 'TempPassword#2026!',
    },
    { db, auth: flakyAuth, serverTimestamp: () => 'SERVER_TS' }
  );
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.partialFailure, true);
  assert.equal(partialRes.action, 'updated_existing_uid');
  assert.deepEqual(partialRes.syncStatus, {
    authUpdated: false,
    claimsSynced: false,
    sessionsRevoked: false,
  });
  assert.equal(partialRes.partialFailures.length, 3);
  assert.equal(
    partialRes.partialFailures.every((f) => f.recoverable),
    true
  );
  const warningText = formatStaffLifecyclePartialFailures(partialRes.partialFailures);
  assert.ok(warningText && /Firebase Auth status update/i.test(warningText));
  assert.equal(baseAuth.createCalls.length, 0);

  failPostCommit = false;
  const retryRes = await executeSetStaffLoginPassword(
    callerCtx,
    {
      userId: 'user_carpenter_pf',
      loginId: 'ramesh.carp',
      newPassword: 'TempPasswordRetry#2026!',
    },
    { db, auth: flakyAuth, serverTimestamp: () => 'SERVER_TS' }
  );
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.partialFailure, false);
  assert.equal(retryRes.action, 'updated_existing_uid');
  assert.equal(retryRes.uid, 'uid_carpenter_pf');
  assert.deepEqual(retryRes.syncStatus, {
    authUpdated: true,
    claimsSynced: true,
    sessionsRevoked: true,
  });
  assert.equal(baseAuth.createCalls.length, 0);
});

test('Stage 2: Custom-role users receive all 5 claims including staffCustomRoleId, preserved across password change and cleared on built-in role switch', async () => {
  const { docs, fakeAuth, deps, getNowMs } = buildBaseEnv();
  const capturedTokenClaims: Record<string, unknown>[] = [];
  const wrappedLoginAuth: LoginAuthAdminLike = {
    ...fakeAuth.loginAuth,
    async createCustomToken(uid, developerClaims) {
      capturedTokenClaims.push({ ...(developerClaims || {}) });
      return fakeAuth.loginAuth.createCustomToken(uid, developerClaims);
    },
  };
  const loginDeps: AuthenticateWithLoginIdDeps = {
    db: deps.db,
    auth: wrappedLoginAuth,
    nowMs: getNowMs,
  };

  await deps.db.doc('users/user_custom_acct').set({
    id: 'user_custom_acct',
    name: 'Priya Accounts',
    login_id: 'priya.accounts',
    login_id_normalized: 'priya.accounts',
    email: toInternalStaffAuthEmail('priya.accounts'),
    role: 'accounts_exec',
    custom_role_id: 'accounts_exec',
    custom_role_name: 'Accounts Executive',
    initials: 'PA',
    status: 'ACTIVE',
    is_active: true,
    password_configured: false,
  });

  const prov = await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    {
      userId: 'user_custom_acct',
      loginId: 'priya.accounts',
      newPassword: 'Accounts#2026!',
      mustChangePassword: true,
    },
    deps
  );

  // 1. Login mints custom token with all 5 required claims
  const loginRes = await executeAuthenticateWithLoginId(
    { loginId: 'priya.accounts', password: 'Accounts#2026!' },
    loginDeps
  );
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.mustChangePassword, true);
  const minted = capturedTokenClaims[capturedTokenClaims.length - 1];
  assert.equal(minted.authMethod, 'uid_password');
  assert.equal(minted.bhisezStaff, true);
  assert.equal(minted.staffActive, true);
  assert.equal(minted.staffUserId, 'user_custom_acct');
  assert.equal(minted.staffCustomRoleId, 'accounts_exec');

  // userAuthMap synchronized with canonical snake_case custom_role_id
  const mapDoc = docs.get(`userAuthMap/${prov.uid}`)!;
  assert.equal(mapDoc.custom_role_id, 'accounts_exec');
  assert.equal(typeof mapDoc.updated_at, 'string');
  assert.equal('updatedAt' in mapDoc, false);

  // 2. changeOwnPassword preserves staffCustomRoleId and revokes sessions
  const revokesBefore = fakeAuth.revokedUids.length;
  const changed = await executeChangeOwnPassword(
    { uid: prov.uid },
    { currentPassword: 'Accounts#2026!', newPassword: 'AccountsNew#2027!' },
    { db: deps.db, auth: fakeAuth.auth, nowMs: getNowMs }
  );
  assert.equal(changed.mustChangePassword, false);
  assert.equal(changed.sessionsRevoked, true);
  assert.equal(fakeAuth.revokedUids.length, revokesBefore + 1);
  assert.equal(fakeAuth.byUid.get(prov.uid)?.customClaims?.staffCustomRoleId, 'accounts_exec');

  // 3. Reassigning to a built-in role clears custom_role_id and staffCustomRoleId
  await executeSetStaffLoginPassword(
    { uid: 'uid_super_1', token: { email: 'super@gmail.com', email_verified: true } },
    { userId: 'user_custom_acct', role: 'staff' },
    deps
  );
  assert.equal(docs.get('users/user_custom_acct')?.role, 'staff');
  assert.equal(docs.get('users/user_custom_acct')?.custom_role_id, '');
  assert.equal(docs.get(`userAuthMap/${prov.uid}`)?.custom_role_id, '');
  assert.equal(fakeAuth.byUid.get(prov.uid)?.customClaims?.staffCustomRoleId, null);

  // 4. Soft-deleted accounts are rejected on login
  await deps.db.doc('users/user_custom_acct').update({ deleted: true });
  await assert.rejects(
    executeAuthenticateWithLoginId(
      { loginId: 'priya.accounts', password: 'AccountsNew#2027!' },
      loginDeps
    ),
    (err: unknown) => err instanceof ServerLoginAuthError && err.code === 'permission-denied'
  );
});

test('Stage 2: Session restoration rejects staffActive=false custom claims and password policy matches backend', async () => {
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_revoked',
      email: 'revoked@staff.bhisez.internal',
      getIdTokenResult: async () => ({
        claims: { bhisezStaff: true, staffActive: false, staffUserId: 'user_revoked' },
      }),
    },
    {
      resolveFromRemote: async () => {
        throw new Error('Should not query remote when token claim is inactive');
      },
      isInvalidSessionError: () => false,
      isTransientError: () => false,
      readCachedHint: () => null,
      isOnline: true,
    }
  );
  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);

  // Password policy parity across frontend & backend
  const samples = [
    'short1!',
    '        ',
    'abcdefghij',
    '1234567890',
    'ABCDEFGH',
    'ValidPass1',
    'Valid!pass',
    `A1${'x'.repeat(130)}`,
  ];
  for (const sample of samples) {
    assert.equal(
      validateStaffPasswordPolicy(sample).valid,
      validatePasswordPolicy(sample).valid,
      `Mismatch for password sample length=${sample.length}`
    );
  }

  // Error formatters never leak internal paths and state exact password rules
  assert.match(
    formatStaffPasswordUpdateError({ code: 'functions/invalid-argument', message: 'Invalid password' }),
    /two character types/i
  );
  assert.match(
    formatUserIdSignInError({ code: 'auth/service-unavailable', message: 'down' }).message,
    /unavailable/i
  );
  assert.equal(
    formatChangePasswordError({ code: 'functions/permission-denied', message: 'Current password is incorrect.' }),
    'Current password is incorrect.'
  );
});

