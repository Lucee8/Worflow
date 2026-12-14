/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStockInflow,
  applyStockOutflow,
  computePurchaseLineValuation,
  computeWoodFreeStock,
  computeWoodPriceTrendAnalytics,
  computeWoodStockStatus,
  planLegacyWoodOpeningMigration,
  planWoodPurchaseInvoiceBatch,
  reconcileWoodItemFromLedger,
  replayWoodItemLedger,
  roundCurrency,
  roundQty,
  validateWoodAdjustment,
  validateWoodConsumption,
  validateWoodRelease,
  validateWoodReserve,
  validateWoodReturn,
} from './src/components/woodAccounting';
import {
  buildCombinedPurchaseRequisition,
  evaluateProjectBomSummary,
  extractConfirmedOrderFlowProductLines,
  findLinkedHardwareJobForLine,
  formatPurchaseRequisitionCsv,
} from './src/components/mrpBomHelpers';
import { computeMRPOverviewStats } from './src/components/mrpHelpers';
import {
  Customer,
  HardwareIssueAllocation,
  HardwareItemV2,
  HardwareJob,
  Order,
  ProjectBOMLineItem,
  WoodAllocation,
  WoodItemV2,
  WoodLedgerTransaction,
} from './src/types';

function makeWoodItem(overrides: Partial<WoodItemV2> = {}): WoodItemV2 {
  return {
    id: 'wd_ply_18',
    item_code: 'PLY-18-BWR',
    item_code_normalized: 'PLY-18-BWR',
    name: '18mm Commercial Plywood',
    category: 'Plywood',
    thickness: '18mm',
    grade: 'IS:303 BWR',
    unit: 'sheets',
    low_threshold: 5,
    available_stock: 10,
    reserved_stock: 0,
    unit_cost: 2000,
    avg_unit_cost: 2000,
    stock_value: 20000,
    supplier: 'Greenply Depot',
    first_purchase_rate: null,
    previous_purchase_rate: null,
    latest_unit_cost: 2000,
    purchase_count: 0,
    opening_qty: 10,
    purchased_qty: 0,
    consumed_qty: 0,
    returned_qty: 0,
    adjusted_qty: 0,
    ledger_sequence: 1,
    last_ledger_tx_id: 'wd_open_wd_ply_18',
    ledger_migrated: true,
    is_archived: false,
    ...overrides,
  };
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ord_101',
    article_no: 'ART-101',
    customer_id: 'cust_1',
    category: 'Wardrobe',
    sub_category: '3-Door Sliding Wardrobe',
    size: 'Custom',
    custom_size: '7x8 ft',
    finish: 'Matte',
    design_type: 'Custom',
    material: '18mm Plywood + Laminate',
    color_shade: 'Walnut Matte',
    no_of_units: 1,
    carpenter_id: 'carp_1',
    current_status: 'Pending',
    is_delayed: false,
    priority: 'normal',
    order_date: '2026-11-01',
    delivery_date: '2026-12-01',
    images: [],
    portal_token: 'tok_1',
    portal_token_expires: '2026-12-31',
    qr_token: 'qr_1',
    created_at: '2026-11-01T10:00:00Z',
    created_by: 'admin_1',
    ...overrides,
  };
}

