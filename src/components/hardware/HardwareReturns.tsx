/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import { roundCurrency, roundQty } from '../hardwareAccounting';
import { hasHardwareCapability } from '../hardwarePermissions';
import { HardwarePermissionsMap } from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
} from './HardwareUICommon';
import {
  deriveHardwareStaffDirectory,
  formatDateShort,
  formatHardwareActivityNotes,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HARDWARE_RETURN_REASONS,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  parseHardwareActivityMeta,
  recordReturnWithReasonBoundary,
  todayISTDateString,
} from './hardwareUIServiceBoundary';

interface HardwareReturnsProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwareReturns({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareReturnsProps) {
  const canReturn = isSuperAdmin || hasHardwareCapability(permissions, 'returns.create');

  const [selectedAllocId, setSelectedAllocId] = useState('');
  const [returnQty, setReturnQty] = useState<number>(1);
  const [reasonChoice, setReasonChoice] = useState(HARDWARE_RETURN_REASONS[0]);
  const [customReason, setCustomReason] = useState('');
  const [notes, setNotes] = useState('');
  const [staffId, setStaffId] = useState('');
  const [customReturnedBy, setCustomReturnedBy] = useState('');
  const [receivedBy, setReceivedBy] = useState(actor?.name || '');
  const [receivedByDirty, setReceivedByDirty] = useState(false);
  const [txDate, setTxDate] = useState(todayISTDateString());
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!receivedByDirty && actor?.name) {
      setReceivedBy(actor.name);
    }
  }, [actor?.name, receivedByDirty]);

  const completedJobIds = useMemo(() => {
    const set = new Set<string>();
    const jobSource = workspace.jobs.length > 0 ? workspace.jobs : workspace.jobPickers;
    for (const j of jobSource) {
      if (j.status === 'Completed') set.add(j.id);
    }
    return set;
  }, [workspace.jobs, workspace.jobPickers]);

  const itemById = useMemo(() => {
    const map = new Map<string, (typeof workspace.items)[number]>();
    for (const i of workspace.items) map.set(i.id, i);
    return map;
  }, [workspace.items]);

  const returnableAllocations = useMemo(
    () =>
      workspace.allocations.filter(
        (alloc) =>
          !alloc.is_reversed &&
          roundQty(alloc.remaining_returnable_quantity) > 0 &&
          (!alloc.job_id || !completedJobIds.has(alloc.job_id))
      ),
    [workspace.allocations, completedJobIds]
  );

  const selectedAlloc = useMemo(
    () => returnableAllocations.find((a) => a.id === selectedAllocId) || null,
    [returnableAllocations, selectedAllocId]
  );

  const selectedItem = selectedAlloc ? itemById.get(selectedAlloc.item_id) || null : null;
  const selectedUnit = selectedItem?.unit || 'pcs';

  const selectedLatestRate = useMemo(() => {
    if (!selectedAlloc) return 0;
    if (
      selectedItem &&
      typeof selectedItem.latest_unit_cost === 'number' &&
      Number.isFinite(selectedItem.latest_unit_cost) &&
      selectedItem.latest_unit_cost > 0
    ) {
      return selectedItem.latest_unit_cost;
    }
    return selectedItem?.avg_unit_cost ?? Number(selectedAlloc.locked_unit_cost || 0);
  }, [selectedAlloc, selectedItem]);

  const staffList = useMemo(() => {
    const ledgerSource =
      workspace.returnLedger.length > 0 ? workspace.returnLedger : workspace.ledger;
    return deriveHardwareStaffDirectory(
      workspace.linkedUsers,
      ledgerSource,
      workspace.staff,
      workspace.permissionProfiles,
      workspace.staffPickers
    ).filter((s) => s.is_active);
  }, [
    workspace.linkedUsers,
    workspace.returnLedger,
    workspace.ledger,
    workspace.staff,
    workspace.permissionProfiles,
    workspace.staffPickers,
  ]);

  const returnHistory = useMemo(() => {
    const source = workspace.returnLedger.length > 0 ? workspace.returnLedger : workspace.ledger;
    return source.filter((tx) => tx.tx_type === 'RETURN').slice(0, 25);
  }, [workspace.returnLedger, workspace.ledger]);

  const creditPreview = useMemo(() => {
    if (!selectedAlloc || !Number.isFinite(Number(returnQty)) || Number(returnQty) <= 0) return 0;
    return roundCurrency(Number(returnQty) * (Number(selectedAlloc.locked_unit_cost) || 0));
  }, [selectedAlloc, returnQty]);

  const latestValuePreview = useMemo(() => {
    if (!selectedAlloc || !Number.isFinite(Number(returnQty)) || Number(returnQty) <= 0) return 0;
    return roundCurrency(Number(returnQty) * selectedLatestRate);
  }, [selectedAlloc, returnQty, selectedLatestRate]);

  const overReturnError =
    selectedAlloc && Number(returnQty) > selectedAlloc.remaining_returnable_quantity
      ? `Return quantity cannot exceed unreturned balance (${formatQtyNum(
          selectedAlloc.remaining_returnable_quantity
        )} ${selectedUnit}).`
      : null;

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !selectedAlloc || overReturnError || !canReturn) return;
    const effectiveReason =
      reasonChoice === '__custom__' ? customReason.trim() : reasonChoice.trim();
    setSubmitting(true);
    try {
      let resolvedStaffId: string | undefined;
      let resolvedStaffName: string | undefined;
      if (staffId === '__custom__') {
        const cleanCustom = customReturnedBy.trim();
        if (cleanCustom) {
          const matched = staffList.find(
            (s) => s.name.trim().toLowerCase() === cleanCustom.toLowerCase()
          );
          resolvedStaffId = matched?.id;
          resolvedStaffName = matched?.name || cleanCustom;
        }
      } else if (staffId) {
        const staff = staffList.find((s) => s.id === staffId);
        resolvedStaffId = staff?.id;
        resolvedStaffName = staff?.name;
      }

      const encodedNotes = formatHardwareActivityNotes({
        receivedBy: receivedBy.trim() || undefined,
        userNotes: notes.trim() || undefined,
      });

      const res = await recordReturnWithReasonBoundary({
        actor,
        original_issue_tx_id: selectedAlloc.issue_tx_id,
        quantity: Number(returnQty),
        reason: effectiveReason,
        notes: encodedNotes,
        transaction_date: txDate,
        staff_id: resolvedStaffId,
        staff_name: resolvedStaffName,
      });
      onFeedback({
        type: 'success',
        message: `Returned ${formatQtyNum(res.ledgerTx.quantity)} ${res.item.unit} of ${res.item.name} at locked rate ${formatRateINR(res.ledgerTx.unit_cost)}.`,
      });
      setSelectedAllocId('');
      setReturnQty(1);
      setCustomReason('');
      setNotes('');
      setCustomReturnedBy('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left Form Panel */}
      <form
        onSubmit={handleSubmitReturn}
        className="xl:col-span-4 bg-white border border-stone-200 rounded-xl p-5 space-y-4 text-xs"
      >
        <div>
          <h4 className="text-sm font-bold text-stone-900">Record Hardware Return</h4>
          <p className="text-[11px] text-stone-500 mt-0.5">
            Log against the original issue &amp; job so stock and job cost stay accurate.
          </p>
        </div>

        <div>
          <label className="block font-semibold text-stone-700 mb-1">
            Original Issue Allocation *
          </label>
          <select
            required
            disabled={!canReturn}
            value={selectedAllocId}
            onChange={(e) => {
              setSelectedAllocId(e.target.value);
              setReturnQty(1);
            }}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          >
            <option value="">-- Select returnable issue allocation --</option>
            {returnableAllocations.map((alloc) => {
              const unit = itemById.get(alloc.item_id)?.unit || 'pcs';
              return (
                <option key={alloc.id} value={alloc.id}>
                  {alloc.issue_tx_id.slice(0, 12)} · {alloc.job_number || 'Direct'} · {alloc.item_name} ({formatQtyNum(alloc.remaining_returnable_quantity)} {unit} left)
                </option>
              );
            })}
          </select>
        </div>

        {selectedAlloc && (
          <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 grid grid-cols-3 gap-2">
            <div>
              <div className="text-[11px] text-stone-500">Issued</div>
              <div className="font-mono font-bold text-stone-900">
                {formatQtyNum(selectedAlloc.issued_quantity)} {selectedUnit}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Unreturned</div>
              <div className="font-mono font-bold text-[#7c2d12]">
                {formatQtyNum(selectedAlloc.remaining_returnable_quantity)} {selectedUnit}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Locked Cost</div>
              <div className="font-mono font-bold text-stone-900">
                {formatRateINR(selectedAlloc.locked_unit_cost)}
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Return Quantity *</label>
            <input
              type="number"
              min={0.0001}
              max={selectedAlloc?.remaining_returnable_quantity}
              step="any"
              required
              disabled={!canReturn || !selectedAlloc}
              value={returnQty}
              onChange={(e) => setReturnQty(Number(e.target.value))}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Return Date *</label>
            <input
              type="date"
              required
              disabled={!canReturn}
              value={txDate}
              onChange={(e) => setTxDate(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        </div>

        {overReturnError && <FeedbackBanner type="error" message={overReturnError} />}

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Return Reason *</label>
          <select
            required
            disabled={!canReturn}
            value={reasonChoice}
            onChange={(e) => setReasonChoice(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          >
            {HARDWARE_RETURN_REASONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
            <option value="__custom__">Other reason (specify)...</option>
          </select>
        </div>

        {reasonChoice === '__custom__' && (
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Specify Reason *</label>
            <input
              type="text"
              required
              minLength={3}
              disabled={!canReturn}
              placeholder="Enter reason for hardware return..."
              value={customReason}
              onChange={(e) => setCustomReason(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Returned By</label>
            <select
              disabled={!canReturn}
              value={staffId}
              onChange={(e) => setStaffId(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            >
              <option value="">-- Select staff --</option>
              {staffList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.designation})
                </option>
              ))}
              <option value="__custom__">+ Type new name...</option>
            </select>
          </div>
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Received By</label>
            <input
              type="text"
              disabled={!canReturn}
              placeholder="e.g. Suresh"
              value={receivedBy}
              onChange={(e) => {
                setReceivedByDirty(true);
                setReceivedBy(e.target.value);
              }}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        </div>

        {staffId === '__custom__' && (
          <div>
            <label className="block font-semibold text-stone-700 mb-1">
              Returned By Name (Custom) *
            </label>
            <input
              type="text"
              required
              disabled={!canReturn}
              placeholder="Type staff name returning hardware..."
              value={customReturnedBy}
              onChange={(e) => setCustomReturnedBy(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        )}

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Notes (Optional)</label>
          <input
            type="text"
            disabled={!canReturn}
            placeholder="Optional inspection or bin return remarks..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          />
        </div>

        {selectedAlloc && (
          <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 space-y-1.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-semibold text-stone-800">Return Credit Value</div>
                <div className="text-[11px] text-stone-500">Quantity × Original Locked Cost</div>
              </div>
              <div className="text-base font-mono font-bold text-emerald-700">
                {formatINR(creditPreview, 2)}
              </div>
            </div>
            <div className="flex items-center justify-between text-[11px] text-stone-600 pt-1 border-t border-stone-200/70">
              <span>Value at Latest Rate ({formatRateINR(selectedLatestRate)}/unit)</span>
              <span className="font-mono font-semibold text-stone-800">
                {formatINR(latestValuePreview, 2)}
              </span>
            </div>
          </div>
        )}

        {canReturn ? (
          <button
            type="submit"
            disabled={submitting || !selectedAlloc || Boolean(overReturnError)}
            className="w-full py-2.5 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold transition cursor-pointer disabled:opacity-50"
          >
            {submitting ? 'Confirming Return...' : 'Confirm Hardware Return'}
          </button>
        ) : (
          <FeedbackBanner
            type="info"
            message="The returns.create Hardware capability is required to record hardware returns."
          />
        )}
      </form>

      {/* Right Return History Table */}
      <div className="xl:col-span-8 bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4] flex items-center justify-between">
          <h4 className="text-xs font-bold text-stone-900">Return History</h4>
          <span className="text-[11px] text-stone-500">Credited at original locked issue cost</span>
        </div>

        {returnHistory.length === 0 ? (
          <HardwareEmptyState
            icon={<RotateCcw size={20} />}
            title="No hardware returns recorded"
            description="Returned items credit the linked Hardware Job and restore stock at the locked original issue cost."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-stone-200 bg-[#faf7f4]/50 text-stone-500 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Hardware Item</th>
                  <th className="py-2.5 px-3 text-right">Qty Returned</th>
                  <th className="py-2.5 px-3">Job / Orig. Issue</th>
                  <th className="py-2.5 px-3">Returned / Received By</th>
                  <th className="py-2.5 px-3 text-right">Credit Value</th>
                  <th className="py-2.5 px-3 text-right">At Latest Rate</th>
                  <th className="py-2.5 px-3">Reason / Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {returnHistory.map((tx) => {
                  const item = itemById.get(tx.item_id);
                  const unit = item?.unit || 'pcs';
                  const meta = parseHardwareActivityMeta(tx.notes);
                  const itemLatestRate = item
                    ? typeof item.latest_unit_cost === 'number' && item.latest_unit_cost > 0
                      ? item.latest_unit_cost
                      : item.avg_unit_cost ?? tx.unit_cost
                    : tx.unit_cost;
                  const latestValue = roundCurrency((Number(tx.quantity) || 0) * itemLatestRate);

                  return (
                    <tr key={tx.id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap tabular-nums">
                        {formatDateShort(tx.transaction_date)}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-stone-900">{tx.item_name}</div>
                        <div className="text-[10px] font-mono text-stone-400">
                          {item?.item_code || tx.item_code || tx.item_id}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-700 whitespace-nowrap tabular-nums">
                        +{formatQtyNum(tx.quantity)} {unit}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-stone-700 whitespace-nowrap">
                        <div>{tx.job_number || 'Direct'}</div>
                        <div className="text-[10px] text-stone-400">
                          {(tx.original_issue_tx_id || tx.id).slice(0, 12)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-medium text-stone-800">{tx.staff_name || '—'}</div>
                        {meta.receivedBy && (
                          <div className="text-[10px] text-stone-500">Recv: {meta.receivedBy}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                        <div className="font-semibold text-stone-900">
                          {formatINR(tx.total_cost_excl_gst, 2)}
                        </div>
                        <div className="text-[10px] text-stone-500">
                          @ {formatRateINR(tx.unit_cost)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                        <div className="font-semibold text-stone-800">
                          {formatINR(latestValue, 2)}
                        </div>
                        <div className="text-[10px] text-stone-500">
                          @ {formatRateINR(itemLatestRate)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-stone-600">
                        <div>{tx.reason || '—'}</div>
                        {meta.cleanNotes && meta.cleanNotes !== tx.reason && (
                          <div className="text-[11px] text-stone-400">{meta.cleanNotes}</div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
