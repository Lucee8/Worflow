/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import html2canvas from 'html2canvas-pro';
import { jsPDF } from 'jspdf';

export interface InvoiceWhatsAppShareParams {
  elementId?: string;
  docTitle: string;
  invoiceRef: string;
  customerName: string;
  customerPhone?: string;
}

export interface InvoiceShareOutcome {
  status: 'shared' | 'fallback_downloaded' | 'cancelled';
  fileName: string;
  whatsappUrl: string;
  message: string;
}

/**
 * Builds a filesystem-safe PDF filename such as `Invoice_QT-26-12-012.pdf`.
 */
export function buildInvoicePdfFilename(docTitle: string, invoiceRef: string): string {
  const safeDoc = (docTitle || 'Invoice').trim().replace(/[^a-zA-Z0-9_-]+/g, '_') || 'Invoice';
  const safeRef = (invoiceRef || 'Document').trim().replace(/[^a-zA-Z0-9._-]+/g, '_') || 'Document';
  return `${safeDoc}_${safeRef}.pdf`;
}

/**
 * Builds the exact WhatsApp message accompanying the invoice PDF.
 */
export function buildWhatsAppInvoiceMessage(customerName: string, invoiceRef: string): string {
  const safeName = customerName && customerName.trim() ? customerName.trim() : 'Customer';
  const safeRef = invoiceRef && invoiceRef.trim() ? invoiceRef.trim() : '-';
  return [
    `Hello ${safeName},`,
    '',
    'Please find your invoice from Bhisez Furniture.',
    '',
    `Invoice No: ${safeRef}`,
    '',
    'Thank you for choosing Bhisez Furniture!',
  ].join('\n');
}

/**
 * Builds a WhatsApp share URL using the existing customer phone number when available.
 */
export function buildWhatsAppShareUrl(customerPhone: string | undefined, message: string): string {
  const digits = customerPhone ? customerPhone.replace(/\D/g, '') : '';
  const encodedText = encodeURIComponent(message);
  return digits
    ? `https://api.whatsapp.com/send?phone=${digits}&text=${encodedText}`
    : `https://api.whatsapp.com/send?text=${encodedText}`;
}

/**
 * Checks whether the current browser supports Web Share API file sharing for the given File.
 */
export function canSharePdfFile(
  pdfFile: File,
  nav: Pick<Navigator, 'share' | 'canShare'> | undefined = typeof navigator !== 'undefined'
    ? navigator
    : undefined
): boolean {
  if (!nav || typeof nav.share !== 'function' || typeof nav.canShare !== 'function') {
    return false;
  }
  try {
    return Boolean(nav.canShare({ files: [pdfFile] }));
  } catch {
    return false;
  }
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 4000);
}

