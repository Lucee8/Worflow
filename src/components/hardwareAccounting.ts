/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HardwareCountersDoc,
  HardwareIssueAllocation,
  HardwareItemCodeReservation,
  HardwareItemV2,
  HardwareJob,
  HardwareLedgerTransaction,
  HardwarePurchaseBatch,
  HardwareReversibleTxType,
  HardwareStockStatus,
  Order,
  SellingPriceSource,
  UserRole,
} from '../types';
import type { HardwareItem } from './mrpHelpers';

/**
 * Conservative synchronous history cap for PURCHASE reversal inside a Firestore
 * `runTransaction`. Firestore client transactions require reading every document
 * referenced by ID; capping at 150 prevents unbounded transaction contention and
 * timeouts.
 *
 * Offline / Admin Recovery Process for items with >150 ledger entries:
 * 1. Export the item's full `mrp_hardware_ledger` slice ordered by `ledger_sequence ASC`.
 * 2. Run an offline/server-side Admin maintenance script calling `reconcileItemFromLedger()`
 *    against the full history to compute authoritative `available_stock`, `stock_value`,
 *    `avg_unit_cost`, and purchase-price history.
 * 3. Record a manual `ADJUSTMENT` (or controlled admin batch recovery) referencing the
 *    erroneous purchase invoice instead of synchronous client-side full-history replay.
 */
export const MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY = 150;

export const QTY_EPSILON = 1e-6;
export const RATE_EPSILON = 1e-4;
export const CURRENCY_EPSILON = 0.01;

const SAFE_DOC_SKU_PATTERN = /^[A-Z0-9][A-Z0-9._-]{0,63}$/;

export function roundToDecimals(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const scaled = Math.round((value + (value >= 0 ? Number.EPSILON : -Number.EPSILON)) * factor);
  const rounded = scaled / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function roundQty(value: number): number {
  return roundToDecimals(value, 4);
}

export function roundRate(value: number): number {
  return roundToDecimals(value, 4);
}

export function roundCurrency(value: number): number {
  return roundToDecimals(value, 2);
}

/**
 * Normalizes a hardware SKU / item code into a deterministic, Firestore-doc-ID-safe key.
 * Collapses whitespace to '-', uppercases, and rejects '/', '.', '..', or invalid characters.
 */
export function normalizeHardwareItemCode(rawCode: string): string {
  const trimmed = String(rawCode || '').trim().toUpperCase();
  if (!trimmed) {
    throw new Error('INVALID_SKU: Hardware item code cannot be empty.');
  }
  if (trimmed.includes('/')) {
    throw new Error('INVALID_SKU: Hardware item code cannot contain forward slashes (/).');
  }
  const normalized = trimmed.replace(/\s+/g, '-');
  if (normalized === '.' || normalized === '..') {
    throw new Error('INVALID_SKU: Invalid reserved hardware item code.');
  }
  if (!SAFE_DOC_SKU_PATTERN.test(normalized)) {
    throw new Error(
      'INVALID_SKU: Hardware item code must start with A-Z or 0-9 and contain only letters, numbers, ., _, or - (max 64 chars).'
    );
  }
  return normalized;
}

export function normalizeHardwareStaffCode(rawCode: string): string {
  const trimmed = String(rawCode || '').trim().toUpperCase();
  if (!trimmed) {
    throw new Error('INVALID_STAFF_CODE: Staff code cannot be empty.');
  }
  if (trimmed.includes('/')) {
    throw new Error('INVALID_STAFF_CODE: Staff code cannot contain forward slashes (/).');
  }
  const normalized = trimmed.replace(/\s+/g, '-');
  if (normalized === '.' || normalized === '..') {
    throw new Error('INVALID_STAFF_CODE: Invalid reserved staff code.');
  }
  if (!SAFE_DOC_SKU_PATTERN.test(normalized)) {
    throw new Error(
      'INVALID_STAFF_CODE: Staff code must start with A-Z or 0-9 and contain only letters, numbers, ., _, or - (max 64 chars).'
    );
  }
  return normalized;
}

export function getISTDateString(dateInput?: Date | string): string {
  const date =
    dateInput instanceof Date
      ? dateInput
      : typeof dateInput === 'string' && dateInput.trim()
      ? new Date(dateInput)
      : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(safeDate);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) {
      return `${y}-${m}-${d}`;
    }
  } catch {
    // Fallback to fixed +05:30 offset calculation
  }
  const istMs = safeDate.getTime() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

export function subtractMonthsIST(ymd: string, months: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  const base = match
    ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
    : new Date();
  const target = new Date(base.getTime());
  target.setUTCMonth(target.getUTCMonth() - Math.max(0, Math.floor(months)));
  return target.toISOString().slice(0, 10);
}

export function computeHardwareStockStatus(
  availableStock: number,
  lowThreshold: number
): HardwareStockStatus {
  const stock = roundQty(Number(availableStock) || 0);
  const threshold = roundQty(Number(lowThreshold) || 0);
  if (stock <= 0) return 'OUT OF STOCK';
  if (stock <= threshold) return 'REORDER';
  return 'ADEQUATE';
}

export function formatHardwareJobNumber(seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`INVALID_JOB_SEQUENCE: Sequence must be a positive integer, got ${seq}.`);
  }
  return `J-${String(seq).padStart(3, '0')}`;
}

export function normalizeHardwareOrderLineId(rawLineId: string): string {
  const trimmed = String(rawLineId || '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80);
}

export function buildHardwareJobId(orderId: string, orderLineId?: string): string {
  const cleanOrderId = String(orderId || '').trim();
  if (!cleanOrderId) {
    throw new Error('INVALID_ORDER_ID: Cannot build Hardware Job ID without an Order ID.');
  }
  const cleanLine = orderLineId ? normalizeHardwareOrderLineId(orderLineId) : '';
  const sanitizedOrder = normalizeHardwareOrderLineId(cleanOrderId);
  if (!cleanLine || cleanLine === cleanOrderId || cleanLine === sanitizedOrder) {
    return `hwjob_${cleanOrderId}`;
  }
  return `hwjob_${cleanOrderId}__${cleanLine}`;
}

export function buildOpeningMigrationTxId(itemId: string): string {
  const cleanId = String(itemId || '').trim();
  if (!cleanId) {
    throw new Error('INVALID_ITEM_ID: Cannot build opening migration transaction ID without an Item ID.');
  }
  return `tx_opening_${cleanId}`;
}

export function buildReversalTxId(originalTxId: string): string {
  const cleanId = String(originalTxId || '').trim();
  if (!cleanId) {
    throw new Error('INVALID_TX_ID: Cannot build reversal ID without original transaction ID.');
  }
  return `rev_${cleanId}`;
}

export interface PurchaseLineValuation {
  quantity: number;
  unit_rate_excl_gst: number;
  total_cost_excl_gst: number;
  gst_percent: number;
  gst_amount: number;
  total_incl_gst: number;
}

/**
 * Computes informational GST metadata while ensuring warehouse inventory valuation
 * and WMA strictly exclude GST.
 */
export function computePurchaseLineValuation(params: {
  quantity: number;
  unitRateExclGst: number;
  gstPercent?: number;
}): PurchaseLineValuation {
  const quantity = roundQty(Number(params.quantity));
  const unitRateExclGst = roundRate(Number(params.unitRateExclGst));
  const gstPercent = roundCurrency(Math.max(0, Number(params.gstPercent ?? 0)));

  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error('INVALID_QUANTITY: Purchase quantity must be greater than 0.');
  }
  if (!Number.isFinite(unitRateExclGst) || unitRateExclGst < 0) {
    throw new Error('INVALID_RATE: Purchase unit rate cannot be negative.');
  }

  const totalCostExclGst = roundCurrency(quantity * unitRateExclGst);
  const gstAmount = roundCurrency((totalCostExclGst * gstPercent) / 100);
  const totalInclGst = roundCurrency(totalCostExclGst + gstAmount);

  return {
    quantity,
    unit_rate_excl_gst: unitRateExclGst,
    total_cost_excl_gst: totalCostExclGst,
    gst_percent: gstPercent,
    gst_amount: gstAmount,
    total_incl_gst: totalInclGst,
  };
}

export interface ValuationState {
  available_stock: number;
  stock_value: number;
  avg_unit_cost: number;
  latest_unit_cost: number;
}

export interface ValuationStepResult extends ValuationState {
  stock_before: number;
  stock_after: number;
  avg_cost_before: number;
  avg_cost_after: number;
  stock_value_before: number;
  stock_value_after: number;
  total_cost_excl_gst: number;
  applied_rate: number;
}

/**
 * Applies an inventory inflow (`OPENING`, `PURCHASE`, `RETURN`, positive `ADJUSTMENT`,
 * or `REVERSAL` of an `ISSUE` / negative `ADJUSTMENT`) with exact negative-stock deficit
 * recovery rules:
 * - If S < 0 and S + Q <= 0: stock = S + Q, stock_value = 0, preserve previous positive WMA.
 * - If S < 0 and S + Q > 0:  stock = S + Q, stock_value = round2((S + Q) * R), new WMA = round4(R).
 * - If S >= 0: normal WMA blend.
 */
export function applyStockInflow(
  current: ValuationState,
  quantity: number,
  unitRate: number,
  options?: { allowZeroOpening?: boolean }
): ValuationStepResult {
  const S = roundQty(Number(current.available_stock) || 0);
  const prevValue = roundCurrency(Math.max(0, Number(current.stock_value) || 0));
  const prevWMA = roundRate(Math.max(0, Number(current.avg_unit_cost) || 0));
  const Q = roundQty(Number(quantity));
  const R = roundRate(Math.max(0, Number(unitRate) || 0));

  if (!Number.isFinite(Q) || (options?.allowZeroOpening ? Q < 0 : Q <= 0)) {
    throw new Error(`INVALID_INFLOW_QTY: Quantity must be ${options?.allowZeroOpening ? '>= 0' : '> 0'}.`);
  }

  const newStock = roundQty(S + Q);
  const inflowTotalCost = roundCurrency(Q * R);

  let nextValue = 0;
  let nextWMA = prevWMA;

  if (Q === 0 && options?.allowZeroOpening) {
    nextValue = S > 0 ? prevValue : 0;
    nextWMA = prevWMA > 0 ? prevWMA : R;
  } else if (S < 0) {
    if (newStock <= 0) {
      nextValue = 0;
      nextWMA = prevWMA;
    } else {
      nextValue = roundCurrency(newStock * R);
      nextWMA = R;
    }
  } else {
    nextValue = roundCurrency(prevValue + inflowTotalCost);
    nextWMA = newStock > 0 ? roundRate(nextValue / newStock) : prevWMA > 0 ? prevWMA : R;
  }

  return {
    available_stock: newStock,
    stock_value: nextValue,
    avg_unit_cost: nextWMA,
    latest_unit_cost: roundRate(current.latest_unit_cost || 0),
    stock_before: S,
    stock_after: newStock,
    avg_cost_before: prevWMA,
    avg_cost_after: nextWMA,
    stock_value_before: prevValue,
    stock_value_after: nextValue,
    total_cost_excl_gst: inflowTotalCost,
    applied_rate: R,
  };
}

/**
 * Applies an inventory outflow (`ISSUE`, negative `ADJUSTMENT`, or `REVERSAL` of `RETURN` /
 * positive `ADJUSTMENT`). Locks historical cost at `lockedRate`, floors `stock_value` at 0
 * when stock reaches <= 0, and preserves previous positive WMA when <= 0.
 */
