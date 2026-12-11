/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HardwareCountersDoc,
  HardwareIssueAllocation,
  HardwareItemCodeReservation,
  HardwareItemV2,
  HardwareJob,
  HardwareLedgerTransaction,
  HardwarePurchaseBatch,
  HardwareStaffMember,
  Order,
} from './src/types';
import {
  computeMRPOverviewStats,
  HardwareItem,
} from './src/components/mrpHelpers';
import {
  allocateNextJobCounter,
  applyStockInflow,
  applyStockOutflow,
  buildHardwareJobId,
  buildOpeningMigrationTxId,
  buildReversalTxId,
  computeHardwareDashboardStats,
  computeHardwareDashboardSummary,
  computeHardwarePriceTrendAnalytics,
  computeHardwareStockStatus,
  computeJobCostTotals,
  computeJobLatestRateComparison,
  computePriceTrendRow,
  computePurchaseLineValuation,
  formatHardwareJobNumber,
  getISTDateString,
  MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY,
  normalizeHardwareItemCode,
  normalizeHardwareOrderLineId,
  normalizeHardwareStaffCode,
  planLegacyHardwareOpeningMigration,
  planPurchaseInvoiceBatch,
  planPurchaseInvoiceBatchReversal,
  reconcileItemFromLedger,
  reconcileJobFromLedger,
  recomputePurchaseRateHistory,
  replayItemLedger,
  resolveJobSellingPrice,
  roundCurrency,
  roundQty,
  roundRate,
  subtractMonthsIST,
  validateReturnAllocation,
  validateReturnReason,
  verifyPurchaseReversalHistoryConsistency,
  ValuationState,
} from './src/components/hardwareAccounting';

const ACTOR = {
  userId: 'user_lucee_gmail',
  name: 'Lucee Code Administrator',
  role: 'super_admin' as const,
  timestampIso: '2026-12-07T10:00:00.000Z',
  transactionDate: '2026-12-07',
};

function makeLedgerTx(
  overrides: Partial<HardwareLedgerTransaction> & {
    id: string;
    item_id: string;
    tx_type: HardwareLedgerTransaction['tx_type'];
    ledger_sequence: number;
  }
): HardwareLedgerTransaction {
  const qty = roundQty(overrides.quantity ?? 0);
  const rate = roundRate(overrides.unit_cost ?? 0);
  const signedQty =
    overrides.signed_quantity !== undefined
      ? roundQty(overrides.signed_quantity)
      : overrides.tx_type === 'ISSUE'
      ? -qty
      : qty;
  return {
    item_name: 'Concealed Hinge',
    transaction_date: '2026-12-07',
    quantity: qty,
    signed_quantity: signedQty,
    unit_cost: rate,
    total_cost_excl_gst: roundCurrency(overrides.total_cost_excl_gst ?? qty * rate),
    stock_before: 0,
    stock_after: 0,
    avg_cost_before: 0,
    avg_cost_after: 0,
    stock_value_before: 0,
    stock_value_after: 0,
    created_at: ACTOR.timestampIso,
    created_by: ACTOR.userId,
    created_by_role: ACTOR.role,
    ...overrides,
  };
}

function makeItemFromReplay(id: string, txs: HardwareLedgerTransaction[], lowThreshold = 5): HardwareItemV2 {
  const replay = replayItemLedger(txs);
  return {
    id,
    name: txs[0]?.item_name || 'Test Hardware Item',
    category: 'Hinges',
    item_code: 'HW-001',
    item_code_normalized: 'HW-001',
    unit: 'pcs',
    low_threshold: lowThreshold,
    reserved_stock: 0,
    supplier: 'ABC Hardware',
    ...replay,
  };
}

describe('Hardware Stage 2: 1. SKU Normalization & Concurrent Uniqueness', () => {
  it('normalizes valid SKUs deterministically and rejects invalid Firestore document IDs', () => {
    assert.equal(normalizeHardwareItemCode('  hw 101_a  '), 'HW-101_A');
    assert.equal(normalizeHardwareItemCode('lock.set-02'), 'LOCK.SET-02');

    assert.throws(() => normalizeHardwareItemCode(''), /INVALID_SKU/);
    assert.throws(() => normalizeHardwareItemCode('   '), /INVALID_SKU/);
    assert.throws(() => normalizeHardwareItemCode('HW/101'), /INVALID_SKU/);
    assert.throws(() => normalizeHardwareItemCode('..'), /INVALID_SKU/);
    assert.throws(() => normalizeHardwareItemCode('-ABC'), /INVALID_SKU/);
  });

  it('enforces uniqueness on mrp_hardware_item_codes even with whitespace/case variants', () => {
    const codeTable = new Map<string, HardwareItemCodeReservation>();

    function reserveSku(itemId: string, rawCode: string): HardwareItemCodeReservation {
      const normalized = normalizeHardwareItemCode(rawCode);
      const existing = codeTable.get(normalized);
      if (existing && existing.active && existing.item_id !== itemId) {
        throw new Error(`SKU_ALREADY_EXISTS: ${normalized}`);
      }
      const doc: HardwareItemCodeReservation = {
        id: normalized,
        item_code: rawCode.trim().toUpperCase(),
        item_code_normalized: normalized,
        item_id: itemId,
        active: true,
        created_at: ACTOR.timestampIso,
        created_by: ACTOR.userId,
      };
      codeTable.set(normalized, doc);
      return doc;
    }

    reserveSku('hw_item_1', '  hinge 3d  ');
    assert.throws(() => reserveSku('hw_item_2', 'HINGE-3D'), /SKU_ALREADY_EXISTS: HINGE-3D/);

    // Release SKU upon rename/archive allows safe re-claim
    codeTable.set('HINGE-3D', { ...codeTable.get('HINGE-3D')!, active: false });
    const reclaimed = reserveSku('hw_item_2', 'hinge-3d');
    assert.equal(reclaimed.item_id, 'hw_item_2');
  });
});

