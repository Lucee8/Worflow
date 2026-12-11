/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { AlertTriangle, Compass } from 'lucide-react';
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
  formatINR,
  formatQtyNum,
  formatRateINR,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
  todayISTDateString,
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
  const [recipientStaffId, setRecipientStaffId] = useState('');
  const [txDate, setTxDate] = useState(todayISTDateString());
  const [overrideReason, setOverrideReason] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [inspectIssue, setInspectIssue] = useState<HardwareLedgerTransaction | null>(null);

  const activeJobs = useMemo(() => {
    const source = workspace.jobs.length > 0 ? workspace.jobs : workspace.jobPickers;
    return source.filter((j) => j.status !== 'Completed');
  }, [workspace.jobs, workspace.jobPickers]);

  const activeItems = useMemo(
    () => workspace.items.filter((i) => !i.is_archived),
    [workspace.items]
  );

  const staffList = useMemo(() => {
    const ledgerSource =
      workspace.issueLedger.length > 0 ? workspace.issueLedger : workspace.ledger;
    return deriveHardwareStaffDirectory(
      workspace.linkedUsers,
      ledgerSource,
      workspace.staff,
      workspace.permissionProfiles,
      workspace.staffPickers
    ).filter((s) => s.is_active);
  }, [
    workspace.linkedUsers,
    workspace.issueLedger,
    workspace.ledger,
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

  const lockedCostPreview = useMemo(() => {
    if (!selectedItem || !Number.isFinite(Number(issueQty)) || Number(issueQty) <= 0) return 0;
    const rate =
      selectedItem.avg_unit_cost > 0
        ? selectedItem.avg_unit_cost
        : typeof selectedItem.latest_unit_cost === 'number' && Number.isFinite(selectedItem.latest_unit_cost)
        ? selectedItem.latest_unit_cost
        : selectedItem.unit_cost ?? 0;
    return roundCurrency(Number(issueQty) * rate);
  }, [selectedItem, issueQty]);

  const recentIssues = useMemo(() => {
    const source = workspace.issueLedger.length > 0 ? workspace.issueLedger : workspace.ledger;
    return source.filter((tx) => tx.tx_type === 'ISSUE').slice(0, 20);
  }, [workspace.issueLedger, workspace.ledger]);

  const itemUnitById = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of workspace.items) map.set(i.id, i.unit || 'pcs');
    return map;
  }, [workspace.items]);

  const handleSubmitIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !selectedJobId || !selectedItemId || !canIssue) return;
    if (willGoNegative && !canOverrideNegative) return;

    setSubmitting(true);
    try {
      const staff = staffList.find((s) => s.id === recipientStaffId);
      const res = await recordIssueTransaction({
        actor,
        job_id: selectedJobId,
        item_id: selectedItemId,
        quantity: Number(issueQty),
        transaction_date: txDate,
        staff_id: staff?.id,
        staff_name: staff?.name,
        override_reason: willGoNegative ? overrideReason : undefined,
        notes: notes.trim() || undefined,
      });

      onFeedback({
        type: 'success',
        message: `Issued ${formatQtyNum(res.ledgerTx.quantity)} ${res.item.unit} of ${res.item.name} to ${res.job?.job_number || ''} @ locked rate ${formatRateINR(res.ledgerTx.unit_cost)}.`,
      });
      setIssueQty(1);
      setOverrideReason('');
      setNotes('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-5 gap-5 items-start">
      {/* Left Form Panel */}
      <form
        onSubmit={handleSubmitIssue}
        className="xl:col-span-2 bg-white border border-stone-200 rounded-xl p-5 space-y-4 text-xs"
      >
        <div>
          <h4 className="text-sm font-bold text-stone-900">Issue Hardware to Job</h4>
          <p className="text-[11px] text-stone-500 mt-0.5">
            Issue cost locks at the current weighted average cost upon confirmation.
          </p>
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
          <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 grid grid-cols-2 gap-3">
            <div>
              <div className="text-[11px] text-stone-500">Available Stock</div>
              <div
                className={`font-mono font-bold text-sm ${
                  selectedItem.available_stock <= 0 ? 'text-red-700' : 'text-stone-900'
                }`}
              >
                {formatQtyNum(selectedItem.available_stock)} {selectedItem.unit}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-stone-500">Weighted Avg. Cost</div>
              <div className="font-mono font-bold text-sm text-stone-900">
                {formatRateINR(selectedItem.avg_unit_cost)}
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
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
          <label className="block font-semibold text-stone-700 mb-1">Recipient Staff</label>
          <select
            disabled={!canIssue}
            value={recipientStaffId}
            onChange={(e) => setRecipientStaffId(e.target.value)}
            className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
          >
            <option value="">-- Optional workshop recipient --</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.designation})
              </option>
            ))}
          </select>
        </div>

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

        <div className="p-3 rounded-lg bg-[#faf7f4] border border-stone-200 flex items-center justify-between">
          <div>
            <div className="font-semibold text-stone-800">Calculated Issue Cost (Locked)</div>
            <div className="text-[11px] text-stone-500">Quantity × Weighted Avg. Cost</div>
          </div>
          <div className="text-base font-mono font-bold text-[#7c2d12]">
            {formatINR(lockedCostPreview, 2)}
          </div>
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
      <div className="xl:col-span-3 bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-stone-200 bg-[#faf7f4] flex items-center justify-between">
          <h4 className="text-xs font-bold text-stone-900">Recent Hardware Issues</h4>
          <span className="text-[11px] text-stone-500">Click a transaction to inspect locked cost</span>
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
                  <th className="py-2.5 px-3.5">Txn ID</th>
                  <th className="py-2.5 px-3">Job / Order</th>
                  <th className="py-2.5 px-3">Hardware Item</th>
                  <th className="py-2.5 px-3 text-right">Qty</th>
                  <th className="py-2.5 px-3 text-right">Locked Cost</th>
                  <th className="py-2.5 px-3">Type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {recentIssues.map((tx) => {
                  const unit = itemUnitById.get(tx.item_id) || 'pcs';
                  return (
                    <tr
                      key={tx.id}
                      onClick={() => setInspectIssue(tx)}
                      className="hover:bg-stone-50 cursor-pointer"
                    >
                      <td className="py-2.5 px-3.5 font-mono text-[11px] font-bold text-[#7c2d12] whitespace-nowrap">
                        {tx.id.slice(0, 14)}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-stone-700 whitespace-nowrap">
                        {tx.job_number || '—'} · {tx.article_no || tx.order_id || ''}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-stone-900">{tx.item_name}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap">
                        {formatQtyNum(tx.quantity)} {unit}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900 whitespace-nowrap">
                        {formatINR(tx.total_cost_excl_gst, 2)}
                      </td>
                      <td className="py-2.5 px-3">
                        <LedgerTxTypeBadge
                          txType={tx.tx_type}
                          negativeOverride={tx.negative_stock_override}
                        />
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
        title={`Issue Transaction · ${inspectIssue?.id || ''}`}
        subtitle={`${inspectIssue?.item_name || ''} · ${formatDateShort(inspectIssue?.transaction_date)}`}
        onClose={() => setInspectIssue(null)}
        maxWidthClass="max-w-lg"
      >
        {inspectIssue && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-[#faf7f4] border border-stone-200">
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
                <div className="text-[11px] text-stone-500">Job / Order</div>
                <div className="font-mono font-semibold text-stone-900">
                  {inspectIssue.job_number || '—'} · {inspectIssue.article_no || inspectIssue.order_id || '—'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Recipient Staff</div>
                <div className="font-semibold text-stone-900">
                  {inspectIssue.staff_name || inspectIssue.created_by_name || '—'}
                </div>
              </div>
            </div>
            {inspectIssue.negative_stock_override && (
              <FeedbackBanner
                type="warning"
                message={`Negative-Stock Override Reason: ${inspectIssue.override_reason || 'Recorded on ledger'}`}
              />
            )}
            {inspectIssue.notes && (
              <div className="p-2.5 rounded border border-stone-200 text-stone-700">
                <span className="font-semibold">Notes:</span> {inspectIssue.notes}
              </div>
            )}
          </div>
        )}
      </HardwareModal>
    </div>
  );
}
