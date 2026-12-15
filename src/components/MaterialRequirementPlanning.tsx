/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Boxes,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  Download,
  FilePlus2,
  Hammer,
  Layers,
  LayoutDashboard,
  Package,
  RefreshCw,
  Search,
  ShoppingCart,
  Sliders,
  TrendingUp,
  Wrench,
} from 'lucide-react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  doc,
  DocumentReference,
  onSnapshot,
  orderBy,
  query,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../db/firebase';
import { syncUserAuthMapToFirebase } from '../db/firebaseService';
import { fetchHardwareDashboardProjection, HARDWARE_COLLECTIONS } from '../db/hardwareService';
import {
  createPurchaseRequisitionTransaction,
  parseFriendlyWoodError,
  syncOrderFlowBomsTransaction,
  updatePurchaseRequisitionStatusTransaction,
  WOOD_COLLECTIONS,
} from '../db/woodService';
import { isWoodMrpOperator } from '../permissions';
import {
  AuthMapIdentitySnapshot,
  evaluateWoodProtectedFeedSubscription,
  isBootstrapOwnerFirebaseSession,
  pruneWoodProtectedCollectionErrors,
  shouldAttemptAuthMapSyncForOperator,
} from './mrpSubscriptionGating';
import {
  Customer,
  HardwareDashboardProjection,
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  HardwarePermissionsMap,
  HardwareStaffMember,
  HardwareSupplier,
  Order,
  ProjectBOMRecord,
  PurchaseRequisitionRecord,
  PurchaseRequisitionStatus,
  StatusLog,
  User,
  WoodAllocation,
  WoodItemV2,
  WoodLedgerTransaction,
  WoodSupplier,
} from '../types';
import {
  ConsumptionLog,
  HardwareItem,
  isConfirmedSeededConsumptionLogDoc,
  isConfirmedSeededHardwareDoc,
  isConfirmedSeededWoodDoc,
  WoodItem,
} from './mrpHelpers';
import {
  createEmptyHardwarePermissions,
  hasAnyHardwareCapability,
  hasAnyHardwareViewCapability,
  hasHardwareCapability,
} from './hardwarePermissions';
import { roundCurrency, roundQty } from './hardwareAccounting';
import {
  computeWoodFreeStock,
  computeWoodLedgerFlowTotals,
  computeWoodStockStatus,
  normalizeWoodItemForUI,
} from './woodAccounting';
import {
  buildConsolidatedPurchaseRequisitionDraft,
  evaluateConsolidatedMrpDemand,
  extractConfirmedOrderFlowProductLines,
  findLinkedHardwareJobForLine,
  formatConsolidatedPurchaseRequisitionCsv,
} from './mrpBomHelpers';
import {
  formatDateTimeShort,
  formatINR,
  formatQtyNum,
  normalizeHardwareItemForUI,
  todayISTDateString,
} from './hardware/hardwareUIServiceBoundary';
import { FeedbackBanner, HardwareEmptyState, HardwareModal } from './hardware/HardwareUICommon';
import HardwareManagementModule from './hardware/HardwareManagementModule';
import { WoodCatalogPanel } from './wood/WoodCatalogPanel';
import { WoodPurchasesPanel } from './wood/WoodPurchasesPanel';
import { WoodOperationsPanel } from './wood/WoodOperationsPanel';
import { WoodLedgerAndTrendsPanel } from './wood/WoodLedgerAndTrendsPanel';
import { BomOrdersPanel } from './wood/BomOrdersPanel';

export interface MaterialRequirementPlanningProps {
  selectedOrderId: string;
  orders: Order[];
  customers?: Customer[];
  onOrderUpdate?: (updatedOrder: Order, newLog?: StatusLog) => void;
  currentUser?: User | null;
  hardwarePermissions?: HardwarePermissionsMap;
  hardwareIsSuperAdmin?: boolean;
}

type TopMrpTab = 'dashboard' | 'bom' | 'wood' | 'hardware';
type WoodSubTab =
  | 'catalog'
  | 'purchases'
  | 'consumption_returns'
  | 'adjustments'
  | 'suppliers'
  | 'ledger'
  | 'price_trends';

const READINESS_PILL_MAP: Record<string, string> = {
  'Issued / Fulfilled': 'bg-emerald-50 text-emerald-800 border-emerald-200',
  'Reserved & Ready': 'bg-sky-50 text-sky-800 border-sky-200',
  'Ready for Production': 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'Partially Available': 'bg-amber-50 text-amber-800 border-amber-200',
  'Procurement Required': 'bg-red-50 text-red-800 border-red-200',
  'No Requirements': 'bg-stone-100 text-stone-600 border-stone-200',
};