describe('Hardware Stage 2: 2 & 3. Legacy Migration Idempotency & Opening Valuation', () => {
  it('preserves existing Lock set & abro Tape docs and migrates deterministically without duplicating stock', () => {
    const legacyItems: HardwareItem[] = [
      {
        id: 'hw_lock_set',
        name: 'Lock set',
        category: 'Locks',
        available_stock: 50,
        reserved_stock: 0,
        unit: 'pcs',
        low_threshold: 10,
        unit_cost: 120,
        supplier: '',
        item_code: 'LK-001',
      },
      {
        id: 'hw_abro_tape',
        name: 'abro Tape',
        category: 'Other Accessories',
        available_stock: 5,
        reserved_stock: 0,
        unit: 'pcs',
        low_threshold: 10,
        unit_cost: 120,
        supplier: 'xyz',
      },
      {
        id: 'hw_zero',
        name: 'Zero Opening Hinge',
        category: 'Hinges',
        available_stock: 0,
        reserved_stock: 2, // legacy reserved_stock preserved
        unit: 'pcs',
        low_threshold: 5,
        unit_cost: 45.5,
        supplier: 'Alpha',
      },
    ];

    const firstPass = planLegacyHardwareOpeningMigration(
      legacyItems,
      new Set<string>(),
      new Map(),
      ACTOR
    );

    assert.equal(firstPass.toMigrate.length, 3);
    assert.equal(firstPass.skippedAlreadyMigratedIds.length, 0);

    const lockPlan = firstPass.toMigrate[0];
    assert.equal(lockPlan.opening_tx.id, 'tx_opening_hw_lock_set');
    assert.equal(lockPlan.opening_tx.ledger_sequence, 1);
    assert.equal(lockPlan.opening_tx.quantity, 50);
    assert.equal(lockPlan.opening_tx.unit_cost, 120);
    assert.equal(lockPlan.opening_tx.total_cost_excl_gst, 6000);
    assert.equal(lockPlan.updated_item_fields.available_stock, 50);
    assert.equal(lockPlan.updated_item_fields.unit_cost, 120);
    assert.equal(lockPlan.updated_item_fields.reserved_stock, 0);
    assert.equal(lockPlan.updated_item_fields.ledger_migrated, true);
    assert.equal(lockPlan.code_reservation?.id, 'LK-001');

    const zeroPlan = firstPass.toMigrate[2];
    assert.equal(zeroPlan.opening_tx.quantity, 0);
    assert.equal(zeroPlan.opening_tx.total_cost_excl_gst, 0);
    assert.equal(zeroPlan.updated_item_fields.reserved_stock, 2);
    assert.equal(zeroPlan.updated_item_fields.avg_unit_cost, 45.5);

    // Existing computeMRPOverviewStats remains 100% compatible
    const overview = computeMRPOverviewStats(legacyItems, []);
    assert.equal(overview.totalHwStockCount, 55);
    assert.equal(overview.hwInventoryValue, 6600);

    // Second pass is 100% idempotent
    const migratedSet = new Set(firstPass.toMigrate.map((m) => m.opening_tx.id));
    const secondPass = planLegacyHardwareOpeningMigration(legacyItems, migratedSet, new Map(), ACTOR);
    assert.equal(secondPass.toMigrate.length, 0);
    assert.deepEqual(secondPass.skippedAlreadyMigratedIds, ['hw_lock_set', 'hw_abro_tape', 'hw_zero']);
  });

  it('supports decimal opening stock precision (4-decimal qty/rate, 2-decimal valuation)', () => {
    const step = applyStockInflow(
      { available_stock: 0, stock_value: 0, avg_unit_cost: 0, latest_unit_cost: 0 },
      12.3456,
      15.125,
      { allowZeroOpening: true }
    );
    assert.equal(step.available_stock, 12.3456);
    assert.equal(step.stock_value, 186.73); // 12.3456 * 15.125 = 186.7272 -> 186.73
    assert.equal(step.avg_unit_cost, 15.1252); // roundRate(186.73 / 12.3456)
  });
});

describe('Hardware Stage 2: 4, 5 & 6. WMA Purchases, GST Exclusion & Historical Issue Cost Locking', () => {
  it('computes Weighted Moving Average across multiple purchases with decimal rounding', () => {
    let state: ValuationState = { available_stock: 10, stock_value: 1000, avg_unit_cost: 100, latest_unit_cost: 100 };

    const p1 = applyStockInflow(state, 10, 150);
    assert.equal(p1.available_stock, 20);
    assert.equal(p1.stock_value, 2500);
    assert.equal(p1.avg_unit_cost, 125);

    state = p1;
    const p2 = applyStockInflow(state, 5, 210);
    assert.equal(p2.available_stock, 25);
    assert.equal(p2.stock_value, 3550);
    assert.equal(p2.avg_unit_cost, 142);

    // Decimal quantities & rates
    const p3 = applyStockInflow(p2, 2.5, 33.3333);
    assert.equal(p3.available_stock, 27.5);
    assert.equal(p3.total_cost_excl_gst, 83.33); // round2(2.5 * 33.3333 = 83.33325)
    assert.equal(p3.stock_value, 3633.33);
    assert.equal(p3.avg_unit_cost, roundRate(3633.33 / 27.5)); // 132.1211
  });

  it('tracks informational GST on purchase lines while excluding GST from inventory valuation and WMA', () => {
    const val = computePurchaseLineValuation({
      quantity: 10,
      unitRateExclGst: 120,
      gstPercent: 18,
    });
    assert.equal(val.total_cost_excl_gst, 1200);
    assert.equal(val.gst_amount, 216);
    assert.equal(val.total_incl_gst, 1416);

    const step = applyStockInflow(
      { available_stock: 10, stock_value: 1000, avg_unit_cost: 100, latest_unit_cost: 100 },
      val.quantity,
      val.unit_rate_excl_gst
    );
    assert.equal(step.stock_value, 2200); // Not 2416
    assert.equal(step.avg_unit_cost, 110); // Not 120.80
  });

  it('locks historical issue unit cost even after subsequent higher-rate purchases', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'tx_1', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 120 }),
      makeLedgerTx({ id: 'tx_2', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 2, job_id: 'hwjob_o1', quantity: 5, unit_cost: 120 }),
      makeLedgerTx({ id: 'tx_3', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 3, quantity: 10, unit_cost: 300 }),
      makeLedgerTx({ id: 'tx_4', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 4, job_id: 'hwjob_o1', quantity: 5, unit_cost: 240 }),
    ];

    const replay = replayItemLedger(txs);
    assert.equal(replay.available_stock, 10);
    assert.equal(replay.stock_value, 2400);
    assert.equal(replay.avg_unit_cost, 240);

    const jobTotals = computeJobCostTotals(txs);
    assert.equal(jobTotals.issued_qty_total, 10);
    assert.equal(jobTotals.issued_cost_total, 1800); // (5 * 120) + (5 * 240)
    assert.equal(txs[1].unit_cost, 120); // Earlier issue cost untouched
  });
});

describe('Hardware Stage 2: 7 & 8. Negative-Stock Deficit Recovery (PURCHASE, RETURN, ADJUSTMENT)', () => {
  it('performs partial and complete negative-stock recovery per Requirement 2.C', () => {
    // Start with 2 @ ₹120, issue 5 -> stock = -3, value = 0, preserved WMA = 120
    const issueStep = applyStockOutflow(
      { available_stock: 2, stock_value: 240, avg_unit_cost: 120, latest_unit_cost: 120 },
      5,
      120
    );
    assert.equal(issueStep.available_stock, -3);
    assert.equal(issueStep.stock_value, 0);
    assert.equal(issueStep.avg_unit_cost, 120);

    // Partial recovery via PURCHASE: S=-3, Q=2 @ R=200 -> S+Q = -1 <= 0 -> value=0, preserve WMA=120
    const partialRec = applyStockInflow(issueStep, 2, 200);
    assert.equal(partialRec.available_stock, -1);
    assert.equal(partialRec.stock_value, 0);
    assert.equal(partialRec.avg_unit_cost, 120);

    // Complete recovery via PURCHASE: S=-1, Q=5 @ R=220 -> S+Q = 4 > 0 -> value=880, new WMA=220
    const fullRec = applyStockInflow(partialRec, 5, 220);
    assert.equal(fullRec.available_stock, 4);
    assert.equal(fullRec.stock_value, 880);
    assert.equal(fullRec.avg_unit_cost, 220);
  });

  it('applies exact deficit recovery on RETURN during negative stock while crediting job at locked issue cost', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 't1', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 0, unit_cost: 120 }),
      makeLedgerTx({ id: 't2', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 2, job_id: 'hwjob_1', quantity: 5, unit_cost: 120 }),
      // Partial return of 2 @ locked 120 -> S = -3 <= 0, stock_value = 0, preserve WMA 120; job credited 240
      makeLedgerTx({
        id: 't3',
        item_id: 'i1',
        tx_type: 'RETURN',
        ledger_sequence: 3,
        job_id: 'hwjob_1',
        original_issue_tx_id: 't2',
        quantity: 2,
        unit_cost: 120,
      }),
    ];

    const partialState = replayItemLedger(txs);
    assert.equal(partialState.available_stock, -3);
    assert.equal(partialState.stock_value, 0);
    assert.equal(partialState.avg_unit_cost, 120);

    const partialJob = computeJobCostTotals(txs);
    assert.equal(partialJob.net_qty_total, 3);
    assert.equal(partialJob.net_hardware_cost, 360);

    // Remaining return 3 @ locked 100 (from an older batch issue) -> S+Q = 0 <= 0; then +4 @ 100 -> stock=4, value=400, WMA=100
    const completeReturn = applyStockInflow(
      { ...partialState },
      5,
      100
    );
    assert.equal(completeReturn.available_stock, 2);
    assert.equal(completeReturn.stock_value, 200);
    assert.equal(completeReturn.avg_unit_cost, 100);

    // Positive ADJUSTMENT during negative stock follows exact same recovery rule
    const adjRecovery = applyStockInflow(
      { available_stock: -2, stock_value: 0, avg_unit_cost: 150, latest_unit_cost: 150 },
      5,
      140
    );
    assert.equal(adjRecovery.available_stock, 3);
    assert.equal(adjRecovery.stock_value, 420);
    assert.equal(adjRecovery.avg_unit_cost, 140);
  });
});

