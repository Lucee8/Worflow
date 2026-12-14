/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Download,
  RotateCcw,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import { User, WoodItemV2, WoodLedgerTransaction } from '../../types';
import {
  parseFriendlyWoodError,
  reverseWoodLedgerTransaction,
} from '../../db/woodService';
import {
  computeWoodPriceTrendAnalytics,
  reconcileWoodItemFromLedger,
} from '../woodAccounting';
import {
  formatDateShort,
  formatDateTimeShort,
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

interface WoodLedgerAndTrendsPanelProps {
  mode: 'ledger' | 'price_trends';
  woodItems: WoodItemV2[];
  ledger: WoodLedgerTransaction[];
  currentUser?: User | null;
  isAdmin: boolean;
  onNotify: (type: 'success' | 'error' | 'info' | 'warning', message: string) => void;
}

const TX_BADGE_MAP: Record<string, string> = {
  OPENING: 'bg-stone-100 text-stone-700 border-stone-200',
  PURCHASE: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  RESERVE: 'bg-amber-50 text-amber-800 border-amber-200',
  RELEASE: 'bg-slate-100 text-slate-700 border-slate-200',
  CONSUMPTION: 'bg-orange-50 text-orange-800 border-orange-200',
  RETURN: 'bg-sky-50 text-sky-800 border-sky-200',
  ADJUSTMENT: 'bg-purple-50 text-purple-800 border-purple-200',
  REVERSAL: 'bg-stone-200 text-stone-800 border-stone-300',
};

export const WoodLedgerAndTrendsPanel: React.FC<WoodLedgerAndTrendsPanelProps> = ({
  mode,
  woodItems,
  ledger,
  currentUser,
  isAdmin,
  onNotify,
}) => {
  const [selectedItemId, setSelectedItemId] = useState<string>('ALL');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [trendItemId, setTrendItemId] = useState<string>('');
  const [reverseTarget, setReverseTarget] = useState<WoodLedgerTransaction | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const reversedIds = useMemo(() => {
    const s = new Set<string>();
    for (const tx of ledger) {
      if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
        s.add(tx.reversed_tx_id);
      }
    }
    return s;
  }, [ledger]);

  const filteredLedger = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return ledger
      .filter((tx) => {
        if (selectedItemId !== 'ALL' && tx.item_id !== selectedItemId) return false;
        if (typeFilter !== 'ALL' && tx.tx_type !== typeFilter) return false;
        if (!q) return true;
        return (
          tx.item_name.toLowerCase().includes(q) ||
          (tx.article_no || '').toLowerCase().includes(q) ||
          (tx.invoice_no || '').toLowerCase().includes(q) ||
          (tx.supplier_name || '').toLowerCase().includes(q) ||
          (tx.reason || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const dc = String(b.created_at || '').localeCompare(String(a.created_at || ''));
        if (dc !== 0) return dc;
        return (b.ledger_sequence || 0) - (a.ledger_sequence || 0);
      });
  }, [ledger, selectedItemId, typeFilter, searchTerm]);

  const paginatedLedger = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredLedger.slice(start, start + pageSize);
  }, [filteredLedger, page, pageSize]);

  const selectedItemForReconcile = useMemo(
    () => (selectedItemId !== 'ALL' ? woodItems.find((w) => w.id === selectedItemId) || null : null),
    [selectedItemId, woodItems]
  );

  const reconcileReport = useMemo(() => {
    if (!selectedItemForReconcile) return null;
    const itemTxs = ledger.filter((t) => t.item_id === selectedItemForReconcile.id);
    if (itemTxs.length === 0) return null;
    return reconcileWoodItemFromLedger(selectedItemForReconcile, itemTxs);
  }, [selectedItemForReconcile, ledger]);

  const handleExportLedgerCsv = () => {
    const header = [
      'Seq',
      'Date',
      'Type',
      'Material',
      'Signed Qty',
      'Reserved Delta',
      'Unit Rate (Excl GST)',
      'Total Cost (Excl GST)',
      'Stock Before',
      'Stock After',
      'Reference',
      'Actor',
    ].join(',');
    const rows = filteredLedger.map((t) =>
      [
        t.ledger_sequence,
        `"${t.transaction_date}"`,
        t.tx_type,
        `"${t.item_name.replace(/"/g, '""')}"`,
        t.signed_quantity,
        t.reserved_delta || 0,
        t.unit_cost,
        t.total_cost_excl_gst,
        t.stock_before,
        t.stock_after,
        `"${(t.article_no || t.invoice_no || '').replace(/"/g, '""')}"`,
        `"${(t.created_by_name || t.created_by || '').replace(/"/g, '""')}"`,
      ].join(',')
    );
    const csv = [header, ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wood_ledger_${todayISTDateString()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleReverseTx = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    setSubmitting(true);
    try {
      await reverseWoodLedgerTransaction({
        actor: currentUser,
        original_tx_id: reverseTarget.id,
        reversal_reason: reverseReason,
      });
      onNotify('success', `Reversed Wood ledger entry #${reverseTarget.ledger_sequence} cleanly.`);
      setReverseTarget(null);
      setReverseReason('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (mode === 'price_trends') {
    const activeWood = woodItems.filter((w) => !w.is_archived);
    const chosenItem =
      activeWood.find((w) => w.id === trendItemId) ||
      activeWood.find((w) => (w.purchase_count || 0) > 0) ||
      activeWood[0] ||
      null;

    const analytics = chosenItem ? computeWoodPriceTrendAnalytics(chosenItem, ledger) : null;
    const pts = analytics?.points || [];
    const maxRate = pts.length > 0 ? Math.max(...pts.map((p) => p.unit_rate_excl_gst)) : 100;
    const minRate = pts.length > 0 ? Math.min(...pts.map((p) => p.unit_rate_excl_gst)) : 0;
    const span = Math.max(1, maxRate - minRate);

    return (
      <div className="space-y-4">
        <div className="bg-white border border-stone-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-stone-900">Wood & Boards Purchase Price Trends</h3>
            <p className="text-xs text-stone-500">
              Chronological purchase rate comparison (strictly excluding GST) and 6-month variance tracking.
            </p>
          </div>
          <select
            value={chosenItem?.id || ''}
            onChange={(e) => setTrendItemId(e.target.value)}
            className="text-xs border border-stone-200 rounded-lg px-3 py-2 bg-white min-w-[240px]"
          >
            {activeWood.map((w) => (
              <option key={w.id} value={w.id}>
                {w.item_code || w.id} · {w.name}
              </option>
            ))}
          </select>
        </div>

        {chosenItem && analytics ? (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              <div className="bg-white border border-stone-200 rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase">First Purchase Rate</p>
                <p className="text-lg font-bold text-stone-900 mt-1 tabular-nums">
                  {analytics.summary.first_purchase_rate !== null
                    ? formatRateINR(analytics.summary.first_purchase_rate)
                    : '—'}
                </p>
              </div>
              <div className="bg-white border border-stone-200 rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase">Previous Rate</p>
                <p className="text-lg font-bold text-stone-900 mt-1 tabular-nums">
                  {analytics.summary.previous_purchase_rate !== null
                    ? formatRateINR(analytics.summary.previous_purchase_rate)
                    : '—'}
                </p>
              </div>
              <div className="bg-white border border-stone-200 rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase">Latest Rate</p>
                <p className="text-lg font-bold text-[#7c2d12] mt-1 tabular-nums">
                  {formatRateINR(analytics.summary.latest_unit_cost)}
                </p>
              </div>
              <div className="bg-white border border-stone-200 rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase">6-Month Average</p>
                <p className="text-lg font-bold text-stone-900 mt-1 tabular-nums">
                  {analytics.sixMonthAverageRate !== null
                    ? formatRateINR(analytics.sixMonthAverageRate)
                    : '—'}
                </p>
              </div>
              <div className="bg-white border border-stone-200 rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-stone-500 uppercase">Change vs Previous</p>
                <p
                  className={`text-lg font-bold mt-1 tabular-nums ${
                    (analytics.summary.pct_change_vs_previous || 0) > 0
                      ? 'text-red-700'
                      : (analytics.summary.pct_change_vs_previous || 0) < 0
                      ? 'text-emerald-700'
                      : 'text-stone-700'
                  }`}
                >
                  {analytics.summary.pct_change_vs_previous !== null
                    ? `${analytics.summary.pct_change_vs_previous > 0 ? '+' : ''}${analytics.summary.pct_change_vs_previous}%`
                    : '—'}
                </p>
              </div>
            </div>

            <div className="bg-white border border-stone-200 rounded-xl p-4">
              {pts.length < 2 ? (
                <HardwareEmptyState
                  icon={<TrendingUp size={20} />}
                  title={pts.length === 0 ? 'No Wood Purchases Logged Yet' : 'Only 1 Purchase Point Logged'}
                  description="Record at least two supplier purchases for this SKU to plot rate movement over time."
                />
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-stone-500">
                    <span>Rate Progression ({chosenItem.unit})</span>
                    <span>Excl. GST · {pts.length} invoice point(s)</span>
                  </div>
                  <svg viewBox="0 0 640 180" className="w-full h-44 overflow-visible">
                    <line x1="20" y1="20" x2="620" y2="20" stroke="#e7e5e4" strokeDasharray="4 4" />
                    <line x1="20" y1="90" x2="620" y2="90" stroke="#e7e5e4" strokeDasharray="4 4" />
                    <line x1="20" y1="160" x2="620" y2="160" stroke="#e7e5e4" />
                    <polyline
                      fill="none"
                      stroke="#7c2d12"
                      strokeWidth="2.5"
                      points={pts
                        .map((pt, i) => {
                          const x = 30 + (i / Math.max(1, pts.length - 1)) * 580;
                          const y = 150 - ((pt.unit_rate_excl_gst - minRate) / span) * 120;
                          return `${x},${y}`;
                        })
                        .join(' ')}
                    />
                    {pts.map((pt, i) => {
                      const x = 30 + (i / Math.max(1, pts.length - 1)) * 580;
                      const y = 150 - ((pt.unit_rate_excl_gst - minRate) / span) * 120;
                      return (
                        <g key={pt.tx_id}>
                          <circle cx={x} cy={y} r="4.5" fill="#d97706" stroke="#ffffff" strokeWidth="1.5" />
                          <text x={x} y={y - 9} textAnchor="middle" className="fill-stone-700 text-[10px] font-semibold">
                            ₹{pt.unit_rate_excl_gst}
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                </div>
              )}
            </div>

            {pts.length > 0 && (
              <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] text-stone-600 uppercase">
                      <th className="py-2 px-3.5">Date</th>
                      <th className="py-2 px-3">Supplier</th>
                      <th className="py-2 px-3 text-right">Qty</th>
                      <th className="py-2 px-3 text-right">Rate (Excl GST)</th>
                      <th className="py-2 px-3 text-right">Change vs Prev</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {[...pts].reverse().map((p) => (
                      <tr key={p.tx_id}>
                        <td className="py-2 px-3.5">{formatDateShort(p.date)}</td>
                        <td className="py-2 px-3">{p.supplier_name}</td>
                        <td className="py-2 px-3 text-right tabular-nums">
                          {formatQtyNum(p.quantity)} {chosenItem.unit}
                        </td>
                        <td className="py-2 px-3 text-right font-semibold tabular-nums">
                          {formatRateINR(p.unit_rate_excl_gst)}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums">
                          {p.pct_change_vs_prev === null
                            ? 'Base'
                            : `${p.pct_change_vs_prev > 0 ? '+' : ''}${p.pct_change_vs_prev}%`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <div className="bg-white border border-stone-200 rounded-xl">
            <HardwareEmptyState
              icon={<TrendingUp size={20} />}
              title="No active Wood SKUs available"
              description="Add a Wood material SKU to analyze supplier rates over time."
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-stone-200 rounded-xl p-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 text-xs">
          <select
            value={selectedItemId}
            onChange={(e) => {
              setSelectedItemId(e.target.value);
              setPage(1);
            }}
            className="border border-stone-200 rounded-lg px-2.5 py-1.5 bg-white max-w-[240px]"
          >
            <option value="ALL">All Wood Materials</option>
            {woodItems.map((w) => (
              <option key={w.id} value={w.id}>
                {w.item_code || w.id} · {w.name}
              </option>
            ))}
          </select>
          <select
            value={typeFilter}
            onChange={(e) => {
              setTypeFilter(e.target.value);
              setPage(1);
            }}
            className="border border-stone-200 rounded-lg px-2.5 py-1.5 bg-white"
          >
            <option value="ALL">All Entry Types</option>
            <option value="OPENING">OPENING</option>
            <option value="PURCHASE">PURCHASE</option>
            <option value="RESERVE">RESERVE</option>
            <option value="RELEASE">RELEASE</option>
            <option value="CONSUMPTION">CONSUMPTION</option>
            <option value="RETURN">RETURN</option>
            <option value="ADJUSTMENT">ADJUSTMENT</option>
            <option value="REVERSAL">REVERSAL</option>
          </select>
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
            placeholder="Filter article, invoice, supplier..."
            className="border border-stone-200 rounded-lg px-3 py-1.5 flex-1 min-w-[180px]"
          />
        </div>
        <button
          type="button"
          onClick={handleExportLedgerCsv}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-200 text-xs font-semibold text-stone-700 hover:bg-stone-50 cursor-pointer shrink-0"
        >
          <Download size={14} /> Export Ledger CSV
        </button>
      </div>

      {reconcileReport && (
        <div
          className={`border rounded-xl p-3 text-xs flex items-center gap-2.5 ${
            reconcileReport.isConsistent
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {reconcileReport.isConsistent ? <CheckCircle2 size={15} /> : <ShieldAlert size={15} />}
          <span>
            {reconcileReport.isConsistent
              ? `Ledger Replay Parity Verified for "${selectedItemForReconcile?.name}": On-hand ${formatQtyNum(reconcileReport.replayed.available_stock)}, Reserved ${formatQtyNum(reconcileReport.replayed.reserved_stock)}, WMA ${formatRateINR(reconcileReport.replayed.avg_unit_cost)}.`
              : `Ledger discrepancy detected: ${reconcileReport.discrepancies.join('; ')}`}
          </span>
        </div>
      )}

      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredLedger.length === 0 ? (
          <HardwareEmptyState
            icon={<Activity size={20} />}
            title="No Wood ledger movements match"
            description="Migrate legacy opening stock or record a purchase, BOM reservation, or consumption entry."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] font-semibold text-stone-600 uppercase">
                    <th className="py-2.5 px-3.5">Seq & Timestamp</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-3">Material</th>
                    <th className="py-2.5 px-3 text-right">Stock Δ / Res Δ</th>
                    <th className="py-2.5 px-3 text-right">Rate</th>
                    <th className="py-2.5 px-3 text-right">Stock After</th>
                    <th className="py-2.5 px-3">Reference</th>
                    {isAdmin && <th className="py-2.5 px-3.5 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedLedger.map((tx) => {
                    const isRev = reversedIds.has(tx.id);
                    const canReverse =
                      isAdmin &&
                      !isRev &&
                      tx.tx_type !== 'REVERSAL' &&
                      tx.tx_type !== 'RESERVE' &&
                      tx.tx_type !== 'RELEASE';
                    return (
                      <tr key={tx.id} className={isRev ? 'opacity-55 bg-stone-50' : 'hover:bg-[#faf7f4]/50'}>
                        <td className="py-2 px-3.5">
                          <span className="font-mono font-semibold text-stone-800">#{tx.ledger_sequence}</span>
                          <p className="text-[11px] text-stone-500">{formatDateTimeShort(tx.created_at)}</p>
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${
                              TX_BADGE_MAP[tx.tx_type] || 'bg-stone-100 text-stone-700'
                            }`}
                          >
                            {tx.tx_type}
                          </span>
                        </td>
                        <td className="py-2 px-3 font-semibold text-stone-900">{tx.item_name}</td>
                        <td className="py-2 px-3 text-right tabular-nums">
                          {tx.signed_quantity !== 0 && (
                            <span
                              className={`font-bold ${
                                tx.signed_quantity > 0 ? 'text-emerald-700' : 'text-orange-700'
                              }`}
                            >
                              {tx.signed_quantity > 0
                                ? `+${formatQtyNum(tx.signed_quantity)}`
                                : formatQtyNum(tx.signed_quantity)}
                            </span>
                          )}
                          {typeof tx.reserved_delta === 'number' && tx.reserved_delta !== 0 && (
                            <span className="block text-[10px] text-amber-700 font-semibold">
                              Res {tx.reserved_delta > 0 ? `+${formatQtyNum(tx.reserved_delta)}` : formatQtyNum(tx.reserved_delta)}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums">{formatRateINR(tx.unit_cost)}</td>
                        <td className="py-2 px-3 text-right tabular-nums font-semibold text-stone-900">
                          {formatQtyNum(tx.stock_after)}
                          {typeof tx.reserved_after === 'number' && (
                            <span className="block text-[10px] font-normal text-stone-500">
                              Res: {formatQtyNum(tx.reserved_after)}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-stone-600">
                          <p className="font-mono text-[11px]">
                            {tx.article_no || tx.invoice_no || tx.supplier_name || '—'}
                          </p>
                          {(tx.reason || tx.reversal_reason) && (
                            <p className="text-[10px] text-stone-400 truncate max-w-[200px]">
                              {tx.reason || tx.reversal_reason}
                            </p>
                          )}
                        </td>
                        {isAdmin && (
                          <td className="py-2 px-3.5 text-right">
                            {canReverse && (
                              <button
                                type="button"
                                onClick={() => {
                                  setReverseTarget(tx);
                                  setReverseReason('');
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-200 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 cursor-pointer"
                              >
                                <RotateCcw size={11} /> Reverse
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
              totalItems={filteredLedger.length}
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
        title="Reverse Wood Ledger Transaction"
        subtitle={reverseTarget ? `${reverseTarget.tx_type} · ${reverseTarget.item_name}` : undefined}
        onClose={() => setReverseTarget(null)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleReverseTx} className="space-y-3 text-xs">
          <p className="text-stone-600">
            Posts an offsetting REVERSAL entry at the next ledger sequence while preserving full audit trail integrity.
          </p>
          <label className="block">
            <span className="font-semibold text-stone-700">Audit Reversal Reason *</span>
            <input
              type="text"
              required
              minLength={3}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Duplicate consumption log or incorrect bill entry"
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
