/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import type {
  ActivityEvent,
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  HardwareLedgerTransaction,
  HardwarePurchaseBatch,
  Order,
} from './src/types';

// ============================================================================
// In-Memory Transactional Firestore + Auth Harness
// - Faithfully models optimistic concurrency retries, read-before-write phase
//   enforcement, multi-constraint queries, cursor pagination, and Timestamp.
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

  isEqual(other: MockTimestamp): boolean {
    return (
      other instanceof MockTimestamp &&
      this.seconds === other.seconds &&
      this.nanoseconds === other.nanoseconds
    );
  }
}

const SERVER_TIMESTAMP_SENTINEL = { __mockServerTimestamp: true };
const DELETE_FIELD_SENTINEL = { __mockDeleteField: true };

function isDeleteFieldSentinel(value: unknown): boolean {
  return (
    value === DELETE_FIELD_SENTINEL ||
    (typeof value === 'object' &&
      value !== null &&
      Boolean((value as Record<string, unknown>).__mockDeleteField))
  );
}

function cloneAndResolve<T>(value: T, resolveSentinels = false): T {
  if (value === null || value === undefined) return value;
  if (isDeleteFieldSentinel(value)) {
    return value;
  }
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

export class InMemoryFirestoreDb {
  private collections = new Map<string, Map<string, StoredDoc>>();
  private versions = new Map<string, number>();
  private autoSeq = 0;
  public transactionConflictRetries = 0;

  reset(): void {
    this.collections.clear();
    this.versions.clear();
    this.autoSeq = 0;
    this.transactionConflictRetries = 0;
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
    if (parts.length === 0) {
      throw new Error('Function doc() cannot be called with an empty path.');
    }
    if (parts.length % 2 === 1) {
      this.autoSeq += 1;
      parts.push(`auto_${this.autoSeq}`);
    }
    const id = parts[parts.length - 1];
    const collectionPath = parts.slice(0, -1).join('/');
    return {
      __kind: 'doc',
      firestore: this,
      path: parts.join('/'),
      collectionPath,
      id,
    };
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
    return {
      __kind: 'collection',
      firestore: this,
      path: parts.join('/'),
    };
  }

  readDocSync(ref: MockDocRef): { snap: MockDocSnapshot; version: number } {
    const col = this.collections.get(ref.collectionPath);
    const stored = col?.get(ref.id);
    const version = this.getVersion(ref.path);
    return {
      snap: new MockDocSnapshot(ref, stored ? stored.data : null),
      version,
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
    const applyPatch = (base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
      const out = { ...base };
      for (const [k, v] of Object.entries(patch)) {
        if (isDeleteFieldSentinel(v)) {
          delete out[k];
        } else {
          out[k] = v;
        }
      }
      return out;
    };

    if (op.type === 'update') {
      if (!existing) {
        throw new Error(`NOT_FOUND: No document to update at ${op.ref.path}`);
      }
      const next = applyPatch(cloneAndResolve(existing, false), cloneAndResolve(op.data || {}, true));
      col.set(op.ref.id, { data: next, version: nextVer });
      this.versions.set(op.ref.path, nextVer);
      return;
    }

    if (op.merge && existing) {
      const next = applyPatch(cloneAndResolve(existing, false), cloneAndResolve(op.data || {}, true));
      col.set(op.ref.id, { data: next, version: nextVer });
    } else {
      const fresh = applyPatch({}, cloneAndResolve(op.data || {}, true));
      col.set(op.ref.id, { data: fresh, version: nextVer });
    }
    this.versions.set(op.ref.path, nextVer);
  }

  queryDocs(target: MockCollectionRef | MockQueryRef): MockDocSnapshot[] {
    const collectionPath = target.__kind === 'query' ? target.collectionPath : target.path;
    const constraints = target.__kind === 'query' ? target.constraints : [];
    const col = this.collections.get(collectionPath);
    let rows = col
      ? Array.from(col.entries()).map(([id, stored]) => ({
          id,
          data: cloneAndResolve(stored.data, false),
        }))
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
      if (idx >= 0) {
        rows = rows.slice(idx + 1);
      }
    }

    const limitConstraint = constraints.find(
      (c): c is Extract<MockConstraint, { type: 'limit' }> => c.type === 'limit'
    );
    if (limitConstraint) {
      rows = rows.slice(0, limitConstraint.count);
    }

    return rows.map((r) => {
      const ref = this.doc(this, `${collectionPath}/${r.id}`);
      return new MockDocSnapshot(ref, r.data);
    });
  }

  async runTransaction<T>(
    updateFunction: (tx: {
      get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, data: Record<string, unknown>) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>
  ): Promise<T> {
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
            throw new Error(
              'Firestore transactions require all reads to be executed before all writes.'
            );
          }
          // Microtask yield ensures concurrent Promise.all transactions interleave read phases
          await Promise.resolve();
          const { snap, version } = this.readDocSync(ref);
          if (!readVersions.has(ref.path)) {
            readVersions.set(ref.path, version);
          }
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

      // Optimistic Concurrency Check
      let conflict = false;
      for (const [path, expectedVersion] of readVersions.entries()) {
        if (this.getVersion(path) !== expectedVersion) {
          conflict = true;
          break;
        }
      }

      if (conflict) {
        this.transactionConflictRetries += 1;
        if (attempt === maxAttempts) {
          throw new Error('ABORTED: Firestore transaction contention exceeded max retry attempts.');
        }
        continue;
      }

      for (const w of writes) {
        this.applyWriteOp(w);
      }
      return result;
    }

    throw new Error('ABORTED: Transaction failed unexpectedly.');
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
        for (const op of ops) {
          this.applyWriteOp(op);
        }
      },
    };
  }
}

const DEFAULT_DB = new InMemoryFirestoreDb();

const MOCK_AUTH_STATE: {
  currentUser: { uid: string; email: string; emailVerified: boolean } | null;
} = {
  currentUser: null,
};

