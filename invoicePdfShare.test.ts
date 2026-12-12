/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInvoicePdfFilename,
  buildWhatsAppInvoiceMessage,
  buildWhatsAppShareUrl,
  canSharePdfFile,
  shareInvoicePdfViaWhatsApp,
} from './src/components/invoicePdfShareHelpers';

test('buildInvoicePdfFilename creates dynamic invoice PDF names safely', () => {
  assert.equal(
    buildInvoicePdfFilename('Invoice', 'QT-26-12-012'),
    'Invoice_QT-26-12-012.pdf'
  );
  assert.equal(
    buildInvoicePdfFilename('Estimate', 'QT-26-12-099'),
    'Estimate_QT-26-12-099.pdf'
  );
  assert.equal(
    buildInvoicePdfFilename('Invoice', 'QT/26 12:012'),
    'Invoice_QT_26_12_012.pdf'
  );
});

test('buildWhatsAppInvoiceMessage produces the exact required Bhisez Furniture message', () => {
  const msg = buildWhatsAppInvoiceMessage('Rajesh Sharma', 'QT-26-12-012');
  assert.equal(
    msg,
    [
      'Hello Rajesh Sharma,',
      '',
      'Please find your invoice from Bhisez Furniture.',
      '',
      'Invoice No: QT-26-12-012',
      '',
      'Thank you for choosing Bhisez Furniture!',
    ].join('\n')
  );

  const fallbackNameMsg = buildWhatsAppInvoiceMessage('   ', 'QT-26-12-012');
  assert.match(fallbackNameMsg, /^Hello Customer,/);
});

test('buildWhatsAppShareUrl strips non-digits from customer phone and encodes message', () => {
  const urlWithPhone = buildWhatsAppShareUrl('+91 98765-43210', 'Hello Test');
  assert.equal(
    urlWithPhone,
    'https://api.whatsapp.com/send?phone=919876543210&text=Hello%20Test'
  );

  const urlWithoutPhone = buildWhatsAppShareUrl('', 'Hello Test');
  assert.equal(
    urlWithoutPhone,
    'https://api.whatsapp.com/send?text=Hello%20Test'
  );
});

test('canSharePdfFile checks navigator.canShare({ files: [pdfFile] }) safely', () => {
  const file = new File([new Blob(['%PDF-1.4'], { type: 'application/pdf' })], 'Invoice_QT-1.pdf', {
    type: 'application/pdf',
  });

  assert.equal(canSharePdfFile(file, undefined), false);
  assert.equal(
    canSharePdfFile(file, {
      share: async () => {},
      canShare: (data?: ShareData) => Boolean(data?.files && data.files.length === 1),
    }),
    true
  );
  assert.equal(
    canSharePdfFile(file, {
      share: async () => {},
      canShare: () => {
        throw new Error('unsupported');
      },
    }),
    false
  );
});

test('shareInvoicePdfViaWhatsApp uses native Web Share API with PDF File when supported', async () => {
  const fakeElement = {} as HTMLElement;
  const fakePdfBlob = new Blob(['%PDF-1.4 test content'], { type: 'application/pdf' });

  let sharedData: ShareData | undefined;
  let fallbackDownloaded = false;
  let openedUrl = '';

  const outcome = await shareInvoicePdfViaWhatsApp(
    {
      elementId: 'estimate-print-sheet',
      docTitle: 'Invoice',
      invoiceRef: 'QT-26-12-012',
      customerName: 'Sneha Patil',
      customerPhone: '9876543210',
    },
    {
      getElementById: (id) => (id === 'estimate-print-sheet' ? fakeElement : null),
      generatePdf: async () => fakePdfBlob,
      navigatorRef: {
        canShare: (data?: ShareData) => Boolean(data?.files?.length),
        share: async (data?: ShareData) => {
          sharedData = data;
        },
      },
      downloadBlob: () => {
        fallbackDownloaded = true;
      },
      openUrl: (u) => {
        openedUrl = u;
      },
    }
  );

  assert.equal(outcome.status, 'shared');
  assert.equal(outcome.fileName, 'Invoice_QT-26-12-012.pdf');
  assert.equal(fallbackDownloaded, false);
  assert.equal(openedUrl, '');
  assert.ok(sharedData?.files && sharedData.files.length === 1);
  assert.equal(sharedData.files[0].name, 'Invoice_QT-26-12-012.pdf');
  assert.equal(sharedData.files[0].type, 'application/pdf');
  assert.match(sharedData.text || '', /Hello Sneha Patil,/);
  assert.match(sharedData.text || '', /Invoice No: QT-26-12-012/);
});

