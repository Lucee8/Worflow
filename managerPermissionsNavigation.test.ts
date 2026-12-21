/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type { CRMQuotation, Order, User } from './src/types';
import type {
  ServerDocRef,
  ServerFirestoreLike,
  ServerTransaction,
} from './functions/src/softDeleteCRMQuotation';

// ============================================================================
// Self-Contained Transactional Firestore + Auth Harness for Direct Service Tests
// Uses the shared ESM hook keys so tests pass standalone or combined.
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

interface StoredDoc {
  data: Record<string, unknown>;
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

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  dir?: 'asc' | 'desc';
  docId?: string;
  count?: number;
}

interface MockQueryRef {
  __kind: 'query';
  firestore: InMemoryFirestoreDb;
  collectionPath: string;
  constraints: MockConstraint[];
}

interface MockDocSnapshot {
  id: string;
  ref: MockDocRef;
  exists: () => boolean;
  data: () => Record<string, unknown> | undefined;
}

class InMemoryFirestoreDb {
  public docs = new Map<string, StoredDoc>();
  private autoIdCounter = 1;

  seed(colPath: string, id: string, data: Record<string, unknown>) {
    this.docs.set(`${colPath}/${id}`, { data: cloneAndResolve(data, true) });
  }

  getRaw(fullPath: string): Record<string, unknown> | undefined {
    const rec = this.docs.get(fullPath);
    return rec ? cloneAndResolve(rec.data, false) : undefined;
  }

  collection(first: unknown, ...segs: string[]): MockCollectionRef {
    let basePath = '';
    if (first && typeof first === 'object' && (first as MockDocRef).__kind === 'doc') {
      basePath = (first as MockDocRef).path;
    }
    const path = [basePath, ...segs].filter(Boolean).join('/');
    return { __kind: 'collection', firestore: this, path };
  }

  doc(first: unknown, ...segs: string[]): MockDocRef {
    let basePath = '';
    if (first && typeof first === 'object') {
      const k = (first as { __kind?: string }).__kind;
      if (k === 'collection' || k === 'doc') {
        basePath = (first as MockCollectionRef | MockDocRef).path;
      }
    }
    const cleanSegs = segs.filter(Boolean);
    let fullPath = [basePath, ...cleanSegs].filter(Boolean).join('/');
    if (cleanSegs.length === 0 && (!basePath || basePath.split('/').length % 2 === 1)) {
      const genId = `auto_${this.autoIdCounter++}`;
      fullPath = basePath ? `${basePath}/${genId}` : genId;
    }
    const parts = fullPath.split('/');
    const id = parts[parts.length - 1] || '';
    const collectionPath = parts.slice(0, -1).join('/');
    return { __kind: 'doc', firestore: this, path: fullPath, collectionPath, id };
  }

  readDocSync(ref: MockDocRef): { snap: MockDocSnapshot } {
    const stored = this.docs.get(ref.path);
    const snap: MockDocSnapshot = {
      id: ref.id,
      ref,
      exists: () => Boolean(stored),
      data: () => (stored ? cloneAndResolve(stored.data, false) : undefined),
    };
    return { snap };
  }

  queryDocs(target: MockCollectionRef | MockQueryRef): MockDocSnapshot[] {
    const colPath = target.__kind === 'query' ? target.collectionPath : target.path;
    const constraints = target.__kind === 'query' ? target.constraints : [];
    const results: MockDocSnapshot[] = [];
    for (const [fullPath, stored] of this.docs.entries()) {
      const idx = fullPath.lastIndexOf('/');
      const docCol = idx >= 0 ? fullPath.slice(0, idx) : '';
      const docId = idx >= 0 ? fullPath.slice(idx + 1) : fullPath;
      if (docCol !== colPath) continue;
      let match = true;
      for (const c of constraints) {
        if (c.type === 'where' && c.field) {
          const val = stored.data[c.field];
          if (c.op === '==' && val !== c.value) match = false;
          if (c.op === 'in' && Array.isArray(c.value) && !c.value.includes(val)) match = false;
        }
      }
      if (!match) continue;
      const ref: MockDocRef = { __kind: 'doc', firestore: this, path: fullPath, collectionPath: colPath, id: docId };
      results.push({
        id: docId,
        ref,
        exists: () => true,
        data: () => cloneAndResolve(stored.data, false),
      });
    }
    return results;
  }

