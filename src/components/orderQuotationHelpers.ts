/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CRMPayment, CRMQuotation, Order, Payment, User } from '../types';
import { isUserAuthorized } from '../permissions';
import { formatToDDMMYYYY } from '../utils';
import {
  getLinkedOrdersForQuotation,
  getQuotationValidityInfo,
  parseQuotationDateMs,
  QuotationValidityInfo,
} from './quotationHelpers';

export type InvoicePaymentStatus = 'Paid' | 'Partial' | 'Due';

export interface QuotationFinancialBreakdown {
  subtotal: number;
  transportationCharges: number;
  discount: number;
  gstPercent: number;
  gstAmount: number;
  grandTotal: number;
  receivedAmount: number;
  hasExplicitDiscount: boolean;
}

export interface OrderFinancialSummary {
  totalAmount: number;
  advancePaid: number;
  balanceDue: number;
  overpaidAmount: number;
  paymentStatus: 'Paid' | 'Partial' | 'Unpaid';
  source: 'invoiced_quotation' | 'payment_record' | 'order_record';
  linkedQuotation?: CRMQuotation;
  invoicedQuotation?: CRMQuotation;
  isInvoicedQuotation: boolean;
  breakdown?: QuotationFinancialBreakdown;
  siblingOrders: Order[];
  orderPayments: Payment[];
}

export interface LinkedPaymentEntry {
  id: string;
  source: 'crm' | 'order';
  amount: number;
  totalAmount: number;
  balanceDue: number;
  date: string;
  method: string;
  reference: string;
}

export interface OrderQuotationAccessSummary {
  quotation: CRMQuotation;
  quotationId: string;
  displayRefId: string;
  /** Exact CRM quotation status preserved from `CRMQuotation.status` (never overridden by payment status) */
  quotationStatus: string;
  rawStatus: string;
  quotationAmount: number;
  creationDate: string;
  validityDate: string;
  validityInfo: QuotationValidityInfo;
  itemsCount: number;

  // Linked Invoice details (populated only when an invoice exists on the CRM quotation / linked payments)
  isInvoiceGenerated: boolean;
  invoiceRef: string;
  invoiceNoLabel: string | null;
  invoiceAmount: number;
  receivedAmount: number;
  balanceAmount: number;
  invoiceDate: string;
  paymentStatus: InvoicePaymentStatus | null;
  linkedOrders: Order[];
  linkedPayments: LinkedPaymentEntry[];
}

/**
 * Only roles with CRM access (`super_admin`, `admin`, `manager`, or explicit `crm` grant)
 * are permitted to inspect quotation and invoice financial figures and CRM documents.
 * Workshop artisans (carpenter, polish_person, qc_staff, cnc_*, wood_tab_manager) must never
 * see admin/manager-restricted financial amounts.
 */
export function canUserViewOrderFinancials(user?: User | null): boolean {
  return isUserAuthorized(user, 'crm');
}

function isSoftDeletedQuotation(q: CRMQuotation | null | undefined): boolean {
  if (!q) return true;
  const anyQ = q as unknown as Record<string, unknown>;
  if (
    anyQ.deleted === true ||
    anyQ.isDeleted === true ||
    anyQ.is_deleted === true ||
    Boolean(anyQ.deletedAt) ||
    Boolean(anyQ.deleted_at) ||
    anyQ.isActive === false ||
    anyQ.is_active === false
  ) {
    return true;
  }
  const upperStatus = String(q.status || '').trim().toUpperCase();
  return upperStatus === 'DELETED' || upperStatus === 'VOID' || upperStatus === 'CANCELLED';
}