export default function MaterialRequirementPlanning({
  selectedOrderId,
  orders,
  customers = [],
  onOrderUpdate,
  currentUser = null,
  hardwarePermissions,
  hardwareIsSuperAdmin = false,
}: MaterialRequirementPlanningProps) {
  const [activeTab, setActiveTab] = useState<TopMrpTab>('dashboard');
  const [woodSubTab, setWoodSubTab] = useState<WoodSubTab>('catalog');
  const [preselectedPurchaseWoodId, setPreselectedPurchaseWoodId] = useState<string>('');

  const [includeDispatchedLines, setIncludeDispatchedLines] = useState(false);
  const [dashboardOrderSearch, setDashboardOrderSearch] = useState('');
  const [activeOrderId, setActiveOrderId] = useState<string>(
    selectedOrderId || (orders.length > 0 ? orders[0].id : '')
  );

  // Live Firestore collections
  const [woodItems, setWoodItems] = useState<WoodItemV2[]>([]);
  const [woodSuppliers, setWoodSuppliers] = useState<WoodSupplier[]>([]);
  const [woodLedger, setWoodLedger] = useState<WoodLedgerTransaction[]>([]);
  const [woodAllocations, setWoodAllocations] = useState<WoodAllocation[]>([]);
  const [consumptionLogs, setConsumptionLogs] = useState<ConsumptionLog[]>([]);
  const [bomByProjectId, setBomByProjectId] = useState<Map<string, ProjectBOMRecord>>(
    () => new Map()
  );

  // Hardware least-privilege state
  const [hardwareItems, setHardwareItems] = useState<HardwareItemV2[]>([]);
  const [hardwareJobs, setHardwareJobs] = useState<HardwareJob[]>([]);
  const [hardwareAllocations, setHardwareAllocations] = useState<HardwareIssueAllocation[]>([]);
  const [hardwareStaff, setHardwareStaff] = useState<HardwareStaffMember[]>([]);
  const [hardwareSuppliers, setHardwareSuppliers] = useState<HardwareSupplier[]>([]);
  const [purchaseRequisitions, setPurchaseRequisitions] = useState<PurchaseRequisitionRecord[]>([]);
  const [hwDashboardProjection, setHwDashboardProjection] =
    useState<HardwareDashboardProjection | null>(null);

  const [syncingBoms, setSyncingBoms] = useState(false);
  const [consolidatedReqModalOpen, setConsolidatedReqModalOpen] = useState(false);
  const [creatingReq, setCreatingReq] = useState(false);
  const [reqNotes, setReqNotes] = useState('');
  const [updatingReqId, setUpdatingReqId] = useState<string | null>(null);

  const [collectionErrors, setCollectionErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'info' | 'warning';
    message: string;
  } | null>(null);

  const [authSessionState, setAuthSessionState] = useState<{
    uid: string | null;
    email: string | null;
    emailVerified: boolean;
  }>(() => ({
    uid: auth.currentUser?.uid ?? null,
    email: auth.currentUser?.email ?? null,
    emailVerified: Boolean(auth.currentUser?.emailVerified),
  }));

  const [woodAuthMapState, setWoodAuthMapState] = useState<{
    uid: string | null;
    loaded: boolean;
    map: AuthMapIdentitySnapshot | null;
  }>({
    uid: null,
    loaded: false,
    map: null,
  });

  const attemptedAuthMapSyncKeyRef = useRef<string | null>(null);

  const effectiveHwPerms = hardwarePermissions ?? createEmptyHardwarePermissions();
  const isWoodAdmin = useMemo(() => {
    if (hardwareIsSuperAdmin) return true;
    const role = String(currentUser?.role || '').trim().toLowerCase();
    return role === 'super_admin' || role === 'admin';
  }, [currentUser?.role, hardwareIsSuperAdmin]);
  const isWoodOperatorUser = useMemo(() => isWoodMrpOperator(currentUser), [currentUser]);

  // Reactive Firebase Auth session state for Firestore listener gating
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (fbUser) => {
      const nextUid = fbUser?.uid ?? null;
      const nextEmail = fbUser?.email ?? null;
      const nextVerified = Boolean(fbUser?.emailVerified);
      setAuthSessionState((prev) =>
        prev.uid === nextUid &&
        prev.email === nextEmail &&
        prev.emailVerified === nextVerified
          ? prev
          : { uid: nextUid, email: nextEmail, emailVerified: nextVerified }
      );
    });
    return () => unsub();
  }, []);

  const hasFirebaseCurrentUser = Boolean(
    auth.currentUser && authSessionState.uid && auth.currentUser.uid === authSessionState.uid
  );

  // Observe /userAuthMap/{uid} for non-owner Wood MRP operators so protected listeners
  // only start once Firestore security identity binding is active and aligned.
  useEffect(() => {
    const firebaseUid = authSessionState.uid;
    if (
      !isWoodOperatorUser ||
      !hasFirebaseCurrentUser ||
      !firebaseUid ||
      isBootstrapOwnerFirebaseSession(authSessionState)
    ) {
      setWoodAuthMapState({ uid: null, loaded: false, map: null });
      return;
    }

    let cancelled = false;
    setWoodAuthMapState({ uid: firebaseUid, loaded: false, map: null });

    const unsub = onSnapshot(
      doc(db, 'userAuthMap', firebaseUid),
      (snap) => {
        if (cancelled) return;
        const mapData = snap.exists() ? (snap.data() as AuthMapIdentitySnapshot) : null;
        setWoodAuthMapState({ uid: firebaseUid, loaded: true, map: mapData });

        if (
          currentUser &&
          shouldAttemptAuthMapSyncForOperator({
            firebaseAuthUid: firebaseUid,
            firebaseAuthEmail: authSessionState.email,
            currentUser,
            authMapLoaded: true,
            authMap: mapData,
          })
        ) {
          const syncKey = `${firebaseUid}|${currentUser.id}|${currentUser.role}|${currentUser.status || ''}`;
          if (attemptedAuthMapSyncKeyRef.current !== syncKey) {
            attemptedAuthMapSyncKeyRef.current = syncKey;
            void syncUserAuthMapToFirebase(firebaseUid, currentUser).catch(() => {
              // Fail closed: keep protected feeds blocked when /userAuthMap sync is rejected
            });
          }
        }
      },
      () => {
        if (cancelled) return;
        setWoodAuthMapState({ uid: firebaseUid, loaded: true, map: null });
      }
    );

    return () => {
      cancelled = true;
      unsub();
    };
  }, [
    authSessionState,
    currentUser,
    hasFirebaseCurrentUser,
    isWoodOperatorUser,
  ]);

  const woodAuthMapLoadedForUid =
    woodAuthMapState.loaded && woodAuthMapState.uid === authSessionState.uid;
  const woodAuthMapForUid =
    woodAuthMapState.uid === authSessionState.uid ? woodAuthMapState.map : null;

  const woodProtectedFeedGate = useMemo(
    () =>
      evaluateWoodProtectedFeedSubscription({
        isWoodOperatorUser,
        hasFirebaseCurrentUser,
        firebaseSession: authSessionState,
        currentUser,
        authMapLoaded: woodAuthMapLoadedForUid,
        authMap: woodAuthMapForUid,
      }),
    [
      authSessionState,
      currentUser,
      hasFirebaseCurrentUser,
      isWoodOperatorUser,
      woodAuthMapForUid,
      woodAuthMapLoadedForUid,
    ]
  );

  const canSubscribeWoodProtectedFeeds = woodProtectedFeedGate.canSubscribeWoodProtectedFeeds;

  const canReadHardwareMaster =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, [
      'items.view',
      'purchases.view',
      'issues.view',
      'returns.view',
      'jobs.view',
      'reports.view',
      'ledger.view',
    ]);
  const canReadHardwareSuppliers =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, [
      'suppliers.view',
      'purchases.view',
      'items.manage',
      'purchases.create',
    ]);
  const canSeeHardwareValuation =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, ['reports.view', 'purchases.view', 'ledger.view']);
  const canAccessHardwareTab =
    hardwareIsSuperAdmin || hasAnyHardwareViewCapability(effectiveHwPerms);
  const canManageHardwareJobs =
    hardwareIsSuperAdmin || hasHardwareCapability(effectiveHwPerms, 'jobs.manage');
  const canIssueHardware =
    hardwareIsSuperAdmin || hasHardwareCapability(effectiveHwPerms, 'issues.create');
  const canOverrideNegativeHardware =
    hardwareIsSuperAdmin || hasHardwareCapability(effectiveHwPerms, 'issues.override_negative');
  const canReturnHardware =
    hardwareIsSuperAdmin || hasHardwareCapability(effectiveHwPerms, 'returns.create');
  const canViewHardwareJobs =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, ['jobs.view', 'issues.view', 'returns.view']);
  const canViewHardwareAllocations =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, ['issues.view', 'returns.view']);
  const canViewHardwareStaff =
    hardwareIsSuperAdmin ||
    hasAnyHardwareCapability(effectiveHwPerms, [
      'staff.view',
      'staff.manage',
      'permissions.manage',
      'issues.view',
      'returns.view',
    ]);
  const canViewHardwareDashboard =
    hardwareIsSuperAdmin || hasHardwareCapability(effectiveHwPerms, 'dashboard.view');

  const notify = useCallback(
    (type: 'success' | 'error' | 'info' | 'warning', message: string) => {
      setFeedback({ type, message });
    },
    []
  );

  // Sync external selectedOrderId
  useEffect(() => {
    if (selectedOrderId) {
      setActiveOrderId(selectedOrderId);
    }
  }, [selectedOrderId]);

  useEffect(() => {
    if (activeTab === 'hardware' && !canAccessHardwareTab) {
      setActiveTab('dashboard');
    }
  }, [activeTab, canAccessHardwareTab]);

  // Real-time Firestore subscriptions for Wood-operator-protected collections:
  // - mrp_wood_suppliers
  // - mrp_wood_ledger
  // - mrp_wood_allocations
  // - mrp_purchase_requisitions
  useEffect(() => {
    if (!canSubscribeWoodProtectedFeeds || !auth.currentUser) {
      setWoodSuppliers([]);
      setWoodLedger([]);
      setWoodAllocations([]);
      setPurchaseRequisitions([]);
      setCollectionErrors((prev) => pruneWoodProtectedCollectionErrors(prev));
      return;
    }

    let cancelled = false;
    const setErr = (key: string, err: unknown, op: OperationType, path: string) => {
      if (cancelled) return;
      const info = handleFirestoreError(err, op, path);
      setCollectionErrors((prev) => ({ ...prev, [key]: info.error }));
    };
    const clearErr = (key: string) => {
      if (cancelled) return;
      setCollectionErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const unsubs: Array<() => void> = [];

    // 1. Wood Suppliers (Wood MRP operators only)
    unsubs.push(
      onSnapshot(
        collection(db, WOOD_COLLECTIONS.suppliers),
        (snapshot) => {
          if (cancelled) return;
          clearErr('woodSuppliers');
          const list = snapshot.docs
            .map((d) => ({ ...(d.data() as WoodSupplier), id: d.id }))
            .sort((a, b) => a.name.localeCompare(b.name));
          setWoodSuppliers(list);
        },
        (error) => setErr('woodSuppliers', error, OperationType.LIST, WOOD_COLLECTIONS.suppliers)
      )
    );

    // 2. Wood Immutable Ledger (Wood MRP operators only)
    unsubs.push(
      onSnapshot(
        query(collection(db, WOOD_COLLECTIONS.ledger), orderBy('created_at', 'desc')),
        (snapshot) => {
          if (cancelled) return;
          clearErr('woodLedger');
          const list = snapshot.docs
            .map((d) => ({ ...(d.data() as WoodLedgerTransaction), id: d.id }))
            .sort((a, b) => {
              const dateCmp = String(b.created_at || '').localeCompare(String(a.created_at || ''));
              if (dateCmp !== 0) return dateCmp;
              return (b.ledger_sequence || 0) - (a.ledger_sequence || 0);
            });
          setWoodLedger(list);
        },
        (error) => setErr('woodLedger', error, OperationType.LIST, WOOD_COLLECTIONS.ledger)
      )
    );

    // 3. Wood Allocations (Wood MRP operators only)
    unsubs.push(
      onSnapshot(
        collection(db, WOOD_COLLECTIONS.allocations),
        (snapshot) => {
          if (cancelled) return;
          clearErr('woodAllocations');
          const list = snapshot.docs
            .map((d) => ({ ...(d.data() as WoodAllocation), id: d.id }))
            .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
          setWoodAllocations(list);
        },
        (error) =>
          setErr('woodAllocations', error, OperationType.LIST, WOOD_COLLECTIONS.allocations)
      )
    );

    // 4. Persistent Purchase Requisitions (Wood MRP operators only)
    unsubs.push(
      onSnapshot(
        query(
          collection(db, WOOD_COLLECTIONS.purchaseRequisitions),
          orderBy('created_at', 'desc')
        ),
        (snapshot) => {
          if (cancelled) return;
          clearErr('purchaseRequisitions');
          const list = snapshot.docs.map((d) => ({
            ...(d.data() as PurchaseRequisitionRecord),
            id: d.id,
          }));
          setPurchaseRequisitions(list);
        },
        (error) =>
          setErr(
            'purchaseRequisitions',
            error,
            OperationType.LIST,
            WOOD_COLLECTIONS.purchaseRequisitions
          )
      )
    );

    return () => {
      cancelled = true;
      unsubs.forEach((fn) => fn());
    };
  }, [canSubscribeWoodProtectedFeeds, authSessionState.uid]);

  // Real-time Firestore subscriptions (Staff-readable Wood Master/BOMs & capability-scoped Hardware)
  useEffect(() => {
    try {
      localStorage.removeItem('mrp_hardware_v2');
      localStorage.removeItem('mrp_wood_v2');
      localStorage.removeItem('mrp_consumption_logs');
    } catch {
      // Ignore storage unavailability
    }

    let cancelled = false;

    const purgeSeededDocs = async (refs: DocumentReference[], pathLabel: string) => {
      if (refs.length === 0) return;
      try {
        const batch = writeBatch(db);
        refs.forEach((ref) => batch.delete(ref));
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, pathLabel);
      }
    };

    const setErr = (key: string, err: unknown, op: OperationType, path: string) => {
      if (cancelled) return;
      const info = handleFirestoreError(err, op, path);
      setCollectionErrors((prev) => ({ ...prev, [key]: info.error }));
    };
    const clearErr = (key: string) => {
      if (cancelled) return;
      setCollectionErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const unsubs: Array<() => void> = [];

    if (hasFirebaseCurrentUser) {
      // 1. Wood Master (verified staff & Wood operators)
      unsubs.push(
        onSnapshot(
          collection(db, WOOD_COLLECTIONS.items),
          (snapshot) => {
            if (cancelled) return;
            clearErr('wood');
            const seededRefs: DocumentReference[] = [];
            const items: WoodItemV2[] = [];
            snapshot.docs.forEach((docSnap) => {
              const raw = { ...(docSnap.data() as WoodItem), id: docSnap.id };
              if (isConfirmedSeededWoodDoc(docSnap.id, raw)) {
                seededRefs.push(docSnap.ref);
              } else {
                items.push(normalizeWoodItemForUI(raw));
              }
            });
            items.sort((a, b) => a.name.localeCompare(b.name));
            setWoodItems(items);
            if (seededRefs.length > 0 && isWoodAdmin) {
              void purgeSeededDocs(seededRefs, WOOD_COLLECTIONS.items);
            }
          },
          (error) => setErr('wood', error, OperationType.LIST, WOOD_COLLECTIONS.items)
        )
      );

      // 2. Legacy Consumption Logs (preserved & combined)
      unsubs.push(
        onSnapshot(
          collection(db, WOOD_COLLECTIONS.consumptionLogs),
          (snapshot) => {
            if (cancelled) return;
            clearErr('consumptionLogs');
            const seededRefs: DocumentReference[] = [];
            const logs: ConsumptionLog[] = [];
            snapshot.docs.forEach((docSnap) => {
              const raw = { ...(docSnap.data() as ConsumptionLog), id: docSnap.id };
              if (isConfirmedSeededConsumptionLogDoc(docSnap.id, raw)) {
                seededRefs.push(docSnap.ref);
              } else {
                logs.push(raw);
              }
            });
            logs.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
            setConsumptionLogs(logs);
            if (seededRefs.length > 0 && isWoodAdmin) {
              void purgeSeededDocs(seededRefs, WOOD_COLLECTIONS.consumptionLogs);
            }
          },
          (error) =>
            setErr('consumptionLogs', error, OperationType.LIST, WOOD_COLLECTIONS.consumptionLogs)
        )
      );

      // 3. Project BOMs
      unsubs.push(
        onSnapshot(
          collection(db, WOOD_COLLECTIONS.boms),
          (snapshot) => {
            if (cancelled) return;
            clearErr('boms');
            const map = new Map<string, ProjectBOMRecord>();
            snapshot.docs.forEach((d) => {
              const raw = d.data() as ProjectBOMRecord;
              map.set(d.id, {
                ...raw,
                projectId: raw.projectId || d.id,
                items: Array.isArray(raw.items) ? raw.items : [],
              });
            });
            setBomByProjectId(map);
          },
          (error) => setErr('boms', error, OperationType.LIST, WOOD_COLLECTIONS.boms)
        )
      );
    } else {
      setWoodItems([]);
      setConsumptionLogs([]);
      setBomByProjectId(new Map());
      setCollectionErrors((prev) =>
        pruneWoodProtectedCollectionErrors(prev, ['wood', 'consumptionLogs', 'boms'])
      );
    }

    // 4. Hardware Items (strictly capability-gated)
    if (hasFirebaseCurrentUser && canReadHardwareMaster) {
      const canSeeRates =
        canSeeHardwareValuation ||
        hardwareIsSuperAdmin ||
        hasAnyHardwareCapability(effectiveHwPerms, ['items.manage', 'issues.create']);
      unsubs.push(
        onSnapshot(
          collection(db, HARDWARE_COLLECTIONS.items),
          (snapshot) => {
            if (cancelled) return;
            clearErr('hardware');
            const seededRefs: DocumentReference[] = [];
            const list: HardwareItemV2[] = [];
            snapshot.docs.forEach((docSnap) => {
              const raw = { ...(docSnap.data() as HardwareItem), id: docSnap.id };
              if (isConfirmedSeededHardwareDoc(docSnap.id, raw)) {
                seededRefs.push(docSnap.ref);
              } else {
                const normalized = normalizeHardwareItemForUI(raw);
                list.push(
                  canSeeRates
                    ? normalized
                    : {
                        ...normalized,
                        unit_cost: 0,
                        avg_unit_cost: 0,
                        stock_value: 0,
                        latest_unit_cost: 0,
                        first_purchase_rate: null,
                        previous_purchase_rate: null,
                      }
                );
              }
            });
            list.sort((a, b) => a.name.localeCompare(b.name));
            setHardwareItems(list);
            if (seededRefs.length > 0 && hardwareIsSuperAdmin) {
              void purgeSeededDocs(seededRefs, HARDWARE_COLLECTIONS.items);
            }
          },
          (error) => setErr('hardware', error, OperationType.LIST, HARDWARE_COLLECTIONS.items)
        )
      );
    } else {
      setHardwareItems([]);
      clearErr('hardware');
    }

    // 5. Hardware Jobs (strictly capability-gated)
    if (hasFirebaseCurrentUser && canViewHardwareJobs) {
      unsubs.push(
        onSnapshot(
          collection(db, HARDWARE_COLLECTIONS.jobs),
          (snapshot) => {
            if (cancelled) return;
            clearErr('hardwareJobs');
            const list = snapshot.docs
              .map((d) => ({ ...(d.data() as HardwareJob), id: d.id }))
              .sort((a, b) =>
                String(b.job_number || '').localeCompare(String(a.job_number || ''))
              );
            setHardwareJobs(list);
          },
          (error) => setErr('hardwareJobs', error, OperationType.LIST, HARDWARE_COLLECTIONS.jobs)
        )
      );
    } else {
      setHardwareJobs([]);
      clearErr('hardwareJobs');
    }

    // 6. Hardware Issue Allocations (strictly capability-gated)
    if (hasFirebaseCurrentUser && canViewHardwareAllocations) {
      unsubs.push(
        onSnapshot(
          collection(db, HARDWARE_COLLECTIONS.allocations),
          (snapshot) => {
            if (cancelled) return;
            clearErr('hardwareAllocations');
            const list = snapshot.docs
              .map((d) => ({ ...(d.data() as HardwareIssueAllocation), id: d.id }))
              .sort((a, b) =>
                String(b.created_at || '').localeCompare(String(a.created_at || ''))
              );
            setHardwareAllocations(list);
          },
          (error) =>
            setErr(
              'hardwareAllocations',
              error,
              OperationType.LIST,
              HARDWARE_COLLECTIONS.allocations
            )
        )
      );
    } else {
      setHardwareAllocations([]);
      clearErr('hardwareAllocations');
    }

    // 7. Hardware Staff (strictly capability-gated)
    if (hasFirebaseCurrentUser && canViewHardwareStaff) {
      unsubs.push(
        onSnapshot(
          collection(db, HARDWARE_COLLECTIONS.staff),
          (snapshot) => {
            if (cancelled) return;
            clearErr('hardwareStaff');
            const list = snapshot.docs
              .map((d) => ({ ...(d.data() as HardwareStaffMember), id: d.id }))
              .sort((a, b) => a.name.localeCompare(b.name));
            setHardwareStaff(list);
          },
          (error) => setErr('hardwareStaff', error, OperationType.LIST, HARDWARE_COLLECTIONS.staff)
        )
      );
    } else {
      setHardwareStaff([]);
      clearErr('hardwareStaff');
    }

    // 8. Hardware Server Dashboard Projection (fallback when user has dashboard.view only)
    if (hasFirebaseCurrentUser && canViewHardwareDashboard && !canReadHardwareMaster) {
      void fetchHardwareDashboardProjection(db)
        .then((proj) => {
          if (!cancelled) setHwDashboardProjection(proj);
        })
        .catch(() => {
          // Non-fatal: dashboard Cloud Function may not be deployed yet in local/dev
          if (!cancelled) setHwDashboardProjection(null);
        });
    } else {
      setHwDashboardProjection(null);
    }

    // 9. Hardware Suppliers (strictly capability-gated for purchase requisition contact/GST enrichment)
    if (hasFirebaseCurrentUser && canReadHardwareSuppliers) {
      unsubs.push(
        onSnapshot(
          collection(db, HARDWARE_COLLECTIONS.suppliers),
          (snapshot) => {
            if (cancelled) return;
            clearErr('hardwareSuppliers');
            const list = snapshot.docs
              .map((d) => ({ ...(d.data() as HardwareSupplier), id: d.id }))
              .sort((a, b) => a.name.localeCompare(b.name));
            setHardwareSuppliers(list);
          },
          (error) =>
            setErr('hardwareSuppliers', error, OperationType.LIST, HARDWARE_COLLECTIONS.suppliers)
        )
      );
    } else {
      setHardwareSuppliers([]);
      clearErr('hardwareSuppliers');
    }

    return () => {
      cancelled = true;
      unsubs.forEach((fn) => fn());
    };
  }, [
    authSessionState.uid,
    canReadHardwareMaster,
    canReadHardwareSuppliers,
    canSeeHardwareValuation,
    canViewHardwareAllocations,
    canViewHardwareDashboard,
    canViewHardwareJobs,
    canViewHardwareStaff,
    effectiveHwPerms,
    hardwareIsSuperAdmin,
    hasFirebaseCurrentUser,
    isWoodAdmin,
  ]);

  // Extract Confirmed OrderFlow Product Lines
  const allOrderLines = useMemo(
    () =>
      extractConfirmedOrderFlowProductLines(orders, customers, {
        includeDispatched: includeDispatchedLines,
      }),
    [orders, customers, includeDispatchedLines]
  );

  const activeOrderLinesForDashboard = useMemo(
    () =>
      extractConfirmedOrderFlowProductLines(orders, customers, {
        includeDispatched: false,
      }),
    [orders, customers]
  );

  // Auto-select valid activeOrderId if current is empty or missing
  useEffect(() => {
    if (allOrderLines.length === 0) return;
    if (!activeOrderId || !allOrderLines.some((l) => l.order_id === activeOrderId)) {
      const preferred =
        selectedOrderId && allOrderLines.some((l) => l.order_id === selectedOrderId)
          ? selectedOrderId
          : allOrderLines[0].order_id;
      setActiveOrderId(preferred);
    }
  }, [activeOrderId, allOrderLines, selectedOrderId]);

  // Dashboard aggregates
  const activeWoodItems = useMemo(
    () => woodItems.filter((w) => !w.is_archived),
    [woodItems]
  );
  const activeHardwareItems = useMemo(
    () => hardwareItems.filter((h) => !h.is_archived),
    [hardwareItems]
  );

  const woodStats = useMemo(() => {
    let totalOnHand = 0;
    let totalReserved = 0;
    let totalFree = 0;
    let totalValue = 0;
    const lowItems: WoodItemV2[] = [];

    for (const w of activeWoodItems) {
      const onHand = Number(w.available_stock) || 0;
      const reserved = Number(w.reserved_stock) || 0;
      totalOnHand = roundQty(totalOnHand + onHand);
      totalReserved = roundQty(totalReserved + reserved);
      totalFree = roundQty(totalFree + computeWoodFreeStock(w));
      totalValue = roundCurrency(
        totalValue +
          (typeof w.stock_value === 'number' && Number.isFinite(w.stock_value)
            ? Math.max(0, w.stock_value)
            : onHand * (Number(w.avg_unit_cost ?? w.unit_cost) || 0))
      );
      if (computeWoodStockStatus(onHand, w.low_threshold) !== 'ADEQUATE') {
        lowItems.push(w);
      }
    }

    const { totalPurchasesValue, totalConsumedValue } = computeWoodLedgerFlowTotals(woodLedger);

    return {
      skuCount: activeWoodItems.length,
      totalOnHand,
      totalReserved,
      totalFree,
      totalValue,
      lowItems,
      totalPurchasesValue,
      totalConsumedValue,
    };
  }, [activeWoodItems, woodLedger]);

  const hardwareStats = useMemo(() => {
    if (canReadHardwareMaster) {
      const totalStockUnits = activeHardwareItems.reduce(
        (acc, h) => acc + (Number(h.available_stock) || 0),
        0
      );
      const totalValue = activeHardwareItems.reduce((acc, h) => {
        const v =
          typeof h.stock_value === 'number' && Number.isFinite(h.stock_value)
            ? Math.max(0, h.stock_value)
            : Math.max(0, Number(h.available_stock) || 0) *
              Math.max(0, Number(h.avg_unit_cost ?? h.unit_cost) || 0);
        return acc + v;
      }, 0);
      const lowItems = activeHardwareItems.filter(
        (h) => (Number(h.available_stock) || 0) <= (Number(h.low_threshold) || 0)
      );
      return {
        skuCount: activeHardwareItems.length,
        totalStockUnits: roundQty(totalStockUnits),
        totalValue: roundCurrency(totalValue),
        lowItems,
        lowCount: lowItems.length,
      };
    }

    if (hwDashboardProjection) {
      return {
        skuCount: hwDashboardProjection.totalActiveItems,
        totalStockUnits: roundQty(hwDashboardProjection.totalStockUnits),
        totalValue: hwDashboardProjection.totalInventoryValue ?? 0,
        lowItems: [] as HardwareItemV2[],
        lowCount:
          (hwDashboardProjection.reorderCount || 0) +
          (hwDashboardProjection.outOfStockCount || 0),
      };
    }

    return {
      skuCount: 0,
      totalStockUnits: 0,
      totalValue: 0,
      lowItems: [] as HardwareItemV2[],
      lowCount: 0,
    };
  }, [activeHardwareItems, canReadHardwareMaster, hwDashboardProjection]);

  // Deterministic cross-order stock allocation & demand evaluation
  const consolidatedDemand = useMemo(
    () =>
      evaluateConsolidatedMrpDemand({
        orderLines: activeOrderLinesForDashboard,
        bomByProjectId,
        woodInventory: woodItems,
        hardwareInventory: hardwareItems,
        woodAllocations,
        hardwareAllocations,
        hardwareJobs,
      }),
    [
      activeOrderLinesForDashboard,
      bomByProjectId,
      hardwareAllocations,
      hardwareItems,
      hardwareJobs,
      woodAllocations,
      woodItems,
    ]
  );

  const bomPanelConsolidatedDemand = useMemo(
    () =>
      includeDispatchedLines
        ? evaluateConsolidatedMrpDemand({
            orderLines: allOrderLines,
            bomByProjectId,
            woodInventory: woodItems,
            hardwareInventory: hardwareItems,
            woodAllocations,
            hardwareAllocations,
            hardwareJobs,
          })
        : consolidatedDemand,
    [
      allOrderLines,
      bomByProjectId,
      consolidatedDemand,
      hardwareAllocations,
      hardwareItems,
      hardwareJobs,
      includeDispatchedLines,
      woodAllocations,
      woodItems,
    ]
  );

  const consolidatedRequisitionDraft = useMemo(
    () =>
      buildConsolidatedPurchaseRequisitionDraft({
        scope: 'consolidated',
        allOrderLines: activeOrderLinesForDashboard,
        bomByProjectId,
        woodInventory: woodItems,
        hardwareInventory: hardwareItems,
        woodAllocations,
        hardwareAllocations,
        hardwareJobs,
        woodSuppliers,
        hardwareSuppliers,
        canSeeHardwareValuation,
      }),
    [
      activeOrderLinesForDashboard,
      bomByProjectId,
      canSeeHardwareValuation,
      hardwareAllocations,
      hardwareItems,
      hardwareJobs,
      hardwareSuppliers,
      woodAllocations,
      woodItems,
      woodSuppliers,
    ]
  );

  // Evaluate BOM readiness across all active OrderFlow lines using cross-order summaries
  const orderBomRows = useMemo(() => {
    const q = dashboardOrderSearch.trim().toLowerCase();
    return activeOrderLinesForDashboard
      .map((line) => {
        const bomRecord = bomByProjectId.get(line.order_id);
        const bomItems = bomRecord?.items || [];
        const linkedJob = findLinkedHardwareJobForLine(line, hardwareJobs);
        const summary = consolidatedDemand.orderSummariesByOrderId.get(line.order_id) || {
          readiness: 'No Requirements' as const,
          totalLines: 0,
          woodLines: 0,
          hardwareLines: 0,
          satisfiedLines: 0,
          shortageLines: 0,
          unlinkedLines: 0,
          totalEstimatedShortageCost: 0,
          evaluations: [],
        };
        return {
          line,
          bomCount: bomItems.length,
          linkedJob,
          summary,
        };
      })
      .filter((row) => {
        if (!q) return true;
        return (
          row.line.article_no.toLowerCase().includes(q) ||
          row.line.customer_name.toLowerCase().includes(q) ||
          row.line.product_name.toLowerCase().includes(q) ||
          row.summary.readiness.toLowerCase().includes(q)
        );
      });
  }, [
    activeOrderLinesForDashboard,
    bomByProjectId,
    consolidatedDemand,
    dashboardOrderSearch,
    hardwareJobs,
  ]);

  const totalBomShortageOrders = consolidatedDemand.shortageOrderCount;

  const handleSyncOrderFlowBoms = useCallback(async () => {
    if (!isWoodOperatorUser) return;
    setSyncingBoms(true);
    try {
      const res = await syncOrderFlowBomsTransaction({
        actor: currentUser,
        orders,
        woodInventory: woodItems,
        hardwareInventory: hardwareItems,
      });
      notify(
        'success',
        `OrderFlow BOM sync complete: ${res.createdCount} initialized, ${res.updatedCount} rescaled, ${res.skippedCount} unchanged.`
      );
    } catch (err) {
      notify('error', parseFriendlyWoodError(err));
    } finally {
      setSyncingBoms(false);
    }
  }, [currentUser, hardwareItems, isWoodOperatorUser, notify, orders, woodItems]);

  const handleCreateConsolidatedRequisition = async (initialStatus: 'Draft' | 'Submitted') => {
    if (consolidatedRequisitionDraft.lines.length === 0) return;
    setCreatingReq(true);
    try {
      const created = await createPurchaseRequisitionTransaction({
        actor: currentUser,
        scope: consolidatedRequisitionDraft.scope,
        source_order_ids: consolidatedRequisitionDraft.source_order_ids,
        source_article_nos: consolidatedRequisitionDraft.source_article_nos,
        lines: consolidatedRequisitionDraft.lines,
        total_shortage_lines: consolidatedRequisitionDraft.total_shortage_lines,
        total_estimated_cost: consolidatedRequisitionDraft.total_estimated_cost,
        has_restricted_hardware_costs: consolidatedRequisitionDraft.has_restricted_hardware_costs,
        demand_signature: consolidatedRequisitionDraft.demand_signature,
        notes: reqNotes.trim() || undefined,
        initial_status: initialStatus,
      });
      notify(
        'success',
        `Saved Purchase Requisition ${created.requisition_number} (${created.status}) with ${created.total_shortage_lines} shortage line(s).`
      );
      setReqNotes('');
      setConsolidatedReqModalOpen(false);
    } catch (err) {
      notify('error', parseFriendlyWoodError(err));
    } finally {
      setCreatingReq(false);
    }
  };

  const handleUpdateRequisitionStatus = async (
    reqId: string,
    status: PurchaseRequisitionStatus
  ) => {
    setUpdatingReqId(reqId);
    try {
      const updated = await updatePurchaseRequisitionStatusTransaction({
        actor: currentUser,
        req_id: reqId,
        status,
      });
      notify('success', `Requisition ${updated.requisition_number} updated to ${updated.status}.`);
    } catch (err) {
      notify('error', parseFriendlyWoodError(err));
    } finally {
      setUpdatingReqId(null);
    }
  };

  const handleExportSavedRequisition = (req: PurchaseRequisitionRecord) => {
    const csv = formatConsolidatedPurchaseRequisitionCsv(
      `${req.requisition_number} (${req.scope})`,
      req.lines
    );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${req.requisition_number}_${todayISTDateString()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const totalCombinedAlertCount = woodStats.lowItems.length + hardwareStats.lowCount;
  const totalCombinedValuation = useMemo(() => {
    const hwVal =
      (canReadHardwareMaster || canViewHardwareDashboard) && canSeeHardwareValuation
        ? hardwareStats.totalValue
        : 0;
    return roundCurrency(woodStats.totalValue + hwVal);
  }, [
    canReadHardwareMaster,
    canSeeHardwareValuation,
    canViewHardwareDashboard,
    hardwareStats.totalValue,
    woodStats.totalValue,
  ]);

  // Unified recent movements (Wood V2 ledger + any unmatched legacy consumption logs)
  const recentMovements = useMemo(() => {
    const ledgerIds = new Set(woodLedger.map((tx) => tx.id));
    const woodUnitById = new Map(woodItems.map((w) => [w.id, w.unit]));
    const woodRows = woodLedger.slice(0, 12).map((tx) => ({
      id: tx.id,
      material: tx.item_name,
      category: tx.tx_type,
      reference: tx.article_no || tx.invoice_no || tx.notes || 'Workshop',
      qtyDelta:
        tx.tx_type === 'RESERVE' || tx.tx_type === 'RELEASE'
          ? Number(tx.reserved_delta ?? 0)
          : tx.signed_quantity,
      unit: woodUnitById.get(tx.item_id) || 'units',
      costExclGst: tx.total_cost_excl_gst,
      timestamp: tx.created_at || tx.transaction_date,
    }));

    const legacyRows = consumptionLogs
      .filter((l) => !l.ledger_tx_id || !ledgerIds.has(l.ledger_tx_id))
      .slice(0, 6)
      .map((l) => ({
        id: l.id,
        material: l.itemName,
        category: 'LEGACY_LOG',
        reference: l.orderArticleNo || 'Workshop',
        qtyDelta: -Math.abs(Number(l.quantityConsumed) || 0),
        unit: l.unit,
        costExclGst: undefined as number | undefined,
        timestamp: l.timestamp,
      }));

    return [...woodRows, ...legacyRows]
      .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
      .slice(0, 14);
  }, [consumptionLogs, woodItems, woodLedger]);

  const collectionErrorMessages = Object.entries(collectionErrors);

  return (
    <div className="bg-[#fbfcfa] border border-[#593622]/20 rounded-2xl p-4 sm:p-6 space-y-5 shadow-sm print:hidden">
      {/* MRP HEADER & TOP NAVIGATION */}
      <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4 border-b border-[#593622]/10 pb-4">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-xl bg-[#593622] text-amber-200 shrink-0 shadow-xs">
            <Boxes size={22} />
          </div>
          <div>
            <span className="bg-amber-100/80 text-[#593622] px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-widest inline-block">
              ERP Integrated Workshop
            </span>
            <h2 className="text-xl font-black text-[#593622] tracking-tight font-display mt-0.5 uppercase leading-none">
              Material Requirement Planning (MRP)
            </h2>
            <p className="text-xs text-stone-500 mt-1">
              Wood &amp; Boards V2 ledger, OrderFlow multi-line BOM readiness, purchase requisitions, and Hardware V2 inventory.
            </p>
          </div>
        </div>

        {/* Top Tabs */}
        <div className="flex flex-wrap items-center gap-1 bg-stone-100 p-1 rounded-xl border border-stone-200 self-start xl:self-center">
          <button
            type="button"
            onClick={() => setActiveTab('dashboard')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'dashboard'
                ? 'bg-[#593622] text-white shadow-xs'
                : 'text-stone-600 hover:text-stone-900 hover:bg-white/60'
            }`}
          >
            <LayoutDashboard size={14} />
            Overview
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('bom')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'bom'
                ? 'bg-[#593622] text-white shadow-xs'
                : 'text-stone-600 hover:text-stone-900 hover:bg-white/60'
            }`}
          >
            <ClipboardCheck size={14} />
            BOM &amp; Orders
            {totalBomShortageOrders > 0 && (
              <span className="px-1.5 py-0.2 rounded bg-amber-300 text-[#593622] text-[10px] font-black">
                {totalBomShortageOrders}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('wood')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'wood'
                ? 'bg-[#593622] text-white shadow-xs'
                : 'text-stone-600 hover:text-stone-900 hover:bg-white/60'
            }`}
          >
            <Layers size={14} />
            Wood &amp; Boards MRP
          </button>
          {canAccessHardwareTab && (
            <button
              type="button"
              onClick={() => setActiveTab('hardware')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all cursor-pointer ${
                activeTab === 'hardware'
                  ? 'bg-[#593622] text-white shadow-xs'
                  : 'text-stone-600 hover:text-stone-900 hover:bg-white/60'
              }`}
            >
              <Wrench size={14} />
              Hardware V2
            </button>
          )}
        </div>
      </div>

      {/* Inline Feedback Banner */}
      {feedback && (
        <FeedbackBanner
          type={feedback.type}
          message={feedback.message}
          onDismiss={() => setFeedback(null)}
        />
      )}

      {/* Non-fatal Firestore Listener Warnings */}
      {collectionErrorMessages.length > 0 && (
        <FeedbackBanner
          type="warning"
          message={`Some MRP data feeds could not be loaded: ${collectionErrorMessages
            .map(([k, msg]) => `${k}: ${msg}`)
            .join(' · ')}`}
          onDismiss={() => setCollectionErrors({})}
        />
      )}

      {/* TAB 1: UNIFIED MRP OVERVIEW DASHBOARD */}
      {activeTab === 'dashboard' && (
        <div className="space-y-6">
          {/* 4 Primary KPI Cards */}
          <div
            className={`grid grid-cols-1 sm:grid-cols-2 ${
              canReadHardwareMaster || canViewHardwareDashboard
                ? 'xl:grid-cols-4'
                : 'xl:grid-cols-3'
            } gap-4`}
          >
            {/* Card 1: Wood & Boards Valuation */}
            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-2xs flex items-center justify-between">
              <div>
                <span className="text-[10px] uppercase font-bold tracking-wider text-stone-400 block">
                  Wood &amp; Boards Valuation (Excl. GST)
                </span>
                <strong className="text-2xl font-black text-[#593622] block mt-1 tabular-nums">
                  {formatINR(woodStats.totalValue)}
                </strong>
                <span className="text-[11px] text-stone-500 block mt-0.5 tabular-nums">
                  {woodStats.skuCount} SKUs · {formatQtyNum(woodStats.totalOnHand)} on hand ·{' '}
                  {formatQtyNum(woodStats.totalReserved)} reserved
                </span>
              </div>
              <div className="p-3 bg-stone-100 rounded-xl text-[#593622] border border-stone-200 shrink-0">
                <Hammer size={18} />
              </div>
            </div>

            {/* Card 2: Hardware Inventory & Valuation (Capability-Scoped) */}
            {(canReadHardwareMaster || canViewHardwareDashboard) && (
              <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-2xs flex items-center justify-between">
                <div>
                  <span className="text-[10px] uppercase font-bold tracking-wider text-stone-400 block">
                    Hardware Inventory
                  </span>
                  <strong className="text-2xl font-black text-stone-900 block mt-1 tabular-nums">
                    {formatQtyNum(hardwareStats.totalStockUnits)}{' '}
                    <span className="text-xs font-normal text-stone-500">units</span>
                  </strong>
                  <span className="text-[11px] text-stone-500 block mt-0.5 tabular-nums">
                    {canSeeHardwareValuation
                      ? `${hardwareStats.skuCount} SKUs · Value ${formatINR(
                          hardwareStats.totalValue
                        )}`
                      : `${hardwareStats.skuCount} SKUs · Valuation restricted`}
                  </span>
                </div>
                <div className="p-3 bg-amber-50 rounded-xl text-amber-900 border border-amber-200 shrink-0">
                  <Wrench size={18} />
                </div>
              </div>
            )}

            {/* Card 3: Alerts & BOM Shortages */}
            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-2xs flex items-center justify-between">
              <div>
                <span className="text-[10px] uppercase font-bold tracking-wider text-stone-400 block">
                  Reorder Alerts &amp; Order Shortages
                </span>
                <strong
                  className={`text-2xl font-black block mt-1 tabular-nums ${
                    totalCombinedAlertCount > 0 || totalBomShortageOrders > 0
                      ? 'text-red-700'
                      : 'text-emerald-700'
                  }`}
                >
                  {totalCombinedAlertCount}{' '}
                  <span className="text-xs font-normal text-stone-500">low SKUs</span>
                </strong>
                <span className="text-[11px] text-stone-600 font-semibold block mt-0.5 tabular-nums">
                  {woodStats.lowItems.length} Wood ·{' '}
                  {canReadHardwareMaster || canViewHardwareDashboard
                    ? `${hardwareStats.lowCount} HW · `
                    : ''}
                  {totalBomShortageOrders} order(s) short
                </span>
              </div>
              <div
                className={`p-3 rounded-xl border shrink-0 ${
                  totalCombinedAlertCount > 0 || totalBomShortageOrders > 0
                    ? 'bg-red-50 text-red-800 border-red-200'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                <AlertCircle size={18} />
              </div>
            </div>

            {/* Card 4: Combined MRP Valuation & Flow */}
            <div className="bg-white p-4 rounded-xl border border-stone-200/80 shadow-2xs flex items-center justify-between">
              <div>
                <span className="text-[10px] uppercase font-bold tracking-wider text-stone-400 block">
                  {canSeeHardwareValuation
                    ? 'Total MRP Asset Valuation'
                    : 'Wood Purchases & Consumption'}
                </span>
                <strong className="text-2xl font-black text-[#69422a] block mt-1 tabular-nums">
                  {formatINR(totalCombinedValuation)}
                </strong>
                <span className="text-[11px] text-stone-500 block mt-0.5 tabular-nums">
                  Wood In: {formatINR(woodStats.totalPurchasesValue)} · Out:{' '}
                  {formatINR(woodStats.totalConsumedValue)}
                </span>
              </div>
              <div className="p-3 bg-[#593622]/10 rounded-xl text-[#593622] border border-[#593622]/20 shrink-0">
                <DollarSign size={18} />
              </div>
            </div>
          </div>

          {/* CONFIRMED ORDERFLOW PRODUCT LINES & BOM READINESS */}
          <div className="bg-white border border-stone-200 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-sm font-black uppercase text-[#593622] flex items-center gap-2">
                  <ClipboardCheck size={16} />
                  Confirmed OrderFlow Product Lines &amp; BOM Readiness
                </h3>
                <p className="text-xs text-stone-500 mt-0.5">
                  Live material availability, Wood reservations, and Hardware issue status per active order line.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search
                    size={13}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-stone-400"
                  />
                  <input
                    type="text"
                    placeholder="Filter order, customer, status..."
                    value={dashboardOrderSearch}
                    onChange={(e) => setDashboardOrderSearch(e.target.value)}
                    className="pl-8 pr-3 py-1.5 bg-stone-50 border border-stone-200 rounded-lg text-xs text-stone-800 focus:outline-none focus:ring-1 focus:ring-[#593622]"
                  />
                </div>
                {isWoodOperatorUser && (
                  <button
                    type="button"
                    disabled={syncingBoms}
                    onClick={handleSyncOrderFlowBoms}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 text-xs font-bold hover:bg-amber-100 disabled:opacity-50 transition cursor-pointer"
                  >
                    <RefreshCw size={12} className={syncingBoms ? 'animate-spin' : ''} />
                    {syncingBoms ? 'Syncing BOMs...' : 'Sync OrderFlow BOMs'}
                  </button>
                )}
                {isWoodOperatorUser && consolidatedRequisitionDraft.lines.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setConsolidatedReqModalOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#593622]/30 bg-white text-[#593622] text-xs font-bold hover:bg-stone-50 transition cursor-pointer"
                  >
                    <FilePlus2 size={12} />
                    Consolidated PR ({consolidatedRequisitionDraft.lines.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setActiveTab('bom')}
                  className="px-3 py-1.5 rounded-lg bg-[#593622] text-white text-xs font-bold hover:bg-[#462a1a] transition cursor-pointer"
                >
                  Manage BOMs
                </button>
              </div>
            </div>

            {orderBomRows.length === 0 ? (
              <HardwareEmptyState
                icon={<Package size={24} />}
                title="No active OrderFlow product lines matched"
                description="Confirmed orders from OrderFlow appear here automatically with their BOM readiness."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-stone-50 border-y border-stone-200 text-stone-500 font-bold uppercase text-[10px] tracking-wider">
                      <th className="py-2.5 px-3">Article / Line</th>
                      <th className="py-2.5 px-3">Customer &amp; Product</th>
                      <th className="py-2.5 px-3">Stage</th>
                      <th className="py-2.5 px-3 text-center">BOM Lines</th>
                      <th className="py-2.5 px-3 text-center">Shortages</th>
                      <th className="py-2.5 px-3">Hardware Job</th>
                      <th className="py-2.5 px-3">Readiness</th>
                      <th className="py-2.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {orderBomRows.slice(0, 12).map(({ line, bomCount, linkedJob, summary }) => (
                      <tr key={line.order_id} className="hover:bg-amber-50/30">
                        <td className="py-2.5 px-3 font-mono font-bold text-[#593622] whitespace-nowrap">
                          {line.article_no}
                          {line.quotation_ref && (
                            <span className="block text-[10px] font-normal text-stone-400">
                              {line.quotation_ref}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <span className="font-bold text-stone-900 block">
                            {line.product_name}
                          </span>
                          <span className="text-[11px] text-stone-500">
                            {line.customer_name} · Qty {line.quantity_units}
                          </span>
                        </td>
                        <td className="py-2.5 px-3">
                          <span className="px-2 py-0.5 rounded bg-stone-100 border border-stone-200 text-[10px] font-bold text-stone-700 whitespace-nowrap">
                            {line.current_status}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono font-bold text-stone-800">
                          {bomCount}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono">
                          {summary.shortageLines > 0 ? (
                            <span className="text-red-700 font-black">
                              {summary.shortageLines} ({formatINR(summary.totalEstimatedShortageCost)})
                            </span>
                          ) : (
                            <span className="text-emerald-700 font-bold">0</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-stone-600">
                          {linkedJob ? `${linkedJob.job_number} (${linkedJob.status})` : 'Not Created'}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                              READINESS_PILL_MAP[summary.readiness] ||
                              'bg-stone-100 text-stone-600 border-stone-200'
                            }`}
                          >
                            {summary.readiness}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveOrderId(line.order_id);
                              setActiveTab('bom');
                            }}
                            className="px-2.5 py-1 rounded-lg border border-[#593622]/25 text-[#593622] hover:bg-[#593622] hover:text-white text-[11px] font-bold transition cursor-pointer"
                          >
                            Open BOM
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* TWO-COLUMN WATCHLIST & MOVEMENTS */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Low-Stock Watchlist (Wood + Permitted Hardware) */}
            <div className="bg-white p-5 border border-stone-200 rounded-2xl space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-black uppercase text-[#593622]">
                    Low Stock &amp; Reorder Watchlist
                  </h3>
                  <p className="text-[11px] text-stone-400 mt-0.5">
                    Materials at or below reorder threshold
                  </p>
                </div>
                {totalCombinedAlertCount > 0 && (
                  <span className="text-[10px] font-mono px-2 py-0.5 bg-red-50 border border-red-200 text-red-700 rounded-lg uppercase font-bold">
                    {totalCombinedAlertCount} Alerts
                  </span>
                )}
              </div>

              <div className="space-y-2.5 overflow-y-auto max-h-[300px]">
                {woodStats.lowItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between p-3 bg-red-50/40 rounded-xl border border-red-100 text-xs"
                  >
                    <div>
                      <strong className="text-stone-900 block">{item.name}</strong>
                      <span className="text-[10px] text-stone-500 block mt-0.5">
                        Wood · {item.category} · {item.thickness} ({item.grade})
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="text-[11px] font-bold text-red-700 block font-mono">
                        {formatQtyNum(item.available_stock)} {item.unit}
                      </span>
                      <span className="text-[10px] text-stone-500 block">
                        Min: {formatQtyNum(item.low_threshold)} · Free:{' '}
                        {formatQtyNum(computeWoodFreeStock(item))}
                      </span>
                    </div>
                  </div>
                ))}

                {hardwareStats.lowItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between p-3 bg-amber-50/40 rounded-xl border border-amber-200/70 text-xs"
                  >
                    <div>
                      <strong className="text-stone-900 block">{item.name}</strong>
                      <span className="text-[10px] text-stone-500 block mt-0.5">
                        Hardware · {item.category}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="text-[11px] font-bold text-amber-800 block font-mono">
                        {formatQtyNum(item.available_stock)} {item.unit}
                      </span>
                      <span className="text-[10px] text-stone-500 block">
                        Min: {formatQtyNum(item.low_threshold)}
                      </span>
                    </div>
                  </div>
                ))}

                {woodStats.lowItems.length === 0 && hardwareStats.lowItems.length === 0 && (
                  <div className="p-8 text-center text-stone-400 italic text-xs">
                    {activeWoodItems.length === 0 && activeHardwareItems.length === 0
                      ? 'Add Wood or Hardware items to monitor stock thresholds.'
                      : 'All tracked inventory items are above reorder thresholds.'}
                  </div>
                )}
              </div>
            </div>

            {/* Recent Material Movements */}
            <div className="bg-white p-5 border border-stone-200 rounded-2xl space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-black uppercase text-[#593622]">
                    Recent Wood &amp; Cutting Ledger Movements
                  </h3>
                  <p className="text-[11px] text-stone-400 mt-0.5">
                    Immutable purchases, reservations, cutting issues, and returns
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('wood');
                    setWoodSubTab('ledger');
                  }}
                  className="text-[11px] font-bold text-[#593622] hover:underline cursor-pointer"
                >
                  Full Ledger
                </button>
              </div>

              <div className="space-y-2.5 overflow-y-auto max-h-[300px]">
                {recentMovements.map((m) => (
                  <div
                    key={m.id}
                    className="p-3 bg-stone-50 rounded-xl border border-stone-200/70 text-xs flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <strong className="text-stone-900 font-bold block truncate">
                        {m.material}
                      </strong>
                      <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        <span className="text-[9px] px-1.5 py-0.5 bg-white border border-stone-200 rounded text-stone-700 font-bold uppercase">
                          {m.category}
                        </span>
                        <span className="text-[10px] text-stone-500 font-mono truncate">
                          {m.reference}
                        </span>
                        <span className="text-[10px] text-stone-400">
                          {m.timestamp ? formatDateTimeShort(m.timestamp) : '—'}
                        </span>
                      </div>
                    </div>
                    <div className="text-right shrink-0 font-mono">
                      <span
                        className={`font-black block ${
                          m.qtyDelta > 0
                            ? 'text-emerald-700'
                            : m.qtyDelta < 0
                            ? 'text-orange-700'
                            : 'text-stone-600'
                        }`}
                      >
                        {m.qtyDelta > 0 ? `+${formatQtyNum(m.qtyDelta)}` : formatQtyNum(m.qtyDelta)}{' '}
                        {m.unit}
                      </span>
                      {typeof m.costExclGst === 'number' && m.costExclGst > 0 && (
                        <span className="text-[10px] text-stone-500 block">
                          {formatINR(m.costExclGst)}
                        </span>
                      )}
                    </div>
                  </div>
                ))}

                {recentMovements.length === 0 && (
                  <div className="p-8 text-center text-stone-400 italic text-xs">
                    No Wood ledger movements recorded yet.
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* PERSISTENT PURCHASE REQUISITIONS & CONSOLIDATED SHORTAGES */}
          {isWoodOperatorUser && (
            <div className="bg-white border border-stone-200 rounded-2xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <h3 className="text-sm font-black uppercase text-[#593622] flex items-center gap-2">
                    <ShoppingCart size={16} />
                    Purchase Requisitions (Cross-Order Wood &amp; Hardware)
                  </h3>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Shared free stock is allocated deterministically by delivery priority; duplicate active requisitions for identical shortages are blocked.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={consolidatedRequisitionDraft.lines.length === 0}
                  onClick={() => setConsolidatedReqModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#593622] text-white text-xs font-bold hover:bg-[#462a1a] disabled:opacity-50 cursor-pointer self-start"
                >
                  <FilePlus2 size={13} />
                  Generate Consolidated Requisition ({consolidatedRequisitionDraft.lines.length})
                </button>
              </div>

              {purchaseRequisitions.length === 0 ? (
                <div className="p-6 text-center text-stone-500 text-xs bg-stone-50 rounded-xl border border-stone-200/70">
                  No persistent Purchase Requisitions saved yet. Generate a consolidated or order-level requisition when BOM shortages appear.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-stone-50 border-y border-stone-200 text-stone-500 font-bold uppercase text-[10px] tracking-wider">
                        <th className="py-2 px-3">Requisition #</th>
                        <th className="py-2 px-3">Scope / Articles</th>
                        <th className="py-2 px-3 text-center">Lines</th>
                        <th className="py-2 px-3 text-right">Est. Total</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">Updated</th>
                        <th className="py-2 px-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {purchaseRequisitions.slice(0, 15).map((req) => {
                        const isTerminal = req.status === 'Ordered' || req.status === 'Cancelled';
                        const hideCost = req.has_restricted_hardware_costs && !canSeeHardwareValuation;
                        return (
                          <tr key={req.id} className="hover:bg-amber-50/20">
                            <td className="py-2.5 px-3 font-mono font-bold text-[#593622] whitespace-nowrap">
                              {req.requisition_number}
                            </td>
                            <td className="py-2.5 px-3">
                              <span className="text-[10px] uppercase font-bold text-stone-500 block">
                                {req.scope.replace('_', ' ')}
                                {req.parent_group_id ? ` · ${req.parent_group_id}` : ''}
                              </span>
                              <span className="text-stone-800 font-medium">
                                {req.source_article_nos.join(', ') || '—'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-center font-mono font-bold">
                              {req.total_shortage_lines}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums">
                              {hideCost || req.total_estimated_cost === null
                                ? 'Restricted'
                                : formatINR(req.total_estimated_cost)}
                            </td>
                            <td className="py-2.5 px-3">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                                  req.status === 'Ordered'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                    : req.status === 'Cancelled'
                                    ? 'bg-stone-100 text-stone-500 border-stone-200'
                                    : req.status === 'Submitted' || req.status === 'Partially Ordered'
                                    ? 'bg-sky-50 text-sky-800 border-sky-200'
                                    : 'bg-amber-50 text-amber-800 border-amber-200'
                                }`}
                              >
                                {req.status}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-[11px] text-stone-500 whitespace-nowrap">
                              {formatDateTimeShort(req.updated_at)}
                            </td>
                            <td className="py-2.5 px-3 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                {(!isTerminal || isWoodAdmin) && (
                                  <select
                                    aria-label={`Status for ${req.requisition_number}`}
                                    disabled={updatingReqId === req.id}
                                    value={req.status}
                                    onChange={(e) =>
                                      void handleUpdateRequisitionStatus(
                                        req.id,
                                        e.target.value as PurchaseRequisitionStatus
                                      )
                                    }
                                    className="px-2 py-1 border border-stone-200 rounded-lg bg-white text-[11px] font-semibold"
                                  >
                                    <option value="Draft">Draft</option>
                                    <option value="Submitted">Submitted</option>
                                    <option value="Partially Ordered">Partially Ordered</option>
                                    <option value="Ordered">Ordered</option>
                                    <option value="Cancelled">Cancelled</option>
                                  </select>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleExportSavedRequisition(req)}
                                  className="px-2 py-1 rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-100 text-[11px] font-semibold cursor-pointer inline-flex items-center gap-1"
                                >
                                  <Download size={11} /> CSV
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: BOM & ORDERFLOW PRODUCT LINES */}
      {activeTab === 'bom' && (
        <BomOrdersPanel
          orderLines={allOrderLines}
          includeDispatched={includeDispatchedLines}
          onToggleIncludeDispatched={setIncludeDispatchedLines}
          activeOrderId={activeOrderId}
          onSelectOrderId={setActiveOrderId}
          bomByProjectId={bomByProjectId}
          consolidatedDemand={bomPanelConsolidatedDemand}
          woodItems={woodItems}
          woodAllocations={woodAllocations}
          woodSuppliers={woodSuppliers}
          hardwareItems={hardwareItems}
          hardwareJobs={hardwareJobs}
          hardwareAllocations={hardwareAllocations}
          hardwareStaff={hardwareStaff}
          hardwareSuppliers={hardwareSuppliers}
          purchaseRequisitions={purchaseRequisitions}
          isWoodOperator={isWoodOperatorUser}
          onSyncOrderFlowBoms={handleSyncOrderFlowBoms}
          syncingBoms={syncingBoms}
          canManageHardwareJobs={canManageHardwareJobs}
          canIssueHardware={canIssueHardware}
          canOverrideNegativeHardware={canOverrideNegativeHardware}
          canReturnHardware={canReturnHardware}
          canSeeHardwareValuation={canSeeHardwareValuation}
          currentUser={currentUser}
          onOrderUpdate={onOrderUpdate}
          onNotify={notify}
        />
      )}

      {/* TAB 3: WOOD & BOARDS MRP V2 (Integrated inside MaterialRequirementPlanning) */}
      {activeTab === 'wood' && (
        <div className="space-y-5">
          {/* Sub-navigation bar */}
          <div className="flex flex-wrap items-center gap-1.5 bg-white p-1.5 rounded-xl border border-stone-200 shadow-2xs">
            {(
              [
                { id: 'catalog', label: 'Wood Catalog', icon: Layers },
                { id: 'purchases', label: 'Purchases (Excl. GST)', icon: ShoppingCart },
                { id: 'consumption_returns', label: 'Consumption & Returns', icon: Hammer },
                { id: 'adjustments', label: 'Stock Adjustments', icon: Sliders },
                { id: 'suppliers', label: 'Suppliers', icon: Building2 },
                { id: 'ledger', label: 'Ledger & Parity', icon: BookOpen },
                { id: 'price_trends', label: 'Price Trends', icon: TrendingUp },
              ] as const
            ).map((sub) => {
              const Icon = sub.icon;
              const isSelected = woodSubTab === sub.id;
              return (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => setWoodSubTab(sub.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                    isSelected
                      ? 'bg-[#593622] text-white shadow-2xs'
                      : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
                  }`}
                >
                  <Icon size={13} />
                  {sub.label}
                </button>
              );
            })}
          </div>

          {woodSubTab === 'catalog' && (
            <WoodCatalogPanel
              woodItems={woodItems}
              suppliers={woodSuppliers}
              currentUser={currentUser}
              onNotify={notify}
              onJumpToPurchase={(itemId) => {
                setPreselectedPurchaseWoodId(itemId);
                setWoodSubTab('purchases');
              }}
            />
          )}

          {woodSubTab === 'purchases' && (
            <WoodPurchasesPanel
              woodItems={woodItems}
              suppliers={woodSuppliers}
              ledger={woodLedger}
              currentUser={currentUser}
              isAdmin={isWoodAdmin}
              preselectedItemId={preselectedPurchaseWoodId}
              onNotify={notify}
            />
          )}

          {(woodSubTab === 'consumption_returns' ||
            woodSubTab === 'adjustments' ||
            woodSubTab === 'suppliers') && (
            <WoodOperationsPanel
              mode={woodSubTab}
              woodItems={woodItems}
              allocations={woodAllocations}
              ledger={woodLedger}
              suppliers={woodSuppliers}
              orderLines={allOrderLines}
              currentUser={currentUser}
              onNotify={notify}
            />
          )}

          {(woodSubTab === 'ledger' || woodSubTab === 'price_trends') && (
            <WoodLedgerAndTrendsPanel
              mode={woodSubTab}
              woodItems={woodItems}
              ledger={woodLedger}
              currentUser={currentUser}
              isAdmin={isWoodAdmin}
              onNotify={notify}
            />
          )}
        </div>
      )}

      {/* TAB 4: HARDWARE MANAGEMENT MODULE (PRESERVED 100%) */}
      {activeTab === 'hardware' && canAccessHardwareTab && (
        <HardwareManagementModule
          orders={orders}
          customers={customers}
          selectedOrderId={selectedOrderId}
          currentUser={currentUser}
          permissions={effectiveHwPerms}
          isSuperAdmin={hardwareIsSuperAdmin}
        />
      )}

      {/* Consolidated Cross-Order Purchase Requisition Modal */}
      <HardwareModal
        open={consolidatedReqModalOpen}
        title="Consolidated Cross-Order Purchase Requisition"
        subtitle={`Combined shortages across ${consolidatedRequisitionDraft.source_article_nos.length} active order(s)`}
        onClose={() => setConsolidatedReqModalOpen(false)}
        maxWidthClass="max-w-4xl"
      >
        <div className="space-y-3 text-xs">
          {consolidatedRequisitionDraft.lines.length === 0 ? (
            <div className="py-8 text-center text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl">
              <CheckCircle2 size={24} className="mx-auto mb-2" />
              <p className="font-bold">Zero Consolidated Shortages</p>
              <p className="text-emerald-700 mt-0.5">
                Current physical free stock and project reservations cover all configured BOM requirements.
              </p>
            </div>
          ) : (
            <>
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2 text-amber-950">
                <div>
                  <span className="font-bold">
                    {consolidatedRequisitionDraft.wood_shortage_lines} Wood +{' '}
                    {consolidatedRequisitionDraft.hardware_shortage_lines} Hardware shortage line(s)
                  </span>
                  <span className="block text-[11px] text-amber-800 mt-0.5">
                    Est. Total:{' '}
                    {consolidatedRequisitionDraft.total_estimated_cost === null
                      ? 'Restricted (Hardware valuation hidden)'
                      : formatINR(consolidatedRequisitionDraft.total_estimated_cost)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={creatingReq}
                    onClick={() => void handleCreateConsolidatedRequisition('Draft')}
                    className="px-3 py-1.5 rounded-lg border border-[#593622] text-[#593622] bg-white font-semibold hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
                  >
                    Save Draft PR
                  </button>
                  <button
                    type="button"
                    disabled={creatingReq}
                    onClick={() => void handleCreateConsolidatedRequisition('Submitted')}
                    className="px-3 py-1.5 rounded-lg bg-[#593622] text-white font-semibold hover:bg-[#462a1a] disabled:opacity-50 cursor-pointer"
                  >
                    {creatingReq ? 'Saving...' : 'Submit PR'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const csv = formatConsolidatedPurchaseRequisitionCsv(
                        'Consolidated Active Orders',
                        consolidatedRequisitionDraft.lines
                      );
                      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `consolidated_pr_${todayISTDateString()}.csv`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-stone-200 bg-white text-stone-700 font-semibold hover:bg-stone-50 cursor-pointer"
                  >
                    <Download size={12} /> CSV
                  </button>
                </div>
              </div>

              <label className="block">
                <span className="font-semibold text-stone-700">Procurement Notes (Optional)</span>
                <input
                  type="text"
                  value={reqNotes}
                  onChange={(e) => setReqNotes(e.target.value)}
                  placeholder="Urgent delivery schedule or supplier instructions..."
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
                />
              </label>

              <div className="overflow-x-auto border border-stone-200 rounded-xl max-h-[340px]">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] text-stone-600 uppercase">
                      <th className="py-2 px-3">Material</th>
                      <th className="py-2 px-3">Impacted Orders</th>
                      <th className="py-2 px-3 text-right">Shortage</th>
                      <th className="py-2 px-3">Supplier &amp; GST</th>
                      <th className="py-2 px-3 text-right">Est. Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {consolidatedRequisitionDraft.lines.map((r) => (
                      <tr key={r.line_key}>
                        <td className="py-2 px-3">
                          <span className="font-semibold text-stone-900 block">
                            {r.material_name}
                          </span>
                          <span className="text-[10px] font-mono text-stone-500">
                            {r.type === 'wood' ? 'Wood' : 'HW'} · {r.material_code || 'UNLINKED'}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-[11px] text-stone-600">
                          {r.source_article_nos.join(', ')}
                        </td>
                        <td className="py-2 px-3 text-right font-bold text-red-700 tabular-nums whitespace-nowrap">
                          {formatQtyNum(r.shortage_qty)} {r.unit}
                        </td>
                        <td className="py-2 px-3 text-[11px] text-stone-600">
                          <span className="font-medium text-stone-800 block">{r.supplier_name}</span>
                          {(r.supplier_phone || r.supplier_gst) && (
                            <span className="text-[10px] text-stone-500">
                              {[r.supplier_phone, r.supplier_gst].filter(Boolean).join(' · ')}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right font-semibold tabular-nums">
                          {r.estimated_cost === null ? 'Restricted' : formatINR(r.estimated_cost)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </HardwareModal>
    </div>
  );
}
