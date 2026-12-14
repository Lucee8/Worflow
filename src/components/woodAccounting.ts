/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HardwareStockStatus,
  UserRole,
  WoodAllocation,
  WoodCategory,
  WoodItemV2,
  WoodLedgerTransaction,
  WoodPurchaseBatch,
  WoodReversibleTxType,
} from '../types';
import type { WoodItem } from './mrpHelpers';
import {
  applyStockInflow,
  applyStockOutflow,
  buildOpeningMigrationTxId,
  buildReversalTxId,
  computeHardwareStockStatus,
  computePriceTrendRow,
  computePurchaseLineValuation,
  getISTDateString,
  MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY,
  normalizeHardwareItemCode,
  PriceTrendRow,
  QTY_EPSILON,
  recomputePurchaseRateHistory,
  roundCurrency,
  roundQty,
  roundRate,
  subtractMonthsIST,
  ValuationState,
} from './hardwareAccounting';

export {
  applyStockInflow,
  applyStockOutflow,
  buildOpeningMigrationTxId,
  buildReversalTxId,
  computePurchaseLineValuation,
  getISTDateString,
  MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY,
  QTY_EPSILON,
  recomputePurchaseRateHistory,
  roundCurrency,
  roundQty,
  roundRate,
};

export const WOOD_CATEGORY_OPTIONS: WoodCategory[] = [
  'Plywood',
  'HDHMR',
  'MDF',
  'HDF',
  'Blockboard',
  'Particle Board',
  'Teak Wood',
  'Oak Wood',
  'Timber Logs',
  'Solid Wood',
  'Laminate Sheets',
  'Veneers',
  'Other Custom Materials',
];

export const WOOD_UNIT_OPTIONS: string[] = [
  'sheets',
  'CFT',
  'sqft',
  'rft',
  'pcs',
  'logs',
];

export const WOOD_RETURN_REASONS: string[] = [
  'Excess issued for cutting / nesting',
  'Offcut usable stock returned to store',
  'Design or dimension revision',
  'Defective / cracked board returned',
  'Wrong board grade or thickness issued',
];

export function normalizeWoodItemCode(rawCode: string): string {
  try {
    return normalizeHardwareItemCode(rawCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(msg.replace(/Hardware/g, 'Wood'));
  }
}

export function computeWoodStockStatus(
  availableStock: number,
  lowThreshold: number
): HardwareStockStatus {
  return computeHardwareStockStatus(availableStock, lowThreshold);
}

export function computeWoodFreeStock(
  item: Pick<WoodItem | WoodItemV2, 'available_stock' | 'reserved_stock'>
): number {
  const onHand = roundQty(Math.max(0, Number(item.available_stock) || 0));
  const reserved = roundQty(Math.max(0, Number(item.reserved_stock) || 0));
  return roundQty(Math.max(0, onHand - reserved));
}

export function buildWoodAllocationId(
  orderId: string,
  orderLineId: string,
  itemId: string
): string {
  const clean = (v: string, max = 36) =>
    String(v || 'default')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, max) || 'default';
  return `wdalloc_${clean(orderId, 40)}__${clean(orderLineId, 40)}__${clean(itemId, 40)}`;
}

export function toWoodValuationState(item: Partial<WoodItemV2>): ValuationState {
  const available = roundQty(Number(item.available_stock) || 0);
  const avg = roundRate(
    typeof item.avg_unit_cost === 'number' && Number.isFinite(item.avg_unit_cost)
      ? item.avg_unit_cost
      : Number(item.unit_cost) || 0
  );
  const stockValue = roundCurrency(
    typeof item.stock_value === 'number' && Number.isFinite(item.stock_value)
      ? Math.max(0, item.stock_value)
      : available > 0
      ? available * avg
      : 0
  );
  const latest = roundRate(
    typeof item.latest_unit_cost === 'number' && Number.isFinite(item.latest_unit_cost)
      ? item.latest_unit_cost
      : avg
  );
  return {
    available_stock: available,
    stock_value: stockValue,
    avg_unit_cost: avg,
    latest_unit_cost: latest,
  };
}

