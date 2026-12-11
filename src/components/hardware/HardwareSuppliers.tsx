/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import { Edit3, Eye, Plus, Search, Truck } from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import { upsertHardwareSupplierTransaction } from '../../db/hardwareService';
import { hasAnyHardwareCapability, hasHardwareCapability } from '../hardwarePermissions';
import { HardwarePermissionsMap, HardwareSupplier } from '../../types';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
} from './HardwareUICommon';
import {
  buildReversedTxIdMap,
  formatDateShort,
  formatINR,
  groupPurchaseLedgerInvoices,
  HardwareWorkspaceState,
  parseFriendlyHardwareError,
} from './hardwareUIServiceBoundary';

interface HardwareSuppliersProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
}

export default function HardwareSuppliers({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  onFeedback,
}: HardwareSuppliersProps) {
  const canManageSuppliers = isSuperAdmin || hasHardwareCapability(permissions, 'suppliers.manage');
  const canViewPurchaseHistory =
    isSuperAdmin || hasAnyHardwareCapability(permissions, ['purchases.view', 'reports.view', 'ledger.view']);

  const [search, setSearch] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSupplier, setEditingSupplier] = useState<HardwareSupplier | null>(null);
  const [viewSupplier, setViewSupplier] = useState<HardwareSupplier | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [form, setForm] = useState({
    name: '',
    gst_number: '',
    contact_person: '',
    phone: '',
    email: '',
    address: '',
    notes: '',
    is_active: true,
  });

  const purchaseLedgerSource = useMemo(
    () => (workspace.purchaseLedger.length > 0 ? workspace.purchaseLedger : workspace.ledger),
    [workspace.purchaseLedger, workspace.ledger]
  );

  const reversedMap = useMemo(
    () => buildReversedTxIdMap(purchaseLedgerSource),
    [purchaseLedgerSource]
  );
  const invoices = useMemo(
    () => (canViewPurchaseHistory ? groupPurchaseLedgerInvoices(purchaseLedgerSource, reversedMap) : []),
    [canViewPurchaseHistory, purchaseLedgerSource, reversedMap]
  );

  const invoiceStatsBySupplierKey = useMemo(() => {
    const map = new Map<string, { count: number; totalValue: number; list: typeof invoices }>();
    for (const inv of invoices) {
      if (inv.status === 'Reversed') continue;
      const keys = [inv.supplier_id, inv.supplier_name.toLowerCase()].filter(Boolean) as string[];
      for (const k of keys) {
        const entry = map.get(k) || { count: 0, totalValue: 0, list: [] };
        entry.count += 1;
        entry.totalValue += inv.taxable_value;
        entry.list.push(inv);
        map.set(k, entry);
      }
    }
    return map;
  }, [invoices]);

  const filteredSuppliers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspace.suppliers.filter((sup) => {
      if (!q) return true;
      const hay = `${sup.name} ${sup.gst_number || ''} ${sup.contact_person || ''} ${sup.phone || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [workspace.suppliers, search]);

  const openCreateModal = () => {
    if (!canManageSuppliers) return;
    setEditingSupplier(null);
    setForm({
      name: '',
      gst_number: '',
      contact_person: '',
      phone: '',
      email: '',
      address: '',
      notes: '',
      is_active: true,
    });
    setModalOpen(true);
  };

  const openEditModal = (sup: HardwareSupplier) => {
    if (!canManageSuppliers) return;
    setEditingSupplier(sup);
    setForm({
      name: sup.name,
      gst_number: sup.gst_number || '',
      contact_person: sup.contact_person || '',
      phone: sup.phone || '',
      email: sup.email || '',
      address: sup.address || '',
      notes: sup.notes || '',
      is_active: sup.is_active,
    });
    setModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canManageSuppliers) return;
    setSubmitting(true);
    try {
      const saved = await upsertHardwareSupplierTransaction({
        actor,
        id: editingSupplier?.id,
        name: form.name,
        gst_number: form.gst_number,
        contact_person: form.contact_person,
        phone: form.phone,
        email: form.email,
        address: form.address,
        notes: form.notes,
        is_active: form.is_active,
      });
      onFeedback({
        type: 'success',
        message: `${editingSupplier ? 'Updated' : 'Added'} hardware supplier ${saved.name}.`,
      });
      setModalOpen(false);
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const viewStats = viewSupplier
    ? invoiceStatsBySupplierKey.get(viewSupplier.id) ||
      invoiceStatsBySupplierKey.get(viewSupplier.name.toLowerCase()) || {
        count: 0,
        totalValue: 0,
        list: [],
      }
    : null;

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white border border-stone-200 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search supplier or GSTIN..."
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-[#7c2d12]"
          />
        </div>

        {canManageSuppliers && (
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-bold transition cursor-pointer shrink-0"
          >
            <Plus size={14} />
            Add Supplier
          </button>
        )}
      </div>

      {/* Suppliers Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredSuppliers.length === 0 ? (
          <HardwareEmptyState
            icon={<Truck size={20} />}
            title="No hardware suppliers registered"
            description="Add approved hardware vendors with GSTIN and contact details for clean purchase tracking."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                  <th className="py-2.5 px-3.5">Supplier Name</th>
                  <th className="py-2.5 px-3">GSTIN</th>
                  <th className="py-2.5 px-3">Contact Person</th>
                  <th className="py-2.5 px-3">Phone</th>
                  <th className="py-2.5 px-3 text-right">Invoices</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {filteredSuppliers.map((sup) => {
                  const stats =
                    invoiceStatsBySupplierKey.get(sup.id) ||
                    invoiceStatsBySupplierKey.get(sup.name.toLowerCase());
                  return (
                    <tr key={sup.id} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-3.5 font-semibold text-[#7c2d12]">
                        {sup.name}
                        {!sup.is_active && (
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-stone-200 text-stone-700 text-[10px]">
                            Inactive
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-stone-700">
                        {sup.gst_number || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-stone-800">{sup.contact_person || '—'}</td>
                      <td className="py-2.5 px-3 font-mono text-stone-700">{sup.phone || '—'}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-stone-900">
                        {canViewPurchaseHistory ? stats?.count ?? 0 : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => setViewSupplier(sup)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-stone-700 hover:text-[#7c2d12] cursor-pointer"
                          >
                            <Eye size={13} /> View
                          </button>
                          {canManageSuppliers && (
                            <button
                              type="button"
                              onClick={() => openEditModal(sup)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-stone-700 hover:text-[#7c2d12] cursor-pointer"
                            >
                              <Edit3 size={13} /> Edit
                            </button>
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

      {/* Add / Edit Supplier Modal */}
      {canManageSuppliers && (
        <HardwareModal
          open={modalOpen}
          title={editingSupplier ? `Edit Supplier · ${editingSupplier.name}` : 'Add Hardware Supplier'}
          subtitle="Maintains vendor master metadata in mrp_hardware_suppliers"
          onClose={() => setModalOpen(false)}
        >
          <form onSubmit={handleSubmit} className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Supplier Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Hettich India Pvt Ltd"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">GSTIN</label>
                <input
                  type="text"
                  placeholder="e.g. 27AABCH4210F1Z9"
                  value={form.gst_number}
                  onChange={(e) => setForm({ ...form, gst_number: e.target.value.toUpperCase() })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Contact Person</label>
                <input
                  type="text"
                  placeholder="Account representative"
                  value={form.contact_person}
                  onChange={(e) => setForm({ ...form, contact_person: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Phone</label>
                <input
                  type="text"
                  placeholder="+91 ..."
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Email</label>
                <input
                  type="email"
                  placeholder="vendor@example.com"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-stone-700 mb-1">Address</label>
                <input
                  type="text"
                  placeholder="City / Industrial Estate"
                  value={form.address}
                  onChange={(e) => setForm({ ...form, address: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold text-stone-700 mb-1">Notes</label>
              <textarea
                rows={2}
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>

            <label className="inline-flex items-center gap-2 text-stone-700 cursor-pointer">
              <input
                type="checkbox"
                checked={form.is_active}
                onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
                className="accent-[#7c2d12]"
              />
              Active approved vendor
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Saving...' : editingSupplier ? 'Update Supplier' : 'Add Supplier'}
              </button>
            </div>
          </form>
        </HardwareModal>
      )}

      {/* View Supplier Modal */}
      <HardwareModal
        open={Boolean(viewSupplier)}
        title={viewSupplier?.name || 'Supplier Details'}
        subtitle={viewSupplier?.gst_number ? `GSTIN: ${viewSupplier.gst_number}` : 'Unregistered / No GSTIN'}
        onClose={() => setViewSupplier(null)}
      >
        {viewSupplier && viewStats && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-3 rounded-lg bg-[#faf7f4] border border-stone-200">
              <div>
                <div className="text-[11px] text-stone-500">Contact Person</div>
                <div className="font-semibold text-stone-900">{viewSupplier.contact_person || '—'}</div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Phone</div>
                <div className="font-mono text-stone-900">{viewSupplier.phone || '—'}</div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Active Taxable Spend</div>
                {canViewPurchaseHistory ? (
                  <div className="font-mono font-bold text-[#7c2d12]">
                    {formatINR(viewStats.totalValue, 2)} ({viewStats.count} inv)
                  </div>
                ) : (
                  <div className="text-[11px] font-semibold text-stone-500">
                    Restricted (Requires purchases.view / reports.view)
                  </div>
                )}
              </div>
            </div>

            {!canViewPurchaseHistory ? (
              <FeedbackBanner
                type="info"
                message="Purchase invoice history and vendor spend totals require purchases.view, reports.view, or ledger.view capability."
              />
            ) : viewStats.list.length > 0 ? (
              <div className="overflow-x-auto border border-stone-200 rounded-lg">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-[#faf7f4] border-b border-stone-200 text-stone-500 text-[11px]">
                    <tr>
                      <th className="py-2 px-3">Invoice #</th>
                      <th className="py-2 px-3">Date</th>
                      <th className="py-2 px-3">Lines</th>
                      <th className="py-2 px-3 text-right">Taxable</th>
                      <th className="py-2 px-3 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {viewStats.list.map((inv) => (
                      <tr key={inv.groupKey}>
                        <td className="py-2 px-3 font-mono font-bold text-[#7c2d12]">
                          {inv.has_invoice_no ? inv.invoice_no : inv.invoice_no.slice(0, 12)}
                        </td>
                        <td className="py-2 px-3">{formatDateShort(inv.purchase_date)}</td>
                        <td className="py-2 px-3">{inv.line_count}</td>
                        <td className="py-2 px-3 text-right font-mono">{formatINR(inv.taxable_value, 2)}</td>
                        <td className="py-2 px-3 text-right font-mono font-semibold">{formatINR(inv.total_amount, 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="p-6 text-center border border-stone-200 rounded-lg text-stone-500">
                No active purchase invoices recorded for this supplier yet.
              </div>
            )}
          </div>
        )}
      </HardwareModal>
    </div>
  );
}