test('shareInvoicePdfViaWhatsApp handles AbortError cancellation gracefully without throwing', async () => {
  const fakeElement = {} as HTMLElement;
  const fakePdfBlob = new Blob(['%PDF-1.4 test'], { type: 'application/pdf' });

  const outcome = await shareInvoicePdfViaWhatsApp(
    {
      docTitle: 'Invoice',
      invoiceRef: 'QT-26-12-012',
      customerName: 'Sneha Patil',
      customerPhone: '9876543210',
    },
    {
      getElementById: () => fakeElement,
      generatePdf: async () => fakePdfBlob,
      navigatorRef: {
        canShare: () => true,
        share: async () => {
          const err = new Error('Share canceled');
          err.name = 'AbortError';
          throw err;
        },
      },
    }
  );

  assert.equal(outcome.status, 'cancelled');
});

test('shareInvoicePdfViaWhatsApp downloads PDF and opens WhatsApp URL when file sharing is unsupported', async () => {
  const fakeElement = {} as HTMLElement;
  const fakePdfBlob = new Blob(['%PDF-1.4 fallback'], { type: 'application/pdf' });

  let downloadedFileName = '';
  let downloadedBlobSize = 0;
  let openedUrl = '';

  const outcome = await shareInvoicePdfViaWhatsApp(
    {
      docTitle: 'Invoice',
      invoiceRef: 'QT-26-12-055',
      customerName: 'Vikram Joshi',
      customerPhone: '+91 9988776655',
    },
    {
      getElementById: () => fakeElement,
      generatePdf: async () => fakePdfBlob,
      navigatorRef: {
        canShare: () => false,
        share: async () => {
          throw new Error('Should not be called');
        },
      },
      downloadBlob: (blob, name) => {
        downloadedBlobSize = blob.size;
        downloadedFileName = name;
      },
      openUrl: (url) => {
        openedUrl = url;
      },
    }
  );

  assert.equal(outcome.status, 'fallback_downloaded');
  assert.equal(downloadedFileName, 'Invoice_QT-26-12-055.pdf');
  assert.ok(downloadedBlobSize > 0);
  assert.match(openedUrl, /^https:\/\/api\.whatsapp\.com\/send\?phone=919988776655&text=/);
  assert.match(decodeURIComponent(openedUrl), /Hello Vikram Joshi,/);
  assert.match(decodeURIComponent(openedUrl), /Invoice No: QT-26-12-055/);
});

test('shareInvoicePdfViaWhatsApp surfaces meaningful errors when sheet missing or PDF generation fails', async () => {
  await assert.rejects(
    () =>
      shareInvoicePdfViaWhatsApp(
        {
          docTitle: 'Invoice',
          invoiceRef: 'QT-1',
          customerName: 'Test',
        },
        {
          getElementById: () => null,
        }
      ),
    /Invoice preview sheet is not ready/
  );

  await assert.rejects(
    () =>
      shareInvoicePdfViaWhatsApp(
        {
          docTitle: 'Invoice',
          invoiceRef: 'QT-1',
          customerName: 'Test',
        },
        {
          getElementById: () => ({} as HTMLElement),
          generatePdf: async () => {
            throw new Error('Canvas tainted');
          },
        }
      ),
    /PDF generation failed: Canvas tainted/
  );
});
