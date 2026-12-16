/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Compass } from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import { recordIssueTransaction } from '../../db/hardwareService';
import { roundCurrency, roundQty } from '../hardwareAccounting';
import { hasHardwareCapability } from '../hardwarePermissions';
import { HardwareLedgerTransaction, HardwarePermissionsMap } from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  LedgerTxTypeBadge,
} from './HardwareUICommon';
import {
  deriveHardwareStaffDirectory,
  formatDateShort,
  formatHardwareActivityNotes,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  parseHardwareActivityMeta,
  suggestNextIssueSlipNo,
  todayISTDateString,
  validateIssueRowCheck,
} from './hardwareUIServiceBoundary';

interface HardwareIssuesProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwareIssues({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareIssuesProps) {
  const canIssue = isSuperAdmin || hasHardwareCapability(permissions, 'issues.create');
  const canOverrideNegative =
    isSuperAdmin || hasHardwareCapability(permissions, 'issues.override_negative');

  const [selectedJobId, setSelectedJobId] = useState('');
  const [selectedItemId, setSelectedItemId] = useState('');
  const [issueQty, setIssueQty] = useState<number>(1);
  const [slipNo, setSlipNo] = useState('S-001');
  const [slipDirty, setSlipDirty] = useState(false);
  const [recipientStaffId, setRecipientStaffId] = useState('');
  const [customRecipientName, setCustomRecipientName] = useState('');
  const [issuedBy, setIssuedBy] = useState(actor?.name || '');
  const [issuedByDirty, setIssuedByDirty] = useState(false);
  const [txDate, setTxDate] = useState(todayISTDateString());
  const [overrideReason, setOverrideReason] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [inspectIssue, setInspectIssue] = useState<HardwareLedgerTransaction | null>(null);

  const issueLedgerSource = useMemo(
    () => (workspace.issueLedger.length > 0 ? workspace.issueLedger : workspace.ledger),
    [workspace.issueLedger, workspace.ledger]
  );

  const suggestedSlip = useMemo(
    () => suggestNextIssueSlipNo(issueLedgerSource),
    [issueLedgerSource]
  );

  useEffect(() => {
    if (!slipDirty) {
      setSlipNo(suggestedSlip);
    }
  }, [suggestedSlip, slipDirty]);

  useEffect(() => {
    if (!issuedByDirty && actor?.name) {
      setIssuedBy(actor.name);
    }
  }, [actor?.name, issuedByDirty]);

  const activeJobs = useMemo(() => {
    const source = workspace.jobs.length > 0 ? workspace.jobs : workspace.jobPickers;
    return source.filter((j) => j.status !== 'Completed');
  }, [workspace.jobs, workspace.jobPickers]);

  const allJobsById = useMemo(() => {
    const map = new Map<string, { id: string; job_number: string; product_name?: string }>();
    for (const j of workspace.jobPickers) map.set(j.id, j);
    for (const j of workspace.jobs) map.set(j.id, j);
    return map;
  }, [workspace.jobs, workspace.jobPickers]);

  const activeItems = useMemo(
    () => workspace.items.filter((i) => !i.is_archived),
    [workspace.items]
  );

  const itemById = useMemo(() => {
    const map = new Map<string, (typeof workspace.items)[number]>();
    for (const i of workspace.items) map.set(i.id, i);
    return map;
  }, [workspace.items]);

  const staffList = useMemo(() => {
    return deriveHardwareStaffDirectory(
      workspace.linkedUsers,
      issueLedgerSource,
      workspace.staff,
      workspace.permissionProfiles,
      workspace.staffPickers
    ).filter((s) => s.is_active);
  }, [
    workspace.linkedUsers,
    issueLedgerSource,
    workspace.staff,
    workspace.permissionProfiles,
    workspace.staffPickers,
  ]);

  const selectedItem = useMemo(
    () => activeItems.find((i) => i.id === selectedItemId) || null,
    [activeItems, selectedItemId]
  );

  const willGoNegative = useMemo(() => {
    if (!selectedItem) return false;
    return roundQty((Number(selectedItem.available_stock) || 0) - (Number(issueQty) || 0)) < 0;
  }, [selectedItem, issueQty]);

  const selectedAvgRate = useMemo(() => {
    if (!selectedItem) return 0;
    return selectedItem.avg_unit_cost > 0
      ? selectedItem.avg_unit_cost
      : typeof selectedItem.latest_unit_cost === 'number' && Number.isFinite(selectedItem.latest_unit_cost)
      ? selectedItem.latest_unit_cost
      : selectedItem.unit_cost ?? 0;
  }, [selectedItem]);

  const selectedLatestRate = useMemo(() => {
    if (!selectedItem) return 0;
    return typeof selectedItem.latest_unit_cost === 'number' &&
      Number.isFinite(selectedItem.latest_unit_cost) &&
      selectedItem.latest_unit_cost > 0
      ? selectedItem.latest_unit_cost
      : selectedAvgRate;
  }, [selectedItem, selectedAvgRate]);

  const lockedCostPreview = useMemo(() => {
    if (!selectedItem || !Number.isFinite(Number(issueQty)) || Number(issueQty) <= 0) return 0;
    return roundCurrency(Number(issueQty) * selectedAvgRate);
  }, [selectedItem, issueQty, selectedAvgRate]);

  const latestCostPreview = useMemo(() => {
    if (!selectedItem || !Number.isFinite(Number(issueQty)) || Number(issueQty) <= 0) return 0;
    return roundCurrency(Number(issueQty) * selectedLatestRate);
  }, [selectedItem, issueQty, selectedLatestRate]);

  const recentIssues = useMemo(() => {
    return issueLedgerSource.filter((tx) => tx.tx_type === 'ISSUE').slice(0, 25);
  }, [issueLedgerSource]);

  const handleSubmitIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !selectedJobId || !selectedItemId || !canIssue) return;
    if (willGoNegative && !canOverrideNegative) return;

    setSubmitting(true);
    try {
      let resolvedStaffId: string | undefined;
      let resolvedStaffName: string | undefined;

      if (recipientStaffId === '__custom__') {
        const cleanCustom = customRecipientName.trim();
        if (cleanCustom) {
          const matched = staffList.find(
            (s) => s.name.trim().toLowerCase() === cleanCustom.toLowerCase()
          );
          resolvedStaffId = matched?.id;
          resolvedStaffName = matched?.name || cleanCustom;
        }
      } else if (recipientStaffId) {
        const staff = staffList.find((s) => s.id === recipientStaffId);
        resolvedStaffId = staff?.id;
        resolvedStaffName = staff?.name;
      }

      const encodedNotes = formatHardwareActivityNotes({
        slipNo: slipNo.trim() || undefined,
        issuedBy: issuedBy.trim() || undefined,
        userNotes: notes.trim() || undefined,
      });

      const res = await recordIssueTransaction({
        actor,
        job_id: selectedJobId,
        item_id: selectedItemId,
        quantity: Number(issueQty),
        transaction_date: txDate,
        staff_id: resolvedStaffId,
        staff_name: resolvedStaffName,
        override_reason: willGoNegative ? overrideReason : undefined,
        notes: encodedNotes,
      });

      onFeedback({
        type: 'success',
        message: `Issued ${formatQtyNum(res.ledgerTx.quantity)} ${res.item.unit} of ${res.item.name} to ${res.job?.job_number || ''}${slipNo.trim() ? ` (Slip ${slipNo.trim()})` : ''} @ locked rate ${formatRateINR(res.ledgerTx.unit_cost)}.`,
      });
      setIssueQty(1);
      setOverrideReason('');
      setNotes('');
      setCustomRecipientName('');
      setSlipDirty(false);
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const inspectMeta = inspectIssue ? parseHardwareActivityMeta(inspectIssue.notes) : null;
  const inspectCheck = inspectIssue
    ? validateIssueRowCheck(inspectIssue, itemById, allJobsById)
    : null;
  const inspectLatestRate = inspectIssue
    ? (() => {
        const item = itemById.get(inspectIssue.item_id);
        if (!item) return inspectIssue.unit_cost;
        return typeof item.latest_unit_cost === 'number' && item.latest_unit_cost > 0
          ? item.latest_unit_cost
          : item.avg_unit_cost ?? inspectIssue.unit_cost;
      })()
    : 0;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left Form Panel */}
      <form
        onSubmit={handleSubmitIssue}
        className="xl:col-span-4 bg-white border border-stone-200 rounded-xl p-5 space-y-4 text-xs"
      >
        <div>
          <h4 className="text-sm font-bold text-stone-900">Issue Hardware to Job</h4>
          <p className="text-[11px] text-stone-500 mt-0.5">
            No slip, no hardware. Issue cost locks at weighted avg. cost while tracking latest replacement rate.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Issue Slip No</label>
            <input
              type="text"
              disabled={!canIssue}
              placeholder="S-001"
              value={slipNo}
              onChange={(e) => {
                setSlipDirty(true);
                setSlipNo(e.target.value);
              }}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
            />
          </div>
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Issue Date *</label>
            <input
              type="date"
              required
              disabled={!canIssue}
              value={txDate}
              onChange={(e) => setTxDate(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        </div>

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Hardware Job *</label>
          <select
            required
            disabled={!canIssue}
            value={selectedJobId}
            onChange={(e) => setSelectedJobId(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          >
            <option value="">-- Select Active Hardware Job --</option>
            {activeJobs.map((job) => (
              <option key={job.id} value={job.id}>
                {job.job_number} · {job.article_no || job.order_id} · {job.product_name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Hardware Item *</label>
          <select
            required
            disabled={!canIssue}
            value={selectedItemId}
            onChange={(e) => setSelectedItemId(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          >
            <option value="">-- Select Hardware SKU --</option>
            {activeItems.map((item) => (
              <option key={item.id} value={item.id}>
                {item.item_code || item.id} · {item.name}
              </option>
            ))}
          </select>
        </div>

        {selectedItem && (
          <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 grid grid-cols-3 gap-2">
            <div>
              <div className="text-[11px] text-stone-500">Available</div>
              <div
                className={`font-mono font-bold text-xs ${
                  selectedItem.available_stock <= 0 ? 'text-red-700' : 'text-stone-900'
                }`}
              >
                {formatQtyNum(selectedItem.available_stock)} {selectedItem.unit}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Avg Cost</div>
              <div className="font-mono font-bold text-xs text-stone-900">
                {formatRateINR(selectedAvgRate)}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Latest Rate</div>
              <div className="font-mono font-bold text-xs text-[#7c2d12]">
                {formatRateINR(selectedLatestRate)}
              </div>
            </div>
          </div>
        )}

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Issue Quantity *</label>
          <input
            type="number"
            min={0.0001}
            step="any"
            required
            disabled={!canIssue}
            value={issueQty}
            onChange={(e) => setIssueQty(Number(e.target.value))}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Taken By (Recipient)</label>
            <select
              disabled={!canIssue}
              value={recipientStaffId}
              onChange={(e) => setRecipientStaffId(e.target.value)}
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
            <label className="block font-semibold text-stone-700 mb-1">Issued By (Storekeeper)</label>
            <input
              type="text"
              disabled={!canIssue}
              placeholder="e.g. Suresh"
              value={issuedBy}
              onChange={(e) => {
                setIssuedByDirty(true);
                setIssuedBy(e.target.value);
              }}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        </div>

        {recipientStaffId === '__custom__' && (
          <div>
            <label className="block font-semibold text-stone-700 mb-1">
              Recipient Name (Custom) *
            </label>
            <input
              type="text"
              required
              disabled={!canIssue}
              placeholder="Type carpenter or fitter name..."
              value={customRecipientName}
              onChange={(e) => setCustomRecipientName(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
        )}

        {willGoNegative && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 space-y-2">
            <div className="flex items-start gap-2 text-rose-900 font-semibold">
              <AlertTriangle size={15} className="shrink-0 mt-0.5" />
              <span>
                {canOverrideNegative
                  ? 'Negative Stock Override: Issuing exceeds available stock. Audit reason required.'
                  : 'Stock shortage: Issuing below zero requires the issues.override_negative capability.'}
              </span>
            </div>
            {canOverrideNegative && canIssue && (
              <textarea
                required
                minLength={3}
                rows={2}
                placeholder="Mandatory negative-stock override audit reason..."
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-rose-300 rounded-lg text-stone-900"
              />
            )}
          </div>
        )}

        <div>
          <label className="block font-semibold text-stone-700 mb-1">Notes (Optional)</label>
          <input
            type="text"
            disabled={!canIssue}
            placeholder="Cabinet door pack or carpenter batch reference..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          />
        </div>

        <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-semibold text-stone-800">Calculated Issue Cost (Locked)</div>
              <div className="text-[11px] text-stone-500">Quantity × Weighted Avg. Cost</div>
            </div>
            <div className="text-base font-mono font-bold text-[#7c2d12]">
              {formatINR(lockedCostPreview, 2)}
            </div>
          </div>
          {selectedItem && (
            <div className="flex items-center justify-between text-[11px] text-stone-600 pt-1 border-t border-stone-200/70">
              <span>Cost at Latest Rate ({formatRateINR(selectedLatestRate)}/unit)</span>
              <span className="font-mono font-semibold text-stone-800">
                {formatINR(latestCostPreview, 2)}
              </span>
            </div>
          )}
        </div>

        {canIssue ? (
          <button
            type="submit"
            disabled={submitting || !selectedJobId || !selectedItemId || (willGoNegative && !canOverrideNegative)}
            className="w-full py-2.5 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold transition cursor-pointer disabled:opacity-50"
          >
            {submitting ? 'Issuing Hardware...' : 'Confirm & Issue Hardware'}
          </button>
        ) : (
          <FeedbackBanner
            type="info"
            message="The issues.create Hardware capability is required to issue stock to jobs."
          />
        )}
      </form>

      {/* Right Recent Issues Table */}
      <div className="xl:col-span-8 bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4] flex items-center justify-between">
          <h4 className="text-xs font-bold text-stone-900">Recent Hardware Issues</h4>
          <span className="text-[11px] text-stone-500">Click a row to inspect slip, locked cost &amp; check</span>
        </div>

        {recentIssues.length === 0 ? (
          <HardwareEmptyState
            icon={<Compass size={20} />}
            title="No hardware issues recorded yet"
            description="Issues link directly to active Hardware Jobs and lock cost at the item's WMA rate."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-stone-200 bg-[#faf7f4]/50 text-stone-500 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Slip No</th>
                  <th className="py-2.5 px-3">Hardware Item</th>
                  <th className="py-2.5 px-3 text-right">Qty</th>
                  <th className="py-2.5 px-3">Job / Product</th>
                  <th className="py-2.5 px-3">Taken / Issued By</th>
                  <th className="py-2.5 px-3 text-right">Locked Cost</th>
                  <th className="py-2.5 px-3 text-right">At Latest Rate</th>
                  <th className="py-2.5 px-3">Check</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {recentIssues.map((tx) => {
                  const item = itemById.get(tx.item_id);
                  const job = tx.job_id ? allJobsById.get(tx.job_id) : undefined;
                  const unit = item?.unit || 'pcs';
                  const meta = parseHardwareActivityMeta(tx.notes);
                  const check = validateIssueRowCheck(tx, itemById, allJobsById);
                  const itemLatestRate = item
                    ? typeof item.latest_unit_cost === 'number' && item.latest_unit_cost > 0
                      ? item.latest_unit_cost
                      : item.avg_unit_cost ?? tx.unit_cost
                    : tx.unit_cost;
                  const latestCost = roundCurrency((Number(tx.quantity) || 0) * itemLatestRate);

                  return (
                    <tr
                      key={tx.id}
                      onClick={() => setInspectIssue(tx)}
                      className="hover:bg-stone-50 cursor-pointer"
                    >
                      <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap tabular-nums">
                        {formatDateShort(tx.transaction_date)}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] font-bold text-[#7c2d12] whitespace-nowrap">
                        {meta.slipNo || tx.id.slice(0, 10)}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-stone-900">{tx.item_name}</div>
                        <div className="text-[10px] font-mono text-stone-400">
                          {item?.item_code || tx.item_code || tx.item_id}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap tabular-nums">
                        {formatQtyNum(tx.quantity)} {unit}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-mono text-stone-800">{tx.job_number || '—'}</div>
                        <div className="text-[10px] text-stone-500">
                          {job?.product_name || tx.article_no || tx.order_id || ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-medium text-stone-800">{tx.staff_name || '—'}</div>
                        {meta.issuedBy && (
                          <div className="text-[10px] text-stone-500">By {meta.issuedBy}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                        <div className="font-bold text-stone-900">
                          {formatINR(tx.total_cost_excl_gst, 2)}
                        </div>
                        <div className="text-[10px] text-stone-500">
                          @ {formatRateINR(tx.unit_cost)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap tabular-nums">
                        <div className="font-semibold text-stone-800">
                          {formatINR(latestCost, 2)}
                        </div>
                        <div className="text-[10px] text-stone-500">
                          @ {formatRateINR(itemLatestRate)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1">
                          {check.ok ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                              <CheckCircle2 size={10} /> OK
                            </span>
                          ) : (
                            <span
                              title={check.problems.join('; ')}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold"
                            >
                              <AlertTriangle size={10} /> Problem
                            </span>
                          )}
                          {tx.negative_stock_override && (
                            <LedgerTxTypeBadge txType={tx.tx_type} negativeOverride />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Inspect Locked Issue Cost Modal */}
      <HardwareModal
        open={Boolean(inspectIssue)}
        title={`Issue Transaction · ${inspectMeta?.slipNo || inspectIssue?.id || ''}`}
        subtitle={`${inspectIssue?.item_name || ''} · ${formatDateShort(inspectIssue?.transaction_date)}`}
        onClose={() => setInspectIssue(null)}
        maxWidthClass="max-w-lg"
      >
        {inspectIssue && inspectMeta && inspectCheck && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-[#faf7f4] border border-stone-200">
              <div>
                <div className="text-[11px] text-stone-500">Issue Slip No</div>
                <div className="font-mono font-bold text-[#7c2d12]">
                  {inspectMeta.slipNo || inspectIssue.id.slice(0, 14)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Row Check</div>
                <div className="font-bold text-stone-900">
                  {inspectCheck.ok ? 'OK (Verified)' : `Problem: ${inspectCheck.problems.join('; ')}`}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Locked Unit Cost</div>
                <div className="font-mono font-bold text-stone-900">
                  {formatRateINR(inspectIssue.unit_cost)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Total Locked Cost</div>
                <div className="font-mono font-bold text-[#7c2d12]">
                  {formatINR(inspectIssue.total_cost_excl_gst, 2)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Latest Rate / Unit</div>
                <div className="font-mono font-semibold text-stone-900">
                  {formatRateINR(inspectLatestRate)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Cost at Latest Rate</div>
                <div className="font-mono font-semibold text-stone-900">
                  {formatINR(roundCurrency((Number(inspectIssue.quantity) || 0) * inspectLatestRate), 2)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Job / Order</div>
                <div className="font-mono font-semibold text-stone-900">
                  {inspectIssue.job_number || '—'} · {inspectIssue.article_no || inspectIssue.order_id || '—'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Taken By / Issued By</div>
                <div className="font-semibold text-stone-900">
                  {inspectIssue.staff_name || '—'}
                  {inspectMeta.issuedBy ? ` / ${inspectMeta.issuedBy}` : inspectIssue.created_by_name ? ` / ${inspectIssue.created_by_name}` : ''}
                </div>
              </div>
            </div>
            {!inspectCheck.ok && (
              <FeedbackBanner
                type="error"
                message={`Check flagged: ${inspectCheck.problems.join(', ')}`}
              />
            )}
            {inspectIssue.negative_stock_override && (
              <FeedbackBanner
                type="warning"
                message={`Negative-Stock Override Reason: ${inspectIssue.override_reason || 'Recorded on ledger'}`}
              />
            )}
            {inspectMeta.cleanNotes && (
              <div className="p-2.5 rounded border border-stone-200 text-stone-700">
                <span className="font-semibold">Notes:</span> {inspectMeta.cleanNotes}
              </div>
            )}
          </div>
        )}
      </HardwareModal>
    </div>
  );
}