const AUTH_SHIM = {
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

const FIRESTORE_SHIM = {
  Timestamp: MockTimestamp,
  initializeFirestore: () => DEFAULT_DB,
  getFirestore: () => DEFAULT_DB,
  persistentLocalCache: () => ({}),
  persistentMultipleTabManager: () => ({}),
  serverTimestamp: () => SERVER_TIMESTAMP_SENTINEL,
  deleteField: () => DELETE_FIELD_SENTINEL,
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
  query: (target: MockCollectionRef | MockQueryRef, ...constraints: MockConstraint[]): MockQueryRef => {
    const baseConstraints = target.__kind === 'query' ? target.constraints : [];
    const collectionPath = target.__kind === 'query' ? target.collectionPath : target.path;
    return {
      __kind: 'query',
      firestore: target.firestore,
      collectionPath,
      constraints: [...baseConstraints, ...constraints],
    };
  },
  where: (field: string, op: string, value: unknown): MockConstraint => ({
    type: 'where',
    field,
    op,
    value,
  }),
  orderBy: (field: string, dir: 'asc' | 'desc' = 'asc'): MockConstraint => ({
    type: 'orderBy',
    field,
    dir,
  }),
  limit: (count: number): MockConstraint => ({
    type: 'limit',
    count,
  }),
  startAfter: (snap: MockDocSnapshot): MockConstraint => ({
    type: 'startAfter',
    docId: snap.id,
  }),
  getDoc: async (ref: MockDocRef) => ref.firestore.readDocSync(ref).snap,
  getDocFromServer: async (ref: MockDocRef) => ref.firestore.readDocSync(ref).snap,
  getDocs: async (target: MockCollectionRef | MockQueryRef) => {
    const docs = target.firestore.queryDocs(target);
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (d: MockDocSnapshot) => void) => docs.forEach(cb),
    };
  },
  setDoc: async (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
    const batch = ref.firestore.writeBatch();
    batch.set(ref, data, opts);
    await batch.commit();
  },
  updateDoc: async (ref: MockDocRef, data: Record<string, unknown>) => {
    const batch = ref.firestore.writeBatch();
    batch.update(ref, data);
    await batch.commit();
  },
  deleteDoc: async (ref: MockDocRef) => {
    const batch = ref.firestore.writeBatch();
    batch.delete(ref);
    await batch.commit();
  },
  runTransaction: async <T>(
    fs: InMemoryFirestoreDb,
    fn: Parameters<InMemoryFirestoreDb['runTransaction']>[0]
  ): Promise<T> => (fs || DEFAULT_DB).runTransaction(fn) as Promise<T>,
  writeBatch: (fs: InMemoryFirestoreDb) => (fs || DEFAULT_DB).writeBatch(),
  onSnapshot: () => () => {},
};

const HOOK_KEY = '__STAGE5_FIRESTORE_HOOK_REGISTERED__';
const SHIM_KEY = '__STAGE5_FIRESTORE_SHIM__';
const AUTH_SHIM_KEY = '__STAGE5_AUTH_SHIM__';
(globalThis as Record<string, unknown>)[SHIM_KEY] = FIRESTORE_SHIM;
(globalThis as Record<string, unknown>)[AUTH_SHIM_KEY] = AUTH_SHIM;

if (!(globalThis as Record<string, unknown>)[HOOK_KEY]) {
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
          'export const deleteField = s.deleteField;',
          'export const runTransaction = s.runTransaction;',
          'export const writeBatch = s.writeBatch;',
          'export const onSnapshot = s.onSnapshot;',
        ].join('\\n');
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(exportsCode),
        };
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
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(authCode),
        };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
  (globalThis as Record<string, unknown>)[HOOK_KEY] = true;
}

// Modules loaded dynamically after ESM hook registration in before()
let hardwareService: typeof import('./src/db/hardwareService');
let hardwareAccounting: typeof import('./src/components/hardwareAccounting');
let uiBoundary: typeof import('./src/components/hardware/hardwareUIServiceBoundary');
let trashService: typeof import('./src/db/trashService');
let firebaseService: typeof import('./src/db/firebaseService');

const ADMIN_ACTOR = {
  id: 'user_lucee_gmail',
  name: 'Lucee Code Admin',
  email: 'luceecode@gmail.com',
  role: 'admin' as const,
  status: 'ACTIVE' as const,
  is_active: true,
  auth_uid: 'auth_owner_lucee',
};

const ADMIN_AUTH = {
  uid: 'auth_owner_lucee',
  email: 'luceecode@gmail.com',
  emailVerified: true,
};

const MANAGER_ACTOR = {
  id: 'user_yogesh_mgr',
  name: 'Yogesh Manager',
  email: 'yogesh@gmail.com',
  role: 'manager' as const,
  status: 'ACTIVE' as const,
  is_active: true,
  auth_uid: 'auth_manager_yogesh',
};

const MANAGER_AUTH = {
  uid: 'auth_manager_yogesh',
  email: 'yogesh@gmail.com',
  emailVerified: true,
};

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: overrides.id || 'ORD-5001',
    article_no: overrides.article_no || '08/12/SK/0501',
    customer_id: overrides.customer_id || 'CUST-501',
    category: overrides.category || 'Wardrobe',
    sub_category: overrides.sub_category || '3-Door Sliding Wardrobe',
    size: overrides.size || '84x72x24',
    custom_size: overrides.custom_size || '84x72x24',
    finish: overrides.finish || 'Matte PU',
    special_notes: overrides.special_notes || '',
    design_type: overrides.design_type || 'Custom',
    material: overrides.material || 'BWP Plywood',
    color_shade: overrides.color_shade || 'Natural Teak',
    no_of_units: overrides.no_of_units ?? 2,
    total_amount: overrides.total_amount ?? 148000,
    carpenter_id: overrides.carpenter_id || '',
    polish_person_id: overrides.polish_person_id || '',
    current_status: overrides.current_status || 'CNC Wood Carving',
    stage: overrides.stage || 'CNC Wood Carving',
    wood_schedule_status: overrides.wood_schedule_status || 'Approved',
    is_delayed: false,
    priority: 'normal',
    order_date: '2026-12-08',
    delivery_date: '2026-12-28',
    portal_token: 'tok',
    portal_token_expires: '2027-01-01',
    qr_token: 'qr',
    created_at: '2026-12-08T09:00:00.000Z',
    created_by: ADMIN_ACTOR.id,
    images: [],
    ...overrides,
  };
}

function assertActivityProofCompliance(dbInst: InMemoryFirestoreDb): void {
  const activities = dbInst.listRaw<ActivityEvent>('activityTimeline');
  assert.ok(activities.length > 0, 'Expected at least one activity log entry');
  for (const act of activities) {
    assert.equal(act.source, 'web_client');
    assert.equal(act.verificationStatus, 'RULE_BOUND_MUTATION');
    assert.ok(act.proof && act.proof.collection && act.proof.documentId, `Missing proof on activity ${act.id}`);
    if (act.module === 'mrp' && act.proof.collection === 'mrp_hardware') {
      assert.equal(
        act.entityId,
        act.proof.documentId,
        `Firestore rule requires entityId === proof.documentId for ${act.entityType}`
      );
      if (act.entityType === 'mrp_hardware') {
        assert.ok(
          act.action === 'CREATE' || act.action === 'UPDATE',
          `Expected CREATE or UPDATE on mrp_hardware item activity, got ${act.action}`
        );
      } else if (act.entityType !== 'mrp_hardware_migration') {
        assert.equal(act.action, 'UPDATE', `Expected action UPDATE on ${act.entityType}`);
      }
    }
  }
}

