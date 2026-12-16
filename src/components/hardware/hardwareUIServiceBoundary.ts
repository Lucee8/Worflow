/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../db/firebase';
import {
  createHardwareJobTransaction,
  fetchHardwareDashboardProjection,
  fetchHardwarePriceTrendsReportProjection,
  fetchJobScopedLedgerEntries,
  HARDWARE_COLLECTIONS,
  recordPurchaseInvoiceBatchTransaction,
  recordReturnTransaction,
  reversePurchaseInvoiceBatchTransaction,
  upsertHardwareStaffTransaction,
} from '../../db/hardwareService';
import {
  assertHardwareCapability,
  fetchHardwarePermissionLogs,
  listHardwareLinkedUsersDirectory,
  resolveVerifiedHardwareActorContext,
  subscribeHardwarePermissionLogs,
  subscribeHardwarePermissionProfiles,
  upsertHardwareUserPermissionsTransaction,
} from '../../db/hardwarePermissionService';
import {
  recordClientTelemetryActivity,
  type ActivityActorUser,
} from '../../db/activityService';
import {
  createEmptyHardwarePermissions,
  formatHardwareCapabilitiesSummary,
  hasAnyHardwareCapability,
  hasAnyHardwareViewCapability,
  hasHardwareCapability,
} from '../hardwarePermissions';
import {
  composeBrandAndRack,
  computeAllExcelPriceTrendRows,
  computeAllJobsWorkbookSummaries,
  computeHardwareDashboardSummary,
  computeHardwarePriceTrendAnalytics,
  computeItemWorkbookMetrics,
  computePurchaseLedgerRateChanges,
  computeWorkbookLiveSummary,
  ExcelPriceTrendRow,
  formatHardwareActivityNotes,
  getIndianFinancialYearLabel,
  getISTDateString,
  HardwareDashboardSummary,
  ItemWorkbookMetrics,
  JobWorkbookSummary,
  parseBrandAndRack,
  parseHardwareActivityMeta,
  PriceTrendRow,
  PurchaseLineRateChange,
  roundCurrency,
  roundQty,
  roundRate,
  suggestNextIssueSlipNo,
  validateIssueRowCheck,
  WorkbookLiveSummary,
} from '../hardwareAccounting';
import type { HardwareItem } from '../mrpHelpers';
import {
  Customer,
  HardwareCategory,
  HardwareDashboardProjection,
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  HardwareJobPickerProjection,
  HardwareLedgerTransaction,
  HardwareLinkedUserDirectoryProjection,
  HardwarePermissionLog,
  HardwarePermissionPreset,
  HardwarePermissionsMap,
  HardwarePriceTrendPointProjection,
  HardwarePriceTrendSummaryProjection,
  HardwareStaffMember,
  HardwareStaffPickerProjection,
  HardwareSupplier,
  HardwareSupplierPickerProjection,
  HardwareUserPermissionProfile,
  Order,
} from '../../types';

export type HardwareScreenId =
  | 'dashboard'
  | 'items'
  | 'purchases'
  | 'price-trends'
  | 'jobs'
  | 'issues'
  | 'returns'
  | 'ledger'
  | 'suppliers'
  | 'staff';

export type HardwareJobPresentationStatus = 'Pending' | 'In Progress' | 'Completed';

export const HARDWARE_CATEGORY_OPTIONS: string[] = [
  'Hinges',
  'Handles',
  'Drawer Channels',
  'Hydraulic Lifts',
  'Screws',
  'Fasteners',
  'Locks',
  'Brackets',
  'Glass Fittings',
  'Boxes',
  'Other Accessories',
] satisfies Array<HardwareCategory | string>;

export const HARDWARE_UNIT_OPTIONS: string[] = [
  'pcs',
  'pairs',
  'sets',
  'boxes',
  'kg',
  'mtr',
  'pack',
];

export const HARDWARE_RETURN_REASONS: string[] = [
  'Excess issued to shop floor',
  'Specification / design revision',
  'Damaged / defective part returned to store',
  'Wrong item issued',
  'Order quantity reduced',
];

/**
 * Stage 6 Firestore security rules remain deferred outside Stage 4.
 */
export const MISSING_STAGE2_BACKEND_CONTRACTS = {
  rulesForNewHardwareCollections:
    'firestore.rules does not yet enforce field-level read/write rules for the Hardware V2 and Hardware Permission collections (Stage 6).',
} as const;

export function canViewHardwareFinancials(
  permissions?: Partial<HardwarePermissionsMap> | null,
  isSuperAdmin = false
): boolean {
  if (isSuperAdmin) return true;
  return hasAnyHardwareCapability(permissions, ['reports.view', 'purchases.view', 'ledger.view']);
}

export function todayISTDateString(): string {
  return getISTDateString();
}

export function formatINR(amount: number | null | undefined, decimals = 0): string {
  const num = Number(amount ?? 0);
  if (!Number.isFinite(num)) return '₹0';
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function formatRateINR(rate: number | null | undefined): string {
  const num = Number(rate ?? 0);
  if (!Number.isFinite(num)) return '₹0.00';
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })}`;
}

export function formatQtyNum(qty: number | null | undefined): string {
  const num = Number(qty ?? 0);
  if (!Number.isFinite(num)) return '0';
  if (Math.abs(num - Math.round(num)) < 1e-6) {
    return Math.round(num).toLocaleString('en-IN');
  }
  return num.toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
}

export function formatDateShort(dateStr?: string): string {
  if (!dateStr) return '—';
  const parsed = new Date(dateStr.length === 10 ? `${dateStr}T00:00:00` : dateStr);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function formatDateTimeShort(isoStr?: string): string {
  if (!isoStr) return '—';
  const parsed = new Date(isoStr);
  if (Number.isNaN(parsed.getTime())) return isoStr;
  const datePart = parsed.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
  });
  const timePart = parsed.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${datePart} · ${timePart}`;
}

export function parseFriendlyHardwareError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || 'Unknown error');
  if (raw.includes('permission-denied') || raw.includes('PERMISSION_DENIED')) {
    return raw.replace(/^.*PERMISSION_DENIED:\s*/, '') ||
      'Access denied: You do not hold the required Hardware capability for this operation.';
  }
  if (raw.includes('AUTH_REQUIRED:')) {
    return raw.replace(/^.*AUTH_REQUIRED:\s*/, '');
  }
  if (raw.includes('AUTH_MAPPING_REQUIRED:') || raw.includes('AUTH_MAPPING_INACTIVE:')) {
    return raw.replace(/^.*AUTH_MAPPING_[A-Z_]+:\s*/, '');
  }
  if (raw.includes('INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED:')) {
    return raw.replace(/^.*INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED:\s*/, '');
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0 && colonIdx < 48 && /^[A-Z0-9_]+$/.test(raw.slice(0, colonIdx))) {
    return raw.slice(colonIdx + 1).trim();
  }
  return raw;
}

