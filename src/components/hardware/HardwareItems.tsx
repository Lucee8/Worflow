/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Edit3,
  Plus,
  Search,
  SlidersHorizontal,
  TrendingUp,
} from 'lucide-react';
import type { ActivityActorUser } from '../../db/activityService';
import {
  archiveHardwareItemTransaction,
  createHardwareItemTransaction,
  recordAdjustmentTransaction,
  updateHardwareItemMetadataTransaction,
} from '../../db/hardwareService';
import { hasHardwareCapability } from '../hardwarePermissions';
import {
  computeHardwareStockStatus,
  reconcileItemFromLedger,
} from '../hardwareAccounting';
import { HardwareItemV2, HardwarePermissionsMap } from '../../types';
import {
  HardwareEmptyState,
  HardwareModal,
  PaginationFooter,
  StockStatusBadge,
} from './HardwareUICommon';
import {
  canViewHardwareFinancials,
  composeBrandAndRack,
  computeItemWorkbookMetrics,
  formatINR,
  formatQtyNum,
  formatRateINR,
  HARDWARE_CATEGORY_OPTIONS,
  HARDWARE_UNIT_OPTIONS,
  HardwareWorkspaceState,
  parseBrandAndRack,
  parseFriendlyHardwareError,
} from './hardwareUIServiceBoundary';

interface HardwareItemsProps {
  workspace: HardwareWorkspaceState;
  actor: ActivityActorUser | null;
  permissions: HardwarePermissionsMap;
  isSuperAdmin?: boolean;
  initialStatusFilter?: string;
  onFeedback: (fb: { type: 'success' | 'error' | 'info' | 'warning'; message: string }) => void;
  onViewPriceTrend: (itemId: string) => void;
}

