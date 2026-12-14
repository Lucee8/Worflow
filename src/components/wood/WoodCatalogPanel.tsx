/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  DatabaseZap,
  Edit3,
  Layers,
  Plus,
  Search,
} from 'lucide-react';
import { User, WoodItemV2, WoodSupplier } from '../../types';
import {
  archiveWoodItemTransaction,
  createWoodItemTransaction,
  migrateLegacyWoodItemsTransaction,
  parseFriendlyWoodError,
  updateWoodItemMetadataTransaction,
} from '../../db/woodService';
import {
  computeWoodFreeStock,
  computeWoodStockStatus,
  roundCurrency,
  roundQty,
  WOOD_CATEGORY_OPTIONS,
  WOOD_UNIT_OPTIONS,
} from '../woodAccounting';
import {
  formatINR,
  formatQtyNum,
  formatRateINR,
  todayISTDateString,
} from '../hardware/hardwareUIServiceBoundary';
import {
  FeedbackBanner,
  HardwareEmptyState,
  HardwareModal,
  PaginationFooter,
  StockStatusBadge,
} from '../hardware/HardwareUICommon';

interface WoodCatalogPanelProps {
  woodItems: WoodItemV2[];
  suppliers: WoodSupplier[];
  currentUser?: User | null;
  onNotify: (type: 'success' | 'error' | 'info' | 'warning', message: string) => void;
  onJumpToPurchase?: (itemId: string) => void;
}

const EMPTY_CREATE_FORM = {
  item_code: '',
  name: '',
  category: 'Plywood',
  brand: '',
  thickness: '18mm',
  size_spec: '8x4 ft',
  grade: 'BWR / Commercial',
  unit: 'sheets',
  opening_stock: '0',
  opening_unit_cost: '0',
  low_threshold: '10',
  default_supplier_id: '',
  supplier: '',
};