function deriveQuotationIdsFromOrderId(orderId?: string): string[] {
  const clean = (orderId || '').trim();
  if (!clean) return [];
  const upper = clean.toUpperCase();
  if (!upper.startsWith('ORD')) return [];

  const qtDirect = `QT${clean.slice(3)}`;
  const candidates = [qtDirect];

  // Multi-item quotation orders use `${quoteId.replace('QT', 'ORD')}-${idx + 1}` or `-${itemId}`
  const lastDash = qtDirect.lastIndexOf('-');
  if (lastDash > 3) {
    const suffix = qtDirect.slice(lastDash + 1);
    const prefix = qtDirect.slice(0, lastDash);
    if (/^\d+$/.test(suffix) || /^item_/i.test(suffix)) {
      candidates.push(prefix);
    }
    const qtPatternMatch = qtDirect.match(/^(QT-\d{2,4}-\d{2}-\d+)/i);
    if (qtPatternMatch && qtPatternMatch[1]) {
      candidates.push(qtPatternMatch[1]);
    }
  }

  return Array.from(new Set(candidates));
}

function extractQuotationTokensFromNotes(notes?: string): string[] {
  if (!notes) return [];
  const matches = notes.match(/\bQT-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/gi);
  if (!matches) return [];
  return Array.from(new Set(matches.map((m) => m.trim())));
}

/**
 * Extracts unique document reference IDs from an Order strictly via document references
 * (`quotation_ref`, `parent_order_id`, deterministic `ORD`->`QT` IDs, sibling parent orders,
 * and explicit `QT-...` reference tokens in `special_notes`).
 * NEVER uses customer name or phone number for matching.
 */
export function extractUniqueQuotationRefsFromOrder(
  order: Order,
  allOrders: Order[] = []
): string[] {
  if (!order) return [];

  const refs: string[] = [];
  const seenUpper = new Set<string>();

  const pushRef = (val?: string | null) => {
    const trimmed = (val || '').trim();
    if (!trimmed) return;
    const upper = trimmed.toUpperCase();
    if (!seenUpper.has(upper)) {
      seenUpper.add(upper);
      refs.push(trimmed);
    }
  };

  pushRef(order.quotation_ref);
  pushRef(order.parent_order_id);

  // If parent_order_id points to a parent/sibling Order, inherit its unique quotation_ref
  if (order.parent_order_id && Array.isArray(allOrders) && allOrders.length > 0) {
    const parentTarget = order.parent_order_id.trim();
    for (const candidate of allOrders) {
      if (!candidate) continue;
      if (
        candidate.id === parentTarget ||
        (candidate.parent_order_id && candidate.parent_order_id.trim() === parentTarget)
      ) {
        pushRef(candidate.quotation_ref);
      }
    }
  }

  for (const derived of deriveQuotationIdsFromOrderId(order.id)) {
    pushRef(derived);
  }

  for (const token of extractQuotationTokensFromNotes(order.special_notes)) {
    pushRef(token);
  }

  return refs;
}

/**
 * Finds all matching CRMQuotation records for a production Order using unique document references only.
 * Preserves multiple linked quotations in priority order without creating or overwriting records.
 */
export function findLinkedQuotationsForOrder(
  order: Order,
  crmQuotations: CRMQuotation[] = [],
  allOrders: Order[] = []
): CRMQuotation[] {
  if (!order || !Array.isArray(crmQuotations) || crmQuotations.length === 0) return [];

  const candidateRefs = extractUniqueQuotationRefsFromOrder(order, allOrders);
  const candidateRefUpperSet = new Set(candidateRefs.map((r) => r.toUpperCase()));

  const directRef = (order.quotation_ref || '').trim().toUpperCase();
  const parentRef = (order.parent_order_id || '').trim().toUpperCase();
  const derivedOrderUpperSet = new Set(
    deriveQuotationIdsFromOrderId(order.id).map((id) => id.toUpperCase())
  );

  const matched: Array<{ quote: CRMQuotation; score: number }> = [];
  const seenIds = new Set<string>();

  for (const quote of crmQuotations) {
    if (isSoftDeletedQuotation(quote)) continue;
    const qId = (quote.id || '').trim();
    if (!qId) continue;
    const qIdUpper = qId.toUpperCase();
    if (seenIds.has(qIdUpper)) continue;

    let score = 0;

    if (directRef && qIdUpper === directRef) {
      score = 100;
    } else if (parentRef && qIdUpper === parentRef) {
      score = 90;
    } else if (derivedOrderUpperSet.has(qIdUpper)) {
      score = 80;
    } else if (candidateRefUpperSet.has(qIdUpper)) {
      score = 70;
    } else {
      const quoteLinkedOrders = getLinkedOrdersForQuotation(quote, [order]);
      if (quoteLinkedOrders.some((o) => o.id === order.id)) {
        score = 60;
      }
    }

    if (score > 0) {
      seenIds.add(qIdUpper);
      matched.push({ quote, score });
    }
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return parseQuotationDateMs(b.quote.created_at) - parseQuotationDateMs(a.quote.created_at);
  });

  return matched.map((m) => m.quote);
}

