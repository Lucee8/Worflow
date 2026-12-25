/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CNCJob,
  CNCJobImage,
  CNCTool,
  Order,
  User,
} from './src/types';
import {
  CNC_JOB_ALLOWED_FIRESTORE_KEYS,
  CNC_MANAGER_RESTRICTED_KEYS,
  CNC_OPERATOR_EDITABLE_KEYS,
  CNC_SESSION_RUNNING_LABEL,
  buildCNCJobManagerUpdatePatch,
  buildOperatorCNCJobUpdatePatch,
  calculateMachineRunningTime,
  computeOperatorJobStats,
  diagnoseCNCJobWriteRuleIssue,
  evaluateTimeSessions,
  getJobRunningMinutes,
  getJobRunningTimeDisplay,
  getTimeSessionStatusLabel,
  hasJobPendingRunningSession,
  isTimeSessionUnfinished,
  normalizeJobTimeSessions,
  sanitizeCNCJobForFirestore,
  splitCNCJobMachiningMinutesByISTDate,
  sumCNCJobMachiningMinutesInRange,
} from './src/components/cncHelpers';
import {
  computeCNCDashboardMetrics,
  computeCNCQueueSummary,
  computeCNCReportSummary,
} from './src/components/cncDashboardDateFilter';
import {
  matchesQueueDateAndTimeFilter,
  matchesQueueMachineFilter,
} from './src/components/cncQueueDateTimeFilter';
import {
  CNC_INLINE_IMAGE_MAX_DATA_URL_LENGTH,
  deleteCNCJobImageFromStorage,
  detectImageFormatFromBytes,
  isInlineCNCJobImagePath,
  isInlineCNCJobImageUrl,
  normalizeMobileImageMimeType,
  prepareCNCJobImageForUpload,
  validateCNCJobImageFile,
  validateCNCProgramFile,
} from './src/db/firebaseStorage';
import { shouldAttemptAuthMapSyncForOperator } from './src/components/mrpSubscriptionGating';

function makeMockFile(name: string, type: string, sizeBytes = 1024): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 16));
  const file = new File([bytes], name, { type });
  if (file.size !== sizeBytes) {
    Object.defineProperty(file, 'size', { value: sizeBytes });
  }
  return file;
}

function makeSampleImage(id = 'img_1', overrides: Partial<CNCJobImage> = {}): CNCJobImage {
  return {
    id,
    fileName: `carving_${id}.png`,
    contentType: 'image/png',
    storagePath: `cnc-job-images/cnc_job_1/${id}_carving.png`,
    imageUrl: `https://firebasestorage.googleapis.com/v0/b/app/o/cnc-job-images%2F${id}.png`,
    size: 204800,
    uploadedAt: '2026-12-16T10:00:00.000Z',
    uploadedBy: 'Swapnil',
    ...overrides,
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

  it('sanitizes CNC jobs without images, with 1 image, and with multiple images (up to 20) while preserving .dxf/.nc fields', () => {
    const noImageJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        fileName: 'door_panel.dxf',
        fileUrl: 'https://firebasestorage.googleapis.com/v0/b/app/o/cnc-programs%2Fdoor_panel.dxf',
        storagePath: 'cnc-programs/cnc_job_1/123_door_panel.dxf',
        program_files_count: 1,
      }) as CNCJob & Record<string, unknown>
    );
    assert.equal('job_images' in noImageJob, false);
    assert.equal(noImageJob.fileName, 'door_panel.dxf');
    assert.equal(noImageJob.program_files_count, 1);

    const singleImageJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        job_images: [makeSampleImage('img_single')],
      }) as CNCJob & Record<string, unknown>
    );
    assert.equal(singleImageJob.job_images!.length, 1);
    assert.equal(singleImageJob.job_images![0].id, 'img_single');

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

  it('preserves existing job_images when updating unrelated job details and supports adding images on edit', () => {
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

    const withAddedImages = sanitizeCNCJobForFirestore({
      ...updatedJob,
      job_images: [...existingImages, makeSampleImage('img_c')],
    } as CNCJob & Record<string, unknown>);
    assert.equal(withAddedImages.job_images!.length, 3);
    assert.deepEqual(
      withAddedImages.job_images!.map((img) => img.id),
      ['img_a', 'img_b', 'img_c']
    );
  });

  it('includes job_images changes in buildOperatorCNCJobUpdatePatch without leaking restricted fields', () => {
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

  it('validates local firestore.rules and storage.rules enforce secure authenticated image & program-file permissions without public writes', () => {
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');

    assert.equal(firestoreRules.includes('function isValidCncJobImageItem(img)'), true);
    assert.equal(firestoreRules.includes('function isValidCncJobImageList(images)'), true);
    assert.equal(firestoreRules.includes("'job_images'"), true);
    assert.equal(storageRules.includes('match /cnc-programs/{allPaths=**}'), true);
    assert.equal(storageRules.includes('match /cnc-job-images/{allPaths=**}'), true);
    assert.equal(storageRules.includes('request.auth != null'), true);
    assert.equal(storageRules.includes("request.resource.contentType.matches('image/(jpeg|jpg|png|webp)')"), true);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*true\s*;/.test(storageRules), false);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*true\s*;/.test(firestoreRules), false);
  });
});