export default function HardwareItems({
  workspace,
  actor,
  permissions,
  isSuperAdmin = false,
  initialStatusFilter = 'ALL',
  onFeedback,
  onViewPriceTrend,
}: HardwareItemsProps) {
  const canManage = isSuperAdmin || hasHardwareCapability(permissions, 'items.manage');
  const canArchive = isSuperAdmin || hasHardwareCapability(permissions, 'items.archive');
  const canAdjust = isSuperAdmin || hasHardwareCapability(permissions, 'adjustments.create');
  const canViewLedger = isSuperAdmin || hasHardwareCapability(permissions, 'ledger.view');
  const canViewReports = isSuperAdmin || hasHardwareCapability(permissions, 'reports.view');
  const showValuation = canViewHardwareFinancials(permissions, isSuperAdmin);

  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState(initialStatusFilter || 'ALL');
  const [showArchived, setShowArchived] = useState(false);
  const [showWorkbookCols, setShowWorkbookCols] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  useEffect(() => {
    setStatusFilter(initialStatusFilter || 'ALL');
    setPage(1);
  }, [initialStatusFilter]);

  // Add Item Modal
  const [addOpen, setAddOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [addForm, setAddForm] = useState({
    name: '',
    item_code: '',
    category: 'Hinges',
    brand: '',
    rack_bin: '',
    unit: 'pcs',
    opening_stock: 0,
    opening_unit_cost: 0,
    low_threshold: 10,
    supplier_id: '',
    supplier_name: '',
  });

  // Edit Metadata Modal
  const [editItem, setEditItem] = useState<HardwareItemV2 | null>(null);
  const [editForm, setEditForm] = useState({
    name: '',
    item_code: '',
    category: 'Hinges',
    brand: '',
    rack_bin: '',
    unit: 'pcs',
    low_threshold: 0,
    supplier_id: '',
    supplier_name: '',
  });

  // Adjust Stock Modal (adjustments.create)
  const [adjustItem, setAdjustItem] = useState<HardwareItemV2 | null>(null);
  const [adjustQty, setAdjustQty] = useState<number>(0);
  const [adjustRateOverride, setAdjustRateOverride] = useState<string>('');
  const [adjustReason, setAdjustReason] = useState('');

  // Archive Modal (items.archive)
  const [archiveTarget, setArchiveTarget] = useState<HardwareItemV2 | null>(null);
  const [archiveReason, setArchiveReason] = useState('');
  const [releaseSku, setReleaseSku] = useState(false);

  // Reconcile Inspect Modal (ledger.view only)
  const [inspectItem, setInspectItem] = useState<HardwareItemV2 | null>(null);

  const supplierOptions = useMemo(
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

  const categoriesPresent = useMemo(() => {
    const set = new Set<string>(HARDWARE_CATEGORY_OPTIONS);
    for (const i of workspace.items) {
      if (i.category) set.add(i.category);
    }
    return Array.from(set);
  }, [workspace.items]);

  const workbookLedgerSource = useMemo(
    () => (workspace.ledger.length > 0 ? workspace.ledger : workspace.purchaseLedger),
    [workspace.ledger, workspace.purchaseLedger]
  );

  const metricsByItemId = useMemo(
    () => computeItemWorkbookMetrics(workspace.items, workbookLedgerSource),
    [workspace.items, workbookLedgerSource]
  );

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspace.items.filter((item) => {
      if (!showArchived && item.is_archived) return false;
      if (categoryFilter !== 'ALL' && item.category !== categoryFilter) return false;
      const status = computeHardwareStockStatus(item.available_stock, item.low_threshold);
      if (statusFilter !== 'ALL' && status !== statusFilter) return false;
      if (q) {
        const hay = `${item.item_code || ''} ${item.name} ${item.brand || ''} ${item.supplier || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workspace.items, showArchived, categoryFilter, statusFilter, search]);

  const paginatedItems = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, page, pageSize]);

  const inspectReconciliation = useMemo(() => {
    if (!inspectItem || !canViewLedger) return null;
    return reconcileItemFromLedger(inspectItem, workspace.ledger);
  }, [inspectItem, workspace.ledger, canViewLedger]);

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !canManage) return;
    setSubmitting(true);
    try {
      const selectedSupplier = supplierOptions.find((s) => s.id === addForm.supplier_id);
      const supplierName = selectedSupplier?.name || addForm.supplier_name.trim();
      const combinedBrand = composeBrandAndRack(addForm.brand, addForm.rack_bin);
      const res = await createHardwareItemTransaction({
        actor,
        name: addForm.name,
        item_code: addForm.item_code,
        category: addForm.category,
        brand: combinedBrand,
        unit: addForm.unit,
        opening_stock: Number(addForm.opening_stock) || 0,
        opening_unit_cost: Number(addForm.opening_unit_cost) || 0,
        low_threshold: Number(addForm.low_threshold) || 0,
        supplier: supplierName,
        default_supplier_id: selectedSupplier?.id,
      });
      onFeedback({
        type: 'success',
        message: `Added ${res.item.name} (${res.item.item_code}) with opening stock ${res.item.available_stock} ${res.item.unit}.`,
      });
      setAddOpen(false);
      setAddForm({
        name: '',
        item_code: '',
        category: 'Hinges',
        brand: '',
        rack_bin: '',
        unit: 'pcs',
        opening_stock: 0,
        opening_unit_cost: 0,
        low_threshold: 10,
        supplier_id: '',
        supplier_name: '',
      });
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const openEditModal = (item: HardwareItemV2) => {
    setEditItem(item);
    const matchingSupplier = item.default_supplier_id
      ? supplierOptions.find((s) => s.id === item.default_supplier_id)
      : undefined;
    const { brand, rackBin } = parseBrandAndRack(item.brand);
    setEditForm({
      name: item.name,
      item_code: item.item_code || item.id,
      category: item.category,
      brand,
      rack_bin: rackBin,
      unit: item.unit,
      low_threshold: item.low_threshold,
      supplier_id: matchingSupplier ? matchingSupplier.id : '',
      supplier_name: item.supplier || '',
    });
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !editItem || !canManage) return;
    setSubmitting(true);
    try {
      const selectedSupplier = supplierOptions.find((s) => s.id === editForm.supplier_id);
      const supplierName = selectedSupplier?.name || editForm.supplier_name.trim();
      const combinedBrand = composeBrandAndRack(editForm.brand, editForm.rack_bin) || '';
      const updated = await updateHardwareItemMetadataTransaction({
        actor,
        item_id: editItem.id,
        name: editForm.name,
        item_code: editForm.item_code,
        category: editForm.category,
        brand: combinedBrand,
        unit: editForm.unit,
        low_threshold: Number(editForm.low_threshold) || 0,
        supplier: supplierName,
        default_supplier_id: selectedSupplier ? selectedSupplier.id : null,
      });
      onFeedback({ type: 'success', message: `Updated metadata for ${updated.name}.` });
      setEditItem(null);
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdjustSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !adjustItem || !canAdjust) return;
    setSubmitting(true);
    try {
      const rateOverride =
        adjustRateOverride.trim() !== '' ? Number(adjustRateOverride) : undefined;
      const res = await recordAdjustmentTransaction({
        actor,
        item_id: adjustItem.id,
        signed_quantity: Number(adjustQty),
        reason: adjustReason,
        unit_cost_override: rateOverride,
      });
      onFeedback({
        type: 'success',
        message: `Stock adjusted for ${res.item.name}. New Available Stock: ${res.item.available_stock} ${res.item.unit}.`,
      });
      setAdjustItem(null);
      setAdjustQty(0);
      setAdjustRateOverride('');
      setAdjustReason('');
    } catch (err) {
      onFeedback({ type: 'error', message: parseFriendlyHardwareError(err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleArchiveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !archiveTarget || !canArchive) return;
    setSubmitting(true);
    try {
      const updated = await archiveHardwareItemTransaction({
        actor,
        item_id: archiveTarget.id,
        reason: archiveReason,
        release_sku: releaseSku,
      });
      onFeedback({
        type: 'success',
        message: `Soft-archived ${updated.name}. All ledger history remains preserved.`,
      });
      setArchiveTarget(null);
      setArchiveReason('');
      setReleaseSku(false);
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
              placeholder="Search SKU or hardware name..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-stone-50 border border-stone-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-[#7c2d12]"
            />
          </div>

          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Categories</option>
            {categoriesPresent.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="text-xs bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5 font-medium text-stone-800"
          >
            <option value="ALL">All Statuses</option>
            <option value="ADEQUATE">Adequate</option>
            <option value="REORDER">Reorder</option>
            <option value="OUT OF STOCK">Out of Stock</option>
          </select>

          <label className="inline-flex items-center gap-1.5 text-xs text-stone-700 font-medium px-2.5 py-1.5 rounded-lg border border-stone-200 bg-stone-50 cursor-pointer">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => {
                setShowArchived(e.target.checked);
                setPage(1);
              }}
              className="accent-[#7c2d12]"
            />
            Show Archived
          </label>

          <button
            type="button"
            onClick={() => setShowWorkbookCols((v) => !v)}
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
              showWorkbookCols
                ? 'bg-[#7c2d12] text-white border-[#7c2d12]'
                : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
            }`}
          >
            {showWorkbookCols ? 'Hide Workbook Flow Columns' : 'Show Full Workbook Columns'}
          </button>
        </div>

        {canManage && (
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white text-xs font-bold transition cursor-pointer shrink-0"
          >
            <Plus size={14} />
            Add Hardware Item
          </button>
        )}
      </div>

      {/* Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredItems.length === 0 ? (
          <HardwareEmptyState
            title="No hardware items match your filter"
            description="Adjust search criteria or create a new SKU if you hold items.manage capability."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-stone-200 bg-[#faf7f4] text-stone-500 text-[11px] font-semibold">
                    <th className="py-2.5 px-3.5">SKU</th>
                    <th className="py-2.5 px-3">Item Name</th>
                    <th className="py-2.5 px-3">Category</th>
                    <th className="py-2.5 px-3">Unit</th>
                    <th className="py-2.5 px-3">Rack / Bin</th>
                    <th className="py-2.5 px-3 text-right">Min. Stock</th>
                    {showWorkbookCols && (
                      <>
                        <th className="py-2.5 px-3 text-right">Opening Qty</th>
                        {showValuation && <th className="py-2.5 px-3 text-right">Opening Rate</th>}
                        <th className="py-2.5 px-3 text-right">Purchased</th>
                        <th className="py-2.5 px-3 text-right">Issued</th>
                        <th className="py-2.5 px-3 text-right">Returned</th>
                      </>
                    )}
                    <th className="py-2.5 px-3 text-right">Current Stock</th>
                    {showValuation && <th className="py-2.5 px-3 text-right">Avg Cost</th>}
                    {showValuation && <th className="py-2.5 px-3 text-right">Stock Value</th>}
                    {showWorkbookCols && showValuation && (
                      <>
                        <th className="py-2.5 px-3 text-right">Lowest Rate</th>
                        <th className="py-2.5 px-3 text-right">Highest Rate</th>
                      </>
                    )}
                    <th className="py-2.5 px-3">Status</th>
                    {(canViewReports || canViewLedger || canManage || canAdjust || canArchive) && (
                      <th className="py-2.5 px-3 text-right">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedItems.map((item) => {
                    const status = computeHardwareStockStatus(item.available_stock, item.low_threshold);
                    const metrics = metricsByItemId.get(item.id);
                    return (
                      <tr
                        key={item.id}
                        className={`hover:bg-stone-50/70 ${item.is_archived ? 'opacity-65 bg-stone-50/40' : ''}`}
                      >
                        <td className="py-2.5 px-3.5 font-mono text-[11px] font-bold text-[#7c2d12] whitespace-nowrap">
                          {item.item_code || item.id}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-stone-900">{item.name}</div>
                          <div className="text-[11px] text-stone-500 flex items-center gap-2 flex-wrap">
                            {metrics?.brand_clean && <span>{metrics.brand_clean}</span>}
                            {item.supplier && <span>{item.supplier}</span>}
                            {item.is_archived && (
                              <span className="px-1.5 py-0.5 bg-stone-200 text-stone-700 rounded text-[10px] font-semibold">
                                Archived
                              </span>
                            )}
                            {item.reserved_stock > 0 && (
                              <span
                                title="Legacy reserved_stock preserved read-only; excluded from stock & valuation"
                                className="text-[10px] text-stone-400"
                              >
                                Legacy reserved: {formatQtyNum(item.reserved_stock)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap">{item.category}</td>
                        <td className="py-2.5 px-3 text-stone-600 whitespace-nowrap">{item.unit}</td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-stone-700 whitespace-nowrap">
                          {metrics?.rack_bin || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-stone-600 whitespace-nowrap tabular-nums">
                          {formatQtyNum(item.low_threshold)}
                        </td>
                        {showWorkbookCols && (
                          <>
                            <td className="py-2.5 px-3 text-right font-mono text-stone-600 whitespace-nowrap tabular-nums">
                              {formatQtyNum(metrics?.opening_qty ?? item.opening_qty)}
                            </td>
                            {showValuation && (
                              <td className="py-2.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap tabular-nums">
                                {formatRateINR(metrics?.opening_rate ?? 0)}
                              </td>
                            )}
                            <td className="py-2.5 px-3 text-right font-mono text-emerald-700 whitespace-nowrap tabular-nums">
                              {formatQtyNum(metrics?.purchased_qty ?? item.purchased_qty)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-orange-700 whitespace-nowrap tabular-nums">
                              {formatQtyNum(metrics?.issued_qty ?? item.issued_qty)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-sky-700 whitespace-nowrap tabular-nums">
                              {formatQtyNum(metrics?.returned_qty ?? item.returned_qty)}
                            </td>
                          </>
                        )}
                        <td
                          className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap tabular-nums ${
                            item.available_stock <= 0
                              ? 'text-red-700'
                              : item.available_stock <= item.low_threshold
                              ? 'text-amber-800'
                              : 'text-stone-900'
                          }`}
                        >
                          {formatQtyNum(item.available_stock)}
                        </td>
                        {showValuation && (
                          <td className="py-2.5 px-3 text-right font-mono text-stone-900 whitespace-nowrap tabular-nums">
                            {formatRateINR(item.avg_unit_cost)}
                          </td>
                        )}
                        {showValuation && (
                          <td className="py-2.5 px-3 text-right font-mono font-semibold text-stone-900 whitespace-nowrap tabular-nums">
                            {formatINR(item.stock_value, 2)}
                          </td>
                        )}
                        {showWorkbookCols && showValuation && (
                          <>
                            <td className="py-2.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap tabular-nums">
                              {metrics?.lowest_rate_paid !== null && metrics?.lowest_rate_paid !== undefined
                                ? formatRateINR(metrics.lowest_rate_paid)
                                : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-stone-700 whitespace-nowrap tabular-nums">
                              {metrics?.highest_rate_paid !== null && metrics?.highest_rate_paid !== undefined
                                ? formatRateINR(metrics.highest_rate_paid)
                                : '—'}
                            </td>
                          </>
                        )}
                        <td className="py-2.5 px-3">
                          <StockStatusBadge status={status} />
                        </td>
                        {(canViewReports || canViewLedger || canManage || canAdjust || canArchive) && (
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {canViewReports && (
                                <button
                                  type="button"
                                  onClick={() => onViewPriceTrend(item.id)}
                                  title="View Purchase Price Trend"
                                  className="p-1.5 rounded text-stone-500 hover:text-[#7c2d12] hover:bg-stone-100 cursor-pointer"
                                >
                                  <TrendingUp size={13} />
                                </button>
                              )}
                              {canViewLedger && (
                                <button
                                  type="button"
                                  onClick={() => setInspectItem(item)}
                                  title="Verify Ledger Reconciliation"
                                  className="px-2 py-1 rounded border border-stone-200 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 cursor-pointer"
                                >
                                  Check
                                </button>
                              )}
                              {canManage && !item.is_archived && (
                                <button
                                  type="button"
                                  onClick={() => openEditModal(item)}
                                  title="Edit Metadata"
                                  className="p-1.5 rounded text-stone-600 hover:text-[#7c2d12] hover:bg-stone-100 cursor-pointer"
                                >
                                  <Edit3 size={13} />
                                </button>
                              )}
                              {canAdjust && !item.is_archived && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAdjustItem(item);
                                    setAdjustQty(0);
                                    setAdjustRateOverride('');
                                    setAdjustReason('');
                                  }}
                                  title="Stock Adjustment"
                                  className="p-1.5 rounded text-stone-600 hover:text-purple-800 hover:bg-purple-50 cursor-pointer"
                                >
                                  <SlidersHorizontal size={13} />
                                </button>
                              )}
                              {canArchive && !item.is_archived && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setArchiveTarget(item);
                                    setArchiveReason('');
                                    setReleaseSku(false);
                                  }}
                                  title="Archive Hardware Item"
                                  className="p-1.5 rounded text-stone-600 hover:text-red-700 hover:bg-red-50 cursor-pointer"
                                >
                                  <Archive size={13} />
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <PaginationFooter
              totalItems={filteredItems.length}
              page={page}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              leftNote={
                showValuation
                  ? 'Valuation excludes GST · Reserved stock excluded'
                  : 'Financial valuation restricted for your assigned Hardware permissions'
              }
            />
          </>
        )}
      </div>

      {/* Add Hardware Item Modal (items.manage) */}
      <HardwareModal
        open={addOpen}
        title="Add Hardware Item"
        subtitle="Creates SKU reservation and immutable OPENING ledger transaction"
        onClose={() => setAddOpen(false)}
      >
        <form onSubmit={handleAddSubmit} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">SKU / Item Code *</label>
              <input
                type="text"
                required
                placeholder="e.g. HW-HNG-110"
                value={addForm.item_code}
                onChange={(e) => setAddForm({ ...addForm, item_code: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Hardware Item Name *</label>
              <input
                type="text"
                required
                placeholder="e.g. Soft-Close Concealed Hinge 110°"
                value={addForm.name}
                onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Category *</label>
              <select
                value={addForm.category}
                onChange={(e) => setAddForm({ ...addForm, category: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                {categoriesPresent.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Unit *</label>
              <select
                value={addForm.unit}
                onChange={(e) => setAddForm({ ...addForm, unit: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                {HARDWARE_UNIT_OPTIONS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Rack / Bin</label>
              <input
                type="text"
                placeholder="e.g. A1, B2"
                value={addForm.rack_bin}
                onChange={(e) => setAddForm({ ...addForm, rack_bin: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Brand (Optional)</label>
              <input
                type="text"
                placeholder="e.g. Hettich / Ebco"
                value={addForm.brand}
                onChange={(e) => setAddForm({ ...addForm, brand: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Opening Stock Qty *</label>
              <input
                type="number"
                min={0}
                step="any"
                required
                value={addForm.opening_stock}
                onChange={(e) => setAddForm({ ...addForm, opening_stock: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Opening Unit Cost (Excl. GST) *
              </label>
              <input
                type="number"
                min={0}
                step="any"
                required
                value={addForm.opening_unit_cost}
                onChange={(e) =>
                  setAddForm({ ...addForm, opening_unit_cost: Number(e.target.value) })
                }
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Min. Stock Threshold *</label>
              <input
                type="number"
                min={0}
                step="any"
                required
                value={addForm.low_threshold}
                onChange={(e) => setAddForm({ ...addForm, low_threshold: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Default Supplier</label>
              {supplierOptions.length > 0 ? (
                <select
                  value={addForm.supplier_id}
                  onChange={(e) => setAddForm({ ...addForm, supplier_id: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                >
                  <option value="">-- Optional / Enter manually below --</option>
                  {supplierOptions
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
                  value={addForm.supplier_name}
                  onChange={(e) => setAddForm({ ...addForm, supplier_name: e.target.value })}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              )}
            </div>
          </div>

          {!addForm.supplier_id && supplierOptions.length > 0 && (
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Manual Supplier Name (if unlisted)
              </label>
              <input
                type="text"
                placeholder="Enter vendor name"
                value={addForm.supplier_name}
                onChange={(e) => setAddForm({ ...addForm, supplier_name: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setAddOpen(false)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Creating...' : 'Create Hardware Item'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Edit Metadata Modal (items.manage) */}
      <HardwareModal
        open={Boolean(editItem)}
        title={`Edit Item Metadata · ${editItem?.name || ''}`}
        subtitle="Stock quantities and costs can only change via Purchases, Issues, Returns, or Adjustments"
        onClose={() => setEditItem(null)}
      >
        <form onSubmit={handleEditSubmit} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-stone-700 mb-1">SKU / Item Code *</label>
              <input
                type="text"
                required
                value={editForm.item_code}
                onChange={(e) => setEditForm({ ...editForm, item_code: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Item Name *</label>
              <input
                type="text"
                required
                value={editForm.name}
                onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Category *</label>
              <select
                value={editForm.category}
                onChange={(e) => setEditForm({ ...editForm, category: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              >
                {categoriesPresent.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Unit *</label>
              <input
                type="text"
                required
                value={editForm.unit}
                onChange={(e) => setEditForm({ ...editForm, unit: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Rack / Bin</label>
              <input
                type="text"
                placeholder="e.g. A1, B2"
                value={editForm.rack_bin}
                onChange={(e) => setEditForm({ ...editForm, rack_bin: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Brand</label>
              <input
                type="text"
                placeholder="e.g. Hettich / Ebco"
                value={editForm.brand}
                onChange={(e) => setEditForm({ ...editForm, brand: e.target.value })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Min. Stock Threshold</label>
              <input
                type="number"
                min={0}
                step="any"
                required
                value={editForm.low_threshold}
                onChange={(e) => setEditForm({ ...editForm, low_threshold: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-stone-700 mb-1">Supplier</label>
              {supplierOptions.length > 0 ? (
                <select
                  value={editForm.supplier_id}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    const sup = supplierOptions.find((s) => s.id === nextId);
                    setEditForm({
                      ...editForm,
                      supplier_id: nextId,
                      supplier_name: sup ? sup.name : editForm.supplier_name,
                    });
                  }}
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                >
                  <option value="">-- Optional / Enter manually below --</option>
                  {supplierOptions
                    .filter((s) => s.is_active || s.id === editForm.supplier_id)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={editForm.supplier_name}
                  onChange={(e) =>
                    setEditForm({ ...editForm, supplier_id: '', supplier_name: e.target.value })
                  }
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
                />
              )}
            </div>
          </div>
          {!editForm.supplier_id && supplierOptions.length > 0 && (
            <div>
              <label className="block font-semibold text-stone-700 mb-1">
                Manual Supplier Name (if unlisted)
              </label>
              <input
                type="text"
                placeholder="Enter vendor name"
                value={editForm.supplier_name}
                onChange={(e) =>
                  setEditForm({ ...editForm, supplier_id: '', supplier_name: e.target.value })
                }
                className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
              />
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setEditItem(null)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Save Metadata'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Stock Adjustment Modal (adjustments.create) */}
      <HardwareModal
        open={Boolean(adjustItem)}
        title={`Stock Adjustment · ${adjustItem?.name || ''}`}
        subtitle={`Current Available Stock: ${formatQtyNum(adjustItem?.available_stock)} ${adjustItem?.unit || ''}`}
        onClose={() => setAdjustItem(null)}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleAdjustSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">
              Signed Quantity Delta (+ to add, - to deduct) *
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
            <label className="block font-semibold text-stone-700 mb-1">
              Unit Cost Override (Optional, defaults to current WAC)
            </label>
            <input
              type="number"
              min={0}
              step="any"
              placeholder={String(adjustItem?.avg_unit_cost ?? 0)}
              value={adjustRateOverride}
              onChange={(e) => setAdjustRateOverride(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg font-mono"
            />
          </div>
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Audit Reason *</label>
            <textarea
              required
              minLength={3}
              rows={3}
              placeholder="Explain physical count variance, breakage, or audit correction..."
              value={adjustReason}
              onChange={(e) => setAdjustReason(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setAdjustItem(null)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] hover:bg-[#5c200b] text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Posting...' : 'Post Adjustment'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Soft Archive Modal (items.archive) */}
      <HardwareModal
        open={Boolean(archiveTarget)}
        title={`Soft-Archive Item · ${archiveTarget?.name || ''}`}
        subtitle="Non-destructive archival preserves all historical ledger transactions and job costs"
        onClose={() => setArchiveTarget(null)}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleArchiveSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block font-semibold text-stone-700 mb-1">Archive Reason *</label>
            <textarea
              required
              minLength={3}
              rows={3}
              placeholder="e.g. Discontinued supplier SKU replaced by updated model"
              value={archiveReason}
              onChange={(e) => setArchiveReason(e.target.value)}
              className="w-full px-3 py-2 bg-stone-50 border border-stone-200 rounded-lg"
            />
          </div>
          <label className="flex items-center gap-2 text-stone-700 cursor-pointer">
            <input
              type="checkbox"
              checked={releaseSku}
              onChange={(e) => setReleaseSku(e.target.checked)}
              className="accent-[#7c2d12]"
            />
            Release SKU code reservation ({archiveTarget?.item_code_normalized || archiveTarget?.item_code}) for future reuse
          </label>
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setArchiveTarget(null)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white font-bold cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'Archiving...' : 'Confirm Soft Archive'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Ledger Reconciliation Modal (ledger.view only) */}
      <HardwareModal
        open={Boolean(inspectItem && canViewLedger)}
        title={`Ledger Reconciliation · ${inspectItem?.name || ''}`}
        subtitle={`SKU ${inspectItem?.item_code || inspectItem?.id || ''} · Replay verified strictly by ledger_sequence ASC`}
        onClose={() => setInspectItem(null)}
        maxWidthClass="max-w-lg"
      >
        {inspectItem && inspectReconciliation && (
          <div className="space-y-4 text-xs">
            <div
              className={`p-3 rounded-lg border flex items-center gap-2.5 ${
                inspectReconciliation.has_discrepancy
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
              }`}
            >
              {inspectReconciliation.has_discrepancy ? (
                <AlertTriangle size={16} className="shrink-0" />
              ) : (
                <CheckCircle2 size={16} className="shrink-0" />
              )}
              <span className="font-semibold">
                {inspectReconciliation.has_discrepancy
                  ? `${inspectReconciliation.discrepancies.length} discrepancy field(s) detected against loaded ledger slice.`
                  : 'All cached inventory totals match deterministic ledger replay.'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 bg-[#faf7f4] p-3 rounded-lg border border-stone-200">
              <div>
                <div className="text-[11px] text-stone-500">Available Stock</div>
                <div className="font-mono font-bold text-stone-900">
                  {formatQtyNum(inspectReconciliation.reconciled.available_stock)} {inspectItem.unit}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Weighted Avg. Cost</div>
                <div className="font-mono font-bold text-stone-900">
                  {formatRateINR(inspectReconciliation.reconciled.avg_unit_cost)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Stock Value (Excl. GST)</div>
                <div className="font-mono font-bold text-stone-900">
                  {formatINR(inspectReconciliation.reconciled.stock_value, 2)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-stone-500">Ledger Sequence</div>
                <div className="font-mono font-bold text-stone-900">
                  #{inspectReconciliation.reconciled.ledger_sequence}
                </div>
              </div>
            </div>

            {inspectReconciliation.has_discrepancy && (
              <div className="border border-stone-200 rounded-lg overflow-hidden">
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-stone-50 border-b border-stone-200 text-stone-500">
                    <tr>
                      <th className="py-2 px-3">Field</th>
                      <th className="py-2 px-3 text-right">Cached</th>
                      <th className="py-2 px-3 text-right">Ledger Expected</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {inspectReconciliation.discrepancies.map((d) => (
                      <tr key={d.field}>
                        <td className="py-1.5 px-3 font-mono">{d.field}</td>
                        <td className="py-1.5 px-3 text-right font-mono">{String(d.cached ?? 'null')}</td>
                        <td className="py-1.5 px-3 text-right font-mono font-bold">{String(d.expected ?? 'null')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </HardwareModal>
    </div>
  );
}