export function applyStockOutflow(
  current: ValuationState,
  quantity: number,
  lockedRate?: number
): ValuationStepResult {
  const S = roundQty(Number(current.available_stock) || 0);
  const prevValue = roundCurrency(Math.max(0, Number(current.stock_value) || 0));
  const prevWMA = roundRate(Math.max(0, Number(current.avg_unit_cost) || 0));
  const Q = roundQty(Number(quantity));

  if (!Number.isFinite(Q) || Q <= 0) {
    throw new Error('INVALID_OUTFLOW_QTY: Quantity must be greater than 0.');
  }

  const effectiveRate = roundRate(
    lockedRate !== undefined && lockedRate >= 0
      ? lockedRate
      : prevWMA > 0
      ? prevWMA
      : Math.max(0, Number(current.latest_unit_cost) || 0)
  );

  const newStock = roundQty(S - Q);
  const outflowTotalCost = roundCurrency(Q * effectiveRate);

  let nextValue = 0;
  let nextWMA = prevWMA;

  if (newStock <= 0) {
    nextValue = 0;
    nextWMA = prevWMA > 0 ? prevWMA : effectiveRate;
  } else {
    nextValue = roundCurrency(Math.max(0, prevValue - outflowTotalCost));
    nextWMA = roundRate(nextValue / newStock);
  }

  return {
    available_stock: newStock,
    stock_value: nextValue,
    avg_unit_cost: nextWMA,
    latest_unit_cost: roundRate(current.latest_unit_cost || 0),
    stock_before: S,
    stock_after: newStock,
    avg_cost_before: prevWMA,
    avg_cost_after: nextWMA,
    stock_value_before: prevValue,
    stock_value_after: nextValue,
    total_cost_excl_gst: outflowTotalCost,
    applied_rate: effectiveRate,
  };
}

export interface PurchaseRateHistorySummary {
  purchase_count: number;
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  latest_unit_cost: number;
  latest_purchase_date?: string;
}

/**
 * Computes active purchase-price history from non-reversed `PURCHASE` ledger entries.
 * Uses `transaction_date ASC, ledger_sequence ASC` so backdated invoices reflect true
 * chronological market price trends without ever corrupting ledger replay ordering.
 */
export function recomputePurchaseRateHistory(
  activePurchases: ReadonlyArray<Pick<HardwareLedgerTransaction, 'transaction_date' | 'ledger_sequence' | 'unit_cost'>>,
  fallbackOpeningRate = 0
): PurchaseRateHistorySummary {
  if (!activePurchases.length) {
    return {
      purchase_count: 0,
      first_purchase_rate: null,
      previous_purchase_rate: null,
      latest_unit_cost: roundRate(Math.max(0, fallbackOpeningRate)),
      latest_purchase_date: undefined,
    };
  }

  const sorted = [...activePurchases].sort((a, b) => {
    const dateCmp = String(a.transaction_date || '').localeCompare(String(b.transaction_date || ''));
    if (dateCmp !== 0) return dateCmp;
    return (a.ledger_sequence || 0) - (b.ledger_sequence || 0);
  });

  const count = sorted.length;
  const firstRate = roundRate(sorted[0].unit_cost);
  const latestRate = roundRate(sorted[count - 1].unit_cost);
  const previousRate = count >= 2 ? roundRate(sorted[count - 2].unit_cost) : null;

  return {
    purchase_count: count,
    first_purchase_rate: firstRate,
    previous_purchase_rate: previousRate,
    latest_unit_cost: latestRate,
    latest_purchase_date: sorted[count - 1].transaction_date,
  };
}

export interface LedgerReplayResult {
  available_stock: number;
  stock_value: number;
  avg_unit_cost: number;
  unit_cost: number;
  opening_qty: number;
  purchased_qty: number;
  issued_qty: number;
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

/**
 * Deterministically replays all ledger entries for one hardware item strictly in
 * `ledger_sequence ASC` order (never `transaction_date`).
 *
 * Reversal semantics:
 * - `PURCHASE` / `OPENING` reversed by a `REVERSAL` entry: the reversed inflow & its
 *   `REVERSAL` cancel out from the valuation base so subsequent purchases cleanly absorb
 *   any remaining deficits, while active `ISSUE` entries preserve their exact locked
 *   `unit_cost` without retroactive mutation.
 * - `ISSUE`, `RETURN`, and `ADJUSTMENT` reversals execute directly at their own
 *   `ledger_sequence` using the exact opposite delta and locked original cost, ensuring
 *   reconciliation matches live transaction posting down to 4 decimal places.
 */
export function replayItemLedger(
  allLedgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  fallbackOpeningRate = 0
): LedgerReplayResult {
  const ordered = [...allLedgerTxs].sort((a, b) => a.ledger_sequence - b.ledger_sequence);

  const txById = new Map<string, HardwareLedgerTransaction>();
  const reversedById = new Map<string, HardwareLedgerTransaction>();

  for (const tx of ordered) {
    txById.set(tx.id, tx);
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedById.set(tx.reversed_tx_id, tx);
    }
  }

  let state: ValuationState = {
    available_stock: 0,
    stock_value: 0,
    avg_unit_cost: 0,
    latest_unit_cost: 0,
  };

  let openingQty = 0;
  let purchasedQty = 0;
  let issuedQty = 0;
  let returnedQty = 0;
  let adjustedQty = 0;
  let openingFallback = Math.max(0, fallbackOpeningRate);
  const activePurchases: HardwareLedgerTransaction[] = [];

  for (const tx of ordered) {
    const reversalTx = reversedById.get(tx.id);
    if (reversalTx && (tx.tx_type === 'PURCHASE' || tx.tx_type === 'OPENING')) {
      continue;
    }

    if (tx.tx_type === 'OPENING') {
      openingFallback = Math.max(0, Number(tx.unit_cost) || 0);
      const step = applyStockInflow(state, tx.quantity, tx.unit_cost, { allowZeroOpening: true });
      state = {
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        latest_unit_cost: tx.unit_cost > 0 ? roundRate(tx.unit_cost) : state.latest_unit_cost,
      };
      openingQty = roundQty(openingQty + tx.quantity);
      continue;
    }

    if (tx.tx_type === 'PURCHASE') {
      const step = applyStockInflow(state, tx.quantity, tx.unit_cost);
      state = {
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        latest_unit_cost: roundRate(tx.unit_cost),
      };
      purchasedQty = roundQty(purchasedQty + tx.quantity);
      activePurchases.push(tx);
      continue;
    }

    if (tx.tx_type === 'ISSUE') {
      const step = applyStockOutflow(state, tx.quantity, tx.unit_cost);
      state = {
        ...state,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
      };
      issuedQty = roundQty(issuedQty + tx.quantity);
      continue;
    }

    if (tx.tx_type === 'RETURN') {
      const step = applyStockInflow(state, tx.quantity, tx.unit_cost);
      state = {
        ...state,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
      };
      returnedQty = roundQty(returnedQty + tx.quantity);
      continue;
    }

    if (tx.tx_type === 'ADJUSTMENT') {
      const signed = roundQty(tx.signed_quantity);
      if (signed > 0) {
        const rate = tx.unit_cost > 0 ? tx.unit_cost : state.avg_unit_cost;
        const step = applyStockInflow(state, signed, rate);
        state = {
          ...state,
          available_stock: step.available_stock,
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
        };
      } else if (signed < 0) {
        const step = applyStockOutflow(state, Math.abs(signed), tx.unit_cost);
        state = {
          ...state,
          available_stock: step.available_stock,
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
        };
      }
      adjustedQty = roundQty(adjustedQty + signed);
      continue;
    }

    if (tx.tx_type === 'REVERSAL') {
      const target = tx.reversed_tx_id ? txById.get(tx.reversed_tx_id) : undefined;
      const targetType = tx.reversed_tx_type || target?.tx_type;
      if (targetType === 'PURCHASE' || targetType === 'OPENING') {
        // Paired with its reversed PURCHASE / OPENING entry above.
        continue;
      }

      const origQty = roundQty(target ? target.quantity : tx.quantity);
      const origRate = roundRate(target ? target.unit_cost : tx.unit_cost);

      if (targetType === 'ISSUE') {
        const step = applyStockInflow(state, origQty, origRate);
        state = {
          ...state,
          available_stock: step.available_stock,
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
        };
        issuedQty = roundQty(issuedQty - origQty);
      } else if (targetType === 'RETURN') {
        const step = applyStockOutflow(state, origQty, origRate);
        state = {
          ...state,
          available_stock: step.available_stock,
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
        };
        returnedQty = roundQty(returnedQty - origQty);
      } else if (targetType === 'ADJUSTMENT') {
        const oppositeSigned = roundQty(target ? -target.signed_quantity : tx.signed_quantity);
        if (oppositeSigned > 0) {
          const step = applyStockInflow(state, oppositeSigned, origRate);
          state = {
            ...state,
            available_stock: step.available_stock,
            stock_value: step.stock_value,
            avg_unit_cost: step.avg_unit_cost,
          };
        } else if (oppositeSigned < 0) {
          const step = applyStockOutflow(state, Math.abs(oppositeSigned), origRate);
          state = {
            ...state,
            available_stock: step.available_stock,
            stock_value: step.stock_value,
            avg_unit_cost: step.avg_unit_cost,
          };
        }
        adjustedQty = roundQty(adjustedQty + oppositeSigned);
      }
    }
  }

  const purchaseHistory = recomputePurchaseRateHistory(activePurchases, openingFallback);
  const lastTx = ordered.length > 0 ? ordered[ordered.length - 1] : undefined;

  return {
    available_stock: roundQty(state.available_stock),
    stock_value: roundCurrency(state.stock_value),
    avg_unit_cost: roundRate(state.avg_unit_cost),
    unit_cost: roundRate(state.avg_unit_cost),
    opening_qty: roundQty(openingQty),
    purchased_qty: roundQty(purchasedQty),
    issued_qty: roundQty(issuedQty),
    returned_qty: roundQty(returnedQty),
    adjusted_qty: roundQty(adjustedQty),
    first_purchase_rate: purchaseHistory.first_purchase_rate,
    previous_purchase_rate: purchaseHistory.previous_purchase_rate,
    latest_unit_cost: purchaseHistory.latest_unit_cost,
    latest_purchase_date: purchaseHistory.latest_purchase_date,
    purchase_count: purchaseHistory.purchase_count,
    ledger_sequence: lastTx ? lastTx.ledger_sequence : 0,
    last_ledger_tx_id: lastTx?.id,
  };
}

export interface ItemReconciliationDiscrepancy {
  field: string;
  cached: number | string | null | undefined;
  expected: number | string | null | undefined;
}

export interface ItemReconciliationResult {
  item_id: string;
  reconciled: LedgerReplayResult;
  has_discrepancy: boolean;
  discrepancies: ItemReconciliationDiscrepancy[];
}

export function reconcileItemFromLedger(
  item: Pick<
    HardwareItemV2,
    | 'id'
    | 'available_stock'
    | 'stock_value'
    | 'avg_unit_cost'
    | 'unit_cost'
    | 'opening_qty'
    | 'purchased_qty'
    | 'issued_qty'
    | 'returned_qty'
    | 'adjusted_qty'
    | 'first_purchase_rate'
    | 'previous_purchase_rate'
    | 'latest_unit_cost'
    | 'purchase_count'
    | 'ledger_sequence'
  >,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): ItemReconciliationResult {
  const itemTxs = ledgerTxs.filter((tx) => tx.item_id === item.id);
  const openingTx = itemTxs.find((t) => t.tx_type === 'OPENING');
  const expected = replayItemLedger(itemTxs, openingTx ? openingTx.unit_cost : 0);

  const discrepancies: ItemReconciliationDiscrepancy[] = [];
  const compareNum = (
    field: string,
    cachedVal: number | null | undefined,
    expectedVal: number | null | undefined,
    epsilon: number
  ) => {
    if (cachedVal === null && expectedVal === null) return;
    const c = cachedVal === null || cachedVal === undefined ? null : Number(cachedVal);
    const e = expectedVal === null || expectedVal === undefined ? null : Number(expectedVal);
    if (c === null || e === null || Math.abs(c - e) > epsilon) {
      discrepancies.push({ field, cached: cachedVal, expected: expectedVal });
    }
  };

  compareNum('available_stock', item.available_stock, expected.available_stock, QTY_EPSILON);
  compareNum('stock_value', item.stock_value, expected.stock_value, CURRENCY_EPSILON);
  compareNum('avg_unit_cost', item.avg_unit_cost, expected.avg_unit_cost, RATE_EPSILON);
  compareNum('unit_cost', item.unit_cost, expected.unit_cost, RATE_EPSILON);
  compareNum('opening_qty', item.opening_qty, expected.opening_qty, QTY_EPSILON);
  compareNum('purchased_qty', item.purchased_qty, expected.purchased_qty, QTY_EPSILON);
  compareNum('issued_qty', item.issued_qty, expected.issued_qty, QTY_EPSILON);
  compareNum('returned_qty', item.returned_qty, expected.returned_qty, QTY_EPSILON);
  compareNum('adjusted_qty', item.adjusted_qty, expected.adjusted_qty, QTY_EPSILON);
  compareNum('first_purchase_rate', item.first_purchase_rate, expected.first_purchase_rate, RATE_EPSILON);
  compareNum('previous_purchase_rate', item.previous_purchase_rate, expected.previous_purchase_rate, RATE_EPSILON);
  compareNum('latest_unit_cost', item.latest_unit_cost, expected.latest_unit_cost, RATE_EPSILON);
  compareNum('purchase_count', item.purchase_count, expected.purchase_count, 0);
  compareNum('ledger_sequence', item.ledger_sequence, expected.ledger_sequence, 0);

  return {
    item_id: item.id,
    reconciled: expected,
    has_discrepancy: discrepancies.length > 0,
    discrepancies,
  };
}

