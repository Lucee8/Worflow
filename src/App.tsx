/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { motion } from 'motion/react';
import { loadState, saveState, AppState, resequenceCRMCustomersInState, generateArticleNumber } from './db/store';
import { User, Customer, Order, StatusLog, Payment, CRMCustomer, CRMQuotation, CRMFollowUp, CRMPayment, CRMNote, CRMAttachment, CRMTimelineEvent, AuditLog, normalizeStage, CNCJob, CNCTool } from './types';
import { allocateQuotationGrandTotalAcrossItems } from './components/orderQuotationHelpers';
import { isInternalSyntheticAuthEmail } from './db/loginIdUtils';
import { ForcePasswordChangeGate } from './components/ForcePasswordChangeGate';
import {
  authenticateFirebase,
  isDatabasePopulated,
  seedFirestoreIfEmpty,
  pushAllLocalDataToFirestore,
  fetchFullFirestoreState,
  createScopedFirestoreSyncManager,
  refreshWorkerWorkspaceCollections,
  resolveAuthenticatedUserFromFirebaseDetailed,
  saveOrderToFirebase,
  deleteOrderFromFirebase,
  fetchOrdersFromFirestore,
  fetchStatusLogsFromFirestore,
  fetchPaymentsFromFirestore,
  saveCustomerToFirebase,
  deleteCustomerFromFirebase,
  saveStatusLogToFirebase,
  deleteStatusLogFromFirebase,
  savePaymentToFirebase,
  deletePaymentFromFirebase,
  saveUserToFirebase,
  updateUserLoginMetadataInFirebase,
  deleteUserFromFirebase,
  saveAuditLogToFirebase,
  saveCRMCustomerToFirebase,
  deleteCRMCustomerFromFirebase,
  saveCRMQuotationToFirebase,
  deleteCRMQuotationFromFirebase,
  saveCRMFollowUpToFirebase,
  deleteCRMFollowUpFromFirebase,
  saveCRMPaymentToFirebase,
  deleteCRMPaymentFromFirebase,
  saveCRMNoteToFirebase,
  deleteCRMNoteFromFirebase,
  saveCRMAttachmentToFirebase,
  deleteCRMAttachmentFromFirebase,
  saveCRMTimelineEventToFirebase,
  syncResequencedCRMCustomersToFirestore,
  saveCNCJobToFirebase,
  deleteCNCJobFromFirebase,
  saveCNCToolToFirebase,
  deleteCNCToolFromFirebase,
  syncUserAuthMapToFirebase,
  ensureUserAuthMapCompatibilityInFirebase,
  syncOperatorInviteToFirebase,
  deleteOperatorInviteFromFirebase,
  saveUserWithActivityToFirebase,
  archiveCustomerPairToTrash,
  recordClientTelemetryActivity,
} from './db/firebaseService';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { collection, onSnapshot } from 'firebase/firestore';
import {
  auth,
  authPersistenceReady,
  db as firestoreDb,
  isFirebaseSessionInvalidError,
  isFirebaseTransientError,
} from './db/firebase';
import {
  BUILT_IN_ROLE_DEFINITIONS,
  mergeRoleDefinitions,
  type CustomRoleDefinition,
} from './rbac';
import {
  AuthLifecycleStatus,
  clearVerifiedSessionHint,
  readVerifiedSessionHint,
  resolvePersistedStaffSession,
  resolveTabFromLocation,
  saveVerifiedSessionHint,
} from './db/authSessionHelpers';
import { isAdminRole, isOperatorRole, isUserActiveStatus } from './components/cncHelpers';
import { GlobalConnectionIndicator } from './components/GlobalConnectionIndicator';
import { useConnectionMonitor } from './hooks/useConnectionMonitor';
import { startLivePresenceForUser, stopActiveLivePresence } from './db/presenceService';

// Startup shell & auth screen imports
import LoginScreen from './components/LoginScreen';
import Sidebar from './components/Sidebar';
import {
  hasPermission,
  isUserAuthorized,
  isSuperAdminUser,
  isProtectedSuperAdminTarget,
  canAssignStaffRole,
  canManageStaffTarget,
  canDeleteStaffTarget,
  canAutoInitializeBom,
  getDefaultTabForRole,
  getRoleDisplayName,
  canMoveModuleRecordToTrash,
  canSoftDeleteCRMQuotation,
  canCreateStandaloneOrder,
} from './permissions';
import { syncOrderFlowBomsTransaction } from './db/woodService';
import { HardwarePermissionsMap } from './types';
import { subscribeMyHardwarePermissions } from './db/hardwarePermissionService';
import { createEmptyHardwarePermissions, hasAnyHardwareViewCapability } from './components/hardwarePermissions';
import { usePreventNumberInputScroll } from './hooks/usePreventNumberInputScroll';
import {
  deleteStaffAccountRemote,
  formatStaffLifecycleError,
  formatStaffLifecyclePartialFailures,
} from './db/staffAuthService';

// Retry transient dynamic-import fetch errors once (e.g. during server restarts or brief network drops)
function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
): React.LazyExoticComponent<T> {
  return React.lazy(async () => {
    try {
      return await importer();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return importer();
    }
  });
}

// Lazy-loaded feature tabs, detail views & modals for code-splitting
const SimulationHUD = lazyWithRetry(() => import('./components/SimulationHUD'));
const DashboardTab = lazyWithRetry(() => import('./components/DashboardTab'));
const OrdersTab = lazyWithRetry(() => import('./components/OrdersTab'));
const OrderForm = lazyWithRetry(() => import('./components/OrderForm'));
const OrderDetailsView = lazyWithRetry(() => import('./components/OrderDetailsView'));
const CalendarTab = lazyWithRetry(() => import('./components/CalendarTab'));
const UsersTab = lazyWithRetry(() => import('./components/UsersTab'));
const WorkerDashboard = lazyWithRetry(() => import('./components/WorkerDashboard'));
const CustomersTab = lazyWithRetry(() => import('./components/CustomersTab'));
const DetailOrderFormTab = lazyWithRetry(() => import('./components/DetailOrderFormTab'));
const MaterialRequirementPlanning = lazyWithRetry(() => import('./components/MaterialRequirementPlanning'));
const HardwareManagementModule = lazyWithRetry(() => import('./components/hardware/HardwareManagementModule'));
const CRMTab = lazyWithRetry(() => import('./components/CRMTab'));
const CNCWorkshopTab = lazyWithRetry(() => import('./components/CNCWorkshopTab'));
const CloudSyncModal = lazyWithRetry(() => import('./components/CloudSyncModal'));
const PaymentPortal = lazyWithRetry(() => import('./components/PaymentPortal'));
const CarpenterReportsTab = lazyWithRetry(() => import('./components/CarpenterReportsTab'));
const WoodManagementTab = lazyWithRetry(() => import('./components/WoodManagementTab'));
const CarpenterProfileDashboard = lazyWithRetry(() => import('./components/CarpenterProfileDashboard'));

import { reconcileQuotationsAndCustomers, resolveQuotationCustomer, detectCategoryFromFurnitureItem } from './utils';
import { createCanonicalLastSeenTimestamp, parseLastSeenTimestamp } from './utils/lastSeen';

// Utility icons
import { HardHat, SlidersHorizontal, Settings as SettingsIcon, ShieldCheck, RefreshCw, Check, Loader2, ShieldAlert } from 'lucide-react';

const TabLoadingFallback: React.FC = () => (
  <div className="flex items-center justify-center py-16">
    <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-white border border-stone-200 shadow-xs text-xs font-semibold text-stone-600">
      <Loader2 size={15} className="animate-spin text-[#593622]" />
      <span>Loading workspace module...</span>
    </div>
  </div>
);