/**
 * Maps CRMQuotation.status directly to CRM Quotations Management display semantics
 * without ever deriving/overriding it from payment status or validity dates.
 */
export function getExactCRMQuotationStatusLabel(quote: CRMQuotation): string {
  const raw = String(quote.status || '').trim();
  if (!raw) return 'Draft';
  const upper = raw.toUpperCase();

  if (upper === 'INVOICED') return 'Invoiced';
  if (upper === 'APPROVED') return 'Approved';
  if (upper === 'SENT') return 'Sent';
  if (upper === 'DRAFT') return 'Draft';
  if (upper === 'REJECTED') return 'Rejected';
  if (upper === 'EXPIRED') return 'Expired';
  return raw;
}

export function buildOrderQuotationAccessSummary(
  quotation: CRMQuotation,
  order: Order,
  allOrders: Order[] = [],
  crmPayments: CRMPayment[] = [],
  payments: Payment[] = [],
  nowDate: Date = new Date()
): OrderQuotationAccessSummary {
  const qId = (quotation.id || '').trim();
  const displayRefId = qId.toUpperCase().startsWith('QT-') ? qId : `QT-${qId}`;

  const linkedOrders = getLinkedOrdersForQuotation(
    quotation,
    allOrders.length > 0 ? allOrders : [order]
  );
  const linkedOrderIdSet = new Set<string>([order.id, ...linkedOrders.map((o) => o.id)]);

  // Collect all unique CRM & Order payment records linked via quotation ID or linked order IDs
  const linkedPayments: LinkedPaymentEntry[] = [];
  const seenPaymentKeys = new Set<string>();

  for (const cp of crmPayments || []) {
    if (!cp) continue;
    const cpOrderId = (cp.order_id || '').trim();
    const matchesQuote =
      cp.id === `pay_${qId}` ||
      cpOrderId === qId ||
      (cpOrderId !== '' && linkedOrderIdSet.has(cpOrderId));
    if (!matchesQuote) continue;

    const key = `crm:${cp.id}`;
    if (seenPaymentKeys.has(key)) continue;
    seenPaymentKeys.add(key);

    linkedPayments.push({
      id: cp.id,
      source: 'crm',
      amount: Math.max(0, Number(cp.advance_paid) || 0),
      totalAmount: Math.max(0, Number(cp.total_amount) || 0),
      balanceDue: Math.max(0, Number(cp.balance_due) || 0),
      date: cp.payment_date || '',
      method: cp.payment_method || 'UPI',
      reference: cp.transaction_id || cp.order_id || qId,
    });
  }

  for (const p of payments || []) {
    if (!p) continue;
    const pOrderId = (p.order_id || '').trim();
    const matchesOrder = pOrderId === qId || (pOrderId !== '' && linkedOrderIdSet.has(pOrderId));
    if (!matchesOrder) continue;

    const key = `order:${p.id}`;
    if (seenPaymentKeys.has(key)) continue;
    seenPaymentKeys.add(key);

    const anyP = p as unknown as Record<string, unknown>;
    const amt = Math.max(0, Number(p.advance_paid) || Number(anyP.amount) || 0);
    const tot = Math.max(0, Number(p.total_amount) || 0);
    const bal =
      p.balance_due !== undefined
        ? Math.max(0, Number(p.balance_due))
        : Math.max(0, tot - amt);

    linkedPayments.push({
      id: p.id,
      source: 'order',
      amount: amt,
      totalAmount: tot,
      balanceDue: bal,
      date: p.payment_date || String(anyP.date || ''),
      method: p.payment_mode || 'cash',
      reference: p.order_id,
    });
  }

  const crmPaidSum = linkedPayments
    .filter((lp) => lp.source === 'crm')
    .reduce((sum, lp) => sum + lp.amount, 0);
  const orderPaidSum = linkedPayments
    .filter((lp) => lp.source === 'order')
    .reduce((sum, lp) => sum + lp.amount, 0);
  const quoteReceived = Math.max(
    0,
    Number(quotation.received_amount) ||
      Number((quotation as unknown as Record<string, unknown>).receivedAmount) ||
      0
  );

  const quotationAmount = getQuotationBreakdown(quotation).grandTotal;
  const receivedAmount = Math.max(quoteReceived, crmPaidSum, orderPaidSum);
  const balanceAmount = Math.max(0, quotationAmount - receivedAmount);

  const validityInfo = getQuotationValidityInfo(quotation, nowDate);
  const rawStatus = String(quotation.status || 'Draft').trim() || 'Draft';
  const rawUpperStatus = rawStatus.toUpperCase();
  const quotationStatus = getExactCRMQuotationStatusLabel(quotation);

  // Invoice exists in CRM when status is INVOICED/Invoiced, quotation received_amount > 0,
  // a CRM payment record is linked to the quotation, or an Approved quotation has recorded order payments.
  const hasCrmPaymentEntry = linkedPayments.some((lp) => lp.source === 'crm');
  const isInvoiceGenerated =
    rawUpperStatus === 'INVOICED' ||
    quoteReceived > 0 ||
    hasCrmPaymentEntry ||
    (rawUpperStatus === 'APPROVED' && orderPaidSum > 0);

  const paymentStatus: InvoicePaymentStatus | null = !isInvoiceGenerated
    ? null
    : quotationAmount > 0 && balanceAmount <= 0
    ? 'Paid'
    : receivedAmount > 0
    ? 'Partial'
    : 'Due';

  const latestPaymentDate =
    linkedPayments
      .map((lp) => lp.date)
      .filter(Boolean)
      .sort()
      .pop() || quotation.created_at;

  const hasExplicitDocNo =
    quotation.estimateNo !== undefined &&
    quotation.estimateNo !== null &&
    String(quotation.estimateNo).trim() !== '' &&
    !Number.isNaN(Number(quotation.estimateNo));

  return {
    quotation,
    quotationId: qId,
    displayRefId,
    quotationStatus,
    rawStatus,
    quotationAmount,
    creationDate: formatToDDMMYYYY(quotation.created_at) || '—',
    validityDate: formatToDDMMYYYY(quotation.validUntil) || '—',
    validityInfo,
    itemsCount: Array.isArray(quotation.items) ? quotation.items.length : 0,

    isInvoiceGenerated,
    invoiceRef: displayRefId,
    invoiceNoLabel: hasExplicitDocNo ? `No. ${quotation.estimateNo}` : null,
    invoiceAmount: quotationAmount,
    receivedAmount,
    balanceAmount,
    invoiceDate: isInvoiceGenerated ? formatToDDMMYYYY(latestPaymentDate) || '—' : '—',
    paymentStatus,
    linkedOrders,
    linkedPayments,
  };
}