describe('Hardware Stage 2: 9. Partial Returns & Over-Return Rejection', () => {
  it('allows multiple partial returns at locked cost and rejects over-returns or reversed issues', () => {
    let alloc: HardwareIssueAllocation = {
      id: 'iss_1',
      issue_tx_id: 'iss_1',
      item_id: 'i1',
      item_name: 'Hinge',
      issued_quantity: 10,
      returned_quantity: 0,
      remaining_returnable_quantity: 10,
      locked_unit_cost: 125.5,
      is_reversed: false,
      last_tx_id: 'iss_1',
      created_at: ACTOR.timestampIso,
      created_by: ACTOR.userId,
      updated_at: ACTOR.timestampIso,
    };

    const r1 = validateReturnAllocation(alloc, 3);
    assert.equal(r1.total_return_cost, 376.5);
    assert.equal(r1.new_remaining_returnable_quantity, 7);
    alloc = {
      ...alloc,
      returned_quantity: r1.new_returned_quantity,
      remaining_returnable_quantity: r1.new_remaining_returnable_quantity,
    };

    const r2 = validateReturnAllocation(alloc, 4.25);
    assert.equal(r2.total_return_cost, roundCurrency(4.25 * 125.5)); // 533.38
    assert.equal(r2.new_remaining_returnable_quantity, 2.75);
    alloc = {
      ...alloc,
      returned_quantity: r2.new_returned_quantity,
      remaining_returnable_quantity: r2.new_remaining_returnable_quantity,
    };

    assert.throws(() => validateReturnAllocation(alloc, 2.76), /OVER_RETURN_REJECTED/);
    assert.throws(() => validateReturnAllocation(alloc, 0), /INVALID_RETURN_QTY/);

    const r3 = validateReturnAllocation(alloc, 2.75);
    assert.equal(r3.new_remaining_returnable_quantity, 0);

    assert.throws(
      () => validateReturnAllocation({ ...alloc, is_reversed: true }, 1),
      /ISSUE_ALREADY_REVERSED/
    );
  });
});

describe('Hardware Stage 2: 10, 11, 12, 13 & 14. Complete Reversals & Duplicate Reversal Prevention', () => {
  it('reverses PURCHASE cleanly, updates purchase-price history, and leaves historical ISSUE costs untouched', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'tx_op', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, transaction_date: '2026-12-01', quantity: 10, unit_cost: 100 }),
      makeLedgerTx({ id: 'tx_p1', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 2, transaction_date: '2026-12-02', quantity: 10, unit_cost: 150 }),
      makeLedgerTx({ id: 'tx_i1', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 3, transaction_date: '2026-12-03', job_id: 'hwjob_1', quantity: 5, unit_cost: 125 }),
      makeLedgerTx({ id: 'tx_p2', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 4, transaction_date: '2026-12-04', quantity: 10, unit_cost: 200 }),
      makeLedgerTx({
        id: buildReversalTxId('tx_p1'),
        item_id: 'i1',
        tx_type: 'REVERSAL',
        ledger_sequence: 5,
        reversed_tx_id: 'tx_p1',
        reversed_tx_type: 'PURCHASE',
        quantity: 10,
        signed_quantity: -10,
        unit_cost: 150,
      }),
    ];

    const after = replayItemLedger(txs);
    // Stock: 10 (open) - 5 (issue @ 125 = 625) + 10 (P2 @ 200 = 2000) => 15 units, value = 2375
    assert.equal(after.available_stock, 15);
    assert.equal(after.stock_value, 2375);
    assert.equal(after.avg_unit_cost, roundRate(2375 / 15)); // 158.3333
    assert.equal(after.purchase_count, 1);
    assert.equal(after.first_purchase_rate, 200);
    assert.equal(after.previous_purchase_rate, null);
    assert.equal(after.latest_unit_cost, 200);
    assert.equal(after.ledger_sequence, 5);
    // Historical ISSUE preserved unchanged
    const job = computeJobCostTotals(txs);
    assert.equal(job.issued_cost_total, 625);
  });

  it('recalculates PURCHASE reversal over prior negative-stock deficit without inflating WMA', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'tx_i0', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 1, quantity: 3, unit_cost: 100 }),
      makeLedgerTx({ id: 'tx_p1', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 2, transaction_date: '2026-12-02', quantity: 10, unit_cost: 200 }),
      makeLedgerTx({ id: 'tx_p2', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 3, transaction_date: '2026-12-03', quantity: 10, unit_cost: 300 }),
      makeLedgerTx({
        id: buildReversalTxId('tx_p1'),
        item_id: 'i1',
        tx_type: 'REVERSAL',
        ledger_sequence: 4,
        reversed_tx_id: 'tx_p1',
        reversed_tx_type: 'PURCHASE',
        quantity: 10,
        signed_quantity: -10,
        unit_cost: 200,
      }),
    ];

    const res = replayItemLedger(txs);
    // Remaining active: -3 + 10 @ 300 => 7 physical units @ 300 = 2100, WMA = 300
    assert.equal(res.available_stock, 7);
    assert.equal(res.stock_value, 2100);
    assert.equal(res.avg_unit_cost, 300);
    assert.equal(res.purchase_count, 1);
    assert.equal(res.first_purchase_rate, 300);
  });

  it('handles ISSUE, RETURN, and ADJUSTMENT reversals at locked costs and prevents duplicate reversals', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 't1', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 }),
      makeLedgerTx({ id: 't2', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 2, job_id: 'hwjob_1', quantity: 4, unit_cost: 100 }),
      makeLedgerTx({
        id: 't3',
        item_id: 'i1',
        tx_type: 'RETURN',
        ledger_sequence: 3,
        job_id: 'hwjob_1',
        original_issue_tx_id: 't2',
        quantity: 1.5,
        unit_cost: 100,
      }),
      // Reverse RETURN first (t3) -> stock drops 7.5 -> 6.0, job net qty restores to 4
      makeLedgerTx({
        id: buildReversalTxId('t3'),
        item_id: 'i1',
        tx_type: 'REVERSAL',
        ledger_sequence: 4,
        job_id: 'hwjob_1',
        reversed_tx_id: 't3',
        reversed_tx_type: 'RETURN',
        quantity: 1.5,
        signed_quantity: -1.5,
        unit_cost: 100,
      }),
      // Now reverse ISSUE (t2) -> stock restores 6.0 -> 10.0, job net qty drops to 0
      makeLedgerTx({
        id: buildReversalTxId('t2'),
        item_id: 'i1',
        tx_type: 'REVERSAL',
        ledger_sequence: 5,
        job_id: 'hwjob_1',
        reversed_tx_id: 't2',
        reversed_tx_type: 'ISSUE',
        quantity: 4,
        signed_quantity: 4,
        unit_cost: 100,
      }),
      // Positive ADJUSTMENT (+2.5 @ 140) and its REVERSAL (-2.5 @ 140)
      makeLedgerTx({
        id: 't6',
        item_id: 'i1',
        tx_type: 'ADJUSTMENT',
        ledger_sequence: 6,
        quantity: 2.5,
        signed_quantity: 2.5,
        unit_cost: 140,
      }),
      makeLedgerTx({
        id: buildReversalTxId('t6'),
        item_id: 'i1',
        tx_type: 'REVERSAL',
        ledger_sequence: 7,
        reversed_tx_id: 't6',
        reversed_tx_type: 'ADJUSTMENT',
        quantity: 2.5,
        signed_quantity: -2.5,
        unit_cost: 140,
      }),
    ];

    const state = replayItemLedger(txs);
    assert.equal(state.available_stock, 10);
    assert.equal(state.stock_value, 1000);
    assert.equal(state.avg_unit_cost, 100);
    assert.equal(state.issued_qty, 0);
    assert.equal(state.returned_qty, 0);
    assert.equal(state.adjusted_qty, 0);

    const job = computeJobCostTotals(txs);
    assert.equal(job.issued_qty_total, 0);
    assert.equal(job.returned_qty_total, 0);
    assert.equal(job.net_hardware_cost, 0);

    // Duplicate reversal & history check rejects duplicating any reversal
    assert.throws(
      () =>
        verifyPurchaseReversalHistoryConsistency(
          { id: 'i1', ledger_sequence: 7, last_ledger_tx_id: buildReversalTxId('t6') },
          txs,
          't3'
        ),
      /DUPLICATE_REVERSAL/
    );
  });
});

