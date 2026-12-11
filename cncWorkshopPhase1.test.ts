/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CNCJob,
  CNCTool,
  Order,
} from './src/types';
import {
  CNC_DATE_FILTER_OPTIONS,
  buildCNCStatusCorrectionAuditBundle,
  canRoleModifyCNCAmount,
  canRoleModifyCostConfig,
  canRolePurgeCNCJob,
  canRoleSoftDeleteCNCJob,
  computeCNCDashboardMetrics,
  deduplicateCNCJobs,
  detectSuspectedDuplicateCNCJobs,
  getCNCDateFilterBounds,
  getJobCompletionDateIST,
  resolveConfirmedOrderCNCAmount,
  sanitizeCostConfigToOperationalTarget,
  validateCNCStatusTransition,
} from './src/components/cncDashboardDateFilter';
import {
  filterCNCJobsByReportingDimension,
  matchesQueueDateAndTimeFilter,
} from './src/components/cncQueueDateTimeFilter';
import {
  formatDateDDMMYYYY,
  getJobMachiningMinutesOnDate,
  splitCNCJobMachiningMinutesByISTDate,
  sumCNCJobMachiningMinutesInRange,
} from './src/components/cncHelpers';

const DEFAULT_COST_CONFIG = {
  loanEmi: 30000,
  worker1Salary: 15000,
  worker2Salary: 15000,
  toolsConsumables: 5000,
  electricityMisc: 5000,
  workingDays: 26,
};

function makeJob(overrides: Partial<CNCJob> = {}): CNCJob {
  const id = overrides.id || 'job_1';
  return {
    id,
    job_number: overrides.job_number || 'CNC-2026-001',
    job_date: overrides.job_date || '2026-12-05',
    product_name: overrides.product_name || 'Mandir Panel',
    material: overrides.material || 'Teak Wood',
    dimensions: overrides.dimensions || '48x24x1.5',
    job_type: overrides.job_type || 'Carving',
    machine_name: overrides.machine_name || 'Big',
    tool_name: overrides.tool_name || 'Ball nose 6 mm',
    run_time_minutes: overrides.run_time_minutes ?? 120,
    operator_id: overrides.operator_id || 'op_1',
    operator_name: overrides.operator_name || 'Ramesh',
    amount: overrides.amount ?? 1000,
    status: overrides.status || 'Completed',
    created_at: overrides.created_at || '2026-12-05T10:00:00+05:30',
    created_by: overrides.created_by || 'admin_1',
    ...overrides,
  };
}

// Reference "now": Dec 6, 2026 10:00 IST (04:30 UTC)
const DEC_6_IST_NOW = new Date('2026-12-06T10:00:00+05:30');

