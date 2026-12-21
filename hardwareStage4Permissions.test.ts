  /**
   * @license
   * SPDX-License-Identifier: Apache-2.0
   */

  import { before, beforeEach, describe, it } from 'node:test';
  import assert from 'node:assert/strict';
  import { register } from 'node:module';
  import type {
    HardwareItemV2,
    HardwareJob,
    HardwarePermissionsMap,
    Order,
    User,
  } from './src/types';

  // ============================================================================
  // Self-Contained Transactional Firestore + Auth Harness
  // Shares the global ESM loader hook with hardwareStage5Integration.test.ts
  // so both suites can run standalone or in a single `tsx --test` process.
  // ============================================================================

  class MockTimestamp {
    seconds: number;
    nanoseconds: number;

    constructor(seconds: number, nanoseconds = 0) {
      this.seconds = seconds;
      this.nanoseconds = nanoseconds;
    }

    static now(): MockTimestamp {
      return MockTimestamp.fromMillis(Date.now());
    }

    static fromDate(date: Date): MockTimestamp {
      return MockTimestamp.fromMillis(date.getTime());
    }

    static fromMillis(ms: number): MockTimestamp {
      const seconds = Math.floor(ms / 1000);
      const nanoseconds = Math.max(0, Math.floor((ms - seconds * 1000) * 1e6));
      return new MockTimestamp(seconds, nanoseconds);
    }

    toDate(): Date {
      return new Date(this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6));
    }

    toMillis(): number {
      return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6);
    }
  }

  const SERVER_TIMESTAMP_SENTINEL = { __mockServerTimestamp: true };

  function cloneAndResolve<T>(value: T, resolveSentinels = false): T {
    if (value === null || value === undefined) return value;
    if (
      value === SERVER_TIMESTAMP_SENTINEL ||
      (typeof value === 'object' && (value as Record<string, unknown>).__mockServerTimestamp)
    ) {
      return (resolveSentinels ? MockTimestamp.now() : value) as unknown as T;
    }
    if (value instanceof MockTimestamp) {
      return new MockTimestamp(value.seconds, value.nanoseconds) as unknown as T;
    }
    if (value instanceof Date) {
      return new Date(value.getTime()) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => cloneAndResolve(item, resolveSentinels)) as unknown as T;
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          out[k] = cloneAndResolve(v, resolveSentinels);
        }
      }
      return out as T;
    }
    return value;
  }

  function getFieldValue(data: Record<string, unknown>, fieldPath: string): unknown {
    const parts = fieldPath.split('.');
    let cur: unknown = data;
    for (const part of parts) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
  }

  function compareValues(a: unknown, b: unknown): number {
    if (a === b) return 0;
    if (a === undefined || a === null) return -1;
    if (b === undefined || b === null) return 1;
    const norm = (v: unknown) => (v instanceof MockTimestamp ? v.toMillis() : v);
    const na = norm(a);
    const nb = norm(b);
    if (typeof na === 'number' && typeof nb === 'number') {
      return na - nb;
    }
    return String(na).localeCompare(String(nb));
  }

  interface StoredDoc {
    data: Record<string, unknown>;
    version: number;
  }

  interface MockDocRef {
    __kind: 'doc';
    firestore: InMemoryFirestoreDb;
    path: string;
    collectionPath: string;
    id: string;
  }

  interface MockCollectionRef {
    __kind: 'collection';
    firestore: InMemoryFirestoreDb;
    path: string;
  }

  type MockConstraint =
    | { type: 'where'; field: string; op: string; value: unknown }
    | { type: 'orderBy'; field: string; dir: 'asc' | 'desc' }
    | { type: 'limit'; count: number }
    | { type: 'startAfter'; docId: string };

  interface MockQueryRef {
    __kind: 'query';
    firestore: InMemoryFirestoreDb;
    collectionPath: string;
    constraints: MockConstraint[];
  }

  class MockDocSnapshot {
    readonly id: string;
    readonly ref: MockDocRef;
    private readonly _data: Record<string, unknown> | null;

    constructor(ref: MockDocRef, data: Record<string, unknown> | null) {
      this.ref = ref;
      this.id = ref.id;
      this._data = data ? cloneAndResolve(data, false) : null;
    }

    exists(): boolean {
      return this._data !== null;
    }

    data(): Record<string, unknown> | undefined {
      return this._data ? cloneAndResolve(this._data, false) : undefined;
    }
  }

  class InMemoryFirestoreDb {
    private collections = new Map<string, Map<string, StoredDoc>>();
    private versions = new Map<string, number>();
    private autoSeq = 0;

    reset(): void {
      this.collections.clear();
      this.versions.clear();
      this.autoSeq = 0;
    }

    private getColMap(collectionPath: string): Map<string, StoredDoc> {
      let m = this.collections.get(collectionPath);
      if (!m) {
        m = new Map<string, StoredDoc>();
        this.collections.set(collectionPath, m);
      }
      return m;
    }

    private getVersion(path: string): number {
      return this.versions.get(path) ?? 0;
    }

    doc(first: InMemoryFirestoreDb | MockCollectionRef | MockDocRef, ...segments: string[]): MockDocRef {
      let basePath = '';
      if (first && (first as MockCollectionRef).__kind === 'collection') {
        basePath = (first as MockCollectionRef).path;
      } else if (first && (first as MockDocRef).__kind === 'doc') {
        basePath = (first as MockDocRef).path;
      }
      const cleanSegs = segments.map((s) => String(s ?? '').trim()).filter(Boolean);
      const joined = [basePath, ...cleanSegs].filter(Boolean).join('/');
      const parts = joined.split('/').filter(Boolean);
      if (parts.length % 2 === 1) {
        this.autoSeq += 1;
        parts.push(`auto_${this.autoSeq}`);
      }
      const id = parts[parts.length - 1];
      const collectionPath = parts.slice(0, -1).join('/');
      return { __kind: 'doc', firestore: this, path: parts.join('/'), collectionPath, id };
    }

    collection(first: InMemoryFirestoreDb | MockDocRef, ...segments: string[]): MockCollectionRef {
      let basePath = '';
      if (first && (first as MockDocRef).__kind === 'doc') {
        basePath = (first as MockDocRef).path;
      }
      const parts = [basePath, ...segments.map((s) => String(s ?? '').trim()).filter(Boolean)]
        .filter(Boolean)
        .join('/')
        .split('/')
        .filter(Boolean);
      return { __kind: 'collection', firestore: this, path: parts.join('/') };
    }

    readDocSync(ref: MockDocRef): { snap: MockDocSnapshot; version: number } {
      const col = this.collections.get(ref.collectionPath);
      const stored = col?.get(ref.id);
      return {
        snap: new MockDocSnapshot(ref, stored ? stored.data : null),
        version: this.getVersion(ref.path),
      };
    }

    seed(collectionPath: string, id: string, data: Record<string, unknown>): void {
      const col = this.getColMap(collectionPath);
      const path = `${collectionPath}/${id}`;
      const nextVer = this.getVersion(path) + 1;
      col.set(id, { data: cloneAndResolve({ ...data, id }, true), version: nextVer });
      this.versions.set(path, nextVer);
    }

    getRaw<T = Record<string, unknown>>(collectionPath: string, id: string): T | null {
      const stored = this.collections.get(collectionPath)?.get(id);
      return stored ? (cloneAndResolve(stored.data, false) as T) : null;
    }

    listRaw<T = Record<string, unknown>>(collectionPath: string): T[] {
      const col = this.collections.get(collectionPath);
      if (!col) return [];
      return Array.from(col.values()).map((entry) => cloneAndResolve(entry.data, false) as T);
    }

    private applyWriteOp(op: {
      type: 'set' | 'update' | 'delete';
      ref: MockDocRef;
      data?: Record<string, unknown>;
      merge?: boolean;
    }): void {
      const col = this.getColMap(op.ref.collectionPath);
      const nextVer = this.getVersion(op.ref.path) + 1;
      if (op.type === 'delete') {
        col.delete(op.ref.id);
        this.versions.set(op.ref.path, nextVer);
        return;
      }
      const existing = col.get(op.ref.id)?.data;
      if (op.type === 'update') {
        if (!existing) throw new Error(`NOT_FOUND: ${op.ref.path}`);
        col.set(op.ref.id, {
          data: { ...cloneAndResolve(existing, false), ...cloneAndResolve(op.data || {}, true) },
          version: nextVer,
        });
        this.versions.set(op.ref.path, nextVer);
        return;
      }
      if (op.merge && existing) {
        col.set(op.ref.id, {
          data: { ...cloneAndResolve(existing, false), ...cloneAndResolve(op.data || {}, true) },
          version: nextVer,
        });
      } else {
        col.set(op.ref.id, { data: cloneAndResolve(op.data || {}, true), version: nextVer });
      }
      this.versions.set(op.ref.path, nextVer);
    }

    queryDocs(target: MockCollectionRef | MockQueryRef): MockDocSnapshot[] {
      const collectionPath = target.__kind === 'query' ? target.collectionPath : target.path;
      const constraints = target.__kind === 'query' ? target.constraints : [];
      const col = this.collections.get(collectionPath);
      let rows = col
        ? Array.from(col.entries()).map(([id, s]) => ({ id, data: cloneAndResolve(s.data, false) }))
        : [];

      for (const c of constraints) {
        if (c.type !== 'where') continue;
        rows = rows.filter((row) => {
          const val = getFieldValue(row.data, c.field);
          switch (c.op) {
            case '==':
              return compareValues(val, c.value) === 0;
            case '!=':
              return compareValues(val, c.value) !== 0;
            case 'in':
              return Array.isArray(c.value) && c.value.some((cand) => compareValues(val, cand) === 0);
            case '>':
              return compareValues(val, c.value) > 0;
            case '>=':
              return compareValues(val, c.value) >= 0;
            case '<':
              return compareValues(val, c.value) < 0;
            case '<=':
              return compareValues(val, c.value) <= 0;
            default:
              return true;
          }
        });
      }

      const orderConstraints = constraints.filter(
        (c): c is Extract<MockConstraint, { type: 'orderBy' }> => c.type === 'orderBy'
      );
      if (orderConstraints.length > 0) {
        rows.sort((a, b) => {
          for (const oc of orderConstraints) {
            const cmp = compareValues(getFieldValue(a.data, oc.field), getFieldValue(b.data, oc.field));
            if (cmp !== 0) return oc.dir === 'desc' ? -cmp : cmp;
          }
          return a.id.localeCompare(b.id);
        });
      } else {
        rows.sort((a, b) => a.id.localeCompare(b.id));
      }

      const startAfterConstraint = constraints.find(
        (c): c is Extract<MockConstraint, { type: 'startAfter' }> => c.type === 'startAfter'
      );
      if (startAfterConstraint) {
        const idx = rows.findIndex((r) => r.id === startAfterConstraint.docId);
        if (idx >= 0) rows = rows.slice(idx + 1);
      }

      const limitConstraint = constraints.find(
        (c): c is Extract<MockConstraint, { type: 'limit' }> => c.type === 'limit'
      );
      if (limitConstraint) {
        rows = rows.slice(0, limitConstraint.count);
      }

      return rows.map((r) => new MockDocSnapshot(this.doc(this, `${collectionPath}/${r.id}`), r.data));
    }

    async runTransaction<T>(
      updateFunction: (tx: {
        get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
        set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
        update: (ref: MockDocRef, data: Record<string, unknown>) => void;
        delete: (ref: MockDocRef) => void;
      }) => Promise<T>
    ): Promise<T> {
      const readVersions = new Map<string, number>();
      const writes: Array<{
        type: 'set' | 'update' | 'delete';
        ref: MockDocRef;
        data?: Record<string, unknown>;
        merge?: boolean;
      }> = [];
      let hasWritten = false;

      const txProxy = {
        get: async (ref: MockDocRef): Promise<MockDocSnapshot> => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          const { snap, version } = this.readDocSync(ref);
          if (!readVersions.has(ref.path)) readVersions.set(ref.path, version);
          return snap;
        },
        set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          hasWritten = true;
          writes.push({ type: 'set', ref, data, merge: opts?.merge });
        },
        update: (ref: MockDocRef, data: Record<string, unknown>) => {
          hasWritten = true;
          writes.push({ type: 'update', ref, data });
        },
        delete: (ref: MockDocRef) => {
          hasWritten = true;
          writes.push({ type: 'delete', ref });
        },
      };

      const result = await updateFunction(txProxy);
      for (const w of writes) this.applyWriteOp(w);
      return result;
    }

    writeBatch() {
      const ops: Array<{
        type: 'set' | 'update' | 'delete';
        ref: MockDocRef;
        data?: Record<string, unknown>;
        merge?: boolean;
      }> = [];
      return {
        set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          ops.push({ type: 'set', ref, data, merge: opts?.merge });
        },
        update: (ref: MockDocRef, data: Record<string, unknown>) => {
          ops.push({ type: 'update', ref, data });
        },
        delete: (ref: MockDocRef) => {
          ops.push({ type: 'delete', ref });
        },
        commit: async () => {
          for (const op of ops) this.applyWriteOp(op);
        },
      };
    }
  }

  const DEFAULT_DB = new InMemoryFirestoreDb();
  const MOCK_AUTH_STATE: { currentUser: { uid: string; email: string; emailVerified: boolean } | null } = {
    currentUser: null,
  };

  const HOOK_KEY = '__STAGE5_FIRESTORE_HOOK_REGISTERED__';
  const SHIM_KEY = '__STAGE5_FIRESTORE_SHIM__';
  const AUTH_SHIM_KEY = '__STAGE5_AUTH_SHIM__';

  if (!(globalThis as Record<string, unknown>)[HOOK_KEY]) {
    (globalThis as Record<string, unknown>)[SHIM_KEY] = {
      Timestamp: MockTimestamp,
      initializeFirestore: () => DEFAULT_DB,
      getFirestore: () => DEFAULT_DB,
      persistentLocalCache: () => ({}),
      persistentMultipleTabManager: () => ({}),
      serverTimestamp: () => SERVER_TIMESTAMP_SENTINEL,
      collection: (first: InMemoryFirestoreDb | MockDocRef, ...segs: string[]) =>
        (first && (first as InMemoryFirestoreDb).collection ? (first as InMemoryFirestoreDb) : DEFAULT_DB).collection(
          first,
          ...segs
        ),
      doc: (first: InMemoryFirestoreDb | MockCollectionRef | MockDocRef, ...segs: string[]) => {
        const dbInst =
          first && (first as InMemoryFirestoreDb).doc
            ? (first as InMemoryFirestoreDb)
            : (first as MockCollectionRef | MockDocRef)?.firestore || DEFAULT_DB;
        return dbInst.doc(first, ...segs);
      },
      query: (target: MockCollectionRef | MockQueryRef, ...constraints: MockConstraint[]): MockQueryRef => ({
        __kind: 'query',
        firestore: target.firestore,
        collectionPath: target.__kind === 'query' ? target.collectionPath : target.path,
        constraints: [...(target.__kind === 'query' ? target.constraints : []), ...constraints],
      }),
      where: (field: string, op: string, value: unknown): MockConstraint => ({ type: 'where', field, op, value }),
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc'): MockConstraint => ({ type: 'orderBy', field, dir }),
      limit: (count: number): MockConstraint => ({ type: 'limit', count }),
      startAfter: (snap: MockDocSnapshot): MockConstraint => ({ type: 'startAfter', docId: snap.id }),
      getDoc: async (ref: MockDocRef) => ref.firestore.readDocSync(ref).snap,
      getDocFromServer: async (ref: MockDocRef) => ref.firestore.readDocSync(ref).snap,
      getDocs: async (target: MockCollectionRef | MockQueryRef) => {
        const docs = target.firestore.queryDocs(target);
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb: (d: MockDocSnapshot) => void) => docs.forEach(cb) };
      },
      setDoc: async (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const b = ref.firestore.writeBatch();
        b.set(ref, data, opts);
        await b.commit();
      },
      updateDoc: async (ref: MockDocRef, data: Record<string, unknown>) => {
        const b = ref.firestore.writeBatch();
        b.update(ref, data);
        await b.commit();
      },
      deleteDoc: async (ref: MockDocRef) => {
        const b = ref.firestore.writeBatch();
        b.delete(ref);
        await b.commit();
      },
      runTransaction: async <T>(
        fs: InMemoryFirestoreDb,
        fn: Parameters<InMemoryFirestoreDb['runTransaction']>[0]
      ): Promise<T> => (fs || DEFAULT_DB).runTransaction(fn) as Promise<T>,
      writeBatch: (fs: InMemoryFirestoreDb) => (fs || DEFAULT_DB).writeBatch(),
      onSnapshot: () => () => {},
    };

    (globalThis as Record<string, unknown>)[AUTH_SHIM_KEY] = {
      initializeAuth: () => MOCK_AUTH_STATE,
      getAuth: () => MOCK_AUTH_STATE,
      browserLocalPersistence: {},
      browserSessionPersistence: {},
      inMemoryPersistence: {},
      browserPopupRedirectResolver: {},
      onAuthStateChanged: () => () => {},
      onIdTokenChanged: () => () => {},
      signOut: async () => {
        MOCK_AUTH_STATE.currentUser = null;
      },
      sendPasswordResetEmail: async () => {},
    };

    const loaderSource = `
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'firebase/firestore') {
          const exportsCode = [
            'const s = globalThis["${SHIM_KEY}"];',
            'export const Timestamp = s.Timestamp;',
            'export const initializeFirestore = s.initializeFirestore;',
            'export const getFirestore = s.getFirestore;',
            'export const persistentLocalCache = s.persistentLocalCache;',
            'export const persistentMultipleTabManager = s.persistentMultipleTabManager;',
            'export const serverTimestamp = s.serverTimestamp;',
            'export const collection = s.collection;',
            'export const doc = s.doc;',
            'export const query = s.query;',
            'export const where = s.where;',
            'export const orderBy = s.orderBy;',
            'export const limit = s.limit;',
            'export const startAfter = s.startAfter;',
            'export const getDoc = s.getDoc;',
            'export const getDocFromServer = s.getDocFromServer;',
            'export const getDocs = s.getDocs;',
            'export const setDoc = s.setDoc;',
            'export const updateDoc = s.updateDoc;',
            'export const deleteDoc = s.deleteDoc;',
            'export const runTransaction = s.runTransaction;',
            'export const writeBatch = s.writeBatch;',
            'export const onSnapshot = s.onSnapshot;',
          ].join('\\n');
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(exportsCode) };
        }
        if (specifier === 'firebase/auth') {
          const authCode = [
            'const a = globalThis["${AUTH_SHIM_KEY}"];',
            'export const initializeAuth = a.initializeAuth;',
            'export const getAuth = a.getAuth;',
            'export const browserLocalPersistence = a.browserLocalPersistence;',
            'export const browserSessionPersistence = a.browserSessionPersistence;',
            'export const inMemoryPersistence = a.inMemoryPersistence;',
            'export const browserPopupRedirectResolver = a.browserPopupRedirectResolver;',
            'export const onAuthStateChanged = a.onAuthStateChanged;',
            'export const onIdTokenChanged = a.onIdTokenChanged;',
            'export const signOut = a.signOut;',
            'export const sendPasswordResetEmail = a.sendPasswordResetEmail;',
          ].join('\\n');
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(authCode) };
        }
        return nextResolve(specifier, context);
      }
    `;
    register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
    (globalThis as Record<string, unknown>)[HOOK_KEY] = true;
  }

  let firebaseMod: typeof import('./src/db/firebase');
  let hardwareService: typeof import('./src/db/hardwareService');
  let permService: typeof import('./src/db/hardwarePermissionService');
  let permHelpers: typeof import('./src/components/hardwarePermissions');
  let legacyPerms: typeof import('./src/permissions');
  let mrpHelpers: typeof import('./src/components/mrpHelpers');

  before(async () => {
    firebaseMod = await import('./src/db/firebase');
    hardwareService = await import('./src/db/hardwareService');
    permService = await import('./src/db/hardwarePermissionService');
    permHelpers = await import('./src/components/hardwarePermissions');
    legacyPerms = await import('./src/permissions');
    mrpHelpers = await import('./src/components/mrpHelpers');
  });

  function seedIdentity(
    memDb: InMemoryFirestoreDb,
    params: {
      authUid: string;
      userId: string;
      name: string;
      email: string;
      role: User['role'];
      mapStatus?: string;
      userActive?: boolean;
      phone?: string;
      hourly_rate?: number;
      notes?: string;
      perms?: Partial<HardwarePermissionsMap> | null;
    }
  ) {
    memDb.seed('userAuthMap', params.authUid, {
      auth_uid: params.authUid,
      userId: params.userId,
      email: params.email,
      name: params.name,
      role: params.role,
      status: params.mapStatus || 'ACTIVE',
    });
    memDb.seed('users', params.userId, {
      id: params.userId,
      name: params.name,
      email: params.email,
      role: params.role,
      status: params.userActive === false ? 'inactive' : 'ACTIVE',
      is_active: params.userActive !== false,
      auth_uid: params.authUid,
      phone: params.phone || '+919999999999',
      hourly_rate: params.hourly_rate ?? 450,
      notes: params.notes || 'Internal HR PII note',
      password_configured: true,
      initials: 'XX',
    });
    if (params.perms) {
      memDb.seed('mrp_hardware_permissions', params.userId, {
        user_id: params.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: {
          ...permHelpers.createEmptyHardwarePermissions(),
          ...params.perms,
        },
        version: 1,
        updated_at: '2026-12-08T09:00:00.000Z',
        updated_by: 'user_lucee_gmail',
        updated_by_auth_uid: 'uid_lucee',
        updated_by_name: 'Lucee',
        reason: 'Test setup',
      });
    }
  }

  describe('Stage 4 Permissions & Least-Privilege Security Suite', () => {
    let memDb: InMemoryFirestoreDb;
    let fsDb: import('firebase/firestore').Firestore;

    beforeEach(() => {
      memDb = new InMemoryFirestoreDb();
      fsDb = memDb as unknown as import('firebase/firestore').Firestore;
    });

    it('rejects attaching test auth sessions to production db with SECURITY_VIOLATION', () => {
      assert.throws(
        () =>
          permService.setHardwareTestAuthSession(firebaseMod.db, {
            uid: 'uid_lucee',
            email: 'luceecode@gmail.com',
            emailVerified: true,
          }),
        /SECURITY_VIOLATION/
      );
    });

    it('enforces trusted Firebase Auth -> ACTIVE /userAuthMap -> ACTIVE /users bindings and blocks spoofed actor hints', async () => {
      seedIdentity(memDb, {
        authUid: 'uid_carp',
        userId: 'user_carp',
        name: 'Raju Carpenter',
        email: 'raju@bhisez.com',
        role: 'carpenter',
        perms: { 'items.manage': true },
      });

      // Unauthenticated
      permService.setHardwareTestAuthSession(fsDb, null);
      await assert.rejects(
        () => permService.resolveVerifiedHardwareActorContext(fsDb),
        /AUTH_REQUIRED/
      );
      const unauthSnap = await permService.fetchMyHardwarePermissions(fsDb);
      assert.equal(unauthSnap.status, 'UNMAPPED');
      assert.equal(unauthSnap.isVerifiedSuperAdmin, false);

      // Authenticated but missing /userAuthMap
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_unmapped',
        email: 'stranger@bhisez.com',
        emailVerified: true,
      });
      await assert.rejects(
        () => permService.resolveVerifiedHardwareActorContext(fsDb),
        /AUTH_MAPPING_REQUIRED/
      );

      // Inactive /userAuthMap
      seedIdentity(memDb, {
        authUid: 'uid_disabled_map',
        userId: 'user_disabled_map',
        name: 'Disabled Map',
        email: 'disabled@bhisez.com',
        role: 'admin',
        mapStatus: 'DISABLED',
      });
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_disabled_map',
        email: 'disabled@bhisez.com',
        emailVerified: true,
      });
      await assert.rejects(
        () => permService.resolveVerifiedHardwareActorContext(fsDb),
        /AUTH_MAPPING_INACTIVE/
      );

      // Inactive /users/{userId}
      seedIdentity(memDb, {
        authUid: 'uid_inactive_user',
        userId: 'user_inactive',
        name: 'Former Staff',
        email: 'former@bhisez.com',
        role: 'admin',
        userActive: false,
        perms: { 'items.manage': true },
      });
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_inactive_user',
        email: 'former@bhisez.com',
        emailVerified: true,
      });
      await assert.rejects(
        () => permService.resolveVerifiedHardwareActorContext(fsDb),
        /ACCOUNT_INACTIVE/
      );

      // Spoofed actor hint pretending to be Super Admin while signed in as carpenter -> ACTOR_MISMATCH
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_carp',
        email: 'raju@bhisez.com',
        emailVerified: true,
      });
      await assert.rejects(
        () =>
          hardwareService.createHardwareItemTransaction({
            firestore: fsDb,
            actor: {
              id: 'user_lucee_gmail',
              name: 'Spoofed Owner',
              email: 'luceecode@gmail.com',
              role: 'super_admin',
            },
            name: 'Spoofed Item',
            category: 'Hinges',
            item_code: 'SPF-01',
            unit: 'pcs',
            low_threshold: 5,
            opening_stock: 1,
            opening_unit_cost: 10,
            supplier: 'S',
          }),
        /ACTOR_MISMATCH/
      );
    });

    it('requires mandatory ACTIVE /userAuthMap + verified email for bootstrap owner luceecode@gmail.com and denies ungranted legacy roles by default', async () => {
      // 1. Canonical owner WITHOUT /userAuthMap -> fails closed
      memDb.seed('users', 'user_lucee_gmail', {
        id: 'user_lucee_gmail',
        name: 'Lucee',
        email: 'luceecode@gmail.com',
        role: 'super_admin',
        status: 'ACTIVE',
        is_active: true,
      });
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: true,
      });
      await assert.rejects(
        () => permService.resolveVerifiedHardwareActorContext(fsDb),
        /AUTH_MAPPING_REQUIRED/
      );

      // 2. Canonical owner WITH ACTIVE /userAuthMap + emailVerified=false -> NOT Super Admin, zero caps -> denied!
      seedIdentity(memDb, {
        authUid: 'uid_lucee',
        userId: 'user_lucee_gmail',
        name: 'Lucee Owner',
        email: 'luceecode@gmail.com',
        role: 'super_admin',
      });
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: false,
      });
      const unverifiedSnap = await permService.fetchMyHardwarePermissions(fsDb);
      assert.equal(unverifiedSnap.isVerifiedSuperAdmin, false);
      assert.equal(unverifiedSnap.status, 'REVOKED');
      await assert.rejects(
        () =>
          hardwareService.createHardwareItemTransaction({
            firestore: fsDb,
            name: 'Should Fail Unverified',
            category: 'Hinges',
            item_code: 'UNV-01',
            unit: 'pcs',
            low_threshold: 5,
            opening_stock: 1,
            opening_unit_cost: 10,
            supplier: 'S',
          }),
        /PERMISSION_DENIED/
      );

      // 3. Canonical owner WITH emailVerified=true + ACTIVE mapping -> Verified Super Admin (all 28 capabilities)
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: true,
      });
      const verifiedSnap = await permService.fetchMyHardwarePermissions(fsDb);
      assert.equal(verifiedSnap.isVerifiedSuperAdmin, true);
      assert.ok(permHelpers.ALL_HARDWARE_PERMISSION_KEYS.every((k) => verifiedSnap.permissions[k] === true));

      // 4. Legacy roles (admin, manager, wood_tab_manager, carpenter) without Hardware permissions -> default deny!
      for (const legacyRole of ['admin', 'manager', 'wood_tab_manager', 'carpenter'] as const) {
        const uid = `uid_${legacyRole}`;
        const userId = `user_${legacyRole}`;
        seedIdentity(memDb, {
          authUid: uid,
          userId,
          name: `User ${legacyRole}`,
          email: `${legacyRole}@bhisez.com`,
          role: legacyRole,
          perms: null,
        });
        permService.setHardwareTestAuthSession(fsDb, {
          uid,
          email: `${legacyRole}@bhisez.com`,
          emailVerified: true,
        });
        const snap = await permService.fetchMyHardwarePermissions(fsDb);
        assert.equal(snap.status, 'REVOKED');
        assert.equal(permHelpers.hasAnyHardwareViewCapability(snap.permissions), false);
        await assert.rejects(
          () =>
            hardwareService.createHardwareItemTransaction({
              firestore: fsDb,
              name: 'Blocked Legacy Role',
              category: 'Hinges',
              item_code: `BLK-${legacyRole}`,
              unit: 'pcs',
              low_threshold: 5,
              opening_stock: 1,
              opening_unit_cost: 10,
              supplier: 'S',
            }),
          /PERMISSION_DENIED/
        );
      }
    });

    it('enforces individual capabilities across all 15 Hardware mutations and complete ledger read', async () => {
      seedIdentity(memDb, {
        authUid: 'uid_lucee',
        userId: 'user_lucee_gmail',
        name: 'Lucee Owner',
        email: 'luceecode@gmail.com',
        role: 'super_admin',
      });
      seedIdentity(memDb, {
        authUid: 'uid_op',
        userId: 'user_op',
        name: 'Scoped Operator',
        email: 'op@bhisez.com',
        role: 'carpenter',
        perms: {},
      });

      // Seed an order and legacy unmigrated item
      memDb.seed('orders', 'ORD-STAGE4', {
        id: 'ORD-STAGE4',
        article_no: 'ART-S4',
        customer_id: 'CUST-1',
        category: 'Wardrobe',
        sub_category: 'Sliding',
        no_of_units: 1,
        total_amount: 100000,
      });
      const legacyRaw = {
        id: 'leg_s4',
        name: 'Legacy Screw Box',
        category: 'Screws' as const,
        item_code: 'LEG-SCR',
        unit: 'boxes',
        available_stock: 10,
        reserved_stock: 0,
        low_threshold: 2,
        unit_cost: 200,
        supplier: 'Legacy Vendor',
      };
      memDb.seed('mrp_hardware', 'leg_s4', legacyRaw);

      const setOpPerms = (granted: Partial<HardwarePermissionsMap>) => {
        memDb.seed('mrp_hardware_permissions', 'user_op', {
          user_id: 'user_op',
          status: 'ACTIVE',
          preset: 'custom',
          permissions: { ...permHelpers.createEmptyHardwarePermissions(), ...granted },
          version: 2,
          updated_at: '2026-12-08T10:00:00.000Z',
          updated_by: 'user_lucee_gmail',
          updated_by_auth_uid: 'uid_lucee',
          updated_by_name: 'Lucee Owner',
          reason: 'Capability test',
        });
      };

      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_op',
        email: 'op@bhisez.com',
        emailVerified: true,
      });

      // 1. items.manage -> create & update metadata
      await assert.rejects(
        () =>
          hardwareService.createHardwareItemTransaction({
            firestore: fsDb,
            name: 'Hinge A',
            category: 'Hinges',
            item_code: 'HNG-S4',
            unit: 'pcs',
            low_threshold: 5,
            opening_stock: 10,
            opening_unit_cost: 100,
            supplier: 'Hettich',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'items.manage': true });
      const createdItem = (
        await hardwareService.createHardwareItemTransaction({
          firestore: fsDb,
          name: 'Hinge A',
          category: 'Hinges',
          item_code: 'HNG-S4',
          unit: 'pcs',
          low_threshold: 5,
          opening_stock: 10,
          opening_unit_cost: 100,
          supplier: 'Hettich',
        })
      ).item;
      await hardwareService.updateHardwareItemMetadataTransaction({
        firestore: fsDb,
        item_id: createdItem.id,
        low_threshold: 8,
      });

      // 2. items.migrate_legacy
      setOpPerms({ 'items.manage': true });
      await assert.rejects(
        () => hardwareService.migrateLegacyHardwareItemsTransaction({ firestore: fsDb, items: [legacyRaw] }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'items.migrate_legacy': true });
      const mig = await hardwareService.migrateLegacyHardwareItemsTransaction({
        firestore: fsDb,
        items: [legacyRaw],
      });
      assert.deepEqual(mig.migratedIds, ['leg_s4']);

      // 3. items.archive
      setOpPerms({ 'items.manage': true });
      await assert.rejects(
        () =>
          hardwareService.archiveHardwareItemTransaction({
            firestore: fsDb,
            item_id: 'leg_s4',
            reason: 'Obsolete',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'items.archive': true });
      const arch = await hardwareService.archiveHardwareItemTransaction({
        firestore: fsDb,
        item_id: 'leg_s4',
        reason: 'Obsolete',
      });
      assert.equal(arch.is_archived, true);

      // 4. suppliers.manage
      setOpPerms({});
      await assert.rejects(
        () => hardwareService.upsertHardwareSupplierTransaction({ firestore: fsDb, name: 'Hettich' }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'suppliers.manage': true });
      const sup = await hardwareService.upsertHardwareSupplierTransaction({ firestore: fsDb, name: 'Hettich' });
      assert.equal(sup.name, 'Hettich');

      // 5. staff.manage
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.upsertHardwareStaffTransaction({
            firestore: fsDb,
            staff_code: 'STF-41',
            name: 'Fitter 1',
            designation: 'Fitter',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'staff.manage': true });
      const stf = await hardwareService.upsertHardwareStaffTransaction({
        firestore: fsDb,
        staff_code: 'STF-41',
        name: 'Fitter 1',
        designation: 'Fitter',
      });
      assert.equal(stf.staff_code, 'STF-41');

      // 6. jobs.manage
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.createHardwareJobTransaction({
            firestore: fsDb,
            order_id: 'ORD-STAGE4',
            order_line_id: 'L1',
            customer_name: 'Client X',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'jobs.manage': true });
      const job = await hardwareService.createHardwareJobTransaction({
        firestore: fsDb,
        order_id: 'ORD-STAGE4',
        order_line_id: 'L1',
        customer_name: 'Client X',
      });
      assert.equal(job.job_number, 'J-001');

      // 7. purchases.create (single & batch)
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.recordPurchaseTransaction({
            firestore: fsDb,
            item_id: createdItem.id,
            quantity: 5,
            unit_rate_excl_gst: 120,
            gst_percent: 18,
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'purchases.create': true });
      const singlePur = await hardwareService.recordPurchaseTransaction({
        firestore: fsDb,
        item_id: createdItem.id,
        quantity: 5,
        unit_rate_excl_gst: 120,
        gst_percent: 18,
      });
      const batchPur = await hardwareService.recordPurchaseInvoiceBatchTransaction({
        firestore: fsDb,
        transaction_date: '2026-12-08',
        invoice_no: 'INV-S4-1',
        lines: [{ item_id: createdItem.id, quantity: 5, unit_rate_excl_gst: 130, gst_percent: 18 }],
      });

      // 8. purchases.reverse && reversals.execute (both single PURCHASE reversal and batch reversal)
      setOpPerms({ 'reversals.execute': true }); // Missing purchases.reverse
      await assert.rejects(
        () =>
          hardwareService.reverseLedgerTransaction({
            firestore: fsDb,
            original_tx_id: singlePur.ledgerTx.id,
            reversal_reason: 'Test without purchases.reverse',
          }),
        /PERMISSION_DENIED/
      );
      await assert.rejects(
        () =>
          hardwareService.reversePurchaseInvoiceBatchTransaction({
            firestore: fsDb,
            batch_id: batchPur.batch.id,
            reversal_reason: 'Test batch without purchases.reverse',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'purchases.reverse': true, 'reversals.execute': true });
      await hardwareService.reversePurchaseInvoiceBatchTransaction({
        firestore: fsDb,
        batch_id: batchPur.batch.id,
        reversal_reason: 'Authorized batch reversal',
      });

      // 9. issues.create & issues.override_negative
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.recordIssueTransaction({
            firestore: fsDb,
            item_id: createdItem.id,
            job_id: job.id,
            quantity: 2,
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'issues.create': true });
      const issueOk = await hardwareService.recordIssueTransaction({
        firestore: fsDb,
        item_id: createdItem.id,
        job_id: job.id,
        quantity: 5,
      });
      // Stock is now 10; try issuing 15 without issues.override_negative
      await assert.rejects(
        () =>
          hardwareService.recordIssueTransaction({
            firestore: fsDb,
            item_id: createdItem.id,
            job_id: job.id,
            quantity: 15,
            override_reason: 'No override cap',
          }),
        /INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED/
      );
      setOpPerms({ 'issues.create': true, 'issues.override_negative': true });
      await hardwareService.recordIssueTransaction({
        firestore: fsDb,
        item_id: createdItem.id,
        job_id: job.id,
        quantity: 12,
        override_reason: 'Authorized negative override',
      });

      // 10. returns.create
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.recordReturnTransaction({
            firestore: fsDb,
            original_issue_tx_id: issueOk.ledgerTx.id,
            quantity: 1,
            reason: 'Excess',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'returns.create': true });
      const retOk = await hardwareService.recordReturnTransaction({
        firestore: fsDb,
        original_issue_tx_id: issueOk.ledgerTx.id,
        quantity: 1,
        reason: 'Excess',
      });

      // 11. adjustments.create
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.recordAdjustmentTransaction({
            firestore: fsDb,
            item_id: createdItem.id,
            signed_quantity: 5,
            reason: 'Cycle count',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'adjustments.create': true });
      await hardwareService.recordAdjustmentTransaction({
        firestore: fsDb,
        item_id: createdItem.id,
        signed_quantity: 5,
        reason: 'Cycle count',
      });

      // 12. reversals.execute (on RETURN)
      setOpPerms({});
      await assert.rejects(
        () =>
          hardwareService.reverseLedgerTransaction({
            firestore: fsDb,
            original_tx_id: retOk.ledgerTx.id,
            reversal_reason: 'Undo return',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'reversals.execute': true });
      await hardwareService.reverseLedgerTransaction({
        firestore: fsDb,
        original_tx_id: retOk.ledgerTx.id,
        reversal_reason: 'Undo return',
      });

      // 13. jobs.complete & jobs.reopen
      setOpPerms({ 'jobs.manage': true });
      await assert.rejects(
        () =>
          hardwareService.updateHardwareJobStatusTransaction({
            firestore: fsDb,
            job_id: job.id,
            next_status: 'Completed',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'jobs.complete': true });
      await hardwareService.updateHardwareJobStatusTransaction({
        firestore: fsDb,
        job_id: job.id,
        next_status: 'Completed',
      });
      await assert.rejects(
        () =>
          hardwareService.updateHardwareJobStatusTransaction({
            firestore: fsDb,
            job_id: job.id,
            next_status: 'Active',
            reason: 'Cannot reopen without jobs.reopen',
          }),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'jobs.reopen': true });
      await hardwareService.updateHardwareJobStatusTransaction({
        firestore: fsDb,
        job_id: job.id,
        next_status: 'Active',
        reason: 'Reopened by authorized user',
      });

      // 14. ledger.view gates fetchCompleteHardwareLedger
      setOpPerms({ 'dashboard.view': true, 'purchases.view': true, 'reports.view': true });
      await assert.rejects(
        () => hardwareService.fetchCompleteHardwareLedger(fsDb),
        /PERMISSION_DENIED/
      );
      setOpPerms({ 'ledger.view': true });
      const fullLedger = await hardwareService.fetchCompleteHardwareLedger(fsDb);
      assert.ok(fullLedger.length >= 6);
    });

    it('enforces delegated permission governance, Super Admin target protection, auditLogs 8-field compliance, and hardware_admin preset exclusion', async () => {
      // Verify hardware_admin preset excludes permissions.manage
      const hwAdminPreset = permHelpers.buildPresetHardwarePermissions('hardware_admin');
      assert.equal(hwAdminPreset['permissions.manage'], false);
      assert.equal(hwAdminPreset['reversals.execute'], true);

      seedIdentity(memDb, {
        authUid: 'uid_lucee',
        userId: 'user_lucee_gmail',
        name: 'Lucee Owner',
        email: 'luceecode@gmail.com',
        role: 'super_admin',
      });
      seedIdentity(memDb, {
        authUid: 'uid_del_mgr',
        userId: 'user_del_mgr',
        name: 'Delegated Manager',
        email: 'delmgr@bhisez.com',
        role: 'manager',
        perms: {
          'permissions.manage': true,
          'dashboard.view': true,
          'items.view': true,
          'items.manage': true,
          'issues.view': true,
          'issues.create': true,
        },
      });
      seedIdentity(memDb, {
        authUid: 'uid_worker',
        userId: 'user_worker',
        name: 'Store Worker',
        email: 'worker@bhisez.com',
        role: 'carpenter',
        perms: {
          'dashboard.view': true,
          'items.view': true,
          'ledger.view': true, // Out of scope for Delegated Manager
        },
      });
      seedIdentity(memDb, {
        authUid: 'uid_alt_sa',
        userId: 'user_alt_sa',
        name: 'Backup Owner',
        email: 'backup@bhisez.com',
        role: 'carpenter', // Even if /users role is ordinary, /userAuthMap role=super_admin must protect target!
      });
      memDb.seed('userAuthMap', 'uid_alt_sa', {
        auth_uid: 'uid_alt_sa',
        userId: 'user_alt_sa',
        email: 'backup@bhisez.com',
        role: 'super_admin',
        status: 'ACTIVE',
      });

      // As Delegated Manager:
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_del_mgr',
        email: 'delmgr@bhisez.com',
        emailVerified: true,
      });

      // 1. Cannot self-modify
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_del_mgr',
            permissions: {
              ...permHelpers.createEmptyHardwarePermissions(),
              'dashboard.view': true,
            },
            reason: 'Self edit attempt',
          }),
        /SELF_PERMISSION_MUTATION_FORBIDDEN/
      );

      // 2. Cannot modify canonical Super Admin OR target protected via /userAuthMap super_admin
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_lucee_gmail',
            permissions: permHelpers.createEmptyHardwarePermissions(),
            reason: 'Attempt to strip super admin',
          }),
        /SUPER_ADMIN_IMMUTABLE/
      );
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_alt_sa',
            permissions: permHelpers.createEmptyHardwarePermissions(),
            reason: 'Attempt to edit map-bound super admin',
          }),
        /SUPER_ADMIN_IMMUTABLE/
      );

      // 3. Cannot grant permissions.manage
      const workerPermBefore = memDb.getRaw<{ permissions: HardwarePermissionsMap }>(
        'mrp_hardware_permissions',
        'user_worker'
      )!.permissions;
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_worker',
            permissions: { ...workerPermBefore, 'permissions.manage': true },
            reason: 'Escalate permissions.manage',
          }),
        /DELEGATION_FORBIDDEN/
      );

      // 4. Cannot grant out-of-scope key (purchases.create) OR revoke out-of-scope key (ledger.view)
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_worker',
            permissions: { ...workerPermBefore, 'purchases.create': true },
            reason: 'Out of scope grant',
          }),
        /DELEGATION_SCOPE_EXCEEDED/
      );
      await assert.rejects(
        () =>
          permService.upsertHardwareUserPermissionsTransaction({
            firestore: fsDb,
            target_user_id: 'user_worker',
            permissions: { ...workerPermBefore, 'ledger.view': false },
            reason: 'Out of scope revoke',
          }),
        /DELEGATION_SCOPE_EXCEEDED/
      );

      // 5. Succeeds granting in-scope keys ('issues.view', 'issues.create') while leaving 'ledger.view' intact
      const delegatedGrant = await permService.upsertHardwareUserPermissionsTransaction({
        firestore: fsDb,
        target_user_id: 'user_worker',
        permissions: { ...workerPermBefore, 'issues.view': true, 'issues.create': true },
        reason: 'Authorize Floor B issue counter',
      });
      assert.equal(delegatedGrant.profile.version, 2);
      assert.equal(delegatedGrant.profile.permissions['issues.create'], true);
      assert.equal(delegatedGrant.profile.permissions['ledger.view'], true);
      assert.equal(delegatedGrant.log.changed_keys.length, 2);

      // Verify auditLogs strict 8-field schema compliance (NO ip_metadata!)
      const auditLogs = memDb.listRaw<Record<string, unknown>>('auditLogs');
      assert.equal(auditLogs.length, 1);
      assert.equal(auditLogs[0].event_type, 'PERMISSION_CHANGED');
      assert.equal('ip_metadata' in auditLogs[0], false);
      assert.deepEqual(
        Object.keys(auditLogs[0]).sort(),
        ['details', 'event_type', 'id', 'target_resource', 'timestamp', 'user_email', 'user_id', 'user_role']
      );

      // 6. Delegated Manager can also revoke an in-scope capability ('issues.create')
      const delegatedRevoke = await permService.upsertHardwareUserPermissionsTransaction({
        firestore: fsDb,
        target_user_id: 'user_worker',
        permissions: { ...delegatedGrant.profile.permissions, 'issues.create': false },
        reason: 'Shift ended',
      });
      assert.equal(delegatedRevoke.profile.permissions['issues.create'], false);

      // 7. Super Admin revokes permissions.manage cleanly
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: true,
      });
      const saRevoke = await permService.upsertHardwareUserPermissionsTransaction({
        firestore: fsDb,
        target_user_id: 'user_del_mgr',
        permissions: permHelpers.createEmptyHardwarePermissions(),
        reason: 'Rotate permission administrator',
      });
      assert.equal(saRevoke.profile.status, 'REVOKED');
    });

    it('enforces least-privilege dashboard/reports/job projections, strips user PII in directory, and preserves Order & Wood MRP flows', async () => {
      seedIdentity(memDb, {
        authUid: 'uid_lucee',
        userId: 'user_lucee_gmail',
        name: 'Lucee Owner',
        email: 'luceecode@gmail.com',
        role: 'super_admin',
      });
      seedIdentity(memDb, {
        authUid: 'uid_dash_only',
        userId: 'user_dash_only',
        name: 'Dash Viewer',
        email: 'dash@bhisez.com',
        role: 'carpenter',
        phone: '+919876500001',
        hourly_rate: 750,
        notes: 'Confidential salary PII',
        perms: { 'dashboard.view': true },
      });
      seedIdentity(memDb, {
        authUid: 'uid_reports',
        userId: 'user_reports',
        name: 'Reports Analyst',
        email: 'reports@bhisez.com',
        role: 'carpenter',
        perms: { 'dashboard.view': true, 'reports.view': true },
      });
      seedIdentity(memDb, {
        authUid: 'uid_job_viewer',
        userId: 'user_job_viewer',
        name: 'Job Tracker',
        email: 'jobs@bhisez.com',
        role: 'carpenter',
        perms: { 'jobs.view': true },
      });

      memDb.seed('orders', 'ORD-PRESERVE', {
        id: 'ORD-PRESERVE',
        article_no: 'ART-PRV',
        customer_id: 'CUST-1',
        category: 'Bed',
        sub_category: 'Hydraulic King',
        no_of_units: 1,
        total_amount: 120000,
      });

      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: true,
      });
      const item = (
        await hardwareService.createHardwareItemTransaction({
          firestore: fsDb,
          name: 'Gas Lift 150N',
          category: 'Hydraulic Lifts',
          item_code: 'HW-GL-150',
          unit: 'pairs',
          low_threshold: 5,
          opening_stock: 10,
          opening_unit_cost: 500,
          supplier: 'Hettich',
        })
      ).item;
      await hardwareService.recordPurchaseTransaction({
        firestore: fsDb,
        item_id: item.id,
        quantity: 10,
        unit_rate_excl_gst: 600,
        gst_percent: 18,
        invoice_no: 'INV-DASH-1',
      });
      const job1 = await hardwareService.createHardwareJobTransaction({
        firestore: fsDb,
        order_id: 'ORD-PRESERVE',
        order_line_id: 'L1',
        customer_name: 'Client Prv',
      });
      const job2 = await hardwareService.createHardwareJobTransaction({
        firestore: fsDb,
        order_id: 'ORD-PRESERVE',
        order_line_id: 'L2',
        customer_name: 'Client Prv',
      });
      await hardwareService.recordIssueTransaction({
        firestore: fsDb,
        item_id: item.id,
        job_id: job1.id,
        quantity: 4,
      });
      await hardwareService.recordIssueTransaction({
        firestore: fsDb,
        item_id: item.id,
        job_id: job2.id,
        quantity: 2,
      });

      // 1. dashboard.view ONLY -> financial valuations, costs, and price trends strictly masked (null)
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_dash_only',
        email: 'dash@bhisez.com',
        emailVerified: true,
      });
      const dashOnly = await hardwareService.fetchHardwareDashboardProjection(fsDb);
      assert.equal(dashOnly.canViewFinancials, false);
      assert.equal(dashOnly.canViewPriceTrends, false);
      assert.equal(dashOnly.totalInventoryValue, null);
      assert.equal(dashOnly.todayPurchasesTaxable, null);
      assert.equal(dashOnly.todayIssuesCost, null);
      assert.equal(dashOnly.priceTrendHighlights.length, 0);
      assert.ok(dashOnly.recentMovements.length > 0);
      assert.equal(dashOnly.recentMovements[0].unit_cost, null);
      assert.equal(dashOnly.recentMovements[0].total_cost_excl_gst, null);
      await assert.rejects(() => hardwareService.fetchHardwarePriceTrendsReportProjection(fsDb), /PERMISSION_DENIED/);

      // 2. reports.view -> unlocks dashboard valuation + price trends WITHOUT ledger.view
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_reports',
        email: 'reports@bhisez.com',
        emailVerified: true,
      });
      const dashReports = await hardwareService.fetchHardwareDashboardProjection(fsDb);
      assert.equal(dashReports.canViewFinancials, true);
      assert.equal(dashReports.canViewPriceTrends, true);
      assert.ok((dashReports.totalInventoryValue ?? 0) > 0);
      const trends = await hardwareService.fetchHardwarePriceTrendsReportProjection(fsDb);
      assert.equal(trends.summaries.length, 1);
      assert.equal(trends.pointsByItemId[item.id]?.length, 1);
      await assert.rejects(() => hardwareService.fetchCompleteHardwareLedger(fsDb), /PERMISSION_DENIED/);

      // 3. jobs.view ONLY -> sees scoped job1 ledger entries ONLY, cannot read complete ledger
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_job_viewer',
        email: 'jobs@bhisez.com',
        emailVerified: true,
      });
      const job1Ledger = await hardwareService.fetchJobScopedLedgerEntries(job1.id, fsDb);
      assert.equal(job1Ledger.length, 1);
      assert.equal(job1Ledger[0].job_id, job1.id);
      await assert.rejects(() => hardwareService.fetchCompleteHardwareLedger(fsDb), /PERMISSION_DENIED/);

      // 4. Linked users directory strips email, phone, auth_uid, hourly_rate, notes, password_configured
      permService.setHardwareTestAuthSession(fsDb, {
        uid: 'uid_lucee',
        email: 'luceecode@gmail.com',
        emailVerified: true,
      });
      const dir = await permService.listHardwareLinkedUsersDirectory(fsDb);
      const dashEntry = dir.find((d) => d.id === 'user_dash_only') as unknown as Record<string, unknown>;
      assert.ok(dashEntry);
      assert.equal('email' in dashEntry, false);
      assert.equal('phone' in dashEntry, false);
      assert.equal('auth_uid' in dashEntry, false);
      assert.equal('hourly_rate' in dashEntry, false);
      assert.equal('notes' in dashEntry, false);
      assert.equal('password_configured' in dashEntry, false);

      // 5. Order lifecycle flagging helper & Wood MRP/legacy permissions remain preserved
      await hardwareService.flagLinkedHardwareJobsForOrderEventTransaction({
        firestore: fsDb,
        orderId: 'ORD-PRESERVE',
        reason: 'Order modified by Sales',
      });
      const flaggedJob = memDb.getRaw<HardwareJob>('mrp_hardware_jobs', job1.id)!;
      assert.equal(flaggedJob.review_required, true);

      assert.equal(legacyPerms.hasPermission('wood_tab_manager', 'wood_management'), true);
      assert.equal(legacyPerms.hasPermission('carpenter', 'my_orders'), true);
      assert.equal(legacyPerms.hasPermission('manager', 'orders'), true);
      const woodCheck = mrpHelpers.computeMRPOverviewStats(
        [{ id: 'h1', name: 'Lock', category: 'Locks', available_stock: 5, reserved_stock: 0, unit: 'pcs', low_threshold: 2, unit_cost: 100, supplier: 'A' }],
        [{ id: 'w1', name: 'Teak', category: 'Teak Wood', thickness: '25mm', grade: 'A', available_stock: 20, reserved_stock: 0, unit: 'cft', low_threshold: 5, unit_cost: 2000, supplier: 'B' }]
      );
      assert.equal(woodCheck.hwInventoryValue, 500);
      assert.equal(woodCheck.woodInventoryValue, 40000);
    });
  });