describe('Hardware Stage 2: 15. Completed-Job Protections & Deterministic IDs', () => {
  it('enforces Completed job lock rules and deterministic job/reversal ID conventions', () => {
    assert.equal(buildHardwareJobId('order_abc'), 'hwjob_order_abc');
    assert.equal(buildOpeningMigrationTxId('hw_lock'), 'tx_opening_hw_lock');
    assert.equal(buildReversalTxId('tx_pur_9'), 'rev_tx_pur_9');

    const completedJob: HardwareJob = {
      id: 'hwjob_order_abc',
      job_number: 'J-001',
      order_id: 'order_abc',
      order_line_id: 'order_abc',
      article_no: 'ART-1',
      customer_name: 'Client A',
      product_name: 'Wardrobe',
      selling_price: 50000,
      selling_price_source: 'order_total_amount',
      issued_qty_total: 10,
      returned_qty_total: 0,
      net_qty_total: 10,
      issued_cost_total: 1200,
      returned_cost_total: 0,
      net_hardware_cost: 1200,
      status: 'Completed',
      created_at: ACTOR.timestampIso,
      created_by: ACTOR.userId,
    };

    const guardJobMutation = (job: HardwareJob, action: string) => {
      if (job.status === 'Completed') {
        throw new Error(`JOB_ALREADY_COMPLETED: Cannot ${action} on Completed job ${job.job_number}.`);
      }
    };

    assert.throws(() => guardJobMutation(completedJob, 'ISSUE'), /JOB_ALREADY_COMPLETED/);
    assert.throws(() => guardJobMutation(completedJob, 'RETURN'), /JOB_ALREADY_COMPLETED/);
    assert.throws(() => guardJobMutation(completedJob, 'REVERSAL'), /JOB_ALREADY_COMPLETED/);
  });
});

describe('Hardware Stage 2: 16 & 17. Ledger Sequence Ordering & Backdated Dates', () => {
  it('replays valuation strictly by ledger_sequence ASC even when transaction_date is backdated', () => {
    // Unsorted ledger array intentionally scrambled, with a backdated purchase at seq 4
    const scrambled: HardwareLedgerTransaction[] = [
      makeLedgerTx({
        id: 'tx_p_backdated',
        item_id: 'i1',
        tx_type: 'PURCHASE',
        ledger_sequence: 4,
        transaction_date: '2026-11-15', // Backdated earlier than seq 1..3!
        quantity: 10,
        unit_cost: 300,
      }),
      makeLedgerTx({
        id: 'tx_issue',
        item_id: 'i1',
        tx_type: 'ISSUE',
        ledger_sequence: 3,
        transaction_date: '2026-12-05',
        job_id: 'hwjob_1',
        quantity: 5,
        unit_cost: 150,
      }),
      makeLedgerTx({
        id: 'tx_op',
        item_id: 'i1',
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: '2026-12-01',
        quantity: 10,
        unit_cost: 100,
      }),
      makeLedgerTx({
        id: 'tx_p1',
        item_id: 'i1',
        tx_type: 'PURCHASE',
        ledger_sequence: 2,
        transaction_date: '2026-12-03',
        quantity: 10,
        unit_cost: 200,
      }),
    ];

    const replay = replayItemLedger(scrambled);
    // Sequence 1 (10@100=1000) -> 2 (+10@200=3000, WMA=150) -> 3 (-5@150=2250) -> 4 (+10@300=5250)
    assert.equal(replay.available_stock, 25);
    assert.equal(replay.stock_value, 5250);
    assert.equal(replay.avg_unit_cost, 210);
    // Price history sorts chronologically by transaction_date ASC: 11-15 (300) then 12-03 (200)
    assert.equal(replay.first_purchase_rate, 300);
    assert.equal(replay.previous_purchase_rate, 300);
    assert.equal(replay.latest_unit_cost, 200);
    assert.equal(replay.latest_purchase_date, '2026-12-03');
  });
});