before(async () => {
  hardwareService = await import('./src/db/hardwareService');
  hardwareAccounting = await import('./src/components/hardwareAccounting');
  uiBoundary = await import('./src/components/hardware/hardwareUIServiceBoundary');
  trashService = await import('./src/db/trashService');
  firebaseService = await import('./src/db/firebaseService');
});

beforeEach(() => {
  DEFAULT_DB.reset();
  DEFAULT_DB.seed('userAuthMap', ADMIN_AUTH.uid, {
    auth_uid: ADMIN_AUTH.uid,
    userId: ADMIN_ACTOR.id,
    email: ADMIN_ACTOR.email,
    name: ADMIN_ACTOR.name,
    role: 'super_admin',
    status: 'ACTIVE',
  });
  DEFAULT_DB.seed('users', ADMIN_ACTOR.id, {
    ...ADMIN_ACTOR,
    role: 'super_admin',
    initials: 'LA',
  });
  DEFAULT_DB.seed('userAuthMap', MANAGER_AUTH.uid, {
    auth_uid: MANAGER_AUTH.uid,
    userId: MANAGER_ACTOR.id,
    email: MANAGER_ACTOR.email,
    name: MANAGER_ACTOR.name,
    role: 'manager',
    status: 'ACTIVE',
  });
  DEFAULT_DB.seed('users', MANAGER_ACTOR.id, {
    ...MANAGER_ACTOR,
    initials: 'YM',
  });
  DEFAULT_DB.seed('mrp_hardware_permissions', MANAGER_ACTOR.id, {
    user_id: MANAGER_ACTOR.id,
    status: 'ACTIVE',
    preset: 'custom',
    permissions: {
      'dashboard.view': true,
      'items.view': true,
      'issues.view': true,
      'issues.create': true,
      'issues.override_negative': false,
      'returns.view': true,
      'returns.create': true,
      'jobs.view': true,
    },
    version: 1,
    updated_at: '2026-12-08T09:00:00.000Z',
    updated_by: ADMIN_ACTOR.id,
    updated_by_auth_uid: ADMIN_AUTH.uid,
    updated_by_name: ADMIN_ACTOR.name,
    reason: 'Stage 5 integration manager setup',
  });
  MOCK_AUTH_STATE.currentUser = ADMIN_AUTH;
});

describe('Stage 5 Integration 1: Purchase-to-Stock, Suppliers, Metadata & Atomic Multi-Line Invoices', () => {
  it('supports supplier creation, item creation, metadata updates + clearing default supplier, single & atomic multi-line purchases excl. GST WMA', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;

    const supRes = await hardwareService.upsertHardwareSupplierTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      name: 'Hettich India Pvt Ltd',
      gst_number: '27AABCH4210F1Z9',
      phone: '9820144210',
      contact_person: 'Suresh Kulkarni',
    });
    assert.equal(supRes.name, 'Hettich India Pvt Ltd');

    const itemRes = await hardwareService.createHardwareItemTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      name: 'Soft-Close Concealed Hinge 110',
      category: 'Hinges',
      item_code: '  hw hng 110 ',
      unit: 'pcs',
      low_threshold: 25,
      opening_stock: 100,
      opening_unit_cost: 120,
      default_supplier_id: supRes.id,
      supplier: supRes.name,
    });
    assert.equal(itemRes.item.item_code_normalized, 'HW-HNG-110');
    assert.equal(itemRes.item.available_stock, 100);
    assert.equal(itemRes.item.avg_unit_cost, 120);
    assert.equal(itemRes.item.stock_value, 12000);
    assert.equal(itemRes.item.ledger_sequence, 1);

    // Update metadata & explicitly clear default_supplier_id (null -> deleted field)
    const metaUpd = await hardwareService.updateHardwareItemMetadataTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: itemRes.item.id,
      default_supplier_id: null,
      supplier: 'Local Hardware Vendor',
      low_threshold: 30,
    });
    assert.equal(metaUpd.supplier, 'Local Hardware Vendor');
    assert.equal(metaUpd.default_supplier_id, undefined);
    assert.equal(metaUpd.low_threshold, 30);

    // Zero-cost item should preserve unit cost 0 on zero-rate purchase (no `||` fallback bug)
    const zeroItem = await hardwareService.createHardwareItemTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      name: 'Wooden Dowel Pin 8mm',
      category: 'Fasteners',
      item_code: 'HW-DWL-008',
      unit: 'pcs',
      low_threshold: 50,
      opening_stock: 0,
      opening_unit_cost: 0,
      supplier: supRes.name,
    });
    const zeroPur = await hardwareService.recordPurchaseTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: zeroItem.item.id,
      quantity: 200,
      unit_rate_excl_gst: 0,
      gst_percent: 0,
      supplier_id: supRes.id,
      supplier_name: supRes.name,
      invoice_no: 'INV-ZERO-01',
    });
    assert.equal(zeroPur.item.latest_unit_cost, 0);
    assert.equal(zeroPur.item.avg_unit_cost, 0);
    assert.equal(zeroPur.item.available_stock, 200);

    // Single-line purchase excludes GST from WMA: (100 * 120 + 100 * 150) / 200 = 135
    const singlePur = await hardwareService.recordPurchaseTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: itemRes.item.id,
      quantity: 100,
      unit_rate_excl_gst: 150,
      gst_percent: 18,
      supplier_id: supRes.id,
      supplier_name: supRes.name,
      invoice_no: 'INV-HET-101',
    });
    assert.equal(singlePur.ledgerTx.gst_amount, 2700);
    assert.equal(singlePur.ledgerTx.total_cost_excl_gst, 15000);
    assert.equal(singlePur.ledgerTx.total_incl_gst, 17700);
    assert.equal(singlePur.item.avg_unit_cost, 135);
    assert.equal(singlePur.item.stock_value, 27000);
    assert.equal(singlePur.item.ledger_sequence, 2);

    // Create second item for multi-line invoice batch
    const channelItem = await hardwareService.createHardwareItemTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      name: '18" Telescopic Channel',
      category: 'Drawer Channels',
      item_code: 'HW-CHN-18',
      unit: 'pairs',
      low_threshold: 15,
      opening_stock: 20,
      opening_unit_cost: 400,
      supplier: supRes.name,
    });

    // Reject entire multi-line invoice atomically if any line is invalid (0 partial writes!)
    await assert.rejects(
      () =>
        uiBoundary.recordMultiLinePurchaseInvoiceBoundary({
          actor: ADMIN_ACTOR,
          supplier_id: supRes.id,
          supplier_name: supRes.name,
          invoice_no: 'INV-BAD-999',
          transaction_date: '2026-12-08',
          lines: [
            { item_id: itemRes.item.id, quantity: 50, unit_rate_excl_gst: 160, gst_percent: 18 },
            { item_id: channelItem.item.id, quantity: 0, unit_rate_excl_gst: 450, gst_percent: 18 },
          ],
        }),
      /INVALID_PURCHASE_QTY|INVALID_QUANTITY/
    );
    assert.equal(DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', itemRes.item.id)?.available_stock, 200);
    assert.equal(DEFAULT_DB.listRaw('mrp_hardware_purchase_batches').length, 0);

    // Commit valid atomic multi-line invoice batch through UI boundary
    const batchResult = await uiBoundary.recordMultiLinePurchaseInvoiceBoundary({
      actor: ADMIN_ACTOR,
      supplier_id: supRes.id,
      supplier_name: supRes.name,
      invoice_no: 'INV-BATCH-202',
      transaction_date: '2026-12-08',
      lines: [
        { item_id: itemRes.item.id, quantity: 50, unit_rate_excl_gst: 165, gst_percent: 18 },
        { item_id: channelItem.item.id, quantity: 30, unit_rate_excl_gst: 500, gst_percent: 18 },
      ],
    });
    assert.equal(batchResult.postedTxIds.length, 2);
    assert.equal(batchResult.isMultiLineNonAtomicFallback, false);

    const savedBatch = DEFAULT_DB.getRaw<HardwarePurchaseBatch>(
      'mrp_hardware_purchase_batches',
      batchResult.invoice_batch_id
    )!;
    assert.equal(savedBatch.status, 'Posted');
    assert.equal(savedBatch.taxable_total, 50 * 165 + 30 * 500);
    assert.equal(savedBatch.gst_total, 50 * 165 * 0.18 + 30 * 500 * 0.18);

    // Verify hinge WMA: (27000 + 8250) / 250 = 141
    const hingeAfterBatch = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', itemRes.item.id)!;
    assert.equal(hingeAfterBatch.available_stock, 250);
    assert.equal(hingeAfterBatch.avg_unit_cost, 141);
    assert.equal(hingeAfterBatch.ledger_sequence, 3);

    // Verify channel WMA: (20 * 400 + 30 * 500) / 50 = 460
    const chAfterBatch = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', channelItem.item.id)!;
    assert.equal(chAfterBatch.available_stock, 50);
    assert.equal(chAfterBatch.avg_unit_cost, 460);
    assert.equal(chAfterBatch.ledger_sequence, 2);

    assertActivityProofCompliance(DEFAULT_DB);
  });
});

