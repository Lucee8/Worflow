/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  ArrowLeftRight,
  BookOpen,
  Briefcase,
  Boxes,
  Compass,
  HelpCircle,
  LayoutDashboard,
  Lock,
  Menu,
  Package,
  Receipt,
  RotateCcw,
  ShieldAlert,
  TrendingUp,
  Truck,
  Users,
  X,
} from 'lucide-react';
import { auth } from '../../db/firebase';
import { resolveAuthenticatedUserFromFirebase } from '../../db/firebaseService';
import type { ActivityActorUser } from '../../db/activityService';
import { migrateLegacyHardwareItemsTransaction } from '../../db/hardwareService';
import { subscribeMyHardwarePermissions } from '../../db/hardwarePermissionService';
import {
  canAccessHardwareScreen,
  createEmptyHardwarePermissions,
  getFirstAccessibleHardwareScreen,
  hasAnyHardwareCapability,
  hasAnyHardwareViewCapability,
  hasHardwareCapability,
} from '../hardwarePermissions';
import { computeHardwareStockStatus } from '../hardwareAccounting';
import type { HardwareItem } from '../mrpHelpers';
import { Customer, HardwarePermissionsMap, Order, User } from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareLoadingSpinner,
  HardwareModal,
} from './HardwareUICommon';
import {
  createEmptyHardwareWorkspaceState,
  formatDateShort,
  getIndianFinancialYearLabel,
  HardwareScreenId,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  subscribeHardwareWorkspace,
  todayISTDateString,
} from './hardwareUIServiceBoundary';
import HardwareDashboard from './HardwareDashboard';
import HardwareItems from './HardwareItems';
import HardwarePurchases from './HardwarePurchases';
import HardwarePriceTrends from './HardwarePriceTrends';
import HardwareJobs from './HardwareJobs';
import HardwareIssues from './HardwareIssues';
import HardwareReturns from './HardwareReturns';
import HardwareLedger from './HardwareLedger';
import HardwareSuppliers from './HardwareSuppliers';
import HardwareStaff from './HardwareStaff';

interface HardwareManagementModuleProps {
  orders: Order[];
  customers?: Customer[];
  selectedOrderId?: string;
  currentUser?: User | null;
  permissions?: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
}

const SCREEN_META: Record<HardwareScreenId, { title: string; subtitle: string }> = {
  dashboard: {
    title: 'Hardware Dashboard',
    subtitle: 'Real-time hardware stock pulse, procurement, and job issue tracking',
  },
  items: {
    title: 'Hardware Items',
    subtitle: 'Inventory catalog, stock thresholds, and capability-gated stock operations',
  },
  purchases: {
    title: 'Hardware Purchases',
    subtitle: 'Supplier invoices, hardware receipts, separate GST tracking, and capability-gated reversals',
  },
  'price-trends': {
    title: 'Purchase Price Trends',
    subtitle: 'Unit-consistent historical purchase rates (Excl. GST) by hardware item',
  },
  jobs: {
    title: 'Hardware Jobs',
    subtitle: 'Per-product-line jobs linked to confirmed OrderFlow orders · Manual completion & reopen controls',
  },
  issues: {
    title: 'Hardware Issues',
    subtitle: 'Issue hardware to active jobs at locked weighted average cost · Capability-gated shortage override',
  },
  returns: {
    title: 'Hardware Returns',
    subtitle: 'Return unused hardware against original issue allocations at locked issue cost',
  },
  ledger: {
    title: 'Stock Ledger',
    subtitle: 'Immutable chronological stock transactions · Reversals posted as separate linked entries',
  },
  suppliers: {
    title: 'Hardware Suppliers',
    subtitle: 'Approved hardware vendors, GSTIN records, and supplier purchase history',
  },
  staff: {
    title: 'Hardware Staff & Permissions',
    subtitle: 'Independent Hardware capability profiles, workshop staff directory, and permission audit log',
  },
};