describe('CNC Phase 1: Dashboard Date Presets & Asia/Kolkata Attribution', () => {
  it('preserves all 8 Dashboard date presets and computes exact IST boundaries', () => {
    assert.deepEqual(
      CNC_DATE_FILTER_OPTIONS.map((o) => o.id),
      ['today', 'yesterday', '7days', '30days', 'currentmonth', 'lastmonth', 'all', 'custom']
    );

    const today = getCNCDateFilterBounds('today', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(today.startYMD, '2026-12-06');
    assert.equal(today.endYMD, '2026-12-06');
    assert.equal(today.periodDays, 1);

    const yest = getCNCDateFilterBounds('yesterday', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(yest.startYMD, '2026-12-05');
    assert.equal(yest.endYMD, '2026-12-05');

    const d7 = getCNCDateFilterBounds('7days', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(d7.startYMD, '2026-11-30');
    assert.equal(d7.endYMD, '2026-12-06');
    assert.equal(d7.periodDays, 7);

    const d30 = getCNCDateFilterBounds('30days', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(d30.startYMD, '2026-11-07');
    assert.equal(d30.endYMD, '2026-12-06');
    assert.equal(d30.periodDays, 30);

    const curMonth = getCNCDateFilterBounds('currentmonth', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(curMonth.startYMD, '2026-12-01');
    assert.equal(curMonth.endYMD, '2026-12-06');
    assert.equal(curMonth.periodDays, 6);

    const lastMonth = getCNCDateFilterBounds('lastmonth', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(lastMonth.startYMD, '2026-11-01');
    assert.equal(lastMonth.endYMD, '2026-11-30');
    assert.equal(lastMonth.periodDays, 30);

    const all = getCNCDateFilterBounds('all', undefined, undefined, DEC_6_IST_NOW);
    assert.equal(all.isValid, true);
    assert.equal(all.startYMD, null);
    assert.equal(all.endYMD, null);

    const custom = getCNCDateFilterBounds('custom', '2026-12-01', '2026-12-05', DEC_6_IST_NOW);
    assert.equal(custom.isValid, true);
    assert.equal(custom.startYMD, '2026-12-01');
    assert.equal(custom.endYMD, '2026-12-05');
    assert.equal(custom.periodDays, 5);

    const invalidCustom = getCNCDateFilterBounds('custom', '2026-12-08', '2026-12-05', DEC_6_IST_NOW);
    assert.equal(invalidCustom.isValid, false);
  });

  it('handles UTC midnight boundary consistently in Asia/Kolkata regardless of host timezone', () => {
    // 2026-12-05T19:00:00.000Z === 2026-12-06T00:30:00+05:30 (IST Dec 6)
    const utcEveningNow = new Date('2026-12-05T19:00:00.000Z');
    const bounds = getCNCDateFilterBounds('today', undefined, undefined, utcEveningNow);
    assert.equal(bounds.startYMD, '2026-12-06');
    assert.equal(bounds.endYMD, '2026-12-06');
    assert.equal(formatDateDDMMYYYY('2026-12-05T19:00:00.000Z'), '06/12/2026');
  });

  it('reproduces Dec 5 vs Dec 6 attribution fix (₹3,550 stays on Dec 5, not leaked to Dec 6)', () => {
    const dec5Amounts = [1200, 1000, 350, 300, 700];
    const jobs: CNCJob[] = dec5Amounts.map((amount, idx) =>
      makeJob({
        id: `dec5_${idx}`,
        job_number: `CNC-2026-10${idx}`,
        job_date: '2026-12-05',
        completion_date: '2026-12-05',
        // Suppose user clicked Complete/save after midnight IST or updated_at is Dec 6:
        completed_at: '2026-12-06T00:15:00+05:30',
        updated_at: '2026-12-06T09:00:00+05:30',
        billing_status: 'invoiced',
        billing_date: '2026-12-05',
        invoiced_amount: amount,
        amount,
        status: 'Completed',
        run_time_minutes: 127,
      })
    );

    const dec5Metrics = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'yesterday',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    const dec6Metrics = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    assert.equal(dec5Metrics.completedJobsCount, 5);
    assert.equal(dec5Metrics.completedJobValue, 3550);
    assert.equal(dec5Metrics.revenueEarned, 3550);

    assert.equal(dec6Metrics.completedJobsCount, 0);
    assert.equal(dec6Metrics.completedJobValue, 0);
    assert.equal(dec6Metrics.revenueEarned, 0);
  });

  it('handles broken/empty/invalid date records safely without crashing or attributing to today', () => {
    const brokenJob = makeJob({
      id: 'broken_1',
      job_date: 'invalid-date',
      completion_date: '2026-02-31',
      completed_at: 'not-a-timestamp',
      created_at: '',
      status: 'Completed',
      amount: 5000,
    });

    const todayMetrics = computeCNCDashboardMetrics({
      cncJobs: [brokenJob],
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    assert.equal(todayMetrics.completedJobsCount, 0);
    assert.equal(todayMetrics.completedJobValue, 0);
    assert.equal(todayMetrics.machiningMinutes, 0);
  });
});

describe('CNC Phase 1: Completed Work Value & Order Amount Carryover', () => {
  it('recognizes all Completed jobs regardless of legacy billing fields while excluding active/pending jobs', () => {
    const jobs: CNCJob[] = [
      makeJob({
        id: 'completed_uninvoiced',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        billing_status: 'uninvoiced',
        status: 'Completed',
        amount: 4500,
      }),
      makeJob({
        id: 'completed_legacy_unset',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        status: 'Completed',
        amount: 2500,
      }),
      makeJob({
        id: 'in_progress_not_completed',
        job_date: '2026-12-06',
        status: 'In Progress',
        amount: 8000,
      }),
      makeJob({
        id: 'rework_not_completed',
        job_date: '2026-12-06',
        status: 'Rework',
        amount: 1200,
      }),
    ];

    const metrics = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    assert.equal(metrics.completedJobsCount, 2);
    assert.equal(metrics.completedJobValue, 7000);
    assert.equal(metrics.revenueEarned, 7000);
    assert.equal(metrics.isSurplus, true);
    assert.ok(metrics.targetAchievementPct > 100);
  });

  it('carries confirmed Order total_amount into CNC job amount when cnc_amount is unset', () => {
    assert.equal(resolveConfirmedOrderCNCAmount({ total_amount: 14500 }), 14500);
    assert.equal(resolveConfirmedOrderCNCAmount({ cnc_amount: 3200, total_amount: 14500 }), 3200);
    assert.equal(resolveConfirmedOrderCNCAmount({ cnc_amount: 0, total_amount: 8900 }, 1850), 8900);
    assert.equal(resolveConfirmedOrderCNCAmount(null, 1200), 1200);
  });
});

describe('CNC Phase 1: Overnight Machining Sessions Split Across Asia/Kolkata Dates', () => {
  it('splits 23:00 -> 02:00 overnight session accurately across Dec 5 (60m) and Dec 6 (120m)', () => {
    const overnightJob = makeJob({
      id: 'overnight_1',
      job_date: '2026-12-05',
      completion_date: '2026-12-06',
      status: 'Completed',
      run_time_minutes: 180,
      time_sessions: [
        {
          id: 's1',
          start_time: '23:00',
          stop_time: '02:00',
          running_time: '03:00',
          duration_minutes: 180,
          is_overnight: true,
        },
      ],
    });

    const slices = splitCNCJobMachiningMinutesByISTDate(overnightJob);
    assert.deepEqual(slices, {
      '2026-12-05': 60,
      '2026-12-06': 120,
    });
    assert.equal(getJobMachiningMinutesOnDate(overnightJob, '2026-12-05'), 60);
    assert.equal(getJobMachiningMinutesOnDate(overnightJob, '2026-12-06'), 120);

    const dec5 = computeCNCDashboardMetrics({
      cncJobs: [overnightJob],
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'yesterday',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });
    const dec6 = computeCNCDashboardMetrics({
      cncJobs: [overnightJob],
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    assert.equal(dec5.machiningMinutes, 60);
    assert.equal(dec5.machiningHours, '1.0');
    assert.equal(dec6.machiningMinutes, 120);
    assert.equal(dec6.machiningHours, '2.0');
  });

  it('handles exact 00:00 stop boundary and multi-session jobs with explicit session_date', () => {
    const exactMidnightJob = makeJob({
      id: 'midnight_exact',
      job_date: '2026-12-05',
      time_sessions: [
        {
          id: 's1',
          session_date: '2026-12-05',
          start_time: '22:00',
          stop_time: '00:00',
          running_time: '02:00',
          duration_minutes: 120,
          is_overnight: true,
        },
        {
          id: 's2',
          session_date: '2026-12-06',
          start_time: '09:00',
          stop_time: '10:30',
          running_time: '01:30',
          duration_minutes: 90,
          is_overnight: false,
        },
      ],
    });

    assert.deepEqual(splitCNCJobMachiningMinutesByISTDate(exactMidnightJob), {
      '2026-12-05': 120,
      '2026-12-06': 90,
    });
    assert.equal(
      sumCNCJobMachiningMinutesInRange(exactMidnightJob, '2026-12-05', '2026-12-06'),
      210
    );
  });

  it('filters Queue time ranges accurately on the operational day without leaking next-day overnight intervals', () => {
    const overnightJob = makeJob({
      id: 'overnight_queue_1',
      job_date: '2026-12-05',
      time_sessions: [
        {
          id: 's1',
          start_time: '23:00',
          stop_time: '02:00',
          running_time: '03:00',
          duration_minutes: 180,
          is_overnight: true,
        },
      ],
    });

    // Filtering Dec 5 with 01:00..02:00 must NOT match the Dec 6 post-midnight tail
    const dec5EarlyAM = matchesQueueDateAndTimeFilter(
      { job_date: overnightJob.job_date, rawJob: overnightJob },
      {
        datePreset: 'yesterday',
        customStartDate: '',
        customEndDate: '',
        startTime: '01:00',
        endTime: '02:00',
      },
      DEC_6_IST_NOW
    );
    assert.equal(dec5EarlyAM, false);

    // Filtering Dec 5 with 23:15..23:45 MUST match the Dec 5 pre-midnight segment
    const dec5LateNight = matchesQueueDateAndTimeFilter(
      { job_date: overnightJob.job_date, rawJob: overnightJob },
      {
        datePreset: 'yesterday',
        customStartDate: '',
        customEndDate: '',
        startTime: '23:15',
        endTime: '23:45',
      },
      DEC_6_IST_NOW
    );
    assert.equal(dec5LateNight, true);
  });
});

describe('CNC Phase 1: Dashboard vs. Job Queue Same-Dimension Consistency', () => {
  it('matches identically when compared on the same reporting date dimension across presets', () => {
    const jobs: CNCJob[] = [
      // Worked Dec 5, Completed Dec 6, Invoiced Dec 7
      makeJob({
        id: 'dim_1',
        job_number: 'CNC-DIM-1',
        job_date: '2026-12-05',
        completion_date: '2026-12-06',
        completed_at: '2026-12-06T11:15:00+05:30',
        billing_status: 'invoiced',
        billing_date: '2026-12-07',
        invoiced_amount: 3000,
        amount: 3000,
        status: 'Completed',
      }),
      // Worked Dec 6, Completed Dec 6, Invoiced Dec 6
      makeJob({
        id: 'dim_2',
        job_number: 'CNC-DIM-2',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        completed_at: '2026-12-06T15:00:00+05:30',
        billing_status: 'invoiced',
        billing_date: '2026-12-06',
        invoiced_amount: 1500,
        amount: 1500,
        status: 'Completed',
      }),
    ];

    const todayBounds = getCNCDateFilterBounds('today', undefined, undefined, DEC_6_IST_NOW);
    const dashToday = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    // Queue filtered by completion_date === Dashboard Completed Jobs (both use original job_date -> only dim_2 on Dec 6)
    const queueByCompletion = filterCNCJobsByReportingDimension({
      jobs,
      startYMD: todayBounds.startYMD,
      endYMD: todayBounds.endYMD,
      isValid: todayBounds.isValid,
      dateDimension: 'completion_date',
    });
    assert.equal(dashToday.completedJobsCount, 1);
    assert.equal(queueByCompletion.length, dashToday.completedJobsCount);
    assert.deepEqual(queueByCompletion.map((j) => j.id), ['dim_2']);
    assert.equal(
      queueByCompletion.reduce((s, j) => s + j.amount, 0),
      dashToday.completedJobValue
    );

    // Dec 5 (yesterday): dim_1 appears in Completed Jobs because original job_date is Dec 5
    const yestBounds = getCNCDateFilterBounds('yesterday', undefined, undefined, DEC_6_IST_NOW);
    const dashYest = computeCNCDashboardMetrics({
      cncJobs: jobs,
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'yesterday',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });
    const queueYestCompletion = filterCNCJobsByReportingDimension({
      jobs,
      startYMD: yestBounds.startYMD,
      endYMD: yestBounds.endYMD,
      isValid: yestBounds.isValid,
      dateDimension: 'completion_date',
    });
    assert.equal(dashYest.completedJobsCount, 1);
    assert.deepEqual(queueYestCompletion.map((j) => j.id), ['dim_1']);
  });
});

describe('CNC Phase 1: Multi-Stage Order Jobs, Duplicate Detection & Soft Deletes', () => {
  it('preserves legitimate multiple CNC jobs linked to one order_id while flagging true duplicate signatures', () => {
    const orderJobs: CNCJob[] = [
      makeJob({
        id: 'stage_1_carving',
        order_id: 'ORD-500',
        job_number: 'CNC-500-A',
        job_type: 'Carving',
        machine_name: 'Big',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        billing_status: 'invoiced',
        billing_date: '2026-12-06',
        amount: 2000,
        invoiced_amount: 2000,
        run_time_minutes: 90,
      }),
      makeJob({
        id: 'stage_2_turning',
        order_id: 'ORD-500',
        job_number: 'CNC-500-B',
        job_type: 'Turning',
        machine_name: 'Small',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        billing_status: 'invoiced',
        billing_date: '2026-12-06',
        amount: 1200,
        invoiced_amount: 1200,
        run_time_minutes: 60,
      }),
      makeJob({
        id: 'stage_3_jali',
        order_id: 'ORD-500',
        job_number: 'CNC-500-C',
        job_type: 'Jali Cutting',
        machine_name: 'Big',
        job_date: '2026-12-06',
        completion_date: '2026-12-06',
        billing_status: 'invoiced',
        billing_date: '2026-12-06',
        amount: 800,
        invoiced_amount: 800,
        run_time_minutes: 45,
      }),
    ];

    const deduped = deduplicateCNCJobs(orderJobs);
    assert.equal(deduped.length, 3);
    assert.equal(detectSuspectedDuplicateCNCJobs(orderJobs).length, 0);

    // Now add an accidental duplicate copy with a different Firestore ID
    const accidentalCopy = makeJob({
      ...orderJobs[0],
      id: 'stage_1_carving_dup',
    });

    const withDup = [...orderJobs, accidentalCopy];
    // Never automatically discarded!
    assert.equal(deduplicateCNCJobs(withDup).length, 4);
    const suspected = detectSuspectedDuplicateCNCJobs(withDup);
    assert.equal(suspected.length, 1);
    assert.deepEqual(suspected[0].jobIds.sort(), ['stage_1_carving', 'stage_1_carving_dup']);

    // Soft-deleted copy is cleanly excluded
    const withSoftDeleted = [
      ...orderJobs,
      makeJob({ ...accidentalCopy, is_deleted: true, deleted_at: '2026-12-06T11:00:00Z' }),
    ];
    const metrics = computeCNCDashboardMetrics({
      cncJobs: withSoftDeleted,
      pendingQueueOrders: [] as Order[],
      cncTools: [] as CNCTool[],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });
    assert.equal(metrics.completedJobsCount, 3);
    assert.equal(metrics.completedJobValue, 4000);
    assert.equal(metrics.suspectedDuplicateClusters.length, 0);
  });
});

describe('CNC Phase 1: Manager Target Projection, Amount Lock, Deletion & Atomic Status Audit Guards', () => {
  it('projects operational targets without leaking salary breakdown and matches Admin costConfig math', () => {
    const opTarget = sanitizeCostConfigToOperationalTarget(DEFAULT_COST_CONFIG);
    assert.equal('worker1Salary' in opTarget, false);
    assert.equal('worker2Salary' in opTarget, false);
    assert.equal('loanEmi' in opTarget, false);
    assert.equal(opTarget.monthlyBreakEvenTotal, 70000);

    const sampleJob = makeJob({
      id: 'target_job',
      job_date: '2026-12-06',
      completion_date: '2026-12-06',
      billing_status: 'invoiced',
      billing_date: '2026-12-06',
      amount: 3000,
      invoiced_amount: 3000,
    });

    const adminView = computeCNCDashboardMetrics({
      cncJobs: [sampleJob],
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      costConfig: DEFAULT_COST_CONFIG,
      now: DEC_6_IST_NOW,
    });

    const managerView = computeCNCDashboardMetrics({
      cncJobs: [sampleJob],
      pendingQueueOrders: [],
      cncTools: [],
      preset: 'today',
      operationalTarget: opTarget,
      now: DEC_6_IST_NOW,
    });

    assert.equal(managerView.periodBreakEvenTarget, adminView.periodBreakEvenTarget);
    assert.equal(managerView.targetAchievementPct, adminView.targetAchievementPct);
    assert.equal(managerView.netSurplus, adminView.netSurplus);

    assert.equal(canRoleModifyCostConfig('admin'), true);
    assert.equal(canRoleModifyCostConfig('cnc_workshop'), false);
    assert.equal(canRoleModifyCostConfig('cnc_manager'), false);
    assert.equal(canRoleModifyCostConfig('cnc_operator'), false);
  });

  it('allows Admin and CNC Manager amount updates without invoice locking and enforces Admin-only purge', () => {
    const jobA = makeJob({ billing_status: 'uninvoiced' });
    const legacyInvoicedJob = makeJob({ billing_status: 'invoiced', invoiced_amount: 2000 });

    assert.equal(canRoleModifyCNCAmount('cnc_workshop', jobA).allowed, true);
    assert.equal(canRoleModifyCNCAmount('cnc_manager', jobA).allowed, true);
    assert.equal(canRoleModifyCNCAmount('cnc_workshop', legacyInvoicedJob).allowed, true);
    assert.equal(canRoleModifyCNCAmount('cnc_manager', legacyInvoicedJob).allowed, true);

    assert.equal(canRoleModifyCNCAmount('admin', legacyInvoicedJob).allowed, true);
    assert.equal(canRoleModifyCNCAmount('cnc_operator', jobA).allowed, false);

    assert.equal(canRoleSoftDeleteCNCJob('cnc_workshop'), true);
    assert.equal(canRoleSoftDeleteCNCJob('cnc_operator'), false);
    assert.equal(canRolePurgeCNCJob('cnc_workshop'), false);
    assert.equal(canRolePurgeCNCJob('cnc_manager'), false);
    assert.equal(canRolePurgeCNCJob('admin'), true);
  });

  it('requires Admin role and non-empty reason for manual status overrides and builds atomic audit bundle', () => {
    const completedJob = makeJob({ status: 'Completed' });

    // Manager & Operator blocked from reverting Completed or manual overrides
    assert.equal(
      validateCNCStatusTransition({
        role: 'cnc_workshop',
        fromStatus: 'Completed',
        toStatus: 'In Progress',
        reason: 'Fixing mistapped status',
      }).allowed,
      false
    );
    assert.equal(
      validateCNCStatusTransition({
        role: 'cnc_operator',
        fromStatus: 'Completed',
        toStatus: 'Rework',
        reason: 'Operator test',
      }).allowed,
      false
    );

    // Admin blocked without reason
    assert.equal(
      validateCNCStatusTransition({
        role: 'admin',
        fromStatus: 'Completed',
        toStatus: 'Rework',
        reason: '   ',
        isManualFormOverride: true,
      }).allowed,
      false
    );

    // Admin builds atomic bundle with valid reason
    const bundle = buildCNCStatusCorrectionAuditBundle({
      job: completedJob,
      toStatus: 'Rework',
      reason: 'Customer requested deeper carving border after initial completion.',
      actor: {
        authUid: 'uid_admin_1',
        userId: 'user_admin_1',
        name: 'Admin',
        email: 'admin@example.com',
        role: 'admin',
      },
      auditLogId: 'audit_123',
      activityEventId: 'act_123',
      now: DEC_6_IST_NOW,
    });

    assert.equal(bundle.jobPatch.status, 'Rework');
    assert.equal(
      bundle.jobPatch.status_correction_reason,
      'Customer requested deeper carving border after initial completion.'
    );
    assert.equal(bundle.auditPayload.fromStatus, 'Completed');
    assert.equal(bundle.auditPayload.toStatus, 'Rework');
    assert.equal(bundle.activityEvent.action, 'STATUS_CHANGE');
    assert.deepEqual(bundle.activityEvent.proof, {
      collection: 'cncJobs',
      documentId: completedJob.id,
    });
  });
});
