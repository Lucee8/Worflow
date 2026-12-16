/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  composeBrandAndRack,
  computeAllExcelPriceTrendRows,
  computeAllJobsWorkbookSummaries,
  computeItemWorkbookMetrics,
  computePurchaseLedgerRateChanges,
  computeWorkbookLiveSummary,
  formatHardwareActivityNotes,
  getIndianFinancialYearLabel,
  parseBrandAndRack,
  parseHardwareActivityMeta,
  replayItemLedger,
  suggestNextIssueSlipNo,
  validateIssueRowCheck,
} from './src/components/hardwareAccounting';
import { HardwareItemV2, HardwareJob, HardwareLedgerTransaction } from './src/types';

function makeItem(partial: Partial<HardwareItemV2> & { id: string; name: string }): HardwareItemV2 {
  return {
    id: partial.id,
    item_code: partial.item_code || partial.id,
    item_code_normalized: (partial.item_code || partial.id).toUpperCase(),
    name: partial.name,
    category: partial.category || 'Hinges',
    unit: partial.unit || 'pcs',
    brand: partial.brand,
    low_threshold: partial.low_threshold ?? 10,
    available_stock: partial.available_stock ?? 0,
    reserved_stock: 0,
    unit_cost: partial.unit_cost ?? 0,
    avg_unit_cost: partial.avg_unit_cost ?? 0,
    stock_value: partial.stock_value ?? 0,
    supplier: partial.supplier || 'Sharma Hardware',
    latest_unit_cost: partial.latest_unit_cost ?? 0,
    previous_purchase_rate: partial.previous_purchase_rate ?? null,
    first_purchase_rate: partial.first_purchase_rate ?? null,
    purchase_count: partial.purchase_count ?? 0,
    opening_qty: partial.opening_qty ?? 0,
    purchased_qty: partial.purchased_qty ?? 0,
    issued_qty: partial.issued_qty ?? 0,
    returned_qty: partial.returned_qty ?? 0,
    adjusted_qty: partial.adjusted_qty ?? 0,
    ledger_sequence: partial.ledger_sequence ?? 1,
    ledger_migrated: true,
    is_archived: Boolean(partial.is_archived),
  };
}