describe('Stage 5 Integration 2 & 3: Hardware Jobs, Issues, Overrides & Locked-Cost Returns', () => {
  it('enforces multi-line jobs per order, locked issue cost, Manager shortage block, Admin override recovery, and partial/multiple returns', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;
    const order = makeOrder({ id: 'ORD-6001', article_no: '08/12/SK/0601', total_amount: 240000 });
    DEFAULT_DB.seed('orders', order.id, order as unknown as Record<string, unknown>);

    const itemCreated = await hardwareService.createHardwareItemTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      name: 'Hydraulic Lift 120N',
      category: 'Hydraulic Lifts',
      item_code: 'HW-HYD-120',
      unit: 'pairs',
      low_threshold: 5,
      opening_stock: 10,
      opening_unit_cost: 600,
      supplier: 'Hettich India Pvt Ltd',
    });
    const itemId = itemCreated.item.id;

    // Create 2 independent Hardware Jobs for 2 product lines under the SAME Order
    const job1 = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: order.id,
      order_line_id: 'LINE-WARDROBE-MAIN',
      product_name: '3-Door Sliding Wardrobe (Main)',
      customer_name: 'Studio Kraft',
      selling_price_override: 148000,
    });
    const job2 = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: order.id,
      order_line_id: 'LINE-LOFT-UNIT',
      product_name: 'Loft Overhead Unit',
      customer_name: 'Studio Kraft',
    });
    assert.equal(job1.id, 'hwjob_ORD-6001__LINE-WARDROBE-MAIN');
    assert.equal(job2.id, 'hwjob_ORD-6001__LINE-LOFT-UNIT');
    assert.equal(job1.job_number, 'J-001');
    assert.equal(job2.job_number, 'J-002');
    assert.equal(job2.selling_price, 240000);
    assert.equal(job2.selling_price_source, 'order_total_amount');

    // Duplicate same-order same-line job must fail
    await assert.rejects(
      () =>
        uiBoundary.createHardwareJobBoundary({
          actor: ADMIN_ACTOR,
          order_id: order.id,
          order_line_id: 'LINE-WARDROBE-MAIN',
          customer_name: 'Studio Kraft',
        }),
      /DUPLICATE_HARDWARE_JOB/
    );

    // Duplicate order candidate detection surfaces sibling line & exact line matches cleanly
    const dupMatches = uiBoundary.detectDuplicateOrderCandidatesBoundary(
      order,
      [job1, job2],
      'LINE-WARDROBE-MAIN'
    );
    assert.equal(dupMatches.length, 2);
    assert.ok(dupMatches.some((m) => m.matchType === 'EXACT_ORDER_LINE'));
    assert.ok(dupMatches.some((m) => m.matchType === 'SAME_ORDER_DIFFERENT_LINE'));

    // Issue #1 (6 pairs @ locked WMA 600 = 3600) -> stock becomes 4
    MOCK_AUTH_STATE.currentUser = MANAGER_AUTH;
    const issue1 = await hardwareService.recordIssueTransaction({
      actor: MANAGER_ACTOR,
      firestore: db,
      item_id: itemId,
      job_id: job1.id,
      quantity: 6,
    });
    assert.equal(issue1.item.available_stock, 4);
    assert.equal(issue1.ledgerTx.unit_cost, 600);
    assert.equal(issue1.allocation.remaining_returnable_quantity, 6);

    // Manager without issues.override_negative is blocked from issuing more than stock (even when passing override_reason)
    await assert.rejects(
      () =>
        hardwareService.recordIssueTransaction({
          actor: MANAGER_ACTOR,
          firestore: db,
          item_id: itemId,
          job_id: job1.id,
          quantity: 6,
          override_reason: 'Trying to override without capability',
        }),
      /PERMISSION_DENIED|INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED/
    );
    await assert.rejects(
      () =>
        hardwareService.recordIssueTransaction({
          actor: MANAGER_ACTOR,
          firestore: db,
          item_id: itemId,
          job_id: job1.id,
          quantity: 6,
        }),
      /INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED/
    );

    // Admin cannot override without valid reason
    MOCK_AUTH_STATE.currentUser = ADMIN_AUTH;
    await assert.rejects(
      () =>
        hardwareService.recordIssueTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          item_id: itemId,
          job_id: job1.id,
          quantity: 6,
          override_reason: 'ok',
        }),
      /OVERRIDE_REASON_REQUIRED/
    );

    // Admin override issue #2 (6 pairs -> stock becomes -2)
    const issue2 = await hardwareService.recordIssueTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: itemId,
      job_id: job1.id,
      quantity: 6,
      override_reason: 'Urgent fitting; replenishment arriving same evening',
    });
    assert.equal(issue2.item.available_stock, -2);
    assert.equal(issue2.item.stock_value, 0);
    assert.equal(issue2.ledgerTx.negative_stock_override, true);
    assert.equal(issue2.job?.issued_qty_total, 12);
    assert.equal(issue2.job?.issued_cost_total, 7200);

    // Subsequent purchase recovers deficit (-2 + 12 = +10) @ ₹700/pair -> stock value = 10 * 700 = 7000, WMA = 700!
    const recoveryPur = await hardwareService.recordPurchaseTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: itemId,
      quantity: 12,
      unit_rate_excl_gst: 700,
      gst_percent: 18,
      invoice_no: 'INV-REC-01',
    });
    assert.equal(recoveryPur.item.available_stock, 10);
    assert.equal(recoveryPur.item.avg_unit_cost, 700);
    assert.equal(recoveryPur.item.stock_value, 7000);

    // Partial & Multiple Returns against Issue #1 MUST credit at ORIGINAL LOCKED ISSUE COST (₹600), NOT ₹700!
    await assert.rejects(
      () =>
        uiBoundary.recordReturnWithReasonBoundary({
          actor: ADMIN_ACTOR,
          original_issue_tx_id: issue1.ledgerTx.id,
          quantity: 2,
          reason: '  ',
        }),
      /RETURN_REASON_REQUIRED/
    );

    MOCK_AUTH_STATE.currentUser = MANAGER_AUTH;
    const ret1 = await uiBoundary.recordReturnWithReasonBoundary({
      actor: MANAGER_ACTOR,
      original_issue_tx_id: issue1.ledgerTx.id,
      quantity: 2,
      reason: 'Excess issued to shop floor',
    });
    assert.equal(ret1.ledgerTx.unit_cost, 600);
    assert.equal(ret1.ledgerTx.total_cost_excl_gst, 1200);
    assert.equal(ret1.allocation.returned_quantity, 2);
    assert.equal(ret1.allocation.remaining_returnable_quantity, 4);
    assert.equal(ret1.job?.net_hardware_cost, 6000);

    const ret2 = await uiBoundary.recordReturnWithReasonBoundary({
      actor: MANAGER_ACTOR,
      original_issue_tx_id: issue1.ledgerTx.id,
      quantity: 3,
      reason: 'Specification / design revision',
    });
    assert.equal(ret2.ledgerTx.unit_cost, 600);
    assert.equal(ret2.allocation.returned_quantity, 5);
    assert.equal(ret2.allocation.remaining_returnable_quantity, 1);
    assert.equal(ret2.job?.net_qty_total, 7);
    assert.equal(ret2.job?.net_hardware_cost, 4200);

    // Over-return (> remaining 1) rejected
    await assert.rejects(
      () =>
        uiBoundary.recordReturnWithReasonBoundary({
          actor: MANAGER_ACTOR,
          original_issue_tx_id: issue1.ledgerTx.id,
          quantity: 2,
          reason: 'Excess issued to shop floor',
        }),
      /OVER_RETURN_REJECTED/
    );

    assertActivityProofCompliance(DEFAULT_DB);
  });
});