export interface JobCostSummary {
  issued_qty_total: number;
  returned_qty_total: number;
  net_qty_total: number;
  issued_cost_total: number;
  returned_cost_total: number;
  net_hardware_cost: number;
}

export interface JobReconciliationResult {
  job_id: string;
  reconciled: JobCostSummary;
  has_discrepancy: boolean;
  discrepancies: ItemReconciliationDiscrepancy[];
}

export function computeJobCostTotals(
  jobLedgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): JobCostSummary {
  const ordered = [...jobLedgerTxs].sort((a, b) => a.ledger_sequence - b.ledger_sequence);
  const txById = new Map<string, HardwareLedgerTransaction>();
  for (const tx of ordered) {
    txById.set(tx.id, tx);
  }

  let issuedQty = 0;
  let returnedQty = 0;
  let issuedCost = 0;
  let returnedCost = 0;

  for (const tx of ordered) {
    if (tx.tx_type === 'ISSUE') {
      issuedQty = roundQty(issuedQty + tx.quantity);
      issuedCost = roundCurrency(issuedCost + tx.total_cost_excl_gst);
    } else if (tx.tx_type === 'RETURN') {
      returnedQty = roundQty(returnedQty + tx.quantity);
      returnedCost = roundCurrency(returnedCost + tx.total_cost_excl_gst);
    } else if (tx.tx_type === 'REVERSAL') {
      const target = tx.reversed_tx_id ? txById.get(tx.reversed_tx_id) : undefined;
      const targetType = tx.reversed_tx_type || target?.tx_type;
      const qty = roundQty(target ? target.quantity : tx.quantity);
      const cost = roundCurrency(target ? target.total_cost_excl_gst : tx.total_cost_excl_gst);
      if (targetType === 'ISSUE') {
        issuedQty = roundQty(issuedQty - qty);
        issuedCost = roundCurrency(issuedCost - cost);
      } else if (targetType === 'RETURN') {
        returnedQty = roundQty(returnedQty - qty);
        returnedCost = roundCurrency(returnedCost - cost);
      }
    }
  }

  return {
    issued_qty_total: roundQty(Math.max(0, issuedQty)),
    returned_qty_total: roundQty(Math.max(0, returnedQty)),
    net_qty_total: roundQty(Math.max(0, issuedQty - returnedQty)),
    issued_cost_total: roundCurrency(Math.max(0, issuedCost)),
    returned_cost_total: roundCurrency(Math.max(0, returnedCost)),
    net_hardware_cost: roundCurrency(Math.max(0, issuedCost - returnedCost)),
  };
}

export function reconcileJobFromLedger(
  job: Pick<
    HardwareJob,
    | 'id'
    | 'issued_qty_total'
    | 'returned_qty_total'
    | 'net_qty_total'
    | 'issued_cost_total'
    | 'returned_cost_total'
    | 'net_hardware_cost'
  >,
  allLedgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): JobReconciliationResult {
  const jobTxs = allLedgerTxs.filter((tx) => tx.job_id === job.id);
  const expected = computeJobCostTotals(jobTxs);
  const discrepancies: ItemReconciliationDiscrepancy[] = [];

  const check = (field: keyof JobCostSummary, epsilon: number) => {
    const cachedVal = Number(job[field] ?? 0);
    const expectedVal = expected[field];
    if (Math.abs(cachedVal - expectedVal) > epsilon) {
      discrepancies.push({ field, cached: cachedVal, expected: expectedVal });
    }
  };

  check('issued_qty_total', QTY_EPSILON);
  check('returned_qty_total', QTY_EPSILON);
  check('net_qty_total', QTY_EPSILON);
  check('issued_cost_total', CURRENCY_EPSILON);
  check('returned_cost_total', CURRENCY_EPSILON);
  check('net_hardware_cost', CURRENCY_EPSILON);

  return {
    job_id: job.id,
    reconciled: expected,
    has_discrepancy: discrepancies.length > 0,
    discrepancies,
  };
}

export function resolveJobSellingPrice(
  order: Pick<Order, 'total_amount'>,
  adminOverridePrice?: number | null
): { selling_price: number; selling_price_source: SellingPriceSource } {
  if (adminOverridePrice !== undefined && adminOverridePrice !== null && Number.isFinite(adminOverridePrice)) {
    if (adminOverridePrice < 0) {
      throw new Error('INVALID_SELLING_PRICE: Admin override selling price cannot be negative.');
    }
    return {
      selling_price: roundCurrency(adminOverridePrice),
      selling_price_source: 'admin_override',
    };
  }
  if (typeof order.total_amount === 'number' && Number.isFinite(order.total_amount) && order.total_amount >= 0) {
    return {
      selling_price: roundCurrency(order.total_amount),
      selling_price_source: 'order_total_amount',
    };
  }
  return {
    selling_price: 0,
    selling_price_source: 'unset',
  };
}

export interface LegacyHardwareMigrationItemPlan {
  item_id: string;
  opening_tx: HardwareLedgerTransaction;
  updated_item_fields: Partial<HardwareItemV2>;
  code_reservation?: HardwareItemCodeReservation;
}

export interface LegacyHardwareMigrationPlan {
  toMigrate: LegacyHardwareMigrationItemPlan[];
  skippedAlreadyMigratedIds: string[];
}

export function planLegacyHardwareOpeningMigration(
  existingItems: ReadonlyArray<HardwareItem>,
  existingOpeningTxIds: ReadonlySet<string>,
  existingCodeMap: ReadonlyMap<string, HardwareItemCodeReservation>,
  actor: {
    userId: string;
    name: string;
    role: UserRole | string;
    timestampIso: string;
    transactionDate: string;
  }
): LegacyHardwareMigrationPlan {
  const toMigrate: LegacyHardwareMigrationItemPlan[] = [];
  const skippedAlreadyMigratedIds: string[] = [];

  for (const rawItem of existingItems) {
    const openingTxId = buildOpeningMigrationTxId(rawItem.id);
    if (rawItem.ledger_migrated || existingOpeningTxIds.has(openingTxId)) {
      skippedAlreadyMigratedIds.push(rawItem.id);
      continue;
    }

    const openingQty = roundQty(Number(rawItem.available_stock) || 0);
    const openingRate = roundRate(Math.max(0, Number(rawItem.unit_cost) || 0));
    const openingValue = openingQty > 0 ? roundCurrency(openingQty * openingRate) : 0;

    let codeReservation: HardwareItemCodeReservation | undefined;
    let normalizedCode: string | undefined;
    if (rawItem.item_code && rawItem.item_code.trim()) {
      normalizedCode = normalizeHardwareItemCode(rawItem.item_code);
      const held = existingCodeMap.get(normalizedCode);
      if (held && held.active && held.item_id !== rawItem.id) {
        throw new Error(
          `SKU_CONFLICT: Item "${rawItem.name}" (${rawItem.id}) conflicts with normalized SKU "${normalizedCode}" held by "${held.item_id}".`
        );
      }
      codeReservation = {
        id: normalizedCode,
        item_code: rawItem.item_code.trim().toUpperCase(),
        item_code_normalized: normalizedCode,
        item_id: rawItem.id,
        active: true,
        created_at: actor.timestampIso,
        created_by: actor.userId,
      };
    }

    const openingTx: HardwareLedgerTransaction = {
      id: openingTxId,
      item_id: rawItem.id,
      ...(normalizedCode ? { item_code: normalizedCode } : {}),
      item_name: rawItem.name,
      tx_type: 'OPENING',
      ledger_sequence: 1,
      transaction_date: actor.transactionDate,
      quantity: Math.max(0, openingQty),
      signed_quantity: openingQty,
      unit_cost: openingRate,
      total_cost_excl_gst: openingValue,
      stock_before: 0,
      stock_after: openingQty,
      avg_cost_before: 0,
      avg_cost_after: openingRate,
      stock_value_before: 0,
      stock_value_after: openingValue,
      notes: 'Idempotent legacy Hardware Master opening stock migration',
      is_migration: true,
      created_at: actor.timestampIso,
      created_by: actor.userId,
      created_by_name: actor.name,
      created_by_role: actor.role,
    };

    toMigrate.push({
      item_id: rawItem.id,
      opening_tx: openingTx,
      code_reservation: codeReservation,
      updated_item_fields: {
        // Strictly preserve existing id, available_stock, unit_cost, and legacy reserved_stock
        available_stock: openingQty,
        reserved_stock: Number(rawItem.reserved_stock) || 0,
        unit_cost: openingRate,
        avg_unit_cost: openingRate,
        stock_value: openingValue,
        first_purchase_rate: rawItem.first_purchase_rate ?? null,
        previous_purchase_rate: rawItem.previous_purchase_rate ?? null,
        latest_unit_cost: openingRate,
        purchase_count: rawItem.purchase_count ?? 0,
        opening_qty: Math.max(0, openingQty),
        purchased_qty: rawItem.purchased_qty ?? 0,
        issued_qty: rawItem.issued_qty ?? 0,
        returned_qty: rawItem.returned_qty ?? 0,
        adjusted_qty: rawItem.adjusted_qty ?? 0,
        ledger_sequence: 1,
        last_ledger_tx_id: openingTxId,
        ledger_migrated: true,
        ...(normalizedCode ? { item_code_normalized: normalizedCode } : {}),
      },
    });
  }

  return { toMigrate, skippedAlreadyMigratedIds };
}

export interface HardwareDashboardStats {
  total_active_items: number;
  archived_items_count: number;
  out_of_stock_count: number;
  reorder_count: number;
  adequate_count: number;
  total_stock_units: number;
  total_inventory_value: number;
  total_purchases_value: number;
  total_issued_value: number;
  total_returned_value: number;
  net_issued_value: number;
  active_jobs_count: number;
  completed_jobs_count: number;
  review_required_jobs_count: number;
  total_jobs_selling_price: number;
  total_jobs_net_hardware_cost: number;
  hardware_cost_pct_of_selling_price: number;
}