export const WoodCatalogPanel: React.FC<WoodCatalogPanelProps> = ({
  woodItems,
  suppliers,
  currentUser,
  onNotify,
  onJumpToPurchase,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OUT OF STOCK' | 'REORDER' | 'ADEQUATE'>('ALL');
  const [showArchived, setShowArchived] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState(EMPTY_CREATE_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [migrating, setMigrating] = useState(false);

  const [editingItem, setEditingItem] = useState<WoodItemV2 | null>(null);
  const [editForm, setEditForm] = useState({
    item_code: '',
    name: '',
    category: 'Plywood',
    brand: '',
    thickness: '',
    size_spec: '',
    grade: '',
    unit: 'sheets',
    low_threshold: '0',
    default_supplier_id: '',
    supplier: '',
  });

  const [archiveTarget, setArchiveTarget] = useState<WoodItemV2 | null>(null);
  const [archiveReason, setArchiveReason] = useState('');

  const unmigratedItems = useMemo(
    () => woodItems.filter((it) => !it.ledger_migrated),
    [woodItems]
  );

  const activeItems = useMemo(
    () => woodItems.filter((it) => !it.is_archived),
    [woodItems]
  );

  const stats = useMemo(() => {
    let totalOnHand = 0;
    let totalReserved = 0;
    let totalFree = 0;
    let totalValue = 0;
    for (const item of activeItems) {
      const onHand = roundQty(Math.max(0, Number(item.available_stock) || 0));
      const reserved = roundQty(Math.max(0, Number(item.reserved_stock) || 0));
      const free = computeWoodFreeStock(item);
      totalOnHand = roundQty(totalOnHand + onHand);
      totalReserved = roundQty(totalReserved + reserved);
      totalFree = roundQty(totalFree + free);
      totalValue = roundCurrency(totalValue + (Number(item.stock_value) || 0));
    }
    return {
      activeCount: activeItems.length,
      archivedCount: woodItems.length - activeItems.length,
      totalOnHand,
      totalReserved,
      totalFree,
      totalValue,
    };
  }, [activeItems, woodItems.length]);

  const categories = useMemo(() => {
    const set = new Set<string>(WOOD_CATEGORY_OPTIONS);
    woodItems.forEach((it) => {
      if (it.category) set.add(it.category);
    });
    return Array.from(set).sort();
  }, [woodItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return woodItems
      .filter((item) => {
        if (!showArchived && item.is_archived) return false;
        if (categoryFilter !== 'ALL' && item.category !== categoryFilter) return false;
        const st = computeWoodStockStatus(item.available_stock, item.low_threshold);
        if (statusFilter !== 'ALL' && st !== statusFilter) return false;
        if (!q) return true;
        return (
          item.name.toLowerCase().includes(q) ||
          (item.item_code || '').toLowerCase().includes(q) ||
          item.category.toLowerCase().includes(q) ||
          (item.thickness || '').toLowerCase().includes(q) ||
          (item.grade || '').toLowerCase().includes(q) ||
          (item.supplier || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [woodItems, showArchived, categoryFilter, statusFilter, searchQuery]);

  const paginatedItems = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, page, pageSize]);

  const handleMigrateLegacy = async () => {
    setMigrating(true);
    try {
      const res = await migrateLegacyWoodItemsTransaction({
        actor: currentUser,
        transaction_date: todayISTDateString(),
      });
      onNotify(
        'success',
        `Migrated ${res.migratedCount} legacy Wood material(s) to ledger opening balances (${res.skippedCount} already migrated).`
      );
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setMigrating(false);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const selectedSup = suppliers.find((s) => s.id === createForm.default_supplier_id);
      const res = await createWoodItemTransaction({
        actor: currentUser,
        item_code: createForm.item_code || undefined,
        name: createForm.name,
        category: createForm.category,
        brand: createForm.brand || undefined,
        thickness: createForm.thickness,
        size_spec: createForm.size_spec || undefined,
        grade: createForm.grade,
        unit: createForm.unit,
        opening_stock: Number(createForm.opening_stock) || 0,
        opening_unit_cost: Number(createForm.opening_unit_cost) || 0,
        low_threshold: Number(createForm.low_threshold) || 0,
        default_supplier_id: selectedSup?.id || undefined,
        supplier: selectedSup?.name || createForm.supplier,
      });
      onNotify('success', `Created Wood material "${res.item.name}" with OPENING ledger entry #1.`);
      setCreateForm(EMPTY_CREATE_FORM);
      setCreateOpen(false);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openEditModal = (item: WoodItemV2) => {
    setEditingItem(item);
    setEditForm({
      item_code: item.item_code || item.id,
      name: item.name,
      category: item.category,
      brand: item.brand || '',
      thickness: item.thickness || '',
      size_spec: item.size_spec || '',
      grade: item.grade || '',
      unit: item.unit,
      low_threshold: String(item.low_threshold),
      default_supplier_id: item.default_supplier_id || '',
      supplier: item.supplier || '',
    });
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setSubmitting(true);
    try {
      const selectedSup = suppliers.find((s) => s.id === editForm.default_supplier_id);
      const updated = await updateWoodItemMetadataTransaction({
        actor: currentUser,
        item_id: editingItem.id,
        item_code: editForm.item_code,
        name: editForm.name,
        category: editForm.category,
        brand: editForm.brand,
        thickness: editForm.thickness,
        size_spec: editForm.size_spec,
        grade: editForm.grade,
        unit: editForm.unit,
        low_threshold: Number(editForm.low_threshold) || 0,
        default_supplier_id: editForm.default_supplier_id || '',
        supplier: selectedSup?.name || editForm.supplier,
      });
      onNotify('success', `Updated metadata for "${updated.name}" (ledger stock unchanged).`);
      setEditingItem(null);
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleArchiveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archiveTarget) return;
    setSubmitting(true);
    try {
      const archive = !archiveTarget.is_archived;
      await archiveWoodItemTransaction({
        actor: currentUser,
        item_id: archiveTarget.id,
        archive,
        reason: archiveReason,
      });
      onNotify(
        'success',
        `${archive ? 'Archived' : 'Restored'} "${archiveTarget.name}" safely.`
      );
      setArchiveTarget(null);
      setArchiveReason('');
    } catch (err) {
      onNotify('error', parseFriendlyWoodError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {unmigratedItems.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="text-xs text-amber-950">
            <p className="font-bold">
              {unmigratedItems.length} legacy Wood material{unmigratedItems.length === 1 ? '' : 's'} not yet anchored to the Wood Stock Ledger
            </p>
            <p className="text-amber-800 mt-0.5">
              Initialize idempotent OPENING balance ledger records so WMA valuation, audit replay, and BOM returns work seamlessly.
            </p>
          </div>
          <button
            type="button"
            disabled={migrating}
            onClick={handleMigrateLegacy}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <DatabaseZap size={14} />
            {migrating ? 'Migrating...' : 'Migrate Legacy Opening Balances'}
          </button>
        </div>
      )}

      {/* Compact KPI summary bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-stone-200 rounded-xl p-3.5">
          <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">Active SKUs</p>
          <p className="text-xl font-bold text-stone-900 mt-1 tabular-nums">
            {stats.activeCount}
            {stats.archivedCount > 0 && (
              <span className="text-xs font-normal text-stone-400 ml-1.5">
                ({stats.archivedCount} archived)
              </span>
            )}
          </p>
        </div>
        <div className="bg-white border border-stone-200 rounded-xl p-3.5">
          <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">On-Hand Physical</p>
          <p className="text-xl font-bold text-stone-900 mt-1 tabular-nums">
            {formatQtyNum(stats.totalOnHand)} <span className="text-xs font-medium text-stone-500">units</span>
          </p>
        </div>
        <div className="bg-white border border-stone-200 rounded-xl p-3.5">
          <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">Free vs BOM Reserved</p>
          <p className="text-xl font-bold text-stone-900 mt-1 tabular-nums">
            {formatQtyNum(stats.totalFree)}{' '}
            <span className="text-xs font-semibold text-amber-700">
              ({formatQtyNum(stats.totalReserved)} res)
            </span>
          </p>
        </div>
        <div className="bg-white border border-stone-200 rounded-xl p-3.5">
          <p className="text-[11px] font-medium text-stone-500 uppercase tracking-wider">WMA Asset Value</p>
          <p className="text-xl font-bold text-emerald-800 mt-1 tabular-nums">{formatINR(stats.totalValue)}</p>
        </div>
      </div>

      {/* Filter & Actions Bar */}
      <div className="bg-white border border-stone-200 rounded-xl p-3.5 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search code, name, thickness, supplier..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-stone-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7c2d12]/20"
            />
          </div>
          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
            }}
            className="text-xs border border-stone-200 rounded-lg px-2.5 py-1.5 bg-white text-stone-700"
          >
            <option value="ALL">All Categories</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as typeof statusFilter);
              setPage(1);
            }}
            className="text-xs border border-stone-200 rounded-lg px-2.5 py-1.5 bg-white text-stone-700"
          >
            <option value="ALL">All Stock States</option>
            <option value="ADEQUATE">Adequate</option>
            <option value="REORDER">Reorder</option>
            <option value="OUT OF STOCK">Out of Stock</option>
          </select>
          <label className="inline-flex items-center gap-1.5 text-xs text-stone-600 cursor-pointer select-none px-1">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => {
                setShowArchived(e.target.checked);
                setPage(1);
              }}
              className="rounded border-stone-300 text-[#7c2d12]"
            />
            Show Archived
          </label>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] transition cursor-pointer shrink-0"
        >
          <Plus size={14} />
          Add Wood / Board SKU
        </button>
      </div>

      {/* Catalog Table */}
      <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        {filteredItems.length === 0 ? (
          <HardwareEmptyState
            icon={<Layers size={22} />}
            title="No Wood & Board materials match"
            description="Adjust filters or add a new Plywood, HDHMR, Teak, Laminate, or Veneer SKU with ledger opening stock."
            action={
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#7c2d12] text-white text-xs font-semibold hover:bg-[#5c1f0a] cursor-pointer"
              >
                <Plus size={14} /> Add Material
              </button>
            }
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#faf7f4] border-b border-stone-200 text-[11px] font-semibold text-stone-600 uppercase tracking-wider">
                    <th className="py-2.5 px-3.5">SKU & Material</th>
                    <th className="py-2.5 px-3">Spec / Grade</th>
                    <th className="py-2.5 px-3 text-right">On-Hand</th>
                    <th className="py-2.5 px-3 text-right">Reserved</th>
                    <th className="py-2.5 px-3 text-right">Free</th>
                    <th className="py-2.5 px-3 text-right">WMA Rate</th>
                    <th className="py-2.5 px-3 text-right">Asset Value</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {paginatedItems.map((item) => {
                    const free = computeWoodFreeStock(item);
                    const status = computeWoodStockStatus(item.available_stock, item.low_threshold);
                    return (
                      <tr
                        key={item.id}
                        className={`hover:bg-[#faf7f4]/70 transition-colors ${
                          item.is_archived ? 'opacity-60 bg-stone-50' : ''
                        }`}
                      >
                        <td className="py-2.5 px-3.5">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-200">
                              {item.item_code || item.id}
                            </span>
                            {item.is_archived && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-stone-200 text-stone-700 font-semibold">
                                Archived
                              </span>
                            )}
                          </div>
                          <p className="font-semibold text-stone-900 mt-1">{item.name}</p>
                          <p className="text-[11px] text-stone-500">
                            {item.category}
                            {item.supplier ? ` · ${item.supplier}` : ''}
                          </p>
                        </td>
                        <td className="py-2.5 px-3 text-stone-600">
                          <p className="font-medium text-stone-800">{item.thickness || '—'}</p>
                          <p className="text-[11px] text-stone-500">
                            {[item.size_spec, item.grade].filter(Boolean).join(' · ') || 'Standard'}
                          </p>
                        </td>
                        <td className="py-2.5 px-3 text-right font-semibold text-stone-900 tabular-nums">
                          {formatQtyNum(item.available_stock)}{' '}
                          <span className="text-[11px] font-normal text-stone-500">{item.unit}</span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-medium text-amber-800 tabular-nums">
                          {formatQtyNum(item.reserved_stock)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-bold text-emerald-800 tabular-nums">
                          {formatQtyNum(free)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-medium text-stone-800 tabular-nums">
                          {formatRateINR(item.avg_unit_cost)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-semibold text-stone-900 tabular-nums">
                          {formatINR(item.stock_value)}
                        </td>
                        <td className="py-2.5 px-3">
                          <StockStatusBadge status={status} />
                          <p className="text-[10px] text-stone-400 mt-0.5 tabular-nums">
                            Min {formatQtyNum(item.low_threshold)}
                          </p>
                        </td>
                        <td className="py-2.5 px-3.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            {onJumpToPurchase && !item.is_archived && (
                              <button
                                type="button"
                                onClick={() => onJumpToPurchase(item.id)}
                                className="px-2 py-1 rounded border border-stone-200 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 cursor-pointer"
                              >
                                + Buy
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              title="Edit metadata"
                              className="p-1.5 rounded border border-stone-200 text-stone-600 hover:bg-stone-100 cursor-pointer"
                            >
                              <Edit3 size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setArchiveTarget(item);
                                setArchiveReason('');
                              }}
                              title={item.is_archived ? 'Restore SKU' : 'Archive SKU'}
                              className="p-1.5 rounded border border-stone-200 text-stone-600 hover:bg-stone-100 cursor-pointer"
                            >
                              {item.is_archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                            </button>
                          </div>
                        </td>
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
              onPageSizeChange={(nextSize) => {
                setPageSize(nextSize);
                setPage(1);
              }}
              leftNote="Stock changes occur strictly via Purchase, BOM Consumption, Return, or Adjustment ledger transactions"
            />
          </>
        )}
      </div>

      {/* Create Wood Modal */}
      <HardwareModal
        open={createOpen}
        title="Add Wood & Board Material"
        subtitle="Creates master SKU with atomic OPENING stock ledger entry (#1)"
        onClose={() => setCreateOpen(false)}
      >
        <form onSubmit={handleCreateSubmit} className="space-y-3.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="font-semibold text-stone-700">Material Code / SKU</span>
              <input
                type="text"
                value={createForm.item_code}
                onChange={(e) => setCreateForm((p) => ({ ...p, item_code: e.target.value }))}
                placeholder="e.g. PLY-BWR-18 (auto if blank)"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Material Name *</span>
              <input
                type="text"
                required
                value={createForm.name}
                onChange={(e) => setCreateForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="e.g. Century BWR Plywood 18mm"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Category *</span>
              <select
                value={createForm.category}
                onChange={(e) => setCreateForm((p) => ({ ...p, category: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                {WOOD_CATEGORY_OPTIONS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Brand</span>
              <input
                type="text"
                value={createForm.brand}
                onChange={(e) => setCreateForm((p) => ({ ...p, brand: e.target.value }))}
                placeholder="e.g. CenturyPly / Action Tesa"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Thickness / Spec *</span>
              <input
                type="text"
                required
                value={createForm.thickness}
                onChange={(e) => setCreateForm((p) => ({ ...p, thickness: e.target.value }))}
                placeholder="e.g. 18mm or 2x2 in"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Sheet / Timber Size</span>
              <input
                type="text"
                value={createForm.size_spec}
                onChange={(e) => setCreateForm((p) => ({ ...p, size_spec: e.target.value }))}
                placeholder="e.g. 8x4 ft"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Grade</span>
              <input
                type="text"
                value={createForm.grade}
                onChange={(e) => setCreateForm((p) => ({ ...p, grade: e.target.value }))}
                placeholder="e.g. IS:303 BWR / Burma A-Grade"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Unit *</span>
              <select
                value={createForm.unit}
                onChange={(e) => setCreateForm((p) => ({ ...p, unit: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                {WOOD_UNIT_OPTIONS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Opening Stock Qty</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={createForm.opening_stock}
                onChange={(e) => setCreateForm((p) => ({ ...p, opening_stock: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Opening Unit Rate (Excl. GST ₹)</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={createForm.opening_unit_cost}
                onChange={(e) => setCreateForm((p) => ({ ...p, opening_unit_cost: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Low Stock Alert Threshold</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={createForm.low_threshold}
                onChange={(e) => setCreateForm((p) => ({ ...p, low_threshold: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Preferred Supplier</span>
              <select
                value={createForm.default_supplier_id}
                onChange={(e) => setCreateForm((p) => ({ ...p, default_supplier_id: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                <option value="">-- Optional Supplier Directory --</option>
                {suppliers.filter((s) => s.is_active).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {!createForm.default_supplier_id && (
            <label className="block">
              <span className="font-semibold text-stone-700">Supplier Note / Name (Optional)</span>
              <input
                type="text"
                value={createForm.supplier}
                onChange={(e) => setCreateForm((p) => ({ ...p, supplier: e.target.value }))}
                placeholder="e.g. Patel Timber Depot"
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold hover:bg-stone-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Saving...' : 'Create Wood SKU'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Edit Metadata Modal */}
      <HardwareModal
        open={Boolean(editingItem)}
        title="Edit Wood Material Metadata"
        subtitle="Edits specification, thresholds & supplier only — stock and WMA cost are ledger-protected"
        onClose={() => setEditingItem(null)}
      >
        <form onSubmit={handleEditSubmit} className="space-y-3.5 text-xs">
          <FeedbackBanner
            type="info"
            message="Physical stock, reserved stock, and WMA unit cost cannot be overwritten directly from metadata edits. Use Purchases, Consumption, Returns, or Stock Adjustments."
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="font-semibold text-stone-700">SKU Code</span>
              <input
                type="text"
                required
                value={editForm.item_code}
                onChange={(e) => setEditForm((p) => ({ ...p, item_code: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Material Name *</span>
              <input
                type="text"
                required
                value={editForm.name}
                onChange={(e) => setEditForm((p) => ({ ...p, name: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Category</span>
              <select
                value={editForm.category}
                onChange={(e) => setEditForm((p) => ({ ...p, category: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg bg-white"
              >
                {WOOD_CATEGORY_OPTIONS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Brand</span>
              <input
                type="text"
                value={editForm.brand}
                onChange={(e) => setEditForm((p) => ({ ...p, brand: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Thickness</span>
              <input
                type="text"
                value={editForm.thickness}
                onChange={(e) => setEditForm((p) => ({ ...p, thickness: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Size Spec</span>
              <input
                type="text"
                value={editForm.size_spec}
                onChange={(e) => setEditForm((p) => ({ ...p, size_spec: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Grade</span>
              <input
                type="text"
                value={editForm.grade}
                onChange={(e) => setEditForm((p) => ({ ...p, grade: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
              />
            </label>
            <label className="block">
              <span className="font-semibold text-stone-700">Low Threshold</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={editForm.low_threshold}
                onChange={(e) => setEditForm((p) => ({ ...p, low_threshold: e.target.value }))}
                className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg tabular-nums"
              />
            </label>
          </div>
          <label className="block">
            <span className="font-semibold text-stone-700">Supplier</span>
            <input
              type="text"
              value={editForm.supplier}
              onChange={(e) => setEditForm((p) => ({ ...p, supplier: e.target.value }))}
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
          </label>
          <div className="flex justify-end gap-2 pt-2 border-t border-stone-200">
            <button
              type="button"
              onClick={() => setEditingItem(null)}
              className="px-4 py-2 rounded-lg border border-stone-200 text-stone-700 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Saving...' : 'Save Metadata'}
            </button>
          </div>
        </form>
      </HardwareModal>

      {/* Archive / Restore Modal */}
      <HardwareModal
        open={Boolean(archiveTarget)}
        title={archiveTarget?.is_archived ? 'Restore Wood Material' : 'Archive Wood Material'}
        subtitle={archiveTarget?.name}
        onClose={() => setArchiveTarget(null)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleArchiveSubmit} className="space-y-3 text-xs">
          <p className="text-stone-600">
            {archiveTarget?.is_archived
              ? 'Restoring makes this material selectable again in BOMs and Purchases.'
              : 'Archiving hides this material from new purchases/BOMs while preserving all ledger history. Items with active BOM reservations cannot be archived.'}
          </p>
          <label className="block">
            <span className="font-semibold text-stone-700">Audit Reason (min 3 chars) *</span>
            <input
              type="text"
              required
              minLength={3}
              value={archiveReason}
              onChange={(e) => setArchiveReason(e.target.value)}
              placeholder="e.g. Discontinued supplier shade / Re-activated for custom order"
              className="mt-1 w-full px-3 py-2 border border-stone-200 rounded-lg"
            />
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
              disabled={submitting || archiveReason.trim().length < 3}
              className="px-4 py-2 rounded-lg bg-[#7c2d12] text-white font-semibold hover:bg-[#5c1f0a] disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Processing...' : archiveTarget?.is_archived ? 'Restore SKU' : 'Archive SKU'}
            </button>
          </div>
        </form>
      </HardwareModal>
    </div>
  );
};
