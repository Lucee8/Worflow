/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { Plus, RotateCcw, ShoppingCart, Trash2 } from 'lucide-react';
import { User, WoodItemV2, WoodLedgerTransaction, WoodSupplier } from '../../types';
import {
  parseFriendlyWoodError,
  recordWoodPurchaseBatchTransaction,
  reverseWoodLedgerTransaction,
} from '../../db/woodService';
import {
  computePurchaseLineValuation,
  roundCurrency,
} from '../woodAccounting';
import {
  formatDateShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  todayISTDateString,
} from '../hardware/hardwareUIServiceBoundary';
import {
  HardwareEmptyState,
  HardwareModal,
  PaginationFooter,
} from '../hardware/HardwareUICommon';

interface WoodPurchasesPanelProps {
  woodItems: WoodItemV2[];
  suppliers: WoodSupplier[];
  ledger: WoodLedgerTransaction[];
  currentUser?: User | null;
  isAdmin: boolean;
  preselectedItemId?: string;
  onNotify: (type: 'success' | 'error' | 'info' | 'warning', message: string) => void;
}

interface PurchaseLineDraft {
  key: string;
  item_id: string;
  quantity: string;
  unit_rate_excl_gst: string;
  gst_percent: string;
  notes: string;
}

function makeLine(itemId = ''): PurchaseLineDraft {
  return {
    key: `line_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    item_id: itemId,
    quantity: '1',
    unit_rate_excl_gst: '',
    gst_percent: '18',
    notes: '',
  };
}

export const WoodPurchasesPanel: React.FC<WoodPurchasesPanelProps> = ({
  woodItems,
  suppliers,
  ledger,
  currentUser,
  isAdmin,
  preselectedItemId,
  onNotify,
}) => {
  const activeItems = useMemo(
    () => woodItems.filter((it) => !it.is_archived).sort((a, b) => a.name.localeCompare(b.name)),
    [woodItems]
  );

  const [invoiceNo, setInvoiceNo] = useState('');
  const [txDate, setTxDate] = useState(todayISTDateString());
  const [supplierId, setSupplierId] = useState('');
  const [supplierNameCustom, setSupplierNameCustom] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<PurchaseLineDraft[]>(() => [makeLine(preselectedItemId || '')]);
  const [submitting, setSubmitting] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [reverseTarget, setReverseTarget] = useState<WoodLedgerTransaction | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  React.useEffect(() => {
    if (preselectedItemId) {
      setLines((prev) =>
        prev.length === 1 && !prev[0].item_id
          ? [{ ...prev[0], item_id: preselectedItemId }]
          : prev
      );
    }
  }, [preselectedItemId]);

  const reversedIds = useMemo(() => {
    const s = new Set<string>();
    for (const tx of ledger) {
      if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
        s.add(tx.reversed_tx_id);
      }
    }
    return s;
  }, [ledger]);

  const purchaseHistory = useMemo(
    () =>
      ledger
        .filter((tx) => tx.tx_type === 'PURCHASE')
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))),
    [ledger]
  );

  const paginatedPurchases = useMemo(() => {
    const start = (page - 1) * pageSize;
    return purchaseHistory.slice(start, start + pageSize);
  }, [purchaseHistory, page, pageSize]);

  const totalsPreview = useMemo(() => {
    let taxable = 0;
    let gst = 0;
    let grand = 0;
    for (const line of lines) {
      const q = Number(line.quantity) || 0;
      const r = Number(line.unit_rate_excl_gst) || 0;
      const g = Number(line.gst_percent) || 0;
      if (q > 0 && r >= 0) {
        try {
          const val = computePurchaseLineValuation({
            quantity: q,
            unitRateExclGst: r,
            gstPercent: g,
          });
          taxable = roundCurrency(taxable + val.total_cost_excl_gst);
          gst = roundCurrency(gst + val.gst_amount);
          grand = roundCurrency(grand + val.total_incl_gst);
        } catch {
          // ignore incomplete line during typing
        }
      }
    }
    return { taxable, gst, grand };
  }, [lines]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const validLines = lines.filter((l) => l.item_id && Number(l.quantity) > 0);
    if (validLines.length === 0) {
      onNotify('warning', 'Select at least one Wood SKU with quantity greater than 0.');
      return;
    }

    setSubmitting(true);
    try {
      const selectedSup = suppliers.find((s) => s.id === supplierId);
      const res = await recordWoodPurchaseBatchTransaction({
        actor: currentUser,
        transaction_date: txDate,
        supplier_id: selectedSup?.id || undefined,
        supplier_name: selectedSup?.name || supplierNameCustom.trim() || undefined,
        invoice_no: invoiceNo.trim() || undefined,
        notes: notes.trim() || undefined,
        lines: validLines.map((l) => ({
          item_id: l.item_id,
          quantity: Number(l.quantity),
          unit_rate_excl_gst: Number(l.unit_rate_excl_gst) || 0,
          gst_percent: Number(l.gst_percent) || 0,
          notes: l.notes.trim() || undefined,
        })),
      });
      onNotify(
        'success',
        `Posted Wood Purchase Invoice (${res.batch.line_count} line${res.batch.line_count === 1 ? '' : 's'}) totaling ${formatINR(res.batch.taxable_total)} excl. GST. WMA updated.`
      );
      setInvoiceNo('');
      setNotes('');
      setLines([makeLine('')]);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleReversePurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    setSubmitting(true);
    try {
      await reverseWoodLedgerTransaction({
        actor: currentUser,
        original_tx_id: reverseTarget.id,
        reversal_reason: reverseReason,
      });
      onNotify('success', `Reversed Wood purchase entry "${reverseTarget.item_name}" safely.`);
      setReverseTarget(null);
      setReverseReason('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Multi-line Purchase Entry Card */}
      <form onSubmit={handleSubmit} className="bg-white border border-stone-200 rounded-xl p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-stone-100 pb-3">
          <div>
            <h3 className="text-sm font-bold text-stone-900">Record Wood & Board Purchase Invoice</h3>
            <p className="text-xs text-stone-500">
              Weighted Moving Average (WMA) is computed strictly excluding GST; GST is preserved for invoice reporting.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setLines((prev) => [...prev, makeLine('')])}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 text-xs font-semibold text-stone-700 hover:bg-stone-50 cursor-pointer self-start"
          >
            <Plus size={14} /> Add Line
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <label className="block">
            <span className="font-semibold text-stone-700">Invoice Date *</span>
            <input
              type="date"
              required
              value={txDate}
              onChange={(e) => setTxDate(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <label className="block">
            <span className="font-semibold text-stone-700">Invoice Number</span>
            <input
              type="text"
              value={invoiceNo}
              onChange={(e) => setInvoiceNo(e.target.value)}
              placeholder="e.g. TIM-2026-104"
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <label className="block">
            <span className="font-semibold text-stone-700">Supplier (Directory)</span>
            <select
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
            >
              <option value="">-- Direct / Custom Supplier --</option>
              {suppliers.filter((s) => s.is_active).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="font-semibold text-stone-700">
              {supplierId ? 'Invoice Notes' : 'Custom Supplier Name'}
            </span>
            {supplierId ? (
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional delivery challan..."
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            ) : (
              <input
                type="text"
                value={supplierNameCustom}
                onChange={(e) => setSupplierNameCustom(e.target.value)}
                placeholder="e.g. Shree Timber & Ply"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            )}
          </label>
        </div>

        <div className="space-y-2">
          {lines.map((line, idx) => {
            const matched = activeItems.find((it) => it.id === line.item_id);
            const q = Number(line.quantity) || 0;
            const r = Number(line.unit_rate_excl_gst) || 0;
            const g = Number(line.gst_percent) || 0;
            const lineExcl = roundCurrency(q * r);
            const lineIncl = roundCurrency(lineExcl * (1 + g / 100));

            return (
              <div
                key={line.key}
                className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end bg-[#faf7f4] border border-stone-200 rounded-lg p-3 text-xs"
              >
                <div className="md:col-span-4">
                  <span className="font-semibold text-stone-700">
                    Wood SKU #{idx + 1} *
                  </span>
                  <select
                    required
                    value={line.item_id}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      const chosen = activeItems.find((i) => i.id === nextId);
                      setLines((prev) =>
                        prev.map((p) =>
                          p.key === line.key
                            ? {
                                ...p,
                                item_id: nextId,
                                unit_rate_excl_gst:
                                  p.unit_rate_excl_gst ||
                                  (chosen ? String(chosen.latest_unit_cost || chosen.avg_unit_cost || 0) : ''),
                              }
                            : p
                        )
                      );
                    }}
                    className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg bg-white"
                  >
                    <option value="">-- Choose Material --</option>
                    {activeItems.map((it) => (
                      <option key={it.id} value={it.id}>
                        {it.item_code || it.id} · {it.name} ({formatQtyNum(it.available_stock)} {it.unit})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <span className="font-semibold text-stone-700">
                    Qty {matched ? `(${matched.unit})` : ''} *
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={line.quantity}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((p) => (p.key === line.key ? { ...p, quantity: e.target.value } : p))
                      )
                    }
                    className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg bg-white tabular-nums"
                  />
                </div>
                <div className="md:col-span-2">
                  <span className="font-semibold text-stone-700">Rate Excl. GST ₹ *</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={line.unit_rate_excl_gst}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((p) =>
                          p.key === line.key ? { ...p, unit_rate_excl_gst: e.target.value } : p
                        )
                      )
                    }
                    className="mt-1 w-full px-2.5 py-2 border border-stone-200 rounded-lg bg-white tabular-nums"
                  />
                </div>
                <div className="md:col-span-1">
                  <span className="font-semibold text-stone-700">GST %</span>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="28"
                    value={line.gst_percent}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((p) => (p.key === line.key ? { ...p, gst_percent: e.target.value } : p))
                      )
                    }
                    className="mt-1 w-full px-2 py-2 border border-stone-200 rounded-lg bg-white tabular-nums"
                  />
                </div>
                <div className="md:col-span-2 text-right">
                  <span className="text-[11px] text-stone-500 block">Line Totals</span>
                  <p className="font-bold text-stone-900 tabular-nums">{formatINR(lineExcl)}</p>
                  <p className="text-[10px] text-stone-500 tabular-nums">Incl GST: {formatINR(lineIncl)}</p>
                </div>
                <div className="md:col-span-1 flex justify-end">
                  {lines.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setLines((prev) => prev.filter((p) => p.key !== line.key))}
                      className="p-2 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer"
                      title="Remove line"
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t border-stone-200">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span>
              Taxable (Excl. GST):{' '}
              <strong className="text-stone-900 tabular-nums">{formatINR(totalsPreview.taxable)}</strong>
            </span>
            <span>
              GST: <strong className="text-stone-700 tabular-nums">{formatINR(totalsPreview.gst)}</strong>
            </span>
            <span>
              Invoice Total:{' '}
              <strong className="text-emerald-800 tabular-nums">{formatINR(totalsPreview.grand)}</strong>
            </span>
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
          >
            <ShoppingCart size={14} />
            {submitting ? 'Posting Invoice...' : 'Post Purchase Invoice'}
          </button>
        </div>
      </form>

      {/* Purchase Ledger History */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4]">
          <h4 className="text-xs font-bold text-stone-900 uppercase tracking-wider">
            Recent Wood & Boards Purchases ({purchaseHistory.length})
          </h4>
        </div>
        {purchaseHistory.length === 0 ? (
          <HardwareEmptyState
            icon={<ShoppingCart size={20} />}
            title="No Wood purchases recorded yet"
            description="Post a purchase invoice above to update physical stock, WMA unit cost, and supplier price history."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-stone-50 border-b border-stone-200 text-[11px] font-semibold text-stone-600 uppercase">
                    <th className="py-2.5 px-3.5">Date & Invoice</th>
                    <th className="py-2.5 px-3">Material</th>
                    <th className="py-2.5 px-3">Supplier</th>
                    <th className="py-2.5 px-3 text-right">Qty</th>
                    <th className="py-2.5 px-3 text-right">Rate (Excl GST)</th>
                    <th className="py-2.5 px-3 text-right">Taxable</th>
                    <th className="py-2.5 px-3 text-right">Incl. GST</th>
                    <th className="py-2.5 px-3">Status</th>
                    {isAdmin && <th className="py-2.5 px-3.5 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedPurchases.map((tx) => {
                    const isRev = reversedIds.has(tx.id);
                    return (
                      <tr key={tx.id} className={isRev ? 'opacity-60 bg-stone-50' : 'hover:bg-[#faf7f4]/50'}>
                        <td className="py-2.5 px-3.5">
                          <p className="font-semibold text-stone-900">{formatDateShort(tx.transaction_date)}</p>
                          <p className="text-[11px] text-stone-500 font-mono">{tx.invoice_no || tx.id}</p>
                        </td>
                        <td className="py-2.5 px-3">
                          <p className="font-semibold text-stone-900">{tx.item_name}</p>
                          <p className="text-[11px] text-stone-500">Seq #{tx.ledger_sequence}</p>
                        </td>
                        <td className="py-2.5 px-3 text-stone-700">{tx.supplier_name || '—'}</td>
                        <td className="py-2.5 px-3 text-right font-semibold tabular-nums">
                          +{formatQtyNum(tx.quantity)}
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">{formatRateINR(tx.unit_cost)}</td>
                        <td className="py-2.5 px-3 text-right font-semibold tabular-nums">
                          {formatINR(tx.total_cost_excl_gst)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-stone-600 tabular-nums">
                          {formatINR(tx.total_incl_gst ?? tx.total_cost_excl_gst)}
                        </td>
                        <td className="py-2.5 px-3">
                          {isRev ? (
                            <span className="px-2 py-0.5 rounded bg-stone-200 text-stone-700 text-[10px] font-bold">
                              Reversed
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                              Posted
                            </span>
                          )}
                        </td>
                        {isAdmin && (
                          <td className="py-2.5 px-3.5 text-right">
                            {!isRev && (
                              <button
                                type="button"
                                onClick={() => {
                                  setReverseTarget(tx);
                                  setReverseReason('');
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-200 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 cursor-pointer"
                              >
                                <RotateCcw size={12} /> Reverse
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationFooter
              totalItems={purchaseHistory.length}
              page={page}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={(n) => {
                setPageSize(n);
                setPage(1);
              }}
            />
          </>
        )}
      </div>

      <HardwareModal
        open={Boolean(reverseTarget)}
        title="Reverse Wood Purchase Entry"
        subtitle={reverseTarget ? `${reverseTarget.item_name} (${reverseTarget.quantity} units)` : undefined}
        onClose={() => setReverseTarget(null)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleReversePurchase} className="space-y-3 text-xs">
          <p className="text-stone-600">
            Reversing replays the Wood ledger to restore WMA rate and stock balance accurately without deleting history.
          </p>
          <label className="block">
            <span className="font-semibold text-stone-700">Audit Reversal Reason *</span>
            <input
              type="text"
              required
              minLength={3}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Wrong invoice quantity or duplicate entry"
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setReverseTarget(null)}
              className="px-4 py-2 rounded-lg border border-stone-200 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || reverseReason.trim().length < 3}
              className="px-4 py-2 rounded-lg bg-red-700 text-white font-semibold hover:bg-red-800 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Reversing...' : 'Confirm Reversal'}
            </button>
          </div>
        </form>
      </HardwareModal>
    </div>
  );
};