export function isInvoicedQuotation(
  quote: CRMQuotation | null | undefined,
  crmPayments: CRMPayment[] = []
): boolean {
  if (!quote || isSoftDeletedQuotation(quote)) return false;
  const upperStatus = String(quote.status || '').trim().toUpperCase();
  if (upperStatus === 'INVOICED') return true;
  const rec = Math.max(
    0,
    Number(quote.received_amount) || Number((quote as unknown as Record<string, unknown>).receivedAmount) || 0
  );
  if (rec > 0) return true;
  const qId = (quote.id || '').trim();
  if (
    qId &&
    (crmPayments || []).some(
      (cp) => cp && (cp.id === `pay_${qId}` || cp.order_id === qId) && (Number(cp.advance_paid) || 0) > 0
    )
  ) {
    return true;
  }
  return false;
}

export function getQuotationBreakdown(quote: CRMQuotation): QuotationFinancialBreakdown {
  const items = Array.isArray(quote.items) ? quote.items : [];
  const itemsSubtotal = items.reduce(
    (sum, item) =>
      sum + Math.max(0, Number(item.unitPrice) || 0) * Math.max(1, Number(item.quantity) || 1),
    0
  );
  const subtotal =
    quote.subtotal !== undefined && quote.subtotal !== null
      ? Math.max(0, Number(quote.subtotal) || 0)
      : itemsSubtotal;
  const transportationCharges = Math.max(0, Number(quote.transportation_charges) || 0);
  const itemsDiscountSum = items.reduce((sum, item) => sum + Math.max(0, Number(item.discount) || 0), 0);
  const discount =
    quote.discount !== undefined && quote.discount !== null
      ? Math.max(0, Number(quote.discount) || 0)
      : itemsDiscountSum;
  const gstPercent = Math.max(0, Number(quote.gst) || 0);
  const taxableSubtotal = Math.max(0, subtotal + transportationCharges - discount);
  const gstAmount =
    quote.gstAmount !== undefined && quote.gstAmount !== null
      ? Math.max(0, Number(quote.gstAmount) || 0)
      : Math.round(taxableSubtotal * (gstPercent / 100));
  const grandTotal =
    quote.totalAmount !== undefined && quote.totalAmount !== null
      ? Math.max(0, Number(quote.totalAmount) || 0)
      : Math.max(0, taxableSubtotal + gstAmount);
  const receivedAmount = Math.max(
    0,
    Number(quote.received_amount) || Number((quote as unknown as Record<string, unknown>).receivedAmount) || 0
  );

  return {
    subtotal,
    transportationCharges,
    discount,
    gstPercent,
    gstAmount,
    grandTotal,
    receivedAmount,
    hasExplicitDiscount: discount > 0,
  };
}

