/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { 
  collection, 
  doc, 
  setDoc, 
  getDocs, 
  onSnapshot, 
  writeBatch, 
  getDoc,
  getDocFromServer,
  deleteDoc,
  deleteField,
  updateDoc,
  query,
  where,
  limit,
  orderBy,
  QueryConstraint
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, auth, functions, handleFirestoreError, OperationType, isFirebaseTransientError } from './firebase';
import { AppState } from './store';
import { User, Customer, Order, StatusLog, Material, Payment, CRMCustomer, CRMQuotation, CRMFollowUp, CRMPayment, CRMNote, CRMAttachment, CRMTimelineEvent, AuditLog, normalizeStage, CNCJob, CNCTool, CNCProgramFile, TrashModule, TrashEntityType } from '../types';
import {
  sha256Hex,
  isAdminRole,
  isOperatorRole,
  sanitizeCNCJobForFirestore,
  buildOperatorCNCJobUpdatePatch,
  buildCNCJobManagerUpdatePatch,
  diagnoseCNCJobWriteRuleIssue,
} from '../components/cncHelpers';
import { canMoveModuleRecordToTrash, canSoftDeleteCRMQuotation, isOwnerEmail } from '../permissions';
import {
  AuthMapIdentitySnapshot,
  shouldAttemptAuthMapSyncForOperator,
} from '../components/mrpSubscriptionGating';
import {
  FirestoreSyncScopeKey,
  getRequiredSyncCollections,
  diffSyncCollections,
} from './moduleSyncHelpers';
import {
  INTERNAL_STAFF_AUTH_DOMAIN,
  isInternalSyntheticAuthEmail,
  normalizeLoginId,
  toInternalStaffAuthEmail,
} from './loginIdUtils';

function assertAuthorizedTrashActor(
  actor: User | null | undefined,
  module: TrashModule,
  entityType: TrashEntityType
): void {
  if (!actor) return;
  if (!canMoveModuleRecordToTrash(actor, module, entityType)) {
    throw new Error(
      `Permission Denied: Role '${actor.role}' is not authorized to archive ${entityType} in ${module}.`
    );
  }
}
import { detectMaterialOrderChanges } from '../components/hardwareAccounting';
import { flagLinkedHardwareJobsForOrderEventTransaction } from './hardwareService';
import {
  moveToTrash,
  restoreFromTrash,
  fetchRecentlyDeletedPage,
  fetchTrashItemDetails,
  checkTrashRestoreDependencies,
  inspectArchivalDependencies,
  verifyNoStoragePathReferences,
} from './trashService';
import {
  attachRuleBoundActivityToBatch,
  buildRuleBoundActivityWrite,
  commitMutationWithActivity,
  recordClientTelemetryActivity,
  fetchActivityTimelinePage,
  generateSafeFirestoreId as generateTrashSafeId,
  resolveActivityActor,
  RuleBoundActivityAction,
} from './activityService';

export {
  moveToTrash,
  restoreFromTrash,
  fetchRecentlyDeletedPage,
  fetchTrashItemDetails,
  checkTrashRestoreDependencies,
  inspectArchivalDependencies,
  verifyNoStoragePathReferences,
  attachRuleBoundActivityToBatch,
  buildRuleBoundActivityWrite,
  commitMutationWithActivity,
  recordClientTelemetryActivity,
  fetchActivityTimelinePage,
};

// Connect with proper authentication securely or proceed with existing auth session
export async function authenticateFirebase(): Promise<boolean> {
  try {
    // Await Firebase Auth state initialization cleanly without calling restricted anonymous auth
    if (typeof auth.authStateReady === 'function') {
      await auth.authStateReady();
    }
    // Test if Firestore is reachable
    await testConnection();
    return true;
  } catch (error) {
    console.warn("Firestore connection check note:", error instanceof Error ? error.message : error);
    return true;
  }
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    console.warn("Firestore connection check note:", error instanceof Error ? error.message : error);
  }
}

/**
 * Lightweight check to verify if Firestore has already been populated with data.
 * Uses limit(1) queries to consume only 1-2 document reads instead of full collection scans.
 */
export async function isDatabasePopulated(): Promise<boolean> {
  try {
    const ordersSnap = await getDocs(query(collection(db, 'orders'), limit(1)));
    if (!ordersSnap.empty) return true;

    const customersSnap = await getDocs(query(collection(db, 'customers'), limit(1)));
    if (!customersSnap.empty) return true;

    const quotesSnap = await getDocs(query(collection(db, 'crmQuotations'), limit(1)));
    return !quotesSnap.empty;
  } catch (err) {
    console.warn("isDatabasePopulated check failed:", err);
    throw err;
  }
}

// Check with server and sync any local cache records to Firestore if they are missing or if the DB is empty
export async function seedFirestoreIfEmpty(seedData: AppState): Promise<void> {
  try {
    const syncCollectionToFirestore = async (name: string, items: any[]) => {
      if (!items || items.length === 0) return;
      const colRef = collection(db, name);
      // Lightweight emptiness check using limit(1) to avoid reading entire collections!
      const checkSnap = await getDocs(query(colRef, limit(1)));
      
      if (checkSnap.empty) {
        console.log(`Cloud collection '${name}' is empty. Initially seeding '${name}' with ${items.length} initial items...`);
        // Batch write with chunking (max 450 items per batch)
        const chunkSize = 450;
        for (let i = 0; i < items.length; i += chunkSize) {
          const chunk = items.slice(i, i + chunkSize);
          const batch = writeBatch(db);
          for (const item of chunk) {
            if (item && item.id) {
              batch.set(doc(db, name, String(item.id)), cleanUndefined(item));
            }
          }
          await batch.commit();
        }
      } else if (name === 'users') {
        const usersSnap = await getDocs(colRef);
        const batch = writeBatch(db);
        let modified = false;
        const existingEmails = new Set<string>();
        const existingIds = new Set<string>();

        usersSnap.docs.forEach((d) => {
          const userData = d.data();
          existingIds.add(d.id);
          if (typeof userData.email === 'string' && userData.email.trim()) {
            existingEmails.add(userData.email.trim().toLowerCase());
          }
        });

        // Only add missing non-demo seed users without deleting or overwriting any existing users
        for (const item of items) {
          const emailLower = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
          if (!item?.id || !emailLower || emailLower.endsWith('@example.com')) continue;
          if (!existingIds.has(item.id) && !existingEmails.has(emailLower)) {
            batch.set(doc(db, 'users', item.id), cleanUndefined(sanitizeUserForFirestore(item)));
            modified = true;
          }
        }

        if (modified) {
          console.log("Synchronizing missing non-demo users in Firestore...");
          await batch.commit();
        }
      }
    };

    // Synchronize and seed all collections step by step
    await syncCollectionToFirestore('users', seedData.users || []);
    await syncCollectionToFirestore('customers', seedData.customers || []);
    await syncCollectionToFirestore('orders', seedData.orders || []);
    await syncCollectionToFirestore('statusLogs', seedData.statusLogs || []);
    await syncCollectionToFirestore('materials', seedData.materials || []);
    await syncCollectionToFirestore('payments', seedData.payments || []);
    await syncCollectionToFirestore('crmCustomers', seedData.crmCustomers || []);
    await syncCollectionToFirestore('crmQuotations', seedData.crmQuotations || []);
    await syncCollectionToFirestore('crmFollowUps', seedData.crmFollowUps || []);
    await syncCollectionToFirestore('crmPayments', seedData.crmPayments || []);
    await syncCollectionToFirestore('crmNotes', seedData.crmNotes || []);
    await syncCollectionToFirestore('crmAttachments', seedData.crmAttachments || []);
    await syncCollectionToFirestore('crmTimelineEvents', seedData.crmTimelineEvents || []);
    await syncCollectionToFirestore('cncJobs', seedData.cncJobs || []);
    await syncCollectionToFirestore('cncTools', seedData.cncTools || []);

    console.log("Database initialization and synchronization sync phase complete.");
  } catch (error) {
    console.error("Failed to complete local-to-cloud sync phase on initialization:", error);
  }
}

/**
 * Pushes ALL local state data explicitly to Firestore.
 * Useful when syncing data across devices or restoring after reconnect.
 */