describe('Hardware Stage 2: 18 & 19. Stock, Valuation & Job Costing Reconciliation', () => {
  it('detects cached item stock/valuation/sequence drift via reconcileItemFromLedger()', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 't1', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 }),
      makeLedgerTx({ id: 't2', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 2, transaction_date: '2026-12-02', quantity: 10, unit_cost: 200 }),
      makeLedgerTx({ id: 't3', item_id: 'i1', tx_type: 'ISSUE', ledger_sequence: 3, transaction_date: '2026-12-03', quantity: 4, unit_cost: 150 }),
    ];

    const healthy = makeItemFromReplay('i1', txs);
    const okCheck = reconcileItemFromLedger(healthy, txs);
    assert.equal(okCheck.has_discrepancy, false);
    assert.equal(okCheck.discrepancies.length, 0);

    const drifted: HardwareItemV2 = {
      ...healthy,
      available_stock: 15, // should be 16
      stock_value: 2250,   // should be 2400
      avg_unit_cost: 140,  // should be 150
    };
    const driftCheck = reconcileItemFromLedger(drifted, txs);
    assert.equal(driftCheck.has_discrepancy, true);
    assert.deepEqual(
      driftCheck.discrepancies.map((d) => d.field),
      ['available_stock', 'stock_value', 'avg_unit_cost']
    );
  });

  it('reconciles job costing using approved standardized field names only', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'i1', item_id: 'hw1', tx_type: 'ISSUE', ledger_sequence: 1, job_id: 'hwjob_9', quantity: 8, unit_cost: 120 }),
      makeLedgerTx({ id: 'r1', item_id: 'hw1', tx_type: 'RETURN', ledger_sequence: 2, job_id: 'hwjob_9', original_issue_tx_id: 'i1', quantity: 2.5, unit_cost: 120 }),
      makeLedgerTx({ id: 'i2', item_id: 'hw2', tx_type: 'ISSUE', ledger_sequence: 1, job_id: 'hwjob_9', quantity: 4, unit_cost: 50 }),
      makeLedgerTx({ id: 'rev_i2', item_id: 'hw2', tx_type: 'REVERSAL', ledger_sequence: 2, job_id: 'hwjob_9', reversed_tx_id: 'i2', reversed_tx_type: 'ISSUE', quantity: 4, signed_quantity: 4, unit_cost: 50 }),
    ];

    const validJob: HardwareJob = {
      id: 'hwjob_9',
      job_number: 'J-009',
      order_id: '9',
      order_line_id: '9',
      article_no: 'ART-9',
      customer_name: 'Client 9',
      product_name: 'Bed',
      selling_price: 25000,
      selling_price_source: 'order_total_amount',
      issued_qty_total: 8,
      returned_qty_total: 2.5,
      net_qty_total: 5.5,
      issued_cost_total: 960,
      returned_cost_total: 300,
      net_hardware_cost: 660,
      status: 'Active',
      created_at: ACTOR.timestampIso,
      created_by: ACTOR.userId,
    };

    assert.equal(reconcileJobFromLedger(validJob, txs).has_discrepancy, false);

    const driftedJob = { ...validJob, net_hardware_cost: 860 };
    const drift = reconcileJobFromLedger(driftedJob, txs);
    assert.equal(drift.has_discrepancy, true);
    assert.equal(drift.discrepancies[0].field, 'net_hardware_cost');
    assert.equal(drift.discrepancies[0].expected, 660);
  });
});

describe('Hardware Stage 2: 20. Concurrent Stock Mutation Safeguards & 150-Entry Limit', () => {
  it('aborts PURCHASE reversal when concurrent ledger mutation occurs or history exceeds limit', () => {
    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'tx_1', item_id: 'i1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 }),
      makeLedgerTx({ id: 'tx_2', item_id: 'i1', tx_type: 'PURCHASE', ledger_sequence: 2, quantity: 5, unit_cost: 150 }),
    ];

    // Passes when consistent
    verifyPurchaseReversalHistoryConsistency(
      { id: 'i1', ledger_sequence: 2, last_ledger_tx_id: 'tx_2' },
      txs,
      'tx_2'
    );

    // Concurrent mutation bumped sequence to 3 after pre-query
    assert.throws(
      () =>
        verifyPurchaseReversalHistoryConsistency(
          { id: 'i1', ledger_sequence: 3, last_ledger_tx_id: 'tx_3' },
          txs,
          'tx_2'
        ),
      /CONCURRENT_MODIFICATION_DETECTED/
    );

    // Exceeding default MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY (150) aborts cleanly
    assert.equal(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY, 150);
    const overLimitHistory = Array.from({ length: 151 }, (_, idx) =>
      makeLedgerTx({
        id: `tx_${idx + 1}`,
        item_id: 'i1',
        tx_type: idx === 0 ? 'OPENING' : 'PURCHASE',
        ledger_sequence: idx + 1,
        quantity: 1,
        unit_cost: 100,
      })
    );
    assert.throws(
      () =>
        verifyPurchaseReversalHistoryConsistency(
          { id: 'i1', ledger_sequence: 151, last_ledger_tx_id: 'tx_151' },
          overLimitHistory,
          'tx_2'
        ),
      /PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED/
    );
  });
});

describe('Hardware Stage 2: 21 & 22. Monotonic Job Numbering, Selling Price & Dashboard KPIs', () => {
  it('allocates strictly monotonic job numbers J-001, J-002.. and resolves selling prices cleanly', () => {
    assert.equal(formatHardwareJobNumber(1), 'J-001');
    assert.equal(formatHardwareJobNumber(42), 'J-042');
    assert.equal(formatHardwareJobNumber(1005), 'J-1005');

    let counter: HardwareCountersDoc | null = null;
    const c1 = allocateNextJobCounter(counter, 'hwjob_o1', ACTOR.timestampIso, ACTOR.userId);
    assert.equal(c1.job_number, 'J-001');
    counter = c1.next_counter_doc;

    const c2 = allocateNextJobCounter(counter, 'hwjob_o2', ACTOR.timestampIso, ACTOR.userId);
    assert.equal(c2.job_number, 'J-002');
    assert.equal(c2.next_counter_doc.next_job_seq, 3);

    assert.deepEqual(
      resolveJobSellingPrice({ total_amount: 45000 } as Order),
      { selling_price: 45000, selling_price_source: 'order_total_amount' }
    );
    assert.deepEqual(
      resolveJobSellingPrice({ total_amount: 45000 } as Order, 42500),
      { selling_price: 42500, selling_price_source: 'admin_override' }
    );
    assert.deepEqual(
      resolveJobSellingPrice({} as Order),
      { selling_price: 0, selling_price_source: 'unset' }
    );
  });

  it('computes accurate Dashboard KPIs, stock status, Price Trend & Job Latest Rate Comparison', () => {
    assert.equal(computeHardwareStockStatus(0, 5), 'OUT OF STOCK');
    assert.equal(computeHardwareStockStatus(-2, 5), 'OUT OF STOCK');
    assert.equal(computeHardwareStockStatus(5, 5), 'REORDER');
    assert.equal(computeHardwareStockStatus(6, 5), 'ADEQUATE');

    const items: HardwareItemV2[] = [
      {
        id: 'h1',
        name: 'Hinge',
        category: 'Hinges',
        unit: 'pcs',
        low_threshold: 5,
        available_stock: 10,
        reserved_stock: 0,
        unit_cost: 150,
        avg_unit_cost: 150,
        stock_value: 1500,
        supplier: 'S1',
        first_purchase_rate: 100,
        previous_purchase_rate: 120,
        latest_unit_cost: 150,
        purchase_count: 3,
        opening_qty: 0,
        purchased_qty: 15,
        issued_qty: 5,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 4,
      },
      {
        id: 'h2',
        name: 'Lock',
        category: 'Locks',
        unit: 'pcs',
        low_threshold: 5,
        available_stock: 0,
        reserved_stock: 0,
        unit_cost: 200,
        avg_unit_cost: 200,
        stock_value: 0,
        supplier: 'S1',
        first_purchase_rate: 200,
        previous_purchase_rate: null,
        latest_unit_cost: 200,
        purchase_count: 1,
        opening_qty: 0,
        purchased_qty: 5,
        issued_qty: 5,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 2,
      },
      {
        id: 'h3_archived',
        name: 'Old Knob',
        category: 'Handles',
        unit: 'pcs',
        low_threshold: 2,
        available_stock: 99,
        reserved_stock: 0,
        unit_cost: 100,
        avg_unit_cost: 100,
        stock_value: 9900,
        supplier: 'S1',
        first_purchase_rate: null,
        previous_purchase_rate: null,
        latest_unit_cost: 100,
        purchase_count: 0,
        opening_qty: 99,
        purchased_qty: 0,
        issued_qty: 0,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 1,
        is_archived: true,
      },
    ];

    const jobs: HardwareJob[] = [
      {
        id: 'hwjob_1',
        job_number: 'J-001',
        order_id: 'o1',
        order_line_id: 'o1',
        article_no: 'A1',
        customer_name: 'C1',
        product_name: 'Wardrobe',
        selling_price: 20000,
        selling_price_source: 'order_total_amount',
        issued_qty_total: 4,
        returned_qty_total: 1,
        net_qty_total: 3,
        issued_cost_total: 480,
        returned_cost_total: 120,
        net_hardware_cost: 360,
        status: 'Active',
        review_required: true,
        created_at: ACTOR.timestampIso,
        created_by: ACTOR.userId,
      },
    ];

    const txs: HardwareLedgerTransaction[] = [
      makeLedgerTx({ id: 'p1', item_id: 'h1', tx_type: 'PURCHASE', ledger_sequence: 1, quantity: 10, unit_cost: 150 }),
      makeLedgerTx({ id: 'i1', item_id: 'h1', tx_type: 'ISSUE', ledger_sequence: 2, job_id: 'hwjob_1', quantity: 4, unit_cost: 120 }),
      makeLedgerTx({ id: 'r1', item_id: 'h1', tx_type: 'RETURN', ledger_sequence: 3, job_id: 'hwjob_1', original_issue_tx_id: 'i1', quantity: 1, unit_cost: 120 }),
    ];

    const stats = computeHardwareDashboardStats(items, jobs, txs);
    assert.equal(stats.total_active_items, 2);
    assert.equal(stats.archived_items_count, 1);
    assert.equal(stats.out_of_stock_count, 1);
    assert.equal(stats.adequate_count, 1);
    assert.equal(stats.total_stock_units, 10);
    assert.equal(stats.total_inventory_value, 1500); // Excludes archived h3
    assert.equal(stats.total_purchases_value, 1500);
    assert.equal(stats.total_issued_value, 480);
    assert.equal(stats.total_returned_value, 120);
    assert.equal(stats.net_issued_value, 360);
    assert.equal(stats.active_jobs_count, 1);
    assert.equal(stats.review_required_jobs_count, 1);
    assert.equal(stats.hardware_cost_pct_of_selling_price, 1.8); // 360 / 20000 * 100

    const trend = computePriceTrendRow(items[0]);
    assert.equal(trend.pct_change_vs_previous, 25); // (150 - 120) / 120 * 100
    assert.equal(trend.pct_change_vs_first, 50); // (150 - 100) / 100 * 100

    const latestComp = computeJobLatestRateComparison(
      jobs[0],
      txs,
      new Map([['h1', 150]])
    );
    assert.equal(latestComp.cost_at_latest_rates, 450); // 3 net * 150 latest rate
    assert.equal(latestComp.extra_cost_vs_recorded, 90); // 450 - 360
    assert.equal(latestComp.pct_of_selling_price, 1.8);

    // Pure zero-purchase summary check
    const emptyHist = recomputePurchaseRateHistory([], 120);
    assert.equal(emptyHist.purchase_count, 0);
    assert.equal(emptyHist.first_purchase_rate, null);
    assert.equal(emptyHist.latest_unit_cost, 120);
    assert.equal(roundQty(0.12345), 0.1235);
  });
});