/**
 * Allocates a quotation's authoritative Grand Total (`totalAmount`, including discount/GST/transport)
 * across its line items so the sum of item totals always equals `grandTotal` exactly.
 */
export function allocateQuotationGrandTotalAcrossItems(quotation: CRMQuotation): number[] {
  const items = Array.isArray(quotation.items) ? quotation.items : [];
  if (items.length === 0) return [];
  const { grandTotal } = getQuotationBreakdown(quotation);
  if (items.length === 1) return [grandTotal];

  const weights = items.map((item) => {
    const lineRaw =
      Number(item.totalAmount) ||
      Math.max(1, Number(item.quantity) || 1) * Math.max(0, Number(item.unitPrice) || 0);
    return Math.max(0, lineRaw);
  });
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  if (totalWeight <= 0) {
    const base = Math.floor(grandTotal / items.length);
    const rem = grandTotal - base * items.length;
    return items.map((_, idx) => base + (idx === 0 ? rem : 0));
  }

  const allocated = weights.map((w) => Math.round(grandTotal * (w / totalWeight)));
  const diff = grandTotal - allocated.reduce((s, v) => s + v, 0);
  if (diff !== 0) {
    const adjustIdx = allocated.length - 1;
    allocated[adjustIdx] = Math.max(0, allocated[adjustIdx] + diff);
  }
  return allocated;
}