  applyWriteOp(op: { type: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: Record<string, unknown>; merge?: boolean }) {
    if (op.type === 'delete') {
      this.docs.delete(op.ref.path);
      return;
    }
    const resolved = cloneAndResolve(op.data || {}, true);
    if (op.type === 'set' && !op.merge) {
      for (const [k, v] of Object.entries(resolved)) {
        if (isDeleteFieldSentinel(v)) {
          delete resolved[k];
        }
      }
      this.docs.set(op.ref.path, { data: resolved });
      return;
    }
    const existing = { ...(this.docs.get(op.ref.path)?.data || {}) };
    for (const [k, v] of Object.entries(resolved)) {
      if (isDeleteFieldSentinel(v)) {
        delete existing[k];
      } else {
        existing[k] = v;
      }
    }
    this.docs.set(op.ref.path, { data: existing });
  }

  writeBatch() {
    const ops: Array<{ type: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: Record<string, unknown>; merge?: boolean }> = [];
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

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const staged: Array<{ type: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: Record<string, unknown>; merge?: boolean }> = [];
    const tx = {
      get: async (ref: MockDocRef) => this.readDocSync(ref).snap,
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        staged.push({ type: 'set', ref, data, merge: opts?.merge });
      },
      update: (ref: MockDocRef, data: Record<string, unknown>) => {
        staged.push({ type: 'update', ref, data });
      },
      delete: (ref: MockDocRef) => {
        staged.push({ type: 'delete', ref });
      },
    };
    const res = await fn(tx);
    for (const op of staged) this.applyWriteOp(op);
    return res;
  }
}

const DEFAULT_DB = new InMemoryFirestoreDb();
const MOCK_AUTH_STATE: { currentUser: { uid: string; email: string; emailVerified: boolean } | null } = {
  currentUser: null,
};

const HOOK_KEY = '__STAGE5_FIRESTORE_HOOK_REGISTERED__';
const SHIM_KEY = '__STAGE5_FIRESTORE_SHIM__';
const AUTH_SHIM_KEY = '__STAGE5_AUTH_SHIM__';
const FUNCTIONS_SHIM_KEY = '__STAGE5_FUNCTIONS_SHIM__';

const MOCK_FUNCTIONS_STATE: {
  softDeleteHandler: ((payload: { quotationId: string }) => Promise<unknown>) | null;
  calls: Array<{ name: string; payload: unknown }>;
} = {
  softDeleteHandler: null,
  calls: [],
};