export function normalizeWoodItemForUI(raw: WoodItem | WoodItemV2): WoodItemV2 {
  const available = roundQty(Math.max(0, Number(raw.available_stock) || 0));
  const reserved = roundQty(Math.max(0, Number(raw.reserved_stock) || 0));
  const unitCost = roundRate(Math.max(0, Number(raw.unit_cost) || 0));
  const avgCost = roundRate(
    typeof raw.avg_unit_cost === 'number' && Number.isFinite(raw.avg_unit_cost)
      ? raw.avg_unit_cost
      : unitCost
  );
  const stockValue = roundCurrency(
    typeof raw.stock_value === 'number' && Number.isFinite(raw.stock_value)
      ? Math.max(0, raw.stock_value)
      : available > 0
      ? available * avgCost
      : 0
  );

  return {
    id: raw.id,
    name: raw.name || 'Unnamed Material',
    category: raw.category || 'Plywood',
    item_code: raw.item_code || raw.item_code_normalized || raw.id,
    ...(raw.item_code_normalized !== undefined ? { item_code_normalized: raw.item_code_normalized } : {}),
    ...(raw.brand !== undefined ? { brand: raw.brand } : {}),
    thickness: raw.thickness || '—',
    ...(raw.size_spec !== undefined ? { size_spec: raw.size_spec } : {}),
    grade: raw.grade || 'Standard',
    unit: raw.unit || 'sheets',
    low_threshold: roundQty(Math.max(0, Number(raw.low_threshold) || 0)),
    available_stock: available,
    reserved_stock: reserved,
    unit_cost: unitCost,
    avg_unit_cost: avgCost,
    stock_value: stockValue,
    supplier: raw.supplier || '',
    ...(raw.default_supplier_id !== undefined ? { default_supplier_id: raw.default_supplier_id } : {}),
    first_purchase_rate: raw.first_purchase_rate ?? null,
    previous_purchase_rate: raw.previous_purchase_rate ?? null,
    latest_unit_cost: roundRate(
      typeof raw.latest_unit_cost === 'number' && Number.isFinite(raw.latest_unit_cost)
        ? raw.latest_unit_cost
        : avgCost
    ),
    ...(raw.latest_purchase_date !== undefined ? { latest_purchase_date: raw.latest_purchase_date } : {}),
    purchase_count: Number(raw.purchase_count) || 0,
    opening_qty: Number(raw.opening_qty) || 0,
    purchased_qty: Number(raw.purchased_qty) || 0,
    consumed_qty: Number(raw.consumed_qty) || 0,
    returned_qty: Number(raw.returned_qty) || 0,
    adjusted_qty: Number(raw.adjusted_qty) || 0,
    ledger_sequence: Number(raw.ledger_sequence) || 0,
    ...(raw.last_ledger_tx_id !== undefined ? { last_ledger_tx_id: raw.last_ledger_tx_id } : {}),
    ledger_migrated: Boolean(raw.ledger_migrated),
    is_archived: Boolean(raw.is_archived),
    ...(raw.archived_at !== undefined ? { archived_at: raw.archived_at } : {}),
    ...(raw.archived_by !== undefined ? { archived_by: raw.archived_by } : {}),
    ...(raw.archive_reason !== undefined ? { archive_reason: raw.archive_reason } : {}),
    ...(raw.created_at !== undefined ? { created_at: raw.created_at } : {}),
    ...(raw.created_by !== undefined ? { created_by: raw.created_by } : {}),
    ...(raw.updated_at !== undefined ? { updated_at: raw.updated_at } : {}),
    ...(raw.updated_by !== undefined ? { updated_by: raw.updated_by } : {}),
  };
}

export function validateWoodReserve(
  item: Pick<WoodItemV2, 'name' | 'available_stock' | 'reserved_stock' | 'is_archived'>,
  quantity: number
): { quantity: number; freeStock: number; nextReservedStock: number } {
  if (item.is_archived) {
    throw new Error(`ITEM_ARCHIVED: Cannot reserve stock for archived material "${item.name}".`);
  }
  const q = roundQty(Number(quantity));
  if (!Number.isFinite(q) || q <= 0) {
    throw new Error('INVALID_RESERVE_QTY: Reservation quantity must be greater than 0.');
  }
  const free = computeWoodFreeStock(item);
  if (q - free > QTY_EPSILON) {
    throw new Error(
      `INSUFFICIENT_FREE_STOCK: Only ${free} free unit(s) of "${item.name}" available to reserve (requested ${q}).`
    );
  }
  const nextReserved = roundQty((Number(item.reserved_stock) || 0) + q);
  return { quantity: q, freeStock: free, nextReservedStock: nextReserved };
}

export function validateWoodRelease(
  item: Pick<WoodItemV2, 'name' | 'reserved_stock'>,
  allocation: Pick<WoodAllocation, 'reserved_quantity'> | null,
  quantity: number
): { quantity: number; nextAllocationReserved: number; nextItemReserved: number } {
  const q = roundQty(Number(quantity));
  if (!Number.isFinite(q) || q <= 0) {
    throw new Error('INVALID_RELEASE_QTY: Release quantity must be greater than 0.');
  }
  const allocReserved = roundQty(Math.max(0, Number(allocation?.reserved_quantity) || 0));
  if (q - allocReserved > QTY_EPSILON) {
    throw new Error(
      `OVER_RELEASE_REJECTED: Cannot release ${q} unit(s) for "${item.name}" when project only holds ${allocReserved} reserved.`
    );
  }
  const itemReserved = roundQty(Math.max(0, Number(item.reserved_stock) || 0));
  if (q - itemReserved > QTY_EPSILON) {
    throw new Error(
      `OVER_RELEASE_REJECTED: Release quantity (${q}) exceeds total reserved stock (${itemReserved}).`
    );
  }
  return {
    quantity: q,
    nextAllocationReserved: roundQty(Math.max(0, allocReserved - q)),
    nextItemReserved: roundQty(Math.max(0, itemReserved - q)),
  };
}