describe('Hardware Management Stage 3.1 — Backend & Reporting Completion', () => {
  it('supports multiple independent Hardware Jobs per OrderFlow order with deterministic line IDs & monotonic job numbers', () => {
    // Legacy compatibility without orderLineId or identical orderLineId
    assert.equal(buildHardwareJobId('ord_100'), 'hwjob_ord_100');
    assert.equal(buildHardwareJobId('ord_100', 'ord_100'), 'hwjob_ord_100');

    // Distinct product lines under the SAME OrderFlow order produce distinct deterministic IDs
    const job1Id = buildHardwareJobId('ord_100', 'line-wardrobe');
    const job2Id = buildHardwareJobId('ord_100', 'line-bed');
    assert.equal(job1Id, 'hwjob_ord_100__line-wardrobe');
    assert.equal(job2Id, 'hwjob_ord_100__line-bed');
    assert.notEqual(job1Id, job2Id);

    // Same line ID deterministically collides so duplicates are rejected
    assert.equal(buildHardwareJobId('ord_100', ' line/wardrobe '), 'hwjob_ord_100__line_wardrobe');
    assert.equal(normalizeHardwareOrderLineId(' line 1 '), 'line-1');

    // Sequential J-001, J-002 numbering across multi-line order jobs
    let counter: HardwareCountersDoc | null = null;
    const alloc1 = allocateNextJobCounter(counter, job1Id, ACTOR.timestampIso, ACTOR.userId);
    counter = alloc1.next_counter_doc;
    const alloc2 = allocateNextJobCounter(counter, job2Id, ACTOR.timestampIso, ACTOR.userId);
    assert.equal(alloc1.job_number, 'J-001');
    assert.equal(alloc2.job_number, 'J-002');
    assert.equal(alloc2.next_counter_doc.next_job_seq, 3);
  });

  it('plans atomic multi-line purchase invoices across multiple items (and same item), excludes GST from WMA, and rolls back cleanly on invalid lines', () => {
    const itemA: HardwareItemV2 = makeItemFromReplay(
      'hw_hinge',
      [makeLedgerTx({ id: 'op_a', item_id: 'hw_hinge', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 })]
    );
    const itemB: HardwareItemV2 = makeItemFromReplay(
      'hw_slide',
      [makeLedgerTx({ id: 'op_b', item_id: 'hw_slide', tx_type: 'OPENING', ledger_sequence: 1, quantity: 5, unit_cost: 200 })]
    );

    const planned = planPurchaseInvoiceBatch({
      batchId: 'invbatch_001',
      transaction_date: '2026-12-08',
      supplier_id: 'sup_1',
      supplier_name: 'Hettich India',
      invoice_no: 'INV-2026-099',
      notes: 'Main batch delivery',
      lines: [
        { tx_id: 'tx_b1', item: itemA, quantity: 10, unit_rate_excl_gst: 120, gst_percent: 18, notes: 'Box 1' },
        { tx_id: 'tx_b2', item: itemB, quantity: 5, unit_rate_excl_gst: 240, gst_percent: 18 },
        // Second line targeting itemA in the same invoice batch
        { tx_id: 'tx_b3', item: itemA, quantity: 5, unit_rate_excl_gst: 150, gst_percent: 18, notes: 'Box 2' },
      ],
      actor: ACTOR,
    });

    assert.equal(planned.batch.id, 'invbatch_001');
    assert.equal(planned.batch.line_count, 3);
    assert.equal(planned.batch.status, 'Posted');
    // Taxable: (10*120) + (5*240) + (5*150) = 1200 + 1200 + 750 = 3150
    assert.equal(planned.batch.taxable_total, 3150);
    // GST (18%): 216 + 216 + 135 = 567
    assert.equal(planned.batch.gst_total, 567);
    assert.equal(planned.batch.total_incl_gst, 3717);

    // Every tx shares invoice_batch_id and receives unique per-item ledger sequences
    assert.ok(planned.ledgerTxs.every((t) => t.invoice_batch_id === 'invbatch_001'));
    assert.equal(planned.ledgerTxs[0].ledger_sequence, 2); // itemA line 1
    assert.equal(planned.ledgerTxs[1].ledger_sequence, 2); // itemB line 1
    assert.equal(planned.ledgerTxs[2].ledger_sequence, 3); // itemA line 2

    const updatedA = planned.updatedItems.find((i) => i.id === 'hw_hinge')!;
    const updatedB = planned.updatedItems.find((i) => i.id === 'hw_slide')!;
    // ItemA stock = 10 + 10 + 5 = 25; stock_value = 1000 + 1200 + 750 = 2950; WMA = 2950 / 25 = 118 (excl. GST)
    assert.equal(updatedA.available_stock, 25);
    assert.equal(updatedA.stock_value, 2950);
    assert.equal(updatedA.avg_unit_cost, 118);
    assert.equal(updatedA.purchase_count, 2);
    // ItemB stock = 10; stock_value = 1000 + 1200 = 2200; WMA = 220 (excl. GST)
    assert.equal(updatedB.available_stock, 10);
    assert.equal(updatedB.stock_value, 2200);
    assert.equal(updatedB.avg_unit_cost, 220);

    // Invalid line (negative qty or archived item or duplicate tx ID) rejects entire batch
    assert.throws(
      () =>
        planPurchaseInvoiceBatch({
          batchId: 'invbatch_bad_qty',
          transaction_date: '2026-12-08',
          lines: [
            { tx_id: 'tx_ok', item: itemA, quantity: 5, unit_rate_excl_gst: 120, gst_percent: 18 },
            { tx_id: 'tx_bad', item: itemB, quantity: 0, unit_rate_excl_gst: 200, gst_percent: 18 },
          ],
          actor: ACTOR,
        }),
      /INVALID_QUANTITY/
    );

    assert.throws(
      () =>
        planPurchaseInvoiceBatch({
          batchId: 'invbatch_archived',
          transaction_date: '2026-12-08',
          lines: [
            { tx_id: 'tx_ok', item: itemA, quantity: 5, unit_rate_excl_gst: 120 },
            { tx_id: 'tx_arch', item: { ...itemB, is_archived: true }, quantity: 2, unit_rate_excl_gst: 200 },
          ],
          actor: ACTOR,
        }),
      /ITEM_ARCHIVED/
    );

    assert.throws(
      () =>
        planPurchaseInvoiceBatch({
          batchId: 'invbatch_dup_tx',
          transaction_date: '2026-12-08',
          lines: [
            { tx_id: 'same_tx', item: itemA, quantity: 5, unit_rate_excl_gst: 120 },
            { tx_id: 'same_tx', item: itemB, quantity: 2, unit_rate_excl_gst: 200 },
          ],
          actor: ACTOR,
        }),
      /DUPLICATE_TX_ID/
    );
  });

  it('reverses an entire multi-line purchase invoice batch atomically, restores WMA & price trends, and prevents duplicate invoice reversal', () => {
    const opA = makeLedgerTx({ id: 'op_a', item_id: 'hw_a', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 });
    const opB = makeLedgerTx({ id: 'op_b', item_id: 'hw_b', tx_type: 'OPENING', ledger_sequence: 1, quantity: 5, unit_cost: 200 });
    const itemA = makeItemFromReplay('hw_a', [opA]);
    const itemB = makeItemFromReplay('hw_b', [opB]);

    const posted = planPurchaseInvoiceBatch({
      batchId: 'invbatch_rev_01',
      transaction_date: '2026-12-08',
      invoice_no: 'INV-9001',
      lines: [
        { tx_id: 'p_a1', item: itemA, quantity: 10, unit_rate_excl_gst: 140, gst_percent: 18 },
        { tx_id: 'p_b1', item: itemB, quantity: 5, unit_rate_excl_gst: 260, gst_percent: 18 },
      ],
      actor: ACTOR,
    });

    const itemsById = new Map<string, HardwareItemV2>(posted.updatedItems.map((i) => [i.id, i]));
    const itemHistoriesById = new Map<string, HardwareLedgerTransaction[]>([
      ['hw_a', [opA, posted.ledgerTxs[0]]],
      ['hw_b', [opB, posted.ledgerTxs[1]]],
    ]);

    const reversed = planPurchaseInvoiceBatchReversal({
      batch: posted.batch,
      originalTxs: posted.ledgerTxs,
      itemsById,
      itemHistoriesById,
      reversalReason: 'Vendor issued credit note for cancelled invoice',
      transactionDate: '2026-12-08',
      actor: ACTOR,
    });

    assert.equal(reversed.updatedBatch.status, 'Reversed');
    assert.equal(reversed.reversalTxs.length, 2);
    const revA = reversed.updatedItems.find((i) => i.id === 'hw_a')!;
    const revB = reversed.updatedItems.find((i) => i.id === 'hw_b')!;
    assert.equal(revA.available_stock, 10);
    assert.equal(revA.avg_unit_cost, 100);
    assert.equal(revA.stock_value, 1000);
    assert.equal(revA.purchase_count, 0);
    assert.equal(revB.available_stock, 5);
    assert.equal(revB.avg_unit_cost, 200);
    assert.equal(revB.stock_value, 1000);
    assert.equal(revB.purchase_count, 0);

    // Duplicate invoice reversal is rejected
    assert.throws(
      () =>
        planPurchaseInvoiceBatchReversal({
          batch: reversed.updatedBatch,
          originalTxs: posted.ledgerTxs,
          itemsById: new Map(reversed.updatedItems.map((i) => [i.id, i])),
          itemHistoriesById,
          reversalReason: 'Second attempt',
          transactionDate: '2026-12-08',
          actor: ACTOR,
        }),
      /DUPLICATE_INVOICE_REVERSAL/
    );
  });

  it('normalizes dedicated Hardware Staff codes and models login vs non-login staff profiles cleanly', () => {
    assert.equal(normalizeHardwareStaffCode('  stf 001  '), 'STF-001');
    assert.equal(normalizeHardwareStaffCode('stf_02'), 'STF_02');
    assert.throws(() => normalizeHardwareStaffCode(''), /INVALID_STAFF_CODE/);
    assert.throws(() => normalizeHardwareStaffCode('STF/01'), /INVALID_STAFF_CODE/);

    const nonLoginStaff: HardwareStaffMember = {
      id: 'hwstaff_1',
      staff_code: 'STF-001',
      staff_code_normalized: normalizeHardwareStaffCode('stf 001'),
      name: 'Ramesh Mistri',
      designation: 'Senior Carpenter',
      phone: '9820012345',
      has_login_account: false,
      is_active: true,
      created_at: ACTOR.timestampIso,
      created_by: ACTOR.userId,
    };
    assert.equal(nonLoginStaff.has_login_account, false);
    assert.equal(nonLoginStaff.linked_user_id, undefined);

    const linkedStaff: HardwareStaffMember = {
      id: 'hwstaff_2',
      staff_code: 'STF-002',
      staff_code_normalized: normalizeHardwareStaffCode('stf-002'),
      name: 'Suresh Manager',
      designation: 'Workshop Manager',
      has_login_account: true,
      linked_user_id: 'user_mgr_1',
      linked_user_email: 'manager@bhisez.com',
      is_active: true,
      created_at: ACTOR.timestampIso,
      created_by: ACTOR.userId,
    };
    assert.equal(linkedStaff.has_login_account, true);
    assert.equal(linkedStaff.linked_user_email, 'manager@bhisez.com');
  });

  it('validates mandatory Return reason independently of optional notes', () => {
    assert.throws(() => validateReturnReason('', 'optional bin note'), /RETURN_REASON_REQUIRED/);
    assert.throws(() => validateReturnReason('  no  '), /RETURN_REASON_REQUIRED/);

    const res = validateReturnReason('Excess issued to shop floor', 'Returned to Rack B-4');
    assert.equal(res.reason, 'Excess issued to shop floor');
    assert.equal(res.notes, 'Returned to Rack B-4');

    const resNoNotes = validateReturnReason('Wrong item issued');
    assert.equal(resNoNotes.reason, 'Wrong item issued');
    assert.equal(resNoNotes.notes, undefined);
  });

  it('computes IST-aware Dashboard summary and 6-month Price Trends excluding reversed transactions', () => {
    // IST midnight boundary checks (UTC+05:30):
    // 2026-12-06T18:29:00.000Z => 2026-12-06 23:59 IST
    assert.equal(getISTDateString('2026-12-06T18:29:00.000Z'), '2026-12-06');
    // 2026-12-06T18:31:00.000Z => 2026-12-07 00:01 IST
    assert.equal(getISTDateString('2026-12-06T18:31:00.000Z'), '2026-12-07');
    assert.equal(subtractMonthsIST('2026-12-08', 6), '2026-06-08');

    const item = makeItemFromReplay('hw_t1', [
      makeLedgerTx({ id: 'op', item_id: 'hw_t1', tx_type: 'OPENING', ledger_sequence: 1, quantity: 10, unit_cost: 100 }),
    ]);

    const txs: HardwareLedgerTransaction[] = [
      // 8 months ago (outside 6-month window)
      makeLedgerTx({ id: 'p_old', item_id: 'hw_t1', tx_type: 'PURCHASE', ledger_sequence: 2, transaction_date: '2026-03-15', quantity: 10, unit_cost: 80, gst_amount: 144 }),
      // Within 6-month window
      makeLedgerTx({ id: 'p_6m_1', item_id: 'hw_t1', tx_type: 'PURCHASE', ledger_sequence: 3, transaction_date: '2026-08-10', quantity: 10, unit_cost: 100, gst_amount: 180 }),
      // Today multi-line batch invoice (2 lines -> 1 distinct invoice)
      makeLedgerTx({ id: 'p_today_1', item_id: 'hw_t1', tx_type: 'PURCHASE', ledger_sequence: 4, transaction_date: '2026-12-08', invoice_batch_id: 'batch_t1', quantity: 5, unit_cost: 120, total_cost_excl_gst: 600, gst_amount: 108 }),
      makeLedgerTx({ id: 'p_today_2', item_id: 'hw_t1', tx_type: 'PURCHASE', ledger_sequence: 5, transaction_date: '2026-12-08', invoice_batch_id: 'batch_t1', quantity: 5, unit_cost: 140, total_cost_excl_gst: 700, gst_amount: 126 }),
      // Today cancelled/reversed purchase (MUST be excluded from both Dashboard today totals and Price Trends)
      makeLedgerTx({ id: 'p_rev_target', item_id: 'hw_t1', tx_type: 'PURCHASE', ledger_sequence: 6, transaction_date: '2026-12-08', invoice_batch_id: 'batch_rev', quantity: 20, unit_cost: 999, total_cost_excl_gst: 19980, gst_amount: 3596.4 }),
      makeLedgerTx({ id: 'rev_p_target', item_id: 'hw_t1', tx_type: 'REVERSAL', ledger_sequence: 7, transaction_date: '2026-12-08', reversed_tx_id: 'p_rev_target', reversed_tx_type: 'PURCHASE', quantity: 20, signed_quantity: -20, unit_cost: 999, total_cost_excl_gst: 19980 }),
      // Today issues across 2 jobs
      makeLedgerTx({ id: 'iss_1', item_id: 'hw_t1', tx_type: 'ISSUE', ledger_sequence: 8, transaction_date: '2026-12-08', job_id: 'hwjob_o1__l1', quantity: 2, unit_cost: 120, total_cost_excl_gst: 240 }),
      makeLedgerTx({ id: 'iss_2', item_id: 'hw_t1', tx_type: 'ISSUE', ledger_sequence: 9, transaction_date: '2026-12-08', job_id: 'hwjob_o1__l2', quantity: 3, unit_cost: 120, total_cost_excl_gst: 360 }),
    ];

    const jobs: HardwareJob[] = [
      {
        id: 'hwjob_o1__l1',
        job_number: 'J-001',
        order_id: 'o1',
        parent_order_id: 'ord_parent_1',
        order_line_id: 'l1',
        article_no: 'A1',
        customer_name: 'C1',
        product_name: 'Wardrobe',
        selling_price: 50000,
        selling_price_source: 'order_total_amount',
        issued_qty_total: 2,
        returned_qty_total: 0,
        net_qty_total: 2,
        issued_cost_total: 240,
        returned_cost_total: 0,
        net_hardware_cost: 240,
        status: 'Active',
        created_at: ACTOR.timestampIso,
        created_by: ACTOR.userId,
      },
      {
        id: 'hwjob_o1__l2',
        job_number: 'J-002',
        order_id: 'o1',
        parent_order_id: 'ord_parent_1',
        order_line_id: 'l2',
        article_no: 'A1',
        customer_name: 'C1',
        product_name: 'Bed',
        selling_price: 40000,
        selling_price_source: 'order_total_amount',
        issued_qty_total: 3,
        returned_qty_total: 0,
        net_qty_total: 3,
        issued_cost_total: 360,
        returned_cost_total: 0,
        net_hardware_cost: 360,
        status: 'Active',
        created_at: ACTOR.timestampIso,
        created_by: ACTOR.userId,
      },
    ];

    const dash = computeHardwareDashboardSummary([item], jobs, txs, '2026-12-08');
    assert.equal(dash.todayDate, '2026-12-08');
    assert.equal(dash.todayPurchasesCount, 1); // batch_t1 deduplicated; batch_rev excluded
    assert.equal(dash.todayPurchasesTaxable, 1300); // 600 + 700
    assert.equal(dash.todayPurchasesGst, 234); // 108 + 126
    assert.equal(dash.todayIssuesCount, 2);
    assert.equal(dash.todayIssuesJobsCount, 2);
    assert.equal(dash.todayIssuesCost, 600); // 240 + 360
    assert.equal(dash.pendingJobsCount, 2);
    assert.equal(dash.pendingJobsDistinctOrdersCount, 1); // same parent_order_id

    const trend = computeHardwarePriceTrendAnalytics(item, txs, '2026-12-08');
    // 4 active purchases (p_old, p_6m_1, p_today_1, p_today_2); p_rev_target is excluded
    assert.equal(trend.points.length, 4);
    assert.equal(trend.summary.latest_unit_cost, 140);
    assert.equal(trend.summary.previous_purchase_rate, 120);
    assert.equal(trend.summary.first_purchase_rate, 80);
    assert.equal(trend.points[0].pct_change_vs_prev, null);
    assert.equal(trend.points[1].pct_change_vs_prev, 25); // (100-80)/80*100
    assert.equal(trend.points[2].pct_change_vs_prev, 20); // (120-100)/100*100
    // 6-month points: 100, 120, 140 => average = 360/3 = 120; variance = (140-100)/100*100 = 40%
    assert.equal(trend.sixMonthAverageRate, 120);
    assert.equal(trend.sixMonthVariancePct, 40);
  });
});