if (!(globalThis as Record<string, unknown>)[HOOK_KEY]) {
  (globalThis as Record<string, unknown>)[SHIM_KEY] = {
    Timestamp: MockTimestamp,
    initializeFirestore: () => DEFAULT_DB,
    getFirestore: () => DEFAULT_DB,
    persistentLocalCache: () => ({}),
    persistentMultipleTabManager: () => ({}),
    serverTimestamp: () => SERVER_TIMESTAMP_SENTINEL,
    deleteField: () => DELETE_FIELD_SENTINEL,
    collection: (first: InMemoryFirestoreDb | MockDocRef, ...segs: string[]) =>
      (first && (first as InMemoryFirestoreDb).collection ? (first as InMemoryFirestoreDb) : DEFAULT_DB).collection(first, ...segs),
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
    runTransaction: async <T>(fs: InMemoryFirestoreDb, fn: Parameters<InMemoryFirestoreDb['runTransaction']>[0]): Promise<T> =>
      (fs || DEFAULT_DB).runTransaction(fn) as Promise<T>,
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

  (globalThis as Record<string, unknown>)[FUNCTIONS_SHIM_KEY] = {
    getFunctions: () => ({ __mockFunctions: true }),
    httpsCallable: (_fns: unknown, name: string) => async (payload: unknown) => {
      MOCK_FUNCTIONS_STATE.calls.push({ name, payload });
      if (name === 'softDeleteCRMQuotation' && MOCK_FUNCTIONS_STATE.softDeleteHandler) {
        const data = await MOCK_FUNCTIONS_STATE.softDeleteHandler(payload as { quotationId: string });
        return { data };
      }
      throw new Error(`No mock Cloud Function handler configured for ${name}`);
    },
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
          'export const deleteField = s.deleteField;',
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
      if (specifier === 'firebase/functions') {
        const fnCode = [
          'const f = globalThis["${FUNCTIONS_SHIM_KEY}"];',
          'export const getFunctions = f.getFunctions;',
          'export const httpsCallable = f.httpsCallable;',
        ].join('\\n');
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fnCode) };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
  (globalThis as Record<string, unknown>)[HOOK_KEY] = true;
}

// ============================================================================
// Role Accounts Matrix (Preserving Existing Roles & Identifiers)
// ============================================================================

function makeAccount(overrides: Partial<User> & { id: string; role: User['role']; email: string }): User {
  return {
    name: overrides.id,
    initials: 'XX',
    status: 'ACTIVE',
    is_active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

const ACCOUNTS = {
  superAdmin: makeAccount({ id: 'user_super_admin', name: 'Super Admin', email: 'super@bhisez.com', role: 'super_admin', initials: 'SA' }),
  owner: makeAccount({ id: 'user_lucee_gmail', name: 'Lucee Code', email: 'luceecode@gmail.com', role: 'admin', initials: 'LU' }),
  admin: makeAccount({ id: 'user_admin', name: 'Administrator', email: 'admin@bhisez.com', role: 'admin', initials: 'AD' }),
  manager: makeAccount({ id: 'user_manager', name: 'Manager CRM Orders', email: 'manager@bhisez.com', role: 'manager', initials: 'MG' }),
  woodManager: makeAccount({ id: 'user_wood', name: 'Wood Tab Manager', email: 'wood@bhisez.com', role: 'wood_tab_manager', initials: 'WT' }),
  cncManager: makeAccount({ id: 'user_cnc_mgr', name: 'CNC Manager', email: 'cncmgr@bhisez.com', role: 'cnc_workshop', initials: 'CM' }),
  cncOperator: makeAccount({ id: 'user_cnc_op', name: 'CNC Operator', email: 'cncop@bhisez.com', role: 'cnc_operator', initials: 'CO' }),
  carpenter: makeAccount({ id: 'user_carpenter', name: 'Raju Carpenter', email: 'carp@bhisez.com', role: 'carpenter', initials: 'RC' }),
  polishPerson: makeAccount({ id: 'user_polish', name: 'Polish Master', email: 'polish@bhisez.com', role: 'polish_person', initials: 'PM' }),
  qcStaff: makeAccount({ id: 'user_qc', name: 'QC Inspector', email: 'qc@bhisez.com', role: 'qc_staff', initials: 'QC' }),
};

let permsMod: typeof import('./src/permissions');
let sidebarMod: typeof import('./src/components/Sidebar');
let trashMod: typeof import('./src/db/trashService');
let firebaseServiceMod: typeof import('./src/db/firebaseService');
let softDeleteFnMod: typeof import('./functions/src/softDeleteCRMQuotation');

function createServerDbAdapter(
  memDb: InMemoryFirestoreDb,
  options?: { failBeforeCommit?: boolean }
): ServerFirestoreLike {
  const resolveMemDocRef = (path: string): MockDocRef => memDb.doc(memDb, ...path.split('/').filter(Boolean));
  const wrapDocRef = (path: string): ServerDocRef => {
    const ref = resolveMemDocRef(path);
    return {
      id: ref.id,
      path: ref.path,
      get: async () => {
        const snap = memDb.readDocSync(ref).snap;
        return {
          id: snap.id,
          exists: snap.exists(),
          data: () => snap.data(),
        };
      },
      collection: (sub: string) => {
        const subColPath = `${path}/${sub}`;
        return {
          doc: (id: string) => wrapDocRef(`${subColPath}/${id}`),
        };
      },
    };
  };

  return {
    collection: (colPath: string) => ({
      doc: (id: string) => wrapDocRef(`${colPath}/${id}`),
    }),
    doc: (docPath: string) => wrapDocRef(docPath),
    runTransaction: async <T>(fn: (tx: ServerTransaction) => Promise<T>): Promise<T> => {
      const staged: Array<{ type: 'set' | 'delete'; ref: MockDocRef; data?: Record<string, unknown> }> = [];
      const tx: ServerTransaction = {
        get: async (srvRef: ServerDocRef) => {
          const mockRef = resolveMemDocRef(srvRef.path);
          const snap = memDb.readDocSync(mockRef).snap;
          return {
            id: snap.id,
            exists: snap.exists(),
            data: () => snap.data(),
          };
        },
        set: (srvRef: ServerDocRef, data: Record<string, unknown>) => {
          staged.push({ type: 'set', ref: resolveMemDocRef(srvRef.path), data });
        },
        delete: (srvRef: ServerDocRef) => {
          staged.push({ type: 'delete', ref: resolveMemDocRef(srvRef.path) });
        },
      };
      const result = await fn(tx);
      if (options?.failBeforeCommit) {
        throw new Error('Simulated transaction commit failure');
      }
      for (const op of staged) {
        memDb.applyWriteOp(op);
      }
      return result;
    },
  };
}

before(async () => {
  permsMod = await import('./src/permissions');
  sidebarMod = await import('./src/components/Sidebar');
  trashMod = await import('./src/db/trashService');
  firebaseServiceMod = await import('./src/db/firebaseService');
  softDeleteFnMod = await import('./functions/src/softDeleteCRMQuotation');
});

describe('Manager Permissions, Sidebar Navigation & Hardened Soft-Delete Architecture', () => {
  beforeEach(() => {
    DEFAULT_DB.docs.clear();
    MOCK_AUTH_STATE.currentUser = null;
    MOCK_FUNCTIONS_STATE.softDeleteHandler = null;
    MOCK_FUNCTIONS_STATE.calls = [];
  });

  it('grants Manager exact required module permissions while preserving Admin/Super Admin and blocking restricted modules', () => {
    // Manager allowed modules
    assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, 'crm'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, 'orders'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, 'create_order'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, 'detail_order_form'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, 'order_details'), true);

    assert.equal(permsMod.isUserAuthorized(ACCOUNTS.manager, 'crm'), true);
    assert.equal(permsMod.isUserAuthorized(ACCOUNTS.manager, 'orders'), true);
    assert.equal(permsMod.isUserAuthorized(ACCOUNTS.manager, 'create_order'), true);
    assert.equal(permsMod.isUserAuthorized(ACCOUNTS.manager, 'detail_order_form'), true);

    // Manager strictly denied modules & admin/super_admin settings
    for (const forbidden of [
      'users',
      'settings',
      'dashboard',
      'customers',
      'wood_management',
      'cnc_workshop',
      'calendar',
      'carpenter-reports',
      'mrp',
      'recently_deleted',
      'recently_deleted_restore',
      'recently_deleted_purge',
      'activity_timeline',
    ]) {
      assert.equal(permsMod.hasPermission(ACCOUNTS.manager.role, forbidden), false, `manager must not have ${forbidden}`);
      assert.equal(permsMod.isUserAuthorized(ACCOUNTS.manager, forbidden), false, `manager must not be authorized for ${forbidden}`);
    }

    assert.equal(permsMod.canViewRecentlyDeleted(ACCOUNTS.manager), false);
    assert.equal(permsMod.canRestoreRecentlyDeleted(ACCOUNTS.manager), false);
    assert.equal(permsMod.canPermanentlyDeleteTrash(ACCOUNTS.manager), false);
    assert.equal(permsMod.canViewActivityTimeline(ACCOUNTS.manager), false);

    // Admin vs Super Admin / Owner unchanged
    assert.equal(permsMod.canViewRecentlyDeleted(ACCOUNTS.admin), true);
    assert.equal(permsMod.canRestoreRecentlyDeleted(ACCOUNTS.admin), true);
    assert.equal(permsMod.canPermanentlyDeleteTrash(ACCOUNTS.admin), false);
    assert.equal(permsMod.canPermanentlyDeleteTrash(ACCOUNTS.superAdmin), true);
    assert.equal(permsMod.canPermanentlyDeleteTrash(ACCOUNTS.owner), true);

    // Specialized roles unchanged
    assert.equal(permsMod.hasPermission(ACCOUNTS.woodManager.role, 'wood_management'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.woodManager.role, 'create_order'), false);
    assert.equal(permsMod.hasPermission(ACCOUNTS.woodManager.role, 'crm'), false);
    assert.equal(permsMod.hasPermission(ACCOUNTS.cncManager.role, 'cnc_workshop'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.cncManager.role, 'crm'), false);
    assert.equal(permsMod.hasPermission(ACCOUNTS.cncOperator.role, 'cnc_workshop'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.cncOperator.role, 'create_order'), false);
    assert.equal(permsMod.hasPermission(ACCOUNTS.carpenter.role, 'my_orders'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.carpenter.role, 'create_order'), false);
    assert.equal(permsMod.hasPermission(ACCOUNTS.polishPerson.role, 'my_orders'), true);
    assert.equal(permsMod.hasPermission(ACCOUNTS.qcStaff.role, 'my_orders'), true);
  });

  it('blocks direct Firestore SDK Trash archival for Manager while enabling trusted softDelete & narrowing standalone order creation', () => {
    // Manager has ZERO direct Firestore SDK delete/Trash write permission (prevents deleteDoc bypass)
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_quotation'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_customer'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_followup'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_payment'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_note'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'crm', 'crm_attachment'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'orders', 'order'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'customers', 'customer'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'users', 'user'), false);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.manager, 'cnc_workshop', 'cnc_job'), false);

    // Manager IS authorized for CRM quotation soft-delete via trusted server callable
    assert.equal(permsMod.canSoftDeleteCRMQuotation(ACCOUNTS.manager), true);
    assert.equal(
      permsMod.canSoftDeleteCRMQuotation({ ...ACCOUNTS.manager, status: 'INACTIVE', is_active: false }),
      false
    );

    // Narrowed create_order scope: Manager can access Work Orders ('create_order') for quotation conversion,
    // but CANNOT create unrestricted standalone unquoted orders ('create_standalone_order')
    assert.equal(permsMod.canCreateStandaloneOrder(ACCOUNTS.manager), false);
    assert.equal(permsMod.canCreateStandaloneOrder(ACCOUNTS.admin), true);
    assert.equal(permsMod.canCreateStandaloneOrder(ACCOUNTS.superAdmin), true);
    assert.equal(permsMod.canCreateStandaloneOrder(ACCOUNTS.owner), true);

    // Wood Manager, Carpenter, Polish, QC, CNC roles denied crm_quotation soft-delete
    for (const actor of [
      ACCOUNTS.woodManager,
      ACCOUNTS.cncManager,
      ACCOUNTS.cncOperator,
      ACCOUNTS.carpenter,
      ACCOUNTS.polishPerson,
      ACCOUNTS.qcStaff,
    ]) {
      assert.equal(
        permsMod.canMoveModuleRecordToTrash(actor, 'crm', 'crm_quotation'),
        false,
        `${actor.role} must be denied direct crm_quotation Trash deletion`
      );
      assert.equal(
        permsMod.canSoftDeleteCRMQuotation(actor),
        false,
        `${actor.role} must be denied crm_quotation soft deletion`
      );
      assert.equal(permsMod.canCreateStandaloneOrder(actor), false);
    }

    // Admin & Super Admin & Owner preserved
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.admin, 'crm', 'crm_quotation'), true);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.admin, 'orders', 'order'), true);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.superAdmin, 'crm', 'crm_quotation'), true);
    assert.equal(permsMod.canMoveModuleRecordToTrash(ACCOUNTS.owner, 'crm', 'crm_quotation'), true);
    assert.equal(permsMod.canSoftDeleteCRMQuotation(ACCOUNTS.admin), true);
    assert.equal(permsMod.canSoftDeleteCRMQuotation(ACCOUNTS.superAdmin), true);
    assert.equal(permsMod.canSoftDeleteCRMQuotation(ACCOUNTS.owner), true);
  });

  it('reorders Manager sidebar navigation to CRM -> Orders -> Work Order -> Detail Order Form and removes Workspace Switcher emojis', () => {
    const managerItems = sidebarMod.getNavItemsForUser('manager');
    assert.deepEqual(
      managerItems.map((i) => i.id),
      ['crm', 'orders', 'create_order', 'detail_order_form']
    );
    assert.deepEqual(
      managerItems.map((i) => i.label),
      ['CRM', 'Orders', 'Work Order', 'Detail Order Form']
    );

    // Ensure restricted modules do not leak into Manager nav
    for (const forbiddenId of ['dashboard', 'users', 'settings', 'wood_management', 'cnc_workshop', 'customers', 'calendar', 'mrp']) {
      assert.equal(managerItems.some((i) => i.id === forbiddenId), false);
    }

    // Specialized roles sidebar preserved
    assert.deepEqual(
      sidebarMod.getNavItemsForUser('wood_tab_manager').map((i) => i.id),
      ['wood_management']
    );
    assert.deepEqual(
      sidebarMod.getNavItemsForUser('carpenter').map((i) => i.id),
      ['my_orders', 'profile']
    );
    const adminIds = sidebarMod.getNavItemsForUser('admin').map((i) => i.id);
    assert.ok(adminIds.includes('users'));
    assert.ok(adminIds.includes('settings'));
    assert.ok(adminIds.includes('create_order'));

    // Workspace switcher emojis removed from Sidebar.tsx
    const sidebarSource = readFileSync(resolvePath(process.cwd(), 'src/components/Sidebar.tsx'), 'utf8');
    assert.equal(sidebarSource.includes('🪑'), false);
    assert.equal(sidebarSource.includes('🌶️'), false);
    assert.ok(sidebarSource.includes('Furniture Admin'));
    assert.ok(sidebarSource.includes('Masale Admin'));
  });

  it('enforces server-side auth, role checks & atomic rollback in softDeleteCRMQuotation Cloud Function and routes Manager exclusively through callable', async () => {
    const sampleQuote: CRMQuotation = {
      id: 'QT-26-12-101',
      customer_id: 'cust_1',
      customer_name: 'Rajesh Sharma',
      items: [],
      subtotal: 45000,
      discount: 0,
      gst: 0,
      totalAmount: 45000,
      status: 'Sent',
      created_at: '2026-12-10T10:00:00.000Z',
      created_by: ACCOUNTS.manager.id,
      validUntil: '2027-01-10',
    };
    DEFAULT_DB.seed('crmQuotations', sampleQuote.id, sampleQuote as unknown as Record<string, unknown>);
    DEFAULT_DB.seed('orders', 'ORD-101', { id: 'ORD-101', customer_id: 'cust_1', article_no: '10/12/XX/101' });
    DEFAULT_DB.seed('users', 'user_target', { id: 'user_target', name: 'Target', email: 't@bhisez.com', role: 'carpenter', initials: 'TG', status: 'ACTIVE' });
    DEFAULT_DB.seed('crmCustomers', 'crm_cust_1', { id: 'crm_cust_1', name: 'Rajesh Sharma' });

    // Seed /users and /userAuthMap for server-side Cloud Function verification
    for (const acc of [ACCOUNTS.manager, ACCOUNTS.admin, ACCOUNTS.woodManager, ACCOUNTS.carpenter]) {
      const uid = `auth_${acc.id}`;
      DEFAULT_DB.seed('users', acc.id, {
        id: acc.id,
        auth_uid: uid,
        name: acc.name,
        email: acc.email,
        role: acc.role,
        status: 'ACTIVE',
        is_active: true,
      });
      DEFAULT_DB.seed('userAuthMap', uid, {
        auth_uid: uid,
        userId: acc.id,
        email: acc.email,
        name: acc.name,
        role: acc.role,
        status: 'ACTIVE',
      });
    }

    const serverDeps = {
      db: createServerDbAdapter(DEFAULT_DB),
      serverTimestamp: () => MockTimestamp.now(),
      fromMillis: (ms: number) => MockTimestamp.fromMillis(ms),
    };

    // A. Server callable authorization & input validation checks
    await assert.rejects(
      () => softDeleteFnMod.executeSoftDeleteCRMQuotation(null, { quotationId: sampleQuote.id }, serverDeps),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'unauthenticated'
    );
    // Reject genuinely unauthorized email_verified=false identities (Phase 1 intentionally allows
    // active, mapped UID+Password staff with email_verified=false; see staffLoginPassword.test.ts).
    await assert.rejects(
      () =>
        softDeleteFnMod.executeSoftDeleteCRMQuotation(
          { uid: 'unmapped_owner_uid', token: { email: 'luceecode@gmail.com', email_verified: false } },
          { quotationId: sampleQuote.id },
          serverDeps
        ),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () =>
        softDeleteFnMod.executeSoftDeleteCRMQuotation(
          { uid: 'unmapped_random_uid', token: { email: 'nobody@bhisez.com', email_verified: false } },
          { quotationId: sampleQuote.id },
          serverDeps
        ),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () =>
        softDeleteFnMod.executeSoftDeleteCRMQuotation(
          {
            uid: `auth_${ACCOUNTS.manager.id}`,
            token: {
              email: ACCOUNTS.manager.email,
              email_verified: false,
              bhisezStaff: true,
              staffActive: false,
            },
          },
          { quotationId: sampleQuote.id },
          serverDeps
        ),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () =>
        softDeleteFnMod.executeSoftDeleteCRMQuotation(
          { uid: `auth_${ACCOUNTS.woodManager.id}`, token: { email: ACCOUNTS.woodManager.email, email_verified: true } },
          { quotationId: sampleQuote.id },
          serverDeps
        ),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () =>
        softDeleteFnMod.executeSoftDeleteCRMQuotation(
          { uid: `auth_${ACCOUNTS.manager.id}`, token: { email: ACCOUNTS.manager.email, email_verified: true } },
          { quotationId: 'bad/id' },
          serverDeps
        ),
      (err: unknown) => err instanceof softDeleteFnMod.ServerSoftDeleteError && err.code === 'invalid-argument'
    );

    // B. Failed transaction rollback test: quotation remains untouched & zero partial Trash/Activity docs
    await assert.rejects(() =>
      softDeleteFnMod.executeSoftDeleteCRMQuotation(
        { uid: `auth_${ACCOUNTS.manager.id}`, token: { email: ACCOUNTS.manager.email, email_verified: true } },
        { quotationId: sampleQuote.id },
        {
          ...serverDeps,
          db: createServerDbAdapter(DEFAULT_DB, { failBeforeCommit: true }),
        }
      )
    );
    assert.ok(DEFAULT_DB.getRaw(`crmQuotations/${sampleQuote.id}`));
    assert.equal(Array.from(DEFAULT_DB.docs.keys()).filter((k) => k.startsWith('recentlyDeleted/')).length, 0);
    assert.equal(Array.from(DEFAULT_DB.docs.keys()).filter((k) => k.startsWith('activityTimeline/')).length, 0);

    // C. Wire httpsCallable mock to execute the real Cloud Function handler on behalf of signed-in Manager
    MOCK_FUNCTIONS_STATE.softDeleteHandler = async (payload) =>
      softDeleteFnMod.executeSoftDeleteCRMQuotation(
        { uid: `auth_${ACCOUNTS.manager.id}`, token: { email: ACCOUNTS.manager.email, email_verified: true } },
        payload,
        serverDeps
      );

    // Manager without active Firebase Auth session MUST fail closed (never fall back to deleteDoc!)
    MOCK_AUTH_STATE.currentUser = null;
    await assert.rejects(
      () => firebaseServiceMod.deleteCRMQuotationFromFirebase(sampleQuote.id, ACCOUNTS.manager),
      /Authentication required/i
    );
    assert.ok(DEFAULT_DB.getRaw(`crmQuotations/${sampleQuote.id}`));

    // Signed-in Manager soft-deletes via deleteCRMQuotationFromFirebase -> invokes callable softDeleteCRMQuotation
    MOCK_AUTH_STATE.currentUser = { uid: `auth_${ACCOUNTS.manager.id}`, email: ACCOUNTS.manager.email, emailVerified: true };
    await firebaseServiceMod.deleteCRMQuotationFromFirebase(sampleQuote.id, ACCOUNTS.manager);

    assert.equal(MOCK_FUNCTIONS_STATE.calls.length, 1);
    assert.equal(MOCK_FUNCTIONS_STATE.calls[0].name, 'softDeleteCRMQuotation');
    assert.equal(DEFAULT_DB.getRaw(`crmQuotations/${sampleQuote.id}`), undefined);

    const trashEntries = Array.from(DEFAULT_DB.docs.entries()).filter(([k]) => k.startsWith('recentlyDeleted/'));
    assert.equal(trashEntries.length, 1);
    const [trashPath, trashDoc] = trashEntries[0];
    const trashId = trashPath.split('/')[1];
    assert.equal(trashDoc.data.module, 'crm');
    assert.equal(trashDoc.data.entityType, 'crm_quotation');
    assert.equal(trashDoc.data.originalId, sampleQuote.id);
    assert.equal(trashDoc.data.status, 'IN_TRASH');
    assert.equal(trashDoc.data.deletedByRole, 'manager');
    assert.equal(trashDoc.data.deletedByUserId, ACCOUNTS.manager.id);

    const activityEntries = Array.from(DEFAULT_DB.docs.entries()).filter(([k]) => k.startsWith('activityTimeline/'));
    assert.equal(activityEntries.length, 1);
    assert.equal(activityEntries[0][1].data.action, 'DELETE');
    assert.equal(activityEntries[0][1].data.verificationStatus, 'SERVER_VERIFIED');
    assert.equal(activityEntries[0][1].data.source, 'server_trusted');

    // D. Direct client SDK moveToTrash, Trash read, restore, and other deletes remain DENIED for Manager
    await assert.rejects(
      () =>
        trashMod.moveToTrash({
          actor: ACCOUNTS.manager,
          module: 'crm',
          entityType: 'crm_quotation',
          originalId: sampleQuote.id,
        }),
      /Permission Denied/i
    );
    await assert.rejects(() => trashMod.fetchRecentlyDeletedPage({ actor: ACCOUNTS.manager }), /Permission Denied/i);
    await assert.rejects(() => trashMod.restoreFromTrash({ actor: ACCOUNTS.manager, trashId }), /Permission Denied/i);
    await assert.rejects(() => firebaseServiceMod.deleteOrderFromFirebase('ORD-101', ACCOUNTS.manager), /Permission Denied/i);
    await assert.rejects(() => firebaseServiceMod.deleteUserFromFirebase('user_target', ACCOUNTS.manager), /Permission Denied/i);
    await assert.rejects(() => firebaseServiceMod.deleteCRMCustomerFromFirebase('crm_cust_1', ACCOUNTS.manager), /Permission Denied/i);

    assert.ok(DEFAULT_DB.getRaw('orders/ORD-101'));
    assert.ok(DEFAULT_DB.getRaw('users/user_target'));
    assert.ok(DEFAULT_DB.getRaw('crmCustomers/crm_cust_1'));

    // E. Admin CAN view & restore the Manager-deleted quotation (preserving recovery workflow),
    // and Admin's own soft-delete preserves direct atomic moveToTrash behavior
    MOCK_AUTH_STATE.currentUser = { uid: `auth_${ACCOUNTS.admin.id}`, email: ACCOUNTS.admin.email, emailVerified: true };
    const trashPage = await trashMod.fetchRecentlyDeletedPage({ actor: ACCOUNTS.admin });
    assert.equal(trashPage.items.length, 1);
    const restoreRes = await trashMod.restoreFromTrash({ actor: ACCOUNTS.admin, trashId });
    assert.equal(restoreRes.restoreTargetId, sampleQuote.id);
    assert.ok(DEFAULT_DB.getRaw(`crmQuotations/${sampleQuote.id}`));

    // Admin direct deleteCRMQuotationFromFirebase uses moveToTrash (no extra callable call)
    await firebaseServiceMod.deleteCRMQuotationFromFirebase(sampleQuote.id, ACCOUNTS.admin);
    assert.equal(MOCK_FUNCTIONS_STATE.calls.length, 1);
    assert.equal(DEFAULT_DB.getRaw(`crmQuotations/${sampleQuote.id}`), undefined);

    // F. Unauthorized roles fail closed even when auth.currentUser is null
    MOCK_AUTH_STATE.currentUser = null;
    await assert.rejects(
      () => firebaseServiceMod.deleteCRMQuotationFromFirebase(sampleQuote.id, ACCOUNTS.woodManager),
      /Permission Denied/i
    );
    await assert.rejects(
      () => firebaseServiceMod.deleteCRMQuotationFromFirebase(sampleQuote.id, ACCOUNTS.carpenter),
      /Permission Denied/i
    );
  });

  it('supports Manager Work Order creation & carpenter assignment/reassignment via direct service calls', async () => {
    MOCK_AUTH_STATE.currentUser = { uid: 'auth_mgr', email: ACCOUNTS.manager.email, emailVerified: true };

    const newOrder: Order = {
      id: 'ORD-26-12-900',
      parent_order_id: 'QT-26-12-900',
      quotation_ref: 'QT-26-12-900',
      article_no: '11/12/RC/9001',
      customer_id: 'cust_1',
      category: 'Bed',
      sub_category: 'King Size Bed',
      size: 'King',
      design_type: 'Custom',
      material: 'Solid Teak Wood(Sagwan)',
      finish: 'Natural',
      color_shade: 'Teak',
      no_of_units: 1,
      carpenter_id: ACCOUNTS.carpenter.id,
      carpenter_labour_rate: 8500,
      carpenter_delivery_date: '2026-12-28',
      current_status: 'Designing',
      wood_schedule_status: 'Pending',
      is_delayed: false,
      priority: 'normal',
      order_date: '2026-12-11',
      delivery_date: '2027-01-05',
      portal_token: 'pt_test',
      portal_token_expires: '2027-01-11T00:00:00.000Z',
      qr_token: 'qr_test',
      created_at: '2026-12-11T08:00:00.000Z',
      created_by: ACCOUNTS.manager.id,
      images: [],
    };

    // Create Work Order with initial carpenter assignment
    await firebaseServiceMod.saveOrderToFirebase(newOrder, {
      actor: ACCOUNTS.manager,
      isNew: true,
    });
    const saved = DEFAULT_DB.getRaw(`orders/${newOrder.id}`) as unknown as Order;
    assert.equal(saved.carpenter_id, ACCOUNTS.carpenter.id);

    // Reassign carpenter by Manager
    const reassignedOrder: Order = {
      ...saved,
      carpenter_id: 'user_carpenter_2',
      carpenter_labour_rate: 9000,
    };
    await firebaseServiceMod.saveOrderToFirebase(reassignedOrder, {
      actor: ACCOUNTS.manager,
    });

    const updated = DEFAULT_DB.getRaw(`orders/${newOrder.id}`) as unknown as Order;
    assert.equal(updated.carpenter_id, 'user_carpenter_2');

    const assignEvents = Array.from(DEFAULT_DB.docs.entries())
      .filter(([k]) => k.startsWith('activityTimeline/'))
      .map(([, v]) => v.data);
    assert.ok(assignEvents.some((e) => e.action === 'CREATE' && e.actorRole === 'manager'));
    assert.ok(assignEvents.some((e) => e.action === 'ASSIGN' && e.actorRole === 'manager'));
  });
});