export function validateWoodConsumption(
  item: Pick<WoodItemV2, 'name' | 'available_stock' | 'reserved_stock' | 'is_archived'>,
  allocation: Pick<WoodAllocation, 'reserved_quantity'> | null,
  quantity: number
): {
  quantity: number;
  consumedFromReserved: number;
  consumedFromFree: number;
  nextReservedStock: number;
} {
  if (item.is_archived) {
    throw new Error(`ITEM_ARCHIVED: Cannot consume archived material "${item.name}".`);
  }
  const q = roundQty(Number(quantity));
  if (!Number.isFinite(q) || q <= 0) {
    throw new Error('INVALID_CONSUMPTION_QTY: Consumption quantity must be greater than 0.');
  }
  const freeStock = computeWoodFreeStock(item);
  const projectReserved = roundQty(Math.max(0, Number(allocation?.reserved_quantity) || 0));
  const maxAllowed = roundQty(freeStock + projectReserved);
  if (q - maxAllowed > QTY_EPSILON) {
    throw new Error(
      `INSUFFICIENT_WOOD_STOCK: Cannot consume ${q} unit(s) of "${item.name}". Project reserved: ${projectReserved}, Free stock: ${freeStock} (Max consumable: ${maxAllowed}).`
    );
  }
  const fromReserved = roundQty(Math.min(q, projectReserved));
  const fromFree = roundQty(Math.max(0, q - fromReserved));
  const nextReserved = roundQty(Math.max(0, (Number(item.reserved_stock) || 0) - fromReserved));
  return {
    quantity: q,
    consumedFromReserved: fromReserved,
    consumedFromFree: fromFree,
    nextReservedStock: nextReserved,
  };
}

export function validateWoodReturn(
  allocation: Pick<
    WoodAllocation,
    'issued_quantity' | 'returned_quantity' | 'remaining_returnable_quantity' | 'locked_unit_cost' | 'is_reversed'
  >,
  returnQty: number
): {
  new_returned_quantity: number;
  new_remaining_returnable_quantity: number;
  locked_unit_cost: number;
  total_return_cost: number;
} {
  if (allocation.is_reversed) {
    throw new Error('CONSUMPTION_ALREADY_REVERSED: Cannot return wood against a reversed entry.');
  }
  const q = roundQty(Number(returnQty));
  if (!Number.isFinite(q) || q <= 0) {
    throw new Error('INVALID_RETURN_QTY: Return quantity must be greater than 0.');
  }
  const remaining = roundQty(Math.max(0, Number(allocation.remaining_returnable_quantity) || 0));
  if (q - remaining > QTY_EPSILON) {
    throw new Error(
      `OVER_RETURN_REJECTED: Return quantity (${q}) exceeds remaining returnable quantity (${remaining}).`
    );
  }
  const nextReturned = roundQty((Number(allocation.returned_quantity) || 0) + q);
  const nextRemaining = roundQty(Math.max(0, allocation.issued_quantity - nextReturned));
  const lockedRate = roundRate(Math.max(0, Number(allocation.locked_unit_cost) || 0));
  return {
    new_returned_quantity: nextReturned,
    new_remaining_returnable_quantity: nextRemaining,
    locked_unit_cost: lockedRate,
    total_return_cost: roundCurrency(q * lockedRate),
  };
}

export function validateWoodAdjustment(
  item: Pick<WoodItemV2, 'name' | 'unit' | 'available_stock' | 'reserved_stock' | 'is_archived'>,
  signedQuantity: number,
  reason: string
): { signed_quantity: number; reason: string; freeStock: number } {
  if (item.is_archived) {
    throw new Error(`ITEM_ARCHIVED: Cannot adjust archived material "${item.name}".`);
  }
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) {
    throw new Error('ADJUSTMENT_REASON_REQUIRED: Stock adjustments require an audit reason.');
  }
  const signedQty = roundQty(Number(signedQuantity));
  if (!Number.isFinite(signedQty) || Math.abs(signedQty) <= QTY_EPSILON) {
    throw new Error('INVALID_ADJUSTMENT_QTY: Adjustment quantity cannot be zero.');
  }
  const freeStock = computeWoodFreeStock(item);
  if (signedQty < 0 && Math.abs(signedQty) - freeStock > QTY_EPSILON) {
    throw new Error(
      `RESERVED_STOCK_PROTECTION: Cannot reduce stock by ${Math.abs(signedQty)} ${item.unit} when only ${freeStock} ${item.unit} is unreserved (${item.reserved_stock} reserved for BOM orders).`
    );
  }
  return {
    signed_quantity: signedQty,
    reason: cleanReason,
    freeStock,
  };
}

