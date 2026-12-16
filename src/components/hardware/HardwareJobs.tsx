/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  Eye,
  Plus,
  RotateCcw,
  Search,
} from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import { updateHardwareJobStatusTransaction } from '../../db/hardwareService';
import {
  computeJobLatestRateComparison,
  reconcileJobFromLedger,
} from '../hardwareAccounting';
import { hasHardwareCapability } from '../hardwarePermissions';
import {
  Customer,
  HardwareJob,
  HardwareLedgerTransaction,
  HardwarePermissionsMap,
  Order,
} from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  JobPresentationStatusBadge,
  LedgerTxTypeBadge,
  PaginationFooter,
} from './HardwareUICommon';
import {
  canViewHardwareFinancials,
  computeAllJobsWorkbookSummaries,
  createHardwareJobBoundary,
  deriveHardwareJobPresentationStatus,
  detectDuplicateOrderCandidatesBoundary,
  fetchJobLedgerDetailsBoundary,
  formatDateShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareJobPresentationStatus,
  HardwareWorkspaceState,
  JobWorkbookSummary,
  parseFriendlyHardwareError,
} from './hardwareUIServiceBoundary';

interface HardwareJobsProps {
  workspace: HardwareWorkspaceState;
  orders: Order[];
  customers?: Customer[];
  selectedOrderId?: string;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwareJobs({
  workspace,
  orders,
  customers = [],
  selectedOrderId = '',
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareJobsProps) {
  const canCreateJob = isSuperAdmin || hasHardwareCapability(permissions, 'jobs.manage');
  const canCompleteJob = isSuperAdmin || hasHardwareCapability(permissions, 'jobs.complete');
  const canReopenJob = isSuperAdmin || hasHardwareCapability(permissions, 'jobs.reopen');
  const canViewFullLedger = isSuperAdmin || hasHardwareCapability(permissions, 'ledger.view');
  const showLatestRates = canViewHardwareFinancials(permissions, isSuperAdmin);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | HardwareJobPresentationStatus>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Create Job Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedOrderKey, setSelectedOrderKey] = useState(selectedOrderId || '');
  const [orderLineIdInput, setOrderLineIdInput] = useState('');
  const [productLineLabel, setProductLineLabel] = useState('');
  const [sellingPriceOverride, setSellingPriceOverride] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  // View Job Modal
  const [viewJobId, setViewJobId] = useState<string | null>(null);
  const [scopedJobTxs, setScopedJobTxs] = useState<HardwareLedgerTransaction[] | null>(null);
  const [loadingJobTxs, setLoadingJobTxs] = useState(false);
  const [jobLedgerError, setJobLedgerError] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [showReopenBox, setShowReopenBox] = useState(false);

  const viewJob = useMemo(
    () => (viewJobId ? workspace.jobs.find((j) => j.id === viewJobId) || null : null),
    [workspace.jobs, viewJobId]
  );

  // Fetch job-scoped ledger entries when viewing a job so jobs.view works without ledger.view
  useEffect(() => {
    if (!viewJobId) {
      setScopedJobTxs(null);
      setJobLedgerError(null);
      setLoadingJobTxs(false);
      return;
    }

    let cancelled = false;
    setLoadingJobTxs(true);
    setJobLedgerError(null);

    void fetchJobLedgerDetailsBoundary(viewJobId)
      .then((txs) => {
        if (!cancelled) {
          setScopedJobTxs(txs);
          setLoadingJobTxs(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setScopedJobTxs(null);
          setJobLedgerError(parseFriendlyHardwareError(err));
          setLoadingJobTxs(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [viewJobId, viewJob?.issued_qty_total, viewJob?.returned_qty_total, viewJob?.status]);

  useEffect(() => {
    if (!selectedOrderId) return;
    setSelectedOrderKey(selectedOrderId);
    const ord = orders.find((o) => o.id === selectedOrderId);
    if (ord) {
      setOrderLineIdInput(ord.quotation_item_id || ord.id);
      setProductLineLabel(
        [ord.category, ord.sub_category].filter(Boolean).join(' - ') || ord.article_no || ord.id
      );
    }
  }, [selectedOrderId, orders]);

  const customerById = useMemo(() => {
    const map = new Map<string, Customer>();
    for (const c of customers) map.set(c.id, c);
    return map;
  }, [customers]);

  const latestRateByItemId = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of workspace.items) {
      const resolvedRate =
        typeof item.latest_unit_cost === 'number' && Number.isFinite(item.latest_unit_cost)
          ? item.latest_unit_cost
          : item.avg_unit_cost ?? 0;
      map.set(item.id, resolvedRate);
    }
    return map;
  }, [workspace.items]);

  const ledgerSource = useMemo(() => {
    if (workspace.ledger.length > 0) return workspace.ledger;
    const byId = new Map<string, HardwareLedgerTransaction>();
    for (const tx of workspace.issueLedger) byId.set(tx.id, tx);
    for (const tx of workspace.returnLedger) byId.set(tx.id, tx);
    return Array.from(byId.values());
  }, [workspace.ledger, workspace.issueLedger, workspace.returnLedger]);

  const orderCountByParentOrder = useMemo(() => {
    const map = new Map<string, number>();
    for (const j of workspace.jobs) {
      const parentOrder = orders.find((o) => o.id === j.order_id)?.parent_order_id || j.order_id;
      map.set(parentOrder, (map.get(parentOrder) || 0) + 1);
    }
    return map;
  }, [workspace.jobs, orders]);

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspace.jobs.filter((job) => {
      const presStatus = deriveHardwareJobPresentationStatus(job);
      if (statusFilter !== 'ALL' && presStatus !== statusFilter) return false;
      if (q) {
        const hay = `${job.job_number} ${job.order_id} ${job.article_no} ${job.product_name} ${job.customer_name}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workspace.jobs, statusFilter, search]);

  const filteredWorkbookSummaries = useMemo(
    () => computeAllJobsWorkbookSummaries(filteredJobs, ledgerSource, workspace.items),
    [filteredJobs, ledgerSource, workspace.items]
  );

  const summaryByJobId = useMemo(() => {
    const map = new Map<string, JobWorkbookSummary>();
    for (const row of filteredWorkbookSummaries.rows) {
      map.set(row.job_id, row);
    }
    return map;
  }, [filteredWorkbookSummaries]);

  const allJobsWorkbookTotals = useMemo(
    () => computeAllJobsWorkbookSummaries(workspace.jobs, ledgerSource, workspace.items).totals,
    [workspace.jobs, ledgerSource, workspace.items]
  );

  const paginatedJobs = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredJobs.slice(start, start + pageSize);
  }, [filteredJobs, page, pageSize]);

  const selectedOrderObj = useMemo(
    () => orders.find((o) => o.id === selectedOrderKey) || null,
    [orders, selectedOrderKey]
  );

  const duplicateMatches = useMemo(() => {
    if (!selectedOrderObj) return [];
    return detectDuplicateOrderCandidatesBoundary(
      selectedOrderObj,
      workspace.jobs,
      orderLineIdInput.trim() || undefined
    );
  }, [selectedOrderObj, workspace.jobs, orderLineIdInput]);

  const hasExactOrderLineDuplicate = duplicateMatches.some(
    (m) => m.matchType === 'EXACT_ORDER_LINE'
  );

  const viewJobDetails = useMemo(() => {
    if (!viewJob) return null;
    const jobTxs =
      scopedJobTxs !== null
        ? [...scopedJobTxs].sort((a, b) => b.ledger_sequence - a.ledger_sequence)
        : canViewFullLedger
        ? workspace.ledger
            .filter((tx) => tx.job_id === viewJob.id)
            .sort((a, b) => b.ledger_sequence - a.ledger_sequence)
        : [];
    const rateComparison = computeJobLatestRateComparison(
      viewJob,
      jobTxs,
      latestRateByItemId
    );
    const reconciliation = reconcileJobFromLedger(viewJob, jobTxs);
    return { jobTxs, rateComparison, reconciliation };
  }, [viewJob, scopedJobTxs, canViewFullLedger, workspace.ledger, latestRateByItemId]);

  const handleSelectOrderForJob = (orderIdVal: string) => {
    setSelectedOrderKey(orderIdVal);
    const ord = orders.find((o) => o.id === orderIdVal);
    if (ord) {
      const defaultLine = ord.quotation_item_id || ord.id;
      const defaultProduct = [ord.category, ord.sub_category].filter(Boolean).join(' - ') || ord.article_no || ord.id;
      setOrderLineIdInput(defaultLine);
      setProductLineLabel(defaultProduct);
    } else {
      setOrderLineIdInput('');
      setProductLineLabel('');
    }
  };

  const handleCreateJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !selectedOrderObj || !canCreateJob) return;
    setSubmitting(true);
    try {
      const customer = selectedOrderObj.customer_id
        ? customerById.get(selectedOrderObj.customer_id)
        : undefined;
      const overrideNum =
        sellingPriceOverride.trim() !== '' ? Number(sellingPriceOverride) : null;
      const resolvedLine =
        orderLineIdInput.trim() || selectedOrderObj.quotation_item_id || selectedOrderObj.id;
      const created = await createHardwareJobBoundary({
        actor,
        order_id: selectedOrderObj.id,
        order_line_id: resolvedLine,
        parent_order_id: selectedOrderObj.parent_order_id || selectedOrderObj.id,
        order_doc_id: selectedOrderObj.id,
        product_name: productLineLabel.trim() || undefined,
        customer_name: customer?.name || selectedOrderObj.customer_id || 'OrderFlow Customer',
        selling_price_override: overrideNum,
      });
      onFeedback({
        type: 'success',
        message: `Created Hardware Job ${created.job_number} for ${created.product_name}.`,
      });
      setCreateOpen(false);
      setSellingPriceOverride('');
      setOrderLineIdInput('');
      setProductLineLabel('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleStatusChange = async (job: HardwareJob, nextStatus: 'Active' | 'Completed', reason?: string) => {
    if (!actor) return;
    if (nextStatus === 'Completed' && !canCompleteJob) return;
    if (nextStatus === 'Active' && !canReopenJob) return;

    setSubmitting(true);
    try {
      const updated = await updateHardwareJobStatusTransaction({
        actor,
        job_id: job.id,
        next_status: nextStatus,
        reason,
      });
      setViewJobId(updated.id);
      setShowReopenBox(false);
      setReopenReason('');
      onFeedback({
        type: 'success',
        message: `Hardware Job ${updated.job_number} marked ${nextStatus}.`,
      });
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white border border-stone-200 rounded-xl p-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search Job #, Order ID, customer..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-[#7c2d12]"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'ALL' | HardwareJobPresentationStatus);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Job Statuses</option>
            <option value="Pending">Pending</option>
            <option value="In Progress">In Progress</option>
            <option value="Completed">Completed</option>
          </select>
        </div>

        {canCreateJob && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-bold transition cursor-pointer shrink-0"
          >
            <Plus size={14} />
            Create Hardware Job
          </button>
        )}
      </div>

      {/* Workbook Cost Summary Strip */}
      {workspace.jobs.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="bg-white border border-stone-200 rounded-xl px-4 py-3">
            <div className="text-[11px] font-semibold text-stone-500">Net Hardware Cost (All Jobs)</div>
            <div className="text-lg font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
              {formatINR(allJobsWorkbookTotals.total_net_cost, 2)}
            </div>
            <div className="text-[11px] text-stone-500 mt-0.5 tabular-nums">
              Issued {formatINR(allJobsWorkbookTotals.total_issued, 0)} · Returned {formatINR(allJobsWorkbookTotals.total_returned, 0)}
            </div>
          </div>

          <div className="bg-white border border-stone-200 rounded-xl px-4 py-3">
            <div className="text-[11px] font-semibold text-stone-500">Total Job Selling Price</div>
            <div className="text-lg font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
              {formatINR(allJobsWorkbookTotals.total_selling_price, 0)}
            </div>
            <div className="text-[11px] text-stone-500 mt-0.5 tabular-nums">
              {workspace.jobs.length} job{workspace.jobs.length === 1 ? '' : 's'} ·{' '}
              {allJobsWorkbookTotals.total_selling_price > 0
                ? `${((allJobsWorkbookTotals.total_net_cost / allJobsWorkbookTotals.total_selling_price) * 100).toFixed(1)}% avg hw share`
                : 'No selling price'}
            </div>
          </div>

          {showLatestRates ? (
            <>
              <div className="bg-white border border-stone-200 rounded-xl px-4 py-3">
                <div className="text-[11px] font-semibold text-stone-500">Cost at Latest Rates</div>
                <div className="text-lg font-mono font-bold text-stone-900 mt-0.5 tabular-nums">
                  {formatINR(allJobsWorkbookTotals.total_cost_at_latest, 2)}
                </div>
                <div
                  className={`text-[11px] font-semibold mt-0.5 tabular-nums ${
                    allJobsWorkbookTotals.total_extra_cost > 0
                      ? 'text-rose-700'
                      : allJobsWorkbookTotals.total_extra_cost < 0
                      ? 'text-emerald-700'
                      : 'text-stone-500'
                  }`}
                >
                  Extra vs recorded: {allJobsWorkbookTotals.total_extra_cost >= 0 ? '+' : ''}
                  {formatINR(allJobsWorkbookTotals.total_extra_cost, 2)}
                </div>
              </div>

              <div className="bg-[#faf7f4] border border-stone-200 rounded-xl px-4 py-3">
                <div className="text-[11px] font-semibold text-stone-500">Overall Price Rise Needed</div>
                <div
                  className={`text-lg font-mono font-bold mt-0.5 tabular-nums ${
                    allJobsWorkbookTotals.overall_price_increase_pct > 0
                      ? 'text-[#7c2d12]'
                      : 'text-emerald-700'
                  }`}
                >
                  {allJobsWorkbookTotals.overall_price_increase_pct >= 0 ? '+' : ''}
                  {allJobsWorkbookTotals.overall_price_increase_pct.toFixed(2)}%
                </div>
                <div className="text-[11px] text-stone-500 mt-0.5">
                  Of selling price to cover hardware rise
                </div>
              </div>
            </>
          ) : (
            <div className="col-span-2 bg-stone-50 border border-stone-200 rounded-xl px-4 py-3 flex items-center text-[11px] text-stone-500">
              Latest-rate cost impact requires reports, purchases, or ledger view permissions.
            </div>
          )}
        </div>
      )}

      {/* Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredJobs.length === 0 ? (
          <HardwareEmptyState
            icon={<Briefcase size={20} />}
            title="No hardware jobs found"
            description="Authorized operators create one Hardware Job per confirmed OrderFlow product line to track hardware cost vs selling price."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">Job No / Order</th>
                    <th className="py-2.5 px-3">Date Opened</th>
                    <th className="py-2.5 px-3">Customer</th>
                    <th className="py-2.5 px-3">Product</th>
                    <th className="py-2.5 px-3 text-right">Issued (₹)</th>
                    <th className="py-2.5 px-3 text-right">Returned (₹)</th>
                    <th className="py-2.5 px-3 text-right">NET Cost (₹)</th>
                    <th className="py-2.5 px-3 text-right">Selling Price</th>
                    <th className="py-2.5 px-3 text-right">Hw %</th>
                    {showLatestRates && (
                      <>
                        <th className="py-2.5 px-3 text-right">At Latest Rates</th>
                        <th className="py-2.5 px-3 text-right">Extra Cost</th>
                        <th className="py-2.5 px-3 text-right">Extra % Price</th>
                      </>
                    )}
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedJobs.map((job) => {
                    const presStatus = deriveHardwareJobPresentationStatus(job);
                    const linkedOrder = orders.find((o) => o.id === job.order_id);
                    const parentKey = linkedOrder?.parent_order_id || job.order_id;
                    const siblingCount = orderCountByParentOrder.get(parentKey) || 1;
                    const wb = summaryByJobId.get(job.id);
                    const issuedCost = wb?.issued_cost_total ?? Number(job.issued_cost_total ?? 0);
                    const returnedCost = wb?.returned_cost_total ?? Number(job.returned_cost_total ?? 0);
                    const hwPct = wb?.pct_of_selling_price ?? (job.selling_price > 0 ? (job.net_hardware_cost / job.selling_price) * 100 : 0);
                    const extraCost = wb?.extra_cost_vs_recorded ?? 0;
                    const extraPct = wb?.extra_cost_pct_of_selling_price ?? 0;

                    return (
                      <tr key={job.id} className="hover:bg-stone-50/70">
                        <td className="py-2.5 px-3.5 whitespace-nowrap">
                          <div className="font-mono font-bold text-[#7c2d12]">{job.job_number}</div>
                          <div className="font-mono text-[10px] text-stone-500">
                            {job.article_no || job.order_id}
                            {siblingCount > 1 ? ` · ${siblingCount} lines` : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap text-stone-600 tabular-nums">
                          {formatDateShort(job.created_at)}
                        </td>
                        <td className="py-2.5 px-3 text-stone-700">{job.customer_name}</td>
                        <td className="py-2.5 px-3 font-semibold text-stone-900">
                          {job.product_name}
                          {job.review_required && (
                            <span className="ml-2 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                              <AlertTriangle size={10} /> Review
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap tabular-nums">
                          {formatINR(issuedCost, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-emerald-700 whitespace-nowrap tabular-nums">
                          {formatINR(returnedCost, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900 whitespace-nowrap tabular-nums">
                          {formatINR(job.net_hardware_cost, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-900 whitespace-nowrap tabular-nums">
                          {formatINR(job.selling_price, 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap tabular-nums">
                          {hwPct.toFixed(1)}%
                        </td>
                        {showLatestRates && (
                          <>
                            <td className="py-2.5 px-3 text-right font-mono text-stone-800 whitespace-nowrap tabular-nums">
                              {formatINR(wb?.cost_at_latest_rates ?? 0, 2)}
                            </td>
                            <td
                              className={`py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap tabular-nums ${
                                extraCost > 0.005
                                  ? 'text-rose-700'
                                  : extraCost < -0.005
                                  ? 'text-emerald-700'
                                  : 'text-stone-600'
                              }`}
                            >
                              {extraCost >= 0 ? '+' : ''}
                              {formatINR(extraCost, 2)}
                            </td>
                            <td
                              className={`py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap tabular-nums ${
                                extraPct > 0.005
                                  ? 'text-[#7c2d12]'
                                  : extraPct < -0.005
                                  ? 'text-emerald-700'
                                  : 'text-stone-600'
                              }`}
                            >
                              {extraPct.toFixed(2)}%
                            </td>
                          </>
                        )}
                        <td className="py-2.5 px-3">
                          <JobPresentationStatusBadge status={presStatus} />
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setViewJobId(job.id);
                              setShowReopenBox(false);
                              setReopenReason('');
                            }}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-stone-700 hover:text-[#7c2d12] cursor-pointer"
                          >
                            <Eye size={13} /> View Job
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-stone-200 bg-[#faf7f4] font-semibold text-stone-900 text-xs">
                    <td colSpan={4} className="py-2.5 px-3.5 text-stone-700">
                      Totals ({filteredJobs.length} filtered job{filteredJobs.length === 1 ? '' : 's'})
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                      {formatINR(filteredWorkbookSummaries.totals.total_issued, 2)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-emerald-700 whitespace-nowrap tabular-nums">
                      {formatINR(filteredWorkbookSummaries.totals.total_returned, 2)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-bold text-[#7c2d12] whitespace-nowrap tabular-nums">
                      {formatINR(filteredWorkbookSummaries.totals.total_net_cost, 2)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                      {formatINR(filteredWorkbookSummaries.totals.total_selling_price, 0)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                      {filteredWorkbookSummaries.totals.total_selling_price > 0
                        ? `${(
                            (filteredWorkbookSummaries.totals.total_net_cost /
                              filteredWorkbookSummaries.totals.total_selling_price) *
                            100
                          ).toFixed(1)}%`
                        : '0.0%'}
                    </td>
                    {showLatestRates && (
                      <>
                        <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                          {formatINR(filteredWorkbookSummaries.totals.total_cost_at_latest, 2)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap tabular-nums ${
                            filteredWorkbookSummaries.totals.total_extra_cost > 0
                              ? 'text-rose-700'
                              : 'text-emerald-700'
                          }`}
                        >
                          {filteredWorkbookSummaries.totals.total_extra_cost >= 0 ? '+' : ''}
                          {formatINR(filteredWorkbookSummaries.totals.total_extra_cost, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-[#7c2d12] whitespace-nowrap tabular-nums">
                          {filteredWorkbookSummaries.totals.overall_price_increase_pct.toFixed(2)}%
                        </td>
                      </>
                    )}
                    <td colSpan={2} className="py-2.5 px-3" />
                  </tr>
                </tfoot>
              </table>
            </div>

            <PaginationFooter
              totalItems={filteredJobs.length}
              page={page}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              leftNote="One Hardware Job per confirmed order product line"
            />
          </>
        )}
      </div>

      {/* Create Hardware Job Modal */}
      {canCreateJob && (
        <HardwareModal
          open={createOpen}
          title="Create Hardware Job"
          subtitle="Link one independent Hardware Job to a confirmed OrderFlow order product line"
          onClose={() => setCreateOpen(false)}
          maxWidthClass="max-w-xl"
        >
          <form onSubmit={handleCreateJob} className="space-y-4 text-xs">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Confirmed OrderFlow Product Line *
              </label>
              <select
                required
                value={selectedOrderKey}
                onChange={(e) => handleSelectOrderForJob(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                <option value="">-- Select OrderFlow order line --</option>
                {orders.map((order) => {
                  const cust = order.customer_id ? customerById.get(order.customer_id) : undefined;
                  return (
                    <option key={order.id} value={order.id}>
                      {order.article_no || order.id} · {order.category} - {order.sub_category} ({cust?.name || order.customer_id || 'Customer'})
                    </option>
                  );
                })}
              </select>
            </div>

            {selectedOrderObj && (
              <>
                <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 grid grid-cols-2 gap-2.5">
                  <div>
                    <div className="text-[11px] text-stone-500">Order Document ID</div>
                    <div className="font-mono font-semibold text-stone-900">{selectedOrderObj.id}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-stone-500">Default Selling Price</div>
                    <div className="font-mono font-bold text-stone-900">
                      {formatINR(selectedOrderObj.total_amount ?? 0, 0)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-stone-500">Product Line</div>
                    <div className="font-semibold text-stone-900">
                      {selectedOrderObj.category} · {selectedOrderObj.sub_category}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-stone-500">Quantity Units</div>
                    <div className="font-mono text-stone-900">{selectedOrderObj.no_of_units} unit(s)</div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-stone-700 mb-1">
                      Order Line ID *
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. line-1 or quotation item ID"
                      value={orderLineIdInput}
                      onChange={(e) => setOrderLineIdInput(e.target.value)}
                      className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-stone-700 mb-1">
                      Product Line Name
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Wardrobe - Sliding Door"
                      value={productLineLabel}
                      onChange={(e) => setProductLineLabel(e.target.value)}
                      className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                    />
                  </div>
                </div>
              </>
            )}

            {duplicateMatches.length > 0 && (
              <FeedbackBanner
                type={hasExactOrderLineDuplicate ? 'error' : 'info'}
                message={duplicateMatches[0].message}
              />
            )}

            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Selling Price Override (Optional, defaults to order total_amount)
              </label>
              <input
                type="number"
                min={0}
                step="any"
                placeholder={
                  selectedOrderObj?.total_amount !== undefined
                    ? String(selectedOrderObj.total_amount)
                    : 'Leave blank to use order amount'
                }
                value={sellingPriceOverride}
                onChange={(e) => setSellingPriceOverride(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !selectedOrderObj || hasExactOrderLineDuplicate}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Creating...' : 'Create Hardware Job'}
              </button>
            </div>
          </form>
        </HardwareModal>
      )}

      {/* View Job Detail Modal */}
      <HardwareModal
        open={Boolean(viewJob)}
        title={`Hardware Job ${viewJob?.job_number || ''} · ${viewJob?.product_name || ''}`}
        subtitle={`Order ${viewJob?.article_no || viewJob?.order_id || ''} · ${viewJob?.customer_name || ''}`}
        onClose={() => setViewJobId(null)}
        maxWidthClass="max-w-3xl"
      >
        {viewJob && viewJobDetails && (
          <div className="space-y-4 text-xs">
            {viewJob.review_required && (
              <FeedbackBanner
                type="warning"
                message={`Review Required: ${viewJob.review_reason || 'Linked order was modified or archived after job creation. Original snapshot & ledger remain preserved.'}`}
              />
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-[#faf7f4] p-3.5 rounded-xl border border-stone-200">
              <div>
                <div className="text-[11px] text-stone-500">Selling Price</div>
                <div className="font-mono font-bold text-stone-900">
                  {formatINR(viewJob.selling_price, 0)}
                </div>
                <div className="text-[10px] text-stone-500 capitalize">
                  {viewJob.selling_price_source.replace(/_/g, ' ')}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Net Hardware Cost</div>
                <div className="font-mono font-bold text-[#7c2d12]">
                  {formatINR(viewJob.net_hardware_cost, 2)}
                </div>
                <div className="text-[10px] text-stone-500">
                  Issued {formatINR(viewJob.issued_cost_total, 2)} · Ret {formatINR(viewJob.returned_cost_total, 2)} ({viewJobDetails.rateComparison.pct_of_selling_price.toFixed(1)}%)
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Issued / Returned / Net Qty</div>
                <div className="font-mono font-semibold text-stone-900">
                  {formatQtyNum(viewJob.issued_qty_total)} / {formatQtyNum(viewJob.returned_qty_total)} /{' '}
                  {formatQtyNum(viewJob.net_qty_total)}
                </div>
                <div className="text-[10px] text-stone-500">
                  Opened {formatDateShort(viewJob.created_at)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">At Latest Purchase Rates</div>
                {showLatestRates ? (
                  <>
                    <div className="font-mono font-semibold text-stone-900">
                      {formatINR(viewJobDetails.rateComparison.cost_at_latest_rates, 2)}
                    </div>
                    <div className="text-[10px] text-stone-600">
                      Diff: {viewJobDetails.rateComparison.extra_cost_vs_recorded >= 0 ? '+' : ''}
                      {formatINR(viewJobDetails.rateComparison.extra_cost_vs_recorded, 2)}
                      {viewJob.selling_price > 0
                        ? ` (${((viewJobDetails.rateComparison.extra_cost_vs_recorded / viewJob.selling_price) * 100).toFixed(2)}% of price)`
                        : ''}
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] font-semibold text-stone-500 mt-1">
                    Restricted (Requires reports/purchases/ledger view)
                  </div>
                )}
              </div>
            </div>

            {jobLedgerError && (
              <FeedbackBanner type="warning" message={jobLedgerError} />
            )}

            {!loadingJobTxs && scopedJobTxs !== null && viewJobDetails.reconciliation.has_discrepancy && (
              <FeedbackBanner
                type="warning"
                message={`Job reconciliation mismatch detected on: ${viewJobDetails.reconciliation.discrepancies
                  .map((d) => d.field)
                  .join(', ')}.`}
              />
            )}

            {/* Job-Scoped Ledger Movements */}
            <div>
              <h4 className="font-bold text-stone-800 mb-2">
                Itemized Job Issues &amp; Returns ({viewJobDetails.jobTxs.length})
              </h4>
              {loadingJobTxs && viewJobDetails.jobTxs.length === 0 ? (
                <div className="p-6 text-center border border-stone-200 rounded-lg text-stone-500">
                  Loading job-scoped issue &amp; return ledger entries...
                </div>
              ) : viewJobDetails.jobTxs.length === 0 ? (
                <div className="p-6 text-center border border-stone-200 rounded-lg text-stone-500">
                  No hardware issued to this job yet.
                </div>
              ) : (
                <div className="overflow-x-auto border border-stone-200 rounded-lg">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-[#faf7f4] border-b border-stone-200 text-stone-500 text-[11px]">
                      <tr>
                        <th className="py-2 px-3">Date</th>
                        <th className="py-2 px-3">Type</th>
                        <th className="py-2 px-3">Hardware Item</th>
                        <th className="py-2 px-3 text-right">Qty</th>
                        <th className="py-2 px-3 text-right">Locked Rate</th>
                        <th className="py-2 px-3 text-right">Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {viewJobDetails.jobTxs.map((tx) => (
                        <tr key={tx.id}>
                          <td className="py-2 px-3 whitespace-nowrap">{formatDateShort(tx.transaction_date)}</td>
                          <td className="py-2 px-3">
                            <LedgerTxTypeBadge
                              txType={tx.tx_type}
                              negativeOverride={tx.negative_stock_override}
                            />
                          </td>
                          <td className="py-2 px-3 font-medium text-stone-900">{tx.item_name}</td>
                          <td className="py-2 px-3 text-right font-mono">{formatQtyNum(tx.quantity)}</td>
                          <td className="py-2 px-3 text-right font-mono">{formatRateINR(tx.unit_cost)}</td>
                          <td className="py-2 px-3 text-right font-mono font-semibold">
                            {formatINR(tx.total_cost_excl_gst, 2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Capability-Gated Job Completion / Reopen Controls */}
            {(canCompleteJob || canReopenJob) && (
              <div className="pt-3 border-t border-stone-200 flex flex-col gap-3">
                {viewJob.status !== 'Completed' ? (
                  canCompleteJob && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => void handleStatusChange(viewJob, 'Completed')}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-bold cursor-pointer disabled:opacity-50"
                      >
                        <CheckCircle2 size={14} />
                        Mark Job Completed
                      </button>
                    </div>
                  )
                ) : (
                  <div className="space-y-2">
                    {!showReopenBox ? (
                      <div className="flex items-center justify-between">
                        <span className="text-stone-500">
                          Completed on {formatDateShort(viewJob.completed_at)}
                        </span>
                        {canReopenJob && (
                          <button
                            type="button"
                            onClick={() => setShowReopenBox(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 font-semibold cursor-pointer"
                          >
                            <RotateCcw size={13} />
                            Reopen Completed Job
                          </button>
                        )}
                      </div>
                    ) : (
                      canReopenJob && (
                        <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 space-y-2">
                          <label className="block font-semibold text-amber-950">
                            Audit Reason for Reopening Completed Job *
                          </label>
                          <input
                            type="text"
                            value={reopenReason}
                            onChange={(e) => setReopenReason(e.target.value)}
                            placeholder="e.g. Post-delivery hinge replacement needed"
                            className="w-full px-3 py-1.5 bg-white border border-amber-300 rounded-lg"
                          />
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setShowReopenBox(false)}
                              className="px-3 py-1.5 rounded border border-stone-200 bg-white text-stone-700 font-semibold cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={submitting || reopenReason.trim().length < 3}
                              onClick={() => void handleStatusChange(viewJob, 'Active', reopenReason)}
                              className="px-3 py-1.5 rounded bg-amber-800 text-white font-bold cursor-pointer disabled:opacity-50"
                            >
                              Confirm Reopen
                            </button>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </HardwareModal>
    </div>
  );
}