/**
 * Allocates a quotation's authoritative Grand Total across its linked Order rows so the sum across
 * linked sibling orders strictly equals the quotation's saved Grand Total (never falling back to pre-discount line totals).
 */
export function allocateQuotationGrandTotalAcrossOrders(
  quotation: CRMQuotation,
  linkedOrders: Order[]
): Map<string, number> {
  const result = new Map<string, number>();
  if (!Array.isArray(linkedOrders) || linkedOrders.length === 0) return result;

  const { grandTotal } = getQuotationBreakdown(quotation);
  if (linkedOrders.length === 1) {
    result.set(linkedOrders[0].id, grandTotal);
    return result;
  }

  const items = Array.isArray(quotation.items) ? quotation.items : [];
  const itemAllocations = allocateQuotationGrandTotalAcrossItems(quotation);
  const matchedOrderIndices = new Map<number, number>();
  const usedItems = new Set<number>();

  linkedOrders.forEach((ord, ordIdx) => {
    const ordItemId = (ord.quotation_item_id || '').trim();
    let itemIdx = -1;
    if (ordItemId) {
      itemIdx = items.findIndex((it, i) => !usedItems.has(i) && it.id === ordItemId);
    }
    if (itemIdx < 0) {
      itemIdx = items.findIndex((it, i) => {
        if (usedItems.has(i)) return false;
        if (it.id && ord.id.endsWith(`-${it.id}`)) return true;
        if (ord.id.endsWith(`-${i + 1}`)) return true;
        return Boolean(ord.sub_category && it.furnitureItem && ord.sub_category === it.furnitureItem);
      });
    }
    if (itemIdx >= 0) {
      usedItems.add(itemIdx);
      matchedOrderIndices.set(ordIdx, itemAllocations[itemIdx]);
    }
  });

  if (matchedOrderIndices.size === linkedOrders.length) {
    linkedOrders.forEach((ord, idx) => {
      result.set(ord.id, matchedOrderIndices.get(idx) ?? 0);
    });
    return result;
  }

  // Fallback proportional split using stored order weights or equal split
  const weights = linkedOrders.map((ord, idx) => {
    if (matchedOrderIndices.has(idx)) return matchedOrderIndices.get(idx) || 0;
    return Math.max(0, Number(ord.total_amount) || 0);
  });
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  if (totalWeight <= 0) {
    const base = Math.floor(grandTotal / linkedOrders.length);
    let rem = grandTotal - base * linkedOrders.length;
    linkedOrders.forEach((ord, idx) => {
      const add = rem > 0 ? 1 : 0;
      if (rem > 0) rem--;
      result.set(ord.id, base + (idx === 0 && rem > 0 ? rem : 0) + add);
    });
    // Ensure exact sum
    const allocatedSum = Array.from(result.values()).reduce((s, v) => s + v, 0);
    if (allocatedSum !== grandTotal && linkedOrders[0]) {
      result.set(linkedOrders[0].id, Math.max(0, (result.get(linkedOrders[0].id) || 0) + (grandTotal - allocatedSum)));
    }
    return result;
  }

  const allocated = weights.map((w) => Math.round(grandTotal * (w / totalWeight)));
  const diff = grandTotal - allocated.reduce((s, v) => s + v, 0);
  if (diff !== 0 && allocated.length > 0) {
    allocated[allocated.length - 1] = Math.max(0, allocated[allocated.length - 1] + diff);
  }
  linkedOrders.forEach((ord, idx) => {
    result.set(ord.id, allocated[idx] ?? 0);
  });
  return result;
}

