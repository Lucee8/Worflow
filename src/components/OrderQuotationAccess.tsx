/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileText,
  Info,
  Lock,
  Printer,
  Receipt,
  X,
} from 'lucide-react';
import companyLogoImg from '../assets/images/logo.png';
import signatureImg from '../assets/images/Authorized Signatory.png';
import upiQrImg from '../assets/images/UPI.png';
import { buildUPIPaymentString, getUPIQRCodeUrl, UPI_CONFIG } from '../config';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { db as firestoreDb } from '../db/firebase';
import { CRMCustomer, CRMPayment, CRMQuotation, Customer, Order, Payment, User } from '../types';
import { formatToDDMMYYYY, resolveQuotationCustomer } from '../utils';
import { formatCurrencyINR, resolveOrderDetailsContext } from './orderHelpers';
import { QuotationContextModal } from './OrderPrintModals';
import {
  buildOrderQuotationAccessSummary,
  canUserViewOrderFinancials,
  extractUniqueQuotationRefsFromOrder,
  findLinkedQuotationsForOrder,
  OrderQuotationAccessSummary,
} from './orderQuotationHelpers';

interface OrderQuotationAccessProps {
  order: Order;
  orders: Order[];
  customers: Customer[];
  crmCustomers?: CRMCustomer[];
  crmQuotations?: CRMQuotation[];
  crmPayments?: CRMPayment[];
  payments?: Payment[];
  currentUser: User;
  onNavigateToCRMQuotation?: (quoteId: string, mode?: 'quotation' | 'invoice') => void;
}

function getAmountInWordsINR(num: number): string {
  if (!num || num <= 0) return 'Zero Rupees Only';
  const ones = [
    '',
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
    'Six',
    'Seven',
    'Eight',
    'Nine',
    'Ten',
    'Eleven',
    'Twelve',
    'Thirteen',
    'Fourteen',
    'Fifteen',
    'Sixteen',
    'Seventeen',
    'Eighteen',
    'Nineteen',
  ];
  const tens = [
    '',
    '',
    'Twenty',
    'Thirty',
    'Forty',
    'Fifty',
    'Sixty',
    'Seventy',
    'Eighty',
    'Ninety',
  ];

  const helper = (n: number): string => {
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 !== 0 ? ' ' + ones[n % 10] : '');
    if (n < 1000) {
      return (
        ones[Math.floor(n / 100)] +
        ' Hundred' +
        (n % 100 !== 0 ? ' and ' + helper(n % 100) : '')
      );
    }
    if (n < 100000) {
      return (
        helper(Math.floor(n / 1000)) +
        ' Thousand' +
        (n % 1000 !== 0 ? ' ' + helper(n % 1000) : '')
      );
    }
    if (n < 10000000) {
      return (
        helper(Math.floor(n / 100000)) +
        ' Lakh' +
        (n % 100000 !== 0 ? ' ' + helper(n % 100000) : '')
      );
    }
    return (
      helper(Math.floor(n / 10000000)) +
      ' Crore' +
      (n % 10000000 !== 0 ? ' ' + helper(n % 10000000) : '')
    );
  };

  return `${helper(Math.round(num)).trim()} Rupees Only`;
}

function getStatusToneClass(status: string): string {
  switch (status.toUpperCase()) {
    case 'APPROVED':
    case 'PAID':
      return 'text-emerald-700 bg-emerald-50 border-emerald-200';
    case 'INVOICED':
      return 'text-purple-800 bg-purple-50 border-purple-200';
    case 'SENT':
    case 'PARTIAL':
      return 'text-blue-700 bg-blue-50 border-blue-200';
    case 'DRAFT':
      return 'text-amber-800 bg-amber-50 border-amber-200';
    case 'REJECTED':
    case 'EXPIRED':
    case 'DUE':
      return 'text-rose-700 bg-rose-50 border-rose-200';
    default:
      return 'text-stone-700 bg-stone-100 border-stone-200';
  }
}