describe('Wood & Boards MRP V2 Accounting & Ledger Parity', () => {
  it('computes WMA valuation strictly Excl. GST while tracking GST metadata separately', () => {
    const openingItem = makeWoodItem({
      available_stock: 10,
      unit_cost: 2000,
      avg_unit_cost: 2000,
      stock_value: 20000,
      ledger_sequence: 1,
    });

    const planned = planWoodPurchaseInvoiceBatch({
      batchId: 'wdbatch_1',
      transaction_date: '2026-11-10',
      supplier_id: 'wdsup_1',
      supplier_name: 'Greenply Depot',
      invoice_no: 'INV-2026-88',
      lines: [
        {
          tx_id: 'wdtx_pur_1',
          item: openingItem,
          quantity: 10,
          unit_rate_excl_gst: 2400,
          gst_percent: 18,
        },
      ],
      activePurchaseHistoryByItemId: new Map(),
      actor: {
        userId: 'user_mgr_1',
        name: 'Workshop Manager',
        role: 'manager',
        timestampIso: '2026-11-10T11:00:00Z',
      },
    });

    assert.equal(planned.batch.taxable_total, 24000);
    assert.equal(planned.batch.gst_total, 4320);
    assert.equal(planned.batch.total_incl_gst, 28320);

    const updated = planned.updatedItems[0];
    // (20000 + 24000) / (10 + 10) = 2200 Excl. GST (GST 4320 does NOT inflate inventory WMA)
    assert.equal(updated.available_stock, 20);
    assert.equal(updated.avg_unit_cost, 2200);
    assert.equal(updated.stock_value, 44000);
    assert.equal(updated.latest_unit_cost, 2400);
    assert.equal(updated.purchased_qty, 10);
    assert.equal(updated.ledger_sequence, 2);
  });

  it('tracks backdated purchase rates chronologically and computes price trend analytics', () => {
    const item = makeWoodItem({ available_stock: 0, stock_value: 0, avg_unit_cost: 0, unit_cost: 0 });
    const purchaseLedger: WoodLedgerTransaction[] = [
      {
        id: 'wdtx_1',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'PURCHASE',
        ledger_sequence: 2,
        transaction_date: '2026-11-15',
        quantity: 5,
        signed_quantity: 5,
        unit_cost: 2500,
        total_cost_excl_gst: 12500,
        stock_before: 0,
        stock_after: 5,
        avg_cost_before: 0,
        avg_cost_after: 2500,
        stock_value_before: 0,
        stock_value_after: 12500,
        created_at: '2026-11-15T10:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
      {
        id: 'wdtx_2',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'PURCHASE',
        ledger_sequence: 3,
        transaction_date: '2026-10-05', // Backdated earlier invoice
        quantity: 5,
        signed_quantity: 5,
        unit_cost: 2000,
        total_cost_excl_gst: 10000,
        stock_before: 5,
        stock_after: 10,
        avg_cost_before: 2500,
        avg_cost_after: 2250,
        stock_value_before: 12500,
        stock_value_after: 22500,
        created_at: '2026-11-16T10:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
    ];

    const trendItem = makeWoodItem({
      available_stock: 10,
      stock_value: 22500,
      avg_unit_cost: 2250,
      unit_cost: 2250,
      first_purchase_rate: 2000,
      previous_purchase_rate: 2000,
      latest_unit_cost: 2500,
      purchase_count: 2,
    });

    const analytics = computeWoodPriceTrendAnalytics(trendItem, purchaseLedger, '2026-11-20');
    assert.equal(analytics.points.length, 2);
    assert.equal(analytics.points[0].date, '2026-10-05');
    assert.equal(analytics.points[1].date, '2026-11-15');
    assert.equal(analytics.summary.first_purchase_rate, 2000);
    assert.equal(analytics.summary.previous_purchase_rate, 2000);
    assert.equal(analytics.summary.latest_unit_cost, 2500);
    assert.equal(analytics.summary.pct_change_vs_previous, 25);
    assert.equal(analytics.sixMonthAverageRate, 2250);
  });

  it('enforces reservation protection, consumes reserved-first then free, locks return cost, and reconciles ledger parity', () => {
    const item = makeWoodItem({
      available_stock: 10,
      reserved_stock: 0,
      avg_unit_cost: 2000,
      unit_cost: 2000,
      stock_value: 20000,
      ledger_sequence: 1,
    });

    // Reserve 4 sheets for Order A
    const resA = validateWoodReserve(item, 4);
    assert.equal(resA.nextReservedStock, 4);
    const itemAfterResA = { ...item, reserved_stock: resA.nextReservedStock };
    assert.equal(computeWoodFreeStock(itemAfterResA), 6);

    // Order B tries to reserve 7 free sheets -> blocked (only 6 free)
    assert.throws(() => validateWoodReserve(itemAfterResA, 7), /INSUFFICIENT_FREE_STOCK/);

    // Negative adjustment trying to drop physical stock below reserved (e.g. -7 -> 3 < 4) -> blocked
    assert.throws(
      () => validateWoodAdjustment(itemAfterResA, -7, 'Damaged stock write-off'),
      /RESERVED_STOCK_PROTECTION/
    );

    // Order B tries to consume 7 sheets when Order B has 0 reserved and only 6 free -> blocked!
    assert.throws(
      () => validateWoodConsumption(itemAfterResA, null, 7),
      /INSUFFICIENT_WOOD_STOCK/
    );

    // Order A consumes 6 sheets (uses its 4 reserved + 2 free -> 0 reserved left for A, 4 physical remaining)
    const conA = validateWoodConsumption(itemAfterResA, { reserved_quantity: 4 }, 6);
    assert.equal(conA.consumedFromReserved, 4);
    assert.equal(conA.consumedFromFree, 2);
    assert.equal(conA.nextReservedStock, 0);

    const outStep = applyStockOutflow(
      { available_stock: 10, stock_value: 20000, avg_unit_cost: 2000, latest_unit_cost: 2000 },
      conA.quantity,
      2000
    );
    assert.equal(outStep.available_stock, 4);
    assert.equal(outStep.stock_value, 8000);

    // Return 2 sheets against allocation (locked at 2000 even if latest rate later changes)
    const alloc: WoodAllocation = {
      id: 'wdalloc_1',
      item_id: item.id,
      item_name: item.name,
      order_id: 'ord_101',
      order_line_id: 'ord_101',
      article_no: 'ART-101',
      reserved_quantity: 0,
      issued_quantity: 6,
      returned_quantity: 0,
      remaining_returnable_quantity: 6,
      locked_unit_cost: 2000,
      is_reversed: false,
      last_tx_id: 'wdtx_con_1',
      created_at: '2026-11-10T10:00:00Z',
      created_by: 'u1',
      updated_at: '2026-11-10T10:00:00Z',
    };
    assert.throws(() => validateWoodReturn(alloc, 7), /OVER_RETURN_REJECTED/);
    const retOk = validateWoodReturn(alloc, 2);
    assert.equal(retOk.new_remaining_returnable_quantity, 4);

    // Build chronological ledger and verify exact parity reconciliation
    const ledger: WoodLedgerTransaction[] = [
      {
        id: 'wd_open_1',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: '2026-11-01',
        quantity: 10,
        signed_quantity: 10,
        unit_cost: 2000,
        total_cost_excl_gst: 20000,
        stock_before: 0,
        stock_after: 10,
        avg_cost_before: 0,
        avg_cost_after: 2000,
        stock_value_before: 0,
        stock_value_after: 20000,
        created_at: '2026-11-01T09:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
      {
        id: 'wdtx_res_1',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'RESERVE',
        ledger_sequence: 2,
        transaction_date: '2026-11-10',
        quantity: 4,
        signed_quantity: 0,
        reserved_delta: 4,
        reserved_before: 0,
        reserved_after: 4,
        unit_cost: 2000,
        total_cost_excl_gst: 8000,
        stock_before: 10,
        stock_after: 10,
        avg_cost_before: 2000,
        avg_cost_after: 2000,
        stock_value_before: 20000,
        stock_value_after: 20000,
        created_at: '2026-11-10T09:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
      {
        id: 'wdtx_con_1',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'CONSUMPTION',
        ledger_sequence: 3,
        transaction_date: '2026-11-11',
        quantity: 6,
        signed_quantity: -6,
        reserved_delta: -4,
        reserved_before: 4,
        reserved_after: 0,
        unit_cost: 2000,
        total_cost_excl_gst: 12000,
        stock_before: 10,
        stock_after: 4,
        avg_cost_before: 2000,
        avg_cost_after: 2000,
        stock_value_before: 20000,
        stock_value_after: 8000,
        created_at: '2026-11-11T09:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
      {
        id: 'wdtx_ret_1',
        item_id: item.id,
        item_name: item.name,
        tx_type: 'RETURN',
        ledger_sequence: 4,
        transaction_date: '2026-11-12',
        quantity: 2,
        signed_quantity: 2,
        unit_cost: 2000,
        total_cost_excl_gst: 4000,
        stock_before: 4,
        stock_after: 6,
        avg_cost_before: 2000,
        avg_cost_after: 2000,
        stock_value_before: 8000,
        stock_value_after: 12000,
        created_at: '2026-11-12T09:00:00Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'admin',
      },
    ];

    const finalItem: WoodItemV2 = {
      ...item,
      available_stock: 6,
      reserved_stock: 0,
      stock_value: 12000,
      avg_unit_cost: 2000,
      consumed_qty: 6,
      returned_qty: 2,
      ledger_sequence: 4,
      last_ledger_tx_id: 'wdtx_ret_1',
    };

    const recon = reconcileWoodItemFromLedger(finalItem, ledger);
    assert.equal(recon.isConsistent, true);
    assert.equal(recon.discrepancies.length, 0);
    assert.equal(recon.replayed.available_stock, 6);
    assert.equal(recon.replayed.reserved_stock, 0);
    assert.equal(recon.replayed.stock_value, 12000);
  });

  it('idempotently plans legacy Wood opening balance migration and skips already-migrated items', () => {
    const legacy = makeWoodItem({
      id: 'wd_legacy_1',
      available_stock: 15,
      unit_cost: 1800,
      ledger_migrated: false,
      ledger_sequence: 0,
    });
    const alreadyMigrated = makeWoodItem({ id: 'wd_migrated_1', ledger_migrated: true });

    const plan = planLegacyWoodOpeningMigration([legacy, alreadyMigrated], {
      userId: 'u_admin',
      name: 'Admin',
      role: 'admin',
      timestampIso: '2026-11-20T10:00:00Z',
      transactionDate: '2026-11-20',
    });

    assert.equal(plan.length, 1);
    assert.equal(plan[0].item_id, 'wd_legacy_1');
    assert.equal(plan[0].opening_tx.tx_type, 'OPENING');
    assert.equal(plan[0].opening_tx.quantity, 15);
    assert.equal(plan[0].opening_tx.total_cost_excl_gst, 27000);
    assert.equal(plan[0].updated_item.ledger_migrated, true);
    assert.equal(plan[0].updated_item.ledger_sequence, 1);
  });

  it('excludes archived wood and hardware SKUs from MRP overview valuation and low-stock alerts', () => {
    const stats = computeMRPOverviewStats(
      [
        {
          id: 'hw_active',
          name: 'Active Hinge',
          category: 'Hinges',
          available_stock: 2,
          reserved_stock: 0,
          unit: 'pcs',
          low_threshold: 5,
          unit_cost: 100,
          stock_value: 200,
          supplier: '',
        },
        {
          id: 'hw_archived',
          name: 'Old Hinge',
          category: 'Hinges',
          available_stock: 0,
          reserved_stock: 0,
          unit: 'pcs',
          low_threshold: 5,
          unit_cost: 100,
          stock_value: 0,
          supplier: '',
          is_archived: true,
        },
      ],
      [
        makeWoodItem({ available_stock: 5, stock_value: 10000, low_threshold: 5 }),
        makeWoodItem({
          id: 'wd_arch',
          available_stock: 0,
          stock_value: 99999,
          low_threshold: 10,
          is_archived: true,
        }),
      ]
    );

    assert.equal(stats.woodInventoryValue, 10000);
    assert.equal(stats.hwInventoryValue, 200);
    assert.equal(stats.totalValue, 10200);
    assert.equal(stats.woodLowCount, 1);
    assert.equal(stats.hwLowCount, 1);
    assert.equal(stats.totalAlertCount, 2);
  });
});

describe('OrderFlow Multi-Line BOM & Combined Wood + Hardware Integration', () => {
  it('extracts multi-line quotation orders, matches linked Hardware Jobs, and builds combined purchase requisition CSV', () => {
    const customers: Customer[] = [
      {
        id: 'cust_1',
        name: 'Aarav Interiors',
        phone: '9876543210',
        whatsapp_opt_in: true,
        created_at: '2026-11-01T10:00:00Z',
        created_by: 'admin_1',
      },
    ];

    const orders: Order[] = [
      makeOrder({
        id: 'ord_q1_line1',
        article_no: 'ART-201-A',
        parent_order_id: 'QUOT-2026-99',
        quotation_ref: 'QUOT-2026-99',
        quotation_item_id: 'line_1',
        sub_category: 'Wardrobe Unit',
      }),
      makeOrder({
        id: 'ord_q1_line2',
        article_no: 'ART-201-B',
        parent_order_id: 'QUOT-2026-99',
        quotation_ref: 'QUOT-2026-99',
        quotation_item_id: 'line_2',
        sub_category: 'Study Desk',
      }),
      makeOrder({
        id: 'ord_dispatched',
        article_no: 'ART-199',
        current_status: 'Dispatched',
      }),
    ];

    const activeLines = extractConfirmedOrderFlowProductLines(orders, customers, {
      includeDispatched: false,
    });
    assert.equal(activeLines.length, 2);
    assert.equal(activeLines[0].parent_group_id, 'QUOT-2026-99');
    assert.equal(activeLines[1].order_line_id, 'line_2');

    const woodInv: WoodItemV2[] = [
      makeWoodItem({
        id: 'wd_ply_18',
        name: '18mm Commercial Plywood',
        available_stock: 10,
        reserved_stock: 2,
        avg_unit_cost: 2000,
        unit_cost: 2000,
      }),
    ];

    const hwInv: HardwareItemV2[] = [
      {
        id: 'hw_hinge_1',
        item_code: 'HNG-SC-3D',
        item_code_normalized: 'HNG-SC-3D',
        name: 'Soft-Close Hinge 3D',
        category: 'Hinges',
        available_stock: 4,
        reserved_stock: 0, // Must stay 0; Hardware V2 issues drive job fulfillment without BOM mutating reserved_stock
        unit: 'pcs',
        low_threshold: 10,
        unit_cost: 150,
        avg_unit_cost: 150,
        stock_value: 600,
        supplier: 'Hettich India',
        first_purchase_rate: null,
        previous_purchase_rate: null,
        latest_unit_cost: 150,
        purchase_count: 0,
        opening_qty: 4,
        purchased_qty: 0,
        issued_qty: 0,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 1,
        is_archived: false,
      },
    ];

    const linkedJob: HardwareJob = {
      id: 'hwjob_ord_q1_line1__line_1',
      job_number: 'J-042',
      order_id: 'ord_q1_line1',
      order_line_id: 'line_1',
      article_no: 'ART-201-A',
      customer_id: 'cust_1',
      customer_name: 'Aarav Interiors',
      product_name: 'Wardrobe · Wardrobe Unit',
      quantity_units: 1,
      selling_price: 85000,
      selling_price_source: 'order_total_amount',
      issued_qty_total: 6,
      returned_qty_total: 0,
      net_qty_total: 6,
      issued_cost_total: 900,
      returned_cost_total: 0,
      net_hardware_cost: 900,
      status: 'Active',
      review_required: false,
      created_at: '2026-11-05T10:00:00Z',
      created_by: 'admin_1',
      updated_at: '2026-11-05T10:00:00Z',
      updated_by: 'admin_1',
    };

    const matchedJob = findLinkedHardwareJobForLine(activeLines[0], [linkedJob]);
    assert.equal(matchedJob?.job_number, 'J-042');

    const woodAlloc: WoodAllocation[] = [
      {
        id: 'wdalloc_ord_q1_line1__line_1__wd_ply_18',
        item_id: 'wd_ply_18',
        item_name: '18mm Commercial Plywood',
        order_id: 'ord_q1_line1',
        order_line_id: 'line_1',
        article_no: 'ART-201-A',
        reserved_quantity: 2,
        issued_quantity: 0,
        returned_quantity: 0,
        remaining_returnable_quantity: 0,
        locked_unit_cost: 2000,
        is_reversed: false,
        last_tx_id: 'wdtx_res_1',
        created_at: '2026-11-05T10:00:00Z',
        created_by: 'u1',
        updated_at: '2026-11-05T10:00:00Z',
      },
    ];

    const hwAlloc: HardwareIssueAllocation[] = [
      {
        id: 'alloc_1',
        issue_tx_id: 'tx_hw_1',
        item_id: 'hw_hinge_1',
        item_name: 'Soft-Close Hinge 3D',
        job_id: linkedJob.id,
        job_number: 'J-042',
        order_id: 'ord_q1_line1',
        issued_quantity: 6,
        returned_quantity: 0,
        remaining_returnable_quantity: 6,
        locked_unit_cost: 150,
        is_reversed: false,
        last_tx_id: 'tx_hw_1',
        created_at: '2026-11-05T10:00:00Z',
        created_by: 'u1',
        updated_at: '2026-11-05T10:00:00Z',
      },
    ];

    const bomItems: ProjectBOMLineItem[] = [
      {
        id: 'bom_w_1',
        material_id: 'wd_ply_18',
        name: '18mm Commercial Plywood',
        type: 'wood',
        required_qty: 12, // 2 reserved for this order + 8 free = 10 -> shortage 2
        unit: 'sheets',
      },
      {
        id: 'bom_h_1',
        material_id: 'hw_hinge_1',
        name: 'Soft-Close Hinge 3D',
        type: 'hardware',
        required_qty: 14, // 6 already issued to J-042 + 4 on hand = 10 -> shortage 4
        unit: 'pcs',
      },
    ];

    const summary = evaluateProjectBomSummary({
      bomItems,
      orderId: 'ord_q1_line1',
      orderLineId: 'line_1',
      woodInventory: woodInv,
      hardwareInventory: hwInv,
      woodAllocations: woodAlloc,
      hardwareAllocations: hwAlloc,
      linkedHardwareJob: linkedJob,
    });

    assert.equal(summary.readiness, 'Procurement Required');
    assert.equal(summary.shortageLines, 2);
    assert.equal(summary.evaluations[0].shortageQty, 2);
    assert.equal(summary.evaluations[1].projectNetIssuedQty, 6);
    assert.equal(summary.evaluations[1].shortageQty, 4);
    assert.equal(summary.totalEstimatedShortageCost, 2 * 2000 + 4 * 150);

    // Hardware Valuation masking check for restricted users
    const restrictedReq = buildCombinedPurchaseRequisition(summary, {
      canSeeHardwareValuation: false,
    });
    assert.equal(restrictedReq.length, 2);
    assert.equal(restrictedReq[0].estimatedCost, 4000); // Wood visible
    assert.equal(restrictedReq[1].unitCost, null); // Hardware cost hidden
    assert.equal(restrictedReq[1].estimatedCost, null);

    const csv = formatPurchaseRequisitionCsv('ART-201-A', restrictedReq);
    assert.match(csv, /ART-201-A/);
    assert.match(csv, /Wood & Boards/);
    assert.match(csv, /Restricted/);

    // Verify Hardware reserved_stock invariant remained untouched at 0
    assert.equal(hwInv[0].reserved_stock, 0);
  });
});
