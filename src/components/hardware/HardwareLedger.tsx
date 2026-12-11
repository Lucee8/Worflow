/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  BookOpen,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import {
  recordAdjustmentTransaction,
  reverseLedgerTransaction,
} from '../../db/hardwareService';
import { hasHardwareCapability } from '../hardwarePermissions';
import {
  HardwareLedgerTransaction,
  HardwarePermissionsMap,
  HardwareTransactionType,
} from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  LedgerTxTypeBadge,
  PaginationFooter,
} from './HardwareUICommon';
import {
  buildReversedTxIdMap,
  formatDateTimeShort,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
} from './hardwareUIServiceBoundary';

interface HardwareLedgerProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwareLedger({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareLedgerProps) {
  const canAdjust = isSuperAdmin || hasHardwareCapability(permissions, 'adjustments.create');
  const canReverseLedger = isSuperAdmin || hasHardwareCapability(permissions, 'reversals.execute');
  const canReversePurchase =
    isSuperAdmin ||
    (hasHardwareCapability(permissions, 'purchases.reverse') &&
      hasHardwareCapability(permissions, 'reversals.execute'));

  const [search, setSearch] = useState('');
  const [txTypeFilter, setTxTypeFilter] = useState<'ALL' | HardwareTransactionType>('ALL');
  const [dateFilter, setDateFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Reverse Modal
  const [reverseTarget, setReverseTarget] = useState<HardwareLedgerTransaction | null>(null);
  const [reversalReason, setReversalReason] = useState('');

  // Adjustment Modal
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustItemId, setAdjustItemId] = useState('');
  const [adjustQty, setAdjustQty] = useState<number>(0);
  const [adjustReason, setAdjustReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const reversedMap = useMemo(() => buildReversedTxIdMap(workspace.ledger), [workspace.ledger]);

  const itemUnitById = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of workspace.items) map.set(i.id, i.unit || 'pcs');
    return map;
  }, [workspace.items]);

  const filteredTxs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspace.ledger.filter((tx) => {
      if (txTypeFilter !== 'ALL' && tx.tx_type !== txTypeFilter) return false;
      if (dateFilter && tx.transaction_date !== dateFilter) return false;
      if (q) {
        const hay = `${tx.id} ${tx.item_name} ${tx.item_code || ''} ${tx.invoice_no || ''} ${tx.job_number || ''} ${tx.order_id || ''} ${tx.reversed_tx_id || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workspace.ledger, txTypeFilter, dateFilter, search]);

  const paginatedTxs = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredTxs.slice(start, start + pageSize);
  }, [filteredTxs, page, pageSize]);

  const handleReverseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !reverseTarget) return;
    const canReverseThis =
      reverseTarget.tx_type === 'PURCHASE' ? canReversePurchase : canReverseLedger;
    if (!canReverseThis) return;

    setSubmitting(true);
    try {
      const res = await reverseLedgerTransaction({
        actor,
        original_tx_id: reverseTarget.id,
        reversal_reason: reversalReason,
      });
      onFeedback({
        type: 'success',
        message: `Posted reversal ${res.reversalTx.id} against ${reverseTarget.id}.`,
      });
      setReverseTarget(null);
      setReversalReason('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdjustSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !adjustItemId || !canAdjust) return;
    setSubmitting(true);
    try {
      const res = await recordAdjustmentTransaction({
        actor,
        item_id: adjustItemId,
        signed_quantity: Number(adjustQty),
        reason: adjustReason,
      });
      onFeedback({
        type: 'success',
        message: `Adjustment posted for ${res.item.name}. New balance: ${res.item.available_stock} ${res.item.unit}.`,
      });
      setAdjustOpen(false);
      setAdjustItemId('');
      setAdjustQty(0);
      setAdjustReason('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Filter Toolbar */}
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
              placeholder="Search Txn ID, item, or reference..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-[#7c2d12]"
            />
          </div>

          <select
            value={txTypeFilter}
            onChange={(e) => {
              setTxTypeFilter(e.target.value as 'ALL' | HardwareTransactionType);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Types</option>
            <option value="OPENING">Opening</option>
            <option value="PURCHASE">Purchase</option>
            <option value="ISSUE">Issue</option>
            <option value="RETURN">Return</option>
            <option value="ADJUSTMENT">Adjustment</option>
            <option value="REVERSAL">Reversal</option>
          </select>

          <input
            type="date"
            value={dateFilter}
            onChange={(e) => {
              setDateFilter(e.target.value);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 text-stone-800"
          />
          {dateFilter && (
            <button
              type="button"
              onClick={() => setDateFilter('')}
              className="text-xs text-[#7c2d12] font-semibold hover:underline cursor-pointer"
            >
              Clear date
            </button>
          )}
        </div>

        {canAdjust && (
          <button
            type="button"
            onClick={() => setAdjustOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 text-stone-800 text-xs font-bold transition cursor-pointer shrink-0"
          >
            <SlidersHorizontal size={14} />
            Stock Adjustment
          </button>
        )}
      </div>

      {/* Ledger Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredTxs.length === 0 ? (
          <HardwareEmptyState
            icon={<BookOpen size={20} />}
            title="No stock ledger entries found"
            description="Every opening stock migration, purchase, job issue, return, adjustment, and reversal is recorded immutably."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">Seq / Txn ID</th>
                    <th className="py-2.5 px-3">Date &amp; Time</th>
                    <th className="py-2.5 px-3">Hardware Item</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-3 text-right">Qty</th>
                    <th className="py-2.5 px-3 text-right">Unit Cost</th>
                    <th className="py-2.5 px-3 text-right">Balance</th>
                    <th className="py-2.5 px-3 text-right">Stock Value</th>
                    <th className="py-2.5 px-3">Job / Order / Ref</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedTxs.map((tx) => {
                    const unit = itemUnitById.get(tx.item_id) || 'pcs';
                    const signed = Number(tx.signed_quantity) || 0;
                    const alreadyReversed = reversedMap.get(tx.id);
                    const canReverseThisRow =
                      tx.tx_type === 'PURCHASE' ? canReversePurchase : canReverseLedger;
                    const refLabel = tx.reversed_tx_id
                      ? `Linked: ${tx.reversed_tx_id.slice(0, 12)}`
                      : tx.job_number
                      ? `${tx.job_number} / ${tx.article_no || tx.order_id || ''}`
                      : tx.invoice_no
                      ? tx.invoice_no
                      : tx.original_issue_tx_id
                      ? `Orig: ${tx.original_issue_tx_id.slice(0, 10)}`
                      : tx.reason || '—';

                    return (
                      <tr key={tx.id} className="hover:bg-stone-50/70">
                        <td className="py-2.5 px-3.5 font-mono text-[11px] font-bold text-[#7c2d12] whitespace-nowrap">
                          #{tx.ledger_sequence} · {tx.id.slice(0, 12)}
                        </td>
                        <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap">
                          {formatDateTimeShort(tx.created_at || tx.transaction_date)}
                        </td>
                        <td className="py-2.5 px-3 font-medium text-stone-900">{tx.item_name}</td>
                        <td className="py-2.5 px-3">
                          <LedgerTxTypeBadge
                            txType={tx.tx_type}
                            negativeOverride={tx.negative_stock_override}
                          />
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap ${
                            signed >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {signed >= 0 ? `+${formatQtyNum(signed)}` : formatQtyNum(signed)} {unit}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-800 whitespace-nowrap">
                          {formatRateINR(tx.unit_cost)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-900 whitespace-nowrap">
                          {formatQtyNum(tx.stock_after)} {unit}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-semibold text-stone-900 whitespace-nowrap">
                          {formatINR(tx.stock_value_after, 2)}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-stone-600 whitespace-nowrap">
                          {refLabel}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          {tx.tx_type === 'REVERSAL' ? (
                            <span className="text-[11px] text-stone-400">Reversal</span>
                          ) : alreadyReversed ? (
                            <span className="text-[11px] font-semibold text-stone-500">Reversed</span>
                          ) : canReverseThisRow ? (
                            <button
                              type="button"
                              onClick={() => {
                                setReverseTarget(tx);
                                setReversalReason('');
                              }}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 hover:text-rose-900 cursor-pointer"
                            >
                              <RotateCcw size={12} /> Reverse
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

            <PaginationFooter
              totalItems={filteredTxs.length}
              page={page}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              leftNote="All reversals create separate linked transactions"
            />
          </>
        )}
      </div>

      {/* Reverse Transaction Modal */}
      {(canReverseLedger || canReversePurchase) && (
        <HardwareModal
          open={Boolean(reverseTarget)}
          title={`Reverse ${reverseTarget?.tx_type || ''} · ${reverseTarget?.item_name || ''}`}
          subtitle={`Transaction ${reverseTarget?.id || ''} · Seq #${reverseTarget?.ledger_sequence || ''}`}
          onClose={() => setReverseTarget(null)}
          maxWidthClass="max-w-lg"
        >
          <form onSubmit={handleReverseSubmit} className="space-y-4 text-xs">
            <FeedbackBanner
              type="warning"
              message="Immutable ledger audit rule: Reversals append a linked REVERSAL entry without modifying or deleting original entries. PURCHASE reversals require <=150 item ledger entries synchronously."
            />
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Reversal Reason *</label>
              <textarea
                required
                minLength={3}
                rows={3}
                placeholder="Provide mandatory audit reason for reversing this entry..."
                value={reversalReason}
                onChange={(e) => setReversalReason(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setReverseTarget(null)}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Reversing...' : 'Confirm Reversal'}
              </button>
            </div>
          </form>
        </HardwareModal>
      )}

      {/* Stock Adjustment Modal */}
      {canAdjust && (
        <HardwareModal
          open={adjustOpen}
          title="Stock Adjustment"
          subtitle="Creates an immutable ADJUSTMENT ledger entry with audit reason"
          onClose={() => setAdjustOpen(false)}
          maxWidthClass="max-w-lg"
        >
          <form onSubmit={handleAdjustSubmit} className="space-y-4 text-xs">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Hardware Item *</label>
              <select
                required
                value={adjustItemId}
                onChange={(e) => setAdjustItemId(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                <option value="">-- Select hardware item --</option>
                {workspace.items
                  .filter((i) => !i.is_archived)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.item_code || item.id} · {item.name} (Stock: {formatQtyNum(item.available_stock)} {item.unit})
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Signed Quantity Delta (+ add / - deduct) *
              </label>
              <input
                type="number"
                step="any"
                required
                value={adjustQty}
                onChange={(e) => setAdjustQty(Number(e.target.value))}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Audit Reason *</label>
              <textarea
                required
                minLength={3}
                rows={3}
                placeholder="Physical count reconciliation, damage write-off..."
                value={adjustReason}
                onChange={(e) => setAdjustReason(e.target.value)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setAdjustOpen(false)}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Posting...' : 'Confirm Adjustment'}
              </button>
            </div>
          </form>
        </HardwareModal>
      )}
    </div>
  );
}