function getDeduplicatedPaymentsForOrder(orderId: string, payments: Payment[] = []): Payment[] {
  const seen = new Set<string>();
  const matched: Payment[] = [];
  for (const p of payments || []) {
    if (!p || p.order_id !== orderId) continue;
    const key = p.id || `${p.order_id}_${p.payment_date}_${p.advance_paid}_${p.created_at || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(p);
  }
  return matched.sort((a, b) => {
    const ta = new Date(a.created_at || a.payment_date || 0).getTime() || 0;
    const tb = new Date(b.created_at || b.payment_date || 0).getTime() || 0;
    return ta - tb;
  });
}

/**
 * Single Source of Truth resolver for any Order's financial figures.
 * When a linked Invoiced Quotation exists, its saved financial values (Grand Total, Subtotal, Discount, GST, etc.)
 * strictly govern Total Amount and Balance Due (= Grand Total - Actual Payments Received).
 * When no Invoiced Quotation exists, preserves existing order/payment fallback behavior.
 */
export function resolveOrderFinancialSummary(params: {
  order: Order;
  allOrders?: Order[];
  crmQuotations?: CRMQuotation[];
  payments?: Payment[];
  crmPayments?: CRMPayment[];
}): OrderFinancialSummary {
  const {
    order,
    allOrders = [],
    crmQuotations = [],
    payments = [],
    crmPayments = [],
  } = params;

  const orderPool = allOrders.length > 0 ? allOrders : [order];
  const linkedQuotations = findLinkedQuotationsForOrder(order, crmQuotations, orderPool);
  const invoicedQuotation = linkedQuotations.find((q) => isInvoicedQuotation(q, crmPayments));
  const linkedQuotation = invoicedQuotation || linkedQuotations[0];
  const orderPayments = getDeduplicatedPaymentsForOrder(order.id, payments);
  const orderPaidSum = orderPayments.reduce(
    (sum, p) => sum + Math.max(0, Number(p.advance_paid) || Number((p as unknown as Record<string, unknown>).amount) || 0),
    0
  );

  if (invoicedQuotation) {
    const breakdown = getQuotationBreakdown(invoicedQuotation);
    const linkedOrders = getLinkedOrdersForQuotation(invoicedQuotation, orderPool);
    const siblingOrders = linkedOrders.some((o) => o.id === order.id)
      ? linkedOrders
      : [order, ...linkedOrders];

    const allocatedTotalMap = allocateQuotationGrandTotalAcrossOrders(invoicedQuotation, siblingOrders);
    const totalAmount = allocatedTotalMap.get(order.id) ?? breakdown.grandTotal;

    const qId = (invoicedQuotation.id || '').trim();
    const siblingOrderIdSet = new Set(siblingOrders.map((o) => o.id));
    const seenCrmKeys = new Set<string>();
    let crmPaidSum = 0;
    for (const cp of crmPayments || []) {
      if (!cp) continue;
      const cpKey = cp.id || `${cp.order_id}_${cp.payment_date}_${cp.advance_paid}`;
      if (seenCrmKeys.has(cpKey)) continue;
      const cpOrderId = (cp.order_id || '').trim();
      if (cp.id === `pay_${qId}` || cpOrderId === qId || (cpOrderId !== '' && siblingOrderIdSet.has(cpOrderId))) {
        seenCrmKeys.add(cpKey);
        crmPaidSum += Math.max(0, Number(cp.advance_paid) || 0);
      }
    }

    const quoteLevelReceived = Math.max(breakdown.receivedAmount, crmPaidSum);
    let allocatedQuoteReceived = quoteLevelReceived;
    if (siblingOrders.length > 1 && breakdown.grandTotal > 0) {
      allocatedQuoteReceived = Math.round(quoteLevelReceived * (totalAmount / breakdown.grandTotal));
    } else if (siblingOrders.length > 1) {
      allocatedQuoteReceived = Math.round(quoteLevelReceived / siblingOrders.length);
    }

    const quoteDirectOrderPayments =
      siblingOrders.length === 1 && qId
        ? (payments || []).filter(
            (p) => p && p.order_id === qId && !orderPayments.some((op) => op.id === p.id)
          )
        : [];
    const quoteDirectOrderPaidSum = quoteDirectOrderPayments.reduce(
      (sum, p) =>
        sum +
        Math.max(
          0,
          Number(p.advance_paid) || Number((p as unknown as Record<string, unknown>).amount) || 0
        ),
      0
    );

    const effectiveRecordedOrderPaid = orderPaidSum + quoteDirectOrderPaidSum;
    const combinedOrderPayments =
      quoteDirectOrderPayments.length > 0
        ? [...orderPayments, ...quoteDirectOrderPayments].sort((a, b) => {
            const ta = new Date(a.created_at || a.payment_date || 0).getTime() || 0;
            const tb = new Date(b.created_at || b.payment_date || 0).getTime() || 0;
            return ta - tb;
          })
        : orderPayments;

    // Actual recorded order payment transactions always take precedence when present and positive
    const advancePaid =
      effectiveRecordedOrderPaid > 0
        ? effectiveRecordedOrderPaid
        : Math.max(effectiveRecordedOrderPaid, allocatedQuoteReceived, Math.max(0, Number(order.advance_paid) || 0));

    const balanceDue = Math.max(0, totalAmount - advancePaid);
    const overpaidAmount = Math.max(0, advancePaid - totalAmount);
    const paymentStatus: 'Paid' | 'Partial' | 'Unpaid' =
      totalAmount > 0 && balanceDue <= 0 ? 'Paid' : advancePaid > 0 ? 'Partial' : 'Unpaid';

    return {
      totalAmount,
      advancePaid,
      balanceDue,
      overpaidAmount,
      paymentStatus,
      source: 'invoiced_quotation',
      linkedQuotation,
      invoicedQuotation,
      isInvoicedQuotation: true,
      breakdown,
      siblingOrders,
      orderPayments: combinedOrderPayments,
    };
  }

  // Fallback when no Invoiced Quotation exists
  if (orderPayments.length > 0) {
    const primaryPayment = orderPayments[orderPayments.length - 1];
    const totalAmount = Math.max(
      0,
      Number(primaryPayment.total_amount) || Number(order.total_amount) || 0
    );
    const advancePaid = orderPaidSum;
    const balanceDue =
      orderPayments.length === 1 && primaryPayment.balance_due !== undefined
        ? Math.max(0, totalAmount - advancePaid)
        : Math.max(0, totalAmount - advancePaid);
    const overpaidAmount = Math.max(0, advancePaid - totalAmount);
    const paymentStatus: 'Paid' | 'Partial' | 'Unpaid' =
      totalAmount > 0 && balanceDue <= 0 ? 'Paid' : advancePaid > 0 ? 'Partial' : 'Unpaid';

    return {
      totalAmount,
      advancePaid,
      balanceDue,
      overpaidAmount,
      paymentStatus,
      source: 'payment_record',
      linkedQuotation,
      invoicedQuotation: undefined,
      isInvoicedQuotation: false,
      breakdown: linkedQuotation ? getQuotationBreakdown(linkedQuotation) : undefined,
      siblingOrders: [order],
      orderPayments,
    };
  }

  const totalAmount = Math.max(0, Number(order.total_amount) || 0);
  const advancePaid = Math.max(0, Number(order.advance_paid) || 0);
  const balanceDue = Math.max(0, totalAmount - advancePaid);
  const overpaidAmount = Math.max(0, advancePaid - totalAmount);
  const paymentStatus: 'Paid' | 'Partial' | 'Unpaid' =
    totalAmount > 0 && balanceDue <= 0 ? 'Paid' : advancePaid > 0 ? 'Partial' : 'Unpaid';

  return {
    totalAmount,
    advancePaid,
    balanceDue,
    overpaidAmount,
    paymentStatus,
    source: 'order_record',
    linkedQuotation,
    invoicedQuotation: undefined,
    isInvoicedQuotation: false,
    breakdown: linkedQuotation ? getQuotationBreakdown(linkedQuotation) : undefined,
    siblingOrders: [order],
    orderPayments: [],
  };
}