export function computeHardwareDashboardStats(
  items: ReadonlyArray<Pick<HardwareItemV2, 'available_stock' | 'low_threshold' | 'stock_value' | 'unit_cost' | 'is_archived'>>,
  jobs: ReadonlyArray<Pick<HardwareJob, 'status' | 'review_required' | 'selling_price' | 'net_hardware_cost' | 'issued_cost_total' | 'returned_cost_total'>>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): HardwareDashboardStats {
  const activeItems = items.filter((i) => !i.is_archived);
  const archivedItemsCount = items.length - activeItems.length;

  let outOfStockCount = 0;
  let reorderCount = 0;
  let adequateCount = 0;
  let totalStockUnits = 0;
  let totalInventoryValue = 0;

  for (const item of activeItems) {
    const stock = roundQty(Number(item.available_stock) || 0);
    const status = computeHardwareStockStatus(stock, item.low_threshold);
    if (status === 'OUT OF STOCK') outOfStockCount += 1;
    else if (status === 'REORDER') reorderCount += 1;
    else adequateCount += 1;

    totalStockUnits = roundQty(totalStockUnits + stock);
    const itemVal =
      typeof item.stock_value === 'number' && Number.isFinite(item.stock_value)
        ? item.stock_value
        : stock > 0
        ? roundCurrency(stock * (Number(item.unit_cost) || 0))
        : 0;
    totalInventoryValue = roundCurrency(totalInventoryValue + Math.max(0, itemVal));
  }

  const txById = new Map<string, HardwareLedgerTransaction>();
  for (const tx of ledgerTxs) {
    txById.set(tx.id, tx);
  }

  let totalPurchasesValue = 0;
  let totalIssuedValue = 0;
  let totalReturnedValue = 0;

  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'PURCHASE') {
      totalPurchasesValue = roundCurrency(totalPurchasesValue + tx.total_cost_excl_gst);
    } else if (tx.tx_type === 'ISSUE') {
      totalIssuedValue = roundCurrency(totalIssuedValue + tx.total_cost_excl_gst);
    } else if (tx.tx_type === 'RETURN') {
      totalReturnedValue = roundCurrency(totalReturnedValue + tx.total_cost_excl_gst);
    } else if (tx.tx_type === 'REVERSAL') {
      const target = tx.reversed_tx_id ? txById.get(tx.reversed_tx_id) : undefined;
      const targetType = tx.reversed_tx_type || target?.tx_type;
      const cost = roundCurrency(target ? target.total_cost_excl_gst : tx.total_cost_excl_gst);
      if (targetType === 'PURCHASE') {
        totalPurchasesValue = roundCurrency(totalPurchasesValue - cost);
      } else if (targetType === 'ISSUE') {
        totalIssuedValue = roundCurrency(totalIssuedValue - cost);
      } else if (targetType === 'RETURN') {
        totalReturnedValue = roundCurrency(totalReturnedValue - cost);
      }
    }
  }

  let activeJobsCount = 0;
  let completedJobsCount = 0;
  let reviewRequiredJobsCount = 0;
  let totalJobsSellingPrice = 0;
  let totalJobsNetCost = 0;

  for (const job of jobs) {
    if (job.status === 'Completed') completedJobsCount += 1;
    else activeJobsCount += 1;
    if (job.review_required) reviewRequiredJobsCount += 1;
    totalJobsSellingPrice = roundCurrency(totalJobsSellingPrice + Math.max(0, Number(job.selling_price) || 0));
    totalJobsNetCost = roundCurrency(totalJobsNetCost + Math.max(0, Number(job.net_hardware_cost) || 0));
  }

  const hwPctOfSelling =
    totalJobsSellingPrice > 0
      ? roundRate((totalJobsNetCost / totalJobsSellingPrice) * 100)
      : 0;

  return {
    total_active_items: activeItems.length,
    archived_items_count: archivedItemsCount,
    out_of_stock_count: outOfStockCount,
    reorder_count: reorderCount,
    adequate_count: adequateCount,
    total_stock_units: totalStockUnits,
    total_inventory_value: totalInventoryValue,
    total_purchases_value: roundCurrency(Math.max(0, totalPurchasesValue)),
    total_issued_value: roundCurrency(Math.max(0, totalIssuedValue)),
    total_returned_value: roundCurrency(Math.max(0, totalReturnedValue)),
    net_issued_value: roundCurrency(Math.max(0, totalIssuedValue - totalReturnedValue)),
    active_jobs_count: activeJobsCount,
    completed_jobs_count: completedJobsCount,
    review_required_jobs_count: reviewRequiredJobsCount,
    total_jobs_selling_price: totalJobsSellingPrice,
    total_jobs_net_hardware_cost: totalJobsNetCost,
    hardware_cost_pct_of_selling_price: hwPctOfSelling,
  };
}

export interface PriceTrendRow {
  item_id: string;
  item_code?: string;
  item_name: string;
  purchase_count: number;
  first_purchase_rate: number | null;
  previous_purchase_rate: number | null;
  latest_unit_cost: number;
  pct_change_vs_previous: number | null;
  pct_change_vs_first: number | null;
}

export function computePriceTrendRow(item: Pick<
  HardwareItemV2,
  'id' | 'item_code' | 'name' | 'purchase_count' | 'first_purchase_rate' | 'previous_purchase_rate' | 'latest_unit_cost'
>): PriceTrendRow {
  const latest = roundRate(Number(item.latest_unit_cost) || 0);
  const prev = item.previous_purchase_rate ?? null;
  const first = item.first_purchase_rate ?? null;

  const pctVsPrev =
    prev !== null && prev > 0 ? roundRate(((latest - prev) / prev) * 100) : null;
  const pctVsFirst =
    first !== null && first > 0 ? roundRate(((latest - first) / first) * 100) : null;

  return {
    item_id: item.id,
    item_code: item.item_code,
    item_name: item.name,
    purchase_count: item.purchase_count || 0,
    first_purchase_rate: first,
    previous_purchase_rate: prev,
    latest_unit_cost: latest,
    pct_change_vs_previous: pctVsPrev,
    pct_change_vs_first: pctVsFirst,
  };
}

export interface JobLatestRateComparison {
  job_id: string;
  net_hardware_cost: number;
  cost_at_latest_rates: number;
  extra_cost_vs_recorded: number;
  pct_of_selling_price: number;
}

export function computeJobLatestRateComparison(
  job: Pick<HardwareJob, 'id' | 'selling_price' | 'net_hardware_cost'>,
  jobLedgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  latestRateByItemId: ReadonlyMap<string, number>
): JobLatestRateComparison {
  const ordered = [...jobLedgerTxs]
    .filter((tx) => tx.job_id === job.id)
    .sort((a, b) => a.ledger_sequence - b.ledger_sequence);
  const txById = new Map<string, HardwareLedgerTransaction>();
  for (const tx of ordered) {
    txById.set(tx.id, tx);
  }

  const netQtyByItem = new Map<string, number>();
  for (const tx of ordered) {
    if (tx.tx_type === 'ISSUE') {
      netQtyByItem.set(tx.item_id, roundQty((netQtyByItem.get(tx.item_id) || 0) + tx.quantity));
    } else if (tx.tx_type === 'RETURN') {
      netQtyByItem.set(tx.item_id, roundQty((netQtyByItem.get(tx.item_id) || 0) - tx.quantity));
    } else if (tx.tx_type === 'REVERSAL') {
      const target = tx.reversed_tx_id ? txById.get(tx.reversed_tx_id) : undefined;
      const targetType = tx.reversed_tx_type || target?.tx_type;
      const qty = roundQty(target ? target.quantity : tx.quantity);
      if (targetType === 'ISSUE') {
        netQtyByItem.set(tx.item_id, roundQty((netQtyByItem.get(tx.item_id) || 0) - qty));
      } else if (targetType === 'RETURN') {
        netQtyByItem.set(tx.item_id, roundQty((netQtyByItem.get(tx.item_id) || 0) + qty));
      }
    }
  }

  let costAtLatestRates = 0;
  for (const [itemId, netQty] of netQtyByItem.entries()) {
    if (netQty <= 0) continue;
    const latestRate = roundRate(Math.max(0, latestRateByItemId.get(itemId) ?? 0));
    costAtLatestRates = roundCurrency(costAtLatestRates + roundCurrency(netQty * latestRate));
  }

  const recordedCost = roundCurrency(Math.max(0, Number(job.net_hardware_cost) || 0));
  const extraCost = roundCurrency(costAtLatestRates - recordedCost);
  const sellingPrice = roundCurrency(Math.max(0, Number(job.selling_price) || 0));

  return {
    job_id: job.id,
    net_hardware_cost: recordedCost,
    cost_at_latest_rates: costAtLatestRates,
    extra_cost_vs_recorded: extraCost,
    pct_of_selling_price: sellingPrice > 0 ? roundRate((recordedCost / sellingPrice) * 100) : 0,
  };
}

/**
 * Pure validation & helper guards shared between transaction service and unit tests.
 */
export function validateReturnAllocation(
  allocation: Pick<HardwareIssueAllocation, 'issued_quantity' | 'returned_quantity' | 'remaining_returnable_quantity' | 'locked_unit_cost' | 'is_reversed'>,
  returnQty: number
): {
  new_returned_quantity: number;
  new_remaining_returnable_quantity: number;
  locked_unit_cost: number;
  total_return_cost: number;
} {
  if (allocation.is_reversed) {
    throw new Error('ISSUE_ALREADY_REVERSED: Cannot return hardware against a reversed issue entry.');
  }
  const q = roundQty(Number(returnQty));
  if (!Number.isFinite(q) || q <= 0) {
    throw new Error('INVALID_RETURN_QTY: Return quantity must be greater than 0.');
  }
  const remaining = roundQty(Number(allocation.remaining_returnable_quantity));
  if (q - remaining > QTY_EPSILON) {
    throw new Error(
      `OVER_RETURN_REJECTED: Return quantity (${q}) exceeds remaining returnable quantity (${remaining}).`
    );
  }
  const nextReturned = roundQty(allocation.returned_quantity + q);
  const nextRemaining = roundQty(Math.max(0, allocation.issued_quantity - nextReturned));
  const lockedRate = roundRate(Math.max(0, Number(allocation.locked_unit_cost) || 0));
  return {
    new_returned_quantity: nextReturned,
    new_remaining_returnable_quantity: nextRemaining,
    locked_unit_cost: lockedRate,
    total_return_cost: roundCurrency(q * lockedRate),
  };
}

export function validateReturnReason(
  rawReason: string,
  rawNotes?: string
): { reason: string; notes?: string } {
  const reason = String(rawReason || '').trim();
  if (reason.length < 3) {
    throw new Error('RETURN_REASON_REQUIRED: Returning hardware requires a descriptive reason.');
  }
  const cleanNotes = typeof rawNotes === 'string' ? rawNotes.trim() : '';
  return {
    reason,
    ...(cleanNotes ? { notes: cleanNotes } : {}),
  };
}

export function allocateNextJobCounter(
  existingCounter: Partial<HardwareCountersDoc> | null | undefined,
  jobId: string,
  timestampIso: string,
  actorUserId: string
): { job_seq: number; job_number: string; next_counter_doc: HardwareCountersDoc } {
  const seq =
    typeof existingCounter?.next_job_seq === 'number' && existingCounter.next_job_seq >= 1
      ? Math.floor(existingCounter.next_job_seq)
      : 1;
  const jobNumber = formatHardwareJobNumber(seq);
  return {
    job_seq: seq,
    job_number: jobNumber,
    next_counter_doc: {
      id: 'counters',
      next_job_seq: seq + 1,
      last_job_number: jobNumber,
      last_job_id: jobId,
      updated_at: timestampIso,
      updated_by: actorUserId,
    },
  };
}

/**
 * Pure concurrency & scalability guard for PURCHASE reversal:
 * - Aborts safely if ledger history exceeds `historyLimit` (default 150)
 * - Verifies `item.ledger_sequence` and `item.last_ledger_tx_id` match the fetched history
 * - Rejects duplicate reversal entries
 */
