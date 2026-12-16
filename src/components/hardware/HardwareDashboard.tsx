/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Boxes,
  Briefcase,
  Compass,
  Lock,
  PackageX,
  Receipt,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import {
  canAccessHardwareScreen,
  hasHardwareCapability,
} from '../hardwarePermissions';
import { HardwarePermissionsMap } from '../../types';
import {
  HardwareEmptyState,
  JobPresentationStatusBadge,
  LedgerTxTypeBadge,
} from './HardwareUICommon';
import {
  canViewHardwareFinancials,
  computeDashboardPriceTrendHighlightsBoundary,
  computeExtendedDashboardMetricsBoundary,
  computeWorkbookLiveSummary,
  deriveHardwareJobPresentationStatus,
  formatDateShort,
  formatDateTimeShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareScreenId,
  HardwareWorkspaceState,
} from './hardwareUIServiceBoundary';

interface HardwareDashboardProps {
  workspace: HardwareWorkspaceState;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onNavigate: (screen: HardwareScreenId, options?: { itemStatus?: string; trendItemId?: string }) => void;
}

export default function HardwareDashboard({
  workspace,
  permissions,
  isSuperAdmin = false,
  onNavigate,
}: HardwareDashboardProps) {
  const [feedTab, setFeedTab] = useState<'movements' | 'jobs'>('movements');
  const [trendFilterItemId, setTrendFilterItemId] = useState<string>('ALL');

  const canNavigateItems = isSuperAdmin || canAccessHardwareScreen(permissions, 'items');
  const canNavigatePurchases = isSuperAdmin || canAccessHardwareScreen(permissions, 'purchases');
  const canNavigateIssues = isSuperAdmin || canAccessHardwareScreen(permissions, 'issues');
  const canNavigateLedger = isSuperAdmin || canAccessHardwareScreen(permissions, 'ledger');
  const canNavigateJobs = isSuperAdmin || canAccessHardwareScreen(permissions, 'jobs');
  const canViewTrends = isSuperAdmin || hasHardwareCapability(permissions, 'reports.view');
  const canViewFinancials = canViewHardwareFinancials(permissions, isSuperAdmin);

  const fallbackMetrics = useMemo(
    () =>
      computeExtendedDashboardMetricsBoundary(
        workspace.items,
        workspace.jobs,
        workspace.ledger
      ),
    [workspace.items, workspace.jobs, workspace.ledger]
  );

  const scopedPurchaseLedger = useMemo(
    () => (workspace.purchaseLedger.length > 0 ? workspace.purchaseLedger : workspace.ledger),
    [workspace.purchaseLedger, workspace.ledger]
  );

  const workbookSummary = useMemo(
    () =>
      computeWorkbookLiveSummary(
        workspace.items,
        workspace.jobs,
        workspace.ledger.length > 0 ? workspace.ledger : scopedPurchaseLedger
      ),
    [workspace.items, workspace.jobs, workspace.ledger, scopedPurchaseLedger]
  );

  const proj = workspace.dashboardProjection;

  const showFinancials = proj ? proj.canViewFinancials && canViewFinancials : canViewFinancials;
  const showPriceTrends = proj ? proj.canViewPriceTrends && canViewTrends : canViewTrends;

  const totalInventoryValue = proj
    ? proj.totalInventoryValue
    : showFinancials
    ? fallbackMetrics.baseStats.total_inventory_value
    : null;
  const totalActiveItems = proj ? proj.totalActiveItems : fallbackMetrics.baseStats.total_active_items;
  const archivedItemsCount = proj ? proj.archivedItemsCount : fallbackMetrics.baseStats.archived_items_count;
  const distinctCategoriesCount = proj
    ? proj.distinctCategoriesCount
    : new Set(workspace.items.filter((i) => !i.is_archived).map((i) => i.category).filter(Boolean)).size;
  const totalStockUnits = proj ? proj.totalStockUnits : fallbackMetrics.baseStats.total_stock_units;
  const reorderCount = proj ? proj.reorderCount : fallbackMetrics.baseStats.reorder_count;
  const outOfStockCount = proj ? proj.outOfStockCount : fallbackMetrics.baseStats.out_of_stock_count;

  const todayDate = proj ? proj.todayDate : fallbackMetrics.todayDate;
  const todayPurchasesCount = proj ? proj.todayPurchasesCount : fallbackMetrics.todayPurchasesCount;
  const todayPurchasesTaxable = proj
    ? proj.todayPurchasesTaxable
    : showFinancials
    ? fallbackMetrics.todayPurchasesTaxable
    : null;
  const todayPurchasesGst = proj
    ? proj.todayPurchasesGst
    : showFinancials
    ? fallbackMetrics.todayPurchasesGst
    : null;
  const todayIssuesCount = proj ? proj.todayIssuesCount : fallbackMetrics.todayIssuesCount;
  const todayIssuesJobsCount = proj ? proj.todayIssuesJobsCount : fallbackMetrics.todayIssuesJobsCount;
  const todayIssuesCost = proj
    ? proj.todayIssuesCost
    : showFinancials
    ? fallbackMetrics.todayIssuesCost
    : null;

  const pendingJobsCount = proj ? proj.pendingJobsCount : fallbackMetrics.pendingJobsCount;
  const pendingJobsWithZeroStockItemRisk = proj
    ? proj.pendingJobsWithZeroStockItemRisk
    : fallbackMetrics.pendingJobsWithZeroStockItemRisk;
  const pendingJobsDistinctOrdersCount = proj
    ? proj.pendingJobsDistinctOrdersCount
    : fallbackMetrics.pendingJobsDistinctOrdersCount;

  const recentMovements = useMemo(() => {
    if (proj) return proj.recentMovements;
    return workspace.ledger.slice(0, 8).map((t) => ({
      id: t.id,
      ledger_sequence: t.ledger_sequence,
      item_id: t.item_id,
      item_name: t.item_name,
      tx_type: t.tx_type,
      quantity: t.quantity,
      signed_quantity: t.signed_quantity,
      transaction_date: t.transaction_date,
      created_at: t.created_at,
      negative_stock_override: t.negative_stock_override,
      unit_cost: showFinancials ? t.unit_cost : null,
      total_cost_excl_gst: showFinancials ? t.total_cost_excl_gst : null,
    }));
  }, [proj, workspace.ledger, showFinancials]);

  const pendingJobs = useMemo(() => {
    if (proj) return proj.pendingJobs;
    return workspace.jobs
      .filter((j) => j.status !== 'Completed')
      .slice(0, 8)
      .map((j) => ({
        id: j.id,
        job_number: j.job_number,
        article_no: j.article_no,
        product_name: j.product_name,
        status: j.status,
        issued_qty_total: j.issued_qty_total,
        review_required: j.review_required,
        net_hardware_cost: showFinancials || canNavigateJobs ? j.net_hardware_cost : null,
      }));
  }, [proj, workspace.jobs, showFinancials, canNavigateJobs]);

  const trendHighlightsData = useMemo(() => {
    if (!showPriceTrends) return { series: [], avgChangePct: null };
    return computeDashboardPriceTrendHighlightsBoundary(
      workspace.items,
      scopedPurchaseLedger,
      workspace.priceTrendsProjection
    );
  }, [showPriceTrends, workspace.items, scopedPurchaseLedger, workspace.priceTrendsProjection]);

  const visibleSeries = useMemo(() => {
    if (trendFilterItemId === 'ALL') return trendHighlightsData.series.slice(0, 3);
    return trendHighlightsData.series.filter((s) => s.item_id === trendFilterItemId);
  }, [trendHighlightsData.series, trendFilterItemId]);

  const trendChartGeometry = useMemo(() => {
    if (visibleSeries.length === 0) return null;
    const allDates = Array.from(
      new Set(visibleSeries.flatMap((s) => s.points.map((p) => p.date)))
    ).sort();
    const allRates = visibleSeries.flatMap((s) => s.points.map((p) => p.rate));
    if (allRates.length === 0) return null;

    const minRate = Math.min(...allRates);
    const maxRate = Math.max(...allRates);
    const rateSpan = Math.max(1, maxRate - minRate);
    const width = 320;
    const height = 112;
    const padX = 16;
    const padY = 14;
    const plotW = width - padX * 2;
    const plotH = height - padY * 2 - 14;

    const xForDate = (date: string, fallbackIdx: number, totalPts: number) => {
      if (allDates.length > 1) {
        const idx = allDates.indexOf(date);
        const ratio = idx >= 0 ? idx / (allDates.length - 1) : 0.5;
        return padX + ratio * plotW;
      }
      if (totalPts > 1) return padX + (fallbackIdx / (totalPts - 1)) * plotW;
      return width / 2;
    };

    const yForRate = (rate: number) => {
      if (maxRate === minRate) return padY + plotH / 2;
      return padY + plotH - ((rate - minRate) / rateSpan) * plotH;
    };

    const plotted = visibleSeries.map((s) => {
      const sortedPts = [...s.points].sort((a, b) => a.date.localeCompare(b.date));
      const coords = sortedPts.map((pt, idx) => ({
        x: xForDate(pt.date, idx, sortedPts.length),
        y: yForRate(pt.rate),
        rate: pt.rate,
        date: pt.date,
      }));
      return {
        ...s,
        coords,
        polyline: coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' '),
      };
    });

    const axisLabels =
      allDates.length <= 4
        ? allDates
        : [allDates[0], allDates[Math.floor(allDates.length / 2)], allDates[allDates.length - 1]];

    return {
      width,
      height,
      padX,
      padY,
      plotH,
      plotted,
      axisLabels: axisLabels.map((d) => ({
        x: xForDate(d, 0, 1),
        label: formatDateShort(d).slice(0, 6),
      })),
    };
  }, [visibleSeries]);

  const itemUnitById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of workspace.items) {
      map.set(item.id, item.unit || 'pcs');
    }
    return map;
  }, [workspace.items]);

  return (
    <div className="space-y-4">
      {/* Row 1: Inventory & Valuation KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-stone-600">Total Hardware Stock Value</span>
            {showFinancials ? (
              <Wallet size={15} className="text-emerald-700" />
            ) : (
              <Lock size={14} className="text-stone-400" />
            )}
          </div>
          {showFinancials && totalInventoryValue !== null ? (
            <>
              <div className="mt-2">
                <div className="text-2xl font-bold text-stone-900 tabular-nums">
                  {formatINR(totalInventoryValue, 0)}
                </div>
                <div className="text-[11px] font-semibold text-emerald-700 mt-0.5">Excl. GST</div>
              </div>
              <div className="text-[11px] text-stone-500 mt-2">Valued at weighted avg. cost</div>
            </>
          ) : (
            <>
              <div className="mt-2">
                <div className="text-sm font-bold text-stone-500">Financial Access Restricted</div>
                <div className="text-[11px] text-stone-400 mt-0.5">Requires reports.view or ledger.view</div>
              </div>
              <div className="text-[11px] text-stone-400 mt-2">Valuation hidden for operational role</div>
            </>
          )}
        </div>

        <button
          type="button"
          disabled={!canNavigateItems}
          onClick={() => canNavigateItems && onNavigate('items')}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between transition ${
            canNavigateItems ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between w-full">
            <span className="text-xs font-semibold text-stone-600">Total Hardware Items</span>
            <Boxes size={15} className="text-stone-600" />
          </div>
          <div className="mt-2">
            <div className="text-2xl font-bold text-stone-900 tabular-nums">
              {totalActiveItems + archivedItemsCount} SKUs
            </div>
            <div className="text-[11px] text-stone-600 mt-0.5">
              {totalActiveItems} Active · {archivedItemsCount} Archived
            </div>
          </div>
          <div className="text-[11px] text-stone-500 mt-2">
            {distinctCategoriesCount} categories · {formatQtyNum(totalStockUnits)} total units
          </div>
        </button>

        <button
          type="button"
          disabled={!canNavigateItems}
          onClick={() => canNavigateItems && onNavigate('items', { itemStatus: 'REORDER' })}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between transition ${
            canNavigateItems ? 'hover:border-amber-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between w-full">
            <span className="text-xs font-semibold text-stone-600">Low-Stock Items</span>
            <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold">
              Reorder
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between">
            <div className="text-2xl font-bold text-amber-800 tabular-nums">{reorderCount}</div>
            {canNavigateItems && <ArrowRight size={15} className="text-amber-700" />}
          </div>
          <div className="text-[11px] text-stone-500 mt-2">At or below minimum stock threshold</div>
        </button>

        <button
          type="button"
          disabled={!canNavigateItems}
          onClick={() => canNavigateItems && onNavigate('items', { itemStatus: 'OUT OF STOCK' })}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between transition ${
            canNavigateItems ? 'hover:border-red-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between w-full">
            <span className="text-xs font-semibold text-stone-600">Out-of-Stock Items</span>
            <span className="px-2 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 text-[10px] font-bold">
              Critical
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between">
            <div className="text-2xl font-bold text-red-700 tabular-nums">{outOfStockCount}</div>
            {canNavigateItems && <ArrowRight size={15} className="text-red-700" />}
          </div>
          <div className="text-[11px] text-stone-500 mt-2">Issue blocked unless override capability held</div>
        </button>
      </div>

      {/* Row 2: 3 Operational Activity Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <button
          type="button"
          disabled={!canNavigatePurchases}
          onClick={() => canNavigatePurchases && onNavigate('purchases')}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 transition ${
            canNavigatePurchases ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-stone-600">
              Today&apos;s Purchases ({formatDateShort(todayDate)})
            </span>
            <Receipt size={15} className="text-emerald-700" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-xl font-bold text-stone-900 tabular-nums">
              {showFinancials && todayPurchasesTaxable !== null
                ? formatINR(todayPurchasesTaxable, 0)
                : `${todayPurchasesCount} Receipt${todayPurchasesCount === 1 ? '' : 's'}`}
            </span>
            <span className="text-xs text-stone-600">
              {todayPurchasesCount} Invoice{todayPurchasesCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-stone-100 flex items-center justify-between text-[11px] text-stone-500">
            <span>{showFinancials ? 'GST (shown separately)' : 'Financial totals masked'}</span>
            <span className="font-mono font-semibold text-stone-800">
              {showFinancials && todayPurchasesGst !== null ? formatINR(todayPurchasesGst, 0) : '—'}
            </span>
          </div>
        </button>

        <button
          type="button"
          disabled={!canNavigateIssues}
          onClick={() => canNavigateIssues && onNavigate('issues')}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 transition ${
            canNavigateIssues ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-stone-600">Today&apos;s Hardware Issues</span>
            <Compass size={15} className="text-[#7c2d12]" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-xl font-bold text-stone-900 tabular-nums">
              {todayIssuesCount} Issue{todayIssuesCount === 1 ? '' : 's'}
            </span>
            <span className="text-xs text-stone-600">
              Across {todayIssuesJobsCount} Job{todayIssuesJobsCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-stone-100 flex items-center justify-between text-[11px] text-stone-500">
            <span>{showFinancials ? 'Locked issue cost (WMA)' : 'Issue cost restricted'}</span>
            <span className="font-mono font-semibold text-stone-800">
              {showFinancials && todayIssuesCost !== null ? formatINR(todayIssuesCost, 0) : '—'}
            </span>
          </div>
        </button>

        <button
          type="button"
          disabled={!canNavigateJobs}
          onClick={() => canNavigateJobs && onNavigate('jobs')}
          className={`text-left bg-white border border-stone-200 rounded-xl p-4 transition ${
            canNavigateJobs ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-stone-600">Pending Hardware Jobs</span>
            <Briefcase size={15} className="text-amber-700" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-xl font-bold text-stone-900 tabular-nums">
              {pendingJobsCount} Job{pendingJobsCount === 1 ? '' : 's'}
            </span>
            {pendingJobsWithZeroStockItemRisk > 0 && (
              <span className="text-xs font-semibold text-amber-800">
                {pendingJobsWithZeroStockItemRisk} SKU Out of Stock
              </span>
            )}
          </div>
          <div className="mt-2 pt-2 border-t border-stone-100 flex items-center justify-between text-[11px] text-stone-500">
            <span>Manual completion by authorized staff</span>
            <span className="font-semibold text-stone-800">
              {pendingJobsDistinctOrdersCount} Order{pendingJobsDistinctOrdersCount === 1 ? '' : 's'}
            </span>
          </div>
        </button>
      </div>

      {/* Row 3: Recent Stock Movements / Pending Jobs + Purchase Price Trends Chart */}
      <div className={`grid grid-cols-1 ${showPriceTrends ? 'xl:grid-cols-3' : ''} gap-4`}>
        <div
          className={`${showPriceTrends ? 'xl:col-span-2' : ''} bg-white border border-stone-200 rounded-xl overflow-hidden flex flex-col`}
        >
          <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4]/80 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => setFeedTab('movements')}
                className={`text-xs font-bold pb-1 border-b-2 transition cursor-pointer ${
                  feedTab === 'movements'
                    ? 'text-[#7c2d12] border-[#7c2d12]'
                    : 'text-stone-500 border-transparent hover:text-stone-800'
                }`}
              >
                Recent Stock Movements
              </button>
              <button
                type="button"
                onClick={() => setFeedTab('jobs')}
                className={`text-xs font-bold pb-1 border-b-2 transition cursor-pointer ${
                  feedTab === 'jobs'
                    ? 'text-[#7c2d12] border-[#7c2d12]'
                    : 'text-stone-500 border-transparent hover:text-stone-800'
                }`}
              >
                Pending Hardware Jobs ({pendingJobsCount})
              </button>
            </div>
            {(feedTab === 'movements' ? canNavigateLedger : canNavigateJobs) && (
              <button
                type="button"
                onClick={() => onNavigate(feedTab === 'movements' ? 'ledger' : 'jobs')}
                className="text-[11px] font-semibold text-[#7c2d12] hover:underline cursor-pointer"
              >
                View All
              </button>
            )}
          </div>

          {feedTab === 'movements' ? (
            recentMovements.length === 0 ? (
              <HardwareEmptyState
                icon={<PackageX size={20} />}
                title="No ledger movements recorded yet"
                description="Purchases, job issues, returns, and opening stock migrations appear chronologically here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-stone-200 bg-[#faf7f4]/40 text-stone-500 text-[11px] font-semibold">
                      <th className="py-2.5 px-3.5">Seq / Tx ID</th>
                      <th className="py-2.5 px-3">Date &amp; Time</th>
                      <th className="py-2.5 px-3">Hardware Item</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3 text-right">Qty</th>
                      {showFinancials && <th className="py-2.5 px-3 text-right">Unit Cost</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {recentMovements.map((tx) => {
                      const unit = tx.item_unit || itemUnitById.get(tx.item_id) || 'pcs';
                      const signed = Number(tx.signed_quantity) || 0;
                      return (
                        <tr key={tx.id} className="hover:bg-stone-50/80">
                          <td className="py-2.5 px-3.5 font-mono text-[11px] font-semibold text-[#7c2d12] whitespace-nowrap">
                            #{tx.ledger_sequence} · {tx.id.slice(0, 12)}
                          </td>
                          <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap">
                            {formatDateTimeShort(tx.created_at || tx.transaction_date)}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-stone-900">{tx.item_name}</td>
                          <td className="py-2.5 px-3">
                            <LedgerTxTypeBadge
                              txType={tx.tx_type}
                              negativeOverride={tx.negative_stock_override}
                            />
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap tabular-nums ${
                              signed >= 0 ? 'text-emerald-700' : 'text-rose-700'
                            }`}
                          >
                            {signed >= 0 ? `+${formatQtyNum(signed)}` : formatQtyNum(signed)} {unit}
                          </td>
                          {showFinancials && (
                            <td className="py-2.5 px-3 text-right font-mono text-stone-800 whitespace-nowrap tabular-nums">
                              {tx.unit_cost !== null && tx.unit_cost !== undefined
                                ? formatRateINR(tx.unit_cost)
                                : '—'}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : pendingJobs.length === 0 ? (
            <HardwareEmptyState
              icon={<Briefcase size={20} />}
              title="No active hardware jobs"
              description="Authorized staff can create a hardware job from confirmed OrderFlow product lines."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4]/40 text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">Job No</th>
                    <th className="py-2.5 px-3">Order</th>
                    <th className="py-2.5 px-3">Product Line</th>
                    {(showFinancials || canNavigateJobs) && (
                      <th className="py-2.5 px-3 text-right">Net Cost</th>
                    )}
                    <th className="py-2.5 px-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {pendingJobs.map((job) => (
                    <tr key={job.id} className="hover:bg-stone-50/80">
                      <td className="py-2.5 px-3.5 font-mono font-bold text-[#7c2d12] whitespace-nowrap">
                        {job.job_number}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-stone-700 whitespace-nowrap">
                        {job.article_no || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-stone-900">
                        {job.product_name}
                        {job.review_required && (
                          <span className="ml-1.5 inline-flex items-center gap-0.5 text-[10px] text-amber-800 font-semibold">
                            <AlertTriangle size={11} /> Review
                          </span>
                        )}
                      </td>
                      {(showFinancials || canNavigateJobs) && (
                        <td className="py-2.5 px-3 text-right font-mono font-semibold text-stone-900 tabular-nums">
                          {job.net_hardware_cost !== null && job.net_hardware_cost !== undefined
                            ? formatINR(job.net_hardware_cost, 0)
                            : '—'}
                        </td>
                      )}
                      <td className="py-2.5 px-3">
                        <JobPresentationStatusBadge status={deriveHardwareJobPresentationStatus(job)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Purchase Price Trends Panel — Strictly visible with reports.view */}
        {showPriceTrends && (
          <div className="bg-white border border-stone-200 rounded-xl p-4 flex flex-col justify-between">
            <div>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs font-bold text-stone-900">Purchase Price Trends</h4>
                    {trendHighlightsData.avgChangePct !== null && (
                      <span
                        className={`text-[11px] font-bold font-mono tabular-nums ${
                          trendHighlightsData.avgChangePct > 0
                            ? 'text-rose-700'
                            : trendHighlightsData.avgChangePct < 0
                            ? 'text-emerald-700'
                            : 'text-stone-500'
                        }`}
                      >
                        {trendHighlightsData.avgChangePct > 0 ? '+' : ''}
                        {trendHighlightsData.avgChangePct.toFixed(1)}% avg
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-stone-500 mt-0.5">
                    Unit purchase rate (excl. GST)
                  </p>
                </div>
                <TrendingUp size={15} className="text-[#7c2d12] shrink-0" />
              </div>

              {trendHighlightsData.series.length > 0 && (
                <div className="mt-3">
                  <select
                    value={trendFilterItemId}
                    onChange={(e) => setTrendFilterItemId(e.target.value)}
                    aria-label="Filter dashboard price trend items"
                    className="w-full px-2.5 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg font-medium text-stone-800"
                  >
                    <option value="ALL">All Key Hardware Items (Comparison)</option>
                    {trendHighlightsData.series.map((s) => (
                      <option key={s.item_id} value={s.item_id}>
                        {s.item_code} · {s.item_name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="mt-3">
                {!trendChartGeometry ? (
                  <div className="py-8 text-center text-xs text-stone-500 bg-[#faf7f4] rounded-lg border border-stone-200">
                    Record hardware purchases to view live rate changes across items.
                  </div>
                ) : (
                  <div className="bg-[#faf7f4] border border-stone-200 rounded-lg p-2.5">
                    <svg
                      viewBox={`0 0 ${trendChartGeometry.width} ${trendChartGeometry.height}`}
                      className="w-full h-28"
                      role="img"
                      aria-label="Multi-item hardware purchase price trends"
                    >
                      <line
                        x1={trendChartGeometry.padX}
                        y1={trendChartGeometry.padY}
                        x2={trendChartGeometry.width - trendChartGeometry.padX}
                        y2={trendChartGeometry.padY}
                        stroke="#e7e5e4"
                        strokeDasharray="3 3"
                      />
                      <line
                        x1={trendChartGeometry.padX}
                        y1={trendChartGeometry.padY + trendChartGeometry.plotH / 2}
                        x2={trendChartGeometry.width - trendChartGeometry.padX}
                        y2={trendChartGeometry.padY + trendChartGeometry.plotH / 2}
                        stroke="#e7e5e4"
                        strokeDasharray="3 3"
                      />
                      <line
                        x1={trendChartGeometry.padX}
                        y1={trendChartGeometry.padY + trendChartGeometry.plotH}
                        x2={trendChartGeometry.width - trendChartGeometry.padX}
                        y2={trendChartGeometry.padY + trendChartGeometry.plotH}
                        stroke="#d6d3d1"
                      />
                      {trendChartGeometry.plotted.map((series) => (
                        <g key={series.item_id}>
                          {series.coords.length > 1 && (
                            <polyline
                              fill="none"
                              stroke={series.color}
                              strokeWidth="2"
                              points={series.polyline}
                            />
                          )}
                          {series.coords.map((pt, idx) => (
                            <circle
                              key={`${series.item_id}_${idx}`}
                              cx={pt.x}
                              cy={pt.y}
                              r={idx === series.coords.length - 1 ? 3.5 : 2.5}
                              fill={series.color}
                            />
                          ))}
                        </g>
                      ))}
                      {trendChartGeometry.axisLabels.map((lbl, i) => (
                        <text
                          key={`${lbl.label}_${i}`}
                          x={lbl.x}
                          y={trendChartGeometry.height - 2}
                          textAnchor="middle"
                          fontSize="9"
                          fill="#78716c"
                        >
                          {lbl.label}
                        </text>
                      ))}
                    </svg>
                  </div>
                )}
              </div>

              {visibleSeries.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  {visibleSeries.map((row) => (
                    <button
                      key={row.item_id}
                      type="button"
                      onClick={() => onNavigate('price-trends', { trendItemId: row.item_id })}
                      className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-[#faf7f4] flex items-center justify-between gap-2 transition cursor-pointer"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: row.color }}
                        />
                        <span className="text-xs font-medium text-stone-800 truncate">
                          {row.item_name}
                        </span>
                      </span>
                      <span className="text-xs font-mono font-bold text-stone-900 whitespace-nowrap tabular-nums">
                        {formatRateINR(row.latest_unit_cost)}
                        {row.pct_change_vs_previous !== null && (
                          <span
                            className={`ml-1 text-[10px] ${
                              row.pct_change_vs_previous > 0
                                ? 'text-rose-700'
                                : row.pct_change_vs_previous < 0
                                ? 'text-emerald-700'
                                : 'text-stone-500'
                            }`}
                          >
                            ({row.pct_change_vs_previous > 0 ? '+' : ''}
                            {row.pct_change_vs_previous.toFixed(1)}%)
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onNavigate('price-trends')}
              className="mt-4 w-full py-2 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-xs font-semibold text-[#7c2d12] transition cursor-pointer"
            >
              Open Full Price Trends
            </button>
          </div>
        )}
      </div>

      {/* Workbook Live Summary Strip (Start Here Parity) */}
      {(showFinancials || canNavigateJobs || canNavigateIssues) && (
        <div className="bg-white border border-stone-200 rounded-xl p-3.5">
          <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
            <span className="text-xs font-bold text-stone-900">
              Hardware Cost &amp; Workbook Health Summary
            </span>
            <span className="text-[11px] text-stone-500">
              Net issued job cost, issue check integrity &amp; latest-rate price impact
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
            <button
              type="button"
              disabled={!canNavigateJobs}
              onClick={() => canNavigateJobs && onNavigate('jobs')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                canNavigateJobs ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Jobs Created</div>
              <div className="font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
                {workbookSummary.jobs_created}
              </div>
            </button>

            <button
              type="button"
              disabled={!canNavigateJobs}
              onClick={() => canNavigateJobs && onNavigate('jobs')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                canNavigateJobs ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Net Cost Issued to Jobs</div>
              <div className="font-mono font-bold text-[#7c2d12] mt-0.5 tabular-nums">
                {showFinancials ? formatINR(workbookSummary.net_hardware_cost_all_jobs, 2) : '—'}
              </div>
            </button>

            <button
              type="button"
              disabled={!canNavigateIssues}
              onClick={() => canNavigateIssues && onNavigate('issues')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                canNavigateIssues ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Issue Rows w/ Problem</div>
              <div
                className={`font-mono font-bold mt-0.5 tabular-nums ${
                  workbookSummary.issue_rows_with_problem > 0 ? 'text-rose-700' : 'text-emerald-700'
                }`}
              >
                {workbookSummary.issue_rows_with_problem}
              </div>
            </button>

            <button
              type="button"
              disabled={!showPriceTrends}
              onClick={() => showPriceTrends && onNavigate('price-trends')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                showPriceTrends ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Items Price UP vs Prev</div>
              <div className="font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
                {showPriceTrends ? workbookSummary.items_latest_price_up : '—'}
              </div>
            </button>

            <button
              type="button"
              disabled={!showPriceTrends}
              onClick={() => showPriceTrends && onNavigate('price-trends')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                showPriceTrends ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Avg Change vs Prev</div>
              <div className="font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
                {showPriceTrends && workbookSummary.avg_price_change_vs_previous_pct !== null
                  ? `${workbookSummary.avg_price_change_vs_previous_pct > 0 ? '+' : ''}${workbookSummary.avg_price_change_vs_previous_pct.toFixed(1)}%`
                  : '—'}
              </div>
            </button>

            <button
              type="button"
              disabled={!canNavigateJobs}
              onClick={() => canNavigateJobs && onNavigate('jobs')}
              className={`text-left p-2.5 rounded-lg border border-stone-200/80 bg-[#faf7f4]/60 ${
                canNavigateJobs ? 'hover:border-stone-300 cursor-pointer' : 'cursor-default'
              }`}
            >
              <div className="text-[11px] text-stone-500">Price Rise Needed (% Price)</div>
              <div className="font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
                {showFinancials
                  ? `${workbookSummary.overall_price_increase_needed_pct.toFixed(2)}%`
                  : '—'}
              </div>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