describe('Bhisez Hardware Workbook Parity Tests', () => {
  it('computes Indian Financial Year label (Apr-Mar boundary)', () => {
    assert.equal(getIndianFinancialYearLabel('2026-12-07'), 'FY 2026-27');
    assert.equal(getIndianFinancialYearLabel('2026-04-01'), 'FY 2026-27');
    assert.equal(getIndianFinancialYearLabel('2027-03-31'), 'FY 2026-27');
    assert.equal(getIndianFinancialYearLabel('2026-03-31'), 'FY 2025-26');
  });

  it('round-trips rule-safe Brand + Rack/Bin serialization', () => {
    assert.equal(composeBrandAndRack('Hettich', 'A1'), 'Hettich [Rack: A1]');
    assert.equal(composeBrandAndRack('', 'B2'), 'Rack: B2');
    assert.equal(composeBrandAndRack('Ebco', ''), 'Ebco');
    assert.equal(composeBrandAndRack('', ''), undefined);

    assert.deepEqual(parseBrandAndRack('Hettich [Rack: A1]'), { brand: 'Hettich', rackBin: 'A1' });
    assert.deepEqual(parseBrandAndRack('Rack: B2'), { brand: '', rackBin: 'B2' });
    assert.deepEqual(parseBrandAndRack('Ebco'), { brand: 'Ebco', rackBin: '' });
  });

  it('round-trips rule-safe Issue Slip, Issued By, Received By, and Notes', () => {
    const encoded = formatHardwareActivityNotes({
      slipNo: 'S-001',
      issuedBy: 'Suresh',
      userNotes: 'Wardrobe door hinges batch',
    });
    assert.equal(encoded, '[Slip: S-001 | Issued by: Suresh] Wardrobe door hinges batch');
    assert.deepEqual(parseHardwareActivityMeta(encoded), {
      slipNo: 'S-001',
      issuedBy: 'Suresh',
      receivedBy: '',
      cleanNotes: 'Wardrobe door hinges batch',
    });

    const retEncoded = formatHardwareActivityNotes({
      receivedBy: 'Suresh',
      userNotes: 'Unused pieces returned intact',
    });
    assert.deepEqual(parseHardwareActivityMeta(retEncoded), {
      slipNo: '',
      issuedBy: '',
      receivedBy: 'Suresh',
      cleanNotes: 'Unused pieces returned intact',
    });

    // Legacy unformatted notes remain untouched
    assert.deepEqual(parseHardwareActivityMeta('Plain carpenter note'), {
      slipNo: '',
      issuedBy: '',
      receivedBy: '',
      cleanNotes: 'Plain carpenter note',
    });

    const nextSlip = suggestNextIssueSlipNo([
      { tx_type: 'ISSUE', notes: '[Slip: S-001 | Issued by: Suresh]' },
      { tx_type: 'ISSUE', notes: '[Slip: S-004 | Issued by: Suresh]' },
      { tx_type: 'RETURN', notes: '[Slip: S-099]' },
    ]);
    assert.equal(nextSlip, 'S-005');
  });

  it('matches exact Bhisez Hardware Tracker Excel example across all sheets', () => {
    // Recreate exact ledger for HNG-001: Opening 200 @ 38, Purchase 100 @ 40, Purchase 50 @ 44, Issue 12, Return 2
    const hngLedger: HardwareLedgerTransaction[] = [
      {
        id: 'tx_open_hng',
        item_id: 'HNG-001',
        item_code: 'HNG-001',
        item_name: 'Soft-close hinge 35mm',
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: '2026-11-01',
        quantity: 200,
        signed_quantity: 200,
        unit_cost: 38,
        total_cost_excl_gst: 7600,
        stock_before: 0,
        stock_after: 200,
        avg_cost_before: 0,
        avg_cost_after: 38,
        stock_value_before: 0,
        stock_value_after: 7600,
        created_at: '2026-11-01T09:00:00.000Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'super_admin',
      },
      {
        id: 'tx_pur_1',
        item_id: 'HNG-001',
        item_code: 'HNG-001',
        item_name: 'Soft-close hinge 35mm',
        tx_type: 'PURCHASE',
        ledger_sequence: 2,
        transaction_date: '2026-11-20',
        invoice_no: 'SH/2231',
        supplier_name: 'Sharma Hardware',
        quantity: 100,
        signed_quantity: 100,
        unit_cost: 40,
        total_cost_excl_gst: 4000,
        gst_percent: 18,
        gst_amount: 720,
        total_incl_gst: 4720,
        stock_before: 200,
        stock_after: 300,
        avg_cost_before: 38,
        avg_cost_after: 38.6667,
        stock_value_before: 7600,
        stock_value_after: 11600,
        created_at: '2026-11-20T10:00:00.000Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'super_admin',
      },
      {
        id: 'tx_pur_2',
        item_id: 'HNG-001',
        item_code: 'HNG-001',
        item_name: 'Soft-close hinge 35mm',
        tx_type: 'PURCHASE',
        ledger_sequence: 3,
        transaction_date: '2026-12-01',
        invoice_no: 'SH/2290',
        supplier_name: 'Sharma Hardware',
        quantity: 50,
        signed_quantity: 50,
        unit_cost: 44,
        total_cost_excl_gst: 2200,
        gst_percent: 18,
        gst_amount: 396,
        total_incl_gst: 2596,
        stock_before: 300,
        stock_after: 350,
        avg_cost_before: 38.6667,
        avg_cost_after: 39.4286,
        stock_value_before: 11600,
        stock_value_after: 13800,
        created_at: '2026-12-01T10:00:00.000Z',
        created_by: 'u1',
        created_by_name: 'Admin',
        created_by_role: 'super_admin',
      },
      {
        id: 'tx_iss_1',
        item_id: 'HNG-001',
        item_code: 'HNG-001',
        item_name: 'Soft-close hinge 35mm',
        tx_type: 'ISSUE',
        ledger_sequence: 4,
        transaction_date: '2026-11-25',
        job_id: 'job_j112',
        job_number: 'J-112',
        staff_name: 'Ramesh',
        notes: '[Slip: S-001 | Issued by: Suresh]',
        quantity: 12,
        signed_quantity: -12,
        unit_cost: 39.4286,
        total_cost_excl_gst: 473.14,
        stock_before: 350,
        stock_after: 338,
        avg_cost_before: 39.4286,
        avg_cost_after: 39.4286,
        stock_value_before: 13800,
        stock_value_after: 13326.86,
        created_at: '2026-11-25T11:00:00.000Z',
        created_by: 'u1',
        created_by_name: 'Suresh',
        created_by_role: 'super_admin',
      },
      {
        id: 'tx_ret_1',
        item_id: 'HNG-001',
        item_code: 'HNG-001',
        item_name: 'Soft-close hinge 35mm',
        tx_type: 'RETURN',
        ledger_sequence: 5,
        transaction_date: '2026-11-28',
        job_id: 'job_j112',
        job_number: 'J-112',
        original_issue_tx_id: 'tx_iss_1',
        staff_name: 'Ramesh',
        reason: 'Excess issued to shop floor',
        notes: '[Received by: Suresh]',
        quantity: 2,
        signed_quantity: 2,
        unit_cost: 39.4286,
        total_cost_excl_gst: 78.86,
        stock_before: 338,
        stock_after: 340,
        avg_cost_before: 39.4286,
        avg_cost_after: 39.4286,
        stock_value_before: 13326.86,
        stock_value_after: 13405.71,
        created_at: '2026-11-28T11:00:00.000Z',
        created_by: 'u1',
        created_by_name: 'Suresh',
        created_by_role: 'super_admin',
      },
    ];

    const replayed = replayItemLedger(hngLedger, 0);
    assert.equal(replayed.available_stock, 340);
    assert.equal(Number(replayed.avg_unit_cost.toFixed(2)), 39.43);
    assert.equal(replayed.stock_value, 13405.72);

    const items: HardwareItemV2[] = [
      makeItem({
        id: 'HNG-001',
        item_code: 'HNG-001',
        name: 'Soft-close hinge 35mm',
        brand: composeBrandAndRack('Hettich', 'A1'),
        low_threshold: 100,
        available_stock: replayed.available_stock,
        avg_unit_cost: replayed.avg_unit_cost,
        unit_cost: replayed.avg_unit_cost,
        stock_value: replayed.stock_value,
        latest_unit_cost: replayed.latest_unit_cost,
        previous_purchase_rate: replayed.previous_purchase_rate,
        first_purchase_rate: replayed.first_purchase_rate,
        latest_purchase_date: replayed.latest_purchase_date,
        purchase_count: replayed.purchase_count,
        opening_qty: replayed.opening_qty,
        purchased_qty: replayed.purchased_qty,
        issued_qty: replayed.issued_qty,
        returned_qty: replayed.returned_qty,
      }),
      makeItem({
        id: 'CHN-001',
        item_code: 'CHN-001',
        name: 'Drawer channel 18 inch',
        brand: composeBrandAndRack('', 'B1'),
        unit: 'sets',
        low_threshold: 40,
        available_stock: 60,
        avg_unit_cost: 185,
        unit_cost: 185,
        stock_value: 11100,
        opening_qty: 60,
      }),
      makeItem({
        id: 'SCR-001',
        item_code: 'SCR-001',
        name: 'Wood screw 1.5 inch (box of 100)',
        brand: composeBrandAndRack('', 'C2'),
        unit: 'boxes',
        low_threshold: 10,
        available_stock: 25,
        avg_unit_cost: 90,
        unit_cost: 90,
        stock_value: 2250,
        opening_qty: 25,
      }),
      makeItem({
        id: 'HDL-001',
        item_code: 'HDL-001',
        name: 'Brass handle 128mm',
        brand: composeBrandAndRack('', 'D1'),
        unit: 'pcs',
        low_threshold: 30,
        available_stock: 80,
        avg_unit_cost: 65,
        unit_cost: 65,
        stock_value: 5200,
        opening_qty: 80,
      }),
      makeItem({
        id: 'LCK-001',
        item_code: 'LCK-001',
        name: 'Cabinet lock',
        brand: composeBrandAndRack('', 'D3'),
        unit: 'pcs',
        low_threshold: 20,
        available_stock: 40,
        avg_unit_cost: 55,
        unit_cost: 55,
        stock_value: 2200,
        opening_qty: 40,
      }),
    ];

    const jobs: HardwareJob[] = [
      {
        id: 'job_j112',
        job_number: 'J-112',
        order_id: 'ord_1',
        order_line_id: 'line_1',
        article_no: 'ART-112',
        product_name: 'Wardrobe 6 ft',
        customer_name: 'Mehta',
        selling_price: 65000,
        selling_price_source: 'order_total_amount',
        issued_qty_total: 12,
        returned_qty_total: 2,
        net_qty_total: 10,
        issued_cost_total: 473.14,
        returned_cost_total: 78.86,
        net_hardware_cost: 394.29,
        status: 'Active',
        created_at: '2026-11-22T09:00:00.000Z',
        created_by: 'u1',
        updated_at: '2026-11-28T11:00:00.000Z',
        updated_by: 'u1',
      },
    ];

    // 1. Items Workbook Metrics
    const metricsMap = computeItemWorkbookMetrics(items, hngLedger);
    const hngMetrics = metricsMap.get('HNG-001')!;
    assert.equal(hngMetrics.rack_bin, 'A1');
    assert.equal(hngMetrics.brand_clean, 'Hettich');
    assert.equal(hngMetrics.opening_qty, 200);
    assert.equal(hngMetrics.opening_rate, 38);
    assert.equal(hngMetrics.purchased_qty, 150);
    assert.equal(hngMetrics.issued_qty, 12);
    assert.equal(hngMetrics.returned_qty, 2);
    assert.equal(hngMetrics.current_stock, 340);
    assert.equal(hngMetrics.stock_value, 13405.72);
    assert.equal(hngMetrics.lowest_rate_paid, 40);
    assert.equal(hngMetrics.highest_rate_paid, 44);
    assert.equal(hngMetrics.status, 'ADEQUATE');

    // 2. Purchases Rate Changes
    const purDeltas = computePurchaseLedgerRateChanges(hngLedger);
    assert.equal(purDeltas.get('tx_pur_1')?.diff_inr, null);
    assert.equal(purDeltas.get('tx_pur_1')?.diff_pct, null);
    assert.equal(purDeltas.get('tx_pur_2')?.previous_rate, 40);
    assert.equal(purDeltas.get('tx_pur_2')?.diff_inr, 4);
    assert.equal(purDeltas.get('tx_pur_2')?.diff_pct, 10);

    // 3. Price Trend Matrix
    const trendRows = computeAllExcelPriceTrendRows(items, hngLedger);
    const hngTrend = trendRows.find((r) => r.item_id === 'HNG-001')!;
    assert.equal(hngTrend.first_known_rate, 38);
    assert.equal(hngTrend.previous_purchase_rate, 40);
    assert.equal(hngTrend.latest_unit_cost, 44);
    assert.equal(hngTrend.latest_purchase_date, '2026-12-01');
    assert.equal(hngTrend.change_vs_previous_inr, 4);
    assert.equal(hngTrend.pct_change_vs_previous, 10);
    assert.equal(hngTrend.change_vs_first_known_inr, 6);
    assert.equal(Number((hngTrend.pct_change_vs_first_known ?? 0).toFixed(1)), 15.8);
    assert.equal(hngTrend.trend, 'UP');
    assert.equal(Number((hngTrend.latest_minus_avg_cost ?? 0).toFixed(2)), 4.57);

    // 4. Jobs Summary
    const jobSummaries = computeAllJobsWorkbookSummaries(jobs, hngLedger, items);
    assert.equal(jobSummaries.rows[0].cost_at_latest_rates, 440);
    assert.equal(jobSummaries.rows[0].extra_cost_vs_recorded, 45.71);
    assert.equal(Number(jobSummaries.rows[0].extra_cost_pct_of_selling_price.toFixed(2)), 0.07);
    assert.equal(jobSummaries.totals.overall_price_increase_pct, 0.07);

    // 5. Issues Check Validation
    const itemById = new Map(items.map((i) => [i.id, i]));
    const jobById = new Map(jobs.map((j) => [j.id, j]));
    assert.deepEqual(validateIssueRowCheck(hngLedger[3], itemById, jobById), {
      ok: true,
      label: 'OK',
      problems: [],
    });
    const brokenIssue: HardwareLedgerTransaction = { ...hngLedger[3], job_id: 'missing_job' };
    assert.equal(validateIssueRowCheck(brokenIssue, itemById, jobById).ok, false);
    assert.equal(validateIssueRowCheck(brokenIssue, itemById, jobById).label, 'PROBLEM');

    // 6. Start Here LIVE SUMMARY 10 KPIs
    const liveSummary = computeWorkbookLiveSummary(items, jobs, hngLedger);
    assert.deepEqual(liveSummary, {
      hardware_items_listed: 5,
      total_stock_value: 34155.72,
      items_to_reorder: 0,
      items_out_of_stock: 0,
      jobs_created: 1,
      net_hardware_cost_all_jobs: 394.29,
      issue_rows_with_problem: 0,
      items_latest_price_up: 1,
      avg_price_change_vs_previous_pct: 10,
      overall_price_increase_needed_pct: 0.07,
    });
  });
});