describe('CNC Machine Running Time Workflow (Optional Stop Time & Multi-Session)', () => {
  const DEFAULT_COST_CONFIG = {
    loanEmi: 30000,
    worker1Salary: 15000,
    worker2Salary: 15000,
    toolsConsumables: 5000,
    electricityMisc: 5000,
    workingDays: 26,
  };
  const NOW_DEC_16 = new Date('2026-12-16T15:00:00+05:30');

  it('allows Start Time without Stop Time as Running – Stop Time Pending and rejects invalid combinations', () => {
    const pendingRes = calculateMachineRunningTime('09:30', '', false);
    assert.equal(pendingRes.isValid, true);
    assert.equal(pendingRes.status, 'running');
    assert.equal(pendingRes.minutes, 0);
    assert.equal(pendingRes.formatted, '');

    const stopWithoutStart = calculateMachineRunningTime('', '13:45', false);
    assert.equal(stopWithoutStart.isValid, false);
    assert.equal(stopWithoutStart.status, 'invalid');

    const emptyBoth = calculateMachineRunningTime('', '', false);
    assert.equal(emptyBoth.isValid, false);
    assert.equal(emptyBoth.status, 'invalid');

    const sameTime = calculateMachineRunningTime('09:30', '09:30', false);
    assert.equal(sameTime.isValid, false);

    const backwardsSameDay = calculateMachineRunningTime('14:00', '09:00', false);
    assert.equal(backwardsSameDay.isValid, false);
  });

  it('supports creating a job with Start Time only, editing later to add Stop Time, and auto-completing the session', () => {
    // A. Creating job with Start Time only
    const draftStartOnly = evaluateTimeSessions([
      { id: 'session_1', start_time: '09:30', stop_time: '', is_overnight: false },
    ]);
    assert.equal(draftStartOnly.allValid, true);
    assert.equal(draftStartOnly.completedCount, 0);
    assert.equal(draftStartOnly.pendingCount, 1);
    assert.equal(draftStartOnly.hasPendingSessions, true);
    assert.equal(draftStartOnly.totalMinutes, 0);
    assert.equal(draftStartOnly.validSessions[0].status, 'running');
    assert.equal(draftStartOnly.validSessions[0].stop_time, '');
    assert.equal(draftStartOnly.validSessions[0].duration_minutes, 0);

    const savedPendingJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        id: 'pending_job_1',
        status: 'In Progress',
        start_time: '09:30',
        stop_time: '',
        machine_running_time: '',
        run_time_minutes: 0,
        completion_time_minutes: 0,
        time_sessions: draftStartOnly.validSessions,
      }) as CNCJob & Record<string, unknown>
    );

    assert.equal(hasJobPendingRunningSession(savedPendingJob), true);
    assert.equal(getJobRunningMinutes(savedPendingJob), 0);
    assert.equal(getJobRunningTimeDisplay(savedPendingJob), 'Running – Pending');
    assert.equal(getTimeSessionStatusLabel(savedPendingJob.time_sessions![0]), CNC_SESSION_RUNNING_LABEL);

    // B. Re-opening with Edit preserves Start Time & transitions session to Completed when Stop Time is added
    const reopenedDrafts = normalizeJobTimeSessions(savedPendingJob);
    assert.equal(reopenedDrafts.length, 1);
    assert.equal(reopenedDrafts[0].start_time, '09:30');
    assert.equal(reopenedDrafts[0].stop_time, '');
    assert.equal(reopenedDrafts[0].status, 'running');

    const stoppedEval = evaluateTimeSessions([
      { ...reopenedDrafts[0], stop_time: '13:45' },
    ]);
    assert.equal(stoppedEval.allValid, true);
    assert.equal(stoppedEval.completedCount, 1);
    assert.equal(stoppedEval.pendingCount, 0);
    assert.equal(stoppedEval.totalMinutes, 255);
    assert.equal(stoppedEval.totalFormatted, '04:15');
    assert.equal(stoppedEval.validSessions[0].status, 'completed');
    assert.equal(stoppedEval.validSessions[0].running_time, '04:15');

    const savedCompletedSessionJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        ...savedPendingJob,
        stop_time: '13:45',
        machine_running_time: stoppedEval.totalFormatted,
        run_time_minutes: stoppedEval.totalMinutes,
        completion_time_minutes: stoppedEval.totalMinutes,
        time_sessions: stoppedEval.validSessions,
      }) as CNCJob & Record<string, unknown>
    );
    assert.equal(hasJobPendingRunningSession(savedCompletedSessionJob), false);
    assert.equal(getJobRunningMinutes(savedCompletedSessionJob), 255);
    assert.equal(getJobRunningTimeDisplay(savedCompletedSessionJob), '04:15');
  });

  it('supports multiple sessions (mixed completed + pending) and overnight pending -> completed transitions', () => {
    // Session 1 completed (09:00 -> 11:00 = 120m) + Session 2 overnight started at 23:00 (pending)
    const mixedEval = evaluateTimeSessions([
      { id: 's1', start_time: '09:00', stop_time: '11:00', is_overnight: false },
      { id: 's2', start_time: '23:00', stop_time: '', is_overnight: true },
    ]);
    assert.equal(mixedEval.allValid, true);
    assert.equal(mixedEval.completedCount, 1);
    assert.equal(mixedEval.pendingCount, 1);
    assert.equal(mixedEval.totalMinutes, 120);
    assert.equal(mixedEval.totalFormatted, '02:00');
    assert.equal(isTimeSessionUnfinished(mixedEval.validSessions[1]), true);

    const mixedJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        id: 'mixed_overnight',
        job_date: '2026-12-16',
        machine_name: 'Big',
        start_time: '09:00',
        stop_time: '',
        machine_running_time: '02:00',
        run_time_minutes: 120,
        is_overnight: true,
        time_sessions: mixedEval.validSessions,
      }) as CNCJob & Record<string, unknown>
    );
    // Unfinished session #2 contributes 0; only completed session #1 (120m) counts
    assert.equal(hasJobPendingRunningSession(mixedJob), true);
    assert.equal(getJobRunningMinutes(mixedJob), 120);
    assert.deepEqual(splitCNCJobMachiningMinutesByISTDate(mixedJob), {
      '2026-12-16': 120,
    });

    // Next morning: Stop Time 02:00 entered on overnight Session 2
    const allDoneEval = evaluateTimeSessions([
      { id: 's1', start_time: '09:00', stop_time: '11:00', is_overnight: false },
      { id: 's2', start_time: '23:00', stop_time: '02:00', is_overnight: true },
    ]);
    assert.equal(allDoneEval.allValid, true);
    assert.equal(allDoneEval.completedCount, 2);
    assert.equal(allDoneEval.pendingCount, 0);
    assert.equal(allDoneEval.totalMinutes, 300); // 120 + 180
    assert.equal(allDoneEval.totalFormatted, '05:00');

    const completedOvernightJob = makeBaseJob({
      ...mixedJob,
      stop_time: '02:00',
      machine_running_time: allDoneEval.totalFormatted,
      run_time_minutes: allDoneEval.totalMinutes,
      time_sessions: allDoneEval.validSessions,
    });
    assert.deepEqual(splitCNCJobMachiningMinutesByISTDate(completedOvernightJob), {
      '2026-12-16': 180, // 120m morning + 60m (23:00..24:00)
      '2026-12-17': 120, // 120m (00:00..02:00)
    });
  });

  it('excludes unfinished sessions from Dashboard, Queue, Machine Filters, Operator Stats & Monthly Reports while preserving historical records', () => {
    const operator: User = {
      id: 'op_swapnil',
      name: 'Swapnil',
      email: 'swapnil@example.com',
      role: 'cnc_operator',
      initials: 'SW',
      status: 'ACTIVE',
      is_active: true,
      created_at: '2026-12-01T00:00:00Z',
    };

    const jobs: CNCJob[] = [
      // 1. Unfinished Start-Time-only job (even if stale legacy run_time_minutes was 240, must count as 0!)
      makeBaseJob({
        id: 'unfinished_pending_1',
        job_date: '2026-12-16',
        machine_name: 'Small',
        operator_id: 'op_swapnil',
        operator_name: 'Swapnil',
        status: 'In Progress',
        amount: 0,
        start_time: '10:00',
        stop_time: '',
        machine_running_time: '',
        run_time_minutes: 240,
        time_sessions: [
          {
            id: 's_pending',
            start_time: '10:00',
            stop_time: '',
            running_time: '',
            duration_minutes: 240, // deliberate corrupted/stale duration must NEVER be counted while pending!
            is_overnight: false,
            status: 'running',
          },
        ],
      }),
      // 2. Historical completed job with explicit sessions (Big machine, 180 mins = 3.0 hrs)
      makeBaseJob({
        id: 'hist_completed_1',
        job_date: '2026-12-16',
        completion_date: '2026-12-16',
        machine_name: 'Big',
        operator_id: 'op_swapnil',
        operator_name: 'Swapnil',
        status: 'Completed',
        amount: 3000,
        start_time: '08:00',
        stop_time: '11:00',
        machine_running_time: '03:00',
        run_time_minutes: 180,
        time_sessions: [
          {
            id: 's_hist_1',
            start_time: '08:00',
            stop_time: '11:00',
            running_time: '03:00',
            duration_minutes: 180,
            is_overnight: false,
          },
        ],
      }),
      // 3. Historical legacy duration-only job (no start/stop timestamps, 90 mins = 1.5 hrs on Small)
      makeBaseJob({
        id: 'hist_legacy_duration',
        job_date: '2026-12-16',
        completion_date: '2026-12-16',
        machine_name: 'Small',
        operator_id: 'op_swapnil',
        operator_name: 'Swapnil',
        status: 'Completed',
        amount: 1200,
        start_time: undefined,
        stop_time: undefined,
        machine_running_time: undefined,
        run_time_minutes: 90,
        time_sessions: undefined,
      }),
    ];

    // Dashboard metrics: Small = 1.5h (legacy), Big = 3.0h, Total = 4.5h (270m); pending contributes 0!
    const dash = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [] as Order[],
      cncTools: [] as CNCTool[],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: NOW_DEC_16,
    });
    assert.equal(dash.machiningMinutes, 270);
    assert.equal(dash.machiningHours, '4.5');
    assert.equal(dash.smallMachineHours, '1.5');
    assert.equal(dash.bigMachineHours, '3.0');
    assert.equal(dash.inProgressJobsCount, 1);
    assert.equal(dash.completedJobsCount, 2);

    // Monthly Report summary matches Dashboard totals identically
    const monthly = computeCNCReportSummary({
      cncJobs: jobs,
      startYMD: '2026-12-01',
      endYMD: '2026-12-31',
    });
    assert.equal(monthly.machiningMinutes, 270);
    assert.equal(monthly.smallMachineHours, '1.5');
    assert.equal(monthly.bigMachineHours, '3.0');
    assert.equal(monthly.completedJobsCount, 2);
    assert.equal(monthly.completedWorkValue, 4200);

    // Queue Summary matches
    const queueSummary = computeCNCQueueSummary({
      jobs,
      startYMD: '2026-12-16',
      endYMD: '2026-12-16',
    });
    assert.equal(queueSummary.machiningMinutes, 270);
    assert.equal(queueSummary.smallMachineHours, '1.5');
    assert.equal(queueSummary.bigMachineHours, '3.0');

    // Operator Stats: assigned=3, inProgress=1, completed=2, totalRunningMinutes=270 (pending excluded!)
    const opStats = computeOperatorJobStats(operator, jobs);
    assert.equal(opStats.assignedCount, 3);
    assert.equal(opStats.inProgressCount, 1);
    assert.equal(opStats.completedCount, 2);
    assert.equal(opStats.totalRunningMinutes, 270);
    assert.equal(opStats.totalRunningHHMM, '04:30');

    // Queue Machine & Date/Time filters include the running Start-Time-only job cleanly at its start time
    const pendingItem = {
      id: jobs[0].id,
      job_date: jobs[0].job_date,
      machine_name: jobs[0].machine_name,
      start_time: jobs[0].start_time,
      stop_time: jobs[0].stop_time,
      rawJob: jobs[0],
    };
    assert.equal(matchesQueueMachineFilter(pendingItem, 'Small'), true);
    assert.equal(matchesQueueMachineFilter(pendingItem, 'Big'), false);
    assert.equal(
      matchesQueueDateAndTimeFilter(
        pendingItem,
        {
          datePreset: 'today',
          customStartDate: '',
          customEndDate: '',
          startTime: '09:30',
          endTime: '10:30',
        },
        NOW_DEC_16
      ),
      true
    );
    assert.equal(sumCNCJobMachiningMinutesInRange(jobs[0], null, null), 0);
  });
});