describe('Stage 5 Integration 4: Hardware Job Completion Lock & OrderFlow Modification/Trash Propagation', () => {
  it('blocks mutations on Completed jobs until Admin reopens with reason, and sets review_required=true on material order edit/trash/delete', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;
    const order = makeOrder({
      id: 'ORD-7001',
      article_no: '08/12/SK/0701',
      no_of_units: 1,
      total_amount: 95000,
    });
    DEFAULT_DB.seed('orders', order.id, order as unknown as Record<string, unknown>);

    const item = (
      await hardwareService.createHardwareItemTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        name: 'Wardrobe Lock',
        category: 'Locks',
        item_code: 'HW-LCK-01',
        unit: 'pcs',
        low_threshold: 5,
        opening_stock: 20,
        opening_unit_cost: 250,
        supplier: 'Ebco Systems',
      })
    ).item;

    const job = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: order.id,
      order_line_id: 'LINE-1',
      customer_name: 'Studio Kraft',
    });

    const issueRes = await hardwareService.recordIssueTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: item.id,
      job_id: job.id,
      quantity: 4,
    });

    // Mark job Completed -> issue, return, and ledger reversal MUST fail
    const completedJob = await hardwareService.updateHardwareJobStatusTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      job_id: job.id,
      next_status: 'Completed',
    });
    assert.equal(completedJob.status, 'Completed');

    await assert.rejects(
      () =>
        hardwareService.recordIssueTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          item_id: item.id,
          job_id: job.id,
          quantity: 1,
        }),
      /JOB_ALREADY_COMPLETED/
    );
    await assert.rejects(
      () =>
        hardwareService.recordReturnTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          original_issue_tx_id: issueRes.ledgerTx.id,
          quantity: 1,
          reason: 'Excess issued to shop floor',
        }),
      /JOB_ALREADY_COMPLETED/
    );
    await assert.rejects(
      () =>
        hardwareService.reverseLedgerTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          original_tx_id: issueRes.ledgerTx.id,
          reversal_reason: 'Mistake on closed job',
        }),
      /JOB_ALREADY_COMPLETED/
    );

    // Reopening requires audit reason
    await assert.rejects(
      () =>
        hardwareService.updateHardwareJobStatusTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          job_id: job.id,
          next_status: 'Active',
        }),
      /REOPEN_REASON_REQUIRED/
    );

    const reopenedJob = await hardwareService.updateHardwareJobStatusTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      job_id: job.id,
      next_status: 'Active',
      reason: 'Customer added extra internal drawer',
    });
    assert.equal(reopenedJob.status, 'Active');
    assert.equal(reopenedJob.reopen_reason, 'Customer added extra internal drawer');

    // Non-material stage change via saveOrderToFirebase must NOT trigger review_required
    await firebaseService.saveOrderToFirebase({
      ...order,
      current_status: 'CNC Wood Carving',
      stage: 'CNC Wood Carving',
    });
    assert.equal(DEFAULT_DB.getRaw<HardwareJob>('mrp_hardware_jobs', job.id)?.review_required, false);

    // Material modification (quantity & price change) MUST set review_required=true while preserving snapshot & ledger
    await firebaseService.saveOrderToFirebase({
      ...order,
      no_of_units: 3,
      total_amount: 210000,
    });
    const flaggedAfterEdit = DEFAULT_DB.getRaw<HardwareJob>('mrp_hardware_jobs', job.id)!;
    assert.equal(flaggedAfterEdit.review_required, true);
    assert.match(String(flaggedAfterEdit.review_reason), /no_of_units/);
    assert.match(String(flaggedAfterEdit.review_reason), /total_amount/);
    assert.equal(flaggedAfterEdit.selling_price, 95000);
    assert.equal(flaggedAfterEdit.issued_qty_total, 4);
    assert.equal(flaggedAfterEdit.net_hardware_cost, 1000);

    // Trash archival flags linked hardware job
    const orderTrash = makeOrder({ id: 'ORD-7002', article_no: '08/12/SK/0702' });
    DEFAULT_DB.seed('orders', orderTrash.id, orderTrash as unknown as Record<string, unknown>);
    const jobTrash = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: orderTrash.id,
      order_line_id: 'LINE-1',
      customer_name: 'Studio Kraft',
    });
    assert.equal(jobTrash.review_required, false);

    await trashService.moveToTrash({
      actor: ADMIN_ACTOR,
      authOverride: ADMIN_AUTH,
      module: 'orders',
      entityType: 'order',
      originalId: orderTrash.id,
      firestore: db,
    });
    const flaggedAfterTrash = DEFAULT_DB.getRaw<HardwareJob>('mrp_hardware_jobs', jobTrash.id)!;
    assert.equal(flaggedAfterTrash.review_required, true);
    assert.match(String(flaggedAfterTrash.review_reason), /Recently Deleted/i);
    assert.equal(DEFAULT_DB.getRaw('orders', orderTrash.id), null);

    // Legacy deleteOrderFromFirebase path (no auth/actor) also flags linked hardware job
    const orderLegacyDel = makeOrder({ id: 'ORD-7003', article_no: '08/12/SK/0703' });
    DEFAULT_DB.seed('orders', orderLegacyDel.id, orderLegacyDel as unknown as Record<string, unknown>);
    const jobLegacyDel = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: orderLegacyDel.id,
      order_line_id: 'LINE-1',
      customer_name: 'Studio Kraft',
    });
    MOCK_AUTH_STATE.currentUser = null;
    await firebaseService.deleteOrderFromFirebase(orderLegacyDel.id);
    const flaggedAfterLegacyDel = DEFAULT_DB.getRaw<HardwareJob>('mrp_hardware_jobs', jobLegacyDel.id)!;
    assert.equal(flaggedAfterLegacyDel.review_required, true);
    assert.match(String(flaggedAfterLegacyDel.review_reason), /deleted/i);
  });
});