export function verifyPurchaseReversalHistoryConsistency(
  item: Pick<HardwareItemV2, 'id' | 'ledger_sequence' | 'last_ledger_tx_id'>,
  readHistory: ReadonlyArray<HardwareLedgerTransaction>,
  originalTxId: string,
  historyLimit = MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY
): void {
  if (readHistory.length > historyLimit) {
    throw new Error(
      `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Item "${item.id}" history (${readHistory.length}) exceeds limit (${historyLimit}).`
    );
  }
  const maxSeqInRead = readHistory.reduce((max, t) => Math.max(max, t.ledger_sequence || 0), 0);
  const latestDocInRead = readHistory.find((t) => t.ledger_sequence === maxSeqInRead);
  if (
    Number(item.ledger_sequence || 0) !== maxSeqInRead ||
    (item.last_ledger_tx_id && latestDocInRead && item.last_ledger_tx_id !== latestDocInRead.id)
  ) {
    throw new Error(
      `CONCURRENT_MODIFICATION_DETECTED: Item "${item.id}" ledger changed concurrently during PURCHASE reversal (expected seq ${maxSeqInRead}, got ${item.ledger_sequence}). Retry safely.`
    );
  }
  if (readHistory.some((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id === originalTxId)) {
    throw new Error(`DUPLICATE_REVERSAL: Transaction "${originalTxId}" already has a reversal entry.`);
  }
}

// ==========================================
// STAGE 3.1 MULTI-LINE INVOICE BATCH PLANNERS
// ==========================================

export interface PlannedPurchaseInvoiceLineInput {
  tx_id: string;
  item: HardwareItemV2;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent?: number;
  notes?: string;
}

export interface PlanPurchaseInvoiceBatchParams {
  batchId: string;
  transaction_date: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
  lines: ReadonlyArray<PlannedPurchaseInvoiceLineInput>;
  activePurchaseHistoryByItemId?: ReadonlyMap<string, ReadonlyArray<HardwareLedgerTransaction>>;
  actor: {
    userId: string;
    name: string;
    role: UserRole | string;
    timestampIso: string;
  };
}

export interface PlannedPurchaseInvoiceBatchResult {
  batch: HardwarePurchaseBatch;
  ledgerTxs: HardwareLedgerTransaction[];
  updatedItems: HardwareItemV2[];
}

/**
 * Pure atomic planner for multi-line supplier purchase invoices.
 * Rejects the entire batch before emitting any writes if any line is invalid,
 * targets an archived item, or repeats a transaction ID.
 * Supports multiple lines targeting distinct items OR the same item sequentially.
 */
export function planPurchaseInvoiceBatch(
  params: PlanPurchaseInvoiceBatchParams
): PlannedPurchaseInvoiceBatchResult {
  const batchId = String(params.batchId || '').trim();
  if (!batchId) {
    throw new Error('INVALID_BATCH_ID: invoice_batch_id is required.');
  }
  if (!params.lines || params.lines.length === 0) {
    throw new Error('EMPTY_PURCHASE_INVOICE: Purchase invoice requires at least one line item.');
  }

  const seenTxIds = new Set<string>();
  const workingItems = new Map<string, HardwareItemV2>();
  const workingPurchasesByItem = new Map<string, HardwareLedgerTransaction[]>();
  const ledgerTxs: HardwareLedgerTransaction[] = [];

  let taxableTotal = 0;
  let gstTotal = 0;
  let totalInclGst = 0;

  for (let idx = 0; idx < params.lines.length; idx++) {
    const line = params.lines[idx];
    const txId = String(line.tx_id || '').trim();
    if (!txId) {
      throw new Error(`INVALID_TX_ID: Purchase line ${idx + 1} is missing a transaction ID.`);
    }
    if (seenTxIds.has(txId)) {
      throw new Error(`DUPLICATE_TX_ID: Duplicate transaction ID "${txId}" within purchase batch.`);
    }
    seenTxIds.add(txId);

    const existingItem = workingItems.get(line.item.id) || { ...line.item };
    if (existingItem.is_archived) {
      throw new Error(`ITEM_ARCHIVED: Cannot record purchase against archived item "${existingItem.name}".`);
    }

    const valuation = computePurchaseLineValuation({
      quantity: line.quantity,
      unitRateExclGst: line.unit_rate_excl_gst,
      gstPercent: line.gst_percent,
    });

    const nextSeq = (Number(existingItem.ledger_sequence) || 0) + 1;
    const prevState: ValuationState = {
      available_stock: roundQty(Number(existingItem.available_stock) || 0),
      stock_value: roundCurrency(Math.max(0, Number(existingItem.stock_value) || 0)),
      avg_unit_cost: roundRate(
        typeof existingItem.avg_unit_cost === 'number' && Number.isFinite(existingItem.avg_unit_cost)
          ? existingItem.avg_unit_cost
          : Number(existingItem.unit_cost) || 0
      ),
      latest_unit_cost: roundRate(
        typeof existingItem.latest_unit_cost === 'number' && Number.isFinite(existingItem.latest_unit_cost)
          ? existingItem.latest_unit_cost
          : Number(existingItem.unit_cost) || 0
      ),
    };

    const step = applyStockInflow(prevState, valuation.quantity, valuation.unit_rate_excl_gst);
    const resolvedSupplierName = (params.supplier_name || existingItem.supplier || '').trim();
    const combinedNotes = [params.notes?.trim(), line.notes?.trim()].filter(Boolean).join(' · ');

    const ledgerTx: HardwareLedgerTransaction = {
      id: txId,
      item_id: existingItem.id,
      ...(existingItem.item_code_normalized ? { item_code: existingItem.item_code_normalized } : {}),
      item_name: existingItem.name,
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
      invoice_batch_id: batchId,
      ...(params.invoice_no?.trim() ? { invoice_no: params.invoice_no.trim() } : {}),
      ...(params.supplier_id ? { supplier_id: params.supplier_id } : {}),
      ...(resolvedSupplierName ? { supplier_name: resolvedSupplierName } : {}),
      ...(combinedNotes ? { notes: combinedNotes } : {}),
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

    const isBackdated = Boolean(
      existingItem.latest_purchase_date && params.transaction_date < existingItem.latest_purchase_date
    );
    const providedHist = params.activePurchaseHistoryByItemId?.get(existingItem.id);
    let firstPurchaseRate: number | null;
    let previousPurchaseRate: number | null;
    let latestUnitCost: number;
    let latestPurchaseDate: string;
    let purchaseCount: number;

    if (isBackdated && providedHist) {
      const prior = workingPurchasesByItem.get(existingItem.id) || [...providedHist];
      const combined = [...prior, ledgerTx];
      workingPurchasesByItem.set(existingItem.id, combined);
      const summary = recomputePurchaseRateHistory(combined, existingItem.unit_cost);
      firstPurchaseRate = summary.first_purchase_rate;
      previousPurchaseRate = summary.previous_purchase_rate;
      latestUnitCost = summary.latest_unit_cost;
      latestPurchaseDate = summary.latest_purchase_date || params.transaction_date;
      purchaseCount = summary.purchase_count;
    } else {
      const prevCount = Number(existingItem.purchase_count) || 0;
      firstPurchaseRate =
        prevCount === 0 || existingItem.first_purchase_rate === null || existingItem.first_purchase_rate === undefined
          ? valuation.unit_rate_excl_gst
          : roundRate(existingItem.first_purchase_rate);
      previousPurchaseRate =
        prevCount >= 1
          ? roundRate(
              typeof existingItem.latest_unit_cost === 'number' && Number.isFinite(existingItem.latest_unit_cost)
                ? existingItem.latest_unit_cost
                : Number(existingItem.avg_unit_cost) || 0
            )
          : null;
      latestUnitCost = valuation.unit_rate_excl_gst;
      latestPurchaseDate =
        !existingItem.latest_purchase_date || params.transaction_date >= existingItem.latest_purchase_date
          ? params.transaction_date
          : existingItem.latest_purchase_date;
      purchaseCount = prevCount + 1;

      if (workingPurchasesByItem.has(existingItem.id)) {
        workingPurchasesByItem.get(existingItem.id)!.push(ledgerTx);
      }
    }

    const updatedItem: HardwareItemV2 = {
      ...existingItem,
      available_stock: step.available_stock,
      stock_value: step.stock_value,
      avg_unit_cost: step.avg_unit_cost,
      unit_cost: step.avg_unit_cost,
      first_purchase_rate: firstPurchaseRate,
      previous_purchase_rate: previousPurchaseRate,
      latest_unit_cost: latestUnitCost,
      latest_purchase_date: latestPurchaseDate,
      purchase_count: purchaseCount,
      purchased_qty: roundQty((Number(existingItem.purchased_qty) || 0) + valuation.quantity),
      supplier: resolvedSupplierName || existingItem.supplier,
      ...(params.supplier_id ? { default_supplier_id: params.supplier_id } : {}),
      ledger_sequence: nextSeq,
      last_ledger_tx_id: txId,
      updated_at: params.actor.timestampIso,
      updated_by: params.actor.userId,
    };

    workingItems.set(existingItem.id, updatedItem);
    ledgerTxs.push(ledgerTx);

    taxableTotal = roundCurrency(taxableTotal + valuation.total_cost_excl_gst);
    gstTotal = roundCurrency(gstTotal + valuation.gst_amount);
    totalInclGst = roundCurrency(totalInclGst + valuation.total_incl_gst);
  }

  const updatedItems = Array.from(workingItems.values());
  const batch: HardwarePurchaseBatch = {
    id: batchId,
    ...(params.invoice_no?.trim() ? { invoice_no: params.invoice_no.trim() } : {}),
    transaction_date: params.transaction_date,
    ...(params.supplier_id ? { supplier_id: params.supplier_id } : {}),
    ...(params.supplier_name?.trim() ? { supplier_name: params.supplier_name.trim() } : {}),
    tx_ids: ledgerTxs.map((t) => t.id),
    item_ids: updatedItems.map((i) => i.id),
    line_count: ledgerTxs.length,
    taxable_total: taxableTotal,
    gst_total: gstTotal,
    total_incl_gst: totalInclGst,
    ...(params.notes?.trim() ? { notes: params.notes.trim() } : {}),
    status: 'Posted',
    created_at: params.actor.timestampIso,
    created_by: params.actor.userId,
    created_by_name: params.actor.name,
  };

  return { batch, ledgerTxs, updatedItems };
}

export interface PlanPurchaseInvoiceBatchReversalParams {
  batch: HardwarePurchaseBatch;
  originalTxs: ReadonlyArray<HardwareLedgerTransaction>;
  alreadyReversedTxIds?: ReadonlyArray<string>;
  itemsById: ReadonlyMap<string, HardwareItemV2>;
  itemHistoriesById: ReadonlyMap<string, ReadonlyArray<HardwareLedgerTransaction>>;
  reversalReason: string;
  transactionDate: string;
  historyLimit?: number;
  actor: {
    userId: string;
    name: string;
    role: UserRole | string;
    timestampIso: string;
  };
}

export interface PlannedPurchaseInvoiceBatchReversalResult {
  updatedBatch: HardwarePurchaseBatch;
  reversalTxs: HardwareLedgerTransaction[];
  updatedItems: HardwareItemV2[];
}

/**
 * Pure atomic planner for reversing a purchase invoice batch (including completing
 * reversal of remaining unreversed lines on a Partially Reversed batch).
 * Prevents duplicate batch reversal and replays each affected item's ledger atomically.
 */
export function planPurchaseInvoiceBatchReversal(
  params: PlanPurchaseInvoiceBatchReversalParams
): PlannedPurchaseInvoiceBatchReversalResult {
  const reversalReason = (params.reversalReason || '').trim();
  if (reversalReason.length < 3) {
    throw new Error('REVERSAL_REASON_REQUIRED: Invoice batch reversals require an audit reason.');
  }
  if (params.batch.status === 'Reversed') {
    throw new Error(
      `DUPLICATE_INVOICE_REVERSAL: Purchase invoice batch "${params.batch.id}" has already been reversed.`
    );
  }
  if (!params.originalTxs.length) {
    throw new Error(
      `ORIGINAL_BATCH_LINES_NOT_FOUND: No remaining unreversed purchase transactions found for invoice batch "${params.batch.id}".`
    );
  }

  const historyLimit = Math.max(1, Math.floor(params.historyLimit ?? MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY));
  const txsByItem = new Map<string, HardwareLedgerTransaction[]>();

  for (const orig of params.originalTxs) {
    if (orig.tx_type !== 'PURCHASE') {
      throw new Error(`INVALID_BATCH_TX_TYPE: Transaction "${orig.id}" is "${orig.tx_type}", expected PURCHASE.`);
    }
    const bucket = txsByItem.get(orig.item_id) || [];
    bucket.push(orig);
    txsByItem.set(orig.item_id, bucket);
  }

  const reversalTxs: HardwareLedgerTransaction[] = [];
  const updatedItems: HardwareItemV2[] = [];

  for (const [itemId, itemBatchLines] of txsByItem.entries()) {
    const item = params.itemsById.get(itemId);
    if (!item) {
      throw new Error(`ITEM_NOT_FOUND: Hardware item "${itemId}" does not exist.`);
    }
    const baseHistory = [...(params.itemHistoriesById.get(itemId) || [])];
    if (baseHistory.length + itemBatchLines.length > historyLimit) {
      throw new Error(
        `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Item "${itemId}" history (${baseHistory.length}) exceeds limit (${historyLimit}).`
      );
    }

    const orderedLines = [...itemBatchLines].sort((a, b) => a.ledger_sequence - b.ledger_sequence);
    for (const line of orderedLines) {
      verifyPurchaseReversalHistoryConsistency(
        {
          id: item.id,
          ledger_sequence: item.ledger_sequence,
          last_ledger_tx_id: item.last_ledger_tx_id,
        },
        baseHistory,
        line.id,
        historyLimit
      );
    }

    let runningHistory = [...baseHistory];
    let runningSeq = Number(item.ledger_sequence) || 0;
    let runningStockBefore = roundQty(Number(item.available_stock) || 0);
    let runningAvgBefore = roundRate(Number(item.avg_unit_cost) || 0);
    let runningValueBefore = roundCurrency(Math.max(0, Number(item.stock_value) || 0));
    let lastReplay = replayItemLedger(runningHistory, 0);
    let lastRevTxId = item.last_ledger_tx_id;

    for (const origTx of orderedLines) {
      runningSeq += 1;
      const revTxId = buildReversalTxId(origTx.id);
      const draftReversal: HardwareLedgerTransaction = {
        id: revTxId,
        item_id: item.id,
        ...(item.item_code_normalized ? { item_code: item.item_code_normalized } : {}),
        item_name: item.name,
        tx_type: 'REVERSAL',
        ledger_sequence: runningSeq,
        transaction_date: params.transactionDate,
        quantity: origTx.quantity,
        signed_quantity: roundQty(-origTx.signed_quantity),
        unit_cost: origTx.unit_cost,
        total_cost_excl_gst: origTx.total_cost_excl_gst,
        invoice_batch_id: params.batch.id,
        ...(origTx.invoice_no ? { invoice_no: origTx.invoice_no } : {}),
        reversed_tx_id: origTx.id,
        reversed_tx_type: 'PURCHASE',
        reversal_reason: reversalReason,
        stock_before: runningStockBefore,
        stock_after: runningStockBefore,
        avg_cost_before: runningAvgBefore,
        avg_cost_after: runningAvgBefore,
        stock_value_before: runningValueBefore,
        stock_value_after: runningValueBefore,
        created_at: params.actor.timestampIso,
        created_by: params.actor.userId,
        created_by_name: params.actor.name,
        created_by_role: params.actor.role,
      };

      runningHistory = [...runningHistory, draftReversal];
      lastReplay = replayItemLedger(runningHistory, 0);

      const finalizedRev: HardwareLedgerTransaction = {
        ...draftReversal,
        stock_after: lastReplay.available_stock,
        avg_cost_after: lastReplay.avg_unit_cost,
        stock_value_after: lastReplay.stock_value,
        ...(lastReplay.available_stock < 0
          ? { negative_stock_override: true, override_reason: reversalReason }
          : {}),
      };

      reversalTxs.push(finalizedRev);
      runningStockBefore = lastReplay.available_stock;
      runningAvgBefore = lastReplay.avg_unit_cost;
      runningValueBefore = lastReplay.stock_value;
      lastRevTxId = revTxId;
    }

    updatedItems.push({
      ...item,
      available_stock: lastReplay.available_stock,
      stock_value: lastReplay.stock_value,
      avg_unit_cost: lastReplay.avg_unit_cost,
      unit_cost: lastReplay.unit_cost,
      opening_qty: lastReplay.opening_qty,
      purchased_qty: lastReplay.purchased_qty,
      issued_qty: lastReplay.issued_qty,
      returned_qty: lastReplay.returned_qty,
      adjusted_qty: lastReplay.adjusted_qty,
      first_purchase_rate: lastReplay.first_purchase_rate,
      previous_purchase_rate: lastReplay.previous_purchase_rate,
      latest_unit_cost: lastReplay.latest_unit_cost,
      latest_purchase_date: lastReplay.latest_purchase_date,
      purchase_count: lastReplay.purchase_count,
      ledger_sequence: runningSeq,
      last_ledger_tx_id: lastRevTxId,
      updated_at: params.actor.timestampIso,
      updated_by: params.actor.userId,
    });
  }

  const combinedReversedTxIds = Array.from(
    new Set([...(params.alreadyReversedTxIds || []), ...(params.batch.reversed_tx_ids || []), ...reversalTxs.map((r) => r.id)])
  );

  const updatedBatch: HardwarePurchaseBatch = {
    ...params.batch,
    status: 'Reversed',
    reversed_tx_ids: combinedReversedTxIds,
    reversed_at: params.actor.timestampIso,
    reversed_by: params.actor.userId,
    reversal_reason: reversalReason,
  };

  return { updatedBatch, reversalTxs, updatedItems };
}

// ==========================================
// STAGE 3.1 DASHBOARD & PRICE TREND REPORTING SELECTORS
// ==========================================

export interface HardwareDashboardSummary {
  baseStats: HardwareDashboardStats;
  todayDate: string;
  todayPurchasesCount: number;
  todayPurchasesTaxable: number;
  todayPurchasesGst: number;
  todayIssuesCount: number;
  todayIssuesJobsCount: number;
  todayIssuesCost: number;
  todayOverrideIssuesCount: number;
  pendingJobsCount: number;
  pendingJobsDistinctOrdersCount: number;
  pendingJobsWithZeroStockItemRisk: number;
  unmigratedLegacyItemsCount: number;
}

export function computeHardwareDashboardSummary(
  items: ReadonlyArray<
    Pick<
      HardwareItemV2,
      'available_stock' | 'low_threshold' | 'stock_value' | 'unit_cost' | 'is_archived' | 'ledger_migrated'
    >
  >,
  jobs: ReadonlyArray<
    Pick<
      HardwareJob,
      | 'order_id'
      | 'parent_order_id'
      | 'status'
      | 'review_required'
      | 'selling_price'
      | 'net_hardware_cost'
      | 'issued_cost_total'
      | 'returned_cost_total'
    >
  >,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  todayIST?: string
): HardwareDashboardSummary {
  const baseStats = computeHardwareDashboardStats(items, jobs, ledgerTxs);
  const todayDate = todayIST || getISTDateString();

  const reversedIds = new Set<string>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedIds.add(tx.reversed_tx_id);
    }
  }

  const todayPurchases = ledgerTxs.filter(
    (tx) =>
      tx.tx_type === 'PURCHASE' &&
      !reversedIds.has(tx.id) &&
      tx.transaction_date === todayDate
  );

  const distinctInvoiceKeys = new Set<string>();
  for (const tx of todayPurchases) {
    if (tx.invoice_batch_id) {
      distinctInvoiceKeys.add(`batch::${tx.invoice_batch_id}`);
    } else if (tx.invoice_no?.trim()) {
      const supKey = (tx.supplier_id || tx.supplier_name || 'unassigned').trim();
      distinctInvoiceKeys.add(`inv::${tx.invoice_no.trim().toUpperCase()}::${supKey}::${tx.transaction_date}`);
    } else {
      distinctInvoiceKeys.add(`tx::${tx.id}`);
    }
  }

  const todayIssues = ledgerTxs.filter(
    (tx) =>
      tx.tx_type === 'ISSUE' &&
      !reversedIds.has(tx.id) &&
      tx.transaction_date === todayDate
  );

  const activeJobs = jobs.filter((j) => j.status !== 'Completed');
  const pendingOrdersSet = new Set(activeJobs.map((j) => j.parent_order_id || j.order_id));
  const zeroStockActiveItems = items.filter(
    (i) => !i.is_archived && computeHardwareStockStatus(i.available_stock, i.low_threshold) === 'OUT OF STOCK'
  ).length;

  return {
    baseStats,
    todayDate,
    todayPurchasesCount: distinctInvoiceKeys.size,
    todayPurchasesTaxable: roundCurrency(
      todayPurchases.reduce((sum, tx) => sum + (Number(tx.total_cost_excl_gst) || 0), 0)
    ),
    todayPurchasesGst: roundCurrency(
      todayPurchases.reduce((sum, tx) => sum + (Number(tx.gst_amount) || 0), 0)
    ),
    todayIssuesCount: todayIssues.length,
    todayIssuesJobsCount: new Set(todayIssues.map((tx) => tx.job_id).filter(Boolean)).size,
    todayIssuesCost: roundCurrency(
      todayIssues.reduce((sum, tx) => sum + (Number(tx.total_cost_excl_gst) || 0), 0)
    ),
    todayOverrideIssuesCount: todayIssues.filter((tx) => tx.negative_stock_override).length,
    pendingJobsCount: activeJobs.length,
    pendingJobsDistinctOrdersCount: pendingOrdersSet.size,
    pendingJobsWithZeroStockItemRisk: zeroStockActiveItems,
    unmigratedLegacyItemsCount: items.filter((i) => !i.ledger_migrated).length,
  };
}

