/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CRMPayment,
  CRMQuotation,
  Customer,
  Order,
  Payment,
  User,
} from './src/types';
import {
  allocateQuotationGrandTotalAcrossItems,
  allocateQuotationGrandTotalAcrossOrders,
  buildOrderQuotationAccessSummary,
  getQuotationBreakdown,
  resolveOrderFinancialSummary,
} from './src/components/orderQuotationHelpers';
import {
  buildOrdersCSV,
  resolveOrderDetailsContext,
} from './src/components/orderHelpers';
import { enrichQuotationRecord } from './src/components/quotationHelpers';
import { calculateInvoicedDashboardFinancials } from './src/components/DashboardTab';

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ORD-26-12-007',
    parent_order_id: 'QT-26-12-007',
    quotation_ref: 'QT-26-12-007',
    article_no: '09/12/XX/1123',
    customer_id: 'cust_suchita',
    category: 'Dining Tables',
    sub_category: 'Folding Chair',
    size: 'Custom',
    custom_size: 'Custom',
    finish: 'Natural Teak Polish',
    design_type: 'Custom',
    material: 'Solid Teak Wood(Sagwan)',
    color_shade: 'Natural Teak',
    no_of_units: 1,
    carpenter_id: '',
    current_status: 'Pending',
    wood_schedule_status: 'Pending',
    is_delayed: false,
    priority: 'normal',
    order_date: '2026-12-09',
    delivery_date: '2027-01-08',
    portal_token: 'tok',
    portal_token_expires: '2027-01-08T00:00:00.000Z',
    qr_token: 'https://example.com/ord',
    created_at: '2026-12-09T10:00:00.000Z',
    created_by: 'admin',
    images: [],
    total_amount: 11000, // Stale pre-discount amount stored on Order
    advance_paid: 5000,
    ...overrides,
  };
}

function makeInvoicedQuotation(overrides: Partial<CRMQuotation> = {}): CRMQuotation {
  return {
    id: 'QT-26-12-007',
    customer_id: 'cust_suchita',
    customer_name: 'Suchita Chindrakar',
    items: [
      {
        id: 'item_chair_1',
        furnitureItem: 'Folding Chair',
        quantity: 1,
        material: 'Solid Teak Wood(Sagwan)',
        dimensions: 'Custom',
        unitPrice: 11000,
        discount: 0,
        gst: 0,
        totalAmount: 11000, // Pre-discount line item amount
      },
    ],
    subtotal: 11000,
    transportation_charges: 0,
    discount: 1000,
    gst: 0,
    gstAmount: 0,
    totalAmount: 10000, // Authoritative discounted Grand Total
    validUntil: '2027-01-08',
    paymentTerms: '50% Advance',
    deliveryTerms: '30 Days',
    status: 'INVOICED',
    created_at: '2026-12-09T09:00:00.000Z',
    created_by: 'Administrator',
    received_amount: 5000,
    ...overrides,
  };
}