export interface WoodLedgerReplayResult {
  available_stock: number;
  reserved_stock: number;
  stock_value: number;
  avg_unit_cost: number;
  unit_cost: number;
  opening_qty: number;
  purchased_qty: number;
  consumed_qty: number;
  returned_qty: number;
  adjusted_qty: number;
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  latest_unit_cost: number;
  latest_purchase_date?: string;
  purchase_count: number;
  ledger_sequence: number;
  last_ledger_tx_id?: string;
}

export function replayWoodItemLedger(
  entries: ReadonlyArray<WoodLedgerTransaction>,
  fallbackOpeningRate = 0
): WoodLedgerReplayResult {
  const ordered = [...entries].sort((a, b) => a.ledger_sequence - b.ledger_sequence);
  const entryById = new Map<string, WoodLedgerTransaction>();
  const reversedIds = new Set<string>();

  for (const entry of ordered) {
    entryById.set(entry.id, entry);
    if (entry.tx_type === 'REVERSAL' && entry.reversed_tx_id) {
      reversedIds.add(entry.reversed_tx_id);
    }
  }

  let state: ValuationState = {
    available_stock: 0,
    stock_value: 0,
    avg_unit_cost: 0,
    latest_unit_cost: 0,
  };
  let reservedStock = 0;

  let openingQty = 0;
  let purchasedQty = 0;
  let consumedQty = 0;
  let returnedQty = 0;
  let adjustedQty = 0;
  let lastSeq = 0;
  let lastTxId: string | undefined;

  for (const entry of ordered) {
    lastSeq = Math.max(lastSeq, entry.ledger_sequence || 0);
    lastTxId = entry.id;

    if (entry.tx_type === 'RESERVE' || entry.tx_type === 'RELEASE') {
      const delta = Number(entry.reserved_delta ?? entry.signed_quantity) || 0;
      reservedStock = roundQty(Math.max(0, reservedStock + delta));
      continue;
    }

    if (entry.tx_type === 'OPENING') {
      const step = applyStockInflow(state, entry.quantity, entry.unit_cost, {
        allowZeroOpening: true,
      });
      state = { ...step, latest_unit_cost: state.latest_unit_cost };
      if (!reversedIds.has(entry.id)) {
        openingQty = roundQty(openingQty + entry.quantity);
      }
      continue;
    }

    if (entry.tx_type === 'PURCHASE') {
      const step = applyStockInflow(state, entry.quantity, entry.unit_cost);
      state = { ...step, latest_unit_cost: roundRate(entry.unit_cost) };
      if (!reversedIds.has(entry.id)) {
        purchasedQty = roundQty(purchasedQty + entry.quantity);
      }
      continue;
    }

    if (entry.tx_type === 'CONSUMPTION') {
      const step = applyStockOutflow(state, entry.quantity, entry.unit_cost);
      state = { ...step, latest_unit_cost: state.latest_unit_cost };
      if (typeof entry.reserved_delta === 'number' && entry.reserved_delta !== 0) {
        reservedStock = roundQty(Math.max(0, reservedStock + entry.reserved_delta));
      }
      if (!reversedIds.has(entry.id)) {
        consumedQty = roundQty(consumedQty + entry.quantity);
      }
      continue;
    }

    if (entry.tx_type === 'RETURN') {
      const step = applyStockInflow(state, entry.quantity, entry.unit_cost);
      state = { ...step, latest_unit_cost: state.latest_unit_cost };
      if (!reversedIds.has(entry.id)) {
        returnedQty = roundQty(returnedQty + entry.quantity);
      }
      continue;
    }

    if (entry.tx_type === 'ADJUSTMENT') {
      if (entry.signed_quantity >= 0) {
        const step = applyStockInflow(state, entry.quantity, entry.unit_cost);
        state = { ...step, latest_unit_cost: state.latest_unit_cost };
      } else {
        const step = applyStockOutflow(state, entry.quantity, entry.unit_cost);
        state = { ...step, latest_unit_cost: state.latest_unit_cost };
      }
      if (!reversedIds.has(entry.id)) {
        adjustedQty = roundQty(adjustedQty + entry.signed_quantity);
      }
      continue;
    }

    if (entry.tx_type === 'REVERSAL') {
      const target = entry.reversed_tx_id ? entryById.get(entry.reversed_tx_id) : undefined;
      const targetType: WoodReversibleTxType | undefined =
        entry.reversed_tx_type || (target?.tx_type as WoodReversibleTxType | undefined);

      if (typeof entry.reserved_delta === 'number' && entry.reserved_delta !== 0) {
        reservedStock = roundQty(Math.max(0, reservedStock + entry.reserved_delta));
      }

      if (entry.signed_quantity > 0) {
        const step = applyStockInflow(state, entry.quantity, entry.unit_cost);
        state = { ...step, latest_unit_cost: state.latest_unit_cost };
      } else if (entry.signed_quantity < 0) {
        const rate = targetType === 'PURCHASE' ? target?.unit_cost ?? entry.unit_cost : entry.unit_cost;
        const step = applyStockOutflow(state, entry.quantity, rate);
        state = { ...step, latest_unit_cost: state.latest_unit_cost };
      }
    }
  }

  const activePurchases = ordered.filter(
    (t) => t.tx_type === 'PURCHASE' && !reversedIds.has(t.id)
  );
  const openingEntry = ordered.find((t) => t.tx_type === 'OPENING' && !reversedIds.has(t.id));
  const purchaseHistory = recomputePurchaseRateHistory(
    activePurchases,
    openingEntry ? openingEntry.unit_cost : fallbackOpeningRate
  );

  return {
    available_stock: state.available_stock,
    reserved_stock: reservedStock,
    stock_value: state.stock_value,
    avg_unit_cost: state.avg_unit_cost,
    unit_cost: state.avg_unit_cost,
    opening_qty: openingQty,
    purchased_qty: purchasedQty,
    consumed_qty: consumedQty,
    returned_qty: returnedQty,
    adjusted_qty: adjustedQty,
    first_purchase_rate: purchaseHistory.first_purchase_rate,
    previous_purchase_rate: purchaseHistory.previous_purchase_rate,
    latest_unit_cost: purchaseHistory.latest_unit_cost,
    latest_purchase_date: purchaseHistory.latest_purchase_date,
    purchase_count: purchaseHistory.purchase_count,
    ledger_sequence: lastSeq,
    last_ledger_tx_id: lastTxId,
  };
}