describe('Stage 5 Integration 5: Ledger Parity, Reversal Ordering, Partial-to-Full Batch Reversal & Pagination', () => {
  it('enforces RETURN-before-ISSUE reversal order, partial-then-remaining invoice batch reversal, zero-discrepancy reconciliation, and multi-page ledger fetch', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;
    const itemA = (
      await hardwareService.createHardwareItemTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        name: 'Channel 20"',
        category: 'Drawer Channels',
        item_code: 'HW-CHN-20',
        unit: 'pairs',
        low_threshold: 5,
        opening_stock: 10,
        opening_unit_cost: 300,
        supplier: 'Ebco Systems',
      })
    ).item;
    const itemB = (
      await hardwareService.createHardwareItemTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        name: 'Brass Handle 160mm',
        category: 'Handles',
        item_code: 'HW-HND-160',
        unit: 'pcs',
        low_threshold: 10,
        opening_stock: 20,
        opening_unit_cost: 180,
        supplier: 'Ebco Systems',
      })
    ).item;

    const batchRes = await uiBoundary.recordMultiLinePurchaseInvoiceBoundary({
      actor: ADMIN_ACTOR,
      supplier_name: 'Ebco Systems',
      invoice_no: 'INV-PART-1',
      transaction_date: '2026-12-08',
      lines: [
        { item_id: itemA.id, quantity: 10, unit_rate_excl_gst: 340, gst_percent: 18 },
        { item_id: itemB.id, quantity: 20, unit_rate_excl_gst: 200, gst_percent: 18 },
      ],
    });
    const txAId = batchRes.postedTxIds[0];
    const txBId = batchRes.postedTxIds[1];

    // Reverse ONLY txA individually -> batch must become 'Partially Reversed'
    await hardwareService.reverseLedgerTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      original_tx_id: txAId,
      reversal_reason: 'Item A damaged in transit',
    });
    const midBatch = DEFAULT_DB.getRaw<HardwarePurchaseBatch>(
      'mrp_hardware_purchase_batches',
      batchRes.invoice_batch_id
    )!;
    assert.equal(midBatch.status, 'Partially Reversed');
    assert.deepEqual(midBatch.reversed_tx_ids, [hardwareAccounting.buildReversalTxId(txAId)]);

    // Now reverse remaining batch lines via reversePurchaseInvoiceBatchBoundary -> reverses ONLY txB and marks batch 'Reversed'
    const batchRevRes = await uiBoundary.reversePurchaseInvoiceBatchBoundary({
      actor: ADMIN_ACTOR,
      batch_id: batchRes.invoice_batch_id,
      reversal_reason: 'Complete remaining credit note',
    });
    assert.equal(batchRevRes.reversalTxs.length, 1);
    assert.equal(batchRevRes.reversalTxs[0].reversed_tx_id, txBId);
    assert.equal(batchRevRes.batch.status, 'Reversed');
    assert.equal(batchRevRes.batch.reversed_tx_ids?.length, 2);

    // Calling batch reversal again MUST fail with DUPLICATE_INVOICE_REVERSAL
    await assert.rejects(
      () =>
        uiBoundary.reversePurchaseInvoiceBatchBoundary({
          actor: ADMIN_ACTOR,
          batch_id: batchRes.invoice_batch_id,
          reversal_reason: 'Duplicate attempt',
        }),
      /DUPLICATE_INVOICE_REVERSAL/
    );

    // Reversal ordering guard: ISSUE with RETURN cannot reverse ISSUE until RETURN is reversed first
    const order = makeOrder({ id: 'ORD-8001' });
    DEFAULT_DB.seed('orders', order.id, order as unknown as Record<string, unknown>);
    const job = await uiBoundary.createHardwareJobBoundary({
      actor: ADMIN_ACTOR,
      order_id: order.id,
      order_line_id: 'LINE-1',
      customer_name: 'Studio Kraft',
    });
    const issue = await hardwareService.recordIssueTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: itemA.id,
      job_id: job.id,
      quantity: 5,
    });
    const ret = await hardwareService.recordReturnTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      original_issue_tx_id: issue.ledgerTx.id,
      quantity: 2,
      reason: 'Excess issued to shop floor',
    });

    await assert.rejects(
      () =>
        hardwareService.reverseLedgerTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          original_tx_id: issue.ledgerTx.id,
          reversal_reason: 'Should fail before return reversal',
        }),
      /ISSUE_HAS_RETURNS_MUST_REVERSE_RETURNS_FIRST/
    );

    // Reverse RETURN first, then reverse ISSUE -> job net qty & cost cleanly return to 0!
    await hardwareService.reverseLedgerTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      original_tx_id: ret.ledgerTx.id,
      reversal_reason: 'Undo return entry',
    });
    await hardwareService.reverseLedgerTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      original_tx_id: issue.ledgerTx.id,
      reversal_reason: 'Undo issue entry',
    });

    // Zero-discrepancy ledger reconciliation on both items and job
    const allLedger = DEFAULT_DB.listRaw<HardwareLedgerTransaction>('mrp_hardware_ledger');
    const latestA = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', itemA.id)!;
    const latestB = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', itemB.id)!;
    const latestJob = DEFAULT_DB.getRaw<HardwareJob>('mrp_hardware_jobs', job.id)!;
    assert.equal(latestA.available_stock, 10);
    assert.equal(latestA.avg_unit_cost, 300);
    assert.equal(latestB.available_stock, 20);
    assert.equal(latestJob.net_qty_total, 0);
    assert.equal(latestJob.net_hardware_cost, 0);

    const recA = hardwareAccounting.reconcileItemFromLedger(latestA, allLedger);
    const recB = hardwareAccounting.reconcileItemFromLedger(latestB, allLedger);
    const recJob = hardwareAccounting.reconcileJobFromLedger(latestJob, allLedger);
    assert.equal(recA.has_discrepancy, false);
    assert.equal(recB.has_discrepancy, false);
    assert.equal(recJob.has_discrepancy, false);

    // Verify strictly monotonic ledger sequences with zero duplicates on itemA
    const itemASeqs = allLedger
      .filter((t) => t.item_id === itemA.id)
      .map((t) => t.ledger_sequence)
      .sort((a, b) => a - b);
    assert.deepEqual(itemASeqs, [1, 2, 3, 4, 5, 6, 7]);

    // Seed >50 ledger docs to exercise multi-page cursor pagination in fetchCompleteHardwareLedger
    for (let i = 0; i < 55; i++) {
      DEFAULT_DB.seed('mrp_hardware_ledger', `tx_page_${String(i).padStart(3, '0')}`, {
        item_id: itemB.id,
        item_name: itemB.name,
        tx_type: 'ADJUSTMENT',
        ledger_sequence: 100 + i,
        transaction_date: '2026-12-08',
        quantity: 0,
        signed_quantity: 0,
        unit_cost: 180,
        total_cost_excl_gst: 0,
        stock_before: 20,
        stock_after: 20,
        avg_cost_before: 180,
        avg_cost_after: 180,
        stock_value_before: 3600,
        stock_value_after: 3600,
        created_at: `2026-12-08T10:${String(i).padStart(2, '0')}:00.000Z`,
        created_by: ADMIN_ACTOR.id,
        created_by_role: 'admin',
      });
    }
    const fetchedAll = await hardwareService.fetchCompleteHardwareLedger(db, 50);
    assert.equal(fetchedAll.length, allLedger.length + 55);
  });
});