export async function pushAllLocalDataToFirestore(state: AppState): Promise<{ success: boolean; count: number; message: string }> {
  try {
    let totalWritten = 0;
    const collectionsToSync: Array<{ name: string; items: any[] }> = [
      { name: 'users', items: state.users || [] },
      { name: 'customers', items: state.customers || [] },
      { name: 'orders', items: state.orders || [] },
      { name: 'statusLogs', items: state.statusLogs || [] },
      { name: 'materials', items: state.materials || [] },
      { name: 'payments', items: state.payments || [] },
      { name: 'crmCustomers', items: state.crmCustomers || [] },
      { name: 'crmQuotations', items: state.crmQuotations || [] },
      { name: 'crmFollowUps', items: state.crmFollowUps || [] },
      { name: 'crmPayments', items: state.crmPayments || [] },
      { name: 'crmNotes', items: state.crmNotes || [] },
      { name: 'crmAttachments', items: state.crmAttachments || [] },
      { name: 'crmTimelineEvents', items: state.crmTimelineEvents || [] },
      { name: 'auditLogs', items: state.auditLogs || [] },
      { name: 'cncJobs', items: state.cncJobs || [] },
      { name: 'cncTools', items: state.cncTools || [] },
    ];

    for (const col of collectionsToSync) {
      if (col.items.length === 0) continue;
      const chunkSize = 400;
      for (let i = 0; i < col.items.length; i += chunkSize) {
        const chunk = col.items.slice(i, i + chunkSize);
        const batch = writeBatch(db);
        for (const item of chunk) {
          if (item && item.id) {
            batch.set(doc(db, col.name, String(item.id)), cleanUndefined(item));
            totalWritten++;
          }
        }
        await batch.commit();
      }
    }

    return {
      success: true,
      count: totalWritten,
      message: `Successfully synchronized ${totalWritten} records to Firebase Cloud Firestore.`,
    };
  } catch (error) {
    console.error("Failed to push all local data to Firestore:", error);
    return {
      success: false,
      count: 0,
      message: `Sync failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Explicitly pulls all documents across all collections from Cloud Firestore.
 */
export async function fetchFullFirestoreState(): Promise<Partial<AppState>> {
  const result: Partial<AppState> = {};

  const fetchCollection = async (name: string): Promise<any[]> => {
    try {
      const colRef = collection(db, name);
      const snapshot = await getDocs(colRef);
      return snapshot.docs.map((docSnap) => {
        const data = docSnap.data();
        if (name === 'orders') {
          const norm = normalizeStage(data.current_status || data.stage || data.status || data.production_stage || data.stage_name || 'Pending');
          return {
            ...data,
            id: docSnap.id,
            current_status: norm,
            stage: norm,
          };
        }
        return {
          ...data,
          id: docSnap.id,
        };
      });
    } catch (err) {
      console.warn(`Could not fetch collection ${name}:`, err);
      return [];
    }
  };

  const [
    users,
    customers,
    orders,
    statusLogs,
    materials,
    payments,
    crmCustomers,
    crmQuotations,
    crmFollowUps,
    crmPayments,
    crmNotes,
    crmAttachments,
    crmTimelineEvents,
    auditLogs,
    cncJobs,
    cncTools,
  ] = await Promise.all([
    fetchCollection('users'),
    fetchCollection('customers'),
    fetchCollection('orders'),
    fetchCollection('statusLogs'),
    fetchCollection('materials'),
    fetchCollection('payments'),
    fetchCollection('crmCustomers'),
    fetchCollection('crmQuotations'),
    fetchCollection('crmFollowUps'),
    fetchCollection('crmPayments'),
    fetchCollection('crmNotes'),
    fetchCollection('crmAttachments'),
    fetchCollection('crmTimelineEvents'),
    fetchCollection('auditLogs'),
    fetchCollection('cncJobs'),
    fetchCollection('cncTools'),
  ]);

  if (users.length > 0) result.users = users as User[];
  if (customers.length > 0) result.customers = customers as Customer[];
  if (orders.length > 0) result.orders = orders as Order[];
  if (statusLogs.length > 0) result.statusLogs = statusLogs as StatusLog[];
  if (materials.length > 0) result.materials = materials as Material[];
  if (payments.length > 0) result.payments = payments as Payment[];
  if (crmCustomers.length > 0) result.crmCustomers = crmCustomers as CRMCustomer[];
  if (crmQuotations.length > 0) result.crmQuotations = crmQuotations as CRMQuotation[];
  if (crmFollowUps.length > 0) result.crmFollowUps = crmFollowUps as CRMFollowUp[];
  if (crmPayments.length > 0) result.crmPayments = crmPayments as CRMPayment[];
  if (crmNotes.length > 0) result.crmNotes = crmNotes as CRMNote[];
  if (crmAttachments.length > 0) result.crmAttachments = crmAttachments as CRMAttachment[];
  if (crmTimelineEvents.length > 0) result.crmTimelineEvents = crmTimelineEvents as CRMTimelineEvent[];
  if (auditLogs.length > 0) result.auditLogs = auditLogs as AuditLog[];
  if (cncJobs.length > 0) result.cncJobs = cncJobs as CNCJob[];
  if (cncTools.length > 0) result.cncTools = cncTools as CNCTool[];

  return result;
}

export interface SyncFirestoreOptions {
  currentUser?: User | null;
}

// Sync Firestore changes in real-time
export function syncFirestore(
  onUpdate: (updatedState: Partial<AppState>) => void,
  onError: (error: Error) => void,
  options?: SyncFirestoreOptions
): () => void {
  const unsubscribers: (() => void)[] = [];
  const activeUser = options?.currentUser;
  const operatorOnly = Boolean(activeUser && isOperatorRole(activeUser.role));

  const listenCollection = (
    name: string, 
    callback: (docs: any[]) => void,
    constraints?: QueryConstraint[]
  ) => {
    const colRef = collection(db, name);
    const targetQuery = constraints && constraints.length > 0
      ? query(colRef, ...constraints)
      : colRef;

    const unsub = onSnapshot(
      targetQuery,
      (snapshot) => {
        const docs = snapshot.docs
          .map(docSnap => {
            const data = docSnap.data();
            const docId = docSnap.id;
            // Retain all non-empty documents safely without executing destructive auto-deletes
            if (!data) return null;
            if (name === 'orders') {
              const norm = normalizeStage(data.current_status || data.stage || data.status || data.production_stage || data.stage_name || 'Pending');
              return {
                ...data,
                id: docId,
                current_status: norm,
                stage: norm,
              };
            }
            return {
              ...data,
              id: docId // Firestore document ID is authoritative
            };
          })
          .filter(Boolean);
        callback(docs);
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, name);
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    );
    unsubscribers.push(unsub);
  };

  if (operatorOnly && activeUser) {
    // Operators strictly sync only their own user record and CNC jobs assigned to their user ID
    listenCollection('users', (docs) => onUpdate({ users: docs as User[] }), [where('id', '==', activeUser.id)]);
    listenCollection('cncJobs', (docs) => onUpdate({ cncJobs: docs as CNCJob[] }), [where('operator_id', '==', activeUser.id)]);
  } else {
    listenCollection('users', (docs) => onUpdate({ users: docs as User[] }));
    listenCollection('customers', (docs) => onUpdate({ customers: docs as Customer[] }));
    listenCollection('orders', (docs) => onUpdate({ orders: docs as Order[] }));
    // Bound append-only collections to avoid reading thousands of historical logs repeatedly
    listenCollection('statusLogs', (docs) => onUpdate({ statusLogs: docs as StatusLog[] }), [orderBy('timestamp', 'desc'), limit(500)]);
    listenCollection('materials', (docs) => onUpdate({ materials: docs as Material[] }));
    listenCollection('payments', (docs) => onUpdate({ payments: docs as Payment[] }));
    listenCollection('crmCustomers', (docs) => onUpdate({ crmCustomers: docs as CRMCustomer[] }));
    listenCollection('crmQuotations', (docs) => onUpdate({ crmQuotations: docs as CRMQuotation[] }));
    listenCollection('crmFollowUps', (docs) => onUpdate({ crmFollowUps: docs as CRMFollowUp[] }));
    listenCollection('crmPayments', (docs) => onUpdate({ crmPayments: docs as CRMPayment[] }));
    listenCollection('crmNotes', (docs) => onUpdate({ crmNotes: docs as CRMNote[] }));
    listenCollection('crmAttachments', (docs) => onUpdate({ crmAttachments: docs as CRMAttachment[] }));
    listenCollection('crmTimelineEvents', (docs) => onUpdate({ crmTimelineEvents: docs as CRMTimelineEvent[] }));
    listenCollection('auditLogs', (docs) => onUpdate({ auditLogs: docs as AuditLog[] }), [orderBy('timestamp', 'desc'), limit(100)]);
    listenCollection('cncJobs', (docs) => onUpdate({ cncJobs: docs as CNCJob[] }));
    listenCollection('cncTools', (docs) => onUpdate({ cncTools: docs as CNCTool[] }));
  }

  return () => {
    unsubscribers.forEach(unsub => unsub());
  };
}

function mapSnapshotDocsForCollection(name: string, snapshot: { docs: Array<{ id: string; data: () => any }> }): any[] {
  return snapshot.docs
    .map((docSnap) => {
      const data = docSnap.data();
      const docId = docSnap.id;
      if (!data) return null;
      if (name === 'orders') {
        const norm = normalizeStage(
          data.current_status || data.stage || data.status || data.production_stage || data.stage_name || 'Pending'
        );
        return {
          ...data,
          id: docId,
          current_status: norm,
          stage: norm,
        };
      }
      return {
        ...data,
        id: docId,
      };
    })
    .filter(Boolean);
}

export interface ScopedFirestoreSyncCallbacks {
  onStateBatch: (partialState: Partial<AppState>, changedKeys: Array<keyof AppState>) => void;
  onPendingChange?: (pendingCollections: FirestoreSyncScopeKey[]) => void;
  onError?: (error: Error, collectionKey: FirestoreSyncScopeKey) => void;
}

/**
 * Manages deduplicated, module-scoped Firestore realtime listeners.
 * Only subscribes to collections required for the active user role & current module tab,
 * cleans up unused listeners automatically on tab switches, and batches snapshot updates.
 */
export function createScopedFirestoreSyncManager(callbacks: ScopedFirestoreSyncCallbacks) {
  const activeUnsubs = new Map<FirestoreSyncScopeKey, () => void>();
  const pendingInitialKeys = new Set<FirestoreSyncScopeKey>();
  let bufferedPatch: Partial<AppState> = {};
  let bufferedStateKeys = new Set<keyof AppState>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let boundUserKey: string | null = null;
  let disposed = false;

  const notifyPending = () => {
    callbacks.onPendingChange?.(Array.from(pendingInitialKeys));
  };

  const flushBufferedUpdates = () => {
    flushTimer = null;
    if (disposed || bufferedStateKeys.size === 0) return;
    const patch = bufferedPatch;
    const keys = Array.from(bufferedStateKeys);
    bufferedPatch = {};
    bufferedStateKeys = new Set<keyof AppState>();
    callbacks.onStateBatch(patch, keys);
  };

  const schedulePatch = (stateKey: keyof AppState, docs: any[]) => {
    if (disposed) return;
    (bufferedPatch as Record<string, unknown>)[stateKey] = docs;
    bufferedStateKeys.add(stateKey);
    if (!flushTimer) {
      flushTimer = setTimeout(flushBufferedUpdates, 45);
    }
  };

  const subscribeKey = (scopeKey: FirestoreSyncScopeKey, user: User) => {
    if (activeUnsubs.has(scopeKey) || disposed) return;

    let collectionName = scopeKey as string;
    let stateKey: keyof AppState = scopeKey as keyof AppState;
    let constraints: QueryConstraint[] | undefined;

    if (scopeKey === 'users_operator') {
      collectionName = 'users';
      stateKey = 'users';
      constraints = [where('id', '==', user.id)];
    } else if (scopeKey === 'cncJobs_operator') {
      collectionName = 'cncJobs';
      stateKey = 'cncJobs';
      constraints = [where('operator_id', '==', user.id)];
    } else if (scopeKey === 'statusLogs') {
      constraints = [orderBy('timestamp', 'desc'), limit(500)];
    } else if (scopeKey === 'auditLogs') {
      constraints = [orderBy('timestamp', 'desc'), limit(100)];
    }

    pendingInitialKeys.add(scopeKey);
    notifyPending();

    const colRef = collection(db, collectionName);
    const targetQuery =
      constraints && constraints.length > 0 ? query(colRef, ...constraints) : colRef;

    const unsub = onSnapshot(
      targetQuery,
      (snapshot) => {
        if (disposed) return;
        const docs = mapSnapshotDocsForCollection(collectionName, snapshot);
        if (pendingInitialKeys.delete(scopeKey)) {
          notifyPending();
        }
        schedulePatch(stateKey, docs);
      },
      (error) => {
        if (pendingInitialKeys.delete(scopeKey)) {
          notifyPending();
        }
        handleFirestoreError(error, OperationType.GET, collectionName);
        callbacks.onError?.(error instanceof Error ? error : new Error(String(error)), scopeKey);
      }
    );

    activeUnsubs.set(scopeKey, unsub);
  };

  const unsubscribeKey = (scopeKey: FirestoreSyncScopeKey) => {
    const unsub = activeUnsubs.get(scopeKey);
    if (unsub) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
      activeUnsubs.delete(scopeKey);
    }
    if (pendingInitialKeys.delete(scopeKey)) {
      notifyPending();
    }
  };

  const setScope = (user: User | null, activeTab: string) => {
    if (disposed) return;

    if (!user) {
      disposeAllListeners();
      boundUserKey = null;
      return;
    }

    const userKey = `${user.id}:${user.role}`;
    if (boundUserKey && boundUserKey !== userKey) {
      // Clear operator-scoped or role-scoped listeners when user identity changes
      disposeAllListeners();
    }
    boundUserKey = userKey;

    const desiredKeys = getRequiredSyncCollections(user, activeTab);
    const { toRemove, toAdd } = diffSyncCollections(activeUnsubs.keys(), desiredKeys);

    for (const key of toRemove) {
      unsubscribeKey(key);
    }
    for (const key of toAdd) {
      subscribeKey(key, user);
    }
  };

  const disposeAllListeners = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    bufferedPatch = {};
    bufferedStateKeys.clear();
    for (const unsub of activeUnsubs.values()) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    activeUnsubs.clear();
    if (pendingInitialKeys.size > 0) {
      pendingInitialKeys.clear();
      notifyPending();
    }
  };

  const dispose = () => {
    disposed = true;
    disposeAllListeners();
  };

  return {
    setScope,
    dispose,
    getActiveScopes: () => Array.from(activeUnsubs.keys()),
  };
}

/**
 * Lightweight targeted refresh for Worker/Carpenter profile dashboards (avoids opening all 16 collections).
 */
export async function refreshWorkerWorkspaceCollections(): Promise<Partial<AppState>> {
  const [usersSnap, orders, customersSnap, statusLogs] = await Promise.all([
    getDocs(collection(db, 'users')).catch(() => null),
    fetchOrdersFromFirestore().catch(() => null),
    getDocs(collection(db, 'customers')).catch(() => null),
    fetchStatusLogsFromFirestore().catch(() => null),
  ]);

  const result: Partial<AppState> = {};
  if (usersSnap) {
    result.users = mapSnapshotDocsForCollection('users', usersSnap) as User[];
  }
  if (orders) {
    result.orders = orders;
  }
  if (customersSnap) {
    result.customers = mapSnapshotDocsForCollection('customers', customersSnap) as Customer[];
  }
  if (statusLogs) {
    result.statusLogs = statusLogs;
  }
  return result;
}

// Helper to transitively strip out "undefined" fields which are unsupported by firestore
// Preserves Date (ISO), Firestore Timestamp instances, and FieldValue sentinels (e.g. deleteField / serverTimestamp)
function cleanUndefined<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (obj instanceof Date) return obj.toISOString() as unknown as T;
  if (Array.isArray(obj)) {
    return obj
      .filter(item => item !== undefined)
      .map(item => cleanUndefined(item)) as unknown as T;
  }
  if (typeof obj === 'object') {
    const maybeSpecial = obj as { toDate?: unknown; seconds?: unknown; nanoseconds?: unknown; _methodName?: unknown };
    if (
      (typeof maybeSpecial.toDate === 'function' &&
        typeof maybeSpecial.seconds === 'number' &&
        typeof maybeSpecial.nanoseconds === 'number') ||
      typeof maybeSpecial._methodName === 'string'
    ) {
      return obj;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) {
      return obj;
    }
    const cleaned: any = {};
    for (const key of Object.keys(obj)) {
      const val = (obj as any)[key];
      if (val !== undefined) {
        cleaned[key] = cleanUndefined(val);
      }
    }
    return cleaned as T;
  }
  return obj;
}

function isPermissionDeniedError(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === 'string'
    ? (error as { code: string }).code.toLowerCase()
    : '';
  const msg = (error instanceof Error ? error.message : String(error || '')).toLowerCase();
  return code === 'permission-denied' || code === 'firestore/permission-denied' || msg.includes('missing or insufficient permissions');
}

function stripLoginIdFields(payload: Record<string, any>): Record<string, any> {
  const { login_id: _lid, login_id_normalized: _lidNorm, ...rest } = payload;
  return rest;
}

function sanitizeUserForFirestore(user: User): Record<string, any> {
  const { permissions: rawPermissions, login_id: rawLoginId, login_id_normalized: rawLoginIdNorm, ...rest } =
    user as User & { permissions?: unknown };
  const normalizedStatus = (user.status || (user.is_active !== false ? 'ACTIVE' : 'INACTIVE')).toUpperCase() as User['status'];
  const normalizedRole = (String(user.role) === 'operator' ? 'cnc_operator' : user.role) as User['role'];
  const cleanLoginId = typeof rawLoginId === 'string' ? rawLoginId.trim() : '';
  const normalizedLoginId = normalizeLoginId(rawLoginIdNorm || cleanLoginId);
  const rawEmail = (user.email || '').trim().toLowerCase();
  const effectiveEmail = rawEmail || (normalizedLoginId ? toInternalStaffAuthEmail(normalizedLoginId) : '');
  const sanitizedPermissions = Array.isArray(rawPermissions)
    ? Array.from(
        new Set(
          rawPermissions
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            .map((p) => p.trim())
        )
      ).slice(0, 30)
    : undefined;
  return {
    ...rest,
    ...(sanitizedPermissions && sanitizedPermissions.length > 0
      ? { permissions: sanitizedPermissions }
      : {}),
    ...(cleanLoginId ? { login_id: cleanLoginId } : {}),
    ...(normalizedLoginId ? { login_id_normalized: normalizedLoginId } : {}),
    email: effectiveEmail,
    role: normalizedRole,
    initials: (user.initials || user.name?.slice(0, 2) || 'US').trim().toUpperCase().slice(0, 6),
    status: normalizedStatus,
    is_active: normalizedStatus === 'ACTIVE',
  };
}

// Standard Write and Mutate Operations securely isolated with handleFirestoreError
export async function saveUserToFirebase(user: User): Promise<void> {
  const path = `users/${user.id}`;
  const cleanUser = cleanUndefined(sanitizeUserForFirestore(user));
  try {
    await setDoc(doc(db, 'users', user.id), cleanUser, { merge: true });
  } catch (error) {
    if (
      isPermissionDeniedError(error) &&
      ('login_id' in cleanUser || 'login_id_normalized' in cleanUser)
    ) {
      try {
        await setDoc(doc(db, 'users', user.id), stripLoginIdFields(cleanUser), { merge: true });
        return;
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.WRITE, path);
        throw fallbackErr;
      }
    }
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function updateUserLoginMetadataInFirebase(
  userId: string,
  metadata: Partial<Pick<User, 'auth_uid' | 'google_linked' | 'password_configured' | 'activation_status' | 'last_seen'>>
): Promise<void> {
  if (!userId) return;
  const path = `users/${userId}`;
  const allowedPayload = cleanUndefined({
    ...(metadata.auth_uid !== undefined ? { auth_uid: metadata.auth_uid } : {}),
    ...(metadata.google_linked !== undefined ? { google_linked: metadata.google_linked } : {}),
    ...(metadata.password_configured !== undefined ? { password_configured: metadata.password_configured } : {}),
    ...(metadata.activation_status !== undefined ? { activation_status: metadata.activation_status } : {}),
    ...(metadata.last_seen !== undefined ? { last_seen: metadata.last_seen } : {}),
  });
  if (Object.keys(allowedPayload).length === 0) return;
  try {
    await updateDoc(doc(db, 'users', userId), allowedPayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
    throw error;
  }
}

export async function saveUserWithActivityToFirebase(
  user: User,
  actor: User,
  isNew: boolean
): Promise<void> {
  const path = `users/${user.id}`;
  const cleanUser = cleanUndefined(sanitizeUserForFirestore(user));
  if (!auth.currentUser) {
    await saveUserToFirebase(user);
    return;
  }
  const writeWithPayload = async (payloadToWrite: Record<string, any>) => {
    await commitMutationWithActivity(
      (batch) => {
        batch.set(doc(db, 'users', user.id), payloadToWrite, { merge: true });
      },
      {
        actor,
        module: 'users',
        action: isNew ? 'CREATE' : 'UPDATE',
        entityType: 'user',
        entityId: user.id,
        entityLabel: user.name || user.login_id || user.email,
        summary: `${isNew ? 'Created' : 'Updated'} staff user ${user.name} (${user.role})`,
        proof: {
          collection: 'users',
          documentId: user.id,
        },
        metadata: {
          role: user.role,
          status: payloadToWrite.status,
        },
      }
    );
  };

  try {
    await writeWithPayload(cleanUser);
  } catch (error) {
    if (
      isPermissionDeniedError(error) &&
      ('login_id' in cleanUser || 'login_id_normalized' in cleanUser)
    ) {
      try {
        await writeWithPayload(stripLoginIdFields(cleanUser));
        return;
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.WRITE, path);
        throw fallbackErr;
      }
    }
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function saveCustomerToFirebase(customer: Customer, actor?: User | null): Promise<void> {
  const path = `customers/${customer.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'customers', customer.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'customers', customer.id), cleanUndefined(customer));
        },
        {
          actor,
          module: 'customers',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'customer',
          entityId: customer.id,
          entityLabel: customer.name || customer.id,
          summary: `${existingSnap.exists() ? 'Updated' : 'Created'} customer ${customer.name}`,
          proof: { collection: 'customers', documentId: customer.id },
        }
      );
      return;
    }
    await setDoc(doc(db, 'customers', customer.id), cleanUndefined(customer));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function deleteCustomerFromFirebase(customerId: string, actor?: User | null, batchId?: string): Promise<void> {
  const path = `customers/${customerId}`;
  assertAuthorizedTrashActor(actor, 'customers', 'customer');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'customers',
        entityType: 'customer',
        originalId: customerId,
        ...(batchId ? { batchId } : {}),
      });
      return;
    }
    await deleteDoc(doc(db, 'customers', customerId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

export async function fetchOrdersFromFirestore(): Promise<Order[]> {
  const path = 'orders';
  try {
    const colRef = collection(db, path);
    const snapshot = await getDocs(colRef);
    return snapshot.docs.map(docSnap => {
      const data = docSnap.data();
      const norm = normalizeStage(data.current_status || data.stage || data.status || data.production_stage || data.stage_name || 'Pending');
      return {
        ...data,
        id: docSnap.id,
        current_status: norm,
        stage: norm,
      } as Order;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    throw error;
  }
}

export async function fetchStatusLogsFromFirestore(): Promise<StatusLog[]> {
  const path = 'statusLogs';
  try {
    const colRef = collection(db, path);
    const snapshot = await getDocs(colRef);
    return snapshot.docs.map(docSnap => {
      const data = docSnap.data();
      return {
        ...data,
        id: docSnap.id
      } as StatusLog;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return [];
  }
}

export async function fetchPaymentsFromFirestore(): Promise<Payment[]> {
  const path = 'payments';
  try {
    const colRef = collection(db, path);
    const snapshot = await getDocs(colRef);
    return snapshot.docs.map(docSnap => {
      const data = docSnap.data();
      return {
        ...data,
        id: docSnap.id
      } as Payment;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return [];
  }
}

export async function saveOrderToFirebase(
  order: Order,
  options?: { actor?: User | null; statusLog?: StatusLog; actionHint?: RuleBoundActivityAction; isNew?: boolean }
): Promise<void> {
  const path = `orders/${order.id}`;
  const norm = normalizeStage(order.current_status || (order as any).stage || 'Pending');
  const payload = cleanUndefined({
    ...order,
    current_status: norm,
    stage: norm,
  });
  try {
    let existingOrderPrev: Partial<Order> | null = null;
    if (!options?.isNew) {
      try {
        const existingSnap = await getDoc(doc(db, 'orders', order.id));
        if (existingSnap.exists()) {
          existingOrderPrev = existingSnap.data() as Partial<Order>;
        }
      } catch {
        // Non-fatal pre-read fallback
      }
    }

    if (options?.actor && auth.currentUser) {
      let action: RuleBoundActivityAction = options.actionHint || (options.isNew ? 'CREATE' : 'UPDATE');
      let summary = `${action === 'CREATE' ? 'Created' : 'Updated'} order ${order.article_no || order.id}`;

      if (!options.isNew && !options.actionHint) {
        if (!existingOrderPrev) {
          action = 'CREATE';
          summary = `Created order ${order.article_no || order.id}`;
        } else {
          const prev = existingOrderPrev;
          const prevStage = normalizeStage(prev.current_status || prev.stage || (prev as { current_stage?: string }).current_stage);
          if (prevStage !== norm) {
            action = 'STAGE_CHANGE';
            summary = `Moved order ${order.article_no || order.id} from ${prevStage} to ${norm}`;
          } else if ((prev.wood_schedule_status || '') !== (order.wood_schedule_status || '')) {
            action = 'STATUS_CHANGE';
            summary = `Updated wood schedule status for ${order.article_no || order.id} to ${order.wood_schedule_status || 'Pending'}`;
          } else if (
            (prev.carpenter_id || '') !== (order.carpenter_id || '') ||
            (prev.polish_person_id || '') !== (order.polish_person_id || '')
          ) {
            action = 'ASSIGN';
            summary = `Updated artisan assignment for order ${order.article_no || order.id}`;
          }
        }
      }

      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'orders', order.id), payload);
          if (options.statusLog) {
            batch.set(doc(db, 'statusLogs', options.statusLog.id), cleanUndefined(options.statusLog));
          }
        },
        {
          actor: options.actor,
          module: 'orders',
          action,
          entityType: 'order',
          entityId: order.id,
          entityLabel: order.article_no ? `Order ${order.article_no}` : order.id,
          summary,
          proof: {
            collection: 'orders',
            documentId: order.id,
          },
          metadata: {
            stage: norm,
            ...(order.carpenter_id ? { carpenter_id: order.carpenter_id } : {}),
            ...(order.polish_person_id ? { polish_person_id: order.polish_person_id } : {}),
          },
        }
      );
    } else {
      await setDoc(doc(db, 'orders', order.id), payload);
    }

    if (existingOrderPrev) {
      const materialChanges = detectMaterialOrderChanges(existingOrderPrev, payload as Partial<Order>);
      if (materialChanges.length > 0) {
        await flagLinkedHardwareJobsForOrderEventTransaction({
          orderId: order.id,
          reason: `Linked order ${order.article_no || order.id} materially modified (${materialChanges.join(', ')})`,
          actorId: options?.actor?.id || 'system',
        }).catch((hwErr) => {
          console.warn('Non-fatal notice flagging linked hardware jobs after order modification:', hwErr);
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function deleteOrderFromFirebase(orderId: string, actor?: User | null): Promise<void> {
  if (!orderId || !orderId.trim()) {
    throw new Error('Invalid order ID provided for deletion');
  }

  const trimmedId = orderId.trim();
  const path = `orders/${trimmedId}`;
  assertAuthorizedTrashActor(actor, 'orders', 'order');

  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'orders',
        entityType: 'order',
        originalId: trimmedId,
      });
      return;
    }

    // Fallback legacy path when no actor context provided
    await deleteDoc(doc(db, 'orders', trimmedId));

    await flagLinkedHardwareJobsForOrderEventTransaction({
      orderId: trimmedId,
      reason: `Linked order ${trimmedId} was deleted`,
      actorId: actor?.id || 'system',
    }).catch((hwErr) => {
      console.warn('Non-fatal notice flagging linked hardware jobs after order deletion:', hwErr);
    });

    try {
      const logsQuery = query(collection(db, 'statusLogs'), where('order_id', '==', trimmedId));
      const logsSnap = await getDocs(logsQuery);
      if (!logsSnap.empty) {
        const batch = writeBatch(db);
        logsSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    } catch (logErr) {
      console.warn(`Targeted cascading statusLogs deletion notice for ${trimmedId}:`, logErr);
    }

    try {
      const payQuery = query(collection(db, 'payments'), where('order_id', '==', trimmedId));
      const paySnap = await getDocs(payQuery);
      if (!paySnap.empty) {
        const batch = writeBatch(db);
        paySnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    } catch (payErr) {
      console.warn(`Targeted cascading payments deletion notice for ${trimmedId}:`, payErr);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

export async function saveStatusLogToFirebase(log: StatusLog): Promise<void> {
  const path = `statusLogs/${log.id}`;
  try {
    await setDoc(doc(db, 'statusLogs', log.id), cleanUndefined(log));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteStatusLogFromFirebase(logId: string): Promise<void> {
  const path = `statusLogs/${logId}`;
  try {
    await deleteDoc(doc(db, 'statusLogs', logId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveMaterialToFirebase(material: Material, actor?: User | null): Promise<void> {
  const path = `materials/${material.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'materials', material.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'materials', material.id), cleanUndefined(material));
        },
        {
          actor,
          module: 'mrp',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'material',
          entityId: material.id,
          entityLabel: (material as unknown as { name?: string }).name || material.id,
          summary: `${existingSnap.exists() ? 'Updated' : 'Created'} material ${material.id}`,
          proof: { collection: 'materials', documentId: material.id },
        }
      );
      return;
    }
    await setDoc(doc(db, 'materials', material.id), cleanUndefined(material));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function savePaymentToFirebase(payment: Payment, actor?: User | null): Promise<void> {
  const path = `payments/${payment.id}`;
  try {
    if (actor && auth.currentUser) {
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'payments', payment.id), cleanUndefined(payment));
        },
        {
          actor,
          module: 'orders',
          action: 'PAYMENT',
          entityType: 'payment',
          entityId: payment.id,
          entityLabel: `Payment ${payment.id} (Order ${payment.order_id})`,
          summary: `Recorded payment ₹${payment.advance_paid} / ₹${payment.total_amount} for order ${payment.order_id}`,
          proof: {
            collection: 'payments',
            documentId: payment.id,
          },
          metadata: {
            order_id: payment.order_id,
            advance_paid: payment.advance_paid,
            total_amount: payment.total_amount,
            balance_due: payment.balance_due,
          },
        }
      );
      return;
    }
    await setDoc(doc(db, 'payments', payment.id), cleanUndefined(payment));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deletePaymentFromFirebase(paymentId: string): Promise<void> {
  const path = `payments/${paymentId}`;
  try {
    await deleteDoc(doc(db, 'payments', paymentId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteUserFromFirebase(userId: string, actor?: User | null): Promise<void> {
  const path = `users/${userId}`;
  assertAuthorizedTrashActor(actor, 'users', 'user');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'users',
        entityType: 'user',
        originalId: userId,
      });
      return;
    }
    await deleteDoc(doc(db, 'users', userId));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

// CRM write and delete operations
export async function fetchCRMCustomersFromFirestore(): Promise<CRMCustomer[]> {
  const path = 'crmCustomers';
  try {
    const colRef = collection(db, path);
    const snapshot = await getDocs(colRef);
    return snapshot.docs.map(docSnap => {
      const data = docSnap.data();
      return {
        ...data,
        id: docSnap.id
      } as CRMCustomer;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return [];
  }
}

export async function saveCRMCustomerToFirebase(cust: CRMCustomer, actor?: User | null): Promise<void> {
  const path = `crmCustomers/${cust.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'crmCustomers', cust.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmCustomers', cust.id), cleanUndefined(cust));
        },
        {
          actor,
          module: 'crm',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'crm_customer',
          entityId: cust.id,
          entityLabel: cust.name || cust.id,
          summary: `${existingSnap.exists() ? 'Updated' : 'Created'} CRM customer ${cust.name}`,
          proof: { collection: 'crmCustomers', documentId: cust.id },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmCustomers', cust.id), cleanUndefined(cust));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function deleteCRMCustomerFromFirebase(id: string, actor?: User | null, batchId?: string): Promise<void> {
  if (!id || !id.trim()) return;
  const trimmedId = id.trim();
  const path = `crmCustomers/${trimmedId}`;
  assertAuthorizedTrashActor(actor, 'crm', 'crm_customer');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_customer',
        originalId: trimmedId,
        ...(batchId ? { batchId } : {}),
      });
      return;
    }
    await deleteDoc(doc(db, 'crmCustomers', trimmedId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

/**
 * Archives paired customer records (`customers` and `crmCustomers`) sharing a correlation `batchId`
 * so both directories are safely restored together without broken cross-references.
 */
export async function archiveCustomerPairToTrash(
  customerId: string,
  actor: User
): Promise<void> {
  const trimmedId = (customerId || '').trim();
  if (!trimmedId) return;

  const resolvedActor = resolveActivityActor(actor);
  if (
    !canMoveModuleRecordToTrash(actor, 'crm', 'crm_customer') ||
    !canMoveModuleRecordToTrash(actor, 'customers', 'customer')
  ) {
    throw new Error(
      `Permission Denied: Role '${resolvedActor.role}' is not authorized to archive customer profiles to Trash.`
    );
  }

  const sharedBatchId = generateTrashSafeId('batch_cust');

  try {
    const [crmSnap, custSnap] = await Promise.all([
      getDoc(doc(db, 'crmCustomers', trimmedId)),
      getDoc(doc(db, 'customers', trimmedId)),
    ]);

    if (crmSnap.exists()) {
      await inspectArchivalDependencies({
        module: 'crm',
        entityType: 'crm_customer',
        originalId: trimmedId,
      });
    }

    let primaryTrashId: string | undefined;
    if (crmSnap.exists()) {
      const res = await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_customer',
        originalId: trimmedId,
        batchId: sharedBatchId,
      });
      primaryTrashId = res.trashId;
    }

    if (custSnap.exists()) {
      await moveToTrash({
        actor,
        module: 'customers',
        entityType: 'customer',
        originalId: trimmedId,
        batchId: sharedBatchId,
        ...(primaryTrashId ? { parentTrashId: primaryTrashId, skipRelatedCascade: true } : {}),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `crmCustomers/${trimmedId}`);
    throw error;
  }
}

export async function saveCRMQuotationToFirebase(quote: CRMQuotation, actor?: User | null): Promise<void> {
  const path = `crmQuotations/${quote.id}`;
  try {
    const sanitizedQuote: CRMQuotation = {
      ...quote,
      items: Array.isArray(quote.items) ? quote.items.map((item, idx) => ({
        ...item,
        id: item.id || `item_${quote.id}_${idx + 1}`,
        images: Array.isArray(item.images)
          ? item.images.map((img: any) => {
              if (typeof img === 'string') return { url: img, description: '' };
              if (img && typeof img === 'object' && img.url) return { url: img.url, description: img.description || '' };
              return null;
            }).filter(Boolean)
          : []
      })) : []
    };
    const cleanQuote = cleanUndefined(sanitizedQuote);
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'crmQuotations', quote.id));
      const isNew = !existingSnap.exists();
      const prevStatus = existingSnap.exists() ? existingSnap.data().status : undefined;
      const action: RuleBoundActivityAction = isNew
        ? 'CREATE'
        : prevStatus !== cleanQuote.status
          ? 'STATUS_CHANGE'
          : 'UPDATE';
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmQuotations', quote.id), cleanQuote);
        },
        {
          actor,
          module: 'crm',
          action,
          entityType: 'crm_quotation',
          entityId: quote.id,
          entityLabel: `Quotation ${quote.id} (${quote.customer_name || 'Customer'})`,
          summary: `${isNew ? 'Created' : action === 'STATUS_CHANGE' ? `Changed status (${prevStatus} → ${cleanQuote.status}) on` : 'Updated'} quotation ${quote.id}`,
          proof: { collection: 'crmQuotations', documentId: quote.id },
          metadata: {
            status: cleanQuote.status,
            totalAmount: Number(cleanQuote.totalAmount || 0),
          },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmQuotations', quote.id), cleanQuote);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export interface SoftDeleteCRMQuotationCallableResult {
  trashId: string;
  activityId: string;
  quotationId: string;
  snapshotMode: 'inline' | 'chunked';
  chunkCount: number;
  status: 'IN_TRASH';
}

export async function deleteCRMQuotationFromFirebase(
  id: string,
  actor?: User | null,
  options?: {
    softDeleteCallable?: (payload: {
      quotationId: string;
    }) => Promise<{ data: SoftDeleteCRMQuotationCallableResult }>;
  }
): Promise<SoftDeleteCRMQuotationCallableResult | void> {
  if (!id || !id.trim()) return;
  const trimmedId = id.trim();
  const path = `crmQuotations/${trimmedId}`;

  if (actor && !canSoftDeleteCRMQuotation(actor)) {
    throw new Error(
      `Permission Denied: Role '${actor.role}' is not authorized to move crm_quotation in crm to Recently Deleted.`
    );
  }

  const canDirectClientTrash = actor
    ? canMoveModuleRecordToTrash(actor, 'crm', 'crm_quotation')
    : false;
  const isManagerActor = actor
    ? String(actor.role || '').trim().toLowerCase() === 'manager' && !canDirectClientTrash
    : false;

  try {
    if (isManagerActor) {
      if (!auth.currentUser && !options?.softDeleteCallable) {
        throw new Error(
          'Authentication required: Managers must be signed in to soft-delete CRM quotations via the trusted server endpoint.'
        );
      }
      const invokeSoftDelete =
        options?.softDeleteCallable ||
        httpsCallable<{ quotationId: string }, SoftDeleteCRMQuotationCallableResult>(
          functions,
          'softDeleteCRMQuotation'
        );
      const response = await invokeSoftDelete({ quotationId: trimmedId });
      return response.data;
    }

    if (actor && auth.currentUser) {
      if (!canDirectClientTrash) {
        throw new Error(
          `Permission Denied: Role '${actor.role}' is not authorized to archive crm_quotation in crm.`
        );
      }
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_quotation',
        originalId: trimmedId,
      });
      return;
    }

    if (actor) {
      assertAuthorizedTrashActor(actor, 'crm', 'crm_quotation');
    }
    await deleteDoc(doc(db, 'crmQuotations', trimmedId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

export async function saveCRMFollowUpToFirebase(item: CRMFollowUp, actor?: User | null): Promise<void> {
  const path = `crmFollowUps/${item.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'crmFollowUps', item.id));
      const isNew = !existingSnap.exists();
      const prevStatus = existingSnap.exists() ? String(existingSnap.data().status || '') : '';
      const nextStatus = String(item.status || '');
      const action: RuleBoundActivityAction = isNew
        ? 'CREATE'
        : prevStatus !== nextStatus
          ? 'STATUS_CHANGE'
          : 'UPDATE';
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmFollowUps', item.id), cleanUndefined(item));
        },
        {
          actor,
          module: 'crm',
          action,
          entityType: 'crm_followup',
          entityId: item.id,
          entityLabel: item.reminder || `Follow-up ${item.id}`,
          summary: `${isNew ? 'Scheduled' : action === 'STATUS_CHANGE' ? `Marked (${prevStatus} → ${nextStatus})` : 'Updated'} CRM follow-up for customer ${item.customer_id}`,
          proof: { collection: 'crmFollowUps', documentId: item.id },
          metadata: {
            customer_id: item.customer_id,
            status: nextStatus || 'Pending',
          },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmFollowUps', item.id), cleanUndefined(item));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCRMFollowUpFromFirebase(id: string, actor?: User | null): Promise<void> {
  const path = `crmFollowUps/${id}`;
  assertAuthorizedTrashActor(actor, 'crm', 'crm_followup');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_followup',
        originalId: id,
      });
      return;
    }
    await deleteDoc(doc(db, 'crmFollowUps', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function saveCRMPaymentToFirebase(item: CRMPayment, actor?: User | null): Promise<void> {
  const path = `crmPayments/${item.id}`;
  try {
    if (actor && auth.currentUser) {
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmPayments', item.id), cleanUndefined(item));
        },
        {
          actor,
          module: 'crm',
          action: 'PAYMENT',
          entityType: 'crm_payment',
          entityId: item.id,
          entityLabel: `CRM Payment ${item.id}`,
          summary: `Recorded CRM payment ₹${item.advance_paid} (${item.payment_method}) for customer ${item.customer_id}`,
          proof: { collection: 'crmPayments', documentId: item.id },
          metadata: {
            customer_id: item.customer_id,
            advance_paid: item.advance_paid,
            total_amount: item.total_amount,
          },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmPayments', item.id), cleanUndefined(item));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCRMPaymentFromFirebase(id: string, actor?: User | null): Promise<void> {
  const path = `crmPayments/${id}`;
  assertAuthorizedTrashActor(actor, 'crm', 'crm_payment');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_payment',
        originalId: id,
      });
      return;
    }
    await deleteDoc(doc(db, 'crmPayments', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function saveCRMNoteToFirebase(item: CRMNote, actor?: User | null): Promise<void> {
  const path = `crmNotes/${item.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'crmNotes', item.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmNotes', item.id), cleanUndefined(item));
        },
        {
          actor,
          module: 'crm',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'crm_note',
          entityId: item.id,
          entityLabel: `CRM Note (${item.author || item.id})`,
          summary: `${existingSnap.exists() ? 'Updated' : 'Added'} CRM note for customer ${item.customer_id}`,
          proof: { collection: 'crmNotes', documentId: item.id },
          metadata: { customer_id: item.customer_id },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmNotes', item.id), cleanUndefined(item));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCRMNoteFromFirebase(id: string, actor?: User | null): Promise<void> {
  const path = `crmNotes/${id}`;
  assertAuthorizedTrashActor(actor, 'crm', 'crm_note');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_note',
        originalId: id,
      });
      return;
    }
    await deleteDoc(doc(db, 'crmNotes', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function saveCRMAttachmentToFirebase(item: CRMAttachment, actor?: User | null): Promise<void> {
  const path = `crmAttachments/${item.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'crmAttachments', item.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'crmAttachments', item.id), cleanUndefined(item));
        },
        {
          actor,
          module: 'crm',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'crm_attachment',
          entityId: item.id,
          entityLabel: item.fileName || `Attachment ${item.id}`,
          summary: `${existingSnap.exists() ? 'Updated' : 'Attached'} CRM file ${item.fileName || item.id} for customer ${item.customer_id}`,
          proof: { collection: 'crmAttachments', documentId: item.id },
          metadata: {
            customer_id: item.customer_id,
            fileCategory: item.fileCategory || 'General',
          },
        }
      );
      return;
    }
    await setDoc(doc(db, 'crmAttachments', item.id), cleanUndefined(item));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCRMAttachmentFromFirebase(id: string, actor?: User | null): Promise<void> {
  const path = `crmAttachments/${id}`;
  assertAuthorizedTrashActor(actor, 'crm', 'crm_attachment');
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'crm',
        entityType: 'crm_attachment',
        originalId: id,
      });
      return;
    }
    await deleteDoc(doc(db, 'crmAttachments', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function saveCRMTimelineEventToFirebase(item: CRMTimelineEvent): Promise<void> {
  const path = `crmTimelineEvents/${item.id}`;
  try {
    await setDoc(doc(db, 'crmTimelineEvents', item.id), cleanUndefined(item));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveAuditLogToFirebase(log: AuditLog): Promise<void> {
  const path = `auditLogs/${log.id}`;
  try {
    await setDoc(doc(db, 'auditLogs', log.id), cleanUndefined(log));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    // Don't crash caller on background audit logging, but log warning
    console.warn("Audit log save note:", error);
  }
}

/**
 * Replaces old CRM Customer document IDs (e.g. 477..483) with new continuous IDs (e.g. 033..039)
 * and updates any related quotations, followups, notes, attachments, payments, timeline events, and orders in Firestore.
 */
export async function syncResequencedCRMCustomersToFirestore(
  idMapping: Record<string, string>,
  updatedState: AppState
): Promise<void> {
  const oldIds = Object.keys(idMapping);
  if (oldIds.length === 0) return;

  try {
    const batch = writeBatch(db);
    const newIdsSet = new Set(Object.values(idMapping));

    // 1. Delete old customer docs and write new ones
    for (const oldId of oldIds) {
      const newId = idMapping[oldId];
      const customer = updatedState.crmCustomers?.find((c) => c.id === newId);
      if (customer) {
        // Delete old doc
        const oldDocRef = doc(db, 'crmCustomers', oldId);
        batch.delete(oldDocRef);
        // Write new doc
        const newDocRef = doc(db, 'crmCustomers', newId);
        batch.set(newDocRef, cleanUndefined(customer));
      }

      // Also clean up any directory customer doc with oldId
      const oldDirectoryDocRef = doc(db, 'customers', oldId);
      batch.delete(oldDirectoryDocRef);
      const dirCust = updatedState.customers?.find((c) => c.id === newId);
      if (dirCust) {
        const newDirectoryDocRef = doc(db, 'customers', newId);
        batch.set(newDirectoryDocRef, cleanUndefined(dirCust));
      }
    }

    // 2. Update quotations that referenced old customer IDs
    (updatedState.crmQuotations || []).forEach((q) => {
      if (q && q.id && newIdsSet.has(q.customer_id)) {
        const qRef = doc(db, 'crmQuotations', q.id);
        batch.set(qRef, cleanUndefined(q));
      }
    });

    // 3. Update follow-ups
    (updatedState.crmFollowUps || []).forEach((f) => {
      if (f && f.id && newIdsSet.has(f.customer_id)) {
        const fRef = doc(db, 'crmFollowUps', f.id);
        batch.set(fRef, cleanUndefined(f));
      }
    });

    // 4. Update notes
    (updatedState.crmNotes || []).forEach((n) => {
      if (n && n.id && newIdsSet.has(n.customer_id)) {
        const nRef = doc(db, 'crmNotes', n.id);
        batch.set(nRef, cleanUndefined(n));
      }
    });

    // 5. Update attachments
    (updatedState.crmAttachments || []).forEach((a) => {
      if (a && a.id && newIdsSet.has(a.customer_id)) {
        const aRef = doc(db, 'crmAttachments', a.id);
        batch.set(aRef, cleanUndefined(a));
      }
    });

    // 6. Update payments
    (updatedState.crmPayments || []).forEach((p) => {
      if (p && p.id && newIdsSet.has(p.customer_id)) {
        const pRef = doc(db, 'crmPayments', p.id);
        batch.set(pRef, cleanUndefined(p));
      }
    });

    // 7. Update timeline events
    (updatedState.crmTimelineEvents || []).forEach((e) => {
      if (e && e.id && newIdsSet.has(e.customer_id)) {
        const eRef = doc(db, 'crmTimelineEvents', e.id);
        batch.set(eRef, cleanUndefined(e));
      }
    });

    // 8. Update orders
    (updatedState.orders || []).forEach((o) => {
      if (o && o.id && newIdsSet.has(o.customer_id || '')) {
        const oRef = doc(db, 'orders', o.id);
        batch.set(oRef, cleanUndefined(o));
      }
    });

    await batch.commit();
    console.log(`Successfully synced ${oldIds.length} resequenced CRM customer IDs to Firestore.`);
  } catch (err) {
    console.error('Failed to sync resequenced CRM customer IDs to Firestore:', err);
  }
}

export async function saveCNCJobToFirebase(job: CNCJob, actor?: User | null): Promise<void> {
  const path = `cncJobs/${job.id}`;
  let failingOperation = 'write';
  let prevData: Record<string, unknown> | undefined;
  let payloadToWrite: CNCJob = sanitizeCNCJobForFirestore(job as CNCJob & Record<string, unknown>);
  let appliedPatch: Record<string, unknown> | null = null;
  let authMapSnapshot: AuthMapIdentitySnapshot | null = null;
  let authMapLookupSucceeded = false;
  let authMapLookupErrorCode: string | null = null;
  let activityActorRoleForDiag: string | null = actor?.role ?? null;

  try {
    const baseSanitized = payloadToWrite;
    const jobRef = doc(db, 'cncJobs', baseSanitized.id);
    if (actor && auth.currentUser) {
      if (typeof auth.currentUser.getIdToken === 'function') {
        await auth.currentUser.getIdToken().catch(() => {});
      }

      // Read server-authoritative /userAuthMap/{uid} binding (self-read permitted by rules)
      // so role-bound activity events and update-patch strategy never drift from Firestore rules.
      try {
        const mapSnap = await getDoc(doc(db, 'userAuthMap', auth.currentUser.uid));
        authMapLookupSucceeded = true;
        authMapSnapshot = mapSnap.exists()
          ? (mapSnap.data() as AuthMapIdentitySnapshot)
          : null;
      } catch (mapErr) {
        authMapLookupSucceeded = false;
        authMapLookupErrorCode =
          typeof (mapErr as { code?: unknown })?.code === 'string'
            ? (mapErr as { code: string }).code
            : 'read_error';
      }

      const isVerifiedOwnerSession = Boolean(
        auth.currentUser.emailVerified && isOwnerEmail(auth.currentUser.email)
      );
      const isMatchingActiveAuthMap = Boolean(
        authMapSnapshot &&
          String(authMapSnapshot.status || '').toUpperCase() === 'ACTIVE' &&
          authMapSnapshot.userId === actor.id &&
          typeof authMapSnapshot.role === 'string' &&
          authMapSnapshot.role.trim().length > 0
      );
      const effectiveRole = isMatchingActiveAuthMap
        ? String(authMapSnapshot!.role)
        : actor.role;
      const activityActor: User = isMatchingActiveAuthMap
        ? { ...actor, role: authMapSnapshot!.role as User['role'] }
        : actor;
      activityActorRoleForDiag = activityActor.role;

      failingOperation = 'read_existing_job';
      let existingSnap;
      try {
        existingSnap = await getDocFromServer(jobRef);
      } catch (serverReadErr) {
        if (isPermissionDeniedError(serverReadErr)) {
          throw serverReadErr;
        }
        existingSnap = await getDoc(jobRef);
      }
      const isNew = !existingSnap.exists();
      prevData = existingSnap.exists() ? (existingSnap.data() as Record<string, unknown>) : undefined;
      payloadToWrite = sanitizeCNCJobForFirestore(job as CNCJob & Record<string, unknown>, {
        preservedCreatedAt: prevData?.created_at,
      });
      const prevStatus = typeof prevData?.status === 'string' ? prevData.status : undefined;
      const action: RuleBoundActivityAction = isNew
        ? 'CREATE'
        : prevStatus !== payloadToWrite.status
          ? 'STATUS_CHANGE'
          : 'UPDATE';
      const isOperator = isOperatorRole(effectiveRole);
      const isAdminEffective = isVerifiedOwnerSession || isAdminRole(effectiveRole);

      const operatorPatch = !isNew && isOperator
        ? buildOperatorCNCJobUpdatePatch(payloadToWrite, prevData, () => deleteField())
        : null;
      const managerPatch = !isNew && !isOperator && !isAdminEffective
        ? buildCNCJobManagerUpdatePatch(payloadToWrite, prevData, () => deleteField())
        : null;
      appliedPatch = operatorPatch || managerPatch;

      failingOperation = isNew
        ? 'create_cnc_job_batch'
        : operatorPatch
          ? 'update_cnc_job_operator_batch'
          : managerPatch
            ? 'update_cnc_job_manager_batch'
            : 'update_cnc_job_batch';

      await commitMutationWithActivity(
        (batch) => {
          if (operatorPatch) {
            batch.update(jobRef, cleanUndefined(operatorPatch));
          } else if (managerPatch) {
            batch.update(jobRef, cleanUndefined(managerPatch));
          } else {
            batch.set(jobRef, cleanUndefined(payloadToWrite));
          }
        },
        {
          actor: activityActor,
          module: 'cnc_workshop',
          action,
          entityType: 'cnc_job',
          entityId: payloadToWrite.id,
          entityLabel: (payloadToWrite.article_no || payloadToWrite.job_number || payloadToWrite.jobName || payloadToWrite.id).slice(0, 240),
          summary: `${isNew ? 'Recorded' : action === 'STATUS_CHANGE' ? `Changed status (${prevStatus || 'Unknown'} → ${payloadToWrite.status}) on` : 'Updated'} CNC job ${payloadToWrite.job_number || payloadToWrite.jobName || payloadToWrite.id}`.slice(0, 500),
          proof: { collection: 'cncJobs', documentId: payloadToWrite.id },
          metadata: {
            status: payloadToWrite.status,
            ...(payloadToWrite.machine_name ? { machine_name: payloadToWrite.machine_name } : {}),
          },
        }
      );
      return;
    }
    failingOperation = 'set_cnc_job_unauthenticated';
    await setDoc(jobRef, cleanUndefined(baseSanitized));
  } catch (error) {
    if (error && typeof error === 'object') {
      const tagged = error as {
        firebaseStage?: string;
        firebaseOperation?: string;
        firebasePath?: string;
        firebaseReason?: string;
        firebaseAuthContext?: Record<string, unknown>;
      };
      if (!tagged.firebaseStage) tagged.firebaseStage = 'firestore';
      if (!tagged.firebaseOperation) tagged.firebaseOperation = failingOperation;
      if (!tagged.firebasePath) tagged.firebasePath = path;
      if (!tagged.firebaseAuthContext) {
        tagged.firebaseAuthContext = {
          authUid: auth.currentUser?.uid || null,
          authEmail: auth.currentUser?.email || null,
          authEmailVerified: auth.currentUser ? Boolean(auth.currentUser.emailVerified) : null,
          actorId: actor?.id || null,
          actorRole: actor?.role || null,
          actorAuthUid: actor?.auth_uid || null,
          activityRole: activityActorRoleForDiag,
          authMapLookupSucceeded,
          authMapLookupErrorCode,
          authMapExists: authMapLookupSucceeded ? Boolean(authMapSnapshot) : null,
          authMapUserId: authMapSnapshot?.userId || null,
          authMapRole: authMapSnapshot?.role || null,
          authMapStatus: authMapSnapshot?.status || null,
        };
      }
      if (isPermissionDeniedError(error) && !tagged.firebaseReason) {
        const diagnosed = diagnoseCNCJobWriteRuleIssue({
          jobId: payloadToWrite.id,
          sanitizedJob: payloadToWrite,
          prevData,
          patch: appliedPatch,
          actorId: actor?.id,
          actorRole: actor?.role,
          actorAuthUid: actor?.auth_uid,
          activityRole: activityActorRoleForDiag,
          authUid: auth.currentUser?.uid || null,
          authEmail: auth.currentUser?.email || null,
          authEmailVerified: auth.currentUser ? Boolean(auth.currentUser.emailVerified) : null,
          authMap: authMapSnapshot,
          authMapLookupSucceeded,
          authMapLookupErrorCode,
        });
        if (diagnosed) {
          tagged.firebaseReason = diagnosed;
        }
      }
    }
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function deleteCNCJobFromFirebase(jobId: string, actor?: User | null): Promise<void> {
  const path = `cncJobs/${jobId}`;
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'cnc_workshop',
        entityType: 'cnc_job',
        originalId: jobId,
      });
      return;
    }
    await deleteDoc(doc(db, 'cncJobs', jobId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

export async function saveCNCToolToFirebase(tool: CNCTool, actor?: User | null): Promise<void> {
  const path = `cncTools/${tool.id}`;
  try {
    if (actor && auth.currentUser) {
      const existingSnap = await getDoc(doc(db, 'cncTools', tool.id));
      await commitMutationWithActivity(
        (batch) => {
          batch.set(doc(db, 'cncTools', tool.id), cleanUndefined(tool));
        },
        {
          actor,
          module: 'cnc_workshop',
          action: existingSnap.exists() ? 'UPDATE' : 'CREATE',
          entityType: 'cnc_tool',
          entityId: tool.id,
          entityLabel: `${tool.name} (${tool.tool_code})`,
          summary: `${existingSnap.exists() ? 'Updated' : 'Cataloged'} CNC tool ${tool.name}`,
          proof: { collection: 'cncTools', documentId: tool.id },
        }
      );
      return;
    }
    await setDoc(doc(db, 'cncTools', tool.id), cleanUndefined(tool));
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function deleteCNCToolFromFirebase(toolId: string, actor?: User | null): Promise<void> {
  const path = `cncTools/${toolId}`;
  try {
    if (actor && auth.currentUser) {
      await moveToTrash({
        actor,
        module: 'cnc_workshop',
        entityType: 'cnc_tool',
        originalId: toolId,
      });
      return;
    }
    await deleteDoc(doc(db, 'cncTools', toolId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
    throw error;
  }
}

/**
 * Saves or updates CNC Program File metadata in subcollection:
 * cncJobs/{jobId}/programFiles/{fileId}
 */
export async function saveCNCProgramFileMetadata(
  jobId: string,
  programFile: CNCProgramFile
): Promise<void> {
  if (!jobId || !programFile?.id) {
    throw new Error('Missing CNC Job ID or Program File ID.');
  }
  const path = `cncJobs/${jobId}/programFiles/${programFile.id}`;
  try {
    const fileRef = doc(db, 'cncJobs', jobId, 'programFiles', programFile.id);
    await setDoc(fileRef, cleanUndefined(programFile), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

/**
 * Fetches all CNC Program File metadata documents for a job from subcollection.
 */
export async function fetchCNCProgramFiles(jobId: string): Promise<CNCProgramFile[]> {
  if (!jobId) return [];
  const path = `cncJobs/${jobId}/programFiles`;
  try {
    const subColRef = collection(db, 'cncJobs', jobId, 'programFiles');
    const snapshot = await getDocs(subColRef);
    const files: CNCProgramFile[] = [];
    snapshot.forEach((d) => {
      files.push(d.data() as CNCProgramFile);
    });
    return files.sort((a, b) => (b.version || 1) - (a.version || 1));
  } catch (error) {
    console.warn(`Could not fetch program files from ${path}:`, error);
    return [];
  }
}

/**
 * Real-time listener for CNC Program Files of a specific CNC job document.
 */
export function listenCNCProgramFiles(
  jobId: string,
  onUpdate: (files: CNCProgramFile[]) => void
): () => void {
  if (!jobId) {
    onUpdate([]);
    return () => {};
  }
  const subColRef = collection(db, 'cncJobs', jobId, 'programFiles');
  const unsubscribe = onSnapshot(
    subColRef,
    (snapshot) => {
      const files: CNCProgramFile[] = [];
      snapshot.forEach((d) => {
        files.push(d.data() as CNCProgramFile);
      });
      // Sort newest / highest version and active first
      files.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return (b.version || 1) - (a.version || 1);
      });
      onUpdate(files);
    },
    (err) => {
      console.warn(`Realtime listener error on cncJobs/${jobId}/programFiles:`, err);
    }
  );
  return unsubscribe;
}

/**
 * Deletes CNC Program File metadata document from subcollection.
 */
export async function deleteCNCProgramFileMetadata(
  jobId: string,
  fileId: string
): Promise<void> {
  if (!jobId || !fileId) return;
  const path = `cncJobs/${jobId}/programFiles/${fileId}`;
  try {
    const fileRef = doc(db, 'cncJobs', jobId, 'programFiles', fileId);
    await deleteDoc(fileRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Updates program_files_count on an existing parent CNC job document.
 */
export async function updateCNCJobFilesCount(
  jobId: string,
  count: number
): Promise<void> {
  if (!jobId) return;
  try {
    const jobRef = doc(db, 'cncJobs', jobId);
    await updateDoc(jobRef, {
      program_files_count: count,
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    console.warn(`Could not update program_files_count for job ${jobId}:`, err);
  }
}

function normalizeUserDocFromFirestore(docId: string, rawData: any): User {
  const status = String(rawData?.status || (rawData?.is_active !== false ? 'ACTIVE' : 'INACTIVE')).toUpperCase() as User['status'];
  const rawLoginId = typeof rawData?.login_id === 'string' ? rawData.login_id.trim() : '';
  const rawLoginIdNorm = normalizeLoginId(rawData?.login_id_normalized || rawLoginId);
  return {
    ...rawData,
    id: docId,
    ...(rawLoginId ? { login_id: rawLoginId } : {}),
    ...(rawLoginIdNorm ? { login_id_normalized: rawLoginIdNorm } : {}),
    email: String(rawData?.email || '').trim().toLowerCase(),
    name: String(rawData?.name || rawLoginId || rawData?.email || 'Staff User'),
    role: (rawData?.role || 'carpenter') as User['role'],
    initials: String(rawData?.initials || rawData?.name?.slice(0, 2) || 'SU').toUpperCase(),
    status,
    is_active: status === 'ACTIVE',
    created_at: rawData?.created_at || new Date().toISOString(),
  };
}

export interface DetailedUserLookupResult {
  user: User | null;
  transientError: unknown | null;
}

/**
 * Resolves the authoritative staff user document from Firestore after Firebase Auth sign-in,
 * preserving whether any lookup failed due to transient/offline errors.
 */
export async function resolveAuthenticatedUserFromFirebaseDetailed(
  authUid: string,
  authEmail?: string | null
): Promise<DetailedUserLookupResult> {
  const emailLower = (authEmail || '').trim().toLowerCase();
  let transientError: unknown | null = null;

  // 1. Check authoritative UID mapping first
  if (authUid) {
    try {
      const mapSnap = await getDoc(doc(db, 'userAuthMap', authUid));
      if (mapSnap.exists()) {
        const mapData = mapSnap.data() as { userId?: string; email?: string; name?: string; role?: string; status?: string };
        const mapStatus = String(mapData?.status || 'ACTIVE').toUpperCase();
        if (mapData?.userId) {
          try {
            const userSnap = await getDoc(doc(db, 'users', mapData.userId));
            if (userSnap.exists()) {
              const normalized = normalizeUserDocFromFirestore(userSnap.id, userSnap.data());
              if (mapStatus !== 'ACTIVE' && normalized.status === 'ACTIVE') {
                return {
                  user: {
                    ...normalized,
                    status: mapStatus as User['status'],
                    is_active: false,
                  },
                  transientError: null,
                };
              }
              return { user: normalized, transientError: null };
            }
          } catch (userLookupErr) {
            if (isFirebaseTransientError(userLookupErr)) {
              transientError = userLookupErr;
            }
            console.warn('Mapped user profile fetch notice:', userLookupErr);
          }
          return {
            user: normalizeUserDocFromFirestore(mapData.userId, {
              email: mapData.email || emailLower,
              name: mapData.name || emailLower.split('@')[0] || 'Staff User',
              role: mapData.role || 'carpenter',
              status: mapStatus,
              auth_uid: authUid,
            }),
            transientError: null,
          };
        }
      }
    } catch (mapErr) {
      if (isFirebaseTransientError(mapErr)) {
        transientError = mapErr;
      }
      console.warn('userAuthMap lookup notice:', mapErr);
    }
  }

  // 2. Check hashed operator/staff invite -> fetch full authoritative /users/{userId} doc
  if (emailLower) {
    try {
      const invite = await checkOperatorInviteByEmail(emailLower);
      if (invite?.userId) {
        try {
          const userSnap = await getDoc(doc(db, 'users', invite.userId));
          if (userSnap.exists()) {
            return { user: normalizeUserDocFromFirestore(userSnap.id, userSnap.data()), transientError: null };
          }
        } catch (inviteUserErr) {
          if (isFirebaseTransientError(inviteUserErr)) {
            transientError = inviteUserErr;
          }
          console.warn('Invite user document lookup notice:', inviteUserErr);
        }
      }
    } catch (inviteErr) {
      if (isFirebaseTransientError(inviteErr)) {
        transientError = inviteErr;
      }
      console.warn('Invite check notice:', inviteErr);
    }
  }

  // 3. Check direct UID-keyed /users documents (readable when auth_uid or email matches)
  if (authUid) {
    for (const candidateId of [authUid, `user_${authUid}`]) {
      try {
        const directSnap = await getDoc(doc(db, 'users', candidateId));
        if (directSnap.exists()) {
          return { user: normalizeUserDocFromFirestore(directSnap.id, directSnap.data()), transientError: null };
        }
      } catch (err) {
        if (isFirebaseTransientError(err)) {
          transientError = err;
        }
        // Ignore permission-denied on non-existent or unowned candidate IDs
      }
    }
  }

  // 4. For bootstrap admin or already-verified staff, query /users by login_id_normalized or email
  if (emailLower && isInternalSyntheticAuthEmail(emailLower)) {
    const syntheticLoginId = emailLower.slice(0, -(`@${INTERNAL_STAFF_AUTH_DOMAIN}`).length);
    if (syntheticLoginId) {
      try {
        const q = query(
          collection(db, 'users'),
          where('login_id_normalized', '==', syntheticLoginId),
          limit(1)
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          const d = snap.docs[0];
          return { user: normalizeUserDocFromFirestore(d.id, d.data()), transientError: null };
        }
      } catch (err) {
        if (isFirebaseTransientError(err)) {
          transientError = err;
        }
      }
    }
  }

  if (emailLower) {
    const emailCandidates = Array.from(new Set([emailLower, (authEmail || '').trim()].filter(Boolean)));
    for (const candidateEmail of emailCandidates) {
      try {
        const q = query(collection(db, 'users'), where('email', '==', candidateEmail), limit(1));
        const snap = await getDocs(q);
        if (!snap.empty) {
          const d = snap.docs[0];
          return { user: normalizeUserDocFromFirestore(d.id, d.data()), transientError: null };
        }
      } catch (err) {
        if (isFirebaseTransientError(err)) {
          transientError = err;
        }
        // Non-admin unmapped sessions cannot list /users under security rules; expected fallback
      }
    }
  }

  return { user: null, transientError };
}

/**
 * Resolves the authoritative staff user document from Firestore after Firebase Auth sign-in.
 * Supports existing users across fresh browsers even before localStorage or users collection listeners hydrate.
 */
export async function resolveAuthenticatedUserFromFirebase(
  authUid: string,
  authEmail?: string | null
): Promise<User | null> {
  const { user } = await resolveAuthenticatedUserFromFirebaseDetailed(authUid, authEmail);
  return user;
}

/**
 * Persists the authoritative Firebase Auth UID -> Staff User mapping in /userAuthMap/{authUid}
 * so Firestore security rules can enforce RBAC & operator job ownership without relying on client claims.
 * Propagates errors to callers so UID mapping failures are never silently masked.
 */
export async function syncUserAuthMapToFirebase(authUid: string, user: User): Promise<void> {
  if (!authUid || !user?.id) {
    throw new Error('Missing Firebase UID or staff user ID for authorization mapping.');
  }
  const path = `userAuthMap/${authUid}`;
  const normalizedEmail = (user.email || '').trim().toLowerCase();
  const normalizedLoginId = normalizeLoginId(user.login_id_normalized || user.login_id);
  const status = (user.status || (user.is_active !== false ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
  const payload = cleanUndefined({
    auth_uid: authUid,
    userId: user.id,
    email: normalizedEmail,
    ...(normalizedLoginId ? { login_id: normalizedLoginId } : {}),
    name: user.name,
    role: user.role,
    ...(typeof user.custom_role_id === 'string' ? { custom_role_id: user.custom_role_id } : {}),
    status,
    updated_at: new Date().toISOString(),
  });
  try {
    await setDoc(doc(db, 'userAuthMap', authUid), payload, { merge: true });
  } catch (error) {
    if (isPermissionDeniedError(error) && 'login_id' in payload) {
      try {
        await setDoc(doc(db, 'userAuthMap', authUid), stripLoginIdFields(payload), { merge: true });
        return;
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.WRITE, path);
        throw fallbackErr;
      }
    }
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

/**
 * Ensures an active signed-in staff user's `/userAuthMap/{authUid}` identity binding exists
 * and reflects their current `/users/{userId}` role/userId without overriding inactive mappings
 * or bypassing Firestore rules.
 */
export async function ensureUserAuthMapCompatibilityInFirebase(
  authUid: string,
  user: User,
  authEmail?: string | null
): Promise<boolean> {
  if (!authUid || !user?.id) return false;
  if (auth.currentUser && auth.currentUser.uid !== authUid) return false;
  try {
    const mapSnap = await getDoc(doc(db, 'userAuthMap', authUid));
    const authMap = mapSnap.exists()
      ? (mapSnap.data() as AuthMapIdentitySnapshot)
      : null;

    const needsSync = shouldAttemptAuthMapSyncForOperator({
      firebaseAuthUid: authUid,
      firebaseAuthEmail: authEmail ?? auth.currentUser?.email ?? null,
      currentUser: user,
      authMapLoaded: true,
      authMap,
    });

    if (!needsSync) {
      return Boolean(authMap && authMap.status === 'ACTIVE');
    }

    await syncUserAuthMapToFirebase(authUid, user);
    return true;
  } catch (err) {
    console.warn('userAuthMap compatibility check notice:', err);
    return false;
  }
}

/**
 * Writes a non-PII operator/staff activation invite keyed by SHA-256(lowercaseEmail)
 * so first-time account activation can verify eligibility before signing in.
 */
export async function syncOperatorInviteToFirebase(user: User, previousEmail?: string): Promise<void> {
  if (!user?.email || !user?.id) return;
  const cleanEmail = user.email.trim().toLowerCase();
  if (cleanEmail.endsWith('@example.com')) return;
  try {
    if (previousEmail && previousEmail.trim().toLowerCase() !== cleanEmail) {
      await deleteOperatorInviteFromFirebase(previousEmail);
    }
    const inviteId = await sha256Hex(cleanEmail);
    const status = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    await setDoc(
      doc(db, 'operatorInvites', inviteId),
      cleanUndefined({
        userId: user.id,
        name: user.name,
        initials: user.initials,
        role: user.role,
        status,
        password_configured: Boolean(user.password_configured),
        is_operator: isOperatorRole(user.role),
        updated_at: new Date().toISOString(),
      }),
      { merge: true }
    );
  } catch (error) {
    console.warn('Operator invite sync notice:', error);
  }
}

/**
 * Updates only password_configured + updated_at on an existing operatorInvites record,
 * matching non-admin Firestore update rules.
 */
export async function markOperatorInvitePasswordConfigured(email: string): Promise<void> {
  if (!email) return;
  const cleanEmail = email.trim().toLowerCase();
  if (cleanEmail.endsWith('@example.com')) return;
  try {
    const inviteId = await sha256Hex(cleanEmail);
    const ref = doc(db, 'operatorInvites', inviteId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    await updateDoc(ref, {
      password_configured: true,
      updated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.warn('Operator invite password status update notice:', error);
  }
}

export async function deleteOperatorInviteFromFirebase(email: string): Promise<void> {
  if (!email) return;
  try {
    const inviteId = await sha256Hex(email.trim().toLowerCase());
    await deleteDoc(doc(db, 'operatorInvites', inviteId));
  } catch (error) {
    console.warn('Operator invite cleanup notice:', error);
  }
}

export interface OperatorInviteRecord {
  userId: string;
  name?: string;
  initials?: string;
  role: string;
  status: string;
  password_configured?: boolean;
}

/**
 * Looks up a single hashed invite doc by exact SHA-256(email) during first-time account activation.
 */
export async function checkOperatorInviteByEmail(email: string): Promise<OperatorInviteRecord | null> {
  if (!email) return null;
  try {
    const inviteId = await sha256Hex(email.trim().toLowerCase());
    const snap = await getDoc(doc(db, 'operatorInvites', inviteId));
    if (!snap.exists()) return null;
    return snap.data() as OperatorInviteRecord;
  } catch (error) {
    console.warn('Operator invite lookup notice:', error);
    return null;
  }
}