describe('Payments Ledger & Related Displays — Invoiced Quotation Single Source of Truth', () => {
  it('uses Invoiced Quotation Grand Total (₹10,000) instead of stale Order/Payment pre-discount ₹11,000 across all summaries', () => {
    const order = makeOrder({ total_amount: 11000, advance_paid: 5000 });
    const quote = makeInvoicedQuotation({
      subtotal: 11000,
      discount: 1000,
      totalAmount: 10000,
      received_amount: 5000,
    });
    const stalePayment: Payment = {
      id: 'pay_ORD-26-12-007',
      order_id: 'ORD-26-12-007',
      total_amount: 11000, // Stale pre-discount total in legacy payment doc
      advance_paid: 5000,
      balance_due: 6000, // Stale balance
      payment_date: '2026-12-09',
      payment_mode: 'upi',
      notes: 'Advance payment for Quotation Invoice QT-26-12-007 - Folding Chair',
      created_by: 'admin',
      created_at: '2026-12-09T10:00:00.000Z',
    };
    const crmPayments: CRMPayment[] = [
      {
        id: 'pay_QT-26-12-007',
        customer_id: 'cust_suchita',
        order_id: 'QT-26-12-007',
        total_amount: 10000,
        advance_paid: 5000,
        balance_due: 5000,
        pending_amount: 5000,
        payment_method: 'UPI',
        payment_date: '2026-12-09',
      },
    ];
    const customers: Customer[] = [
      {
        id: 'cust_suchita',
        name: 'Suchita Chindrakar',
        phone: '9821222045',
        address: 'Mumbai',
        whatsapp_opt_in: true,
        created_at: '2026-12-01T00:00:00.000Z',
        created_by: 'admin',
      },
    ];
    const users: User[] = [
      {
        id: 'admin',
        name: 'Administrator',
        email: 'admin@example.com',
        role: 'admin',
        initials: 'AD',
        status: 'ACTIVE',
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ];

    // 1. Unified resolver (used by Payments Ledger, Workshop Bill, OrdersTab row, CustomersTab, CRMTab)
    const fin = resolveOrderFinancialSummary({
      order,
      allOrders: [order],
      crmQuotations: [quote],
      payments: [stalePayment],
      crmPayments,
    });
    assert.equal(fin.isInvoicedQuotation, true);
    assert.equal(fin.totalAmount, 10000);
    assert.equal(fin.advancePaid, 5000);
    assert.equal(fin.balanceDue, 5000);
    assert.equal(fin.paymentStatus, 'Partial');
    assert.equal(fin.breakdown?.subtotal, 11000);
    assert.equal(fin.breakdown?.discount, 1000);
    assert.equal(fin.breakdown?.grandTotal, 10000);

    // 2. OrderQuotationAccess Invoice summary
    const accessSummary = buildOrderQuotationAccessSummary(quote, order, [order], crmPayments, [stalePayment]);
    assert.equal(accessSummary.invoiceAmount, 10000);
    assert.equal(accessSummary.receivedAmount, 5000);
    assert.equal(accessSummary.balanceAmount, 5000);
    assert.equal(accessSummary.paymentStatus, 'Partial');

    // 3. OrderDetailsPanel context
    const ctx = resolveOrderDetailsContext(
      order,
      [order],
      customers,
      [],
      [quote],
      [stalePayment],
      users,
      [],
      crmPayments
    );
    assert.equal(ctx.quoteTotal, 10000);
    assert.equal(ctx.advancePaid, 5000);
    assert.equal(ctx.balanceDue, 5000);
    assert.equal(ctx.paymentStatus, 'Partial');

    // 4. Orders CSV Export
    const csv = buildOrdersCSV([order], customers, [], users, [stalePayment], [quote], crmPayments, [order]);
    const csvLine = csv.split('\n')[1];
    assert.ok(csvLine.endsWith(',10000,5000,5000'), `Expected CSV totals 10000,5000,5000, got ${csvLine}`);

    // 5. CRM Quotation enrichment
    const enriched = enrichQuotationRecord(quote, [], customers, [order], [stalePayment], crmPayments);
    assert.equal(enriched.totalAmount, 10000);
    assert.equal(enriched.receivedAmount, 5000);
    assert.equal(enriched.balanceAmount, 5000);

    // 6. Dashboard Financial Summary
    const dash = calculateInvoicedDashboardFinancials({
      crmQuotations: [quote],
      orders: [order],
      payments: [stalePayment],
      crmPayments,
      startMs: null,
      endMs: null,
    });
    assert.equal(dash.totalBusiness, 10000);
    assert.equal(dash.moneyReceived, 5000);
    assert.equal(dash.moneyDue, 5000);
  });

  it('preserves actual recorded payments (e.g. ₹5,500 or multiple installments) without rewriting them when quote changes', () => {
    const order = makeOrder();
    const recordedPayment1: Payment = {
      id: 'pay_ORD-26-12-007',
      order_id: 'ORD-26-12-007',
      total_amount: 11000,
      advance_paid: 5500, // Actual recorded transaction
      balance_due: 5500,
      payment_date: '2026-12-09',
      payment_mode: 'upi',
      notes: 'First payment',
      created_by: 'admin',
      created_at: '2026-12-09T10:00:00.000Z',
    };

    const editedQuote = makeInvoicedQuotation({
      subtotal: 11000,
      discount: 1000,
      totalAmount: 10000,
      received_amount: 5000, // Quotation field still says 5000 while order ledger recorded 5500
    });

    const afterQuoteEdit = resolveOrderFinancialSummary({
      order,
      allOrders: [order],
      crmQuotations: [editedQuote],
      payments: [recordedPayment1],
      crmPayments: [],
    });

    // Historical transaction ₹5,500 must be preserved & reflected; balance = 10,000 - 5,500 = 4,500
    assert.equal(afterQuoteEdit.totalAmount, 10000);
    assert.equal(afterQuoteEdit.advancePaid, 5500);
    assert.equal(afterQuoteEdit.balanceDue, 4500);
    assert.equal(afterQuoteEdit.orderPayments.length, 1);
    assert.equal(afterQuoteEdit.orderPayments[0].advance_paid, 5500);

    // Log a subsequent payment of ₹4,500 without touching the first transaction
    const recordedPayment2: Payment = {
      id: 'pay_ORD-26-12-007_sub_2',
      order_id: 'ORD-26-12-007',
      total_amount: 10000,
      advance_paid: 4500,
      balance_due: 0,
      payment_date: '2026-12-10',
      payment_mode: 'cash',
      notes: 'Final balance payment',
      created_by: 'admin',
      created_at: '2026-12-10T11:00:00.000Z',
    };

    const afterSecondPay = resolveOrderFinancialSummary({
      order,
      allOrders: [order],
      crmQuotations: [editedQuote],
      payments: [recordedPayment1, recordedPayment2],
      crmPayments: [],
    });

    assert.equal(afterSecondPay.totalAmount, 10000);
    assert.equal(afterSecondPay.advancePaid, 10000);
    assert.equal(afterSecondPay.balanceDue, 0);
    assert.equal(afterSecondPay.paymentStatus, 'Paid');
    assert.equal(afterSecondPay.orderPayments.length, 2);

    const dashAfterSecond = calculateInvoicedDashboardFinancials({
      crmQuotations: [editedQuote],
      orders: [order],
      payments: [recordedPayment1, recordedPayment2],
      crmPayments: [],
      startMs: null,
      endMs: null,
    });
    assert.equal(dashAfterSecond.totalBusiness, 10000);
    assert.equal(dashAfterSecond.moneyReceived, 10000);
    assert.equal(dashAfterSecond.moneyDue, 0);
  });

  it('allocates GST, transport, and discount Grand Total cleanly across multi-item quotations & sibling orders', () => {
    const multiQuote: CRMQuotation = makeInvoicedQuotation({
      id: 'QT-26-12-020',
      items: [
        {
          id: 'it_1',
          furnitureItem: 'Sofa',
          quantity: 1,
          material: 'Teak',
          dimensions: '6x3',
          unitPrice: 20000,
          discount: 0,
          gst: 18,
          totalAmount: 20000,
        },
        {
          id: 'it_2',
          furnitureItem: 'Coffee Table',
          quantity: 1,
          material: 'Teak',
          dimensions: '3x2',
          unitPrice: 10000,
          discount: 0,
          gst: 18,
          totalAmount: 10000,
        },
      ],
      subtotal: 30000,
      transportation_charges: 1000,
      discount: 2000,
      gst: 18,
      gstAmount: 5220, // Math.round((30000 + 1000 - 2000) * 0.18)
      totalAmount: 34220,
      received_amount: 10000,
    });

    const itemAlloc = allocateQuotationGrandTotalAcrossItems(multiQuote);
    assert.equal(itemAlloc.length, 2);
    assert.equal(itemAlloc[0] + itemAlloc[1], 34220);

    const ord1 = makeOrder({
      id: 'ORD-26-12-020-1',
      parent_order_id: 'QT-26-12-020',
      quotation_ref: 'QT-26-12-020',
      quotation_item_id: 'it_1',
      sub_category: 'Sofa',
      total_amount: 20000,
    });
    const ord2 = makeOrder({
      id: 'ORD-26-12-020-2',
      parent_order_id: 'QT-26-12-020',
      quotation_ref: 'QT-26-12-020',
      quotation_item_id: 'it_2',
      sub_category: 'Coffee Table',
      total_amount: 10000,
    });

    const orderAlloc = allocateQuotationGrandTotalAcrossOrders(multiQuote, [ord1, ord2]);
    assert.equal((orderAlloc.get(ord1.id) || 0) + (orderAlloc.get(ord2.id) || 0), 34220);

    const breakdown = getQuotationBreakdown(multiQuote);
    assert.equal(breakdown.grandTotal, 34220);
    assert.equal(breakdown.discount, 2000);
    assert.equal(breakdown.gstAmount, 5220);
  });

  it('retains existing fallback behavior when no linked Invoiced Quotation exists', () => {
    const directOrder = makeOrder({
      id: 'ORD-DIRECT-1',
      parent_order_id: undefined,
      quotation_ref: undefined,
      special_notes: 'Direct walk-in workshop order',
      total_amount: 25000,
      advance_paid: 10000,
    });
    const directPayment: Payment = {
      id: 'pay_ORD-DIRECT-1',
      order_id: 'ORD-DIRECT-1',
      total_amount: 25000,
      advance_paid: 12000,
      balance_due: 13000,
      payment_date: '2026-12-09',
      payment_mode: 'cash',
      created_by: 'admin',
      created_at: '2026-12-09T12:00:00.000Z',
    };

    const fin = resolveOrderFinancialSummary({
      order: directOrder,
      allOrders: [directOrder],
      crmQuotations: [],
      payments: [directPayment],
      crmPayments: [],
    });

    assert.equal(fin.isInvoicedQuotation, false);
    assert.equal(fin.source, 'payment_record');
    assert.equal(fin.totalAmount, 25000);
    assert.equal(fin.advancePaid, 12000);
    assert.equal(fin.balanceDue, 13000);

    // Without payment record, falls back to order fields
    const finOrderOnly = resolveOrderFinancialSummary({
      order: directOrder,
      allOrders: [directOrder],
      crmQuotations: [],
      payments: [],
      crmPayments: [],
    });
    assert.equal(finOrderOnly.source, 'order_record');
    assert.equal(finOrderOnly.totalAmount, 25000);
    assert.equal(finOrderOnly.advancePaid, 10000);
    assert.equal(finOrderOnly.balanceDue, 15000);
  });
});