export interface HardwarePriceTrendPoint {
  tx_id: string;
  date: string;
  supplier_name: string;
  quantity: number;
  unit_rate_excl_gst: number;
  pct_change_vs_prev: number | null;
}

export interface HardwarePriceTrendAnalytics {
  summary: PriceTrendRow;
  points: HardwarePriceTrendPoint[];
  sixMonthAverageRate: number | null;
  sixMonthVariancePct: number | null;
}

export function computeHardwarePriceTrendAnalytics(
  item: Pick<
    HardwareItemV2,
    | 'id'
    | 'item_code'
    | 'name'
    | 'purchase_count'
    | 'first_purchase_rate'
    | 'previous_purchase_rate'
    | 'latest_unit_cost'
    | 'unit_cost'
  >,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  referenceDateIST?: string
): HardwarePriceTrendAnalytics {
  const reversedIds = new Set<string>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedIds.add(tx.reversed_tx_id);
    }
  }

  const activeItemPurchases = ledgerTxs
    .filter(
      (tx) =>
        tx.item_id === item.id &&
        tx.tx_type === 'PURCHASE' &&
        !reversedIds.has(tx.id)
    )
    .sort((a, b) => {
      const dateCmp = String(a.transaction_date || '').localeCompare(String(b.transaction_date || ''));
      if (dateCmp !== 0) return dateCmp;
      return (a.ledger_sequence || 0) - (b.ledger_sequence || 0);
    });

  const points: HardwarePriceTrendPoint[] = activeItemPurchases.map((tx, idx) => {
    const rate = roundRate(tx.unit_cost);
    const prevRate = idx > 0 ? roundRate(activeItemPurchases[idx - 1].unit_cost) : null;
    const pctChange =
      prevRate !== null && prevRate > 0
        ? roundRate(((rate - prevRate) / prevRate) * 100)
        : null;
    return {
      tx_id: tx.id,
      date: tx.transaction_date,
      supplier_name: tx.supplier_name || 'Unlisted Supplier',
      quantity: tx.quantity,
      unit_rate_excl_gst: rate,
      pct_change_vs_prev: pctChange,
    };
  });

  const summary =
    activeItemPurchases.length > 0
      ? computePriceTrendRow({
          id: item.id,
          item_code: item.item_code,
          name: item.name,
          ...recomputePurchaseRateHistory(activeItemPurchases, item.unit_cost),
        })
      : computePriceTrendRow(item);

  const refDate = referenceDateIST || getISTDateString();
  const cutoffYmd = subtractMonthsIST(refDate, 6);
  const sixMonthPoints = points.filter((p) => p.date >= cutoffYmd);

  let sixMonthAverageRate: number | null = null;
  let sixMonthVariancePct: number | null = null;
  if (sixMonthPoints.length > 0) {
    const sum = sixMonthPoints.reduce((acc, p) => acc + p.unit_rate_excl_gst, 0);
    sixMonthAverageRate = roundRate(sum / sixMonthPoints.length);
    const firstInWindow = sixMonthPoints[0].unit_rate_excl_gst;
    const lastInWindow = sixMonthPoints[sixMonthPoints.length - 1].unit_rate_excl_gst;
    sixMonthVariancePct =
      firstInWindow > 0 ? roundRate(((lastInWindow - firstInWindow) / firstInWindow) * 100) : 0;
  }

  return {
    summary,
    points,
    sixMonthAverageRate,
    sixMonthVariancePct,
  };
}

/**
 * Identifies material OrderFlow product/commercial changes that require marking
 * linked Hardware Jobs with `review_required = true` (without modifying job snapshots).
 */
