/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CNCJob, CNCJobImage } from './src/types';
import {
  CNC_JOB_ALLOWED_FIRESTORE_KEYS,
  CNC_OPERATOR_EDITABLE_KEYS,
  buildOperatorCNCJobUpdatePatch,
  sanitizeCNCJobForFirestore,
} from './src/components/cncHelpers';
import {
  deleteCNCJobImageFromStorage,
  validateCNCJobImageFile,
  validateCNCProgramFile,
} from './src/db/firebaseStorage';

function makeMockFile(name: string, type: string, sizeBytes = 1024): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 16));
  const file = new File([bytes], name, { type });
  if (file.size !== sizeBytes) {
    Object.defineProperty(file, 'size', { value: sizeBytes });
  }
  return file;
}

function makeSampleImage(id = 'img_1'): CNCJobImage {
  return {
    id,
    fileName: `carving_${id}.png`,
    contentType: 'image/png',
    storagePath: `cnc-job-images/cnc_job_1/${id}_carving.png`,
    imageUrl: `https://firebasestorage.googleapis.com/v0/b/app/o/cnc-job-images%2F${id}.png`,
    size: 204800,
    uploadedAt: '2026-12-16T10:00:00.000Z',
    uploadedBy: 'Swapnil',
  };
}

function makeBaseJob(overrides: Partial<CNCJob> = {}): CNCJob {
  return {
    id: 'cnc_job_1',
    job_number: 'CNC-2026-001',
    job_date: '2026-12-16',
    product_name: 'Teak Mandir Panel',
    material: 'Teak Wood',
    dimensions: '48x24x1.5',
    job_type: 'Carving',
    machine_name: 'Small',
    tool_name: 'Ball nose 6 mm',
    run_time_minutes: 90,
    operator_id: 'op_1',
    operator_name: 'Swapnil',
    amount: 1500,
    status: 'In Progress',
    created_at: '2026-12-16T09:00:00.000Z',
    created_by: 'admin_1',
    ...overrides,
  };
}

describe('CNC Job Images Upload Validation & Separation', () => {
  it('accepts JPG, JPEG, PNG, and WEBP image files cleanly', () => {
    for (const [name, mime, expectedContentType] of [
      ['panel_ref.jpg', 'image/jpeg', 'image/jpeg'],
      ['PANEL_FRONT.JPEG', 'image/jpeg', 'image/jpeg'],
      ['detail_shot.png', 'image/png', 'image/png'],
      ['finish_view.webp', 'image/webp', 'image/webp'],
    ] as const) {
      const res = validateCNCJobImageFile(makeMockFile(name, mime, 500_000));
      assert.equal(res.isValid, true, `Expected ${name} to be valid`);
      assert.equal(res.contentType, expectedContentType);
    }
  });

  it('rejects CNC program files (.dxf / .nc), unsupported extensions, mismatched MIME types, and files over 15MB', () => {
    assert.equal(validateCNCJobImageFile(makeMockFile('program.dxf', 'application/dxf')).isValid, false);
    assert.equal(validateCNCJobImageFile(makeMockFile('program.nc', 'text/plain')).isValid, false);
    assert.equal(validateCNCJobImageFile(makeMockFile('spec.pdf', 'application/pdf')).isValid, false);
    assert.equal(validateCNCJobImageFile(makeMockFile('fake.png', 'application/x-msdownload')).isValid, false);
    assert.equal(
      validateCNCJobImageFile(makeMockFile('huge.jpg', 'image/jpeg', 16 * 1024 * 1024)).isValid,
      false
    );
  });

  it('keeps CNC Program File validator strictly limited to .dxf / .nc and rejects images', () => {
    assert.equal(validateCNCProgramFile(makeMockFile('cut.dxf', 'application/dxf')).isValid, true);
    assert.equal(validateCNCProgramFile(makeMockFile('cut.nc', 'text/plain')).isValid, true);
    assert.equal(validateCNCProgramFile(makeMockFile('photo.jpg', 'image/jpeg')).isValid, false);
    assert.equal(validateCNCProgramFile(makeMockFile('photo.png', 'image/png')).isValid, false);
    assert.equal(validateCNCProgramFile(makeMockFile('photo.webp', 'image/webp')).isValid, false);
  });

  it('guards deleteCNCJobImageFromStorage so non cnc-job-images/ paths (such as cnc-programs/) are never deleted', async () => {
    assert.equal(await deleteCNCJobImageFromStorage('cnc-programs/job_1/program.dxf'), false);
    assert.equal(await deleteCNCJobImageFromStorage(''), false);
    assert.equal(await deleteCNCJobImageFromStorage(undefined), false);
  });
});

describe('CNC Job Images Firestore Sanitization, Preservation & Permissions', () => {
  it('registers job_images in Firestore allowlists and operator editable keys', () => {
    assert.equal(CNC_JOB_ALLOWED_FIRESTORE_KEYS.includes('job_images'), true);
    assert.equal(CNC_OPERATOR_EDITABLE_KEYS.includes('job_images'), true);
  });

  it('sanitizes job_images entries, strips invalid entries, and caps at 20 images', () => {
    const validImages = Array.from({ length: 22 }, (_, i) => makeSampleImage(`img_${i + 1}`));
    const job = makeBaseJob({
      job_images: [
        ...validImages,
        {
          id: '',
          fileName: 'broken.png',
          contentType: 'image/png',
          storagePath: '',
          imageUrl: '',
          size: 10,
          uploadedAt: '',
        },
      ],
    });

    const sanitized = sanitizeCNCJobForFirestore(job as CNCJob & Record<string, unknown>);
    assert.ok(Array.isArray(sanitized.job_images));
    assert.equal(sanitized.job_images!.length, 20);
    assert.equal(sanitized.job_images![0].id, 'img_1');
    assert.equal(sanitized.job_images![19].id, 'img_20');
  });

  it('preserves existing job_images when updating unrelated job details', () => {
    const existingImages = [makeSampleImage('img_a'), makeSampleImage('img_b')];
    const originalJob = makeBaseJob({
      job_images: existingImages,
      notes: 'Initial notes',
    });

    const updatedJob = sanitizeCNCJobForFirestore({
      ...originalJob,
      notes: 'Updated notes after spindle check',
      status: 'Completed',
    } as CNCJob & Record<string, unknown>);

    assert.deepEqual(updatedJob.job_images, existingImages);
    assert.equal(updatedJob.notes, 'Updated notes after spindle check');
    assert.equal(updatedJob.status, 'Completed');
  });

  it('includes job_images changes in buildOperatorCNCJobUpdatePatch', () => {
    const prevImages = [makeSampleImage('img_1')];
    const nextImages = [makeSampleImage('img_1'), makeSampleImage('img_2')];

    const sanitizedNext = sanitizeCNCJobForFirestore(
      makeBaseJob({ job_images: nextImages }) as CNCJob & Record<string, unknown>
    );

    const patch = buildOperatorCNCJobUpdatePatch(sanitizedNext, {
      ...makeBaseJob({ job_images: prevImages }),
    });

    assert.deepEqual(patch.job_images, nextImages);
    assert.equal('amount' in patch, false);
  });
});
