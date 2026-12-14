/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { Building2, Edit3, Hammer, Plus, RotateCcw, Sliders } from 'lucide-react';
import {
  OrderFlowProductLine,
  User,
  WoodAllocation,
  WoodItemV2,
  WoodLedgerTransaction,
  WoodSupplier,
} from '../../types';
import {
  consumeWoodForBomTransaction,
  parseFriendlyWoodError,
  recordWoodAdjustmentTransaction,
  returnWoodAgainstAllocationTransaction,
  upsertWoodSupplierTransaction,
} from '../../db/woodService';
import {
  computeWoodFreeStock,
  WOOD_RETURN_REASONS,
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
} from '../hardware/HardwareUICommon';

interface WoodOperationsPanelProps {
  mode: 'consumption_returns' | 'adjustments' | 'suppliers';
  woodItems: WoodItemV2[];
  allocations: WoodAllocation[];
  ledger: WoodLedgerTransaction[];
  suppliers: WoodSupplier[];
  orderLines: OrderFlowProductLine[];
  currentUser?: User | null;
  onNotify: (type: 'success' | 'error' | 'info' | 'warning', message: string) => void;
}

export const WoodOperationsPanel: React.FC<WoodOperationsPanelProps> = ({
  mode,
  woodItems,
  allocations,
  ledger,
  suppliers,
  orderLines,
  currentUser,
  onNotify,
}) => {
  const activeItems = useMemo(
    () => woodItems.filter((it) => !it.is_archived).sort((a, b) => a.name.localeCompare(b.name)),
    [woodItems]
  );

  // Consumption form state
  const [conItemId, setConItemId] = useState('');
  const [conOrderLineKey, setConOrderLineKey] = useState('');
  const [conQty, setConQty] = useState('1');
  const [conDate, setConDate] = useState(todayISTDateString());
  const [conNotes, setConNotes] = useState('');

  // Return form state
  const returnableAllocs = useMemo(
    () =>
      allocations.filter(
        (a) => !a.is_reversed && Number(a.remaining_returnable_quantity) > 0.0001
      ),
    [allocations]
  );
  const [retAllocId, setRetAllocId] = useState('');
  const [retQty, setRetQty] = useState('1');
  const [retReason, setRetReason] = useState(WOOD_RETURN_REASONS[0]);
  const [retNotes, setRetNotes] = useState('');
  const [retDate, setRetDate] = useState(todayISTDateString());

  // Adjustment form state
  const [adjItemId, setAdjItemId] = useState('');
  const [adjDirection, setAdjDirection] = useState<'in' | 'out'>('in');
  const [adjQty, setAdjQty] = useState('1');
  const [adjRateOverride, setAdjRateOverride] = useState('');
  const [adjReason, setAdjReason] = useState('');
  const [adjDate, setAdjDate] = useState(todayISTDateString());

  // Supplier modal state
  const [supModalOpen, setSupModalOpen] = useState(false);
  const [editingSup, setEditingSup] = useState<WoodSupplier | null>(null);
  const [supForm, setSupForm] = useState({
    name: '',
    contact_person: '',
    phone: '',
    email: '',
    gst_number: '',
    address: '',
    notes: '',
    is_active: true,
  });

  const [submitting, setSubmitting] = useState(false);

  const selectedConItem = activeItems.find((it) => it.id === conItemId);
  const selectedOrderLine = orderLines.find(
    (l) => `${l.order_id}::${l.order_line_id}` === conOrderLineKey
  );
  const selectedReturnAlloc = returnableAllocs.find((a) => a.id === retAllocId);

  const handleConsumeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conItemId) return;
    setSubmitting(true);
    try {
      const res = await consumeWoodForBomTransaction({
        actor: currentUser,
        item_id: conItemId,
        quantity: Number(conQty),
        ...(selectedOrderLine
          ? {
              order_id: selectedOrderLine.order_id,
              order_line_id: selectedOrderLine.order_line_id,
              article_no: selectedOrderLine.article_no,
              product_name: selectedOrderLine.product_name,
            }
          : {}),
        transaction_date: conDate,
        notes: conNotes || undefined,
      });
      onNotify(
        'success',
        `Issued ${res.ledgerTx.quantity} ${res.item.unit} of "${res.item.name}" (${selectedOrderLine ? selectedOrderLine.article_no : 'Workshop Direct'}) @ ${formatRateINR(res.ledgerTx.unit_cost)}.`
      );
      setConQty('1');
      setConNotes('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleReturnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!retAllocId) return;
    setSubmitting(true);
    try {
      const res = await returnWoodAgainstAllocationTransaction({
        actor: currentUser,
        allocation_id: retAllocId,
        quantity: Number(retQty),
        reason: retReason,
        transaction_date: retDate,
        notes: retNotes || undefined,
      });
      onNotify(
        'success',
        `Returned ${res.ledgerTx.quantity} ${res.item.unit} of "${res.item.name}" at locked rate ${formatRateINR(res.ledgerTx.unit_cost)}.`
      );
      setRetAllocId('');
      setRetQty('1');
      setRetNotes('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdjustmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjItemId) return;
    const rawQty = Number(adjQty);
    const signed = adjDirection === 'in' ? Math.abs(rawQty) : -Math.abs(rawQty);
    setSubmitting(true);
    try {
      const res = await recordWoodAdjustmentTransaction({
        actor: currentUser,
        item_id: adjItemId,
        signed_quantity: signed,
        reason: adjReason,
        unit_cost_override: adjRateOverride !== '' ? Number(adjRateOverride) : undefined,
        transaction_date: adjDate,
      });
      onNotify(
        'success',
        `Adjusted "${res.item.name}" by ${signed > 0 ? `+${signed}` : signed} ${res.item.unit}. New stock: ${formatQtyNum(res.item.available_stock)}.`
      );
      setAdjQty('1');
      setAdjReason('');
      setAdjRateOverride('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openSupplierModal = (sup: WoodSupplier | null) => {
    setEditingSup(sup);
    setSupForm(
      sup
        ? {
            name: sup.name,
            contact_person: sup.contact_person || '',
            phone: sup.phone || '',
            email: sup.email || '',
            gst_number: sup.gst_number || '',
            address: sup.address || '',
            notes: sup.notes || '',
            is_active: sup.is_active !== false,
          }
        : {
            name: '',
            contact_person: '',
            phone: '',
            email: '',
            gst_number: '',
            address: '',
            notes: '',
            is_active: true,
          }
    );
    setSupModalOpen(true);
  };

  const handleSupplierSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const saved = await upsertWoodSupplierTransaction({
        actor: currentUser,
        id: editingSup?.id,
        ...supForm,
      });
      onNotify('success', `${editingSup ? 'Updated' : 'Added'} Wood supplier "${saved.name}".`);
      setSupModalOpen(false);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (mode === 'suppliers') {
    return (
      <div className="space-y-4">
        <div className="bg-white border border-stone-200 rounded-xl p-4 flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-stone-900">Timber, Plywood & Laminate Suppliers</h3>
            <p className="text-xs text-stone-500">
              Manage GSTIN, contact details, and active vendor status for Wood purchase invoices.
            </p>
          </div>
          <button
            type="button"
            onClick={() => openSupplierModal(null)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] cursor-pointer"
          >
            <Plus size={14} /> Add Supplier
          </button>
        </div>

        {suppliers.length === 0 ? (
          <div className="bg-white border border-stone-200 rounded-xl">
            <HardwareEmptyState
              icon={<Building2 size={22} />}
              title="No Wood Suppliers yet"
              description="Add timber depots, plywood distributors, or veneer suppliers for faster invoice entry and price tracking."
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {suppliers.map((sup) => (
              <div key={sup.id} className="bg-white border border-stone-200 rounded-xl p-4 space-y-2 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="font-bold text-stone-900 text-sm">{sup.name}</h4>
                    <p className="text-stone-500">{sup.contact_person || 'No primary contact'}</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        sup.is_active
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-stone-100 text-stone-500'
                      }`}
                    >
                      {sup.is_active ? 'Active' : 'Inactive'}
                    </span>
                    <button
                      type="button"
                      onClick={() => openSupplierModal(sup)}
                      className="p-1.5 rounded border border-stone-200 text-stone-600 hover:bg-stone-100 cursor-pointer"
                    >
                      <Edit3 size={12} />
                    </button>
                  </div>
                </div>
                <div className="text-[11px] text-stone-600 space-y-0.5 pt-1 border-t border-stone-100">
                  {sup.gst_number && <p className="font-mono">GSTIN: {sup.gst_number}</p>}
                  {sup.phone && <p>Phone: {sup.phone}</p>}
                  {sup.email && <p>Email: {sup.email}</p>}
                  {sup.address && <p className="text-stone-500">{sup.address}</p>}
                </div>
              </div>
            ))}
          </div>
        )}

        <HardwareModal
          open={supModalOpen}
          title={editingSup ? 'Edit Wood Supplier' : 'Add Wood Supplier'}
          onClose={() => setSupModalOpen(false)}
        >
          <form onSubmit={handleSupplierSubmit} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-stone-700">Supplier Name *</span>
                <input
                  type="text"
                  required
                  value={supForm.name}
                  onChange={(e) => setSupForm((p) => ({ ...p, name: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
                />
              </label>
              <label className="block">
                <span className="font-semibold text-stone-700">Contact Person</span>
                <input
                  type="text"
                  value={supForm.contact_person}
                  onChange={(e) => setSupForm((p) => ({ ...p, contact_person: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
                />
              </label>
              <label className="block">
                <span className="font-semibold text-stone-700">Phone</span>
                <input
                  type="text"
                  value={supForm.phone}
                  onChange={(e) => setSupForm((p) => ({ ...p, phone: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
                />
              </label>
              <label className="block">
                <span className="font-semibold text-stone-700">GST Number</span>
                <input
                  type="text"
                  value={supForm.gst_number}
                  onChange={(e) => setSupForm((p) => ({ ...p, gst_number: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg font-mono uppercase"
                />
              </label>
            </div>
            <label className="block">
              <span className="font-semibold text-stone-700">Address</span>
              <input
                type="text"
                value={supForm.address}
                onChange={(e) => setSupForm((p) => ({ ...p, address: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={supForm.is_active}
                onChange={(e) => setSupForm((p) => ({ ...p, is_active: e.target.checked }))}
              />
              <span className="font-semibold text-stone-700">Active Supplier</span>
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setSupModalOpen(false)}
                className="px-4 py-2 rounded-lg border border-stone-200 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
              >
                {submitting ? 'Saving...' : 'Save Supplier'}
              </button>
            </div>
          </form>
        </HardwareModal>
      </div>
    );
  }

  if (mode === 'adjustments') {
    const adjustmentRows = ledger.filter(
      (t) => t.tx_type === 'ADJUSTMENT' || (t.tx_type === 'REVERSAL' && t.reversed_tx_type === 'ADJUSTMENT')
    );
    return (
      <div className="space-y-4">
        <form onSubmit={handleAdjustmentSubmit} className="bg-white border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
          <div className="border-b border-stone-100 pb-2">
            <h3 className="text-sm font-bold text-stone-900">Record Wood Stock Adjustment</h3>
            <p className="text-stone-500">
              Audit-logged reconciliation for physical count variance, offcut recovery, or damage write-offs. Negative adjustments cannot reduce stock below active BOM reservations.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <label className="block lg:col-span-2">
              <span className="font-semibold text-stone-700">Wood SKU *</span>
              <select
                required
                value={adjItemId}
                onChange={(e) => setAdjItemId(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                <option value="">-- Select Material --</option>
                {activeItems.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.item_code || it.id} · {it.name} (Free: {formatQtyNum(computeWoodFreeStock(it))} {it.unit})
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Direction *</span>
              <select
                value={adjDirection}
                onChange={(e) => setAdjDirection(e.target.value as 'in' | 'out')}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                <option value="in">+ Increase Stock</option>
                <option value="out">- Decrease Free Stock</option>
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Quantity *</span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={adjQty}
                onChange={(e) => setAdjQty(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Date *</span>
              <input
                type="date"
                required
                value={adjDate}
                onChange={(e) => setAdjDate(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block sm:col-span-2">
              <span className="font-semibold text-stone-700">Audit Reason (min 3 chars) *</span>
              <input
                type="text"
                required
                minLength={3}
                value={adjReason}
                onChange={(e) => setAdjReason(e.target.value)}
                placeholder="e.g. Monthly yard physical verification / moisture warp write-off"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Rate Override ₹ (Optional)</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={adjRateOverride}
                onChange={(e) => setAdjRateOverride(e.target.value)}
                placeholder="Uses WMA if blank"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={submitting || !adjItemId || adjReason.trim().length < 3}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
            >
              <Sliders size={14} />
              {submitting ? 'Applying...' : 'Post Stock Adjustment'}
            </button>
          </div>
        </form>

        <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-stone-200 bg-[#faf7f4] text-xs font-bold text-stone-900 uppercase">
            Adjustment History ({adjustmentRows.length})
          </div>
          {adjustmentRows.length === 0 ? (
            <HardwareEmptyState
              icon={<Sliders size={20} />}
              title="No stock adjustments logged"
              description="Physical stock reconciliations and write-offs appear here with before/after balances."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-stone-50 border-b border-stone-200 text-[11px] text-stone-600 uppercase">
                    <th className="py-2 px-3.5">Date</th>
                    <th className="py-2 px-3">Material</th>
                    <th className="py-2 px-3">Type</th>
                    <th className="py-2 px-3 text-right">Signed Qty</th>
                    <th className="py-2 px-3 text-right">Stock Before → After</th>
                    <th className="py-2 px-3">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {adjustmentRows.slice(0, 40).map((t) => (
                    <tr key={t.id}>
                      <td className="py-2 px-3.5">{formatDateShort(t.transaction_date)}</td>
                      <td className="py-2 px-3 font-semibold text-stone-900">{t.item_name}</td>
                      <td className="py-2 px-3">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                            t.tx_type === 'ADJUSTMENT'
                              ? 'bg-purple-50 text-purple-800 border-purple-200'
                              : 'bg-stone-200 text-stone-800 border-stone-300'
                          }`}
                        >
                          {t.tx_type}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-right font-bold tabular-nums">
                        {t.signed_quantity > 0 ? `+${formatQtyNum(t.signed_quantity)}` : formatQtyNum(t.signed_quantity)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums text-stone-600">
                        {formatQtyNum(t.stock_before)} → <strong>{formatQtyNum(t.stock_after)}</strong>
                      </td>
                      <td className="py-2 px-3 text-stone-600">{t.reason || t.reversal_reason || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  }

  // mode === 'consumption_returns'
  const recentOps = ledger.filter(
    (t) => t.tx_type === 'CONSUMPTION' || t.tx_type === 'RETURN'
  );

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Direct / Order Consumption Form */}
        <form onSubmit={handleConsumeSubmit} className="bg-white border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
          <div className="border-b border-stone-100 pb-2">
            <h3 className="text-sm font-bold text-stone-900 flex items-center gap-1.5">
              <Hammer size={15} className="text-[#7c2d12]" />
              Consume / Issue Wood & Boards
            </h3>
            <p className="text-stone-500 mt-0.5">
              Consumes the order line's reserved quantity first, then unreserved free stock. Locks current WMA cost for accurate returns.
            </p>
          </div>
          <label className="block">
            <span className="font-semibold text-stone-700">Material *</span>
            <select
              required
              value={conItemId}
              onChange={(e) => setConItemId(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
            >
              <option value="">-- Choose Material --</option>
              {activeItems.map((it) => (
                <option key={it.id} value={it.id}>
                  {it.name} (On-hand: {formatQtyNum(it.available_stock)} {it.unit}, Free: {formatQtyNum(computeWoodFreeStock(it))})
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="font-semibold text-stone-700">OrderFlow Product Line (Optional)</span>
            <select
              value={conOrderLineKey}
              onChange={(e) => setConOrderLineKey(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
            >
              <option value="">Workshop Direct / General Production</option>
              {orderLines.map((l) => (
                <option key={`${l.order_id}::${l.order_line_id}`} value={`${l.order_id}::${l.order_line_id}`}>
                  {l.article_no} · {l.customer_name} · {l.product_name}
                </option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="font-semibold text-stone-700">
                Quantity {selectedConItem ? `(${selectedConItem.unit})` : ''} *
              </span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={conQty}
                onChange={(e) => setConQty(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Issue Date *</span>
              <input
                type="date"
                required
                value={conDate}
                onChange={(e) => setConDate(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
          </div>
          <label className="block">
            <span className="font-semibold text-stone-700">Notes</span>
            <input
              type="text"
              value={conNotes}
              onChange={(e) => setConNotes(e.target.value)}
              placeholder="Optional cutting batch / carpenter note"
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <div className="flex justify-end pt-1">
            <button
              type="submit"
              disabled={submitting || !conItemId}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Issuing...' : 'Issue & Log Consumption'}
            </button>
          </div>
        </form>

        {/* Locked-Cost Return Form */}
        <form onSubmit={handleReturnSubmit} className="bg-white border border-stone-200 rounded-xl p-4 space-y-3 text-xs">
          <div className="border-b border-stone-100 pb-2">
            <h3 className="text-sm font-bold text-stone-900 flex items-center gap-1.5">
              <RotateCcw size={15} className="text-sky-700" />
              Return Unused Wood at Locked Issue Rate
            </h3>
            <p className="text-stone-500 mt-0.5">
              Returns credit stock back at the original consumption WMA rate so subsequent price changes never distort inventory value.
            </p>
          </div>
          <label className="block">
            <span className="font-semibold text-stone-700">Active Issued Allocation *</span>
            <select
              required
              value={retAllocId}
              onChange={(e) => setRetAllocId(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
            >
              <option value="">-- Select Open Allocation --</option>
              {returnableAllocs.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.article_no} · {a.item_name} (Returnable: {formatQtyNum(a.remaining_returnable_quantity)} @ {formatRateINR(a.locked_unit_cost)})
                </option>
              ))}
            </select>
          </label>
          {selectedReturnAlloc && (
            <div className="bg-sky-50 border border-sky-200 rounded-lg p-2.5 text-sky-900 flex flex-wrap gap-3">
              <span>Issued: <strong>{formatQtyNum(selectedReturnAlloc.issued_quantity)}</strong></span>
              <span>Already Returned: <strong>{formatQtyNum(selectedReturnAlloc.returned_quantity)}</strong></span>
              <span>Remaining: <strong>{formatQtyNum(selectedReturnAlloc.remaining_returnable_quantity)}</strong></span>
              <span>Locked Cost: <strong>{formatRateINR(selectedReturnAlloc.locked_unit_cost)}</strong></span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="font-semibold text-stone-700">Return Qty *</span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                max={selectedReturnAlloc ? selectedReturnAlloc.remaining_returnable_quantity : undefined}
                required
                value={retQty}
                onChange={(e) => setRetQty(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Return Date *</span>
              <input
                type="date"
                required
                value={retDate}
                onChange={(e) => setRetDate(e.target.value)}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
          </div>
          <label className="block">
            <span className="font-semibold text-stone-700">Return Reason *</span>
            <select
              value={retReason}
              onChange={(e) => setRetReason(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
            >
              {WOOD_RETURN_REASONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="font-semibold text-stone-700">Notes</span>
            <input
              type="text"
              value={retNotes}
              onChange={(e) => setRetNotes(e.target.value)}
              placeholder="Optional return inspection note"
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <div className="flex justify-end pt-1">
            <button
              type="submit"
              disabled={submitting || !retAllocId}
              className="px-4 py-2 rounded-lg bg-sky-700 text-white font-semibold hover:bg-sky-800 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Returning...' : 'Return to Stock'}
            </button>
          </div>
        </form>
      </div>

      {/* Recent Consumption & Return Ledger Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-2.5 border-b border-stone-200 bg-[#faf7f4] text-xs font-bold text-stone-900 uppercase">
          Recent Wood Consumption & Returns ({recentOps.length})
        </div>
        {recentOps.length === 0 ? (
          <HardwareEmptyState
            icon={<Hammer size={20} />}
            title="No Wood consumption or return logs yet"
            description="Issue wood to an OrderFlow product line or log direct workshop usage above."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-stone-50 border-b border-stone-200 text-[11px] text-stone-600 uppercase">
                  <th className="py-2 px-3.5">Date</th>
                  <th className="py-2 px-3">Type</th>
                  <th className="py-2 px-3">Material</th>
                  <th className="py-2 px-3">Order / Article</th>
                  <th className="py-2 px-3 text-right">Qty</th>
                  <th className="py-2 px-3 text-right">Locked Rate</th>
                  <th className="py-2 px-3 text-right">Total Cost</th>
                  <th className="py-2 px-3">Reason / Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {recentOps.slice(0, 40).map((tx) => (
                  <tr key={tx.id}>
                    <td className="py-2 px-3.5">{formatDateShort(tx.transaction_date)}</td>
                    <td className="py-2 px-3">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${
                          tx.tx_type === 'CONSUMPTION'
                            ? 'bg-orange-50 text-orange-800 border-orange-200'
                            : tx.tx_type === 'RETURN'
                            ? 'bg-sky-50 text-sky-800 border-sky-200'
                            : 'bg-stone-100 text-stone-700 border-stone-200'
                        }`}
                      >
                        {tx.tx_type}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-semibold text-stone-900">{tx.item_name}</td>
                    <td className="py-2 px-3 font-mono text-stone-700">{tx.article_no || tx.order_id || '—'}</td>
                    <td className="py-2 px-3 text-right font-bold tabular-nums">
                      {tx.signed_quantity > 0 ? `+${formatQtyNum(tx.signed_quantity)}` : formatQtyNum(tx.signed_quantity)}
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums">{formatRateINR(tx.unit_cost)}</td>
                    <td className="py-2 px-3 text-right font-semibold tabular-nums">{formatINR(tx.total_cost_excl_gst)}</td>
                    <td className="py-2 px-3 text-stone-600">{tx.reason || tx.notes || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
