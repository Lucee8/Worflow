/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { executeDeleteStaffAccount, type StaffAccountLifecycleExtendedDeps } from './functions/src/staffAccountOps.ts';
import type {
  StaffAccountAuthAdminLike,
  StaffAccountCollectionRef,
  StaffAccountDocRef,
  StaffAccountFirestoreLike,
} from './functions/src/staffAccountTypes.ts';
import { sanitizeValueForTrashSnapshot } from './functions/src/staffAccountValidation.ts';
import { formatStaffLifecycleError } from './src/db/staffAuthService.ts';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function createDeleteEnv(seed: Record<string, Record<string, unknown>>) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(seed)) store.set(k, v);

  let forceTxError: Error | null = null;
  let authGetError: Error | null = null;
  const revokedUids: string[] = [];
  const authUsers = new Map<string, { uid: string; disabled: boolean; displayName?: string; email?: string; emailVerified: boolean; providerData: Array<{ providerId: string }>; customClaims?: Record<string, unknown> }>();

  const makeSnap = (path: string) => {
    const id = path.split('/').pop() || '';
    const data = store.get(path);
    return { exists: Boolean(data), id, data: () => (data ? data : undefined) };
  };

  const makeRef = (path: string): StaffAccountDocRef => ({
    path,
    id: path.split('/').pop() || '',
    async get() {
      return makeSnap(path);
    },
    async set(data, options) {
      if (options?.merge && store.has(path)) {
        store.set(path, { ...store.get(path)!, ...data });
      } else {
        store.set(path, data);
      }
    },
    async update(data) {
      const prev = store.get(path);
      if (!prev) throw new Error(`Missing doc: ${path}`);
      store.set(path, { ...prev, ...data });
    },
    async delete() {
      store.delete(path);
    },
    collection(sub: string): StaffAccountCollectionRef {
      const colPath = `${path}/${sub}`;
      return {
        doc: (id: string) => makeRef(`${colPath}/${id}`),
        where: () => {
          throw new Error('where() not used in delete tests');
        },
        limit: () => {
          throw new Error('limit() not used in delete tests');
        },
        async get() {
          const prefix = `${colPath}/`;
          const docs = [];
          for (const key of store.keys()) {
            if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
              docs.push(makeSnap(key));
            }
          }
          return { docs, size: docs.length, empty: docs.length === 0 };
        },
      } as unknown as StaffAccountCollectionRef;
    },
  });

  const db: StaffAccountFirestoreLike = {
    doc: (path: string) => makeRef(path),
    collection: (colPath: string) =>
      ({
        doc: (id: string) => makeRef(`${colPath}/${id}`),
        async get() {
          const prefix = `${colPath}/`;
          const docs = [];
          for (const key of store.keys()) {
            if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
              docs.push(makeSnap(key));
            }
          }
          return { docs, size: docs.length, empty: docs.length === 0 };
        },
      }) as unknown as StaffAccountCollectionRef,
    async runTransaction(fn) {
      if (forceTxError) throw forceTxError;
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: { path: string }) => makeSnap(ref.path),
        set: (ref: { path: string }, data: Record<string, unknown>, options?: { merge?: boolean }) => {
          writes.push(() => {
            if (options?.merge && store.has(ref.path)) {
              store.set(ref.path, { ...store.get(ref.path)!, ...data });
            } else {
              store.set(ref.path, data);
            }
          });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          writes.push(() => {
            const prev = store.get(ref.path);
            if (!prev) throw new Error(`Tx doc missing: ${ref.path}`);
            store.set(ref.path, { ...prev, ...data });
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

  const auth: StaffAccountAuthAdminLike = {
    async getUser(uid) {
      if (authGetError) throw authGetError;
      const u = authUsers.get(uid);
      if (!u) {
        const err = new Error('There is no user record corresponding to the provided identifier.') as Error & { code: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { ...u };
    },
    async getUserByEmail(email) {
      const lower = email.trim().toLowerCase();
      for (const u of authUsers.values()) {
        if (u.email?.toLowerCase() === lower) return { ...u };
      }
      const err = new Error('auth/user-not-found') as Error & { code: string };
      err.code = 'auth/user-not-found';
      throw err;
    },
    async createUser(props) {
      const uid = `uid_${Date.now()}`;
      const rec = {
        uid,
        disabled: props.disabled,
        displayName: props.displayName,
        email: props.email,
        emailVerified: false,
        providerData: [],
        customClaims: {},
      };
      authUsers.set(uid, rec);
      return rec;
    },
    async updateUser(uid, props) {
      const prev = authUsers.get(uid);
      if (!prev) {
        const err = new Error('auth/user-not-found') as Error & { code: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      const next = { ...prev, disabled: props.disabled ?? prev.disabled, displayName: props.displayName ?? prev.displayName };
      authUsers.set(uid, next);
      return next;
    },
    async setCustomUserClaims(uid, claims) {
      const prev = authUsers.get(uid);
      if (!prev) throw new Error('auth/user-not-found');
      prev.customClaims = claims;
    },
    async revokeRefreshTokens(uid) {
      revokedUids.push(uid);
    },
  };

  const deps: StaffAccountLifecycleExtendedDeps = {
    db,
    auth,
    serverTimestamp: () => 'SERVER_TS',
    fromMillis: (ms: number) => ({ _ms: ms }),
    nowMs: () => Date.UTC(2026, 11, 22, 18, 0, 0),
  };

  return {
    store,
    authUsers,
    revokedUids,
    deps,
    setForceTxError: (e: Error | null) => {
      forceTxError = e;
    },
    setAuthGetError: (e: Error | null) => {
      authGetError = e;
    },
  };
}

function baseUsers() {
  return {
    'users/u_admin': {
      id: 'u_admin',
      name: 'Admin User',
      email: 'admin@bhisez.local',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_admin',
    },
    'userAuthMap/uid_admin': {
      userId: 'u_admin',
      auth_uid: 'uid_admin',
      email: 'admin@bhisez.local',
      role: 'admin',
      status: 'ACTIVE',
    },
    'users/user_lucee_gmail': {
      id: 'user_lucee_gmail',
      name: 'Owner',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_owner',
    },
    'userAuthMap/uid_owner': {
      userId: 'user_lucee_gmail',
      auth_uid: 'uid_owner',
      email: 'luceecode@gmail.com',
      role: 'admin',
      status: 'ACTIVE',
    },
  };
}

const ADMIN_CTX = {
  uid: 'uid_admin',
  token: { email: 'admin@bhisez.local', email_verified: true },
};

test('sanitizeValueForTrashSnapshot handles circular refs, DocumentReference, GeoPoint, Buffer, and BigInt', () => {
  const circular: Record<string, unknown> = { name: 'Legacy Staff', count: BigInt(42), badNum: Number.NaN };
  circular.self = circular;
  circular.ref = { id: 'doc_1', path: 'roles/carpenter', firestore: { circular } };
  circular.geo = { latitude: 19.07, longitude: 72.87 };
  circular.bytes = Buffer.from('abc');

  const clean = sanitizeValueForTrashSnapshot(circular) as Record<string, unknown>;
  assert.equal(clean.name, 'Legacy Staff');
  assert.equal(clean.count, '42');
  assert.equal(clean.badNum, undefined);
  assert.equal(clean.self, '[Circular]');
  assert.deepEqual(clean.ref, { _type: 'ref', path: 'roles/carpenter' });
  assert.deepEqual(clean.geo, { latitude: 19.07, longitude: 72.87 });
  assert.deepEqual(clean.bytes, { _type: 'bytes', byteLength: 3 });
  assert.doesNotThrow(() => JSON.stringify(clean));
});

test('deleteStaffAccount handles missing Auth account cleanly without redundant revokeRefreshTokens calls', async () => {
  const env = createDeleteEnv({
    ...baseUsers(),
    'users/u_orphan_auth': {
      id: 'u_orphan_auth',
      name: 'Orphan Auth Staff',
      email: 'orphan@workshop.test',
      login_id: 'orphan1',
      login_id_normalized: 'orphan1',
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
      auth_uid: 'uid_missing_in_auth',
    },
    'userAuthMap/uid_missing_in_auth': {
      userId: 'u_orphan_auth',
      auth_uid: 'uid_missing_in_auth',
      status: 'ACTIVE',
    },
    [`userLoginIds/${sha256('orphan1')}`]: { userId: 'u_orphan_auth' },
    'userRoleAssignments/u_orphan_auth': {
      userId: 'u_orphan_auth',
      roleId: 'carpenter',
      roleName: 'Carpenter',
      version: 1,
    },
  });

  const res = await executeDeleteStaffAccount(
    ADMIN_CTX,
    { userId: 'u_orphan_auth', disableAuth: true, idempotencyKey: 'del-orphan-001' },
    env.deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.status, 'IN_TRASH');
  assert.equal(res.partialFailure, true);
  assert.equal(res.partialFailures.length, 1);
  assert.match(res.partialFailures[0]!.message, /auth\/user-not-found/i);
  assert.equal(env.revokedUids.length, 0);
  assert.equal(env.store.has('users/u_orphan_auth'), false);
  assert.equal(env.store.has('userRoleAssignments/u_orphan_auth'), false);
  assert.equal(env.store.has(`recentlyDeleted/${res.trashId}`), true);
  assert.equal(res.relatedCount, 3); // user_login_id, user_auth_map, user_role_assignment
});

test('deleteStaffAccount safely handles malformed auth_uid paths, circular user docs, and repeated deletion', async () => {
  const legacyDoc: Record<string, unknown> = {
    id: 'u_legacy',
    name: 'Legacy User',
    email: 'legacy@workshop.test',
    role: 'carpenter',
    status: 'ACTIVE',
    is_active: true,
    auth_uid: 'invalid/uid with slash',
  };
  legacyDoc.self = legacyDoc;

  const env = createDeleteEnv({
    ...baseUsers(),
    'users/u_legacy': legacyDoc,
  });

  const first = await executeDeleteStaffAccount(
    ADMIN_CTX,
    { userId: 'u_legacy', idempotencyKey: 'del-legacy-001' },
    env.deps
  );
  assert.equal(first.ok, true);
  assert.equal(first.authUid, undefined);
  assert.equal(env.store.has('users/u_legacy'), false);

  // Idempotent replay with same key
  const replay = await executeDeleteStaffAccount(
    ADMIN_CTX,
    { userId: 'u_legacy', idempotencyKey: 'del-legacy-001' },
    env.deps
  );
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.trashId, first.trashId);

  // Repeat deletion with new key -> typed not-found (user_not_found)
  await assert.rejects(
    () =>
      executeDeleteStaffAccount(
        ADMIN_CTX,
        { userId: 'u_legacy', idempotencyKey: 'del-legacy-002' },
        env.deps
      ),
    (err: unknown) =>
      (err as { code?: string; details?: { category?: string } }).code === 'not-found' &&
      (err as { details?: { category?: string } }).details?.category === 'user_not_found'
  );
});

test('deleteStaffAccount classifies Firestore transaction errors, protected accounts, and self-deletion', async () => {
  const env = createDeleteEnv({
    ...baseUsers(),
    'users/u_target': {
      id: 'u_target',
      name: 'Target Staff',
      email: 'target@workshop.test',
      role: 'carpenter',
      status: 'ACTIVE',
      is_active: true,
    },
  });

  // Self-deletion blocked with category
  await assert.rejects(
    () => executeDeleteStaffAccount(ADMIN_CTX, { userId: 'u_admin' }, env.deps),
    (err: unknown) =>
      (err as { code?: string; details?: { category?: string } }).code === 'permission-denied' &&
      (err as { details?: { category?: string } }).details?.category === 'self_deletion_blocked'
  );

  // Protected Owner blocked with category
  await assert.rejects(
    () => executeDeleteStaffAccount(ADMIN_CTX, { userId: 'user_lucee_gmail' }, env.deps),
    (err: unknown) =>
      (err as { code?: string; details?: { category?: string } }).code === 'permission-denied' &&
      (err as { details?: { category?: string } }).details?.category === 'protected_account'
  );

  // Firestore transaction failure classified cleanly
  env.setForceTxError(new Error('Transaction aborted due to contention'));
  await assert.rejects(
    () => executeDeleteStaffAccount(ADMIN_CTX, { userId: 'u_target' }, env.deps),
    (err: unknown) =>
      (err as { code?: string; details?: { category?: string } }).code === 'internal' &&
      (err as { details?: { category?: string } }).details?.category === 'firestore_transaction'
  );
});

test('formatStaffLifecycleError differentiates all 9 lifecycle error categories', () => {
  assert.match(formatStaffLifecycleError({ code: 'unauthenticated' }, 'delete this account'), /session could not be verified/i);
  assert.match(formatStaffLifecycleError({ code: 'permission-denied', message: 'Denied' }, 'delete this account'), /Denied/);
  assert.match(formatStaffLifecycleError({ code: 'permission-denied', details: { category: 'protected_account' }, message: 'Protected Owner' }, 'delete this account'), /Protected Owner/i);
  assert.match(formatStaffLifecycleError({ code: 'permission-denied', details: { category: 'self_deletion_blocked' }, message: 'Cannot delete own account' }, 'delete this account'), /Cannot delete own account/i);
  assert.match(formatStaffLifecycleError({ code: 'not-found', details: { category: 'user_not_found' } }, 'delete this account'), /could not be found/i);
  assert.match(formatStaffLifecycleError({ code: 'internal', details: { category: 'auth' }, message: 'Auth disabled' }, 'delete this account'), /Firebase Authentication failure/i);
  assert.match(formatStaffLifecycleError({ code: 'aborted', details: { category: 'firestore_transaction' }, message: 'contended' }, 'delete this account'), /Firestore transaction failure/i);
  assert.match(formatStaffLifecycleError({ code: 'internal', message: 'internal' }, 'delete this account'), /internal error/i);
  assert.match(formatStaffLifecycleError({ code: 'unavailable' }, 'delete this account'), /Unable to reach/i);
});