describe('Mobile CNC Job Images Compatibility (iPhone Safari & Android Chrome)', () => {
  function makeBinaryMockFile(name: string, type: string, header: number[], sizeBytes?: number): File {
    const bytes = new Uint8Array(header);
    const file = new File([bytes], name, { type });
    if (sizeBytes !== undefined && file.size !== sizeBytes) {
      Object.defineProperty(file, 'size', { value: sizeBytes });
    }
    return file;
  }

  const JPEG_HEADER = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01];
  const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];
  const WEBP_HEADER = [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50];
  const HEIC_HEADER = [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63];
  const HEIF_MIF1_HEADER = [0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00];
  const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37];
  const EXE_HEADER = [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00];
  const SVG_HEADER = Array.from(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

  it('detects actual binary image formats and rejects disguised non-image binaries', () => {
    assert.equal(detectImageFormatFromBytes(new Uint8Array(JPEG_HEADER)), 'image/jpeg');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(PNG_HEADER)), 'image/png');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(WEBP_HEADER)), 'image/webp');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(HEIC_HEADER)), 'image/heic');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(HEIF_MIF1_HEADER)), 'image/heic');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(PDF_HEADER)), 'UNSUPPORTED_BINARY');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(EXE_HEADER)), 'UNSUPPORTED_BINARY');
    assert.equal(detectImageFormatFromBytes(new Uint8Array(SVG_HEADER)), 'UNSUPPORTED_BINARY');
  });

  it('normalizes mobile MIME aliases and rejects empty 0-byte cloud placeholders', () => {
    assert.equal(normalizeMobileImageMimeType('image/jpg'), 'image/jpeg');
    assert.equal(normalizeMobileImageMimeType('image/pjpeg'), 'image/jpeg');
    assert.equal(normalizeMobileImageMimeType('image/x-png'), 'image/png');
    assert.equal(normalizeMobileImageMimeType('image/heif; charset=binary'), 'image/heic');
    assert.equal(normalizeMobileImageMimeType('application/octet-stream'), '');
    assert.equal(normalizeMobileImageMimeType(''), '');

    const emptyFile = makeBinaryMockFile('IMG_0001.JPG', 'image/jpeg', [], 0);
    const emptyRes = validateCNCJobImageFile(emptyFile);
    assert.equal(emptyRes.isValid, false);
    assert.match(emptyRes.error || '', /empty \(0 bytes\)/i);
  });

  it('prepares laptop & mobile JPEG/PNG/WEBP files including missing MIME, extensionless Android picker files, and mismatched extensions', async () => {
    // Laptop JPEG with standard MIME
    const laptopJpg = makeBinaryMockFile('front_panel.jpg', 'image/jpeg', JPEG_HEADER);
    const prepLaptop = await prepareCNCJobImageForUpload(laptopJpg);
    assert.equal(prepLaptop.contentType, 'image/jpeg');
    assert.equal(prepLaptop.file.type, 'image/jpeg');
    assert.equal(prepLaptop.fileName, 'front_panel.jpg');

    // Mobile JPEG with empty MIME type
    const mobileNoMime = makeBinaryMockFile('IMG_2026.JPG', '', JPEG_HEADER);
    const prepNoMime = await prepareCNCJobImageForUpload(mobileNoMime);
    assert.equal(prepNoMime.contentType, 'image/jpeg');
    assert.equal(prepNoMime.file.type, 'image/jpeg');
    assert.equal(prepNoMime.fileName, 'IMG_2026.jpg');

    // Android Chrome octet-stream with PNG bytes
    const androidOctet = makeBinaryMockFile('photo_101.png', 'application/octet-stream', PNG_HEADER);
    const prepOctet = await prepareCNCJobImageForUpload(androidOctet);
    assert.equal(prepOctet.contentType, 'image/png');
    assert.equal(prepOctet.file.type, 'image/png');

    // Android Photo Picker extensionless WEBP
    const androidNoExt = makeBinaryMockFile('1000048291', 'image/webp', WEBP_HEADER);
    const prepNoExt = await prepareCNCJobImageForUpload(androidNoExt);
    assert.equal(prepNoExt.contentType, 'image/webp');
    assert.equal(prepNoExt.fileName, '1000048291.webp');

    // Real PNG bytes renamed to .jpg -> normalized to actual PNG format
    const renamedPng = makeBinaryMockFile('renamed.jpg', 'image/jpeg', PNG_HEADER);
    const prepRenamed = await prepareCNCJobImageForUpload(renamedPng);
    assert.equal(prepRenamed.contentType, 'image/png');
    assert.equal(prepRenamed.fileName, 'renamed.png');
  });

  it('validates HEIC handling cleanly and rejects spoofed PDF/EXE/SVG files disguised as .jpg', async () => {
    const heicFile = makeBinaryMockFile('IMG_5678.HEIC', 'image/heic', HEIC_HEADER);
    assert.equal(validateCNCJobImageFile(heicFile, { allowHeic: true }).isValid, true);
    assert.equal(validateCNCJobImageFile(heicFile, { allowHeic: false }).isValid, false);

    // Outside a browser canvas, HEIC conversion throws an actionable error instead of uploading invalid bytes
    await assert.rejects(
      () => prepareCNCJobImageForUpload(heicFile),
      /HEIC\/HEIF image/i
    );

    // Disguised non-images must always fail closed
    for (const [name, header] of [
      ['fake_pdf.jpg', PDF_HEADER],
      ['fake_exe.png', EXE_HEADER],
      ['fake_svg.webp', SVG_HEADER],
    ] as const) {
      await assert.rejects(
        () => prepareCNCJobImageForUpload(makeBinaryMockFile(name, 'image/jpeg', [...header])),
        /Invalid file content/i
      );
    }
  });

  it('clears legacy null operator-editable fields using deleteField sentinel and reconciles User-ID login_id authMap sessions', () => {
    const SENTINEL = { __deleteField: true };
    const nextJob = sanitizeCNCJobForFirestore(
      makeBaseJob({
        job_images: [makeSampleImage('img_mob_1')],
      }) as CNCJob & Record<string, unknown>
    );
    const patch = buildOperatorCNCJobUpdatePatch(
      nextJob,
      {
        ...makeBaseJob(),
        design_file_url: null,
        stop_time: null,
        amount: 2500,
      },
      () => SENTINEL
    );
    assert.deepEqual(patch.design_file_url, SENTINEL);
    assert.deepEqual(patch.stop_time, SENTINEL);
    assert.ok(Array.isArray(patch.job_images));
    assert.equal('amount' in patch, false);

    const operatorUser: User = {
      id: 'op_swapnil',
      login_id: 'swapnil.cnc',
      login_id_normalized: 'swapnil.cnc',
      name: 'Swapnil Operator',
      email: 'swapnil@realmail.com',
      role: 'cnc_operator',
      initials: 'SW',
      status: 'ACTIVE',
      is_active: true,
      created_at: '2026-12-01T00:00:00Z',
    };
    assert.equal(
      shouldAttemptAuthMapSyncForOperator({
        firebaseAuthUid: 'uid_op_1',
        firebaseAuthEmail: 'swapnil.cnc@staff.bhisesworkshop.local',
        currentUser: operatorUser,
        authMapLoaded: true,
        authMap: null,
      }),
      true
    );
    assert.equal(
      shouldAttemptAuthMapSyncForOperator({
        firebaseAuthUid: 'uid_op_1',
        firebaseAuthEmail: 'other.op@staff.bhisesworkshop.local',
        currentUser: operatorUser,
        authMapLoaded: true,
        authMap: null,
      }),
      false
    );
  });

  it('guards mobile firestore.rules pre-create operator read and keeps CNCJobImages FileList snapshot and hardened Storage rules snippet', () => {
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const storageRules = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
    const jobImagesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CNCJobImages.tsx'), 'utf8');

    assert.equal(
      firestoreRules.includes('resource == null || existing().operator_id == staffUserId()'),
      true
    );
    assert.equal(jobImagesSrc.includes('Array.from(e.target.files)'), true);
    assert.equal(
      jobImagesSrc.includes('firebase deploy --only storage'),
      true
    );
    assert.equal(
      storageRules.includes("request.resource.contentType.matches('image/(jpeg|jpg|png|webp)')"),
      true
    );
    assert.equal(storageRules.includes('request.resource.size <= 15 * 1024 * 1024'), true);
    assert.equal(storageRules.includes('isCNCManager()'), true);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*request\.auth\s*!=\s*null\s*;/.test(storageRules), false);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*true\s*;/.test(storageRules), false);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*true\s*;/.test(firestoreRules), false);
  });

  it('prevents non-Admin CNC Manager image updates from touching restricted billing/audit keys, locked amounts, id, or created_at', () => {
    const DELETE_SENTINEL = { __deleteField: true };
    const newImg = makeSampleImage('img_cam_1', {
      fileName: 'image.jpg',
      size: 848896,
      storagePath: 'cnc-job-images/cnc_job_064/img_cam_1_image.jpg',
    });

    const prevData: Record<string, unknown> = {
      id: 'cnc_job_064',
      job_number: 'CNC-2026-064',
      job_date: '2026-12-19',
      job_type: 'Carving',
      status: 'In Progress',
      machine_name: 'Small',
      amount: 1500,
      billing_status: 'invoiced',
      billing_date: '19-12-2026', // legacy non-YYYY-MM-DD restricted field
      invoiced_amount: 1500,
      paid_amount: null, // legacy null restricted field
      payment_transactions: [{ id: 'tx_1', amount: 500, note: null }],
      status_correction_reason: null,
      notes: 'Original notes',
      legacy_unused_field: 'old_val',
      created_at: ' 2026-12-19T08:00:00.000Z ',
    };

    const sanitized = sanitizeCNCJobForFirestore(
      {
        ...prevData,
        job_images: [newImg],
        updated_at: '2026-12-19T10:40:00.000Z',
      } as CNCJob & Record<string, unknown>,
      { preservedCreatedAt: prevData.created_at }
    );

    // Exact created_at string preserved (no trimming that would fail firestore.rules equality)
    assert.equal(sanitized.created_at, ' 2026-12-19T08:00:00.000Z ');

    const patch = buildCNCJobManagerUpdatePatch(sanitized, prevData, () => DELETE_SENTINEL);
    assert.deepEqual(patch.job_images, [newImg]);
    assert.equal('id' in patch, false);
    assert.equal('created_at' in patch, false);
    assert.equal('amount' in patch, false);
    for (const rKey of CNC_MANAGER_RESTRICTED_KEYS) {
      assert.equal(rKey in patch, false, `restricted key "${rKey}" must not be in manager update patch`);
    }
    assert.deepEqual(patch.legacy_unused_field, DELETE_SENTINEL);
  });

  it('preserves Firestore Timestamp-like created_at in sanitizeCNCJobForFirestore and diagnoses permission-denied causes accurately', () => {
    const tsLike = {
      seconds: 1766131200,
      nanoseconds: 500,
      toDate: () => new Date(1766131200 * 1000),
    };
    const sanitized = sanitizeCNCJobForFirestore(
      makeBaseJob({ id: 'cnc_job_ts' }) as CNCJob & Record<string, unknown>,
      { preservedCreatedAt: tsLike }
    );
    assert.equal(sanitized.created_at, tsLike);

    // Role mismatch & legacy null restricted field detection
    const reason1 = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_064',
      sanitizedJob: makeBaseJob({
        id: 'cnc_job_064',
        job_images: [makeSampleImage('img_cam_1', { fileName: 'image.jpg' })],
      }),
      prevData: { id: 'cnc_job_064', billing_status: null, status: 'In Progress' },
      patch: { job_images: [makeSampleImage('img_cam_1', { fileName: 'image.jpg' })] },
      actorId: 'u_mgr',
      actorRole: 'cnc_workshop',
      authMap: { userId: 'u_mgr', role: 'cnc_manager', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.ok(reason1?.includes('auth_map_role_mismatch:map=cnc_manager,ui=cnc_workshop'));
    assert.ok(reason1?.includes('legacy_null_billing_status'));

    // Completed status downgrade & locked amount diff detection
    const reason2 = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_064',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_064', status: 'In Progress' }),
      prevData: { id: 'cnc_job_064', status: 'Completed', billing_status: 'paid', amount: 1200 },
      patch: { status: 'In Progress', amount: 1500 },
      actorId: 'u_mgr',
      actorRole: 'cnc_workshop',
      authMap: { userId: 'u_mgr', role: 'cnc_workshop', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.ok(reason2?.includes('completed_status_downgrade'));
    assert.ok(reason2?.includes('locked_amount_diff'));

    // Invalid image path detection
    const reason3 = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_064',
      sanitizedJob: makeBaseJob({
        id: 'cnc_job_064',
        job_images: [makeSampleImage('img_bad', { storagePath: 'wrong-folder/bad.jpg' })],
      }),
      prevData: { id: 'cnc_job_064', status: 'In Progress' },
      actorId: 'u_admin',
      actorRole: 'admin',
      authMap: { userId: 'u_admin', role: 'admin', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.equal(reason3, 'invalid_image_path');
  });

  it('keeps firebaseService cleanUndefined Timestamp-safe and wires userAuthMap role alignment + diagnostics for CNC saves', () => {
    const svcSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/db/firebaseService.ts'), 'utf8');
    const tabSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CNCWorkshopTab.tsx'), 'utf8');

    assert.equal(svcSrc.includes('typeof maybeSpecial._methodName === \'string\''), true);
    assert.equal(svcSrc.includes('Object.getPrototypeOf(obj)'), true);
    assert.equal(svcSrc.includes('buildCNCJobManagerUpdatePatch('), true);
    assert.equal(svcSrc.includes('diagnoseCNCJobWriteRuleIssue('), true);
    assert.equal(svcSrc.includes("doc(db, 'userAuthMap', auth.currentUser.uid)"), true);
    assert.equal(tabSrc.includes('saveErr?.firebaseReason'), true);
  });

  it('supports CRM-style inline compressed images safely across helpers, sanitizer, diagnostics, rules, and UI', () => {
    const validJpegDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/';
    const validPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const validWebpDataUrl = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAv';
    const badSvgDataUrl = 'data:image/svg+xml;base64,PHN2Zy8+';
    const badHtmlDataUrl = 'data:text/html;base64,PHNjcmlwdD4=';
    const oversizeJpegDataUrl = `data:image/jpeg;base64,${'A'.repeat(CNC_INLINE_IMAGE_MAX_DATA_URL_LENGTH)}`;

    assert.equal(isInlineCNCJobImagePath('inline:cnc_job_1/img_1'), true);
    assert.equal(isInlineCNCJobImagePath('cnc-job-images/cnc_job_1/img_1.jpg'), false);
    assert.equal(isInlineCNCJobImageUrl(validJpegDataUrl), true);
    assert.equal(isInlineCNCJobImageUrl(validPngDataUrl), true);
    assert.equal(isInlineCNCJobImageUrl(validWebpDataUrl), true);
    assert.equal(isInlineCNCJobImageUrl(badSvgDataUrl), false);
    assert.equal(isInlineCNCJobImageUrl(badHtmlDataUrl), false);
    assert.equal(isInlineCNCJobImageUrl('https://firebasestorage.googleapis.com/v0/b/app/o/x.jpg'), false);

    // Sanitizer retains valid inline + legacy Storage images, strips SVG/oversized inline & Storage data: URLs
    const sanitized = sanitizeCNCJobForFirestore(
      makeBaseJob({
        job_images: [
          makeSampleImage('img_inline_ok', {
            contentType: 'image/jpeg',
            storagePath: 'inline:cnc_job_1/img_inline_ok',
            imageUrl: validJpegDataUrl,
            size: 32000,
          }),
          makeSampleImage('img_storage_ok'),
          makeSampleImage('img_svg_blocked', {
            contentType: 'image/svg+xml',
            storagePath: 'inline:cnc_job_1/img_svg_blocked',
            imageUrl: badSvgDataUrl,
          }),
          makeSampleImage('img_oversize_blocked', {
            contentType: 'image/jpeg',
            storagePath: 'inline:cnc_job_1/img_oversize_blocked',
            imageUrl: oversizeJpegDataUrl,
          }),
          makeSampleImage('img_storage_data_blocked', {
            contentType: 'image/jpeg',
            storagePath: 'cnc-job-images/cnc_job_1/bad.jpg',
            imageUrl: validJpegDataUrl,
          }),
        ],
      }) as CNCJob & Record<string, unknown>
    );
    assert.deepEqual(
      sanitized.job_images?.map((img) => img.id),
      ['img_inline_ok', 'img_storage_ok']
    );

    // Diagnostics accept valid inline + Storage images, flag invalid/oversize/budget breaches
    assert.equal(
      diagnoseCNCJobWriteRuleIssue({
        jobId: 'cnc_job_1',
        sanitizedJob: sanitized,
        prevData: { id: 'cnc_job_1', status: 'In Progress' },
        actorId: 'u_admin',
        actorRole: 'admin',
        authMap: { userId: 'u_admin', role: 'admin', status: 'ACTIVE' },
        authMapLookupSucceeded: true,
      }),
      null
    );
    assert.equal(
      diagnoseCNCJobWriteRuleIssue({
        jobId: 'cnc_job_1',
        sanitizedJob: makeBaseJob({
          job_images: [
            makeSampleImage('img_bad_svg', {
              storagePath: 'inline:cnc_job_1/img_bad_svg',
              imageUrl: badSvgDataUrl,
            }),
          ],
        }),
        prevData: { id: 'cnc_job_1', status: 'In Progress' },
        actorId: 'u_admin',
        actorRole: 'admin',
        authMap: { userId: 'u_admin', role: 'admin', status: 'ACTIVE' },
        authMapLookupSucceeded: true,
      }),
      'invalid_inline_image_url'
    );
    assert.equal(
      diagnoseCNCJobWriteRuleIssue({
        jobId: 'cnc_job_1',
        sanitizedJob: makeBaseJob({
          job_images: [
            makeSampleImage('img_big_1', {
              storagePath: 'inline:cnc_job_1/img_big_1',
              imageUrl: `data:image/jpeg;base64,${'A'.repeat(300_000)}`,
            }),
            makeSampleImage('img_big_2', {
              storagePath: 'inline:cnc_job_1/img_big_2',
              imageUrl: `data:image/jpeg;base64,${'A'.repeat(300_000)}`,
            }),
            makeSampleImage('img_big_3', {
              storagePath: 'inline:cnc_job_1/img_big_3',
              imageUrl: `data:image/jpeg;base64,${'A'.repeat(200_000)}`,
            }),
          ],
        }),
        prevData: { id: 'cnc_job_1', status: 'In Progress' },
        actorId: 'u_admin',
        actorRole: 'admin',
        authMap: { userId: 'u_admin', role: 'admin', status: 'ACTIVE' },
        authMapLookupSucceeded: true,
      }),
      'inline_images_too_large'
    );

    // Contract checks on firestore.rules, CNCJobImages.tsx, and CNCWorkshopTab.tsx
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const jobImagesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CNCJobImages.tsx'), 'utf8');
    const tabSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CNCWorkshopTab.tsx'), 'utf8');

    assert.equal(firestoreRules.includes("sp[0:7] == 'inline:'"), true);
    assert.equal(firestoreRules.includes("url[0:23] == 'data:image/jpeg;base64,'"), true);
    assert.equal(firestoreRules.includes("url[0:22] == 'data:image/png;base64,'"), true);
    assert.equal(firestoreRules.includes("url[0:23] == 'data:image/webp;base64,'"), true);
    assert.equal(firestoreRules.includes("sp[0:15] == 'cnc-job-images/'"), true);
    assert.equal(firestoreRules.includes('data:image/svg'), false);
    assert.equal(/allow\s+(read,\s*)?write\s*:\s*if\s*true\s*;/.test(firestoreRules), false);

    assert.equal(jobImagesSrc.includes('accept="image/*"'), true);
    assert.equal(jobImagesSrc.includes('<label'), true);
    assert.equal(jobImagesSrc.includes('compressImageToInlineDataUrl('), true);

    assert.equal(tabSrc.includes('handleAddPreparedJobImages'), true);
    assert.equal(tabSrc.includes('inline:${safeJobIdForPath}/${imageId}'), true);
    assert.equal(tabSrc.includes("startsWith('blob:')"), true);
  });

  it('guards auth-to-Firestore identity checks for Super Admin, verified owner, unverified owner, and staff diagnostics', () => {
    const loginSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/LoginScreen.tsx'), 'utf8');
    const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/db/firebase.ts'), 'utf8');
    const svcSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/db/firebaseService.ts'), 'utf8');
    const tabSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CNCWorkshopTab.tsx'), 'utf8');

    // LoginScreen checks verified Firebase Auth owner email instead of stale admin@bhisesworkshop.com
    assert.equal(loginSrc.includes("auth.currentUser?.emailVerified && isOwnerEmail(auth.currentUser?.email)"), true);
    assert.equal(loginSrc.includes("emailLower === 'admin@bhisesworkshop.com'"), false);

    // firebase.ts must not mask emailVerified=false with `|| true` or fake fallback email
    assert.equal(firebaseSrc.includes('emailVerified: auth.currentUser?.emailVerified || true'), false);
    assert.equal(firebaseSrc.includes("email: auth.currentUser?.email || 'admin@bhisesworkshop.com'"), false);

    // firebaseService.ts rethrows permission-denied on getDocFromServer and surfaces auth context
    assert.equal(svcSrc.includes('if (isPermissionDeniedError(serverReadErr))'), true);
    assert.equal(svcSrc.includes('authMapLookupErrorCode'), true);
    assert.equal(svcSrc.includes('tagged.firebaseAuthContext ='), true);
    assert.equal(tabSrc.includes('authContext: saveErr?.firebaseAuthContext || null'), true);

    // Verified owner (luceecode@gmail.com) with stored role=admin and activityRole=super_admin is allowed
    assert.equal(
      diagnoseCNCJobWriteRuleIssue({
        jobId: 'cnc_job_92bf0697',
        sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697' }),
        prevData: { id: 'cnc_job_92bf0697', status: 'In Progress' },
        actorId: 'user_lucee_gmail',
        actorRole: 'admin',
        actorAuthUid: 'uid_owner',
        activityRole: 'super_admin',
        authUid: 'uid_owner',
        authEmail: 'luceecode@gmail.com',
        authEmailVerified: true,
        authMap: { userId: 'user_lucee_gmail', role: 'admin', status: 'ACTIVE' },
        authMapLookupSucceeded: true,
      }),
      null
    );

    // Unverified owner email with active bound admin map flags activity_role_mismatch
    // without falsely raising owner_email_unverified (supports UID+Password owner sessions).
    const boundUnverifiedReason = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_92bf0697',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697' }),
      prevData: { id: 'cnc_job_92bf0697', status: 'In Progress' },
      actorId: 'user_lucee_gmail',
      actorRole: 'admin',
      actorAuthUid: 'uid_owner',
      activityRole: 'super_admin',
      authUid: 'uid_owner',
      authEmail: 'luceecode@gmail.com',
      authEmailVerified: false,
      authMap: { userId: 'user_lucee_gmail', role: 'admin', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.ok(boundUnverifiedReason?.includes('activity_role_mismatch:map=admin,activity=super_admin'));
    assert.equal(boundUnverifiedReason?.includes('owner_email_unverified'), false);

    // Unverified owner email without an active bound admin map (or with mismatched UID) flags owner_email_unverified
    const unboundUnverifiedReason = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_92bf0697',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697' }),
      prevData: { id: 'cnc_job_92bf0697', status: 'In Progress' },
      actorId: 'user_lucee_gmail',
      actorRole: 'admin',
      actorAuthUid: 'uid_owner',
      activityRole: 'super_admin',
      authUid: 'uid_owner',
      authEmail: 'luceecode@gmail.com',
      authEmailVerified: false,
      authMap: null,
      authMapLookupSucceeded: true,
    });
    assert.ok(unboundUnverifiedReason?.includes('owner_email_unverified'));

    // authMap read failure and actor UID mismatch are surfaced instead of returning null
    const lookupFailReason = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_92bf0697',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697' }),
      prevData: { id: 'cnc_job_92bf0697', status: 'In Progress' },
      actorId: 'u_sa',
      actorRole: 'super_admin',
      actorAuthUid: 'stale_uid',
      authUid: 'live_uid',
      authMapLookupSucceeded: false,
      authMapLookupErrorCode: 'permission-denied',
    });
    assert.ok(lookupFailReason?.includes('auth_map_read_failed:permission-denied'));
    assert.ok(lookupFailReason?.includes('actor_uid_mismatch'));

    // Non-image job field validation catches invalid job_date and start_time
    const badFieldReason = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_92bf0697',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697', job_date: '19-12-2026', start_time: '9:5' }),
      prevData: { id: 'cnc_job_92bf0697', status: 'In Progress' },
      actorId: 'u_sa',
      actorRole: 'super_admin',
      authMap: { userId: 'u_sa', role: 'super_admin', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.ok(badFieldReason?.includes('invalid_job_date'));
    assert.ok(badFieldReason?.includes('invalid_start_time'));
  });

  it('keeps update_cnc_job_batch rules under Firestore expression budget with guarded image validation across 0, single, and multiple images', () => {
    const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

    // 1. Eager `let` bindings must NOT run before `img is map` in isValidCncJobImageItem
    const imgItemFn = firestoreRules.match(/function isValidCncJobImageItem\(img\)\s*\{[\s\S]*?\n    \}/)?.[0] || '';
    assert.equal(imgItemFn.includes('return img is map && isValidCncJobImageMap(img);'), true);
    assert.equal(imgItemFn.includes('let '), false);

    // 2. isValidCncJobCore caches data.keys() once and avoids repeated !data.keys().hasAny(...)
    const coreFn = firestoreRules.match(/function isValidCncJobCore\(data\)\s*\{[\s\S]*?\n    \}/)?.[0] || '';
    assert.ok(coreFn.length > 0, 'isValidCncJobCore must exist');
    assert.equal((coreFn.match(/data\.keys\(\)/g) || []).length, 1);
    assert.equal((coreFn.match(/hasAny\(/g) || []).length, 0);

    // 3. All 63 allowed keys in firestore.rules still match CNC_JOB_ALLOWED_FIRESTORE_KEYS 1-to-1
    const hasOnlyMatch = coreFn.match(/hasOnly\(\[([\s\S]*?)\]\)/);
    assert.ok(hasOnlyMatch, 'isValidCncJobCore must enforce hasOnly allowlist');
    const ruleKeys = [...hasOnlyMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.equal(ruleKeys.length, CNC_JOB_ALLOWED_FIRESTORE_KEYS.length);
    assert.deepEqual(
      [...ruleKeys].sort(),
      [...CNC_JOB_ALLOWED_FIRESTORE_KEYS].sort()
    );

    // 4. allow update uses chunked diff-aware image validation; allow create remains full validation
    assert.equal(firestoreRules.includes('isValidCncJobImageListUpdate(incoming().job_images, existing())'), true);
    assert.equal(firestoreRules.includes('function isValidCncJobImageChunk('), true);
    assert.equal(firestoreRules.includes('function isValidCncJobImageSlot('), true);
    assert.equal(firestoreRules.includes('prev is list && prev == images'), true);
    assert.equal(firestoreRules.includes('prev is list && i < prev.size() && images[i] == prev[i]'), false);
    assert.equal(firestoreRules.includes('hasPrevList && i < prev.size() && images[i] == prev[i]'), true);

    // 5. Controlled 4-case payload comparison matching update_cnc_job_batch
    const existingStorageImg = makeSampleImage('img_legacy_1', {
      fileName: 'old_photo.jpg',
      contentType: 'image/jpeg',
      storagePath: 'cnc-job-images/cnc_job_92bf0697/img_legacy_1_old_photo.jpg',
      imageUrl: 'https://firebasestorage.googleapis.com/v0/b/myworkshop-orderflow.firebasestorage.app/o/cnc-job-images%2Fcnc_job_92bf0697%2Fimg_legacy_1_old_photo.jpg?alt=media&token=abc',
    });
    const newInlineImg1 = makeSampleImage('img_new_1', {
      fileName: 'camera_1.jpg',
      contentType: 'image/jpeg',
      storagePath: 'inline:cnc_job_92bf0697/img_new_1',
      imageUrl: `data:image/jpeg;base64,${'A'.repeat(40_000)}`,
      size: 30_000,
    });
    const newInlineImg2 = makeSampleImage('img_new_2', {
      fileName: 'camera_2.jpg',
      contentType: 'image/jpeg',
      storagePath: 'inline:cnc_job_92bf0697/img_new_2',
      imageUrl: `data:image/jpeg;base64,${'B'.repeat(40_000)}`,
      size: 30_000,
    });
    const badSvgImg = makeSampleImage('img_bad_svg', {
      fileName: 'evil.svg',
      contentType: 'image/svg+xml',
      storagePath: 'inline:cnc_job_92bf0697/img_bad_svg',
      imageUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
    });

    const prevJob = makeBaseJob({
      id: 'cnc_job_92bf0697',
      operator_id: 'user_be604f44',
      job_images: [existingStorageImg],
    });

    const scenarios: Array<[string, CNCJob]> = [
      ['no image changes', makeBaseJob({ id: 'cnc_job_92bf0697', operator_id: 'user_be604f44', notes: 'Updated note' })],
      ['one existing Storage image', makeBaseJob({ id: 'cnc_job_92bf0697', operator_id: 'user_be604f44', job_images: [existingStorageImg] })],
      ['one newly selected inline image', makeBaseJob({ id: 'cnc_job_92bf0697', operator_id: 'user_be604f44', job_images: [newInlineImg1] })],
      ['multiple mixed images', makeBaseJob({ id: 'cnc_job_92bf0697', operator_id: 'user_be604f44', job_images: [existingStorageImg, newInlineImg1, newInlineImg2] })],
    ];

    for (const [label, candidate] of scenarios) {
      const sanitized = sanitizeCNCJobForFirestore(candidate as CNCJob & Record<string, unknown>, {
        preservedCreatedAt: prevJob.created_at,
      });
      const reason = diagnoseCNCJobWriteRuleIssue({
        jobId: 'cnc_job_92bf0697',
        sanitizedJob: sanitized,
        prevData: prevJob as unknown as Record<string, unknown>,
        actorId: 'user_sa',
        actorRole: 'super_admin',
        authUid: 'rzHZXH4RQrdgYFGELoPpgue2iXg2',
        authMap: { userId: 'user_sa', role: 'super_admin', status: 'ACTIVE' },
        authMapLookupSucceeded: true,
      });
      assert.equal(reason, null, `Scenario "${label}" should pass diagnostics`);
    }

    // 6. Malicious SVG inline image is still rejected when newly added or modified
    const badReason = diagnoseCNCJobWriteRuleIssue({
      jobId: 'cnc_job_92bf0697',
      sanitizedJob: makeBaseJob({ id: 'cnc_job_92bf0697', job_images: [existingStorageImg, badSvgImg] }),
      prevData: prevJob as unknown as Record<string, unknown>,
      actorId: 'user_sa',
      actorRole: 'super_admin',
      authMap: { userId: 'user_sa', role: 'super_admin', status: 'ACTIVE' },
      authMapLookupSucceeded: true,
    });
    assert.equal(badReason, 'invalid_inline_image_url');
  });
});

