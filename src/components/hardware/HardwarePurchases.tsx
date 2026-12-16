/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  Eye,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import { reverseLedgerTransaction } from '../../db/hardwareService';
import { hasAllHardwareCapabilities, hasHardwareCapability } from '../hardwarePermissions';
import { computePurchaseLineValuation } from '../hardwareAccounting';
import { HardwareLedgerTransaction, HardwarePermissionsMap } from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  PaginationFooter,
} from './HardwareUICommon';
import {
  buildReversedTxIdMap,
  computePurchaseLedgerRateChanges,
  formatDateShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  GroupedPurchaseInvoice,
  groupPurchaseLedgerInvoices,
  HardwareWorkspaceState,
  MultiLinePurchaseLineDraft,
  parseFriendlyHardwareError,
  recordMultiLinePurchaseInvoiceBoundary,
  reversePurchaseInvoiceBatchBoundary,
  todayISTDateString,
} from './hardwareUIServiceBoundary';

interface HardwarePurchasesProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

const emptyLineDraft = (): MultiLinePurchaseLineDraft => ({
  item_id: '',
  quantity: 1,
  unit_rate_excl_gst: 0,
  gst_percent: 18,
  notes: '',
});

export default function HardwarePurchases({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwarePurchasesProps) {
  const canCreatePurchase = isSuperAdmin || hasHardwareCapability(permissions, 'purchases.create');
  const canReversePurchase =
    isSuperAdmin ||
    hasAllHardwareCapabilities(permissions, ['purchases.reverse', 'reversals.execute']);

  const [viewMode, setViewMode] = useState<'invoices' | 'lines'>('invoices');
  const [search, setSearch] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'Posted' | 'Partially Reversed' | 'Reversed'>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Record Purchase Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [invoiceNo, setInvoiceNo] = useState('');
  const [purchaseDate, setPurchaseDate] = useState(todayISTDateString());
  const [supplierId, setSupplierId] = useState('');
  const [supplierNameManual, setSupplierNameManual] = useState('');
  const [invoiceNotes, setInvoiceNotes] = useState('');
  const [lines, setLines] = useState<MultiLinePurchaseLineDraft[]>([emptyLineDraft()]);

  // View Invoice Modal
  const [viewInvoice, setViewInvoice] = useState<GroupedPurchaseInvoice | null>(null);

  // Reverse Line or Invoice Batch Modal
  const [reverseTarget, setReverseTarget] = useState<HardwareLedgerTransaction | null>(null);
  const [reverseInvoiceTarget, setReverseInvoiceTarget] = useState<GroupedPurchaseInvoice | null>(null);
  const [reversalReason, setReversalReason] = useState('');

  const scopedPurchaseLedger = useMemo(
    () => (workspace.purchaseLedger.length > 0 ? workspace.purchaseLedger : workspace.ledger),
    [workspace.purchaseLedger, workspace.ledger]
  );

  const reversedMap = useMemo(
    () => buildReversedTxIdMap(scopedPurchaseLedger),
    [scopedPurchaseLedger]
  );

  const invoices = useMemo(
    () => groupPurchaseLedgerInvoices(scopedPurchaseLedger, reversedMap),
    [scopedPurchaseLedger, reversedMap]
  );

  const rateChangeByTxId = useMemo(
    () => computePurchaseLedgerRateChanges(scopedPurchaseLedger),
    [scopedPurchaseLedger]
  );

  const activeItems = useMemo(
    () => workspace.items.filter((i) => !i.is_archived),
    [workspace.items]
  );

  const supplierPickers = useMemo(
    () =>
      workspace.supplierPickers.length > 0
        ? workspace.supplierPickers
        : workspace.suppliers.map((s) => ({
            id: s.id,
            name: s.name,
            gst_number: s.gst_number,
            is_active: s.is_active,
          })),
    [workspace.supplierPickers, workspace.suppliers]
  );

  const supplierOptions = useMemo(() => {
    const names = new Set<string>();
    for (const s of supplierPickers) {
      if (s.name) names.add(s.name);
    }
    for (const inv of invoices) {
      if (inv.supplier_name) names.add(inv.supplier_name);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [supplierPickers, invoices]);

  const filteredInvoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return invoices.filter((inv) => {
      if (supplierFilter !== 'ALL' && inv.supplier_name !== supplierFilter) return false;
      if (statusFilter !== 'ALL' && inv.status !== statusFilter) return false;
      if (q) {
        const lineNames = inv.lines.map((l) => l.item_name).join(' ');
        const hay = `${inv.invoice_no} ${inv.supplier_name} ${lineNames}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [invoices, supplierFilter, statusFilter, search]);

  const paginatedInvoices = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredInvoices.slice(start, start + pageSize);
  }, [filteredInvoices, page, pageSize]);

  const filteredPurchaseLines = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scopedPurchaseLedger
      .filter((tx) => tx.tx_type === 'PURCHASE')
      .filter((tx) => {
        const supName = tx.supplier_name || 'Direct / Unlisted Supplier';
        if (supplierFilter !== 'ALL' && supName !== supplierFilter) return false;
        const isRev = reversedMap.has(tx.id);
        if (statusFilter === 'Posted' && isRev) return false;
        if (statusFilter === 'Reversed' && !isRev) return false;
        if (q) {
          const hay = `${tx.invoice_no || ''} ${supName} ${tx.item_code || ''} ${tx.item_name}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }, [scopedPurchaseLedger, supplierFilter, statusFilter, search, reversedMap]);

  const paginatedPurchaseLines = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredPurchaseLines.slice(start, start + pageSize);
  }, [filteredPurchaseLines, page, pageSize]);

  const draftTotals = useMemo(() => {
    let taxable = 0;
    let gst = 0;
    let total = 0;
    const perLine = lines.map((line) => {
      try {
        if (!line.item_id || Number(line.quantity) <= 0 || Number(line.unit_rate_excl_gst) < 0) {
          return null;
        }
        const v = computePurchaseLineValuation({
          quantity: Number(line.quantity),
          unitRateExclGst: Number(line.unit_rate_excl_gst),
          gstPercent: Number(line.gst_percent || 0),
        });
        taxable += v.total_cost_excl_gst;
        gst += v.gst_amount;
        total += v.total_incl_gst;
        return v;
      } catch {
        return null;
      }
    });
    return { perLine, taxable, gst, total };
  }, [lines]);

  const handleRecordPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canCreatePurchase) return;
    setSubmitting(true);
    try {
      const selectedSup = supplierPickers.find((s) => s.id === supplierId);
      const result = await recordMultiLinePurchaseInvoiceBoundary({
        actor,
        transaction_date: purchaseDate,
        supplier_id: selectedSup?.id,
        supplier_name: selectedSup?.name || supplierNameManual.trim() || undefined,
        invoice_no: invoiceNo.trim() || undefined,
        notes: invoiceNotes.trim() || undefined,
        lines,
      });

      if (result.failedLines.length === 0) {
        onFeedback({
          type: 'success',
          message: `Recorded ${result.postedTxIds.length} purchase line${result.postedTxIds.length === 1 ? '' : 's'} (WMA updated excl. GST).`,
        });
        setCreateOpen(false);
        setInvoiceNo('');
        setInvoiceNotes('');
        setSupplierId('');
        setSupplierNameManual('');
        setLines([emptyLineDraft()]);
      } else {
        onFeedback({
          type: 'warning',
          message: `Posted ${result.postedTxIds.length} line(s); ${result.failedLines.length} failed: ${result.failedLines
            .map((f) => f.error)
            .join('; ')}`,
        });
      }
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleReverseTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canReversePurchase || (!reverseTarget && !reverseInvoiceTarget)) return;
    setSubmitting(true);
    try {
      if (reverseInvoiceTarget?.invoice_batch_id) {
        const res = await reversePurchaseInvoiceBatchBoundary({
          actor,
          batch_id: reverseInvoiceTarget.invoice_batch_id,
          reversal_reason: reversalReason,
        });
        onFeedback({
          type: 'success',
          message: `Reversed purchase invoice ${reverseInvoiceTarget.invoice_no} (${res.reversalTxs.length} lines atomically reversed).`,
        });
        setReverseInvoiceTarget(null);
        setReversalReason('');
      } else if (reverseTarget) {
        const res = await reverseLedgerTransaction({
          actor,
          original_tx_id: reverseTarget.id,
          reversal_reason: reversalReason,
        });
        onFeedback({
          type: 'success',
          message: `Reversed purchase ${reverseTarget.id} (${reverseTarget.item_name}). Reversal Tx: ${res.reversalTx.id}.`,
        });
        setReverseTarget(null);
        setReversalReason('');
      }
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
              placeholder="Search invoice # or supplier..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-[#7c2d12]"
            />
          </div>

          <select
            value={supplierFilter}
            onChange={(e) => {
              setSupplierFilter(e.target.value);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Suppliers</option>
            {supplierOptions.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'ALL' | 'Posted' | 'Partially Reversed' | 'Reversed');
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Statuses</option>
            <option value="Posted">Posted</option>
            <option value="Partially Reversed">Partial Reversal</option>
            <option value="Reversed">Reversed</option>
          </select>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex rounded-lg border border-stone-200 bg-stone-50 p-0.5">
            <button
              type="button"
              onClick={() => {
                setViewMode('invoices');
                setPage(1);
              }}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                viewMode === 'invoices'
                  ? 'bg-white text-[#7c2d12] shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              Grouped Invoices
            </button>
            <button
              type="button"
              onClick={() => {
                setViewMode('lines');
                setPage(1);
              }}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                viewMode === 'lines'
                  ? 'bg-white text-[#7c2d12] shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              All Purchase Lines
            </button>
          </div>

          {canCreatePurchase && (
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-bold transition cursor-pointer shrink-0"
            >
              <Plus size={14} />
              Record Purchase
            </button>
          )}
        </div>
      </div>

      {/* Purchase Invoices / Lines Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {viewMode === 'lines' ? (
          filteredPurchaseLines.length === 0 ? (
            <HardwareEmptyState
              icon={<Receipt size={20} />}
              title="No purchase lines recorded"
              description="Record supplier purchases with unit rates excluding GST to track price changes and weighted average inventory cost."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Bill / Inv #</th>
                      <th className="py-2.5 px-3">Supplier</th>
                      <th className="py-2.5 px-3">Item Code</th>
                      <th className="py-2.5 px-3">Item Name</th>
                      <th className="py-2.5 px-3 text-right">Qty</th>
                      <th className="py-2.5 px-3 text-right">Rate (Excl. GST)</th>
                      <th className="py-2.5 px-3 text-right">GST %</th>
                      <th className="py-2.5 px-3 text-right">Excl. GST</th>
                      <th className="py-2.5 px-3 text-right">GST Amt</th>
                      <th className="py-2.5 px-3 text-right">Total Incl. GST</th>
                      <th className="py-2.5 px-3 text-right">Chg vs Prev (₹)</th>
                      <th className="py-2.5 px-3 text-right">Chg vs Prev (%)</th>
                      <th className="py-2.5 px-3">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {paginatedPurchaseLines.map((line) => {
                      const rev = reversedMap.get(line.id);
                      const rc = rateChangeByTxId.get(line.id);
                      const gstPct = Number(line.gst_percent ?? 0);
                      const totalIncl =
                        typeof line.total_incl_gst === 'number'
                          ? line.total_incl_gst
                          : (Number(line.total_cost_excl_gst) || 0) + (Number(line.gst_amount) || 0);
                      return (
                        <tr key={line.id} className={rev ? 'bg-stone-50/70 opacity-60' : 'hover:bg-stone-50/70'}>
                          <td className="py-2.5 px-3 whitespace-nowrap text-stone-700">
                            {formatDateShort(line.transaction_date)}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-semibold text-[#7c2d12] whitespace-nowrap">
                            {line.invoice_no || line.id.slice(0, 12)}
                          </td>
                          <td className="py-2.5 px-3 text-stone-800">{line.supplier_name || '—'}</td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-stone-700 whitespace-nowrap">
                            {line.item_code || line.item_id}
                          </td>
                          <td className="py-2.5 px-3 font-medium text-stone-900">
                            {line.item_name}
                            {rev && (
                              <span className="ml-1.5 text-[10px] font-bold text-rose-700">
                                (Reversed)
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatQtyNum(line.quantity)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatRateINR(line.unit_cost)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {gstPct}%
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatINR(line.total_cost_excl_gst, 2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap text-stone-600">
                            {formatINR(line.gst_amount ?? 0, 2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums whitespace-nowrap">
                            {formatINR(totalIncl, 2)}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                              (rc?.diff_inr ?? 0) > 0
                                ? 'text-rose-700'
                                : (rc?.diff_inr ?? 0) < 0
                                ? 'text-emerald-700'
                                : 'text-stone-400'
                            }`}
                          >
                            {rc && rc.diff_inr !== null
                              ? `${rc.diff_inr > 0 ? '+' : ''}${formatINR(rc.diff_inr, 2)}`
                              : '—'}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                              (rc?.diff_pct ?? 0) > 0
                                ? 'text-rose-700'
                                : (rc?.diff_pct ?? 0) < 0
                                ? 'text-emerald-700'
                                : 'text-stone-400'
                            }`}
                          >
                            {rc && rc.diff_pct !== null
                              ? `${rc.diff_pct > 0 ? '+' : ''}${rc.diff_pct.toFixed(1)}%`
                              : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-stone-500 max-w-[180px] truncate">
                            {line.notes || '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <PaginationFooter
                totalItems={filteredPurchaseLines.length}
                page={page}
                pageSize={pageSize}
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
                leftNote="Chronological per-line purchase register · GST excluded from WMA"
              />
            </>
          )
        ) : filteredInvoices.length === 0 ? (
          <HardwareEmptyState
            icon={<Receipt size={20} />}
            title="No purchase receipts recorded"
            description="Record supplier purchases with unit rates excluding GST to update weighted average inventory cost."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">Invoice #</th>
                    <th className="py-2.5 px-3">Purchase Date</th>
                    <th className="py-2.5 px-3">Supplier</th>
                    <th className="py-2.5 px-3">Lines</th>
                    <th className="py-2.5 px-3 text-right">Taxable Value</th>
                    <th className="py-2.5 px-3 text-right">GST (Separate)</th>
                    <th className="py-2.5 px-3 text-right">Total Amount</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedInvoices.map((inv) => {
                    const firstUnreversedLine = inv.lines.find((l) => !reversedMap.has(l.id));
                    return (
                      <tr key={inv.groupKey} className="hover:bg-stone-50/70">
                        <td className="py-2.5 px-3.5 font-mono font-bold text-[#7c2d12] whitespace-nowrap">
                          {inv.has_invoice_no ? inv.invoice_no : inv.invoice_no.slice(0, 14)}
                        </td>
                        <td className="py-2.5 px-3 text-stone-700 whitespace-nowrap">
                          {formatDateShort(inv.purchase_date)}
                        </td>
                        <td className="py-2.5 px-3 font-medium text-stone-900">{inv.supplier_name}</td>
                        <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap">
                          {inv.line_count} item{inv.line_count === 1 ? '' : 's'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-900 whitespace-nowrap">
                          {formatINR(inv.taxable_value, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-600 whitespace-nowrap">
                          {formatINR(inv.gst_amount, 2)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900 whitespace-nowrap">
                          {formatINR(inv.total_amount, 2)}
                        </td>
                        <td className="py-2.5 px-3">
                          {inv.status === 'Posted' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-bold">
                              Posted
                            </span>
                          ) : inv.status === 'Partially Reversed' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-bold">
                              Partial Reversal
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-stone-200 text-stone-700 border border-stone-300 text-[11px] font-bold">
                              Reversed
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setViewInvoice(inv)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-stone-700 hover:text-[#7c2d12] cursor-pointer"
                            >
                              <Eye size={13} /> View
                            </button>
                            {canReversePurchase &&
                            inv.invoice_batch_id &&
                            (inv.status === 'Posted' || inv.status === 'Partially Reversed') ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setReverseTarget(null);
                                  setReverseInvoiceTarget(inv);
                                  setReversalReason('');
                                }}
                                className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 hover:text-rose-900 cursor-pointer"
                              >
                                <RotateCcw size={13} /> {inv.status === 'Partially Reversed' ? 'Reverse Remaining' : 'Reverse Invoice'}
                              </button>
                            ) : (
                              canReversePurchase &&
                              inv.line_count === 1 &&
                              firstUnreversedLine && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReverseInvoiceTarget(null);
                                    setReverseTarget(firstUnreversedLine);
                                    setReversalReason('');
                                  }}
                                  className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 hover:text-rose-900 cursor-pointer"
                                >
                                  <RotateCcw size={13} /> Reverse
                                </button>
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <PaginationFooter
              totalItems={filteredInvoices.length}
              page={page}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              leftNote="GST shown separately from inventory valuation"
            />
          </>
        )}
      </div>

      {/* Record Multi-Line Purchase Modal */}
      <HardwareModal
        open={createOpen}
        title="Record Hardware Purchase"
        subtitle="Unit rates must exclude GST · WMA inventory valuation updates strictly on taxable value"
        onClose={() => setCreateOpen(false)}
        maxWidthClass="max-w-3xl"
      >
        <form onSubmit={handleRecordPurchase} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Supplier Invoice #</label>
              <input
                type="text"
                placeholder="e.g. INV-4412"
                value={invoiceNo}
                onChange={(e) => setInvoiceNo(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Purchase Date *</label>
              <input
                type="date"
                required
                value={purchaseDate}
                onChange={(e) => setPurchaseDate(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Supplier</label>
              {supplierPickers.length > 0 ? (
                <select
                  value={supplierId}
                  onChange={(e) => setSupplierId(e.target.value)}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                >
                  <option value="">-- Select or type manually --</option>
                  {supplierPickers
                    .filter((s) => s.is_active)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              ) : (
                <input
                  type="text"
                  placeholder="Supplier name"
                  value={supplierNameManual}
                  onChange={(e) => setSupplierNameManual(e.target.value)}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              )}
            </div>
          </div>

          {!supplierId && supplierPickers.length > 0 && (
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Manual Supplier Name (if unlisted)
              </label>
              <input
                type="text"
                placeholder="Enter vendor name"
                value={supplierNameManual}
                onChange={(e) => setSupplierNameManual(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
          )}

          {/* Invoice Lines */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-bold text-stone-800">Purchase Line Items</span>
              <button
                type="button"
                onClick={() => setLines([...lines, emptyLineDraft()])}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#7c2d12] hover:underline cursor-pointer"
              >
                <Plus size={13} /> Add Line
              </button>
            </div>

            <div className="space-y-2.5">
              {lines.map((line, idx) => {
                const selectedItem = activeItems.find((i) => i.id === line.item_id);
                const val = draftTotals.perLine[idx];
                return (
                  <div
                    key={idx}
                    className="p-3 rounded-lg border border-stone-200 bg-[#faf7f4]/60 space-y-2"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
                      <div className="sm:col-span-5">
                        <label className="block text-[11px] font-semibold text-stone-600 mb-1">
                          Hardware Item *
                        </label>
                        <select
                          required
                          value={line.item_id}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...next[idx], item_id: e.target.value };
                            setLines(next);
                          }}
                          className="w-full px-2.5 py-2 bg-white border border-stone-200 rounded-lg"
                        >
                          <option value="">-- Select active hardware item --</option>
                          {activeItems.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.item_code || item.id} · {item.name} ({item.unit})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-semibold text-stone-600 mb-1">
                          Qty {selectedItem ? `(${selectedItem.unit})` : ''} *
                        </label>
                        <input
                          type="number"
                          min={0.0001}
                          step="any"
                          required
                          value={line.quantity}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...next[idx], quantity: Number(e.target.value) };
                            setLines(next);
                          }}
                          className="w-full px-2.5 py-2 bg-white border border-stone-200 rounded-lg font-mono"
                        />
                      </div>

                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-semibold text-stone-600 mb-1">
                          Rate Excl. GST *
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          required
                          value={line.unit_rate_excl_gst}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...next[idx], unit_rate_excl_gst: Number(e.target.value) };
                            setLines(next);
                          }}
                          className="w-full px-2.5 py-2 bg-white border border-stone-200 rounded-lg font-mono"
                        />
                      </div>

                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-semibold text-stone-600 mb-1">
                          GST %
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={28}
                          step="any"
                          value={line.gst_percent}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...next[idx], gst_percent: Number(e.target.value) };
                            setLines(next);
                          }}
                          className="w-full px-2.5 py-2 bg-white border border-stone-200 rounded-lg font-mono"
                        />
                      </div>

                      <div className="sm:col-span-1 flex justify-end">
                        {lines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                            className="p-2 text-stone-400 hover:text-red-700 cursor-pointer"
                            title="Remove line"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>

                    {val && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600 pt-1">
                        <span>
                          Taxable Value: <strong className="font-mono text-stone-900">{formatINR(val.total_cost_excl_gst, 2)}</strong>
                        </span>
                        <span>
                          GST ({val.gst_percent}%): <strong className="font-mono text-stone-900">{formatINR(val.gst_amount, 2)}</strong>
                        </span>
                        <span>
                          Line Total: <strong className="font-mono text-stone-900">{formatINR(val.total_incl_gst, 2)}</strong>
                        </span>
                        {selectedItem && selectedItem.latest_unit_cost > 0 && (
                          <span>
                            vs Current Rate ({formatRateINR(selectedItem.latest_unit_cost)}):{' '}
                            <strong
                              className={`font-mono ${
                                Number(line.unit_rate_excl_gst) > selectedItem.latest_unit_cost
                                  ? 'text-rose-700'
                                  : Number(line.unit_rate_excl_gst) < selectedItem.latest_unit_cost
                                  ? 'text-emerald-700'
                                  : 'text-stone-700'
                              }`}
                            >
                              {Number(line.unit_rate_excl_gst) >= selectedItem.latest_unit_cost ? '+' : ''}
                              {(((Number(line.unit_rate_excl_gst) - selectedItem.latest_unit_cost) / selectedItem.latest_unit_cost) * 100).toFixed(1)}%
                            </strong>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block font-semibold text-stone-700 mb-1">Notes (Optional)</label>
            <input
              type="text"
              placeholder="Delivery challan or freight remarks..."
              value={invoiceNotes}
              onChange={(e) => setInvoiceNotes(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>

          <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 grid grid-cols-3 gap-3 text-right">
            <div>
              <div className="text-[11px] text-stone-500">Taxable (WMA Base)</div>
              <div className="font-mono font-bold text-stone-900">{formatINR(draftTotals.taxable, 2)}</div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">GST (Separate)</div>
              <div className="font-mono font-bold text-stone-700">{formatINR(draftTotals.gst, 2)}</div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Invoice Total</div>
              <div className="font-mono font-bold text-[#7c2d12]">{formatINR(draftTotals.total, 2)}</div>
            </div>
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
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Recording...' : 'Confirm & Post Purchase'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* View Purchase Invoice Modal */}
      <HardwareModal
        open={Boolean(viewInvoice)}
        title={`Purchase Invoice · ${viewInvoice?.invoice_no || ''}`}
        subtitle={`${viewInvoice?.supplier_name || ''} · ${formatDateShort(viewInvoice?.purchase_date)}`}
        onClose={() => setViewInvoice(null)}
        maxWidthClass="max-w-3xl"
      >
        {viewInvoice && (
          <div className="space-y-4 text-xs">
            <div className="overflow-x-auto border border-stone-200 rounded-lg">
              <table className="w-full text-left border-collapse">
                <thead className="bg-[#faf7f4] border-b border-stone-200 text-stone-500 text-[11px]">
                  <tr>
                    <th className="py-2 px-3">Seq</th>
                    <th className="py-2 px-3">Item</th>
                    <th className="py-2 px-3 text-right">Qty</th>
                    <th className="py-2 px-3 text-right">Rate (Excl. GST)</th>
                    <th className="py-2 px-3 text-right">vs Prev</th>
                    <th className="py-2 px-3 text-right">Taxable</th>
                    <th className="py-2 px-3 text-right">GST</th>
                    <th className="py-2 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {viewInvoice.lines.map((line) => {
                    const rev = reversedMap.get(line.id);
                    const rc = rateChangeByTxId.get(line.id);
                    return (
                      <tr key={line.id} className={rev ? 'bg-stone-50/70 opacity-65' : ''}>
                        <td className="py-2 px-3 font-mono">#{line.ledger_sequence}</td>
                        <td className="py-2 px-3 font-semibold text-stone-900">
                          {line.item_name}
                          {rev && (
                            <span className="ml-2 text-[10px] font-bold text-rose-700">
                              Reversed ({rev.id})
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">{formatQtyNum(line.quantity)}</td>
                        <td className="py-2 px-3 text-right font-mono">{formatRateINR(line.unit_cost)}</td>
                        <td
                          className={`py-2 px-3 text-right font-mono font-semibold whitespace-nowrap ${
                            (rc?.diff_inr ?? 0) > 0
                              ? 'text-rose-700'
                              : (rc?.diff_inr ?? 0) < 0
                              ? 'text-emerald-700'
                              : 'text-stone-400'
                          }`}
                        >
                          {rc && rc.diff_inr !== null && rc.diff_pct !== null
                            ? `${rc.diff_inr > 0 ? '+' : ''}${formatINR(rc.diff_inr, 2)} (${rc.diff_pct > 0 ? '+' : ''}${rc.diff_pct.toFixed(1)}%)`
                            : 'Base'}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {formatINR(line.total_cost_excl_gst, 2)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {formatINR(line.gst_amount ?? 0, 2)}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {canReversePurchase && !rev ? (
                            <button
                              type="button"
                              onClick={() => {
                                setViewInvoice(null);
                                setReverseTarget(line);
                                setReversalReason('');
                              }}
                              className="text-xs font-semibold text-rose-700 hover:underline cursor-pointer"
                            >
                              Reverse Line
                            </button>
                          ) : (
                            <span className="text-stone-400">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="grid grid-cols-3 gap-3 p-3 rounded-lg bg-[#faf7f4] border border-stone-200 text-right">
              <div>
                <div className="text-[11px] text-stone-500">Taxable Total</div>
                <div className="font-mono font-bold text-stone-900">{formatINR(viewInvoice.taxable_value, 2)}</div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">GST Total (Separate)</div>
                <div className="font-mono font-bold text-stone-700">{formatINR(viewInvoice.gst_amount, 2)}</div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Invoice Total</div>
                <div className="font-mono font-bold text-[#7c2d12]">{formatINR(viewInvoice.total_amount, 2)}</div>
              </div>
            </div>
            {canReversePurchase &&
              viewInvoice.invoice_batch_id &&
              (viewInvoice.status === 'Posted' || viewInvoice.status === 'Partially Reversed') && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      const inv = viewInvoice;
                      setViewInvoice(null);
                      setReverseTarget(null);
                      setReverseInvoiceTarget(inv);
                      setReversalReason('');
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white font-bold cursor-pointer"
                  >
                    <RotateCcw size={13} />
                    {viewInvoice.status === 'Partially Reversed'
                      ? 'Reverse Remaining Batch Lines'
                      : 'Reverse Entire Invoice Batch'}
                  </button>
                </div>
              )}
          </div>
        )}
      </HardwareModal>

      {/* Capability-Gated Reversal Modal */}
      <HardwareModal
        open={Boolean(reverseTarget || reverseInvoiceTarget)}
        title={
          reverseInvoiceTarget
            ? `Reverse Invoice Batch · ${reverseInvoiceTarget.invoice_no}`
            : `Reverse Purchase · ${reverseTarget?.item_name || ''}`
        }
        subtitle={
          reverseInvoiceTarget
            ? `${reverseInvoiceTarget.line_count} purchase line(s) · Atomic batch reversal`
            : `Transaction ${reverseTarget?.id || ''} · Replays ledger sequence & recomputes WMA`
        }
        onClose={() => {
          setReverseTarget(null);
          setReverseInvoiceTarget(null);
        }}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleReverseTarget} className="space-y-4 text-xs">
          <FeedbackBanner
            type="warning"
            message="Reversals never delete history; they append linked REVERSAL entries and recompute WMA safely across each item's ledger sequence."
          />
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Reversal Reason *</label>
            <textarea
              required
              minLength={3}
              rows={3}
              placeholder="Explain why this purchase entry is being reversed..."
              value={reversalReason}
              onChange={(e) => setReversalReason(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => {
                setReverseTarget(null);
                setReverseInvoiceTarget(null);
              }}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Reversing...' : 'Confirm Purchase Reversal'}
            </button>
          </div>
        </form>
      </HardwareModal>
    </div>
  );
}