/**
 * Normalizes a legacy `mrp_hardware` doc into a display-safe `HardwareItemV2` shape
 * strictly preserving `available_stock`, `unit_cost`, and read-only `reserved_stock`
 * without ever adding `reserved_stock` to physical stock or valuation.
 */
export function normalizeHardwareItemForUI(raw: HardwareItem | HardwareItemV2): HardwareItemV2 {
  const available = roundQty(Number(raw.available_stock) || 0);
  const unitCost = roundRate(Math.max(0, Number(raw.unit_cost) || 0));
  const avgCost = roundRate(
    typeof raw.avg_unit_cost === 'number' && Number.isFinite(raw.avg_unit_cost)
      ? raw.avg_unit_cost
      : unitCost
  );
  const stockValue = roundCurrency(
    typeof raw.stock_value === 'number' && Number.isFinite(raw.stock_value)
      ? Math.max(0, raw.stock_value)
      : available > 0
      ? available * avgCost
      : 0
  );

  return {
    id: raw.id,
    name: raw.name || 'Unnamed Item',
    category: raw.category || 'Other Accessories',
    item_code: raw.item_code || raw.item_code_normalized || raw.id,
    item_code_normalized: raw.item_code_normalized,
    brand: raw.brand,
    unit: raw.unit || 'pcs',
    low_threshold: roundQty(Math.max(0, Number(raw.low_threshold) || 0)),
    available_stock: available,
    reserved_stock: roundQty(Math.max(0, Number(raw.reserved_stock) || 0)),
    unit_cost: unitCost,
    avg_unit_cost: avgCost,
    stock_value: stockValue,
    supplier: raw.supplier || '',
    default_supplier_id: (raw as HardwareItemV2).default_supplier_id,
    first_purchase_rate: raw.first_purchase_rate ?? null,
    previous_purchase_rate: raw.previous_purchase_rate ?? null,
    latest_unit_cost: roundRate(
      typeof raw.latest_unit_cost === 'number' && Number.isFinite(raw.latest_unit_cost)
        ? raw.latest_unit_cost
        : avgCost
    ),
    latest_purchase_date: (raw as HardwareItemV2).latest_purchase_date,
    purchase_count: Number(raw.purchase_count) || 0,
    opening_qty: Number(raw.opening_qty) || 0,
    purchased_qty: Number(raw.purchased_qty) || 0,
    issued_qty: Number(raw.issued_qty) || 0,
    returned_qty: Number(raw.returned_qty) || 0,
    adjusted_qty: Number(raw.adjusted_qty) || 0,
    ledger_sequence: Number(raw.ledger_sequence) || 0,
    last_ledger_tx_id: raw.last_ledger_tx_id,
    ledger_migrated: Boolean(raw.ledger_migrated),
    is_archived: Boolean(raw.is_archived),
    archived_at: (raw as HardwareItemV2).archived_at,
    archived_by: (raw as HardwareItemV2).archived_by,
    archive_reason: (raw as HardwareItemV2).archive_reason,
    created_at: (raw as HardwareItemV2).created_at,
    created_by: (raw as HardwareItemV2).created_by,
    updated_at: (raw as HardwareItemV2).updated_at,
    updated_by: (raw as HardwareItemV2).updated_by,
  };
}

export function deriveHardwareJobPresentationStatus(
  job: Pick<HardwareJob, 'status' | 'issued_qty_total'>
): HardwareJobPresentationStatus {
  if (job.status === 'Completed') return 'Completed';
  return (Number(job.issued_qty_total) || 0) > 0 ? 'In Progress' : 'Pending';
}

export function buildReversedTxIdMap(
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): Map<string, HardwareLedgerTransaction> {
  const map = new Map<string, HardwareLedgerTransaction>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      map.set(tx.reversed_tx_id, tx);
    }
  }
  return map;
}

export interface GroupedPurchaseInvoice {
  groupKey: string;
  invoice_batch_id?: string;
  invoice_no: string;
  has_invoice_no: boolean;
  purchase_date: string;
  supplier_id?: string;
  supplier_name: string;
  lines: HardwareLedgerTransaction[];
  line_count: number;
  taxable_value: number;
  gst_amount: number;
  total_amount: number;
  status: 'Posted' | 'Reversed' | 'Partially Reversed';
  latest_created_at: string;
}

export function groupPurchaseLedgerInvoices(
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  reversedByOriginalId: ReadonlyMap<string, HardwareLedgerTransaction>
): GroupedPurchaseInvoice[] {
  const purchases = ledgerTxs.filter((tx) => tx.tx_type === 'PURCHASE');
  const groups = new Map<string, HardwareLedgerTransaction[]>();

  for (const tx of purchases) {
    const cleanInvoice = (tx.invoice_no || '').trim();
    const supplierKey = (tx.supplier_id || tx.supplier_name || 'unassigned').trim();
    const key = tx.invoice_batch_id
      ? `batch::${tx.invoice_batch_id}`
      : cleanInvoice
      ? `inv::${cleanInvoice.toUpperCase()}::${supplierKey}::${tx.transaction_date}`
      : `tx::${tx.id}`;
    const bucket = groups.get(key) || [];
    bucket.push(tx);
    groups.set(key, bucket);
  }

  const result: GroupedPurchaseInvoice[] = [];
  for (const [groupKey, lines] of groups.entries()) {
    const sortedLines = [...lines].sort((a, b) => b.ledger_sequence - a.ledger_sequence);
    const first = sortedLines[0];
    const reversedLinesCount = sortedLines.filter((l) => reversedByOriginalId.has(l.id)).length;
    const status: GroupedPurchaseInvoice['status'] =
      reversedLinesCount === sortedLines.length
        ? 'Reversed'
        : reversedLinesCount > 0
        ? 'Partially Reversed'
        : 'Posted';

    const taxableValue = roundCurrency(
      sortedLines.reduce((sum, l) => sum + (Number(l.total_cost_excl_gst) || 0), 0)
    );
    const gstAmount = roundCurrency(
      sortedLines.reduce((sum, l) => sum + (Number(l.gst_amount) || 0), 0)
    );
    const totalAmount = roundCurrency(
      sortedLines.reduce(
        (sum, l) =>
          sum +
          (typeof l.total_incl_gst === 'number'
            ? l.total_incl_gst
            : (Number(l.total_cost_excl_gst) || 0) + (Number(l.gst_amount) || 0)),
        0
      )
    );
    const latestCreatedAt = sortedLines.reduce(
      (max, l) => (l.created_at > max ? l.created_at : max),
      first.created_at || ''
    );

    result.push({
      groupKey,
      invoice_batch_id: first.invoice_batch_id,
      invoice_no: first.invoice_no?.trim() || first.id,
      has_invoice_no: Boolean(first.invoice_no?.trim()),
      purchase_date: first.transaction_date,
      supplier_id: first.supplier_id,
      supplier_name: first.supplier_name || 'Direct / Unlisted Supplier',
      lines: sortedLines,
      line_count: sortedLines.length,
      taxable_value: taxableValue,
      gst_amount: gstAmount,
      total_amount: totalAmount,
      status,
      latest_created_at: latestCreatedAt,
    });
  }

  return result.sort((a, b) => {
    const dateCmp = String(b.purchase_date || '').localeCompare(String(a.purchase_date || ''));
    if (dateCmp !== 0) return dateCmp;
    return String(b.latest_created_at || '').localeCompare(String(a.latest_created_at || ''));
  });
}