describe('Stage 5 Integration 6: Concurrent Transaction Contention & Race Protection', () => {
  it('serializes simultaneous issues, purchases, job creations, and returns cleanly without lost updates or negative leakage', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;
    const item = (
      await hardwareService.createHardwareItemTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        name: 'Heavy Corner Connector',
        category: 'Brackets',
        item_code: 'HW-BRK-HVY',
        unit: 'sets',
        low_threshold: 2,
        opening_stock: 10,
        opening_unit_cost: 400,
        supplier: 'Hettich India Pvt Ltd',
      })
    ).item;

    const order = makeOrder({ id: 'ORD-9001' });
    DEFAULT_DB.seed('orders', order.id, order as unknown as Record<string, unknown>);

    // 1. Concurrent same-order different-line + duplicate-same-line job creation race
    const jobRaces = await Promise.allSettled([
      uiBoundary.createHardwareJobBoundary({
        actor: ADMIN_ACTOR,
        order_id: order.id,
        order_line_id: 'LINE-ALPHA',
        customer_name: 'Studio Kraft',
      }),
      uiBoundary.createHardwareJobBoundary({
        actor: ADMIN_ACTOR,
        order_id: order.id,
        order_line_id: 'LINE-ALPHA',
        customer_name: 'Studio Kraft',
      }),
      uiBoundary.createHardwareJobBoundary({
        actor: ADMIN_ACTOR,
        order_id: order.id,
        order_line_id: 'LINE-BETA',
        customer_name: 'Studio Kraft',
      }),
    ]);

    const jobFulfilled = jobRaces
      .filter((r): r is PromiseFulfilledResult<HardwareJob> => r.status === 'fulfilled')
      .map((r) => r.value);
    const jobRejected = jobRaces.filter((r) => r.status === 'rejected');
    assert.equal(jobFulfilled.length, 2);
    assert.equal(jobRejected.length, 1);
    assert.notEqual(jobFulfilled[0].job_number, jobFulfilled[1].job_number);

    const jobAlpha = jobFulfilled.find((j) => j.order_line_id === 'LINE-ALPHA')!;
    const jobBeta = jobFulfilled.find((j) => j.order_line_id === 'LINE-BETA')!;

    // 2. Two simultaneous issues of 7 sets each against 10 sets in stock -> exact 1 succeeds, 1 fails INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED
    MOCK_AUTH_STATE.currentUser = MANAGER_AUTH;
    const issueRaces = await Promise.allSettled([
      hardwareService.recordIssueTransaction({
        actor: MANAGER_ACTOR,
        firestore: db,
        item_id: item.id,
        job_id: jobAlpha.id,
        quantity: 7,
      }),
      hardwareService.recordIssueTransaction({
        actor: MANAGER_ACTOR,
        firestore: db,
        item_id: item.id,
        job_id: jobBeta.id,
        quantity: 7,
      }),
    ]);
    const issueSucceeded = issueRaces.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof hardwareService.recordIssueTransaction>>> =>
        r.status === 'fulfilled'
    );
    const issueFailed = issueRaces.filter((r) => r.status === 'rejected');
    assert.equal(issueSucceeded.length, 1);
    assert.equal(issueFailed.length, 1);
    assert.equal(DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', item.id)!.available_stock, 3);
    assert.ok(DEFAULT_DB.transactionConflictRetries > 0, 'Expected optimistic retry on concurrent contention');

    // 3. Simultaneous purchase (+10 @ 500) + issue (-2) on same item -> neither lost, strictly sequential ledger_sequence
    MOCK_AUTH_STATE.currentUser = ADMIN_AUTH;
    const winningAlloc = issueSucceeded[0].value.allocation;
    const purAndIssue = await Promise.all([
      hardwareService.recordPurchaseTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        item_id: item.id,
        quantity: 10,
        unit_rate_excl_gst: 500,
        gst_percent: 18,
      }),
      hardwareService.recordIssueTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        item_id: item.id,
        job_id: jobBeta.id,
        quantity: 2,
      }),
    ]);
    assert.equal(purAndIssue.length, 2);
    const finalItemAfterRace = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', item.id)!;
    assert.equal(finalItemAfterRace.available_stock, 11);

    // 4. Simultaneous returns on winningAlloc (issued=7): two parallel returns of 5 -> exact 1 succeeds, 1 fails RETURN_EXCEEDS_REMAINING
    const returnRaces = await Promise.allSettled([
      hardwareService.recordReturnTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        original_issue_tx_id: winningAlloc.issue_tx_id,
        quantity: 5,
        reason: 'Excess issued to shop floor',
      }),
      hardwareService.recordReturnTransaction({
        actor: ADMIN_ACTOR,
        firestore: db,
        original_issue_tx_id: winningAlloc.issue_tx_id,
        quantity: 5,
        reason: 'Excess issued to shop floor',
      }),
    ]);
    assert.equal(returnRaces.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(returnRaces.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(
      DEFAULT_DB.getRaw<HardwareIssueAllocation>('mrp_hardware_issue_allocations', winningAlloc.id)!
        .remaining_returnable_quantity,
      2
    );

    const allLedger = DEFAULT_DB.listRaw<HardwareLedgerTransaction>('mrp_hardware_ledger').filter(
      (t) => t.item_id === item.id
    );
    const rec = hardwareAccounting.reconcileItemFromLedger(
      DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', item.id)!,
      allLedger
    );
    assert.equal(rec.has_discrepancy, false);
  });
});