export function openExternalLinkInNewTab(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

const PDF_CAPTURE_PRINT_CSS = `
  [data-pdf-capture-root] {
    width: 760px !important;
    min-width: 760px !important;
    background-color: #ffffff !important;
    color: #1e293b !important;
    padding: 0 !important;
    margin: 0 !important;
    font-family: Calibri, "Segoe UI", Arial, sans-serif !important;
    box-sizing: border-box !important;
  }
  [data-pdf-capture-root] .print\\:hidden {
    display: none !important;
  }
  [data-pdf-capture-root] .print\\:inline {
    display: inline !important;
  }
  [data-pdf-capture-root] .print\\:block {
    display: block !important;
  }
  [data-pdf-capture-root] .print\\:p-0 { padding: 0 !important; }
  [data-pdf-capture-root] .print\\:p-1 { padding: 0.25rem !important; }
  [data-pdf-capture-root] .print\\:p-1\\.5 { padding: 0.375rem !important; }
  [data-pdf-capture-root] .print\\:p-2 { padding: 0.5rem !important; }
  [data-pdf-capture-root] .print\\:pt-0 { padding-top: 0 !important; }
  [data-pdf-capture-root] .print\\:mt-0 { margin-top: 0 !important; }
  [data-pdf-capture-root] .print\\:mb-2 { margin-bottom: 0.5rem !important; }
  [data-pdf-capture-root] .print\\:min-h-0 { min-height: 0 !important; }
  [data-pdf-capture-root] .print\\:min-h-\\[25px\\] { min-height: 25px !important; }
  [data-pdf-capture-root] .print\\:min-h-\\[85px\\] { min-height: 85px !important; }
  [data-pdf-capture-root] .print\\:max-h-20 { max-height: 5rem !important; }
  [data-pdf-capture-root] .print\\:w-22 { width: 5.5rem !important; }
  [data-pdf-capture-root] .print\\:h-22 { height: 5.5rem !important; }
  [data-pdf-capture-root] .print\\:w-48 { width: 12rem !important; }
  [data-pdf-capture-root] .print\\:h-18 { height: 4.5rem !important; }
  [data-pdf-capture-root] .print\\:border-none { border-style: none !important; border-width: 0 !important; }
  [data-pdf-capture-root] a { text-decoration: none; color: inherit; }
  [data-pdf-capture-root] .pdf-pay-btn {
    background-color: #1b9a59 !important;
    color: #ffffff !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
  }
`;

async function waitForImagesInContainer(container: HTMLElement, timeoutMs = 4000): Promise<void> {
  const images = Array.from(container.querySelectorAll('img'));
  if (images.length === 0) return;

  await Promise.race([
    Promise.all(
      images.map(
        (img) =>
          new Promise<void>((resolve) => {
            if (img.complete) {
              resolve();
              return;
            }
            const done = () => {
              img.removeEventListener('load', done);
              img.removeEventListener('error', done);
              resolve();
            };
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
          })
      )
    ),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function hideEverythingExceptBranch(root: HTMLElement, target: HTMLElement): void {
  let curr: HTMLElement | null = target;
  while (curr && curr !== root) {
    const parent = curr.parentElement;
    if (!parent) break;
    Array.from(parent.children).forEach((sibling) => {
      if (sibling !== curr && sibling instanceof HTMLElement) {
        sibling.style.setProperty('display', 'none', 'important');
      }
    });
    if (parent !== root) {
      parent.style.setProperty('border', 'none', 'important');
    }
    curr = parent;
  }
}

function appendCanvasAsA4Pages(
  pdf: jsPDF,
  canvas: HTMLCanvasElement,
  isFirstSection: boolean
): void {
  const pageWidthMm = 210;
  const pageHeightMm = 297;
  const marginMm = 8;
  const contentWidthMm = pageWidthMm - marginMm * 2; // 194mm
  const contentHeightMm = pageHeightMm - marginMm * 2; // 281mm

  const totalRenderedHeightMm = (canvas.height * contentWidthMm) / canvas.width;

  if (totalRenderedHeightMm <= contentHeightMm) {
    if (!isFirstSection) {
      pdf.addPage();
    }
    const imgData = canvas.toDataURL('image/jpeg', 0.95);
    pdf.addImage(imgData, 'JPEG', marginMm, marginMm, contentWidthMm, totalRenderedHeightMm, undefined, 'FAST');
    return;
  }

  // Paginate tall sections cleanly across A4 pages
  const sliceHeightPx = Math.max(1, Math.floor((contentHeightMm * canvas.width) / contentWidthMm));
  let offsetY = 0;
  let sliceIndex = 0;

  while (offsetY < canvas.height) {
    const currentSlicePx = Math.min(sliceHeightPx, canvas.height - offsetY);
    const sliceCanvas = document.createElement('canvas');
    sliceCanvas.width = canvas.width;
    sliceCanvas.height = currentSlicePx;
    const ctx = sliceCanvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
      ctx.drawImage(
        canvas,
        0,
        offsetY,
        canvas.width,
        currentSlicePx,
        0,
        0,
        canvas.width,
        currentSlicePx
      );
    }

    if (!isFirstSection || sliceIndex > 0) {
      pdf.addPage();
    }
    const sliceHeightMm = (currentSlicePx * contentWidthMm) / canvas.width;
    const imgData = sliceCanvas.toDataURL('image/jpeg', 0.95);
    pdf.addImage(imgData, 'JPEG', marginMm, marginMm, contentWidthMm, sliceHeightMm, undefined, 'FAST');

    offsetY += currentSlicePx;
    sliceIndex += 1;
  }
}

/**
 * Generates an A4 PDF Blob directly from the existing `#estimate-print-sheet` DOM node
 * used by Print / Download PDF, preserving identical branding, layout, typography,
 * UPI QR code, Authorized Signatory, inline values, and Product Visual Gallery.
 */
export async function generateInvoicePdfFromElement(sourceElement: HTMLElement): Promise<Blob> {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-10000px';
  host.style.top = '0';
  host.style.width = '760px';
  host.style.backgroundColor = '#ffffff';
  host.style.zIndex = '-1';
  host.style.pointerEvents = 'none';

  const styleEl = document.createElement('style');
  styleEl.textContent = PDF_CAPTURE_PRINT_CSS;
  host.appendChild(styleEl);

  const page1Clone = sourceElement.cloneNode(true) as HTMLElement;
  page1Clone.removeAttribute('id');
  page1Clone.setAttribute('data-pdf-capture-root', 'true');

  const pageBreakNodeInClone = page1Clone.querySelector('.break-before-page');
  const hasGallerySection = Boolean(pageBreakNodeInClone);
  if (pageBreakNodeInClone instanceof HTMLElement) {
    pageBreakNodeInClone.style.setProperty('display', 'none', 'important');
  }

  host.appendChild(page1Clone);
  document.body.appendChild(host);

  try {
    await waitForImagesInContainer(page1Clone);

    const canvasPage1 = await html2canvas(page1Clone, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      allowTaint: false,
      logging: false,
      width: 760,
      windowWidth: 800,
    });

    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
      compress: true,
    });

    appendCanvasAsA4Pages(pdf, canvasPage1, true);

    if (hasGallerySection) {
      host.removeChild(page1Clone);
      const page2Clone = sourceElement.cloneNode(true) as HTMLElement;
      page2Clone.removeAttribute('id');
      page2Clone.setAttribute('data-pdf-capture-root', 'true');

      const galleryRoot = page2Clone.querySelector('.break-before-page');
      if (galleryRoot instanceof HTMLElement) {
        hideEverythingExceptBranch(page2Clone, galleryRoot);
        host.appendChild(page2Clone);
        await waitForImagesInContainer(galleryRoot);

        const canvasPage2 = await html2canvas(page2Clone, {
          scale: 2,
          backgroundColor: '#ffffff',
          useCORS: true,
          allowTaint: false,
          logging: false,
          width: 760,
          windowWidth: 800,
        });

        appendCanvasAsA4Pages(pdf, canvasPage2, false);
      }
    }

    return pdf.output('blob');
  } finally {
    if (host.parentNode) {
      host.parentNode.removeChild(host);
    }
  }
}