// ==========================================
// STAGE 3.1 / 4 SERVICE BOUNDARIES
// ==========================================

export interface MultiLinePurchaseLineDraft {
  item_id: string;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent: number;
  notes?: string;
}

export interface MultiLinePurchaseInvoiceInput {
  actor?: ActivityActorUser | null;
  transaction_date: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
  lines: MultiLinePurchaseLineDraft[];
}

export interface MultiLinePurchaseInvoiceResult {
  invoice_batch_id: string;
  postedTxIds: string[];
  failedLines: Array<{ item_id: string; error: string }>;
  isMultiLineNonAtomicFallback: boolean;
}

export async function recordMultiLinePurchaseInvoiceBoundary(
  input: MultiLinePurchaseInvoiceInput
): Promise<MultiLinePurchaseInvoiceResult> {
  if (!input.lines || input.lines.length === 0) {
    throw new Error('Add at least one valid hardware line with quantity > 0.');
  }

  const res = await recordPurchaseInvoiceBatchTransaction({
    actor: input.actor || undefined,
    transaction_date: input.transaction_date,
    supplier_id: input.supplier_id,
    supplier_name: input.supplier_name,
    invoice_no: input.invoice_no,
    notes: input.notes,
    lines: input.lines.map((line) => ({
      item_id: line.item_id,
      quantity: Number(line.quantity),
      unit_rate_excl_gst: Number(line.unit_rate_excl_gst),
      gst_percent: Number(line.gst_percent || 0),
      notes: line.notes,
    })),
  });

  return {
    invoice_batch_id: res.batch.id,
    postedTxIds: res.ledgerTxs.map((t) => t.id),
    failedLines: [],
    isMultiLineNonAtomicFallback: false,
  };
}

export async function reversePurchaseInvoiceBatchBoundary(params: {
  actor?: ActivityActorUser | null;
  batch_id: string;
  reversal_reason: string;
  transaction_date?: string;
}) {
  return reversePurchaseInvoiceBatchTransaction({
    actor: params.actor || undefined,
    batch_id: params.batch_id,
    reversal_reason: params.reversal_reason,
    transaction_date: params.transaction_date,
  });
}

export async function recordReturnWithReasonBoundary(params: {
  actor?: ActivityActorUser | null;
  original_issue_tx_id: string;
  quantity: number;
  reason: string;
  transaction_date?: string;
  staff_id?: string;
  staff_name?: string;
  notes?: string;
}) {
  const reasonClean = params.reason.trim();
  if (reasonClean.length < 3) {
    throw new Error('RETURN_REASON_REQUIRED: Please select or provide a hardware return reason.');
  }

  return recordReturnTransaction({
    actor: params.actor || undefined,
    original_issue_tx_id: params.original_issue_tx_id,
    quantity: params.quantity,
    reason: reasonClean,
    transaction_date: params.transaction_date,
    staff_id: params.staff_id,
    staff_name: params.staff_name,
    notes: params.notes?.trim() || undefined,
  });
}

export interface DuplicateOrderCandidateMatch {
  existingJob: HardwareJob;
  matchType: 'EXACT_ORDER_LINE' | 'SAME_ORDER_DIFFERENT_LINE' | 'SAME_ARTICLE_OR_CUSTOMER_PRODUCT';
  message: string;
}

export function detectDuplicateOrderCandidatesBoundary(
  selectedOrder: Order,
  existingJobs: ReadonlyArray<HardwareJob>,
  requestedOrderLineId?: string
): DuplicateOrderCandidateMatch[] {
  const matches: DuplicateOrderCandidateMatch[] = [];
  const targetLineId = (requestedOrderLineId || selectedOrder.quotation_item_id || selectedOrder.id)
    .trim()
    .toLowerCase();
  const selectedArticle = (selectedOrder.article_no || '').trim().toLowerCase();
  const selectedProduct = [selectedOrder.category, selectedOrder.sub_category]
    .filter(Boolean)
    .join(' - ')
    .trim()
    .toLowerCase();

  for (const job of existingJobs) {
    if (job.order_id === selectedOrder.id) {
      const existingLine = (job.order_line_id || '').trim().toLowerCase();
      if (existingLine === targetLineId) {
        matches.push({
          existingJob: job,
          matchType: 'EXACT_ORDER_LINE',
          message: `Order "${selectedOrder.article_no || selectedOrder.id}" (line "${job.order_line_id}") already has Hardware Job ${job.job_number} (${job.product_name}). Enter a distinct Order Line ID to add another product line job.`,
        });
      } else {
        matches.push({
          existingJob: job,
          matchType: 'SAME_ORDER_DIFFERENT_LINE',
          message: `Order "${selectedOrder.article_no || selectedOrder.id}" already has Job ${job.job_number} on line "${job.order_line_id}". Creating an independent job for line "${requestedOrderLineId || targetLineId}" is allowed.`,
        });
      }
      continue;
    }

    const sameArticle =
      Boolean(selectedArticle) &&
      (job.article_no || '').trim().toLowerCase() === selectedArticle;
    const sameOrderLine =
      Boolean(requestedOrderLineId || selectedOrder.quotation_item_id) &&
      (job.order_line_id || '').trim().toLowerCase() === targetLineId;
    const sameCustomerAndProduct =
      Boolean(selectedOrder.customer_id) &&
      job.customer_id === selectedOrder.customer_id &&
      Boolean(selectedProduct) &&
      job.product_name.trim().toLowerCase() === selectedProduct;

    if (sameArticle || sameOrderLine || sameCustomerAndProduct) {
      matches.push({
        existingJob: job,
        matchType: 'SAME_ARTICLE_OR_CUSTOMER_PRODUCT',
        message: `Possible duplicate order line matches existing Job ${job.job_number} (Order ${job.article_no || job.order_id} · ${job.customer_name}).`,
      });
    }
  }
  return matches;
}

export async function createHardwareJobBoundary(params: {
  actor?: ActivityActorUser | null;
  order_id: string;
  order_line_id?: string;
  parent_order_id?: string;
  order_doc_id?: string;
  product_name?: string;
  category?: string;
  sub_category?: string;
  quantity_units?: number;
  customer_name: string;
  selling_price_override?: number | null;
}): Promise<HardwareJob> {
  return createHardwareJobTransaction({
    actor: params.actor || undefined,
    order_id: params.order_id,
    order_line_id: params.order_line_id,
    parent_order_id: params.parent_order_id,
    order_doc_id: params.order_doc_id,
    product_name: params.product_name,
    category: params.category,
    sub_category: params.sub_category,
    quantity_units: params.quantity_units,
    customer_name: params.customer_name,
    selling_price_override: params.selling_price_override,
  });
}