describe('Stage 5 Integration 7: Idempotent Legacy Migration & Soft Archive Integrity', () => {
  it('migrates legacy items once idempotently and soft-archives ledger-referenced items while releasing SKU reservations', async () => {
    const db = DEFAULT_DB as unknown as import('firebase/firestore').Firestore;
    const legacyItem = {
      id: 'legacy_1',
      name: 'Legacy Hinge 90',
      category: 'Hinges' as const,
      item_code: 'leg 90',
      unit: 'pcs',
      available_stock: 40,
      reserved_stock: 5,
      low_threshold: 10,
      unit_cost: 95,
      supplier: 'Old Vendor',
    };
    DEFAULT_DB.seed('mrp_hardware', 'legacy_1', legacyItem);

    const firstMig = await hardwareService.migrateLegacyHardwareItemsTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      items: [legacyItem],
    });
    assert.deepEqual(firstMig.migratedIds, ['legacy_1']);
    assert.deepEqual(firstMig.skippedIds, []);

    // Repeat migration is idempotent (0 newly migrated)
    const secondMig = await hardwareService.migrateLegacyHardwareItemsTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      items: [legacyItem],
    });
    assert.deepEqual(secondMig.migratedIds, []);
    assert.deepEqual(secondMig.skippedIds, ['legacy_1']);

    const migratedItem = DEFAULT_DB.getRaw<HardwareItemV2>('mrp_hardware', 'legacy_1')!;
    assert.equal(migratedItem.item_code_normalized, 'LEG-90');
    assert.equal(migratedItem.avg_unit_cost, 95);
    assert.equal(migratedItem.stock_value, 3800);
    assert.equal(migratedItem.reserved_stock, 5);
    assert.equal(migratedItem.ledger_sequence, 1);

    // Soft-archive keeps item & ledger intact and deactivates SKU reservation
    const archived = await hardwareService.archiveHardwareItemTransaction({
      actor: ADMIN_ACTOR,
      firestore: db,
      item_id: 'legacy_1',
      reason: 'Discontinued legacy model',
      release_sku: true,
    });
    assert.equal(archived.is_archived, true);
    assert.ok(DEFAULT_DB.getRaw('mrp_hardware_ledger', archived.last_ledger_tx_id!));
    const skuRes = DEFAULT_DB.getRaw<{ active: boolean }>('mrp_hardware_item_codes', 'LEG-90');
    assert.equal(skuRes?.active, false);

    // Archived item cannot receive purchases
    await assert.rejects(
      () =>
        hardwareService.recordPurchaseTransaction({
          actor: ADMIN_ACTOR,
          firestore: db,
          item_id: 'legacy_1',
          quantity: 5,
          unit_rate_excl_gst: 100,
          gst_percent: 18,
        }),
      /ITEM_ARCHIVED/
    );
  });
});