export interface InvoiceShareDependencies {
  getElementById?: (id: string) => HTMLElement | null;
  generatePdf?: (el: HTMLElement) => Promise<Blob>;
  navigatorRef?: Pick<Navigator, 'share' | 'canShare'>;
  downloadBlob?: (blob: Blob, fileName: string) => void;
  openUrl?: (url: string) => void;
}

/**
 * Full end-to-end Share via WhatsApp flow:
 * 1. Captures the existing `#estimate-print-sheet` invoice DOM as a PDF Blob.
 * 2. Wraps it in a File object (`Invoice_<Ref>.pdf`).
 * 3. Uses Web Share API (`navigator.canShare({ files: [pdfFile] })` + `navigator.share()`)
 *    when supported.
 * 4. Falls back to downloading the PDF and opening WhatsApp with prefilled text if
 *    file sharing is unsupported.
 */
export async function shareInvoicePdfViaWhatsApp(
  params: InvoiceWhatsAppShareParams,
  deps: InvoiceShareDependencies = {}
): Promise<InvoiceShareOutcome> {
  const targetId = params.elementId || 'estimate-print-sheet';
  const lookupElement =
    deps.getElementById ??
    ((id: string) => (typeof document !== 'undefined' ? document.getElementById(id) : null));
  const sheetEl = lookupElement(targetId);
  if (!sheetEl) {
    throw new Error('Invoice preview sheet is not ready. Please reopen the invoice and try again.');
  }

  const fileName = buildInvoicePdfFilename(params.docTitle, params.invoiceRef);
  const message = buildWhatsAppInvoiceMessage(params.customerName, params.invoiceRef);
  const whatsappUrl = buildWhatsAppShareUrl(params.customerPhone, message);

  const generatePdfFn = deps.generatePdf ?? generateInvoicePdfFromElement;
  let pdfBlob: Blob;
  try {
    pdfBlob = await generatePdfFn(sheetEl);
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : 'Unable to render invoice PDF.';
    throw new Error(`PDF generation failed: ${reason}`);
  }

  if (!pdfBlob || pdfBlob.size === 0) {
    throw new Error('Generated PDF was empty. Please try again.');
  }

  const pdfFile = new File([pdfBlob], fileName, { type: 'application/pdf' });
  const nav =
    deps.navigatorRef !== undefined
      ? deps.navigatorRef
      : typeof navigator !== 'undefined'
      ? navigator
      : undefined;

  if (canSharePdfFile(pdfFile, nav) && nav && typeof nav.share === 'function') {
    try {
      await nav.share({
        title: `${params.docTitle} ${params.invoiceRef}`,
        text: message,
        files: [pdfFile],
      });
      return {
        status: 'shared',
        fileName,
        whatsappUrl,
        message,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          status: 'cancelled',
          fileName,
          whatsappUrl,
          message,
        };
      }
      const shareReason = err instanceof Error && err.message ? err.message : 'Sharing failed.';
      throw new Error(`Could not share invoice PDF: ${shareReason}`);
    }
  }

  // Fallback: file sharing is unsupported on this browser/device
  const downloadFn = deps.downloadBlob ?? triggerBlobDownload;
  const openUrlFn = deps.openUrl ?? openExternalLinkInNewTab;
  downloadFn(pdfBlob, fileName);
  openUrlFn(whatsappUrl);

  return {
    status: 'fallback_downloaded',
    fileName,
    whatsappUrl,
    message,
  };
}