export function detectMaterialOrderChanges(
  prevOrder: Partial<Order> | null | undefined,
  nextOrder: Partial<Order> | null | undefined
): string[] {
  if (!prevOrder || !nextOrder) return [];
  const changed: string[] = [];
  const normStr = (v: unknown) => String(v ?? '').trim();

  if (normStr(prevOrder.category) !== normStr(nextOrder.category)) changed.push('category');
  if (normStr(prevOrder.sub_category) !== normStr(nextOrder.sub_category)) changed.push('sub_category');
  if (Number(prevOrder.no_of_units ?? 0) !== Number(nextOrder.no_of_units ?? 0)) changed.push('no_of_units');
  if (
    roundCurrency(Number(prevOrder.total_amount ?? 0)) !==
    roundCurrency(Number(nextOrder.total_amount ?? 0))
  ) {
    changed.push('total_amount');
  }
  if (normStr(prevOrder.quotation_item_id) !== normStr(nextOrder.quotation_item_id)) {
    changed.push('quotation_item_id');
  }
  if (normStr(prevOrder.article_no) !== normStr(nextOrder.article_no)) changed.push('article_no');
  if (normStr(prevOrder.customer_id) !== normStr(nextOrder.customer_id)) changed.push('customer_id');
  if (normStr(prevOrder.size) !== normStr(nextOrder.size)) changed.push('size');
  if (normStr(prevOrder.custom_size) !== normStr(nextOrder.custom_size)) changed.push('custom_size');

  const nextStatus = normStr(nextOrder.current_status || nextOrder.stage).toLowerCase();
  const prevStatus = normStr(prevOrder.current_status || prevOrder.stage).toLowerCase();
  if (nextStatus === 'cancelled' && prevStatus !== 'cancelled') {
    changed.push('status(cancelled)');
  }

  return changed;
}

// ==========================================
// EXCEL WORKBOOK PARITY & RULE-SAFE HELPERS
// ==========================================

/**
 * Computes Indian Financial Year label (April–March) from an IST YYYY-MM-DD date string.
 * e.g. '2026-12-07' -> 'FY 2026-27', '2027-02-15' -> 'FY 2026-27'.
 */
export function getIndianFinancialYearLabel(istDate?: string): string {
  const ymd = istDate || getISTDateString();
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(String(ymd).trim());
  if (!match) return 'FY 2026-27';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const startYear = month >= 4 ? year : year - 1;
  const endTwoDigit = String((startYear + 1) % 100).padStart(2, '0');
  return `FY ${startYear}-${endTwoDigit}`;
}

/**
 * Rule-safe Brand + Rack/Bin serialization stored inside the existing `brand` field
 * (avoids adding undeployed keys to `mrp_hardware` Firestore rules).
 * Examples:
 * - "Hettich [Rack: A1]" -> { brand: "Hettich", rackBin: "A1" }
 * - "Rack: A1" -> { brand: "", rackBin: "A1" }
 * - "Hettich" -> { brand: "Hettich", rackBin: "" }
 */
export function parseBrandAndRack(rawBrand?: string | null): { brand: string; rackBin: string } {
  const raw = String(rawBrand || '').trim();
  if (!raw) return { brand: '', rackBin: '' };
  const bracketMatch = /^(.*?)\s*\[Rack:\s*([^\]]+)\]\s*$/i.exec(raw);
  if (bracketMatch) {
    return {
      brand: bracketMatch[1].trim(),
      rackBin: bracketMatch[2].trim(),
    };
  }
  const prefixMatch = /^Rack:\s*(.+)$/i.exec(raw);
  if (prefixMatch) {
    return {
      brand: '',
      rackBin: prefixMatch[1].trim(),
    };
  }
  return { brand: raw, rackBin: '' };
}

export function composeBrandAndRack(brand?: string, rackBin?: string): string | undefined {
  const cleanBrand = String(brand || '').trim();
  const cleanRack = String(rackBin || '').trim();
  if (!cleanBrand && !cleanRack) return undefined;
  if (!cleanRack) return cleanBrand;
  if (!cleanBrand) return `Rack: ${cleanRack}`;
  return `${cleanBrand} [Rack: ${cleanRack}]`;
}

/**
 * Rule-safe encoding of Issue Slip No, Issued By, and Received By inside the existing
 * `notes` field (max 1000 chars) on `mrp_hardware_ledger`, keeping existing deployed
 * `firestore.rules` 100% satisfied without undeployed schema keys.
 */
export function formatHardwareActivityNotes(params: {
  slipNo?: string;
  issuedBy?: string;
  receivedBy?: string;
  userNotes?: string;
}): string | undefined {
  const parts: string[] = [];
  const slip = String(params.slipNo || '').trim();
  const issuedBy = String(params.issuedBy || '').trim();
  const receivedBy = String(params.receivedBy || '').trim();
  if (slip) parts.push(`Slip: ${slip}`);
  if (issuedBy) parts.push(`Issued by: ${issuedBy}`);
  if (receivedBy) parts.push(`Received by: ${receivedBy}`);

  const cleanNotes = String(params.userNotes || '').trim();
  const prefix = parts.length > 0 ? `[${parts.join(' | ')}]` : '';
  const combined = [prefix, cleanNotes].filter(Boolean).join(' ').trim();
  return combined ? combined.slice(0, 1000) : undefined;
}

export function parseHardwareActivityMeta(notes?: string | null): {
  slipNo: string;
  issuedBy: string;
  receivedBy: string;
  cleanNotes: string;
} {
  const raw = String(notes || '').trim();
  if (!raw) {
    return { slipNo: '', issuedBy: '', receivedBy: '', cleanNotes: '' };
  }
  const match = /^\[([^\]]+)\]\s*(.*)$/.exec(raw);
  if (!match) {
    return { slipNo: '', issuedBy: '', receivedBy: '', cleanNotes: raw };
  }
  let slipNo = '';
  let issuedBy = '';
  let receivedBy = '';
  let recognizedTag = false;
  for (const segment of match[1].split('|')) {
    const seg = segment.trim();
    if (/^Slip:\s*/i.test(seg)) {
      slipNo = seg.replace(/^Slip:\s*/i, '').trim();
      recognizedTag = true;
    } else if (/^Issued by:\s*/i.test(seg)) {
      issuedBy = seg.replace(/^Issued by:\s*/i, '').trim();
      recognizedTag = true;
    } else if (/^Received by:\s*/i.test(seg)) {
      receivedBy = seg.replace(/^Received by:\s*/i, '').trim();
      recognizedTag = true;
    }
  }
  if (!recognizedTag) {
    return { slipNo: '', issuedBy: '', receivedBy: '', cleanNotes: raw };
  }
  return {
    slipNo,
    issuedBy,
    receivedBy,
    cleanNotes: match[2].trim(),
  };
}

/**
 * Suggests the next sequential Issue Slip No (e.g. S-001, S-002...) based on
 * previously recorded slips on ISSUE transactions.
 */
export function suggestNextIssueSlipNo(
  issueLedger: ReadonlyArray<Pick<HardwareLedgerTransaction, 'tx_type' | 'notes'>>
): string {
  let maxNum = 0;
  for (const tx of issueLedger) {
    if (tx.tx_type !== 'ISSUE') continue;
    const { slipNo } = parseHardwareActivityMeta(tx.notes);
    const m = /^S-(\d+)$/i.exec(slipNo);
    if (m) {
      maxNum = Math.max(maxNum, Number(m[1]) || 0);
    }
  }
  const next = maxNum + 1;
  return `S-${String(next).padStart(3, '0')}`;
}

export interface PurchaseLineRateChange {
  tx_id: string;
  previous_rate: number | null;
  diff_inr: number | null;
  diff_pct: number | null;
}

/**
 * Computes Excel Purchases columns L & M (`Price Change vs Previous Purchase (₹ / unit)`
 * and `%`) chronologically per item across active non-reversed PURCHASE transactions.
 */
export function computePurchaseLedgerRateChanges(
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): Map<string, PurchaseLineRateChange> {
  const reversedIds = new Set<string>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedIds.add(tx.reversed_tx_id);
    }
  }

  const activePurchases = ledgerTxs
    .filter((tx) => tx.tx_type === 'PURCHASE' && !reversedIds.has(tx.id))
    .sort((a, b) => {
      const dateCmp = String(a.transaction_date || '').localeCompare(String(b.transaction_date || ''));
      if (dateCmp !== 0) return dateCmp;
      return (a.ledger_sequence || 0) - (b.ledger_sequence || 0);
    });

  const lastRateByItem = new Map<string, number>();
  const result = new Map<string, PurchaseLineRateChange>();

  for (const tx of activePurchases) {
    const rate = roundRate(Number(tx.unit_cost) || 0);
    const prevRate = lastRateByItem.has(tx.item_id) ? lastRateByItem.get(tx.item_id)! : null;
    const diffInr = prevRate !== null ? roundRate(rate - prevRate) : null;
    const diffPct =
      prevRate !== null && prevRate > 0 ? roundRate(((rate - prevRate) / prevRate) * 100) : null;

    result.set(tx.id, {
      tx_id: tx.id,
      previous_rate: prevRate,
      diff_inr: diffInr,
      diff_pct: diffPct,
    });
    lastRateByItem.set(tx.item_id, rate);
  }

  return result;
}

export interface ItemWorkbookMetrics {
  item_id: string;
  rack_bin: string;
  brand_clean: string;
  opening_qty: number;
  opening_rate: number;
  purchased_qty: number;
  issued_qty: number;
  returned_qty: number;
  current_stock: number;
  avg_cost: number;
  stock_value: number;
  lowest_rate_paid: number | null;
  highest_rate_paid: number | null;
  purchase_count: number;
  status: HardwareStockStatus;
}

/**
 * Computes full Excel `Items` columns (E–Q) per item from live item docs + ledger slice.
 */
export function computeItemWorkbookMetrics(
  items: ReadonlyArray<HardwareItemV2>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): Map<string, ItemWorkbookMetrics> {
  const reversedIds = new Set<string>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedIds.add(tx.reversed_tx_id);
    }
  }

  const openingTxByItem = new Map<string, HardwareLedgerTransaction>();
  const purchaseRatesByItem = new Map<string, number[]>();

  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'OPENING' && !openingTxByItem.has(tx.item_id)) {
      openingTxByItem.set(tx.item_id, tx);
    }
    if (tx.tx_type === 'PURCHASE' && !reversedIds.has(tx.id)) {
      const list = purchaseRatesByItem.get(tx.item_id) || [];
      list.push(roundRate(Number(tx.unit_cost) || 0));
      purchaseRatesByItem.set(tx.item_id, list);
    }
  }

  const result = new Map<string, ItemWorkbookMetrics>();
  for (const item of items) {
    const { brand, rackBin } = parseBrandAndRack(item.brand);
    const openingTx = openingTxByItem.get(item.id);
    const rates = purchaseRatesByItem.get(item.id) || [];
    const openingRate = openingTx
      ? roundRate(Number(openingTx.unit_cost) || 0)
      : (Number(item.purchase_count) || 0) === 0
      ? roundRate(Number(item.avg_unit_cost ?? item.unit_cost) || 0)
      : roundRate(Number(item.first_purchase_rate ?? item.avg_unit_cost ?? item.unit_cost) || 0);

    const lowestRate = rates.length > 0 ? Math.min(...rates) : null;
    const highestRate = rates.length > 0 ? Math.max(...rates) : null;

    result.set(item.id, {
      item_id: item.id,
      rack_bin: rackBin,
      brand_clean: brand,
      opening_qty: roundQty(Number(item.opening_qty) || 0),
      opening_rate: openingRate,
      purchased_qty: roundQty(Number(item.purchased_qty) || 0),
      issued_qty: roundQty(Number(item.issued_qty) || 0),
      returned_qty: roundQty(Number(item.returned_qty) || 0),
      current_stock: roundQty(Number(item.available_stock) || 0),
      avg_cost: roundRate(Number(item.avg_unit_cost ?? item.unit_cost) || 0),
      stock_value: roundCurrency(Math.max(0, Number(item.stock_value) || 0)),
      lowest_rate_paid: lowestRate,
      highest_rate_paid: highestRate,
      purchase_count: rates.length > 0 ? rates.length : Number(item.purchase_count) || 0,
      status: computeHardwareStockStatus(item.available_stock, item.low_threshold),
    });
  }

  return result;
}

export interface ExcelPriceTrendRow extends PriceTrendRow {
  unit: string;
  first_known_rate: number | null;
  latest_purchase_date: string | null;
  change_vs_previous_inr: number | null;
  change_vs_first_known_inr: number | null;
  pct_change_vs_first_known: number | null;
  trend: 'UP' | 'DOWN' | 'FLAT' | null;
  avg_cost_in_stock: number;
  latest_minus_avg_cost: number | null;
}

/**
 * Computes full Excel `Price Trend` matrix row for one item.
 * Follows the exact Excel rule: `First Known Rate` prefers Opening Rate (>0) if present,
 * falling back to `first_purchase_rate`, so Opening ₹38 -> Purchases ₹40 -> ₹44 yields
 * +₹4 (+10.0%) vs previous, +₹6 (+15.8%) vs first known, Trend UP, and Latest - Avg = +₹4.57.
 */