export default function HardwareManagementModule({
  orders,
  customers = [],
  selectedOrderId = '',
  currentUser = null,
  permissions: passedPermissions,
  isSuperAdmin: passedIsSuperAdmin,
}: HardwareManagementModuleProps) {
  const [activeScreen, setActiveScreen] = useState<HardwareScreenId>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [itemsInitialStatusFilter, setItemsInitialStatusFilter] = useState<string>('ALL');
  const [preselectedTrendItemId, setPreselectedTrendItemId] = useState<string>('');

  const [authUser, setAuthUser] = useState<{
    uid: string;
    email?: string | null;
    displayName?: string | null;
  } | null>(
    auth.currentUser
      ? {
          uid: auth.currentUser.uid,
          email: auth.currentUser.email,
          displayName: auth.currentUser.displayName,
        }
      : null
  );
  const [resolvedUserProfile, setResolvedUserProfile] = useState<User | null>(currentUser || null);

  const [standalonePerms, setStandalonePerms] = useState<HardwarePermissionsMap>(
    createEmptyHardwarePermissions()
  );
  const [standaloneIsSuperAdmin, setStandaloneIsSuperAdmin] = useState(false);
  const [standaloneLoaded, setStandaloneLoaded] = useState(passedPermissions !== undefined);

  const [workspace, setWorkspace] = useState<HardwareWorkspaceState>(() =>
    createEmptyHardwareWorkspaceState(true)
  );

  const [globalFeedback, setGlobalFeedback] = useState<{
    type: 'success' | 'error' | 'info' | 'warning';
    message: string;
  } | null>(null);
  const [migratingLegacy, setMigratingLegacy] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      if (fbUser) {
        setAuthUser({
          uid: fbUser.uid,
          email: fbUser.email,
          displayName: fbUser.displayName,
        });
        void resolveAuthenticatedUserFromFirebase(fbUser.uid, fbUser.email)
          .then((profile) => setResolvedUserProfile(profile || currentUser || null))
          .catch(() => setResolvedUserProfile(currentUser || null));
      } else {
        setAuthUser(null);
        setResolvedUserProfile(null);
      }
    });
    return () => unsubAuth();
  }, [currentUser]);

  // Subscribe standalone if props were not injected by App.tsx
  useEffect(() => {
    if (passedPermissions !== undefined) {
      setStandaloneLoaded(true);
      return;
    }
    const unsub = subscribeMyHardwarePermissions(
      (snap) => {
        setStandalonePerms(snap.permissions);
        setStandaloneIsSuperAdmin(snap.isVerifiedSuperAdmin);
        setStandaloneLoaded(true);
      },
      () => {
        setStandalonePerms(createEmptyHardwarePermissions());
        setStandaloneIsSuperAdmin(false);
        setStandaloneLoaded(true);
      }
    );
    return () => unsub();
  }, [passedPermissions]);

  const effectivePermissions = passedPermissions ?? standalonePerms;
  const effectiveIsSuperAdmin = passedIsSuperAdmin ?? standaloneIsSuperAdmin;
  const permissionsLoaded = passedPermissions !== undefined ? true : standaloneLoaded;

  const canEnterHardwareModule = useMemo(
    () => effectiveIsSuperAdmin || hasAnyHardwareViewCapability(effectivePermissions),
    [effectiveIsSuperAdmin, effectivePermissions]
  );

  // Enforce active screen belongs to permitted screens
  useEffect(() => {
    if (!permissionsLoaded || !canEnterHardwareModule) return;
    if (effectiveIsSuperAdmin) return;
    if (!canAccessHardwareScreen(effectivePermissions, activeScreen)) {
      const firstAllowed = getFirstAccessibleHardwareScreen(effectivePermissions);
      if (firstAllowed) {
        setActiveScreen(firstAllowed);
      }
    }
  }, [permissionsLoaded, canEnterHardwareModule, effectiveIsSuperAdmin, effectivePermissions, activeScreen]);

  // Attach least-privilege scoped Firestore workspace listeners
  useEffect(() => {
    const unsubWorkspace = subscribeHardwareWorkspace(
      {
        permissions: effectivePermissions,
        isSuperAdmin: effectiveIsSuperAdmin,
        permissionsLoaded,
        customerLookup: customers,
      },
      setWorkspace
    );
    return () => unsubWorkspace();
  }, [effectivePermissions, effectiveIsSuperAdmin, permissionsLoaded, customers]);

  const currentActor = useMemo<ActivityActorUser | null>(() => {
    const baseUser = resolvedUserProfile || currentUser;
    if (baseUser) {
      return {
        id: baseUser.id,
        name: baseUser.name,
        email: baseUser.email,
        role: baseUser.role,
        status: baseUser.status,
        is_active: baseUser.is_active,
        auth_uid: authUser?.uid || baseUser.auth_uid,
      };
    }
    return null;
  }, [resolvedUserProfile, currentUser, authUser]);

  const canMigrateLegacy = useMemo(
    () => effectiveIsSuperAdmin || hasHardwareCapability(effectivePermissions, 'items.migrate_legacy'),
    [effectiveIsSuperAdmin, effectivePermissions]
  );

  const hasAnyWriteCapability = useMemo(
    () =>
      effectiveIsSuperAdmin ||
      hasAnyHardwareCapability(effectivePermissions, [
        'items.manage',
        'items.archive',
        'items.migrate_legacy',
        'suppliers.manage',
        'purchases.create',
        'purchases.reverse',
        'issues.create',
        'issues.override_negative',
        'jobs.manage',
        'jobs.complete',
        'jobs.reopen',
        'returns.create',
        'adjustments.create',
        'reversals.execute',
        'reports.export',
        'staff.manage',
        'permissions.manage',
      ]),
    [effectiveIsSuperAdmin, effectivePermissions]
  );

  const alertItemCount = useMemo(() => {
    if (!effectiveIsSuperAdmin && !hasHardwareCapability(effectivePermissions, 'items.view')) {
      return 0;
    }
    return workspace.items.filter(
      (item) =>
        !item.is_archived &&
        computeHardwareStockStatus(item.available_stock, item.low_threshold) !== 'ADEQUATE'
    ).length;
  }, [workspace.items, effectiveIsSuperAdmin, effectivePermissions]);

  const activeJobsCount = useMemo(() => {
    if (!effectiveIsSuperAdmin && !hasHardwareCapability(effectivePermissions, 'jobs.view')) {
      return 0;
    }
    return workspace.jobs.filter((job) => job.status !== 'Completed').length;
  }, [workspace.jobs, effectiveIsSuperAdmin, effectivePermissions]);

  const unmigratedItems = useMemo(
    () => workspace.items.filter((item) => !item.ledger_migrated),
    [workspace.items]
  );

  const collectionErrorList = useMemo(
    () => Object.entries(workspace.collectionErrors).filter(([, v]) => Boolean(v)),
    [workspace.collectionErrors]
  );

  const handleMigrateLegacyItems = async () => {
    if (!currentActor || !canMigrateLegacy || unmigratedItems.length === 0) return;
    setMigratingLegacy(true);
    try {
      const result = await migrateLegacyHardwareItemsTransaction({
        actor: currentActor,
        items: unmigratedItems as unknown as HardwareItem[],
      });
      setGlobalFeedback({
        type: 'success',
        message: `Migrated ${result.migratedIds.length} legacy hardware item opening balance(s) to ledger (${result.skippedIds.length} already migrated).`,
      });
    } catch (err) {
      setGlobalFeedback({
        type: 'error',
        message: parseFriendlyHardwareError(err),
      });
    } finally {
      setMigratingLegacy(false);
    }
  };

  const navigateTo = (screen: HardwareScreenId, options?: { itemStatus?: string; trendItemId?: string }) => {
    if (!effectiveIsSuperAdmin && !canAccessHardwareScreen(effectivePermissions, screen)) {
      return;
    }
    if (options?.itemStatus) {
      setItemsInitialStatusFilter(options.itemStatus);
    } else if (screen === 'items') {
      setItemsInitialStatusFilter('ALL');
    }
    if (options?.trendItemId) {
      setPreselectedTrendItemId(options.trendItemId);
    }
    setActiveScreen(screen);
    setMobileNavOpen(false);
  };

  const rawNavGroups: Array<
    Array<{
      id: HardwareScreenId;
      label: string;
      icon: React.ComponentType<{ size?: number; className?: string }>;
      badge?: number;
    }>
  > = [
    [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'items', label: 'Hardware Items', icon: Package, badge: alertItemCount > 0 ? alertItemCount : undefined },
      { id: 'purchases', label: 'Purchases', icon: Receipt },
      { id: 'price-trends', label: 'Price Trends', icon: TrendingUp },
    ],
    [
      { id: 'jobs', label: 'Hardware Jobs', icon: Briefcase, badge: activeJobsCount > 0 ? activeJobsCount : undefined },
      { id: 'issues', label: 'Issues', icon: Compass },
      { id: 'returns', label: 'Returns', icon: RotateCcw },
      { id: 'ledger', label: 'Stock Ledger', icon: BookOpen },
    ],
    [
      { id: 'suppliers', label: 'Suppliers', icon: Truck },
      { id: 'staff', label: 'Staff', icon: Users },
    ],
  ];

  const navGroups = useMemo(
    () =>
      rawNavGroups
        .map((group) =>
          group.filter((entry) =>
            effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, entry.id)
          )
        )
        .filter((group) => group.length > 0),
    [effectiveIsSuperAdmin, effectivePermissions, alertItemCount, activeJobsCount]
  );

  if (permissionsLoaded && !canEnterHardwareModule) {
    return (
      <div className="bg-[#fdfbf8] border border-stone-200 rounded-2xl p-8">
        <HardwareEmptyState
          icon={<Lock size={22} className="text-rose-700" />}
          title="No Hardware Module Permissions Assigned"
          description="Your account does not currently hold any Hardware Management capabilities. Contact a Hardware Permission Administrator or Verified Super Admin to request access."
        />
      </div>
    );
  }

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full justify-between">
      <div>
        <div className="px-4 py-4 border-b border-stone-200/80 flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-[#7c2d12] text-white flex items-center justify-center shrink-0">
            <Boxes size={17} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold text-stone-900 leading-tight truncate">OrderFlow Pro</div>
            <div className="text-[11px] text-stone-500 leading-tight truncate">Hardware Module</div>
          </div>
        </div>

        <nav className="p-2.5 space-y-2" aria-label="Hardware Management Navigation">
          {navGroups.map((group, groupIdx) => (
            <div
              key={groupIdx}
              className={groupIdx > 0 ? 'pt-2 border-t border-stone-200/80 space-y-1' : 'space-y-1'}
            >
              {group.map((entry) => {
                const Icon = entry.icon;
                const active = activeScreen === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => navigateTo(entry.id)}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      active
                        ? 'bg-[#7c2d12] text-white shadow-xs'
                        : 'text-stone-700 hover:bg-stone-200/60 hover:text-stone-900'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Icon size={15} className="shrink-0" />
                      <span className="truncate">{entry.label}</span>
                    </span>
                    {entry.badge !== undefined && (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold tabular-nums ${
                          active
                            ? 'bg-white/20 text-white'
                            : 'bg-stone-200/80 text-stone-700'
                        }`}
                      >
                        {entry.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </div>

      <div className="p-3 border-t border-stone-200/80">
        {currentActor ? (
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-emerald-800 text-white text-xs font-bold flex items-center justify-center shrink-0">
              {(currentActor.name || 'US')
                .split(/\s+/)
                .map((w) => w[0])
                .join('')
                .slice(0, 2)
                .toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-stone-900 truncate">
                {currentActor.name || currentActor.email || currentActor.id}
              </div>
              <div className="text-[11px] text-stone-500 truncate">
                {effectiveIsSuperAdmin
                  ? 'Verified Super Admin'
                  : hasHardwareCapability(effectivePermissions, 'permissions.manage')
                  ? 'Hardware Permission Manager'
                  : hasAnyWriteCapability
                  ? 'Hardware Operator'
                  : 'Hardware Viewer'}
              </div>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-stone-500">Sign in to access Hardware Management</div>
        )}
      </div>
    </div>
  );

  const meta = SCREEN_META[activeScreen];

  return (
    <div className="bg-[#fdfbf8] border border-stone-200 rounded-2xl overflow-hidden shadow-xs min-h-[680px] flex flex-col lg:flex-row">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:block w-56 shrink-0 bg-[#faf7f4] border-r border-stone-200">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-64 bg-[#faf7f4] border-r border-stone-200 h-full shadow-xl">
            <div className="flex justify-end p-2 border-b border-stone-200">
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="p-1.5 text-stone-600 hover:text-stone-900 cursor-pointer"
                aria-label="Close navigation"
              >
                <X size={16} />
              </button>
            </div>
            {renderSidebarContent()}
          </div>
          <div
            className="flex-1 bg-black/35"
            onClick={() => setMobileNavOpen(false)}
          />
        </div>
      )}

      {/* Main Content Canvas */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Module Header */}
        <header className="px-5 py-3.5 border-b border-stone-200 bg-[#faf7f4]/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden mt-0.5 p-1.5 rounded-lg border border-stone-200 bg-white text-stone-700 cursor-pointer"
              aria-label="Open hardware navigation"
            >
              <Menu size={16} />
            </button>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-bold text-stone-900">{meta.title}</h3>
                <span className="px-2 py-0.5 rounded bg-stone-200/80 text-stone-700 text-[10px] font-semibold">
                  Isolated from Wood Mgmt
                </span>
              </div>
              <p className="text-xs text-stone-500 mt-0.5">
                {meta.subtitle}
                {activeScreen === 'dashboard' ? ` · ${formatDateShort(todayISTDateString())}` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2.5 py-1 rounded-md border border-stone-200 bg-white text-stone-700 text-[11px] font-bold font-mono whitespace-nowrap">
              {getIndianFinancialYearLabel(todayISTDateString())}
            </span>
            <button
              type="button"
              onClick={() => setGuideOpen(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-stone-200 bg-white hover:bg-stone-100 text-stone-700 text-[11px] font-semibold transition cursor-pointer whitespace-nowrap"
            >
              <HelpCircle size={13} />
              How to Use
            </button>
            {canMigrateLegacy && unmigratedItems.length > 0 && (
              <button
                type="button"
                disabled={migratingLegacy}
                onClick={() => void handleMigrateLegacyItems()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                <ArrowLeftRight size={13} />
                {migratingLegacy
                  ? 'Migrating Legacy Stock...'
                  : `Migrate ${unmigratedItems.length} Legacy Item${unmigratedItems.length === 1 ? '' : 's'} to Ledger`}
              </button>
            )}
          </div>
        </header>

        {/* System / Permissions Notices */}
        <div className="px-5 pt-4 space-y-2">
          {globalFeedback && (
            <FeedbackBanner
              type={globalFeedback.type}
              message={globalFeedback.message}
              onDismiss={() => setGlobalFeedback(null)}
            />
          )}

          {canEnterHardwareModule && !hasAnyWriteCapability && !workspace.loading && (
            <FeedbackBanner
              type="info"
              message="Read-only Hardware access: Your assigned Hardware capabilities do not include write or posting actions."
            />
          )}

          {collectionErrorList.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 text-xs text-amber-900 flex items-start gap-2">
              <ShieldAlert size={15} className="shrink-0 mt-0.5" />
              <div>
                <span className="font-bold">Firestore Access Notice:</span>{' '}
                Some scoped Hardware queries ({collectionErrorList.map(([k]) => k).join(', ')}) returned restrictions. Ensure Stage 6 security rules are deployed or contact your Hardware administrator.
              </div>
            </div>
          )}
        </div>

        {/* Active Screen */}
        <main className="p-5 flex-1">
          {workspace.loading ? (
            <HardwareLoadingSpinner label="Connecting capability-scoped Hardware Management workspace..." />
          ) : (
            <>
              {activeScreen === 'dashboard' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'dashboard')) && (
                  <HardwareDashboard
                    workspace={workspace}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onNavigate={navigateTo}
                  />
                )}
              {activeScreen === 'items' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'items')) && (
                  <HardwareItems
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    initialStatusFilter={itemsInitialStatusFilter}
                    onFeedback={setGlobalFeedback}
                    onViewPriceTrend={(itemId) => navigateTo('price-trends', { trendItemId: itemId })}
                  />
                )}
              {activeScreen === 'purchases' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'purchases')) && (
                  <HardwarePurchases
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'price-trends' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'price-trends')) && (
                  <HardwarePriceTrends
                    workspace={workspace}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    initialItemId={preselectedTrendItemId}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'jobs' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'jobs')) && (
                  <HardwareJobs
                    workspace={workspace}
                    orders={orders}
                    customers={customers}
                    selectedOrderId={selectedOrderId}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'issues' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'issues')) && (
                  <HardwareIssues
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'returns' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'returns')) && (
                  <HardwareReturns
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'ledger' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'ledger')) && (
                  <HardwareLedger
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'suppliers' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'suppliers')) && (
                  <HardwareSuppliers
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
              {activeScreen === 'staff' &&
                (effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, 'staff')) && (
                  <HardwareStaff
                    workspace={workspace}
                    actor={currentActor}
                    permissions={effectivePermissions}
                    isSuperAdmin={effectiveIsSuperAdmin}
                    onFeedback={setGlobalFeedback}
                  />
                )}
            </>
          )}
        </main>
      </div>

      {/* 6-Step Hardware Workflow Guide Modal (from Workbook Start Here) */}
      <HardwareModal
        open={guideOpen}
        title="Bhisez Furniture — Hardware Stock & Cost Workflow (6 Steps)"
        subtitle="Who took what, for which product, how much is left, and what it cost"
        onClose={() => setGuideOpen(false)}
        maxWidthClass="max-w-2xl"
      >
        <div className="space-y-3 text-xs">
          {[
            {
              step: '1. Hardware Items',
              screen: 'items' as HardwareScreenId,
              text: 'List every hardware item once: unique SKU code, name, category, unit, Rack / Bin, minimum reorder level, and opening stock (Opening Qty and Opening Rate excl. GST).',
            },
            {
              step: '2. Purchases',
              screen: 'purchases' as HardwareScreenId,
              text: 'Every time hardware is bought, record one line per item from the bill using rate EXCLUDING GST. This builds price history and updates Weighted Average Cost automatically.',
            },
            {
              step: '3. Hardware Jobs',
              screen: 'jobs' as HardwareScreenId,
              text: 'Create a Job No (e.g. HWJ-0001) for every OrderFlow product line BEFORE issuing hardware. Tracks Net Hardware Cost vs Selling Price and latest-rate impact.',
            },
            {
              step: '4. Issues',
              screen: 'issues' as HardwareScreenId,
              text: 'Every time hardware leaves the stockroom, write an Issue Slip No (e.g. S-001) and log: item, qty, Job No, Taken By, and Issued By. No slip, no hardware.',
            },
            {
              step: '5. Returns',
              screen: 'returns' as HardwareScreenId,
              text: 'If unused hardware comes back, log it against the original issue allocation and Job No at its locked issue cost. Review Items weekly and reconcile shelves monthly.',
            },
            {
              step: '6. Price Trends',
              screen: 'price-trends' as HardwareScreenId,
              text: 'Fully automatic from Purchases and Opening Rates. Shows first known, previous, and latest rates, % change, and how much extra cost latest rates add to jobs.',
            },
          ].map((item) => {
            const allowed = effectiveIsSuperAdmin || canAccessHardwareScreen(effectivePermissions, item.screen);
            return (
              <div
                key={item.step}
                className="p-3 rounded-lg border border-stone-200 bg-[#faf7f4]/60 flex items-start justify-between gap-3"
              >
                <div>
                  <div className="font-bold text-stone-900">{item.step}</div>
                  <p className="text-stone-600 mt-0.5 leading-relaxed">{item.text}</p>
                </div>
                {allowed && (
                  <button
                    type="button"
                    onClick={() => {
                      setGuideOpen(false);
                      navigateTo(item.screen);
                    }}
                    className="px-2.5 py-1 rounded border border-stone-200 bg-white hover:bg-stone-100 text-[11px] font-semibold text-[#7c2d12] shrink-0 cursor-pointer"
                  >
                    Open
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </HardwareModal>
    </div>
  );
}