export async function fetchJobLedgerDetailsBoundary(
  jobId: string
): Promise<HardwareLedgerTransaction[]> {
  return fetchJobScopedLedgerEntries(jobId);
}

export type ExtendedDashboardMetrics = HardwareDashboardSummary;

export function computeExtendedDashboardMetricsBoundary(
  items: ReadonlyArray<HardwareItemV2>,
  jobs: ReadonlyArray<HardwareJob>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): ExtendedDashboardMetrics {
  return computeHardwareDashboardSummary(items, jobs, ledgerTxs);
}

export interface PurchaseTrendPoint {
  tx_id: string;
  date: string;
  date_label: string;
  supplier_name: string;
  quantity: number;
  unit_rate_excl_gst: number;
  pct_change_vs_prev: number | null;
}

export interface PriceTrendSeriesBoundaryResult {
  summary: PriceTrendRow;
  points: PurchaseTrendPoint[];
  sixMonthAverageRate: number | null;
  sixMonthVariancePct: number | null;
}

export function computePriceTrendSeriesBoundary(
  item: HardwareItemV2,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): PriceTrendSeriesBoundaryResult {
  const analytics = computeHardwarePriceTrendAnalytics(item, ledgerTxs);
  return {
    summary: analytics.summary,
    points: analytics.points.map((pt) => ({
      ...pt,
      date_label: formatDateShort(pt.date),
    })),
    sixMonthAverageRate: analytics.sixMonthAverageRate,
    sixMonthVariancePct: analytics.sixMonthVariancePct,
  };
}

export {
  composeBrandAndRack,
  computeAllExcelPriceTrendRows,
  computeAllJobsWorkbookSummaries,
  computeItemWorkbookMetrics,
  computePurchaseLedgerRateChanges,
  computeWorkbookLiveSummary,
  formatHardwareActivityNotes,
  getIndianFinancialYearLabel,
  parseBrandAndRack,
  parseHardwareActivityMeta,
  suggestNextIssueSlipNo,
  validateIssueRowCheck,
};
export type {
  ExcelPriceTrendRow,
  ItemWorkbookMetrics,
  JobWorkbookSummary,
  PurchaseLineRateChange,
  WorkbookLiveSummary,
};

export interface DashboardPriceTrendSeriesItem {
  item_id: string;
  item_code: string;
  item_name: string;
  unit: string;
  color: string;
  latest_unit_cost: number;
  pct_change_vs_previous: number | null;
  purchase_count: number;
  points: Array<{ date: string; rate: number }>;
}

const TREND_LINE_COLORS = ['#115e59', '#7c2d12', '#b45309', '#4338ca', '#be123c'];

export function computeDashboardPriceTrendHighlightsBoundary(
  items: ReadonlyArray<HardwareItemV2>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  projection?: HardwareWorkspaceState['priceTrendsProjection']
): {
  series: DashboardPriceTrendSeriesItem[];
  avgChangePct: number | null;
} {
  const itemById = new Map(items.map((i) => [i.id, i]));
  const candidateRows: Array<{
    item_id: string;
    item_code: string;
    item_name: string;
    unit: string;
    latest_unit_cost: number;
    pct_change_vs_previous: number | null;
    purchase_count: number;
    points: Array<{ date: string; rate: number }>;
  }> = [];

  if (projection && projection.summaries.length > 0) {
    for (const s of projection.summaries) {
      if (s.purchase_count <= 0) continue;
      const item = itemById.get(s.item_id);
      const pts = (projection.pointsByItemId[s.item_id] || []).map((p) => ({
        date: p.transaction_date,
        rate: p.unit_rate_excl_gst,
      }));
      candidateRows.push({
        item_id: s.item_id,
        item_code: item?.item_code || s.item_id,
        item_name: s.item_name,
        unit: s.unit || item?.unit || 'pcs',
        latest_unit_cost: s.latest_unit_cost,
        pct_change_vs_previous: s.pct_change_vs_previous,
        purchase_count: s.purchase_count,
        points: pts.length > 0 ? pts : [{ date: item?.latest_purchase_date || todayISTDateString(), rate: s.latest_unit_cost }],
      });
    }
  } else {
    const excelRows = computeAllExcelPriceTrendRows(items, ledgerTxs);
    for (const r of excelRows) {
      if (r.purchase_count <= 0) continue;
      const item = itemById.get(r.item_id);
      const analytics = item ? computeHardwarePriceTrendAnalytics(item, ledgerTxs) : null;
      const pts = (analytics?.points || []).map((p) => ({
        date: p.date,
        rate: p.unit_rate_excl_gst,
      }));
      if (pts.length === 0 && r.latest_unit_cost > 0) {
        if (r.first_known_rate && r.first_known_rate !== r.latest_unit_cost) {
          pts.push({ date: r.latest_purchase_date || todayISTDateString(), rate: r.first_known_rate });
        }
        pts.push({ date: r.latest_purchase_date || todayISTDateString(), rate: r.latest_unit_cost });
      }
      candidateRows.push({
        item_id: r.item_id,
        item_code: r.item_code || r.item_id,
        item_name: r.item_name,
        unit: r.unit,
        latest_unit_cost: r.latest_unit_cost,
        pct_change_vs_previous: r.pct_change_vs_previous,
        purchase_count: r.purchase_count,
        points: pts,
      });
    }
  }

  candidateRows.sort((a, b) => {
    const absA = Math.abs(a.pct_change_vs_previous ?? -1);
    const absB = Math.abs(b.pct_change_vs_previous ?? -1);
    if (absB !== absA) return absB - absA;
    return b.purchase_count - a.purchase_count;
  });

  const series: DashboardPriceTrendSeriesItem[] = candidateRows.slice(0, 5).map((row, idx) => ({
    ...row,
    color: TREND_LINE_COLORS[idx % TREND_LINE_COLORS.length],
  }));

  const pcts = candidateRows
    .map((r) => r.pct_change_vs_previous)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgChangePct =
    pcts.length > 0 ? roundRate(pcts.reduce((s, v) => s + v, 0) / pcts.length) : null;

  return { series, avgChangePct };
}