export default function OrderQuotationAccess({
  order,
  orders,
  customers,
  crmCustomers = [],
  crmQuotations = [],
  crmPayments = [],
  payments = [],
  currentUser,
  onNavigateToCRMQuotation,
}: OrderQuotationAccessProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [selectedDocIndex, setSelectedDocIndex] = React.useState(0);
  const [activeView, setActiveView] = React.useState<{
    summary: OrderQuotationAccessSummary;
    kind: 'quotation' | 'invoice';
  } | null>(null);

  const [remoteQuotations, setRemoteQuotations] = React.useState<CRMQuotation[]>([]);
  const [remoteCrmPayments, setRemoteCrmPayments] = React.useState<CRMPayment[]>([]);
  const [isFetchingRemote, setIsFetchingRemote] = React.useState(false);

  const canViewFinancials = canUserViewOrderFinancials(currentUser);

  const candidateRefs = React.useMemo(
    () => extractUniqueQuotationRefsFromOrder(order, orders),
    [order, orders]
  );

  // Fetch directly from Firestore only for unique document refs not already in live synced state
  React.useEffect(() => {
    let cancelled = false;
    const localIds = new Set(
      (crmQuotations || []).map((q) => (q?.id || '').trim().toUpperCase()).filter(Boolean)
    );
    const missingRefs = candidateRefs.filter(
      (ref) => !localIds.has(ref.trim().toUpperCase())
    );

    if (missingRefs.length === 0) {
      setRemoteQuotations([]);
      setRemoteCrmPayments([]);
      setIsFetchingRemote(false);
      return;
    }

    const fetchMissingFromFirestore = async () => {
      setIsFetchingRemote(true);
      try {
        const fetchedQuotes: CRMQuotation[] = [];
        const fetchedPayments: CRMPayment[] = [];

        await Promise.all(
          missingRefs.map(async (refId) => {
            try {
              const snap = await getDoc(doc(firestoreDb, 'crmQuotations', refId));
              if (snap.exists()) {
                fetchedQuotes.push({ id: snap.id, ...snap.data() } as CRMQuotation);
              }
            } catch {
              // Ignore permission/offline read errors silently; fallback to synced state
            }
          })
        );

        const paymentLookupIds = Array.from(
          new Set([...candidateRefs, ...fetchedQuotes.map((q) => q.id)])
        ).slice(0, 10);

        if (paymentLookupIds.length > 0) {
          try {
            const paySnap = await getDocs(
              query(
                collection(firestoreDb, 'crmPayments'),
                where('order_id', 'in', paymentLookupIds)
              )
            );
            paySnap.forEach((pDoc) => {
              fetchedPayments.push({ id: pDoc.id, ...pDoc.data() } as CRMPayment);
            });
          } catch {
            // Ignore offline/permission errors silently
          }
        }

        if (!cancelled) {
          setRemoteQuotations(fetchedQuotes);
          setRemoteCrmPayments(fetchedPayments);
        }
      } catch {
        // Offline/uninitialized fallback
      } finally {
        if (!cancelled) {
          setIsFetchingRemote(false);
        }
      }
    };

    fetchMissingFromFirestore();

    return () => {
      cancelled = true;
    };
  }, [order.id, candidateRefs.join('|'), crmQuotations]);

  // Prioritize live synced Firestore state so CRM edits/status changes reflect immediately
  const mergedQuotations = React.useMemo(() => {
    const byId = new Map<string, CRMQuotation>();
    for (const q of crmQuotations || []) {
      if (q?.id) byId.set(q.id, q);
    }
    for (const rq of remoteQuotations) {
      if (rq?.id && !byId.has(rq.id)) {
        byId.set(rq.id, rq);
      }
    }
    return Array.from(byId.values());
  }, [crmQuotations, remoteQuotations]);

  const mergedCrmPayments = React.useMemo(() => {
    const byId = new Map<string, CRMPayment>();
    for (const cp of crmPayments || []) {
      if (cp?.id) byId.set(cp.id, cp);
    }
    for (const rcp of remoteCrmPayments) {
      if (rcp?.id && !byId.has(rcp.id)) {
        byId.set(rcp.id, rcp);
      }
    }
    return Array.from(byId.values());
  }, [crmPayments, remoteCrmPayments]);

  const linkedQuotations = React.useMemo(
    () => findLinkedQuotationsForOrder(order, mergedQuotations, orders),
    [order, mergedQuotations, orders]
  );

  const summaries = React.useMemo(
    () =>
      linkedQuotations.map((quote) =>
        buildOrderQuotationAccessSummary(quote, order, orders, mergedCrmPayments, payments)
      ),
    [linkedQuotations, order, orders, mergedCrmPayments, payments]
  );

  React.useEffect(() => {
    setSelectedDocIndex(0);
    setActiveView(null);
  }, [order.id]);

  React.useEffect(() => {
    if (selectedDocIndex >= summaries.length) {
      setSelectedDocIndex(0);
    }
  }, [summaries.length, selectedDocIndex]);

  React.useEffect(() => {
    if (!isOpen && !activeView) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (activeView) setActiveView(null);
        else setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, activeView]);

  const activeSummary = summaries[selectedDocIndex] || summaries[0] || null;

  const activeCustomerName = React.useMemo(() => {
    if (!activeSummary) return '';
    const resolved = resolveQuotationCustomer(activeSummary.quotation, crmCustomers, customers);
    return resolved.name || activeSummary.quotation.customer_name || 'Customer';
  }, [activeSummary, crmCustomers, customers]);

  const orderDetailsContext = React.useMemo(
    () =>
      resolveOrderDetailsContext(
        order,
        orders,
        customers,
        crmCustomers,
        mergedQuotations,
        payments,
        [],
        []
      ),
    [order, orders, customers, crmCustomers, mergedQuotations, payments]
  );

  // Compact trigger sub-label (never exposes financial amounts)
  const triggerSubLabel = React.useMemo(() => {
    if (isFetchingRemote && summaries.length === 0) return 'Checking link...';
    if (summaries.length === 0) return 'No quotation linked';
    if (summaries.length > 1) return `${summaries.length} Linked Quotations`;
    return `${summaries[0].displayRefId} · ${summaries[0].quotationStatus}`;
  }, [isFetchingRemote, summaries]);

  const handlePrintInvoiceSheet = (docRefId: string) => {
    const printContent = document.getElementById('order-linked-invoice-sheet');
    if (!printContent) return;
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;

    const htmlString =
      '<html><head><title>Invoice_' +
      docRefId +
      '</title>' +
      '<script src="https://cdn.tailwindcss.com"></script>' +
      '<style>' +
      '@page { size: A4 portrait; margin: 8mm; }' +
      'body, * { font-family: Calibri, "Segoe UI", Arial, sans-serif !important; }' +
      'body { background-color: white; color: black; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }' +
      '.print\\:hidden { display: none !important; }' +
      '.print\\:inline { display: inline !important; }' +
      '.print\\:block { display: block !important; }' +
      '</style>' +
      '</head><body onload="window.print(); setTimeout(function(){ window.close(); }, 500);">' +
      '<div class="w-full max-w-4xl mx-auto p-2">' +
      printContent.innerHTML +
      '</div></body></html>';

    printWindow.document.write(htmlString);
    printWindow.document.close();
  };

  return (
    <>
      {/* Compact Header Action Button placed in the empty header gap */}
      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="inline-flex items-center gap-2.5 px-3.5 py-2 rounded-xl bg-white hover:bg-stone-50 border border-stone-200 hover:border-[#593622]/40 text-stone-800 shadow-2xs transition cursor-pointer whitespace-nowrap shrink-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#593622]"
          aria-label="Quotation / Invoice"
        >
          <span className="h-8 w-8 rounded-lg bg-[#593622]/8 text-[#593622] flex items-center justify-center shrink-0 group-hover:bg-[#593622] group-hover:text-white transition">
            <FileText size={15} />
          </span>
          <span className="text-left">
            <span className="block text-xs font-bold text-stone-900 leading-tight">
              Quotation / Invoice
            </span>
            <span className="block text-[10px] font-mono text-stone-500 leading-tight mt-0.5 tabular-nums">
              {triggerSubLabel}
            </span>
          </span>
          <ChevronDown size={14} className="text-stone-400 shrink-0 ml-0.5" />
        </button>
      </div>

      {/* Main Quotation & Linked Invoice Access Modal */}
      {isOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
          onClick={() => setIsOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="order-quotation-access-title"
        >
          <div
            className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-2xl overflow-hidden my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 bg-[#fcfcfb] border-b border-stone-200 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <FileText size={16} className="text-[#593622] shrink-0" />
                  <h2
                    id="order-quotation-access-title"
                    className="text-sm sm:text-base font-bold text-stone-900 truncate"
                  >
                    Quotation &amp; Invoice Access
                  </h2>
                </div>
                <p className="text-[11px] font-mono text-stone-500 mt-0.5 truncate">
                  Order #{order.article_no} ·{' '}
                  {summaries.length === 0
                    ? 'No quotation linked'
                    : summaries.length === 1
                    ? activeSummary?.displayRefId
                    : `${summaries.length} Linked Quotations`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-2 rounded-xl text-stone-500 hover:text-stone-900 hover:bg-stone-100 transition cursor-pointer shrink-0"
                aria-label="Close Quotation / Invoice modal"
              >
                <X size={16} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto bg-white">
              {isFetchingRemote && summaries.length === 0 ? (
                <div className="py-10 text-center space-y-2 text-xs text-stone-500">
                  <div className="h-6 w-6 border-2 border-[#593622] border-t-transparent rounded-full animate-spin mx-auto" />
                  <p className="font-medium">Retrieving linked CRM quotation from Firestore...</p>
                </div>
              ) : summaries.length === 0 ? (
                /* Empty State: No Quotation Linked */
                <div className="py-8 px-4 text-center space-y-3 bg-stone-50 rounded-xl border border-stone-200">
                  <div className="h-10 w-10 rounded-xl bg-white border border-stone-200 text-stone-400 flex items-center justify-center mx-auto">
                    <Info size={18} />
                  </div>
                  <div className="space-y-1 max-w-md mx-auto">
                    <h3 className="text-sm font-bold text-stone-900">No quotation linked</h3>
                    <p className="text-xs text-stone-500 leading-relaxed">
                      This production order has no matching CRM quotation record linked via Parent
                      Order Ref or Quotation Ref.
                    </p>
                    {(order.quotation_ref || order.parent_order_id) && (
                      <p className="text-[11px] font-mono text-stone-500 pt-1">
                        Referenced ID: {order.quotation_ref || order.parent_order_id}
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* Multiple Linked Quotations Selector */}
                  {summaries.length > 1 && (
                    <div className="space-y-1.5">
                      <span className="text-[11px] font-semibold text-stone-500 block">
                        Linked CRM Quotations ({summaries.length})
                      </span>
                      <div className="flex flex-wrap gap-1.5 p-1 bg-stone-100 rounded-xl">
                        {summaries.map((item, idx) => (
                          <button
                            key={item.quotationId}
                            type="button"
                            onClick={() => setSelectedDocIndex(idx)}
                            className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold transition cursor-pointer whitespace-nowrap shrink-0 ${
                              idx === selectedDocIndex
                                ? 'bg-white text-stone-900 shadow-2xs'
                                : 'text-stone-600 hover:text-stone-900'
                            }`}
                          >
                            {item.displayRefId} · {item.quotationStatus}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Permission Notice for non-CRM roles */}
                  {!canViewFinancials && (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2.5 text-xs text-amber-900">
                      <Lock size={15} className="text-amber-700 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-bold">Financial Details Restricted</p>
                        <p className="text-[11px] text-amber-800 mt-0.5">
                          Quotation and invoice amounts are restricted to Admin and Manager roles.
                          Document references and CRM status are shown below.
                        </p>
                      </div>
                    </div>
                  )}

                  {activeSummary && (
                    <div className="space-y-4">
                      {/* PRIMARY SECTION: EXISTING CRM QUOTATION */}
                      <section className="p-4 rounded-xl border border-stone-200 bg-white space-y-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-stone-100">
                          <div className="flex items-center gap-2 min-w-0">
                            <FileText size={15} className="text-[#593622] shrink-0" />
                            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                              CRM Quotation
                            </h3>
                            <span
                              className={`px-2 py-0.5 rounded border text-[10px] font-bold ${getStatusToneClass(
                                activeSummary.quotationStatus
                              )}`}
                              title={`CRM Quotation Status: ${activeSummary.rawStatus}`}
                            >
                              {activeSummary.quotationStatus}
                            </span>
                          </div>
                          {canViewFinancials && (
                            <button
                              type="button"
                              onClick={() =>
                                setActiveView({ summary: activeSummary, kind: 'quotation' })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#593622] hover:bg-[#402414] text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                            >
                              <FileText size={12} />
                              View Quotation
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-xs">
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              Quotation ID
                            </span>
                            <strong className="font-mono font-bold text-stone-900 mt-0.5 block">
                              {activeSummary.displayRefId}
                            </strong>
                          </div>
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              Customer Name
                            </span>
                            <strong className="font-bold text-stone-900 mt-0.5 block truncate">
                              {activeCustomerName}
                            </strong>
                          </div>
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              Quotation Amount
                            </span>
                            <strong className="font-mono font-bold text-stone-900 mt-0.5 block tabular-nums">
                              {canViewFinancials
                                ? formatCurrencyINR(activeSummary.quotationAmount)
                                : 'Restricted'}
                            </strong>
                          </div>
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              Creation Date
                            </span>
                            <strong className="font-mono font-semibold text-stone-800 mt-0.5 block tabular-nums">
                              {activeSummary.creationDate}
                            </strong>
                          </div>
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              Validity Date
                            </span>
                            <strong className="font-mono font-semibold text-stone-800 mt-0.5 block tabular-nums">
                              {activeSummary.validityDate}
                            </strong>
                            <span className="text-[10px] text-stone-500 block">
                              {activeSummary.validityInfo.label}
                            </span>
                          </div>
                          <div>
                            <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                              CRM Status
                            </span>
                            <strong className="font-bold text-stone-900 mt-0.5 block">
                              {activeSummary.quotationStatus}
                            </strong>
                          </div>
                        </div>
                      </section>

                      {/* SECONDARY SECTION: LINKED INVOICE */}
                      <section className="p-4 rounded-xl border border-stone-200 bg-[#fcfcfb] space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-stone-200/70">
                          <div className="flex items-center gap-2">
                            <Receipt size={15} className="text-[#593622] shrink-0" />
                            <h3 className="text-xs font-bold uppercase tracking-wider text-stone-800">
                              Linked Invoice
                            </h3>
                            {activeSummary.isInvoiceGenerated && activeSummary.paymentStatus && (
                              <span
                                className={`px-2 py-0.5 rounded border text-[10px] font-bold ${getStatusToneClass(
                                  activeSummary.paymentStatus
                                )}`}
                                title="Supplementary payment status"
                              >
                                {activeSummary.paymentStatus}
                              </span>
                            )}
                          </div>

                          {canViewFinancials && activeSummary.isInvoiceGenerated && (
                            <button
                              type="button"
                              onClick={() =>
                                setActiveView({ summary: activeSummary, kind: 'invoice' })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#e05e00] hover:bg-[#c85200] text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                            >
                              <Receipt size={12} />
                              View Invoice
                            </button>
                          )}
                        </div>

                        {activeSummary.isInvoiceGenerated ? (
                          <div className="space-y-3">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                              <div>
                                <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                                  Invoice Ref
                                </span>
                                <strong className="font-mono font-bold text-stone-900 mt-0.5 block">
                                  {activeSummary.invoiceRef}
                                </strong>
                                {activeSummary.invoiceNoLabel && (
                                  <span className="text-[10px] font-mono text-stone-500 block">
                                    {activeSummary.invoiceNoLabel}
                                  </span>
                                )}
                              </div>
                              <div>
                                <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                                  Invoice Amount
                                </span>
                                <strong className="font-mono font-bold text-stone-900 mt-0.5 block tabular-nums">
                                  {canViewFinancials
                                    ? formatCurrencyINR(activeSummary.invoiceAmount)
                                    : 'Restricted'}
                                </strong>
                              </div>
                              <div>
                                <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                                  Invoice Date
                                </span>
                                <strong className="font-mono font-semibold text-stone-800 mt-0.5 block tabular-nums">
                                  {activeSummary.invoiceDate}
                                </strong>
                              </div>
                              <div>
                                <span className="text-[10px] text-stone-400 font-semibold uppercase block">
                                  Payment Info
                                </span>
                                <strong className="font-bold text-stone-900 mt-0.5 block">
                                  {activeSummary.paymentStatus}
                                </strong>
                                {canViewFinancials && (
                                  <span className="text-[10px] font-mono text-stone-500 block tabular-nums">
                                    Paid {formatCurrencyINR(activeSummary.receivedAmount)} · Bal{' '}
                                    {formatCurrencyINR(activeSummary.balanceAmount)}
                                  </span>
                                )}
                              </div>
                            </div>

                            {canViewFinancials && activeSummary.linkedPayments.length > 0 && (
                              <div className="pt-2 border-t border-stone-200/70 space-y-1">
                                <span className="text-[10px] font-semibold uppercase text-stone-400 block">
                                  Payment Entries ({activeSummary.linkedPayments.length})
                                </span>
                                <div className="space-y-1">
                                  {activeSummary.linkedPayments.map((lp) => (
                                    <div
                                      key={lp.id}
                                      className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600 font-mono"
                                    >
                                      <span>
                                        {lp.reference} · {lp.method} ·{' '}
                                        {formatToDDMMYYYY(lp.date) || '—'}
                                      </span>
                                      <strong className="text-emerald-700 tabular-nums">
                                        {formatCurrencyINR(lp.amount)}
                                      </strong>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        ) : (
                          <p className="text-xs text-stone-500 font-medium">
                            No invoice generated yet.
                          </p>
                        )}
                      </section>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 bg-[#fcfcfb] border-t border-stone-200 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] text-stone-500">
                {activeSummary && activeSummary.linkedOrders.length > 1 && (
                  <span>
                    Linked to {activeSummary.linkedOrders.length} production orders under{' '}
                    <strong className="font-mono text-stone-700">
                      {activeSummary.displayRefId}
                    </strong>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  className="px-4 py-2 rounded-xl border border-stone-200 bg-white hover:bg-stone-100 text-xs font-bold text-stone-700 transition cursor-pointer"
                >
                  Close
                </button>
                {canViewFinancials && onNavigateToCRMQuotation && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId =
                        activeSummary?.quotationId ||
                        order.quotation_ref ||
                        order.parent_order_id ||
                        '';
                      setIsOpen(false);
                      onNavigateToCRMQuotation(targetId, 'quotation');
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#593622] hover:bg-[#402414] text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <ExternalLink size={13} />
                    Open in CRM Quotations
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Reused Quotation Details Modal (Authorized Roles Only) */}
      {activeView && activeView.kind === 'quotation' && canViewFinancials && (
        <QuotationContextModal
          quotation={activeView.summary.quotation}
          context={orderDetailsContext}
          customerName={activeCustomerName}
          statusLabel={activeView.summary.quotationStatus}
          onClose={() => setActiveView(null)}
          onGoToCRM={() => {
            setActiveView(null);
            setIsOpen(false);
            if (onNavigateToCRMQuotation) {
              onNavigateToCRMQuotation(activeView.summary.quotationId, 'quotation');
            }
          }}
        />
      )}

      {/* Linked Invoice Viewer Modal (Authorized Roles Only, only when invoice exists) */}
      {activeView &&
        activeView.kind === 'invoice' &&
        activeView.summary.isInvoiceGenerated &&
        canViewFinancials &&
        (() => {
          const { summary } = activeView;
          const quote = summary.quotation;
          const resolvedCust = resolveQuotationCustomer(quote, crmCustomers, customers);
          const items = Array.isArray(quote.items) ? quote.items : [];
          const itemSubtotal = items.reduce(
            (sum, item) =>
              sum + (Number(item.unitPrice) || 0) * Math.max(1, Number(item.quantity) || 1),
            0
          );
          const transportationCharges = Number(quote.transportation_charges) || 0;
          const totalDiscount =
            quote.discount !== undefined
              ? Number(quote.discount) || 0
              : items.reduce((sum, item) => sum + (Number(item.discount) || 0), 0);
          const totalGstAmount =
            quote.gstAmount !== undefined
              ? Number(quote.gstAmount) || 0
              : items.reduce((sum, item) => {
                  const taxable = Math.max(
                    0,
                    (Number(item.unitPrice) || 0) * Math.max(1, Number(item.quantity) || 1) -
                      (Number(item.discount) || 0)
                  );
                  return sum + Math.round(taxable * ((Number(item.gst) || 0) / 100));
                }, 0);

          const upiPaymentString = buildUPIPaymentString({
            amount: summary.balanceAmount,
            invoiceRef: summary.displayRefId,
          });
          const qrCodeUrl = upiQrImg || getUPIQRCodeUrl(upiPaymentString, 260);

          return (
            <div
              className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
              onClick={() => setActiveView(null)}
              role="dialog"
              aria-modal="true"
            >
              <div
                className="bg-stone-100 rounded-2xl shadow-2xl p-4 sm:p-5 w-full max-w-4xl my-6 space-y-4 max-h-[92vh] overflow-y-auto"
                onClick={(e) => e.stopPropagation()}
              >
                {/* Top Control Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3.5 rounded-xl border border-stone-200">
                  <div>
                    <h3 className="text-sm font-bold text-stone-900">
                      Invoice · {summary.invoiceRef}
                      {summary.invoiceNoLabel ? ` (${summary.invoiceNoLabel})` : ''}
                    </h3>
                    <p className="text-[11px] text-stone-500">
                      {resolvedCust.name} · Quotation Status: {summary.quotationStatus}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handlePrintInvoiceSheet(summary.displayRefId)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#593622] hover:bg-[#402414] text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Printer size={13} />
                      Print / Download PDF
                    </button>

                    {onNavigateToCRMQuotation && (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveView(null);
                          setIsOpen(false);
                          onNavigateToCRMQuotation(summary.quotationId, 'invoice');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <ExternalLink size={13} />
                        Open in CRM Quotations
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActiveView(null)}
                      className="p-1.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 transition cursor-pointer"
                      aria-label="Close invoice preview"
                    >
                      <X size={16} />
                    </button>
                  </div>
                </div>

                {/* Printable Invoice Sheet */}
                <div className="overflow-x-auto bg-white p-2 sm:p-4 rounded-xl border border-stone-200">
                  <div
                    id="order-linked-invoice-sheet"
                    className="min-w-[700px] bg-white text-slate-800 p-4"
                    style={{ fontFamily: 'Calibri, "Segoe UI", Arial, sans-serif' }}
                  >
                    <div className="text-center mb-3">
                      <h1 className="text-xl font-bold text-slate-800 tracking-wide uppercase">
                        Invoice
                      </h1>
                    </div>

                    <div className="border border-slate-400 bg-white">
                      {/* Company Block */}
                      <div className="grid grid-cols-12 p-3 items-center">
                        <div className="col-span-5 flex items-start">
                          <img
                            src={companyLogoImg}
                            alt="Bhisez Furniture Logo"
                            className="max-h-24 max-w-full object-contain"
                          />
                        </div>
                        <div className="col-span-7 space-y-0.5 pl-4">
                          <h2 className="text-base font-bold text-slate-900">Bhisez furniture</h2>
                          <p className="text-[11px] text-slate-600">
                            Bhisez Furniture, Near Bus Stand, Sukalwad-416534
                          </p>
                          <div className="flex flex-wrap gap-x-4 text-[11px] text-slate-600">
                            <p>
                              Phone: <strong className="text-slate-900">8275351122</strong>
                            </p>
                            <p>
                              Email:{' '}
                              <span className="text-slate-900 font-medium">
                                bhisezfurniture@gmail.com
                              </span>
                            </p>
                          </div>
                          <p className="text-[11px] text-slate-600">
                            State: <strong className="text-slate-900">27-Maharashtra</strong>
                          </p>
                        </div>
                      </div>

                      {/* Customer & Invoice Details */}
                      <div className="grid grid-cols-2 border-t border-slate-400 divide-x divide-slate-400 text-xs">
                        <div>
                          <div className="bg-slate-100 px-3 py-1 text-[11px] font-bold text-slate-700 border-b border-slate-400 flex justify-between">
                            <span>Invoice For:</span>
                            <span>
                              Ref:{' '}
                              <strong className="text-[#593622]">{summary.invoiceRef}</strong>
                            </span>
                          </div>
                          <div className="p-2.5 space-y-0.5 text-[11px] text-slate-700">
                            <p className="font-bold text-slate-900 text-sm">{resolvedCust.name}</p>
                            {resolvedCust.phone && (
                              <p>
                                Contact: <strong>{resolvedCust.phone}</strong>
                              </p>
                            )}
                            {(resolvedCust.address || resolvedCust.city) && (
                              <p>
                                Address:{' '}
                                {[resolvedCust.address, resolvedCust.city]
                                  .filter(Boolean)
                                  .join(', ')}
                              </p>
                            )}
                          </div>
                        </div>

                        <div>
                          <div className="bg-slate-100 px-3 py-1 text-[11px] font-bold text-slate-700 border-b border-slate-400 uppercase">
                            Invoice Details:
                          </div>
                          <div className="p-2.5 space-y-1 text-[11px] text-slate-700">
                            <p>
                              Invoice Ref:{' '}
                              <strong className="text-slate-900">
                                {summary.invoiceRef}
                                {summary.invoiceNoLabel ? ` (${summary.invoiceNoLabel})` : ''}
                              </strong>
                            </p>
                            <p>
                              Date: <strong className="text-slate-900">{summary.invoiceDate}</strong>
                            </p>
                            <p>
                              Place of Supply:{' '}
                              <strong className="text-slate-900">27-Maharashtra</strong>
                            </p>
                          </div>
                        </div>
                      </div>

                      {/* Itemized Table */}
                      <div className="border-t border-slate-400">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr className="bg-slate-100 border-b border-slate-400 text-[10px] text-slate-700 font-bold uppercase">
                              <th className="p-2 w-10 border-r border-slate-400 text-center">#</th>
                              <th className="p-2 border-r border-slate-400">Item Name</th>
                              <th className="p-2 w-20 border-r border-slate-400 text-center">Qty</th>
                              <th className="p-2 w-28 border-r border-slate-400 text-right">
                                Price / Unit (₹)
                              </th>
                              <th className="p-2 w-28 text-right">Amount (₹)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-400 text-[11px]">
                            {items.length > 0 ? (
                              items.map((item, idx) => {
                                const qty = Math.max(1, Number(item.quantity) || 1);
                                const price = Number(item.unitPrice) || 0;
                                return (
                                  <tr key={item.id || idx} className="divide-x divide-slate-400">
                                    <td className="p-2 text-center text-slate-500">{idx + 1}</td>
                                    <td className="p-2">
                                      <div className="font-bold text-slate-900">
                                        {item.furnitureItem}
                                      </div>
                                      {(item.dimensions || item.material) && (
                                        <div className="text-[10px] text-slate-500 mt-0.5">
                                          {[
                                            item.dimensions ? `Size: ${item.dimensions}` : '',
                                            item.material ? `Wood: ${item.material}` : '',
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                        </div>
                                      )}
                                    </td>
                                    <td className="p-2 text-center font-bold tabular-nums">
                                      {qty}
                                    </td>
                                    <td className="p-2 text-right font-mono tabular-nums">
                                      ₹{price.toLocaleString('en-IN')}.00
                                    </td>
                                    <td className="p-2 text-right font-mono font-bold tabular-nums">
                                      ₹{(qty * price).toLocaleString('en-IN')}.00
                                    </td>
                                  </tr>
                                );
                              })
                            ) : (
                              <tr className="divide-x divide-slate-400">
                                <td className="p-2 text-center">1</td>
                                <td className="p-2 font-bold">Custom Furniture Crafting</td>
                                <td className="p-2 text-center font-bold">1</td>
                                <td className="p-2 text-right font-mono">
                                  ₹{summary.invoiceAmount.toLocaleString('en-IN')}.00
                                </td>
                                <td className="p-2 text-right font-mono font-bold">
                                  ₹{summary.invoiceAmount.toLocaleString('en-IN')}.00
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>

                      {/* Totals & Words */}
                      <div className="grid grid-cols-12 border-t border-slate-400 text-[11px]">
                        <div className="col-span-7 border-r border-slate-400 p-3 space-y-2">
                          <div>
                            <p className="text-[10px] font-bold uppercase text-slate-500">
                              Amount In Words
                            </p>
                            <p className="font-semibold italic text-slate-800">
                              {getAmountInWordsINR(summary.invoiceAmount)}
                            </p>
                          </div>
                          {(quote.description || quote.notes) && (
                            <div>
                              <p className="text-[10px] font-bold uppercase text-slate-500">
                                Description / Notes
                              </p>
                              <p className="text-slate-700 whitespace-pre-wrap">
                                {quote.description || quote.notes}
                              </p>
                            </div>
                          )}
                          {(quote.termsAndConditions || quote.paymentTerms || quote.deliveryTerms) && (
                            <div>
                              <p className="text-[10px] font-bold uppercase text-slate-500">
                                Terms &amp; Conditions
                              </p>
                              <p className="text-slate-600 whitespace-pre-wrap">
                                {quote.termsAndConditions ||
                                  [quote.paymentTerms, quote.deliveryTerms]
                                    .filter(Boolean)
                                    .join('\n')}
                              </p>
                            </div>
                          )}
                        </div>

                        <div className="col-span-5 divide-y divide-slate-300 font-mono">
                          <div className="flex justify-between p-2">
                            <span>Sub Total</span>
                            <span className="tabular-nums">
                              ₹{(quote.subtotal ?? itemSubtotal).toLocaleString('en-IN')}.00
                            </span>
                          </div>
                          {transportationCharges > 0 && (
                            <div className="flex justify-between p-2">
                              <span>Transportation</span>
                              <span className="tabular-nums">
                                ₹{transportationCharges.toLocaleString('en-IN')}.00
                              </span>
                            </div>
                          )}
                          {totalDiscount > 0 && (
                            <div className="flex justify-between p-2 text-emerald-700">
                              <span>Discount</span>
                              <span className="tabular-nums">
                                -₹{totalDiscount.toLocaleString('en-IN')}.00
                              </span>
                            </div>
                          )}
                          {totalGstAmount > 0 && (
                            <div className="flex justify-between p-2">
                              <span>GST ({quote.gst || 0}%)</span>
                              <span className="tabular-nums">
                                ₹{totalGstAmount.toLocaleString('en-IN')}.00
                              </span>
                            </div>
                          )}
                          <div className="flex justify-between p-2 font-bold bg-slate-50 text-slate-950">
                            <span>Grand Total</span>
                            <span className="tabular-nums">
                              ₹{summary.invoiceAmount.toLocaleString('en-IN')}.00
                            </span>
                          </div>
                          <div className="flex justify-between p-2 font-bold text-emerald-800 bg-emerald-50/40">
                            <span>Received</span>
                            <span className="tabular-nums">
                              ₹{summary.receivedAmount.toLocaleString('en-IN')}.00
                            </span>
                          </div>
                          <div className="flex justify-between p-2 font-bold text-rose-800 bg-rose-50/30">
                            <span>Balance ({summary.paymentStatus})</span>
                            <span className="tabular-nums">
                              ₹{summary.balanceAmount.toLocaleString('en-IN')}.00
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Payment QR & Signatory */}
                      <div className="grid grid-cols-12 border-t border-slate-400">
                        <div className="col-span-6 border-r border-slate-400 p-3 flex items-center gap-3">
                          {summary.balanceAmount <= 0 && summary.invoiceAmount > 0 ? (
                            <div className="flex items-center gap-2 text-emerald-700 font-bold text-xs">
                              <CheckCircle2 size={18} />
                              <span>Invoice Fully Paid</span>
                            </div>
                          ) : (
                            <>
                              <img
                                src={qrCodeUrl}
                                alt="UPI Payment QR"
                                className="w-20 h-20 object-contain border border-slate-200 rounded p-0.5 bg-white"
                              />
                              <div className="text-[10px] text-slate-600 space-y-0.5">
                                <p className="font-bold text-slate-900">Scan &amp; Pay via UPI</p>
                                <p className="font-mono">{UPI_CONFIG.upiId}</p>
                                <p className="font-mono font-bold text-slate-900 tabular-nums">
                                  Due: ₹{summary.balanceAmount.toLocaleString('en-IN')}
                                </p>
                              </div>
                            </>
                          )}
                        </div>

                        <div className="col-span-6 p-3 flex flex-col items-center justify-end text-center">
                          <img
                            src={signatureImg}
                            alt="Authorized Signatory"
                            className="h-12 object-contain"
                          />
                          <p className="text-[10px] font-bold text-slate-700 border-t border-slate-300 pt-1 mt-1 px-4">
                            For Bhisez Furniture · Authorized Signatory
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}
    </>
  );
}