export interface WoodReconciliationReport {
  item_id: string;
  replayed: WoodLedgerReplayResult;
  stored_available_stock: number;
  stored_reserved_stock: number;
  stored_stock_value: number;
  stored_avg_unit_cost: number;
  isConsistent: boolean;
  discrepancies: string[];
}

export function reconcileWoodItemFromLedger(
  item: Pick<
    WoodItemV2,
    'id' | 'available_stock' | 'reserved_stock' | 'stock_value' | 'avg_unit_cost' | 'unit_cost' | 'ledger_sequence'
  >,
  entries: ReadonlyArray<WoodLedgerTransaction>
): WoodReconciliationReport {
  const replayed = replayWoodItemLedger(entries, item.unit_cost);
  const discrepancies: string[] = [];

  if (Math.abs((item.available_stock || 0) - replayed.available_stock) > QTY_EPSILON) {
    discrepancies.push(`available_stock stored=${item.available_stock} vs replayed=${replayed.available_stock}`);
  }
  if (Math.abs((item.reserved_stock || 0) - replayed.reserved_stock) > QTY_EPSILON) {
    discrepancies.push(`reserved_stock stored=${item.reserved_stock} vs replayed=${replayed.reserved_stock}`);
  }
  if (Math.abs((item.stock_value || 0) - replayed.stock_value) > 0.02) {
    discrepancies.push(`stock_value stored=${item.stock_value} vs replayed=${replayed.stock_value}`);
  }
  if (Math.abs((item.avg_unit_cost || 0) - replayed.avg_unit_cost) > 0.01) {
    discrepancies.push(`avg_unit_cost stored=${item.avg_unit_cost} vs replayed=${replayed.avg_unit_cost}`);
  }

  return {
    item_id: item.id,
    replayed,
    stored_available_stock: roundQty(item.available_stock || 0),
    stored_reserved_stock: roundQty(item.reserved_stock || 0),
    stored_stock_value: roundCurrency(item.stock_value || 0),
    stored_avg_unit_cost: roundRate(item.avg_unit_cost || 0),
    isConsistent: discrepancies.length === 0,
    discrepancies,
  };
}