export function computeExcelPriceTrendRow(
  item: Pick<
    HardwareItemV2,
    | 'id'
    | 'item_code'
    | 'name'
    | 'unit'
    | 'purchase_count'
    | 'first_purchase_rate'
    | 'previous_purchase_rate'
    | 'latest_unit_cost'
    | 'latest_purchase_date'
    | 'avg_unit_cost'
    | 'unit_cost'
  >,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction> = []
): ExcelPriceTrendRow {
  const reversedIds = new Set<string>();
  let openingRate: number | null = null;
  const activePurchases: HardwareLedgerTransaction[] = [];

  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) {
      reversedIds.add(tx.reversed_tx_id);
    }
  }
  for (const tx of ledgerTxs) {
    if (tx.item_id !== item.id) continue;
    if (tx.tx_type === 'OPENING' && openingRate === null && Number(tx.unit_cost) > 0) {
      openingRate = roundRate(Number(tx.unit_cost));
    } else if (tx.tx_type === 'PURCHASE' && !reversedIds.has(tx.id)) {
      activePurchases.push(tx);
    }
  }

  activePurchases.sort((a, b) => {
    const dateCmp = String(a.transaction_date || '').localeCompare(String(b.transaction_date || ''));
    if (dateCmp !== 0) return dateCmp;
    return (a.ledger_sequence || 0) - (b.ledger_sequence || 0);
  });

  const avgCostInStock = roundRate(Number(item.avg_unit_cost ?? item.unit_cost) || 0);
  const effectiveHist =
    activePurchases.length > 0
      ? recomputePurchaseRateHistory(activePurchases, avgCostInStock)
      : {
          first_purchase_rate: item.first_purchase_rate ?? null,
          previous_purchase_rate: item.previous_purchase_rate ?? null,
          latest_unit_cost: roundRate(Number(item.latest_unit_cost) || 0),
          latest_purchase_date: item.latest_purchase_date,
          purchase_count: Number(item.purchase_count) || 0,
        };

  const base = computePriceTrendRow({
    id: item.id,
    item_code: item.item_code,
    name: item.name,
    purchase_count: effectiveHist.purchase_count,
    first_purchase_rate: effectiveHist.first_purchase_rate,
    previous_purchase_rate: effectiveHist.previous_purchase_rate,
    latest_unit_cost: effectiveHist.latest_unit_cost,
  });

  const hasPurchases = effectiveHist.purchase_count > 0;
  const firstKnownRate =
    openingRate !== null && openingRate > 0
      ? openingRate
      : effectiveHist.first_purchase_rate !== null && effectiveHist.first_purchase_rate > 0
      ? effectiveHist.first_purchase_rate
      : avgCostInStock > 0
      ? avgCostInStock
      : null;

  const latestRate = hasPurchases ? base.latest_unit_cost : 0;
  const prevRate = hasPurchases ? base.previous_purchase_rate : null;

  const changeVsPreviousInr =
    hasPurchases && prevRate !== null ? roundRate(latestRate - prevRate) : null;
  const changeVsFirstKnownInr =
    hasPurchases && firstKnownRate !== null ? roundRate(latestRate - firstKnownRate) : null;
  const pctChangeVsFirstKnown =
    hasPurchases && firstKnownRate !== null && firstKnownRate > 0
      ? roundRate(((latestRate - firstKnownRate) / firstKnownRate) * 100)
      : null;

  let trend: 'UP' | 'DOWN' | 'FLAT' | null = null;
  if (hasPurchases) {
    const referenceDelta = changeVsPreviousInr ?? changeVsFirstKnownInr ?? 0;
    if (referenceDelta > RATE_EPSILON) trend = 'UP';
    else if (referenceDelta < -RATE_EPSILON) trend = 'DOWN';
    else trend = 'FLAT';
  }

  const latestMinusAvgCost = hasPurchases ? roundRate(latestRate - avgCostInStock) : null;

  return {
    ...base,
    unit: item.unit || 'pcs',
    first_known_rate: firstKnownRate,
    latest_purchase_date: hasPurchases ? effectiveHist.latest_purchase_date || null : null,
    change_vs_previous_inr: changeVsPreviousInr,
    change_vs_first_known_inr: changeVsFirstKnownInr,
    pct_change_vs_first_known: pctChangeVsFirstKnown,
    trend,
    avg_cost_in_stock: avgCostInStock,
    latest_minus_avg_cost: latestMinusAvgCost,
  };
}

export function computeAllExcelPriceTrendRows(
  items: ReadonlyArray<HardwareItemV2>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction> = []
): ExcelPriceTrendRow[] {
  return items
    .filter((i) => !i.is_archived)
    .map((item) => computeExcelPriceTrendRow(item, ledgerTxs));
}

export interface IssueRowValidationResult {
  ok: boolean;
  label: 'OK' | 'WARNING' | 'PROBLEM';
  problems: string[];
}

/**
 * Computes Excel `Issues > Check` integrity validation per issue row.
 */
export function validateIssueRowCheck(
  tx: HardwareLedgerTransaction,
  itemById: ReadonlyMap<string, Pick<HardwareItemV2, 'id' | 'name' | 'is_archived'>>,
  jobById: ReadonlyMap<string, Pick<HardwareJob, 'id' | 'job_number'>>
): IssueRowValidationResult {
  const problems: string[] = [];
  if (!tx.item_id || !itemById.has(tx.item_id)) {
    problems.push('Unknown hardware SKU');
  }
  if (!tx.job_id || !jobById.has(tx.job_id)) {
    problems.push('Missing or unlinked Hardware Job');
  }
  if (!Number.isFinite(Number(tx.quantity)) || Number(tx.quantity) <= 0) {
    problems.push('Invalid quantity <= 0');
  }
  if (tx.negative_stock_override && !(tx.override_reason || '').trim()) {
    problems.push('Negative stock override missing audit reason');
  }
  if (problems.length > 0) {
    return { ok: false, label: 'PROBLEM', problems };
  }
  return { ok: true, label: 'OK', problems: [] };
}

export interface JobWorkbookSummary extends JobLatestRateComparison {
  job_number: string;
  date_opened?: string;
  customer_name: string;
  product_name: string;
  issued_cost_total: number;
  returned_cost_total: number;
  selling_price: number;
  extra_cost_pct_of_selling_price: number;
}

/**
 * Computes full Excel `Jobs` columns (Date Opened, Issued ₹, Returned ₹, Net ₹,
 * Selling Price ₹, Hardware % of Price, Cost at Latest Rates ₹, Extra Cost ₹, Extra Cost % of Selling Price)
 * and aggregate totals across all jobs.
 */
export function computeAllJobsWorkbookSummaries(
  jobs: ReadonlyArray<HardwareJob>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>,
  items: ReadonlyArray<Pick<HardwareItemV2, 'id' | 'latest_unit_cost' | 'avg_unit_cost' | 'unit_cost'>>
): {
  rows: JobWorkbookSummary[];
  totals: {
    total_issued: number;
    total_returned: number;
    total_net_cost: number;
    total_selling_price: number;
    total_cost_at_latest: number;
    total_extra_cost: number;
    overall_price_increase_pct: number;
  };
} {
  const latestRateByItemId = new Map<string, number>();
  for (const item of items) {
    const rate =
      typeof item.latest_unit_cost === 'number' && Number.isFinite(item.latest_unit_cost) && item.latest_unit_cost > 0
        ? item.latest_unit_cost
        : Number(item.avg_unit_cost ?? item.unit_cost) || 0;
    latestRateByItemId.set(item.id, rate);
  }

  let totalIssued = 0;
  let totalReturned = 0;
  let totalNetCost = 0;
  let totalSellingPrice = 0;
  let totalCostAtLatest = 0;
  let totalExtraCost = 0;

  const rows: JobWorkbookSummary[] = jobs.map((job) => {
    const comp = computeJobLatestRateComparison(job, ledgerTxs, latestRateByItemId);
    const issued = roundCurrency(Math.max(0, Number(job.issued_cost_total) || 0));
    const returned = roundCurrency(Math.max(0, Number(job.returned_cost_total) || 0));
    const selling = roundCurrency(Math.max(0, Number(job.selling_price) || 0));
    const extraPct =
      selling > 0 ? roundRate((comp.extra_cost_vs_recorded / selling) * 100) : 0;

    totalIssued = roundCurrency(totalIssued + issued);
    totalReturned = roundCurrency(totalReturned + returned);
    totalNetCost = roundCurrency(totalNetCost + comp.net_hardware_cost);
    totalSellingPrice = roundCurrency(totalSellingPrice + selling);
    totalCostAtLatest = roundCurrency(totalCostAtLatest + comp.cost_at_latest_rates);
    totalExtraCost = roundCurrency(totalExtraCost + comp.extra_cost_vs_recorded);

    return {
      ...comp,
      job_number: job.job_number,
      date_opened: job.created_at,
      customer_name: job.customer_name,
      product_name: job.product_name,
      issued_cost_total: issued,
      returned_cost_total: returned,
      selling_price: selling,
      extra_cost_pct_of_selling_price: extraPct,
    };
  });

  const overallIncreasePct =
    totalSellingPrice > 0 ? roundToDecimals((totalExtraCost / totalSellingPrice) * 100, 2) : 0;

  return {
    rows,
    totals: {
      total_issued: totalIssued,
      total_returned: totalReturned,
      total_net_cost: totalNetCost,
      total_selling_price: totalSellingPrice,
      total_cost_at_latest: totalCostAtLatest,
      total_extra_cost: totalExtraCost,
      overall_price_increase_pct: overallIncreasePct,
    },
  };
}

export interface WorkbookLiveSummary {
  hardware_items_listed: number;
  total_stock_value: number;
  items_to_reorder: number;
  items_out_of_stock: number;
  jobs_created: number;
  net_hardware_cost_all_jobs: number;
  issue_rows_with_problem: number;
  items_latest_price_up: number;
  avg_price_change_vs_previous_pct: number | null;
  overall_price_increase_needed_pct: number;
}

/**
 * Computes all 10 KPIs shown on the Excel `Start Here > LIVE SUMMARY` sheet.
 */
export function computeWorkbookLiveSummary(
  items: ReadonlyArray<HardwareItemV2>,
  jobs: ReadonlyArray<HardwareJob>,
  ledgerTxs: ReadonlyArray<HardwareLedgerTransaction>
): WorkbookLiveSummary {
  const activeItems = items.filter((i) => !i.is_archived);
  const stats = computeHardwareDashboardStats(activeItems, jobs, ledgerTxs);
  const trendRows = computeAllExcelPriceTrendRows(activeItems, ledgerTxs);
  const jobsSummary = computeAllJobsWorkbookSummaries(jobs, ledgerTxs, activeItems);

  const itemById = new Map(items.map((i) => [i.id, i]));
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const reversedIds = new Set<string>();
  for (const tx of ledgerTxs) {
    if (tx.tx_type === 'REVERSAL' && tx.reversed_tx_id) reversedIds.add(tx.reversed_tx_id);
  }

  let issueProblems = 0;
  for (const tx of ledgerTxs) {
    if (tx.tx_type !== 'ISSUE' || reversedIds.has(tx.id)) continue;
    if (!validateIssueRowCheck(tx, itemById, jobById).ok) {
      issueProblems += 1;
    }
  }

  const upItemsCount = trendRows.filter(
    (r) => r.change_vs_previous_inr !== null && r.change_vs_previous_inr > RATE_EPSILON
  ).length;
  const pctChanges = trendRows
    .map((r) => r.pct_change_vs_previous)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgPctVsPrev =
    pctChanges.length > 0
      ? roundToDecimals(pctChanges.reduce((s, v) => s + v, 0) / pctChanges.length, 1)
      : null;

  return {
    hardware_items_listed: stats.total_active_items,
    total_stock_value: stats.total_inventory_value,
    items_to_reorder: stats.reorder_count,
    items_out_of_stock: stats.out_of_stock_count,
    jobs_created: jobs.length,
    net_hardware_cost_all_jobs: jobsSummary.totals.total_net_cost,
    issue_rows_with_problem: issueProblems,
    items_latest_price_up: upItemsCount,
    avg_price_change_vs_previous_pct: avgPctVsPrev,
    overall_price_increase_needed_pct: jobsSummary.totals.overall_price_increase_pct,
  };
}