export default function App() {
  // Prevent mouse wheel scrolling from modifying focused number inputs
  usePreventNumberInputScroll();

  // Database store loader state (with local cache load)
  const [db, setDb] = React.useState<AppState>(() => loadState());
  const latestDbRef = React.useRef<AppState>(db);
  latestDbRef.current = db;
  const [currentTab, setCurrentTab] = React.useState<string>(() => {
    if (typeof window !== 'undefined') {
      return resolveTabFromLocation(window.location.pathname, window.location.search) || 'dashboard';
    }
    return 'dashboard';
  });
  const currentTabRef = React.useRef<string>(currentTab);
  currentTabRef.current = currentTab;
  const [selectedOrderId, setSelectedOrderId] = React.useState<string | null>(null);
  const [preselectedQuotationId, setPreselectedQuotationId] = React.useState<string | null>(null);
  const [crmAction, setCrmAction] = React.useState<
    'add-customer' | 'new-quotation' | 'invoiced-all' | 'invoiced-received' | 'invoiced-due' | null
  >(null);
  const [crmDeepLink, setCrmDeepLink] = React.useState<{
    quoteId: string;
    mode: 'quotation' | 'invoice';
    nonce: number;
  } | null>(null);
  const [workOrderDraft, setWorkOrderDraft] = React.useState<any>(null);

  // Explicit authentication lifecycle state (prevents premature login redirects on refresh)
  const [authStatus, setAuthStatus] = React.useState<AuthLifecycleStatus>('initializing');
  const [currentUser, setCurrentUser] = React.useState<User | null>(null);
  const currentUserRef = React.useRef<User | null>(null);
  currentUserRef.current = currentUser;
  const [authNotice, setAuthNotice] = React.useState<{ message: string; isAccessDenied?: boolean } | null>(null);

  // Check if URL specifies public Customer Payment Portal (e.g. opened from downloaded PDF invoice)
  const [isPaymentPortal, setIsPaymentPortal] = React.useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const sp = new URLSearchParams(window.location.search);
    return sp.has('pay') || sp.has('payment') || window.location.pathname === '/pay';
  });

  // Firebase connection and sync states
  const [firebaseConnected, setFirebaseConnected] = React.useState<boolean>(false);
  const [firebaseSeeding, setFirebaseSeeding] = React.useState<boolean>(false);
  const [isSyncingModule, setIsSyncingModule] = React.useState<boolean>(false);
  const [isCloudSyncOpen, setIsCloudSyncOpen] = React.useState<boolean>(false);
  const [isDeletingOrderId, setIsDeletingOrderId] = React.useState<string | null>(null);
  const connectionSnapshot = useConnectionMonitor();

  // Live Staff Presence in Firebase Realtime Database (authenticated sessions only; never updates Last Seen)
  React.useEffect(() => {
    if (authStatus !== 'authenticated' || !currentUser?.auth_uid) {
      void stopActiveLivePresence();
      return;
    }

    const cleanupPresence = startLivePresenceForUser(currentUser, (err) => {
      console.warn('Staff live presence notice:', err);
    });

    return () => {
      void cleanupPresence();
    };
  }, [authStatus, currentUser?.id, currentUser?.auth_uid]);

  // Stage 4: Independent Hardware Permissions subscription (always fail-closed default deny)
  const [hardwarePermissions, setHardwarePermissions] = React.useState<HardwarePermissionsMap>(() =>
    createEmptyHardwarePermissions()
  );
  const [hardwareIsSuperAdmin, setHardwareIsSuperAdmin] = React.useState<boolean>(false);
  const [hardwarePermissionsLoaded, setHardwarePermissionsLoaded] = React.useState<boolean>(false);

  React.useEffect(() => {
    if (!currentUser) {
      setHardwarePermissions(createEmptyHardwarePermissions());
      setHardwareIsSuperAdmin(false);
      setHardwarePermissionsLoaded(true);
      return;
    }

    setHardwarePermissionsLoaded(false);
    const unsub = subscribeMyHardwarePermissions(
      (snap) => {
        setHardwarePermissions(snap.permissions);
        setHardwareIsSuperAdmin(snap.isVerifiedSuperAdmin);
        setHardwarePermissionsLoaded(true);
      },
      () => {
        setHardwarePermissions(createEmptyHardwarePermissions());
        setHardwareIsSuperAdmin(false);
        setHardwarePermissionsLoaded(true);
      }
    );

    return () => {
      unsub();
    };
  }, [currentUser?.id]);

  const [customRoles, setCustomRoles] = React.useState<CustomRoleDefinition[]>(
    BUILT_IN_ROLE_DEFINITIONS
  );

  React.useEffect(() => {
    if (!currentUser || authStatus !== 'authenticated') {
      setCustomRoles(BUILT_IN_ROLE_DEFINITIONS);
      return;
    }
    const unsub = onSnapshot(
      collection(firestoreDb, 'roles'),
      (snap) => {
        if (snap.empty) {
          setCustomRoles(BUILT_IN_ROLE_DEFINITIONS);
          return;
        }
        const docs: CustomRoleDefinition[] = snap.docs.map((d) => ({
          ...(d.data() as CustomRoleDefinition),
          id: d.id,
        }));
        setCustomRoles(mergeRoleDefinitions(docs));
      },
      () => {
        // Non-fatal: fall back cleanly to built-in role definitions
        setCustomRoles(BUILT_IN_ROLE_DEFINITIONS);
      }
    );
    return () => {
      unsub();
    };
  }, [currentUser?.id, authStatus]);

  const canAccessTab = React.useCallback(
    (role: User['role'], tab: string) => {
      if (tab === 'hardware') {
        return hardwareIsSuperAdmin || hasAnyHardwareViewCapability(hardwarePermissions);
      }
      if (currentUser) {
        return isUserAuthorized(currentUser, tab, customRoles);
      }
      return hasPermission(role, tab);
    },
    [currentUser, hardwareIsSuperAdmin, hardwarePermissions, customRoles]
  );

  // Debounced localStorage cache persistence (prevents main-thread JSON.stringify bursts on multi-collection sync)
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSaveState = React.useCallback((nextState: AppState) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      saveState(latestDbRef.current);
    }, 220);
  }, []);

  React.useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveState(latestDbRef.current);
      }
    };
  }, []);

  // PHASE 1: Wait for Firebase Auth persistence & initial session restoration before rendering protected routes
  React.useEffect(() => {
    let isCancelled = false;
    let authEpoch = 0;
    let unsubAuth: (() => void) | null = null;

    const initAuthSessionListener = async () => {
      await authPersistenceReady;
      if (typeof auth.authStateReady === 'function') {
        await auth.authStateReady().catch(() => {});
      }
      if (isCancelled) return;

      unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
        const myEpoch = ++authEpoch;
        if (isCancelled) return;

        if (!firebaseUser) {
          setFirebaseConnected(false);
          setCurrentUser(null);
          setAuthStatus('unauthenticated');
          return;
        }

        // If user just completed interactive login for this exact UID, keep session active without flicker
        const activeUser = currentUserRef.current;
        if (
          activeUser &&
          activeUser.auth_uid === firebaseUser.uid &&
          isUserActiveStatus(activeUser)
        ) {
          saveVerifiedSessionHint(firebaseUser.uid, activeUser);
          setAuthNotice(null);
          setAuthStatus('authenticated');
          return;
        }

        // Restoring persisted session on page refresh / cold PWA launch
        setAuthStatus((prev) => (prev === 'authenticated' ? prev : 'initializing'));

        const outcome = await resolvePersistedStaffSession(firebaseUser, {
          resolveFromRemote: async (uid, email) => {
            const { user, transientError } = await resolveAuthenticatedUserFromFirebaseDetailed(
              uid,
              email
            );
            if (!user && transientError) {
              throw transientError;
            }
            return user;
          },
          isInvalidSessionError: isFirebaseSessionInvalidError,
          isTransientError: isFirebaseTransientError,
          readCachedHint: readVerifiedSessionHint,
          localUsers: latestDbRef.current.users || [],
          isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
        });

        if (isCancelled || myEpoch !== authEpoch) return;

        if (outcome.status === 'authenticated' && outcome.user) {
          const restoredUser = outcome.user;
          saveVerifiedSessionHint(firebaseUser.uid, restoredUser);
          setDb((prev) => {
            const list = prev.users || [];
            const idx = list.findIndex((u) => u.id === restoredUser.id);
            if (idx === -1) {
              return { ...prev, users: [...list, restoredUser] };
            }
            const existing = list[idx];
            if (
              existing.role === restoredUser.role &&
              existing.status === restoredUser.status &&
              existing.auth_uid === restoredUser.auth_uid &&
              existing.name === restoredUser.name &&
              existing.last_seen === restoredUser.last_seen
            ) {
              return prev;
            }
            const nextUsers = [...list];
            nextUsers[idx] = restoredUser;
            return { ...prev, users: nextUsers };
          });
          setCurrentUser(restoredUser);
          setAuthNotice(null);
          setAuthStatus('authenticated');
          if (typeof navigator === 'undefined' || navigator.onLine !== false) {
            void ensureUserAuthMapCompatibilityInFirebase(
              firebaseUser.uid,
              restoredUser,
              firebaseUser.email
            );
          }
        } else {
          clearVerifiedSessionHint();
          if (outcome.shouldSignOut) {
            await signOut(auth).catch(() => {});
          }
          setFirebaseConnected(false);
          setCurrentUser(null);
          setAuthNotice(
            outcome.reason
              ? { message: outcome.reason, isAccessDenied: true }
              : null
          );
          setAuthStatus('unauthenticated');
        }
      });
    };

    void initAuthSessionListener();

    return () => {
      isCancelled = true;
      authEpoch++;
      unsubAuth?.();
    };
  }, []);

  // PHASE 2: Module-scoped lazy Firestore listeners (loads only active module collections & cleans up on tab switch/logout)
  const syncManagerRef = React.useRef<ReturnType<typeof createScopedFirestoreSyncManager> | null>(null);
  const seededUserEpochRef = React.useRef<string | null>(null);
  const activeSyncEpochRef = React.useRef<number>(0);

  React.useEffect(() => {
    if (authStatus !== 'authenticated' || !currentUser) {
      activeSyncEpochRef.current += 1;
      if (syncManagerRef.current) {
        syncManagerRef.current.dispose();
        syncManagerRef.current = null;
      }
      seededUserEpochRef.current = null;
      setIsSyncingModule(false);
      setFirebaseConnected(false);
      return;
    }

    const sessionEpoch = ++activeSyncEpochRef.current;
    const isSessionActive = () => activeSyncEpochRef.current === sessionEpoch;

    syncManagerRef.current?.dispose();
    const manager = createScopedFirestoreSyncManager({
      onPendingChange: (pending) => {
        if (!isSessionActive()) return;
        setIsSyncingModule(pending.length > 0);
      },
      onStateBatch: (partialState, changedKeys) => {
        if (!isSessionActive()) return;

        // Enforce live session revocation if Admin suspends/deactivates the active user in Firestore
        const active = currentUserRef.current;
        if (active && changedKeys.includes('users') && Array.isArray(partialState.users)) {
          const liveRecord = partialState.users.find((u) => u.id === active.id);
          if (liveRecord && !isUserActiveStatus(liveRecord)) {
            const statusLabel = (liveRecord.status || 'INACTIVE').toUpperCase();
            clearVerifiedSessionHint();
            signOut(auth).catch(() => {});
            setCurrentUser(null);
            setAuthNotice({
              message: `Your account access was changed to ${statusLabel}. Please contact an Administrator.`,
              isAccessDenied: true,
            });
            setAuthStatus('unauthenticated');
            return;
          }
        }

        setDb((currentDb) => {
          const nextDb = { ...currentDb };
          const currentDbRecord = currentDb as unknown as Record<string, unknown>;
          const nextDbRecord = nextDb as unknown as Record<string, unknown>;
          const preserveIfEmptyKeys = new Set(['users', 'cncTools']);
          for (const [key, val] of Object.entries(partialState)) {
            if (val === undefined) continue;
            if (Array.isArray(val) && val.length === 0 && preserveIfEmptyKeys.has(key)) {
              const currentArr = currentDbRecord[key];
              if (!Array.isArray(currentArr) || currentArr.length === 0) {
                nextDbRecord[key] = [];
              }
            } else {
              nextDbRecord[key] = val;
            }
          }

          const needsReconcile = changedKeys.some(
            (k) =>
              k === 'customers' ||
              k === 'orders' ||
              k === 'crmCustomers' ||
              k === 'crmQuotations'
          );
          const resultDb = needsReconcile ? reconcileQuotationsAndCustomers(nextDb) : nextDb;
          scheduleSaveState(resultDb);
          return resultDb;
        });
      },
      onError: (error, scopeKey) => {
        console.warn(`Firestore scoped sync notice (${scopeKey}):`, error);
      },
    });
    syncManagerRef.current = manager;

    // Attach initial active tab listeners immediately without waiting on connection ping
    manager.setScope(currentUser, currentTabRef.current);

    const bootstrapConnectionAndSeed = async () => {
      const authenticated = await authenticateFirebase();
      if (!authenticated || !isSessionActive()) return;
      setFirebaseConnected(true);

      const userKey = `${currentUser.id}:${currentUser.role}`;
      if (isAdminRole(currentUser.role) && seededUserEpochRef.current !== userKey) {
        seededUserEpochRef.current = userKey;
        try {
          const hasRemoteData = await isDatabasePopulated();
          if (!hasRemoteData && isSessionActive()) {
            const currentLocal = loadState();
            const hasLocalData =
              (currentLocal.orders && currentLocal.orders.length > 0) ||
              (currentLocal.customers && currentLocal.customers.length > 0) ||
              (currentLocal.crmQuotations && currentLocal.crmQuotations.length > 0) ||
              (currentLocal.crmCustomers && currentLocal.crmCustomers.length > 0);

            if (hasLocalData) {
              setFirebaseSeeding(true);
              await pushAllLocalDataToFirestore(currentLocal);
              if (isSessionActive()) {
                setFirebaseSeeding(false);
              }
            } else {
              await seedFirestoreIfEmpty(currentLocal);
            }
          }
        } catch (err) {
          console.warn('Initial sync check notice:', err);
        }
      }
    };

    void bootstrapConnectionAndSeed();

    return () => {
      activeSyncEpochRef.current += 1;
      manager.dispose();
      if (syncManagerRef.current === manager) {
        syncManagerRef.current = null;
      }
    };
  }, [authStatus, currentUser?.id, currentUser?.role, scheduleSaveState]);

  // Switch active Firestore collection listeners seamlessly whenever the user navigates between tabs
  React.useEffect(() => {
    if (authStatus !== 'authenticated' || !currentUser || !syncManagerRef.current) return;
    syncManagerRef.current.setScope(currentUser, currentTab);
  }, [authStatus, currentUser?.id, currentUser?.role, currentTab]);

  // Handle direct URL / browser back-forward navigation safely after auth initialization
  React.useEffect(() => {
    if (authStatus === 'initializing') return;

    const handlePathname = () => {
      const targetTab = resolveTabFromLocation(window.location.pathname, window.location.search);
      if (!targetTab) return;

      if (currentUser) {
        if (targetTab === 'hardware' && !hardwarePermissionsLoaded) {
          setCurrentTab(targetTab);
        } else if (canAccessTab(currentUser.role, targetTab)) {
          setCurrentTab(targetTab);
        } else {
          console.warn(`Direct URL access to ${targetTab} blocked for role ${currentUser.role}`);
          setCurrentTab(getDefaultTabForRole(currentUser.role));
        }
      } else {
        setCurrentTab(targetTab);
      }
    };
    handlePathname();
    window.addEventListener('popstate', handlePathname);
    return () => window.removeEventListener('popstate', handlePathname);
  }, [authStatus, currentUser, hardwarePermissionsLoaded, canAccessTab]);

  const lastDeniedTabRef = React.useRef<string | null>(null);
  const logAccessDeniedTelemetry = React.useCallback(
    (entityType: string, entityId: string, summary: string, targetModule?: string) => {
      if (!auth.currentUser || !currentUser) return;
      recordClientTelemetryActivity({
        actor: currentUser,
        module: 'auth',
        action: 'ACCESS_DENIED',
        entityType,
        entityId,
        entityLabel: entityId,
        summary,
        ...(targetModule ? { metadata: { targetModule } } : {}),
      }).catch(() => {});
    },
    [currentUser]
  );

  // Enforce route-level and tab-level access control only after auth initialization settles
  React.useEffect(() => {
    if (authStatus === 'authenticated' && currentUser) {
      if (currentTab === 'hardware' && !hardwarePermissionsLoaded) {
        return;
      }
      if (!canAccessTab(currentUser.role, currentTab)) {
        console.warn(`Unauthorized tab access '${currentTab}' for role '${currentUser.role}'. Enforcing redirect.`);
        const denialKey = `${currentUser.id}:${currentTab}`;
        if (lastDeniedTabRef.current !== denialKey) {
          lastDeniedTabRef.current = denialKey;
          logAccessDeniedTelemetry(
            'tab_access',
            currentTab,
            `Unauthorized tab access blocked for '${currentTab}' (${currentUser.role})`,
            currentTab
          );
        }
        const defaultTab = getDefaultTabForRole(currentUser.role);
        setCurrentTab(defaultTab);
        setSelectedOrderId(null);
        return;
      }

      if (typeof window !== 'undefined' && currentTab !== 'crm') {
        const url = new URL(window.location.href);
        url.searchParams.set('tab', currentTab);
        ['crmTab', 'qTab', 'qSort', 'qAdv', 'qStatus', 'qPay', 'qProd', 'qSearch', 'qDate', 'qFrom', 'qTo', 'qVal', 'qAmt', 'qMin', 'qMax'].forEach(
          (k) => url.searchParams.delete(k)
        );
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
    }
  }, [authStatus, currentUser, currentTab, hardwarePermissionsLoaded, canAccessTab, logAccessDeniedTelemetry]);

  // Save database shifts on mutations
  const updateDbState = (newDb: AppState) => {
    latestDbRef.current = newDb;
    setDb(newDb);
    saveState(newDb);
  };

  // Wire automatic login bypasses when role-swapping in HUD
  const handleHUDUserSwitch = (user: User) => {
    setCurrentUser(user);
    setAuthStatus('authenticated');
    const defaultTab = getDefaultTabForRole(user.role);
    setCurrentTab(defaultTab);
    setSelectedOrderId(null);
  };

  const [isRestarting, setIsRestarting] = React.useState(false);
  const [restartStage, setRestartStage] = React.useState(-1);

  const handleRestartApp = () => {
    setIsRestarting(true);
    setRestartStage(0);
    
    setTimeout(() => setRestartStage(1), 350);
    setTimeout(() => setRestartStage(2), 700);
    setTimeout(() => setRestartStage(3), 1050);
    setTimeout(() => setRestartStage(4), 1400);
    setTimeout(() => setRestartStage(5), 1750);
    setTimeout(() => {
      window.location.reload();
    }, 2100);
  };

  const handleResetDB = () => {
    if (window.confirm('Reset workshop demo database to factory defaults?')) {
      localStorage.removeItem('bhise_workshop_tracker_db');
      const fresh = loadState();
      setDb(fresh);
      setCurrentUser(fresh.users[0]);
      setAuthStatus('authenticated');
      setCurrentTab('dashboard');
      setSelectedOrderId(null);
      alert('Local database re-seeded successfully.');
    }
  };

  // Simulation viewport helper state (handled in HUD)
  const [simWidth] = React.useState<string>('100%');

  // Trigger login from screen
  const handleLoginSuccess = (
    matched: User,
    options?: { lastSeenPersisted?: boolean }
  ) => {
    const authUid = matched.auth_uid || auth.currentUser?.uid || '';
    const hasFreshCanonicalTimestamp =
      Boolean(options?.lastSeenPersisted) && Boolean(parseLastSeenTimestamp(matched.last_seen));
    const canonicalLastSeen = hasFreshCanonicalTimestamp
      ? String(matched.last_seen)
      : createCanonicalLastSeenTimestamp();
    const updatedUser: User = {
      ...matched,
      ...(authUid ? { auth_uid: authUid } : {}),
      last_seen: canonicalLastSeen,
    };

    if (authUid) {
      saveVerifiedSessionHint(authUid, updatedUser);
    }

    const currentUsers = latestDbRef.current.users || [];
    const existsInLocal = currentUsers.some((u) => u.id === updatedUser.id);
    const nextUsers = existsInLocal
      ? currentUsers.map((u) => (u.id === updatedUser.id ? updatedUser : u))
      : [...currentUsers, updatedUser];
    updateDbState({ ...latestDbRef.current, users: nextUsers });

    if (!options?.lastSeenPersisted) {
      updateUserLoginMetadataInFirebase(updatedUser.id, {
        last_seen: canonicalLastSeen,
      }).catch((err) => {
        console.warn("Failed to update last_seen in Firestore:", err);
      });
    }

    setAuthNotice(null);
    setCurrentUser(updatedUser);
    setAuthStatus('authenticated');

    const requestedTab =
      typeof window !== 'undefined'
        ? resolveTabFromLocation(window.location.pathname, window.location.search)
        : null;
    const defaultTab = getDefaultTabForRole(updatedUser.custom_role_id || updatedUser.role, customRoles);
    setCurrentTab(
      requestedTab === 'hardware' ||
        (requestedTab && isUserAuthorized(updatedUser, requestedTab, customRoles))
        ? requestedTab
        : defaultTab
    );
  };

  const handleLogout = () => {
    clearVerifiedSessionHint();
    syncManagerRef.current?.dispose();
    syncManagerRef.current = null;
    void Promise.race([
      stopActiveLivePresence(),
      new Promise<void>((resolve) => setTimeout(resolve, 350)),
    ]).finally(() => {
      signOut(auth).catch(() => {});
    });
    setCurrentUser(null);
    setAuthNotice(null);
    setAuthStatus('unauthenticated');
    setCurrentTab('dashboard');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      ['tab', 'crmTab', 'qTab', 'qSort', 'qAdv', 'qStatus', 'qPay', 'qProd', 'qSearch', 'qDate', 'qFrom', 'qTo', 'qVal', 'qAmt', 'qMin', 'qMax'].forEach(
        (k) => url.searchParams.delete(k)
      );
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  };

  // Staging CRUD updates actions
  const handleSaveOrder = async (newOrderOrOrders: Order | Order[], newCustomer?: Customer) => {
    const ordersToAdd = Array.isArray(newOrderOrOrders) ? newOrderOrOrders : [newOrderOrOrders];
    const currentDb = latestDbRef.current;

    if (currentUser && !canCreateStandaloneOrder(currentUser)) {
      const eligibleQuoteIds = new Set(
        (currentDb.crmQuotations || [])
          .filter((q) => {
            const st = String(q.status || '').trim().toLowerCase();
            return st === 'approved' || st === 'invoiced';
          })
          .map((q) => q.id.trim().toUpperCase())
      );

      const hasUnquotedOrder = ordersToAdd.some((order) => {
        const ref = String(order.quotation_ref || '').trim().toUpperCase();
        return !ref || !eligibleQuoteIds.has(ref);
      });

      if (hasUnquotedOrder) {
        logAccessDeniedTelemetry(
          'order_create',
          ordersToAdd[0]?.id || 'standalone',
          `Standalone unquoted order creation denied for role '${currentUser.role}'`,
          'create_order'
        );
        alert('Permission Denied: Managers can only create Work Orders converted from an Approved or Invoiced CRM quotation.');
        return;
      }
    }

    const updatedOrders = [...ordersToAdd, ...db.orders];
    let updatedCusts = [...db.customers];
    if (newCustomer) {
      updatedCusts = [newCustomer, ...db.customers];
    }

    let updatedPayments = [...db.payments];
    const newPayments: Payment[] = [];
    const newLogs: StatusLog[] = [];

    const firebasePromises: Promise<any>[] = [];

    ordersToAdd.forEach((newOrder) => {
      if (newOrder.total_amount !== undefined && newOrder.total_amount !== null) {
        const totalAmt = Number(newOrder.total_amount) || 0;
        const advPaid = Number(newOrder.advance_paid) || 0;
        const pid = 'pay_' + Math.random().toString(36).substring(2, 9);
        const paymentRecord: Payment = {
          id: pid,
          order_id: newOrder.id,
          total_amount: totalAmt,
          advance_paid: advPaid,
          balance_due: Math.max(0, totalAmt - advPaid),
          payment_date: newOrder.order_date || new Date().toISOString().split('T')[0],
          payment_mode: 'cash',
          notes: 'Auto-created payment record from Detail Order Form details.',
          created_by: currentUser?.id || 'admin',
          created_at: new Date().toISOString(),
        };
        newPayments.push(paymentRecord);
        firebasePromises.push(savePaymentToFirebase(paymentRecord, currentUser).catch(err => console.error("Payment save failed:", err)));
      }

      const log: StatusLog = {
        id: 'log_' + Math.random().toString(36).substring(2, 9),
        order_id: newOrder.id,
        stage: 'Pending',
        changed_by: currentUser?.id || 'admin',
        changed_by_name: currentUser?.name || 'Admin',
        changed_by_role: currentUser?.role || 'admin',
        timestamp: new Date().toISOString(),
        note: `Bespoke furniture order registered. Article Code: ${newOrder.article_no}.`,
      };
      newLogs.push(log);
      if (!(currentUser && auth.currentUser)) {
        firebasePromises.push(saveStatusLogToFirebase(log).catch(err => console.error("StatusLog save failed:", err)));
      }
      firebasePromises.push(
        saveOrderToFirebase(newOrder, {
          actor: currentUser,
          statusLog: log,
          isNew: true,
        }).catch(err => console.error("Order save failed:", err))
      );
    });

    if (newCustomer) {
      firebasePromises.push(saveCustomerToFirebase(newCustomer, currentUser).catch(err => console.error("Customer save failed:", err)));
    }

    updateDbState({
      ...db,
      orders: updatedOrders,
      customers: updatedCusts,
      statusLogs: [...newLogs, ...db.statusLogs],
      payments: [...newPayments, ...db.payments],
    });

    if (currentUser && auth.currentUser && canAutoInitializeBom(currentUser)) {
      Promise.all(firebasePromises).finally(() => {
        void syncOrderFlowBomsTransaction({
          actor: currentUser,
          orders: ordersToAdd,
        }).catch((err) => console.warn('Order Auto-BOM initialization notice:', err));
      });
    }

    setCurrentTab('orders'); // Jump back to listings tab
    const articleSummary = ordersToAdd.map((o) => o.article_no).join(', ');
    alert(`Success: ${ordersToAdd.length} Work Order(s) registered! Article NO(s): ${articleSummary}`);
  };

  const handleUpdateOrder = (updatedOrder: Order, newLog?: StatusLog) => {
    const prevOrder = db.orders.find((o) => o.id === updatedOrder.id);
    const freshOrders = db.orders.map((o) => (o.id === updatedOrder.id ? updatedOrder : o));
    let freshLogs = [...db.statusLogs];
    if (newLog) {
      freshLogs = [newLog, ...db.statusLogs];
    }

    updateDbState({
      ...db,
      orders: freshOrders,
      statusLogs: freshLogs,
    });

    // Write to Firestore atomically with activity proof when authenticated
    saveOrderToFirebase(updatedOrder, {
      actor: currentUser,
      statusLog: newLog,
    })
      .then(() => {
        const bomInputsChanged =
          !prevOrder ||
          prevOrder.no_of_units !== updatedOrder.no_of_units ||
          prevOrder.material !== updatedOrder.material ||
          prevOrder.wood_schedule !== updatedOrder.wood_schedule;
        if (bomInputsChanged && currentUser && auth.currentUser && canAutoInitializeBom(currentUser)) {
          void syncOrderFlowBomsTransaction({
            actor: currentUser,
            orders: [updatedOrder],
          }).catch((err) => console.warn('Order update Auto-BOM sync notice:', err));
        }
      })
      .catch(err => console.error("Failed to update order in Firestore:", err));
    if (newLog && !(currentUser && auth.currentUser)) {
      saveStatusLogToFirebase(newLog).catch(err => console.error("Failed to save status log in Firestore:", err));
    }
  };

  const handleDeleteOrder = async (orderId: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'orders', 'order')) {
      logAccessDeniedTelemetry('order', orderId, `Permission denied deleting order ${orderId}`, 'orders');
      alert('Permission Denied: Only Admin and Super Admin can move orders to Recently Deleted.');
      return;
    }

    const targetOrder = db.orders.find((o) => o.id === orderId);
    const label = targetOrder?.article_no ? `order ${targetOrder.article_no}` : "this order";
    if (
      !window.confirm(
        `Move ${label} to Recently Deleted? Related status logs and payments will also be archived and can be restored by an Admin within 30 days.`
      )
    ) {
      return;
    }

    try {
      setIsDeletingOrderId(orderId);

      // 1. Archive order + related logs/payments atomically to Recently Deleted Trash
      await deleteOrderFromFirebase(orderId, currentUser);

      // 2. Optimistically update local state immediately (onSnapshot will also seamlessly sync)
      updateDbState({
        ...db,
        orders: db.orders.filter((o) => o.id !== orderId),
        statusLogs: db.statusLogs.filter((l) => l.order_id !== orderId),
        payments: db.payments.filter((p) => p.order_id !== orderId),
      });
    } catch (error: any) {
      console.error("Failed to move order to Recently Deleted:", error);
      const message = error?.message || "Failed to move order to Recently Deleted. Please check your connection and try again.";
      alert(`Error deleting order: ${message}`);
    } finally {
      setIsDeletingOrderId(null);
    }
  };

  const handleSaveCustomerFromDirectory = (cust: Customer, crmCust?: CRMCustomer) => {
    const updatedCustomers = [cust, ...db.customers.filter((c) => c.id !== cust.id)];
    const synthesizedCrm: CRMCustomer = crmCust || {
      id: cust.id,
      name: cust.name,
      phone: cust.phone,
      address: cust.address,
      notes: cust.notes,
      preferredContactMethod: cust.whatsapp_opt_in ? 'WhatsApp' : 'Phone',
      source: 'Walkin',
      status: 'New Inquiry',
      created_at: cust.created_at || new Date().toISOString(),
      created_by: cust.created_by || currentUser?.name || 'Admin',
    };
    const updatedCrmCustomers = [synthesizedCrm, ...(db.crmCustomers || []).filter((c) => c.id !== cust.id)];

    updateDbState({
      ...db,
      customers: updatedCustomers,
      crmCustomers: updatedCrmCustomers,
    });

    saveCustomerToFirebase(cust, currentUser).catch((err) => console.error("Failed saving customer to Firebase:", err));
    saveCRMCustomerToFirebase(synthesizedCrm, currentUser).catch((err) => console.error("Failed saving CRM customer to Firebase:", err));
  };

  const handleDeleteCustomer = async (customerId: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'customers', 'customer')) {
      logAccessDeniedTelemetry('customer', customerId, `Permission denied deleting customer ${customerId}`, 'customers');
      alert('Permission Denied: Only Admin and Super Admin can move customers to Recently Deleted.');
      return;
    }
    if (!window.confirm("Move this customer profile to Recently Deleted? It can be restored by an Admin within 30 days.")) return;
    const targetId = customerId.trim();
    try {
      if (currentUser && auth.currentUser) {
        await archiveCustomerPairToTrash(targetId, currentUser);
      } else {
        await deleteCustomerFromFirebase(targetId);
        await deleteCRMCustomerFromFirebase(targetId);
      }
      const updated = db.customers.filter((c) => c.id !== targetId);
      const updatedCrm = (db.crmCustomers || []).filter((c) => c && c.id && c.id.trim() !== targetId);
      updateDbState({
        ...db,
        customers: updated,
        crmCustomers: updatedCrm,
      });
    } catch (err: any) {
      console.error("Failed moving customer to Recently Deleted:", err);
      alert(`Error deleting customer: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleAddPayment = (payment: Payment) => {
    const existsIdx = db.payments.findIndex(p => p.id === payment.id);
    let updatedPayments = [...db.payments];
    if (existsIdx > -1) {
      updatedPayments[existsIdx] = payment;
    } else {
      updatedPayments.push(payment);
    }
    updateDbState({
      ...db,
      payments: updatedPayments,
    });

    // Write to Firestore atomically with PAYMENT activity
    savePaymentToFirebase(payment, currentUser);
  };

  const handleAddUser = async (newUser: User): Promise<void> => {
    if (!currentUser || !canAssignStaffRole(currentUser, newUser.role)) {
      logAccessDeniedTelemetry('user', newUser.id, `Permission denied creating user role ${newUser.role}`, 'users');
      throw new Error('Permission Denied: Only an active Admin or Super Admin can create staff accounts.');
    }
    if (!isSuperAdminUser(currentUser) && isProtectedSuperAdminTarget(newUser)) {
      logAccessDeniedTelemetry('user', newUser.id, `Permission denied creating protected user role ${newUser.role}`, 'users');
      throw new Error('Permission Denied: Only an active Super Admin can create Super Admin or Owner accounts.');
    }

    await saveUserWithActivityToFirebase(newUser, currentUser, true);
    if (!isInternalSyntheticAuthEmail(newUser.email)) {
      await syncOperatorInviteToFirebase(newUser);
    }

    const displayIdentifier = newUser.login_id || newUser.email;
    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'USER_CREATED',
      user_email: currentUser.email || 'Admin',
      user_role: currentUser.role || 'admin',
      details: `Created authorized user "${newUser.name}" (${displayIdentifier}) with role ${newUser.role} and status ${newUser.status || 'ACTIVE'}`,
      timestamp: new Date().toISOString()
    };
    updateDbState({
      ...db,
      users: [...db.users, newUser],
      auditLogs: [auditLog, ...(db.auditLogs || [])],
    });
    void saveAuditLogToFirebase(auditLog);
  };

  const handleUpdateUser = async (updatedUser: User): Promise<void> => {
    const previousUser = db.users.find((u) => u.id === updatedUser.id);
    if (!currentUser) {
      throw new Error('Authentication required: Sign in as an active Admin or Super Admin to update staff accounts.');
    }
    const nextStatus = (updatedUser.status || (updatedUser.is_active === false ? 'INACTIVE' : 'ACTIVE')).toUpperCase();
    if (currentUser.id === updatedUser.id && nextStatus !== 'ACTIVE') {
      logAccessDeniedTelemetry('user', updatedUser.id, 'Blocked self-deactivation attempt', 'users');
      throw new Error('Security Protection: You cannot deactivate your own active account.');
    }
    const targetForAuth = previousUser ?? updatedUser;
    if (
      !canManageStaffTarget(currentUser, targetForAuth) ||
      (!isSuperAdminUser(currentUser) && isProtectedSuperAdminTarget(updatedUser)) ||
      (updatedUser.role !== previousUser?.role && !canAssignStaffRole(currentUser, updatedUser.role))
    ) {
      logAccessDeniedTelemetry('user', updatedUser.id, `Permission denied modifying user ${updatedUser.id}`, 'users');
      throw new Error('Permission Denied: You are not authorized to modify this staff account.');
    }

    await saveUserWithActivityToFirebase(updatedUser, currentUser, false);
    if (updatedUser.auth_uid) {
      await syncUserAuthMapToFirebase(updatedUser.auth_uid, updatedUser);
    }
    if (!isInternalSyntheticAuthEmail(updatedUser.email)) {
      await syncOperatorInviteToFirebase(updatedUser, previousUser?.email);
    }

    const displayIdentifier = updatedUser.login_id || updatedUser.email;
    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'USER_MODIFIED',
      user_email: currentUser.email || 'Admin',
      user_role: currentUser.role || 'admin',
      details: `Modified user "${updatedUser.name}" (${displayIdentifier}) - role: ${updatedUser.role}, status: ${updatedUser.status || 'ACTIVE'}`,
      timestamp: new Date().toISOString()
    };
    updateDbState({
      ...db,
      users: db.users.map((u) => (u.id === updatedUser.id ? updatedUser : u)),
      auditLogs: [auditLog, ...(db.auditLogs || [])],
    });
    if (currentUser.id === updatedUser.id) {
      setCurrentUser(updatedUser);
    }
    void saveAuditLogToFirebase(auditLog);
  };

  const handleUserSyncedFromServer = (syncedUser: User, isNew: boolean): void => {
    const exists = db.users.some((u) => u.id === syncedUser.id);
    const updatedUsers = exists
      ? db.users.map((u) => (u.id === syncedUser.id ? syncedUser : u))
      : isNew
        ? [...db.users, syncedUser]
        : [...db.users, syncedUser];
    updateDbState({
      ...db,
      users: updatedUsers,
    });
    if (currentUser && currentUser.id === syncedUser.id) {
      setCurrentUser(syncedUser);
    }
  };

  const handleDeleteUser = async (
    userId: string
  ): Promise<{ ok: boolean; error?: string; warning?: string }> => {
    if (!canMoveModuleRecordToTrash(currentUser, 'users', 'user')) {
      logAccessDeniedTelemetry('user', userId, `Permission denied revoking user ${userId}`, 'users');
      const error = 'Permission Denied: Only Admin and Super Admin can revoke and archive staff accounts.';
      return { ok: false, error };
    }

    const targetUser = db.users.find(u => u.id === userId);
    if (targetUser && !canDeleteStaffTarget(currentUser, targetUser)) {
      logAccessDeniedTelemetry('user', userId, `Permission denied deleting protected or self account ${userId}`, 'users');
      const error = 'Permission Denied: You cannot delete your own account, Super Admin accounts, or the Owner account.';
      return { ok: false, error };
    }

    if (!auth.currentUser) {
      const error = 'Authentication session required. Please sign back in as an active Admin or Super Admin to delete a staff account.';
      return { ok: false, error };
    }

    const safeIdPart = userId.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 64);
    const idempotencyKey = `del_${safeIdPart}_${Math.random().toString(36).substring(2, 10)}`;
    try {
      const result = await deleteStaffAccountRemote({
        userId,
        disableAuth: true,
        idempotencyKey,
      });

      const updatedUsers = db.users.filter((u) => u.id !== userId);
      const displayIdentifier = targetUser?.login_id || targetUser?.email || 'N/A';
      const auditLog: AuditLog = {
        id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
        event_type: 'USER_DELETED',
        user_email: currentUser?.email || 'Admin',
        user_role: currentUser?.role || 'admin',
        details: `Archived staff account "${targetUser?.name || userId}" (${displayIdentifier}) via backend lifecycle service`,
        timestamp: new Date().toISOString(),
      };
      updateDbState({
        ...db,
        users: updatedUsers,
        auditLogs: [auditLog, ...(db.auditLogs || [])],
      });

      if (currentUser && currentUser.id === userId) {
        handleLogout();
      }
      const warning = result.partialFailure
        ? formatStaffLifecyclePartialFailures(result.partialFailures) || undefined
        : undefined;
      return { ok: true, warning };
    } catch (err: unknown) {
      console.error('Failed deleting user via Stage 1 callable:', err);
      return {
        ok: false,
        error: formatStaffLifecycleError(err, 'delete and archive this staff account'),
      };
    }
  };

  // CRM CRUD State Handlers
  const handleSaveCRMCustomer = (cust: CRMCustomer) => {
    const exists = db.crmCustomers.some(c => c.id === cust.id);
    const updated = exists 
      ? db.crmCustomers.map(c => c.id === cust.id ? cust : c)
      : [cust, ...db.crmCustomers];

    // Synchronize customer directory
    const synthesizedCust: Customer = {
      id: cust.id,
      name: cust.name,
      phone: cust.phone,
      address: [cust.address, cust.city, cust.state, cust.pinCode].filter(Boolean).join(', ') || cust.address,
      notes: cust.notes || (cust.productRequirement ? `Requirement: ${cust.productRequirement}` : undefined),
      whatsapp_opt_in: cust.preferredContactMethod === 'WhatsApp' || Boolean(cust.whatsappNumber),
      created_at: cust.created_at || new Date().toISOString(),
      created_by: cust.created_by || currentUser?.name || 'Admin',
    };
    const updatedCustomers = [synthesizedCust, ...db.customers.filter(c => c.id !== cust.id)];

    updateDbState({ 
      ...db, 
      crmCustomers: updated,
      customers: updatedCustomers,
    });

    saveCRMCustomerToFirebase(cust, currentUser).catch((err) => console.error("Failed saving CRM customer to Firebase:", err));
    saveCustomerToFirebase(synthesizedCust, currentUser).catch((err) => console.error("Failed syncing customer to Firebase:", err));
  };

  const handleDeleteCRMCustomer = async (id: string) => {
    if (!id) return;
    if (!canMoveModuleRecordToTrash(currentUser, 'crm', 'crm_customer')) {
      logAccessDeniedTelemetry('crm_customer', id, `Permission denied deleting CRM customer ${id}`, 'crm');
      alert('Permission Denied: Only Admin and Super Admin can move CRM customers to Recently Deleted.');
      return;
    }
    const targetId = id.trim();
    try {
      if (targetId) {
        if (currentUser && auth.currentUser) {
          await archiveCustomerPairToTrash(targetId, currentUser);
        } else {
          await deleteCRMCustomerFromFirebase(targetId);
          await deleteCustomerFromFirebase(targetId);
        }
      }
      const updated = (db.crmCustomers || []).filter(c => c && c.id && c.id.trim() !== targetId);
      const updatedCust = db.customers.filter((c) => c.id !== targetId);
      updateDbState({ 
        ...db, 
        crmCustomers: updated,
        customers: updatedCust,
      });
    } catch (err: any) {
      console.error("Failed to move CRM customer to Recently Deleted:", err);
      alert(`Error deleting CRM customer: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMQuotation = (quote: CRMQuotation) => {
    const currentDb = latestDbRef.current;
    const custInfo = resolveQuotationCustomer(quote, currentDb.crmCustomers, currentDb.customers);
    const receivedAmt = Number(quote.received_amount) || 0;
    const isApproved = quote.status === 'Approved';
    const isInvoice = !isApproved && (receivedAmt > 0 || quote.status === 'INVOICED' || quote.status === 'Invoiced');
    const finalStatus = isApproved ? 'Approved' : (isInvoice ? 'INVOICED' : quote.status);

    const sanitizedQuote: CRMQuotation = {
      ...quote,
      status: finalStatus,
      customer_id: custInfo.id || quote.customer_id,
      customer_name: custInfo.name || quote.customer_name,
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

    const exists = currentDb.crmQuotations.some(q => q.id === sanitizedQuote.id);
    const updatedQuotations = exists
      ? currentDb.crmQuotations.map(q => q.id === sanitizedQuote.id ? sanitizedQuote : q)
      : [sanitizedQuote, ...currentDb.crmQuotations];

    saveCRMQuotationToFirebase(sanitizedQuote, currentUser).catch((err) => console.error("Failed saving quotation to Firebase:", err));

    const grandTotal = Number(sanitizedQuote.totalAmount) || 0;

    // Auto-create or update production orders whenever receivedAmount > 0 (Invoice) or Approved
    if ((isInvoice || isApproved) && Array.isArray(sanitizedQuote.items) && sanitizedQuote.items.length > 0) {
      let freshOrders = [...currentDb.orders];
      let freshPayments = [...currentDb.payments];
      let freshLogs = [...currentDb.statusLogs];
      let freshCustomers = [...currentDb.customers];
      let freshCrmCustomers = [...(currentDb.crmCustomers || [])];
      let freshCrmPayments = [...(currentDb.crmPayments || [])];

      // Ensure customer exists in db.customers
      if (!freshCustomers.some(c => c.id === sanitizedQuote.customer_id)) {
        const newCust: Customer = {
          id: sanitizedQuote.customer_id,
          name: sanitizedQuote.customer_name || 'Customer',
          phone: custInfo.phone || '',
          address: custInfo.city || custInfo.address || '',
          notes: custInfo.productRequirement || '',
          whatsapp_opt_in: true,
          created_at: new Date().toISOString(),
          created_by: currentUser?.id || 'admin',
        };
        freshCustomers = [newCust, ...freshCustomers];
        saveCustomerToFirebase(newCust, currentUser).catch(err => console.error("Customer save failed:", err));
      }

      // Update CRM customer status to Order Confirmed if appropriate
      const crmCustIdx = freshCrmCustomers.findIndex(c => c.id === sanitizedQuote.customer_id);
      if (crmCustIdx >= 0 && (!freshCrmCustomers[crmCustIdx].status || freshCrmCustomers[crmCustIdx].status === 'Lead' || freshCrmCustomers[crmCustIdx].status === 'Contacted')) {
        freshCrmCustomers[crmCustIdx] = {
          ...freshCrmCustomers[crmCustIdx],
          status: 'Order Confirmed'
        };
        saveCRMCustomerToFirebase(freshCrmCustomers[crmCustIdx], currentUser).catch(err => console.error("CRM Customer save failed:", err));
      }

      const allocatedItemTotals = allocateQuotationGrandTotalAcrossItems(sanitizedQuote);
      const syncedOrdersForBom: Order[] = [];

      sanitizedQuote.items.forEach((item, idx) => {
        const itemTotal =
          allocatedItemTotals[idx] !== undefined
            ? allocatedItemTotals[idx]
            : Math.max(0, grandTotal);

        let itemAdvance = 0;
        if (receivedAmt >= grandTotal && grandTotal > 0) {
          itemAdvance = itemTotal; // PAID
        } else if (receivedAmt > 0 && grandTotal > 0) {
          const ratio = receivedAmt / grandTotal;
          itemAdvance = Math.round(itemTotal * ratio);
          // If overall received is less than grand total, ensure item is PARTIAL
          if (itemAdvance >= itemTotal && receivedAmt < grandTotal) {
            itemAdvance = Math.max(0, itemTotal - 1);
          }
        }
        const itemBalance = Math.max(0, itemTotal - itemAdvance);

        // Deduplication lookup: Match by quotationRef + productId/itemId
        const existingOrderIndex = freshOrders.findIndex(o => {
          const isParentMatch = o.parent_order_id === sanitizedQuote.id || o.quotation_ref === sanitizedQuote.id || o.id === `${sanitizedQuote.id.replace('QT', 'ORD')}-${idx + 1}` || o.id === `${sanitizedQuote.id.replace('QT', 'ORD')}-${item.id}` || o.id === sanitizedQuote.id.replace('QT', 'ORD');
          const isItemMatch = o.quotation_item_id === item.id || (o as any).item_id === item.id || o.id.endsWith(`-${item.id}`) || o.id.endsWith(`-${idx + 1}`) || (sanitizedQuote.items.length === 1 && (o.parent_order_id === sanitizedQuote.id || o.quotation_ref === sanitizedQuote.id)) || (o.sub_category === item.furnitureItem && (o.parent_order_id === sanitizedQuote.id || o.quotation_ref === sanitizedQuote.id));
          return isParentMatch && isItemMatch;
        });

        if (existingOrderIndex >= 0) {
          // Update existing order while preserving assigned carpenter/progress and historical payment transactions
          const existing = freshOrders[existingOrderIndex];
          const existingOrderPayments = freshPayments.filter(p => p.order_id === existing.id);
          const recordedOrderPaidSum = existingOrderPayments.reduce(
            (sum, p) => sum + Math.max(0, Number(p.advance_paid) || 0),
            0
          );
          const effectiveOrderAdvance =
            existingOrderPayments.length > 0 ? recordedOrderPaidSum : itemAdvance;

          const updatedOrder: Order = {
            ...existing,
            parent_order_id: sanitizedQuote.id,
            quotation_ref: sanitizedQuote.id,
            quotation_item_id: item.id,
            customer_id: sanitizedQuote.customer_id,
            sub_category: item.furnitureItem || existing.sub_category,
            custom_size: item.dimensions || existing.custom_size || 'Custom',
            material: item.material || existing.material || 'Solid Teak Wood(Sagwan)',
            no_of_units: Math.max(1, Number(item.quantity) || existing.no_of_units || 1),
            delivery_date: sanitizedQuote.validUntil || existing.delivery_date,
            total_amount: itemTotal,
            advance_paid: effectiveOrderAdvance,
            special_notes: `Quotation Ref: ${sanitizedQuote.id} | Product: ${item.furnitureItem}`,
            updated_at: new Date().toISOString(),
          };
          freshOrders[existingOrderIndex] = updatedOrder;
          syncedOrdersForBom.push(updatedOrder);
          saveOrderToFirebase(updatedOrder, { actor: currentUser }).catch(err => console.error("Order update failed:", err));

          // Preserve actual recorded historical payment transactions without rewriting or reducing them.
          // Only create an initial payment log if none exist yet for this order and invoice advance > 0.
          if (existingOrderPayments.length === 0 && (isInvoice || itemAdvance > 0)) {
            const paymentRecord: Payment = {
              id: `pay_${updatedOrder.id}`,
              order_id: updatedOrder.id,
              total_amount: itemTotal,
              advance_paid: itemAdvance,
              balance_due: itemBalance,
              payment_date: sanitizedQuote.created_at ? sanitizedQuote.created_at.split('T')[0] : new Date().toISOString().split('T')[0],
              payment_mode: 'upi',
              notes: `Payment for Quotation Invoice ${sanitizedQuote.id} - ${item.furnitureItem}`,
              created_by: currentUser?.id || 'admin',
              created_at: new Date().toISOString(),
            };
            freshPayments = [paymentRecord, ...freshPayments];
            savePaymentToFirebase(paymentRecord, currentUser).catch(err => console.error("Payment save failed:", err));
          }
        } else {
          // Create new order
          const orderId = sanitizedQuote.items.length > 1
            ? `${sanitizedQuote.id.replace('QT', 'ORD')}-${idx + 1}`
            : sanitizedQuote.id.replace('QT', 'ORD');

          const cat = detectCategoryFromFurnitureItem(item.furnitureItem);
          const artNo = generateArticleNumber(cat, '', freshOrders, currentDb.users, idx);

          const normalizedOrderImages = (item.images || []).map((img: any, imgIdx: number) => ({
            id: `img_${sanitizedQuote.id}_${item.id || idx}_${imgIdx + 1}`,
            url: typeof img === 'string' ? img : (img?.url || ''),
            type: 'Design Reference' as const,
            uploaded_at: new Date().toISOString(),
            uploaded_by: sanitizedQuote.created_by || currentUser?.name || 'Admin'
          })).filter((img: any) => Boolean(img.url));

          const newOrder: Order = {
            id: orderId,
            parent_order_id: sanitizedQuote.id,
            quotation_ref: sanitizedQuote.id,
            quotation_item_id: item.id,
            article_no: artNo,
            customer_id: sanitizedQuote.customer_id,
            category: cat,
            sub_category: item.furnitureItem,
            size: item.dimensions || 'Custom',
            custom_size: item.dimensions || 'Custom',
            finish: 'Natural Teak Polish',
            special_notes: `Quotation Ref: ${sanitizedQuote.id} | Product: ${item.furnitureItem}`,
            design_type: 'Custom',
            material: item.material || 'Solid Teak Wood(Sagwan)',
            color_shade: 'Natural Teak / Walnut',
            no_of_units: Math.max(1, Number(item.quantity) || 1),
            carpenter_id: '', // assignedTo = null
            polish_person_id: '',
            current_status: 'Pending', // Rule 2 & 6: stage: "Pending"
            stage: 'Pending',
            wood_schedule_status: 'Pending',
            is_delayed: false, // Rule 2 & 6: status: "In Progress"
            priority: 'normal', // Rule 6: priority = "Normal"
            order_date: sanitizedQuote.created_at ? sanitizedQuote.created_at.split('T')[0] : new Date().toISOString().split('T')[0],
            delivery_date: sanitizedQuote.validUntil || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
            portal_token: Math.random().toString(36).substring(2, 10),
            portal_token_expires: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            qr_token: `https://bhisesworkshop.com/order/${orderId}`,
            created_at: new Date().toISOString(),
            created_by: sanitizedQuote.created_by || currentUser?.name || 'Admin',
            images: normalizedOrderImages,
            total_amount: itemTotal,
            advance_paid: itemAdvance,
          };

          freshOrders = [newOrder, ...freshOrders];
          syncedOrdersForBom.push(newOrder);

          // Create payment record for new order
          const paymentRecord: Payment = {
            id: `pay_${orderId}`,
            order_id: orderId,
            total_amount: itemTotal,
            advance_paid: itemAdvance,
            balance_due: itemBalance,
            payment_date: sanitizedQuote.created_at ? sanitizedQuote.created_at.split('T')[0] : new Date().toISOString().split('T')[0],
            payment_mode: 'upi',
            notes: `Advance payment for Quotation Invoice ${sanitizedQuote.id} - ${item.furnitureItem}`,
            created_by: currentUser?.id || 'admin',
            created_at: new Date().toISOString(),
          };
          freshPayments = [paymentRecord, ...freshPayments];
          savePaymentToFirebase(paymentRecord, currentUser).catch(err => console.error("Payment save failed:", err));

          // Create status log
          const log: StatusLog = {
            id: 'log_' + Math.random().toString(36).substring(2, 9),
            order_id: orderId,
            stage: 'Pending',
            changed_by: currentUser?.id || 'admin',
            changed_by_name: currentUser?.name || 'Admin',
            changed_by_role: currentUser?.role || 'admin',
            timestamp: new Date().toISOString(),
            note: `Production Order created from Quotation Invoice ${sanitizedQuote.id}. Article: ${artNo}. Item: ${item.furnitureItem}.`,
          };
          freshLogs = [log, ...freshLogs];
          saveOrderToFirebase(newOrder, {
            actor: currentUser,
            statusLog: log,
            isNew: true,
          }).catch(err => console.error("Order save failed:", err));
          if (!(currentUser && auth.currentUser)) {
            saveStatusLogToFirebase(log).catch(err => console.error("StatusLog save failed:", err));
          }
        }
      });

      // Sync CRM payments ledger using latest quotation Grand Total without ever reducing recorded payments
      const existingCrmPayIdx = freshCrmPayments.findIndex(cp => cp.order_id === sanitizedQuote.id || cp.id === `pay_${sanitizedQuote.id}`);
      const existingCrmPaid = existingCrmPayIdx >= 0 ? Math.max(0, Number(freshCrmPayments[existingCrmPayIdx].advance_paid) || 0) : 0;
      const syncedCrmAdvance = Math.max(existingCrmPaid, receivedAmt);
      const crmPaymentRecord: CRMPayment = {
        id: existingCrmPayIdx >= 0 ? freshCrmPayments[existingCrmPayIdx].id : `pay_${sanitizedQuote.id}`,
        customer_id: sanitizedQuote.customer_id,
        order_id: sanitizedQuote.id,
        total_amount: grandTotal,
        advance_paid: syncedCrmAdvance,
        balance_due: Math.max(0, grandTotal - syncedCrmAdvance),
        pending_amount: Math.max(0, grandTotal - syncedCrmAdvance),
        payment_method: existingCrmPayIdx >= 0 ? (freshCrmPayments[existingCrmPayIdx].payment_method || 'UPI') : 'UPI',
        payment_date: existingCrmPayIdx >= 0
          ? (freshCrmPayments[existingCrmPayIdx].payment_date || new Date().toISOString().split('T')[0])
          : (sanitizedQuote.created_at ? sanitizedQuote.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
      };
      if (existingCrmPayIdx >= 0) {
        freshCrmPayments[existingCrmPayIdx] = crmPaymentRecord;
      } else {
        freshCrmPayments = [crmPaymentRecord, ...freshCrmPayments];
      }
      saveCRMPaymentToFirebase(crmPaymentRecord, currentUser).catch(err => console.error("CRM Payment save failed:", err));

      updateDbState({
        ...currentDb,
        crmQuotations: updatedQuotations,
        orders: freshOrders,
        payments: freshPayments,
        statusLogs: freshLogs,
        customers: freshCustomers,
        crmCustomers: freshCrmCustomers,
        crmPayments: freshCrmPayments,
      });

      if (syncedOrdersForBom.length > 0 && currentUser && auth.currentUser && canAutoInitializeBom(currentUser)) {
        void syncOrderFlowBomsTransaction({
          actor: currentUser,
          orders: syncedOrdersForBom,
        }).catch((err) => console.warn('Quotation Auto-BOM sync notice:', err));
      }
    } else {
      updateDbState({ ...currentDb, crmQuotations: updatedQuotations });
    }
  };

  const handleDeleteCRMQuotation = async (id: string) => {
    const targetId = (id || '').trim();
    if (!targetId) return;
    if (!canSoftDeleteCRMQuotation(currentUser)) {
      logAccessDeniedTelemetry('crm_quotation', targetId, `Permission denied deleting quotation ${targetId}`, 'crm');
      alert('Permission Denied: You are not authorized to move quotations to Recently Deleted.');
      return;
    }
    try {
      await deleteCRMQuotationFromFirebase(targetId, currentUser);
      setDb((currentDb) => {
        const updated = (currentDb.crmQuotations || []).filter(
          q => q && q.id && q.id.trim() !== targetId && (q.customer_name?.trim() || (q.items && q.items.length > 0))
        );
        const nextDb = { ...currentDb, crmQuotations: updated };
        saveState(nextDb);
        return nextDb;
      });
    } catch (err: any) {
      console.error("Failed to move CRM quotation to Recently Deleted:", err);
      alert(`Error deleting quotation: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMFollowUp = (item: CRMFollowUp) => {
    const exists = db.crmFollowUps.some(f => f.id === item.id);
    const updated = exists
      ? db.crmFollowUps.map(f => f.id === item.id ? item : f)
      : [item, ...db.crmFollowUps];
    updateDbState({ ...db, crmFollowUps: updated });
    saveCRMFollowUpToFirebase(item, currentUser).catch(console.error);
  };

  const handleDeleteCRMFollowUp = async (id: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'crm', 'crm_followup')) {
      logAccessDeniedTelemetry('crm_followup', id, `Permission denied deleting follow-up ${id}`, 'crm');
      alert('Permission Denied: Only Admin and Super Admin can move follow-ups to Recently Deleted.');
      return;
    }
    try {
      await deleteCRMFollowUpFromFirebase(id, currentUser);
      const updated = db.crmFollowUps.filter(f => f.id !== id);
      updateDbState({ ...db, crmFollowUps: updated });
    } catch (err: any) {
      console.error("Failed to move CRM follow-up to Recently Deleted:", err);
      alert(`Error deleting follow-up: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMPayment = (item: CRMPayment) => {
    const exists = db.crmPayments.some(p => p.id === item.id);
    const updated = exists
      ? db.crmPayments.map(p => p.id === item.id ? item : p)
      : [item, ...db.crmPayments];
    updateDbState({ ...db, crmPayments: updated });
    saveCRMPaymentToFirebase(item, currentUser);
  };

  const handleDeleteCRMPayment = async (id: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'crm', 'crm_payment')) {
      logAccessDeniedTelemetry('crm_payment', id, `Permission denied deleting CRM payment ${id}`, 'crm');
      alert('Permission Denied: Only Admin and Super Admin can move CRM payments to Recently Deleted.');
      return;
    }
    try {
      await deleteCRMPaymentFromFirebase(id, currentUser);
      const updated = db.crmPayments.filter(p => p.id !== id);
      updateDbState({ ...db, crmPayments: updated });
    } catch (err: any) {
      console.error("Failed to move CRM payment to Recently Deleted:", err);
      alert(`Error deleting CRM payment: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMNote = (item: CRMNote) => {
    const exists = db.crmNotes.some(n => n.id === item.id);
    const updated = exists
      ? db.crmNotes.map(n => n.id === item.id ? item : n)
      : [item, ...db.crmNotes];
    updateDbState({ ...db, crmNotes: updated });
    saveCRMNoteToFirebase(item, currentUser).catch(console.error);
  };

  const handleDeleteCRMNote = async (id: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'crm', 'crm_note')) {
      logAccessDeniedTelemetry('crm_note', id, `Permission denied deleting CRM note ${id}`, 'crm');
      alert('Permission Denied: Only Admin and Super Admin can move CRM notes to Recently Deleted.');
      return;
    }
    try {
      await deleteCRMNoteFromFirebase(id, currentUser);
      const updated = db.crmNotes.filter(n => n.id !== id);
      updateDbState({ ...db, crmNotes: updated });
    } catch (err: any) {
      console.error("Failed to move CRM note to Recently Deleted:", err);
      alert(`Error deleting CRM note: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMAttachment = (item: CRMAttachment) => {
    const exists = db.crmAttachments.some(a => a.id === item.id);
    const updated = exists
      ? db.crmAttachments.map(a => a.id === item.id ? item : a)
      : [item, ...db.crmAttachments];
    updateDbState({ ...db, crmAttachments: updated });
    saveCRMAttachmentToFirebase(item, currentUser).catch(console.error);
  };

  const handleDeleteCRMAttachment = async (id: string) => {
    if (!canMoveModuleRecordToTrash(currentUser, 'crm', 'crm_attachment')) {
      logAccessDeniedTelemetry('crm_attachment', id, `Permission denied deleting CRM attachment ${id}`, 'crm');
      alert('Permission Denied: Only Admin and Super Admin can move CRM attachments to Recently Deleted.');
      return;
    }
    try {
      await deleteCRMAttachmentFromFirebase(id, currentUser);
      const updated = db.crmAttachments.filter(a => a.id !== id);
      updateDbState({ ...db, crmAttachments: updated });
    } catch (err: any) {
      console.error("Failed to move CRM attachment to Recently Deleted:", err);
      alert(`Error deleting CRM attachment: ${err?.message || 'Permission or network failure.'}`);
    }
  };

  const handleSaveCRMTimelineEvent = (item: CRMTimelineEvent) => {
    const exists = db.crmTimelineEvents.some(e => e.id === item.id);
    const updated = exists
      ? db.crmTimelineEvents.map(e => e.id === item.id ? item : e)
      : [item, ...db.crmTimelineEvents];
    updateDbState({ ...db, crmTimelineEvents: updated });
    saveCRMTimelineEventToFirebase(item);
  };

  const handleResequenceCRMCustomers = (): { changesCount: number; idMapping: Record<string, string> } => {
    const result = resequenceCRMCustomersInState(db);
    if (result.changesCount > 0) {
      updateDbState(result.updatedState);
      syncResequencedCRMCustomersToFirestore(result.idMapping, result.updatedState).catch(console.error);
    }
    return { changesCount: result.changesCount, idMapping: result.idMapping };
  };

  // CNC Workshop Handlers (Jobs & Tooling Inventory)
  const handleSaveCNCJob = async (job: CNCJob): Promise<void> => {
    await saveCNCJobToFirebase(job, currentUser);

    const currentDb = latestDbRef.current;
    const exists = (currentDb.cncJobs || []).some((j) => j.id === job.id);
    const updatedJobs = exists
      ? (currentDb.cncJobs || []).map((j) => (j.id === job.id ? job : j))
      : [job, ...(currentDb.cncJobs || [])];

    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'STATUS_CHANGED',
      user_email: currentUser?.email || 'Admin',
      user_role: currentUser?.role || 'admin',
      details: `${exists ? 'Updated' : 'Recorded'} CNC job "${job.article_no || job.job_number}" (${job.job_type}) - Status: ${job.status}, Machine: ${job.machine_name}, Amount: ₹${job.amount}`,
      timestamp: new Date().toISOString(),
    };

    updateDbState({
      ...currentDb,
      cncJobs: updatedJobs,
      auditLogs: [auditLog, ...(currentDb.auditLogs || [])],
    });

    saveAuditLogToFirebase(auditLog).catch((err) => console.error("Failed to save audit log to Firebase:", err));
  };

  const handleDeleteCNCJob = async (jobId: string): Promise<void> => {
    if (!canMoveModuleRecordToTrash(currentUser, 'cnc_workshop', 'cnc_job') || (currentUser && isOperatorRole(currentUser.role))) {
      console.warn('Permission Denied: Not authorized to delete CNC job records.');
      logAccessDeniedTelemetry('cnc_job', jobId, `Permission denied deleting CNC job ${jobId}`, 'cnc_workshop');
      throw new Error('Permission Denied: You are not authorized to delete CNC job records.');
    }

    await deleteCNCJobFromFirebase(jobId, currentUser);

    const currentDb = latestDbRef.current;
    const targetJob = (currentDb.cncJobs || []).find((j) => j.id === jobId);
    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'STATUS_CHANGED',
      user_email: currentUser?.email || 'Admin',
      user_role: currentUser?.role || 'admin',
      details: `Moved CNC job "${targetJob?.article_no || targetJob?.job_number || jobId}" to Recently Deleted`,
      timestamp: new Date().toISOString(),
    };

    const updatedJobs = (currentDb.cncJobs || []).filter((j) => j.id !== jobId);
    updateDbState({
      ...currentDb,
      cncJobs: updatedJobs,
      auditLogs: [auditLog, ...(currentDb.auditLogs || [])],
    });
    saveAuditLogToFirebase(auditLog).catch((err) => console.error("Failed to save audit log to Firebase:", err));
  };

  const handleSaveCNCTool = async (tool: CNCTool): Promise<void> => {
    await saveCNCToolToFirebase(tool, currentUser);

    const currentDb = latestDbRef.current;
    const exists = (currentDb.cncTools || []).some((t) => t.id === tool.id);
    const updatedTools = exists
      ? (currentDb.cncTools || []).map((t) => (t.id === tool.id ? tool : t))
      : [tool, ...(currentDb.cncTools || [])];

    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'STATUS_CHANGED',
      user_email: currentUser?.email || 'Admin',
      user_role: currentUser?.role || 'admin',
      details: `${exists ? 'Updated' : 'Cataloged'} CNC tool "${tool.name}" (${tool.tool_code}) - Condition: ${tool.condition}, Stock: ${tool.quantity_in_stock}`,
      timestamp: new Date().toISOString(),
    };

    updateDbState({
      ...currentDb,
      cncTools: updatedTools,
      auditLogs: [auditLog, ...(currentDb.auditLogs || [])],
    });

    saveAuditLogToFirebase(auditLog).catch((err) => console.error("Failed to save audit log to Firebase:", err));
  };

  const handleDeleteCNCTool = async (toolId: string): Promise<void> => {
    if (!canMoveModuleRecordToTrash(currentUser, 'cnc_workshop', 'cnc_tool')) {
      logAccessDeniedTelemetry('cnc_tool', toolId, `Permission denied deleting CNC tool ${toolId}`, 'cnc_workshop');
      throw new Error('Permission Denied: You are not authorized to delete CNC tool records.');
    }

    await deleteCNCToolFromFirebase(toolId, currentUser);

    const currentDb = latestDbRef.current;
    const targetTool = (currentDb.cncTools || []).find((t) => t.id === toolId);
    const auditLog: AuditLog = {
      id: 'audit_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now(),
      event_type: 'STATUS_CHANGED',
      user_email: currentUser?.email || 'Admin',
      user_role: currentUser?.role || 'admin',
      details: `Moved CNC tool "${targetTool?.name || toolId}" (${targetTool?.tool_code || 'N/A'}) to Recently Deleted`,
      timestamp: new Date().toISOString(),
    };

    const updatedTools = (currentDb.cncTools || []).filter((t) => t.id !== toolId);
    updateDbState({
      ...currentDb,
      cncTools: updatedTools,
      auditLogs: [auditLog, ...(currentDb.auditLogs || [])],
    });
    saveAuditLogToFirebase(auditLog).catch((err) => console.error("Failed to save audit log to Firebase:", err));
  };

  // Nav to specific order details tab
  const handleViewOrder = (orderId: string) => {
    setSelectedOrderId(orderId);
    setCurrentTab('order_details');
  };

  // Production Flag to show/hide Sandbox Simulation controls
  const SHOW_DEBUG_HUD = false;

  // If opened directly from downloaded PDF invoice or external payment link, render Customer Payment Portal
  if (isPaymentPortal) {
    return (
      <React.Suspense fallback={<TabLoadingFallback />}>
        <PaymentPortal
          onExit={() => {
            setIsPaymentPortal(false);
            window.history.replaceState({}, '', '/');
          }}
        />
      </React.Suspense>
    );
  }

  // While Firebase Auth restores persisted session on startup/refresh, avoid redirecting to LoginScreen
  if (authStatus === 'initializing') {
    return (
      <div className="min-h-screen bg-[#f7f5f0] flex flex-col">
        <div className="w-full flex justify-end px-4 sm:px-6 pt-3">
          <GlobalConnectionIndicator snapshot={connectionSnapshot} />
        </div>
        <div className="flex-1 flex flex-col items-center justify-center px-4">
          <div className="bg-white border border-stone-200 rounded-2xl shadow-lg px-8 py-7 flex flex-col items-center gap-3 text-center max-w-xs w-full">
            <Loader2 size={26} className="animate-spin text-[#593622]" />
            <div>
              <h2 className="text-sm font-black text-stone-900 tracking-tight">Bhisez Workshop</h2>
              <p className="text-[11px] text-stone-500 mt-0.5">Restoring your authenticated session...</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // If unauthenticated after initialization, render Login Screen
  if (authStatus === 'unauthenticated' || !currentUser) {
    return (
      <div className="min-h-screen bg-stone-100/50 relative flex flex-col">
        <div className="w-full flex justify-end px-4 sm:px-6 pt-3 absolute top-0 right-0 z-30 pointer-events-none">
          <div className="pointer-events-auto">
            <GlobalConnectionIndicator snapshot={connectionSnapshot} />
          </div>
        </div>
        {SHOW_DEBUG_HUD && (
          <React.Suspense fallback={null}>
            <SimulationHUD
              users={db.users}
              currentUser={null}
              onUserChange={handleHUDUserSwitch}
              onReset={handleResetDB}
            />
          </React.Suspense>
        )}
        <div className="mx-auto transition-all w-full flex-1 flex flex-col" style={{ maxWidth: simWidth }}>
          <LoginScreen
            users={db.users}
            onLoginSuccess={handleLoginSuccess}
            initialNotice={authNotice}
          />
        </div>
      </div>
    );
  }

  // Block normal application access until a temporary password is replaced on first login
  if (currentUser.must_change_password === true) {
    return (
      <ForcePasswordChangeGate
        currentUser={currentUser}
        onPasswordChanged={() => {
          // Stay on confirmation state until user signs in with the new password (refresh tokens were revoked server-side).
        }}
        onLogout={handleLogout}
      />
    );
  }

  const isAdmin = isAdminRole(currentUser.role);
  const isManager = currentUser.role === 'manager';

  return (
    <div className="min-h-screen bg-stone-100 flex flex-col relative transition-all duration-300">
      
      
      {isRestarting && (
        <div className="fixed inset-0 bg-stone-900/80 backdrop-blur-md z-[9999] flex items-center justify-center p-4">
          <div className="bg-white max-w-md w-full rounded-2xl border border-stone-200 p-6 shadow-2xl space-y-6 text-left">
            <div className="flex items-center gap-3">
              <div className="bg-amber-100 text-[#593622] p-2.5 rounded-xl flex items-center justify-center">
                <RefreshCw size={20} className="animate-spin text-[#593622]" />
              </div>
              <div>
                <h3 className="font-extrabold text-stone-900 text-sm uppercase tracking-wider">Restarting Workspace</h3>
                <p className="text-stone-500 text-[11px]">Re-initializing environment state and cache pipelines...</p>
              </div>
            </div>
            
            <div className="space-y-3 pt-2">
              <div className="flex items-center justify-between text-xs font-semibold">
                <span className={restartStage >= 1 ? "text-[#593622]" : "text-stone-400"}>
                  Dashboard (Overview of active orders, workers, & workshop)
                </span>
                {restartStage > 1 ? (
                  <Check size={14} className="text-green-600 font-extrabold" />
                ) : restartStage === 1 ? (
                  <Loader2 size={14} className="animate-spin text-[#593622]" />
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full border border-stone-300" />
                )}
              </div>

              <div className="flex items-center justify-between text-xs font-semibold">
                <span className={restartStage >= 2 ? "text-[#593622]" : "text-stone-400"}>
                  Financial Ledger Overview
                </span>
                {restartStage > 2 ? (
                  <Check size={14} className="text-green-600 font-extrabold" />
                ) : restartStage === 2 ? (
                  <Loader2 size={14} className="animate-spin text-[#593622]" />
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full border border-stone-300" />
                )}
              </div>

              <div className="flex items-center justify-between text-xs font-semibold">
                <span className={restartStage >= 3 ? "text-[#593622]" : "text-stone-400"}>
                  Bespoke CRM (Lead funnels & quotations)
                </span>
                {restartStage > 3 ? (
                  <Check size={14} className="text-green-600 font-extrabold" />
                ) : restartStage === 3 ? (
                  <Loader2 size={14} className="animate-spin text-[#593622]" />
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full border border-stone-300" />
                )}
              </div>

              <div className="flex items-center justify-between text-xs font-semibold">
                <span className={restartStage >= 4 ? "text-[#593622]" : "text-stone-400"}>
                  Orders Pipeline
                </span>
                {restartStage > 4 ? (
                  <Check size={14} className="text-green-600 font-extrabold" />
                ) : restartStage === 4 ? (
                  <Loader2 size={14} className="animate-spin text-[#593622]" />
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full border border-stone-300" />
                )}
              </div>

              <div className="flex items-center justify-between text-xs font-semibold">
                <span className={restartStage >= 5 ? "text-[#593622]" : "text-stone-400"}>
                  Customer Directory
                </span>
                {restartStage > 5 ? (
                  <Check size={14} className="text-green-600 font-extrabold" />
                ) : restartStage === 5 ? (
                  <Loader2 size={14} className="animate-spin text-[#593622]" />
                ) : (
                  <span className="w-2.5 h-2.5 rounded-full border border-stone-300" />
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      
      {/* Simulation HUD (Sandbox Controls) */}
      {SHOW_DEBUG_HUD && (
        <React.Suspense fallback={null}>
          <SimulationHUD
            users={db.users}
            currentUser={currentUser}
            onUserChange={handleHUDUserSwitch}
            onReset={handleResetDB}
          />
        </React.Suspense>
      )}

      {/* Main Sandbox limits wrapper */}
      <div className="mx-auto w-full transition-all duration-300 flex-1 flex flex-col lg:flex-row" style={{ maxWidth: simWidth }}>
        
        {/* Responsive Side Menu Drawer */}
        <Sidebar
          currentUser={currentUser}
          currentTab={currentTab}
          onTabChange={(tab) => {
            setSelectedOrderId(null);
            setCurrentTab(tab);
          }}
          onLogout={handleLogout}
          notificationsCount={db.orders.filter(o => normalizeStage(o.current_status || (o as any).stage) === 'Pending').length}
          hardwarePermissions={hardwarePermissions}
          hardwareIsSuperAdmin={hardwareIsSuperAdmin}
          connectionSnapshot={connectionSnapshot}
          customRoles={customRoles}
        />

        {/* Dynamic Inner Application Page Canvas */}
        <div className="flex-1 flex flex-col min-w-0">
          <header className="hidden lg:flex items-center justify-end px-8 h-12 border-b border-stone-200/80 bg-white/85 backdrop-blur-xs sticky top-0 z-30 shrink-0">
            <GlobalConnectionIndicator snapshot={connectionSnapshot} />
          </header>
          <main className="flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto pb-6 sm:pb-8">
          <React.Suspense fallback={<TabLoadingFallback />}>

          {/* TAB: DASHBOARD VIEW (Admin Only) */}
          {currentTab === 'dashboard' && isUserAuthorized(currentUser, 'dashboard', customRoles) && (
            <motion.div
              key="dashboard"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <DashboardTab
                orders={db.orders}
                users={db.users}
                customers={db.customers}
                payments={db.payments}
                crmQuotations={db.crmQuotations}
                crmPayments={db.crmPayments}
                onNavigateTab={(tab) => setCurrentTab(tab)}
                onViewOrder={handleViewOrder}
                onQuickCrmAction={(action) => {
                  setCrmAction(action);
                  setCurrentTab('crm');
                }}
              />
            </motion.div>
          )}

          {/* TAB: CRM MODULE TAB (Admin & Manager) */}
          {currentTab === 'crm' && isUserAuthorized(currentUser, 'crm', customRoles) && (
            <motion.div
              key="crm"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <CRMTab
                db={db}
                onSaveCRMCustomer={handleSaveCRMCustomer}
                onDeleteCRMCustomer={handleDeleteCRMCustomer}
                onSaveCRMQuotation={handleSaveCRMQuotation}
                onDeleteCRMQuotation={handleDeleteCRMQuotation}
                onSaveCRMFollowUp={handleSaveCRMFollowUp}
                onDeleteCRMFollowUp={handleDeleteCRMFollowUp}
                onSaveCRMPayment={handleSaveCRMPayment}
                onDeleteCRMPayment={handleDeleteCRMPayment}
                onSaveCRMNote={handleSaveCRMNote}
                onDeleteCRMNote={handleDeleteCRMNote}
                onSaveCRMAttachment={handleSaveCRMAttachment}
                onDeleteCRMAttachment={handleDeleteCRMAttachment}
                onSaveCRMTimelineEvent={handleSaveCRMTimelineEvent}
                onSaveOrder={handleSaveOrder}
                currentUser={currentUser}
                users={db.users}
                onResequenceCRMCustomers={handleResequenceCRMCustomers}
                onApproveQuotation={(quote) => {
                  setPreselectedQuotationId(quote.id);
                  setCurrentTab('detail_order_form');
                }}
                crmAction={crmAction}
                onResetCrmAction={() => setCrmAction(null)}
                crmDeepLink={crmDeepLink}
                onResetCrmDeepLink={() => setCrmDeepLink(null)}
                onViewOrder={handleViewOrder}
              />
            </motion.div>
          )}

          {/* TAB: ORDERS DIRECTORY LISTINGS (Admin & Manager) */}
          {currentTab === 'orders' && isUserAuthorized(currentUser, 'orders', customRoles) && (
            <motion.div
              key="orders"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <OrdersTab
                orders={db.orders}
                users={db.users}
                customers={db.customers}
                payments={db.payments}
                statusLogs={db.statusLogs}
                crmQuotations={db.crmQuotations}
                crmCustomers={db.crmCustomers}
                crmPayments={db.crmPayments}
                currentUser={currentUser}
                onViewOrder={handleViewOrder}
                onUpdateOrder={handleUpdateOrder}
                onNavigateTab={(tab) => setCurrentTab(tab)}
                isAdmin={isAdmin}
                onDeleteOrder={handleDeleteOrder}
                isDeletingOrderId={isDeletingOrderId}
              />
            </motion.div>
          )}

          {/* TAB: CUSTOMER PROFILES PIPELINES & HISTORY (Admin Only) */}
          {currentTab === 'customers' && isUserAuthorized(currentUser, 'customers', customRoles) && (
            <motion.div
              key="customers"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <CustomersTab
                orders={db.orders}
                customers={db.customers}
                payments={db.payments}
                users={db.users}
                onViewOrder={handleViewOrder}
                crmQuotations={db.crmQuotations}
                crmPayments={db.crmPayments}
                onDeleteCustomer={handleDeleteCustomer}
                onSaveCustomer={handleSaveCustomerFromDirectory}
                currentUser={currentUser}
                onNavigateTab={(tab) => setCurrentTab(tab as any)}
              />
            </motion.div>
          )}

          {/* TAB: WOOD MANAGEMENT REQUIREMENT REQUESTS (Admin & Wood Tab Manager) */}
          {currentTab === 'wood_management' && isUserAuthorized(currentUser, 'wood_management', customRoles) && (
            <motion.div
              key="wood_management"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <WoodManagementTab
                orders={db.orders}
                customers={db.customers}
                onOrderUpdate={handleUpdateOrder}
              />
            </motion.div>
          )}

          {/* TAB: CNC WORKSHOP (Admin & CNC Manager) */}
          {currentTab === 'cnc_workshop' && isUserAuthorized(currentUser, 'cnc_workshop', customRoles) && (
            <motion.div
              key="cnc_workshop"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <CNCWorkshopTab
                orders={db.orders}
                customers={db.customers}
                users={db.users}
                currentUser={currentUser!}
                cncJobs={db.cncJobs || []}
                cncTools={db.cncTools || []}
                statusLogs={db.statusLogs || []}
                onSaveJob={handleSaveCNCJob}
                onDeleteJob={handleDeleteCNCJob}
                onSaveTool={handleSaveCNCTool}
                onDeleteTool={handleDeleteCNCTool}
                onUpdateOrder={handleUpdateOrder}
                onAddUser={handleAddUser}
                onUpdateUser={handleUpdateUser}
                onDeleteUser={handleDeleteUser}
                onUserSyncedFromServer={handleUserSyncedFromServer}
              />
            </motion.div>
          )}

          {/* TAB: CREATE NEW CUSTOM SERIAL ORDER (Wizard Form, Admin & Manager) */}
          {currentTab === 'create_order' && isUserAuthorized(currentUser, 'create_order', customRoles) && (
            <motion.div
              key="create_order"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
               <OrderForm
                orders={db.orders}
                users={db.users}
                customers={db.customers}
                currentUser={currentUser}
                crmQuotations={db.crmQuotations}
                onOpenDetailOrderForm={(quotationId) => {
                  if (quotationId) {
                    setPreselectedQuotationId(quotationId);
                  }
                  setCurrentTab('detail_order_form');
                }}
                onOpenCRM={() => setCurrentTab('crm')}
                onSave={(newOrder, newCustomer) => {
                  handleSaveOrder(newOrder, newCustomer);
                  setWorkOrderDraft(null);
                }}
                onCancel={() => {
                  setWorkOrderDraft(null);
                  setCurrentTab('orders');
                }}
                initialDraft={workOrderDraft}
                onClearDraft={() => setWorkOrderDraft(null)}
              />
            </motion.div>
          )}

          {/* TAB: CALENDAR DEADLINES TRACKING (Admin Only) */}
          {currentTab === 'calendar' && isUserAuthorized(currentUser, 'calendar', customRoles) && (
            <motion.div
              key="calendar"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <CalendarTab
                orders={db.orders}
                customers={db.customers}
                onViewOrder={handleViewOrder}
                onNavigateTab={(tab) => setCurrentTab(tab)}
              />
            </motion.div>
          )}

          {/* TAB: TEAM MEMBERS DIRECTORY ROSTERS (Admin Only) */}
          {currentTab === 'users' && isUserAuthorized(currentUser, 'users', customRoles) && (
            <motion.div
              key="users"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <UsersTab
                users={db.users}
                auditLogs={db.auditLogs || []}
                onAddUser={handleAddUser}
                onUpdateUser={handleUpdateUser}
                onDeleteUser={handleDeleteUser}
                onUserSyncedFromServer={handleUserSyncedFromServer}
                currentUser={currentUser}
                customRoles={customRoles}
                onRolesChanged={setCustomRoles}
              />
            </motion.div>
          )}

          {/* TAB: CARPENTER REPORTS VIEW (Admin Only) */}
          {currentTab === 'carpenter-reports' && isUserAuthorized(currentUser, 'carpenter-reports', customRoles) && (
            <motion.div
              key="carpenter-reports"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className="space-y-6"
            >
              <CarpenterReportsTab db={db} currentUser={currentUser!} />
            </motion.div>
          )}

          {/* TAB: SETTINGS & PARAMETERS (Simulated, Admin Only) */}
          {currentTab === 'settings' && isUserAuthorized(currentUser, 'settings', customRoles) && (
            <motion.div
              key="settings"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className="space-y-6 font-sans"
            >
              <div>
                <h1 className="text-2xl font-black text-stone-900 tracking-tight font-display">Staging Settings</h1>
                <p className="text-stone-500 text-xs">Configure custom furniture category templates and alert thresholds</p>
              </div>
              <div className="bg-white p-6 rounded-2xl border border-stone-200 space-y-4">
                <strong className="text-stone-850 text-xs block font-bold uppercase tracking-wider">SMS & WhatsApp Alerts Gateway</strong>
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between border-b pb-2">
                    <div>
                      <strong className="block text-stone-800 text-xs">On creation: Send welcome link</strong>
                      <span className="text-[10px] text-stone-400 block font-normal">Triggers private tracking URL automatically on WhatsApp</span>
                    </div>
                    <span className="h-5 w-9 bg-green-500 rounded-full flex items-center px-1 font-bold"><span className="h-4.5 w-4.5 bg-white rounded-full ml-auto" /></span>
                  </div>
                  <div className="flex items-center justify-between border-b pb-2">
                    <div>
                      <strong className="block text-stone-800 text-xs">On QC Failure: Alert technician</strong>
                      <span className="text-[10px] text-stone-400 block font-normal">Sends immediate SMS alerts to assigned carpenters containing notes</span>
                    </div>
                    <span className="h-5 w-9 bg-green-500 rounded-full flex items-center px-1 font-bold"><span className="h-4.5 w-4.5 bg-white rounded-full ml-auto" /></span>
                  </div>
                </div>
              </div>

              <div className="bg-white p-6 rounded-2xl border border-stone-200 space-y-4">
                <strong className="text-[#593622] text-xs block font-extrabold uppercase tracking-wider">System Control & Refresh</strong>
                <p className="text-stone-500 text-xs">
                  Reload the application engine and reinitialize all primary interface modules, live feeds, and caches.
                </p>
                <div className="pt-2">
                  <button
                    onClick={handleRestartApp}
                    className="inline-flex items-center gap-2 px-4 py-2.5 bg-[#593622] hover:bg-[#402414] active:scale-[0.98] text-white text-xs font-bold uppercase tracking-wider rounded-xl shadow-xs transition cursor-pointer"
                  >
                    <RefreshCw size={13} className="animate-spin-slow" />
                    Restart App
                  </button>
                </div>
              </div>
            </motion.div>
          )}

          {/* TAB: DETAIL ORDER FORM (Admin & Manager) */}
          {currentTab === 'detail_order_form' && isUserAuthorized(currentUser, 'detail_order_form', customRoles) && (
            <motion.div
              key="detail_order_form"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <DetailOrderFormTab
                orders={db.orders}
                customers={db.customers}
                users={db.users}
                payments={db.payments}
                crmQuotations={db.crmQuotations}
                crmCustomers={db.crmCustomers}
                crmAttachments={db.crmAttachments}
                preselectedQuotationId={preselectedQuotationId}
                onClearPreselectedQuotation={() => setPreselectedQuotationId(null)}
                onSendToWorkOrder={(draft) => {
                  setWorkOrderDraft(draft);
                  setCurrentTab('create_order');
                }}
              />
            </motion.div>
          )}

          {/* TAB: MATERIAL REQUIREMENT PLANNING (MRP) (Admin & authorized Wood MRP Operators) */}
          {currentTab === 'mrp' && isUserAuthorized(currentUser, 'mrp', customRoles) && (
            <motion.div
              key="mrp"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <MaterialRequirementPlanning
                selectedOrderId={selectedOrderId || ''}
                orders={db.orders}
                customers={db.customers}
                onOrderUpdate={handleUpdateOrder}
                currentUser={currentUser}
                hardwarePermissions={hardwarePermissions}
                hardwareIsSuperAdmin={hardwareIsSuperAdmin}
              />
            </motion.div>
          )}

          {/* TAB: INDEPENDENT HARDWARE MANAGEMENT MODULE (Granted Hardware capabilities) */}
          {currentTab === 'hardware' && (hardwareIsSuperAdmin || hasAnyHardwareViewCapability(hardwarePermissions)) && (
            <motion.div
              key="hardware"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <HardwareManagementModule
                orders={db.orders}
                customers={db.customers}
                selectedOrderId={selectedOrderId || undefined}
                currentUser={currentUser}
                permissions={hardwarePermissions}
                isSuperAdmin={hardwareIsSuperAdmin}
              />
            </motion.div>
          )}

          {/* TAB: WORKER ASSIGNED WORKBENCH (Carpenter, Polish Person, QC Staff) */}
          {currentTab === 'my_orders' && isUserAuthorized(currentUser, 'my_orders', customRoles) && (
            <motion.div
              key="my_orders"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <WorkerDashboard
                currentUser={currentUser}
                users={db.users}
                orders={db.orders}
                customers={db.customers}
                statusLogs={db.statusLogs}
                onUpdateOrder={handleUpdateOrder}
                onDeleteOrder={handleDeleteOrder}
                onAddOrder={handleSaveOrder}
              />
            </motion.div>
          )}

          {/* TAB: PROFILE PAGE (Carpenter / Worker Profile Dashboard) */}
          {currentTab === 'profile' && isUserAuthorized(currentUser, 'profile', customRoles) && (
            <motion.div
              key="profile"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <CarpenterProfileDashboard
                currentUser={currentUser}
                users={db.users}
                orders={db.orders}
                customers={db.customers}
                statusLogs={db.statusLogs}
                onRefresh={() => {
                  refreshWorkerWorkspaceCollections()
                    .then((remoteData) => {
                      setDb((prev) => ({ ...prev, ...remoteData }));
                    })
                    .catch(console.error);
                }}
              />
            </motion.div>
          )}

          {/* SUB-VIEW TAB: FULL SPEC SHEET & DETAILS */}
          {currentTab === 'order_details' && selectedOrderId && isUserAuthorized(currentUser, 'order_details', customRoles) && (
            <motion.div
              key="order_details"
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <OrderDetailsView
                orderId={selectedOrderId}
                orders={db.orders}
                users={db.users}
                customers={db.customers}
                crmCustomers={db.crmCustomers}
                crmQuotations={db.crmQuotations}
                crmPayments={db.crmPayments}
                statusLogs={db.statusLogs}
                payments={db.payments}
                onBack={() => {
                  setSelectedOrderId(null);
                  setCurrentTab(getDefaultTabForRole(currentUser.role));
                }}
                onUpdateOrder={handleUpdateOrder}
                onAddPayment={handleAddPayment}
                onNavigateToCRMQuotation={(quoteId, mode) => {
                  setCrmDeepLink({ quoteId, mode: mode || 'quotation', nonce: Date.now() });
                  setCurrentTab('crm');
                }}
                currentUser={currentUser}
              />
            </motion.div>
          )}

          {/* FALLBACK / ACCESS DENIED SCREEN */}
          {!canAccessTab(currentUser.role, currentTab) &&
            currentTab !== 'order_details' &&
            !(currentTab === 'hardware' && !hardwarePermissionsLoaded) && (
            <motion.div
              key="access_denied"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-white rounded-2xl border border-rose-200 p-8 text-center space-y-4 max-w-lg mx-auto my-12 shadow-sm"
            >
              <div className="h-14 w-14 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-100">
                <ShieldAlert size={28} />
              </div>
              <div>
                <h3 className="text-lg font-black text-stone-900 font-display">Access Restricted</h3>
                <p className="text-stone-500 text-xs mt-1">
                  Your role (<strong className="text-stone-800 uppercase">{getRoleDisplayName(currentUser.role)}</strong>) does not have permission to access the requested module.
                </p>
              </div>
              <button
                onClick={() => setCurrentTab(getDefaultTabForRole(currentUser.role))}
                className="bg-[#593622] hover:bg-[#402414] text-white text-xs font-bold px-5 py-2.5 rounded-xl shadow transition cursor-pointer"
              >
                Go to Authorized Workspace
              </button>
            </motion.div>
          )}

          </React.Suspense>

          {/* CLOUD SYNC & BACKUP MODAL */}
          {isCloudSyncOpen && (
            <React.Suspense fallback={null}>
              <CloudSyncModal
                isOpen={isCloudSyncOpen}
                onClose={() => setIsCloudSyncOpen(false)}
                db={db}
                onDbUpdate={updateDbState}
                firebaseConnected={firebaseConnected}
              />
            </React.Suspense>
          )}

        </main>
        </div>
      </div>
    </div>
  );
}