export function verifyWoodPurchaseReversalHistoryConsistency(
  item: Pick<WoodItemV2, 'id' | 'ledger_sequence' | 'last_ledger_tx_id'>,
  readHistory: ReadonlyArray<WoodLedgerTransaction>,
  originalTxId: string,
  historyLimit = MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY
): void {
  if (readHistory.length > historyLimit) {
    throw new Error(
      `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Material "${item.id}" history (${readHistory.length}) exceeds limit (${historyLimit}).`
    );
  }
  const maxSeq = readHistory.reduce((m, t) => Math.max(m, t.ledger_sequence || 0), 0);
  const latestDoc = readHistory.find((t) => t.ledger_sequence === maxSeq);
  if (
    Number(item.ledger_sequence || 0) !== maxSeq ||
    (item.last_ledger_tx_id && latestDoc && item.last_ledger_tx_id !== latestDoc.id)
  ) {
    throw new Error(
      `CONCURRENT_MODIFICATION_DETECTED: Ledger changed concurrently for "${item.id}". Retry safely.`
    );
  }
  if (readHistory.some((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id === originalTxId)) {
    throw new Error(`DUPLICATE_REVERSAL: Transaction "${originalTxId}" has already been reversed.`);
  }
}

export interface WoodPurchasePricePoint {
  tx_id: string;
  date: string;
  supplier_name: string;
  quantity: number;
  unit_rate_excl_gst: number;
  pct_change_vs_prev: number | null;
}

export interface WoodPriceTrendAnalytics {
  summary: PriceTrendRow;
  points: WoodPurchasePricePoint[];
  sixMonthAverageRate: number | null;
  sixMonthVariancePct: number | null;
}

export function computeWoodPriceTrendAnalytics(
  item: WoodItemV2,
  ledgerTxs: ReadonlyArray<WoodLedgerTransaction>,
  referenceDateYmd?: string
): WoodPriceTrendAnalytics {
  const reversedIds = new Set(
    ledgerTxs
      .filter((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id)
      .map((t) => t.reversed_tx_id as string)
  );
  const activePurchases = ledgerTxs
    .filter((t) => t.item_id === item.id && t.tx_type === 'PURCHASE' && !reversedIds.has(t.id))
    .sort((a, b) => {
      const dc = String(a.transaction_date || '').localeCompare(String(b.transaction_date || ''));
      if (dc !== 0) return dc;
      return (a.ledger_sequence || 0) - (b.ledger_sequence || 0);
    });

  const points: WoodPurchasePricePoint[] = activePurchases.map((tx, idx) => {
    const prevRate = idx > 0 ? activePurchases[idx - 1].unit_cost : null;
    const pctChange =
      prevRate !== null && prevRate > 0
        ? roundRate(((tx.unit_cost - prevRate) / prevRate) * 100)
        : null;
    return {
      tx_id: tx.id,
      date: tx.transaction_date,
      supplier_name: tx.supplier_name || item.supplier || 'Direct Supplier',
      quantity: tx.quantity,
      unit_rate_excl_gst: roundRate(tx.unit_cost),
      pct_change_vs_prev: pctChange,
    };
  });

  const summary = computePriceTrendRow(item);
  const refYmd = referenceDateYmd || getISTDateString();
  const sixMonthsAgo = subtractMonthsIST(refYmd, 6);
  const recentPoints = points.filter((p) => p.date >= sixMonthsAgo && p.date <= refYmd);

  const sixMonthAverageRate =
    recentPoints.length > 0
      ? roundRate(
          recentPoints.reduce((s, p) => s + p.unit_rate_excl_gst, 0) / recentPoints.length
        )
      : null;

  const sixMonthVariancePct =
    sixMonthAverageRate !== null && sixMonthAverageRate > 0 && points.length > 0
      ? roundRate(
          ((points[points.length - 1].unit_rate_excl_gst - sixMonthAverageRate) /
            sixMonthAverageRate) *
            100
        )
      : null;

  return {
    summary,
    points,
    sixMonthAverageRate,
    sixMonthVariancePct,
  };
}

export interface PlannedWoodPurchaseLineInput {
  tx_id: string;
  item: WoodItemV2;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent?: number;
  notes?: string;
}

export interface PlanWoodPurchaseBatchParams {
  batchId: string;
  transaction_date: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
  lines: ReadonlyArray<PlannedWoodPurchaseLineInput>;
  activePurchaseHistoryByItemId?: ReadonlyMap<string, ReadonlyArray<WoodLedgerTransaction>>;
  actor: {
    userId: string;
    name: string;
    role: UserRole | string;
    timestampIso: string;
  };
}

export function planWoodPurchaseInvoiceBatch(params: PlanWoodPurchaseBatchParams): {
  batch: WoodPurchaseBatch;
  ledgerTxs: WoodLedgerTransaction[];
  updatedItems: WoodItemV2[];
} {
  const batchId = String(params.batchId || '').trim();
  if (!batchId) throw new Error('INVALID_BATCH_ID: invoice_batch_id is required.');
  if (!params.lines || params.lines.length === 0) {
    throw new Error('EMPTY_PURCHASE_INVOICE: Purchase invoice requires at least one line item.');
  }

  const seenTxIds = new Set<string>();
  const workingItems = new Map<string, WoodItemV2>();
  const workingPurchasesByItem = new Map<string, WoodLedgerTransaction[]>();
  const ledgerTxs: WoodLedgerTransaction[] = [];

  let taxableTotal = 0;
  let gstTotal = 0;
  let totalInclGst = 0;

  for (const line of params.lines) {
    const txId = String(line.tx_id || '').trim();
    if (!txId || seenTxIds.has(txId)) {
      throw new Error(`DUPLICATE_TX_ID: Invalid or duplicate transaction ID "${txId}".`);
    }
    seenTxIds.add(txId);

    const currentItem = workingItems.get(line.item.id) ?? { ...line.item };
    if (currentItem.is_archived) {
      throw new Error(`ITEM_ARCHIVED: Cannot record purchase for archived material "${currentItem.name}".`);
    }

    const valuation = computePurchaseLineValuation({
      quantity: line.quantity,
      unitRateExclGst: line.unit_rate_excl_gst,
      gstPercent: line.gst_percent,
    });

    const nextSeq = (Number(currentItem.ledger_sequence) || 0) + 1;
    const step = applyStockInflow(
      toWoodValuationState(currentItem),
      valuation.quantity,
      valuation.unit_rate_excl_gst
    );

    const resolvedSupplierName = (params.supplier_name || currentItem.supplier || '').trim();
    const ledgerTx: WoodLedgerTransaction = {
      id: txId,
      item_id: currentItem.id,
      ...(currentItem.item_code_normalized ? { item_code: currentItem.item_code_normalized } : {}),
      item_name: currentItem.name,
      tx_type: 'PURCHASE',
      ledger_sequence: nextSeq,
      transaction_date: params.transaction_date,
      quantity: valuation.quantity,
      signed_quantity: valuation.quantity,
      unit_cost: valuation.unit_rate_excl_gst,
      total_cost_excl_gst: valuation.total_cost_excl_gst,
      gst_percent: valuation.gst_percent,
      gst_amount: valuation.gst_amount,
      total_incl_gst: valuation.total_incl_gst,
      ...(params.invoice_no ? { invoice_no: params.invoice_no.trim() } : {}),
      invoice_batch_id: batchId,
      ...(params.supplier_id ? { supplier_id: params.supplier_id } : {}),
      ...(resolvedSupplierName ? { supplier_name: resolvedSupplierName } : {}),
      ...(line.notes || params.notes ? { notes: (line.notes || params.notes || '').trim() } : {}),
      stock_before: step.stock_before,
      stock_after: step.stock_after,
      avg_cost_before: step.avg_cost_before,
      avg_cost_after: step.avg_cost_after,
      stock_value_before: step.stock_value_before,
      stock_value_after: step.stock_value_after,
      created_at: params.actor.timestampIso,
      created_by: params.actor.userId,
      created_by_name: params.actor.name,
      created_by_role: params.actor.role,
    };

    const existingHist =
      workingPurchasesByItem.get(currentItem.id) ??
      [...(params.activePurchaseHistoryByItemId?.get(currentItem.id) ?? [])];
    existingHist.push(ledgerTx);
    workingPurchasesByItem.set(currentItem.id, existingHist);

    const summary = recomputePurchaseRateHistory(existingHist, currentItem.unit_cost);
    const updatedItem: WoodItemV2 = {
      ...currentItem,
      available_stock: step.available_stock,
      stock_value: step.stock_value,
      avg_unit_cost: step.avg_unit_cost,
      unit_cost: step.avg_unit_cost,
      first_purchase_rate: summary.first_purchase_rate,
      previous_purchase_rate: summary.previous_purchase_rate,
      latest_unit_cost: summary.latest_unit_cost,
      latest_purchase_date: summary.latest_purchase_date || params.transaction_date,
      purchase_count: summary.purchase_count,
      purchased_qty: roundQty((Number(currentItem.purchased_qty) || 0) + valuation.quantity),
      supplier: resolvedSupplierName || currentItem.supplier,
      ...(params.supplier_id ? { default_supplier_id: params.supplier_id } : {}),
      ledger_sequence: nextSeq,
      last_ledger_tx_id: txId,
      ledger_migrated: true,
      updated_at: params.actor.timestampIso,
      updated_by: params.actor.userId,
    };

    workingItems.set(currentItem.id, updatedItem);
    ledgerTxs.push(ledgerTx);

    taxableTotal = roundCurrency(taxableTotal + valuation.total_cost_excl_gst);
    gstTotal = roundCurrency(gstTotal + valuation.gst_amount);
    totalInclGst = roundCurrency(totalInclGst + valuation.total_incl_gst);
  }

  const batch: WoodPurchaseBatch = {
    id: batchId,
    ...(params.invoice_no ? { invoice_no: params.invoice_no.trim() } : {}),
    transaction_date: params.transaction_date,
    ...(params.supplier_id ? { supplier_id: params.supplier_id } : {}),
    ...(params.supplier_name ? { supplier_name: params.supplier_name.trim() } : {}),
    tx_ids: ledgerTxs.map((t) => t.id),
    item_ids: Array.from(workingItems.keys()),
    line_count: ledgerTxs.length,
    taxable_total: taxableTotal,
    gst_total: gstTotal,
    total_incl_gst: totalInclGst,
    ...(params.notes ? { notes: params.notes.trim() } : {}),
    status: 'Posted',
    created_at: params.actor.timestampIso,
    created_by: params.actor.userId,
    created_by_name: params.actor.name,
  };

  return {
    batch,
    ledgerTxs,
    updatedItems: Array.from(workingItems.values()),
  };
}

export function planLegacyWoodOpeningMigration(
  items: ReadonlyArray<WoodItem | WoodItemV2>,
  actor: {
    userId: string;
    name: string;
    role: UserRole | string;
    timestampIso: string;
    transactionDate: string;
  }
): Array<{
  item_id: string;
  opening_tx: WoodLedgerTransaction;
  updated_item: WoodItemV2;
}> {
  const result: Array<{
    item_id: string;
    opening_tx: WoodLedgerTransaction;
    updated_item: WoodItemV2;
  }> = [];

  for (const raw of items) {
    if (raw.ledger_migrated) continue;
    const normalized = normalizeWoodItemForUI(raw);
    const openingQty = roundQty(Math.max(0, Number(normalized.available_stock) || 0));
    const openingRate = roundRate(Math.max(0, Number(normalized.unit_cost) || 0));
    const openingValue = openingQty > 0 ? roundCurrency(openingQty * openingRate) : 0;
    const openingTxId = buildOpeningMigrationTxId(`wd_${normalized.id}`);

    const openingTx: WoodLedgerTransaction = {
      id: openingTxId,
      item_id: normalized.id,
      ...(normalized.item_code_normalized ? { item_code: normalized.item_code_normalized } : {}),
      item_name: normalized.name,
      tx_type: 'OPENING',
      ledger_sequence: 1,
      transaction_date: actor.transactionDate,
      quantity: openingQty,
      signed_quantity: openingQty,
      unit_cost: openingRate,
      total_cost_excl_gst: openingValue,
      stock_before: 0,
      stock_after: openingQty,
      avg_cost_before: 0,
      avg_cost_after: openingRate,
      stock_value_before: 0,
      stock_value_after: openingValue,
      notes: 'Idempotent legacy Wood & Boards Master opening balance migration',
      is_migration: true,
      created_at: actor.timestampIso,
      created_by: actor.userId,
      created_by_name: actor.name,
      created_by_role: actor.role,
    };

    const updatedItem: WoodItemV2 = {
      ...normalized,
      available_stock: openingQty,
      reserved_stock: roundQty(Math.max(0, Number(normalized.reserved_stock) || 0)),
      unit_cost: openingRate,
      avg_unit_cost: openingRate,
      stock_value: openingValue,
      latest_unit_cost: openingRate,
      opening_qty: openingQty,
      ledger_sequence: 1,
      last_ledger_tx_id: openingTxId,
      ledger_migrated: true,
      updated_at: actor.timestampIso,
      updated_by: actor.userId,
    };

    result.push({
      item_id: normalized.id,
      opening_tx: openingTx,
      updated_item: updatedItem,
    });
  }

  return result;
}

export function computeWoodLedgerFlowTotals(
  ledger: ReadonlyArray<WoodLedgerTransaction>
): {
  totalPurchasesValue: number;
  totalConsumedValue: number;
  reversedTxIds: Set<string>;
} {
  const reversedTxIds = new Set<string>();
  for (const tx of ledger) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedTxIds.add(tx.reversed_tx_id);
    }
  }

  let totalPurchasesValue = 0;
  let totalConsumedValue = 0;

  for (const tx of ledger) {
    if (reversedTxIds.has(tx.id)) continue;
    const val = Math.max(0, Number(tx.total_cost_excl_gst) || 0);
    if (tx.tx_type === 'PURCHASE') {
      totalPurchasesValue = roundCurrency(totalPurchasesValue + val);
    } else if (tx.tx_type === 'CONSUMPTION') {
      totalConsumedValue = roundCurrency(totalConsumedValue + val);
    }
  }

  return {
    totalPurchasesValue,
    totalConsumedValue,
    reversedTxIds,
  };
}