export async function exportHardwarePriceTrendsReportBoundary(params: {
  item: HardwareItemV2;
  points: ReadonlyArray<PurchaseTrendPoint>;
  summary: PriceTrendRow;
  format: 'csv' | 'json';
}): Promise<void> {
  const ctx = await resolveVerifiedHardwareActorContext(db);
  assertHardwareCapability(ctx, 'reports.export', 'export Hardware Purchase Price Trends report');

  const safeCode = (params.item.item_code || params.item.id).replace(/[^a-zA-Z0-9_-]/g, '_');
  let mime = 'text/csv;charset=utf-8';
  let filename = `hardware_price_trends_${safeCode}_${todayISTDateString()}.csv`;
  let content = '';

  if (params.format === 'json') {
    mime = 'application/json;charset=utf-8';
    filename = `hardware_price_trends_${safeCode}_${todayISTDateString()}.json`;
    content = JSON.stringify(
      {
        exported_at: new Date().toISOString(),
        item_id: params.item.id,
        item_code: params.item.item_code || params.item.id,
        item_name: params.item.name,
        unit: params.item.unit,
        summary: params.summary,
        points: params.points,
      },
      null,
      2
    );
  } else {
    const header = ['Date', 'Supplier', 'Qty', 'Unit', 'Unit Rate (Excl. GST)', 'Change vs Prev (%)'].join(',');
    const rows = params.points.map((p) =>
      [
        `"${p.date}"`,
        `"${String(p.supplier_name || '').replace(/"/g, '""')}"`,
        p.quantity,
        `"${params.item.unit}"`,
        p.unit_rate_excl_gst,
        p.pct_change_vs_prev === null ? 'Base' : p.pct_change_vs_prev.toFixed(2),
      ].join(',')
    );
    content = [header, ...rows].join('\n');
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  await recordClientTelemetryActivity({
    actor: ctx.actor,
    module: 'mrp',
    action: 'EXPORT',
    entityType: 'hardware_price_trends_report',
    entityId: params.item.id,
    entityLabel: `${params.item.item_code || params.item.id} · ${params.item.name}`,
    summary: `Exported Hardware Price Trends (${params.format.toUpperCase()}) for ${params.item.name}`,
    metadata: {
      format: params.format,
      pointsCount: params.points.length,
    },
    firestore: db,
    authOverride: ctx.session,
  });
}

// ==========================================
// HARDWARE STAFF & INDEPENDENT PERMISSION DIRECTORY
// ==========================================

export interface HardwareStaffMemberRecord {
  id: string;
  staff_code?: string;
  name: string;
  designation: string;
  phone?: string;
  source: 'app_user' | 'workshop_directory';
  has_login_account: boolean;
  linked_user_id?: string;
  is_super_admin_protected?: boolean;
  is_active: boolean;
  notes?: string;
  permission_profile?: HardwareUserPermissionProfile | null;
  hardware_permissions: string[];
  last_hardware_activity_at?: string;
  last_hardware_activity_label?: string;
}

export function deriveHardwareStaffDirectory(
  linkedUsers: ReadonlyArray<HardwareLinkedUserDirectoryProjection>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  workshopStaff: ReadonlyArray<HardwareStaffMember> = [],
  permissionProfiles: ReadonlyArray<HardwareUserPermissionProfile> = [],
  staffPickers: ReadonlyArray<HardwareStaffPickerProjection> = []
): HardwareStaffMemberRecord[] {
  const latestActivityByStaffKey = new Map<string, HardwareLedgerTransaction>();

  for (const tx of ledgerTxs) {
    const keys = [tx.created_by, tx.staff_id, tx.staff_name?.toLowerCase()].filter(Boolean) as string[];
    for (const k of keys) {
      const existing = latestActivityByStaffKey.get(k);
      if (!existing || (tx.created_at || '') > (existing.created_at || '')) {
        latestActivityByStaffKey.set(k, tx);
      }
    }
  }

  const userById = new Map<string, HardwareLinkedUserDirectoryProjection>();
  for (const u of linkedUsers) userById.set(u.id, u);

  const profileByUserId = new Map<string, HardwareUserPermissionProfile>();
  for (const p of permissionProfiles) {
    profileByUserId.set(p.user_id || p.id, p);
  }

  const records: HardwareStaffMemberRecord[] = [];
  const linkedUserIds = new Set<string>();

  if (workshopStaff.length > 0) {
    for (const s of workshopStaff) {
      const linkedUser = s.linked_user_id ? userById.get(s.linked_user_id) : undefined;
      const permProfile = s.linked_user_id ? profileByUserId.get(s.linked_user_id) || null : null;
      if (s.linked_user_id) linkedUserIds.add(s.linked_user_id);

      const lastTx =
        latestActivityByStaffKey.get(s.id) ||
        (s.linked_user_id ? latestActivityByStaffKey.get(s.linked_user_id) : undefined) ||
        latestActivityByStaffKey.get(s.name.toLowerCase());

      const permSummary = s.linked_user_id
        ? formatHardwareCapabilitiesSummary(
            permProfile?.status === 'ACTIVE' ? permProfile.permissions : null,
            Boolean(linkedUser?.is_super_admin_protected)
          )
        : ['Recipient on Issues & Returns (Non-Login Workshop Staff)'];

      records.push({
        id: s.id,
        staff_code: s.staff_code,
        name: s.name,
        designation: s.designation,
        phone: s.phone,
        source: 'workshop_directory',
        has_login_account: Boolean(s.has_login_account || s.linked_user_id),
        linked_user_id: s.linked_user_id,
        is_super_admin_protected: Boolean(linkedUser?.is_super_admin_protected),
        is_active: s.is_active !== false,
        notes: s.notes,
        permission_profile: permProfile,
        hardware_permissions: permSummary,
        last_hardware_activity_at: lastTx?.created_at,
        last_hardware_activity_label: lastTx
          ? `${formatDateTimeShort(lastTx.created_at)} · ${lastTx.tx_type}`
          : undefined,
      });
    }
  } else {
    for (const picker of staffPickers) {
      records.push({
        id: picker.id,
        staff_code: picker.staff_code,
        name: picker.name,
        designation: picker.designation,
        source: 'workshop_directory',
        has_login_account: false,
        is_active: true,
        hardware_permissions: ['Recipient on Issues & Returns'],
      });
    }
  }

  for (const u of linkedUsers) {
    if (linkedUserIds.has(u.id)) continue;
    const permProfile = profileByUserId.get(u.id) || null;
    const lastTx =
      latestActivityByStaffKey.get(u.id) ||
      latestActivityByStaffKey.get(u.name.toLowerCase());

    records.push({
      id: u.id,
      name: u.name,
      designation: u.is_super_admin_protected ? 'Super Admin (Verified)' : 'OrderFlow Staff User',
      source: 'app_user',
      has_login_account: true,
      linked_user_id: u.id,
      is_super_admin_protected: u.is_super_admin_protected,
      is_active: u.is_active,
      permission_profile: permProfile,
      hardware_permissions: formatHardwareCapabilitiesSummary(
        permProfile?.status === 'ACTIVE' ? permProfile.permissions : null,
        u.is_super_admin_protected
      ),
      last_hardware_activity_at: lastTx?.created_at,
      last_hardware_activity_label: lastTx
        ? `${formatDateTimeShort(lastTx.created_at)} · ${lastTx.tx_type}`
        : undefined,
    });
  }

  return records.sort((a, b) => a.name.localeCompare(b.name));
}

export async function upsertHardwareStaffBoundary(params: {
  actor?: ActivityActorUser | null;
  id?: string;
  staff_code: string;
  name: string;
  designation: string;
  phone?: string;
  email?: string;
  linked_user_id?: string;
  is_active?: boolean;
  notes?: string;
}): Promise<HardwareStaffMember> {
  return upsertHardwareStaffTransaction({
    actor: params.actor || undefined,
    id: params.id,
    staff_code: params.staff_code,
    name: params.name,
    designation: params.designation,
    phone: params.phone,
    email: params.email,
    linked_user_id: params.linked_user_id,
    is_active: params.is_active,
    notes: params.notes,
  });
}

export async function upsertHardwarePermissionsBoundary(params: {
  target_user_id: string;
  permissions: HardwarePermissionsMap;
  preset?: HardwarePermissionPreset;
  reason: string;
}): Promise<{
  profile: HardwareUserPermissionProfile;
  log: HardwarePermissionLog;
}> {
  return upsertHardwareUserPermissionsTransaction({
    target_user_id: params.target_user_id,
    permissions: params.permissions,
    preset: params.preset,
    reason: params.reason,
  });
}

export async function fetchPermissionAuditLogsBoundary(
  targetUserId?: string,
  limitCount = 50
): Promise<HardwarePermissionLog[]> {
  return fetchHardwarePermissionLogs(targetUserId, limitCount);
}

// ==========================================
// LEAST-PRIVILEGE LIVE WORKSPACE SUBSCRIPTIONS
// ==========================================

export interface HardwareWorkspaceState {
  items: HardwareItemV2[];
  suppliers: HardwareSupplier[];
  supplierPickers: HardwareSupplierPickerProjection[];
  ledger: HardwareLedgerTransaction[];
  purchaseLedger: HardwareLedgerTransaction[];
  issueLedger: HardwareLedgerTransaction[];
  returnLedger: HardwareLedgerTransaction[];
  adjustmentLedger: HardwareLedgerTransaction[];
  allocations: HardwareIssueAllocation[];
  jobs: HardwareJob[];
  jobPickers: HardwareJobPickerProjection[];
  staff: HardwareStaffMember[];
  staffPickers: HardwareStaffPickerProjection[];
  linkedUsers: HardwareLinkedUserDirectoryProjection[];
  permissionProfiles: HardwareUserPermissionProfile[];
  permissionLogs: HardwarePermissionLog[];
  dashboardProjection: HardwareDashboardProjection | null;
  priceTrendsProjection: {
    summaries: HardwarePriceTrendSummaryProjection[];
    pointsByItemId: Record<string, HardwarePriceTrendPointProjection[]>;
  } | null;
  loading: boolean;
  collectionErrors: Partial<
    Record<
      | 'items'
      | 'suppliers'
      | 'ledger'
      | 'purchaseLedger'
      | 'issueLedger'
      | 'returnLedger'
      | 'adjustmentLedger'
      | 'allocations'
      | 'jobs'
      | 'staff'
      | 'linkedUsers'
      | 'permissionProfiles'
      | 'permissionLogs'
      | 'dashboard'
      | 'priceTrends',
      string
    >
  >;
}

export function createEmptyHardwareWorkspaceState(loading = true): HardwareWorkspaceState {
  return {
    items: [],
    suppliers: [],
    supplierPickers: [],
    ledger: [],
    purchaseLedger: [],
    issueLedger: [],
    returnLedger: [],
    adjustmentLedger: [],
    allocations: [],
    jobs: [],
    jobPickers: [],
    staff: [],
    staffPickers: [],
    linkedUsers: [],
    permissionProfiles: [],
    permissionLogs: [],
    dashboardProjection: null,
    priceTrendsProjection: null,
    loading,
    collectionErrors: {},
  };
}

export interface SubscribeHardwareWorkspaceOptions {
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  permissionsLoaded?: boolean;
  customerLookup?: ReadonlyArray<Customer>;
}

export function subscribeHardwareWorkspace(
  options: SubscribeHardwareWorkspaceOptions,
  onUpdate: (updater: (prev: HardwareWorkspaceState) => HardwareWorkspaceState) => void
): () => void {
  const {
    permissions = createEmptyHardwarePermissions(),
    isSuperAdmin = false,
    permissionsLoaded = true,
    customerLookup = [],
  } = options;

  if (!permissionsLoaded) {
    onUpdate(() => createEmptyHardwareWorkspaceState(true));
    return () => {};
  }

  if (!isSuperAdmin && !hasAnyHardwareViewCapability(permissions)) {
    onUpdate(() => createEmptyHardwareWorkspaceState(false));
    return () => {};
  }

  let active = true;
  const unsubs: Unsubscribe[] = [];

  const allow = (key: keyof HardwarePermissionsMap) =>
    isSuperAdmin || hasHardwareCapability(permissions, key);
  const allowAny = (keys: ReadonlyArray<keyof HardwarePermissionsMap>) =>
    isSuperAdmin || hasAnyHardwareCapability(permissions, keys);

  const canSeeFinancials = canViewHardwareFinancials(permissions, isSuperAdmin);
  const canSubscribeFullLedger = allow('ledger.view');
  const shouldRefreshDashboard = allow('dashboard.view');
  const shouldRefreshPriceTrends = allow('reports.view');

  let dashboardTimer: ReturnType<typeof setTimeout> | null = null;
  let trendsTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleDashboardRefresh = () => {
    if (!shouldRefreshDashboard || !active) return;
    if (dashboardTimer) clearTimeout(dashboardTimer);
    dashboardTimer = setTimeout(() => {
      if (!active) return;
      void fetchHardwareDashboardProjection(db)
        .then((proj) => {
          if (!active) return;
          onUpdate((prev) => {
            const nextErrors = { ...prev.collectionErrors };
            delete nextErrors.dashboard;
            return {
              ...prev,
              dashboardProjection: proj,
              loading: false,
              collectionErrors: nextErrors,
            };
          });
        })
        .catch((err) => {
          if (!active) return;
          onUpdate((prev) => ({
            ...prev,
            loading: false,
            collectionErrors: {
              ...prev.collectionErrors,
              dashboard: parseFriendlyHardwareError(err),
            },
          }));
        });
    }, 80);
  };

  const scheduleTrendsRefresh = () => {
    if (!shouldRefreshPriceTrends || !active) return;
    if (trendsTimer) clearTimeout(trendsTimer);
    trendsTimer = setTimeout(() => {
      if (!active) return;
      void fetchHardwarePriceTrendsReportProjection(db)
        .then((proj) => {
          if (!active) return;
          onUpdate((prev) => {
            const nextErrors = { ...prev.collectionErrors };
            delete nextErrors.priceTrends;
            return {
              ...prev,
              priceTrendsProjection: proj,
              loading: false,
              collectionErrors: nextErrors,
            };
          });
        })
        .catch((err) => {
          if (!active) return;
          onUpdate((prev) => ({
            ...prev,
            loading: false,
            collectionErrors: {
              ...prev.collectionErrors,
              priceTrends: parseFriendlyHardwareError(err),
            },
          }));
        });
    }, 80);
  };

  const attachCollection = (
    key: keyof HardwareWorkspaceState['collectionErrors'],
    collectionName: string,
    q: ReturnType<typeof query> | ReturnType<typeof collection>,
    mapDocs: (rawDocs: Array<{ id: string; data: Record<string, unknown> }>) => void
  ) => {
    const unsub = onSnapshot(
      q,
      (snap) => {
        if (!active) return;
        const mapped = snap.docs.map((d) => ({
          id: d.id,
          data: d.data() as Record<string, unknown>,
        }));
        mapDocs(mapped);
      },
      (err) => {
        if (!active) return;
        const info = handleFirestoreError(err, OperationType.LIST, collectionName);
        onUpdate((prev) => ({
          ...prev,
          loading: false,
          collectionErrors: {
            ...prev.collectionErrors,
            [key]: info.error,
          },
        }));
      }
    );
    unsubs.push(unsub);
  };

  // 1. Hardware Items (requires explicit item/ops/report/ledger capability; dashboard-only uses server projection)
  if (
    allowAny([
      'items.view',
      'purchases.view',
      'issues.view',
      'returns.view',
      'jobs.view',
      'reports.view',
      'ledger.view',
    ])
  ) {
    attachCollection('items', HARDWARE_COLLECTIONS.items, collection(db, HARDWARE_COLLECTIONS.items), (docs) => {
      const items = docs
        .map((d) => {
          const normalized = normalizeHardwareItemForUI({ ...(d.data as unknown as HardwareItem), id: d.id });
          if (!canSeeFinancials && !allow('items.manage') && !allow('issues.create')) {
            return {
              ...normalized,
              unit_cost: 0,
              avg_unit_cost: 0,
              stock_value: 0,
              latest_unit_cost: 0,
              first_purchase_rate: null,
              previous_purchase_rate: null,
            };
          }
          return normalized;
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      onUpdate((prev) => {
        const nextErrors = { ...prev.collectionErrors };
        delete nextErrors.items;
        return { ...prev, items, loading: false, collectionErrors: nextErrors };
      });
      scheduleDashboardRefresh();
      scheduleTrendsRefresh();
    });
  }

  // 2. Suppliers (full records only for suppliers.view; minimal pickers for purchases.create / items.manage)
  if (allowAny(['suppliers.view', 'purchases.view', 'items.manage'])) {
    const fullSupplierView = allow('suppliers.view');
    attachCollection(
      'suppliers',
      HARDWARE_COLLECTIONS.suppliers,
      collection(db, HARDWARE_COLLECTIONS.suppliers),
      (docs) => {
        const supplierPickers: HardwareSupplierPickerProjection[] = docs
          .map((d) => ({
            id: d.id,
            name: String(d.data.name || ''),
            gst_number: d.data.gst_number ? String(d.data.gst_number) : undefined,
            is_active: d.data.is_active !== false,
          }))
          .sort((a, b) => a.name.localeCompare(b.name));

        const suppliers = fullSupplierView
          ? docs
              .map((d) => ({ ...(d.data as unknown as HardwareSupplier), id: d.id }))
              .sort((a, b) => a.name.localeCompare(b.name))
          : [];

        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.suppliers;
          return { ...prev, suppliers, supplierPickers, loading: false, collectionErrors: nextErrors };
        });
      }
    );
  }

  // 3. Stock Ledger: Full collection STRICTLY requires ledger.view
  if (canSubscribeFullLedger) {
    attachCollection(
      'ledger',
      HARDWARE_COLLECTIONS.ledger,
      query(collection(db, HARDWARE_COLLECTIONS.ledger), orderBy('created_at', 'desc')),
      (docs) => {
        const ledger = docs
          .map((d) => ({ ...(d.data as unknown as HardwareLedgerTransaction), id: d.id }))
          .sort((a, b) => {
            const dateCmp = String(b.created_at || '').localeCompare(String(a.created_at || ''));
            if (dateCmp !== 0) return dateCmp;
            return (b.ledger_sequence || 0) - (a.ledger_sequence || 0);
          });
        const purchaseLedger = ledger.filter(
          (t) => t.tx_type === 'PURCHASE' || (t.tx_type === 'REVERSAL' && t.reversed_tx_type === 'PURCHASE')
        );
        const issueLedger = ledger.filter(
          (t) => t.tx_type === 'ISSUE' || (t.tx_type === 'REVERSAL' && t.reversed_tx_type === 'ISSUE')
        );
        const returnLedger = ledger.filter(
          (t) => t.tx_type === 'RETURN' || (t.tx_type === 'REVERSAL' && t.reversed_tx_type === 'RETURN')
        );
        const adjustmentLedger = ledger.filter(
          (t) => t.tx_type === 'ADJUSTMENT' || (t.tx_type === 'REVERSAL' && t.reversed_tx_type === 'ADJUSTMENT')
        );

        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.ledger;
          return {
            ...prev,
            ledger,
            purchaseLedger,
            issueLedger,
            returnLedger,
            adjustmentLedger,
            loading: false,
            collectionErrors: nextErrors,
          };
        });
        scheduleDashboardRefresh();
        scheduleTrendsRefresh();
      }
    );
  } else {
    const attachScopedLedgerPair = (
      stateField: 'purchaseLedger' | 'issueLedger' | 'returnLedger',
      targetType: 'PURCHASE' | 'ISSUE' | 'RETURN',
      limitCount: number,
      afterEmit?: () => void
    ) => {
      let directRows: HardwareLedgerTransaction[] = [];
      let reversalRows: HardwareLedgerTransaction[] = [];
      const emitMerged = () => {
        const byId = new Map<string, HardwareLedgerTransaction>();
        for (const r of directRows) byId.set(r.id, r);
        for (const r of reversalRows) byId.set(r.id, r);
        const merged = Array.from(byId.values())
          .sort((a, b) => {
            const dateCmp = String(b.created_at || '').localeCompare(String(a.created_at || ''));
            if (dateCmp !== 0) return dateCmp;
            return (b.ledger_sequence || 0) - (a.ledger_sequence || 0);
          })
          .slice(0, limitCount);
        onUpdate((prev) => ({
          ...prev,
          [stateField]: merged,
          loading: false,
        }));
        afterEmit?.();
      };

      attachCollection(
        stateField,
        HARDWARE_COLLECTIONS.ledger,
        query(
          collection(db, HARDWARE_COLLECTIONS.ledger),
          where('tx_type', '==', targetType),
          orderBy('created_at', 'desc'),
          limit(limitCount)
        ),
        (docs) => {
          directRows = docs.map((d) => ({
            ...(d.data as unknown as HardwareLedgerTransaction),
            id: d.id,
          }));
          emitMerged();
        }
      );

      attachCollection(
        stateField,
        HARDWARE_COLLECTIONS.ledger,
        query(
          collection(db, HARDWARE_COLLECTIONS.ledger),
          where('tx_type', '==', 'REVERSAL'),
          where('reversed_tx_type', '==', targetType),
          orderBy('created_at', 'desc'),
          limit(limitCount)
        ),
        (docs) => {
          reversalRows = docs.map((d) => ({
            ...(d.data as unknown as HardwareLedgerTransaction),
            id: d.id,
          }));
          emitMerged();
        }
      );
    };

    // Scoped tx_type queries ONLY — never broad unrestricted ledger scan
    if (allowAny(['purchases.view', 'reports.view'])) {
      attachScopedLedgerPair('purchaseLedger', 'PURCHASE', 500, scheduleTrendsRefresh);
    }

    if (allow('issues.view')) {
      attachScopedLedgerPair('issueLedger', 'ISSUE', 300);
    }

    if (allow('returns.view')) {
      attachScopedLedgerPair('returnLedger', 'RETURN', 300);
    }
  }

  // 4. Allocations (Issues & Returns only)
  if (allowAny(['returns.view', 'issues.view'])) {
    attachCollection(
      'allocations',
      HARDWARE_COLLECTIONS.allocations,
      collection(db, HARDWARE_COLLECTIONS.allocations),
      (docs) => {
        const allocations = docs
          .map((d) => ({ ...(d.data as unknown as HardwareIssueAllocation), id: d.id }))
          .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.allocations;
          return { ...prev, allocations, loading: false, collectionErrors: nextErrors };
        });
      }
    );
  }

  // 5. Jobs (Full jobs only when jobs.view; minimal jobPickers for issues/returns; dashboard-only uses server projection)
  if (allowAny(['jobs.view', 'issues.view', 'returns.view'])) {
    const canViewJobDetails = allow('jobs.view');
    attachCollection('jobs', HARDWARE_COLLECTIONS.jobs, collection(db, HARDWARE_COLLECTIONS.jobs), (docs) => {
      const rawJobs = docs.map((d) => {
        const raw = { ...(d.data as unknown as HardwareJob), id: d.id };
        if (!raw.customer_name && raw.customer_id && customerLookup.length > 0) {
          const match = customerLookup.find((c) => c.id === raw.customer_id);
          if (match) raw.customer_name = match.name;
        }
        return raw;
      });

      const jobPickers: HardwareJobPickerProjection[] = rawJobs
        .map((j) => ({
          id: j.id,
          job_number: j.job_number,
          order_id: j.order_id,
          article_no: j.article_no,
          product_name: j.product_name,
          status: j.status,
        }))
        .sort((a, b) => String(b.job_number || '').localeCompare(String(a.job_number || '')));

      const jobs = canViewJobDetails
        ? rawJobs.sort((a, b) => String(b.job_number || '').localeCompare(String(a.job_number || '')))
        : [];

      onUpdate((prev) => {
        const nextErrors = { ...prev.collectionErrors };
        delete nextErrors.jobs;
        return { ...prev, jobs, jobPickers, loading: false, collectionErrors: nextErrors };
      });
      scheduleDashboardRefresh();
    });
  }

  // 6. Workshop Staff (Full staff only when staff.view || permissions.manage; pickers for issues/returns)
  if (allowAny(['staff.view', 'staff.manage', 'permissions.manage', 'issues.view', 'returns.view'])) {
    const fullStaffView = allowAny(['staff.view', 'staff.manage', 'permissions.manage']);
    attachCollection('staff', HARDWARE_COLLECTIONS.staff, collection(db, HARDWARE_COLLECTIONS.staff), (docs) => {
      const staffPickers: HardwareStaffPickerProjection[] = docs
        .filter((d) => d.data.is_active !== false)
        .map((d) => ({
          id: d.id,
          staff_code: d.data.staff_code ? String(d.data.staff_code) : undefined,
          name: String(d.data.name || ''),
          designation: String(d.data.designation || 'Workshop Staff'),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const staff = fullStaffView
        ? docs
            .map((d) => ({ ...(d.data as unknown as HardwareStaffMember), id: d.id }))
            .sort((a, b) => a.name.localeCompare(b.name))
        : [];

      onUpdate((prev) => {
        const nextErrors = { ...prev.collectionErrors };
        delete nextErrors.staff;
        return { ...prev, staff, staffPickers, loading: false, collectionErrors: nextErrors };
      });
    });
  }

  // 7. Linked Users Directory (Stripped PII projection — ONLY for permissions.manage or staff.manage)
  if (allowAny(['permissions.manage', 'staff.manage'])) {
    void listHardwareLinkedUsersDirectory(db)
      .then((linkedUsers) => {
        if (!active) return;
        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.linkedUsers;
          return { ...prev, linkedUsers, loading: false, collectionErrors: nextErrors };
        });
      })
      .catch((err) => {
        if (!active) return;
        onUpdate((prev) => ({
          ...prev,
          loading: false,
          collectionErrors: {
            ...prev.collectionErrors,
            linkedUsers: parseFriendlyHardwareError(err),
          },
        }));
      });
  }

  // 8. Permission Profiles & Audit Logs (ONLY for permissions.manage)
  if (allow('permissions.manage')) {
    const unsubProfiles = subscribeHardwarePermissionProfiles(
      (permissionProfiles) => {
        if (!active) return;
        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.permissionProfiles;
          return { ...prev, permissionProfiles, loading: false, collectionErrors: nextErrors };
        });
      },
      (err) => {
        if (!active) return;
        onUpdate((prev) => ({
          ...prev,
          loading: false,
          collectionErrors: {
            ...prev.collectionErrors,
            permissionProfiles: parseFriendlyHardwareError(err),
          },
        }));
      },
      db
    );
    unsubs.push(unsubProfiles);

    const unsubLogs = subscribeHardwarePermissionLogs(
      (permissionLogs) => {
        if (!active) return;
        onUpdate((prev) => {
          const nextErrors = { ...prev.collectionErrors };
          delete nextErrors.permissionLogs;
          return { ...prev, permissionLogs, loading: false, collectionErrors: nextErrors };
        });
      },
      undefined,
      60,
      (err) => {
        if (!active) return;
        onUpdate((prev) => ({
          ...prev,
          loading: false,
          collectionErrors: {
            ...prev.collectionErrors,
            permissionLogs: parseFriendlyHardwareError(err),
          },
        }));
      },
      db
    );
    unsubs.push(unsubLogs);
  }

  scheduleDashboardRefresh();
  scheduleTrendsRefresh();

  // Safety fallback if no listeners attached (e.g., dashboard-only fetch)
  if (unsubs.length === 0) {
    onUpdate((prev) => ({ ...prev, loading: false }));
  }

  return () => {
    active = false;
    if (dashboardTimer) clearTimeout(dashboardTimer);
    if (trendsTimer) clearTimeout(trendsTimer);
    unsubs.forEach((u) => u());
  };
}
