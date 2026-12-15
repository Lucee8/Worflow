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
    User,
  } from './src/types';
  import { formatToDDMMYYYY, parseToInputDate } from './src/utils';
  import {
    CNC_JOB_ALLOWED_FIRESTORE_KEYS,
    CNC_OPERATOR_EDITABLE_KEYS,
    buildOperatorCNCJobUpdatePatch,
    computeOperatorJobStats,
    filterJobsForUser,
    formatDateDDMMYYYY as formatCNCHelperDDMMYYYY,
    getKolkataTimeHHMM,
    getLocalDateYYYYMMDD,
    getLocalTimeHHMM,
    resolveNormalizedCNCMachine,
    sanitizeCNCJobForFirestore,
    splitCNCJobMachiningMinutesByISTDate,
    sumCNCJobMachiningMinutesInRange,
  } from './src/components/cncHelpers';
  import {
    buildCNCStatusCorrectionAuditBundle,
    canRoleModifyCNCAmount,
    canRoleModifyCostConfig,
    computeCNCDashboardMetrics,
    computeCNCQueueSummary,
    computeCNCReportSummary,
    deduplicateCNCJobs,
    getCNCDateFilterBounds,
    getJobCompletionDateIST,
    resolveConfirmedOrderCNCAmount,
    sanitizeCostConfigToOperationalTarget,
    toISTDateYMD,
    validateCNCStatusTransition,
  } from './src/components/cncDashboardDateFilter';
  import {
    compareCNCQueueItemsChronologically,
    filterCNCJobsByReportingDimension,
    getQueueDateFilterBounds,
    getQueueItemRunningStartTimestampMs,
    matchesQueueDateAndTimeFilter,
    matchesQueueMachineFilter,
    resolveQueueFilterFromDashboardDrilldown,
  } from './src/components/cncQueueDateTimeFilter';
  import {
    canMoveModuleRecordToTrash,
    canPermanentlyDeleteTrash,
    canRestoreRecentlyDeleted,
    canViewActivityTimeline,
    canViewRecentlyDeleted,
    getEffectiveUserRole,
    isOwnerAccount,
    isUserAuthorized,
  } from './src/permissions';

  const DEFAULT_COST_CONFIG = {
    loanEmi: 30000,
    worker1Salary: 15000,
    worker2Salary: 15000,
    toolsConsumables: 5000,
    electricityMisc: 5000,
    workingDays: 26,
  };

  function makeJob(overrides: Partial<CNCJob> = {}): CNCJob {
    const id = overrides.id || 'audit_job_1';
    return {
      id,
      job_number: overrides.job_number || 'CNC-2026-901',
      job_date: overrides.job_date || '2026-12-05',
      product_name: overrides.product_name || 'Main Door Carving',
      material: overrides.material || 'Teak Wood',
      dimensions: overrides.dimensions || '84x42x2',
      job_type: overrides.job_type || 'Carving',
      machine_name: overrides.machine_name || 'Big',
      tool_name: overrides.tool_name || 'Ball nose 6 mm',
      run_time_minutes: overrides.run_time_minutes ?? 120,
      operator_id: overrides.operator_id || 'op_1',
      operator_name: overrides.operator_name || 'Ramesh',
      amount: overrides.amount ?? 2500,
      status: overrides.status || 'Completed',
      created_at: overrides.created_at || '2026-12-05T10:00:00+05:30',
      created_by: overrides.created_by || 'admin_1',
      ...overrides,
    };
  }

  function makeOrder(overrides: Partial<Order> = {}): Order {
    return {
      id: overrides.id || 'ORD-9001',
      article_no: overrides.article_no || '06/12/SK/0001',
      customer_id: overrides.customer_id || 'CUST-1',
      category: overrides.category || 'Door Frames',
      sub_category: overrides.sub_category || 'Safety Door',
      size: overrides.size || '80x36',
      custom_size: overrides.custom_size || '80x36',
      finish: overrides.finish || 'Natural',
      special_notes: overrides.special_notes || '',
      design_type: overrides.design_type || 'Custom',
      material: overrides.material || 'Solid Teak Wood(Sagwan)',
      color_shade: overrides.color_shade || 'Natural',
      no_of_units: overrides.no_of_units ?? 1,
      carpenter_id: overrides.carpenter_id || '',
      polish_person_id: overrides.polish_person_id || '',
      current_status: overrides.current_status || 'CNC Wood Carving',
      stage: overrides.stage || 'CNC Wood Carving',
      wood_schedule_status: overrides.wood_schedule_status || 'Approved',
      is_delayed: overrides.is_delayed ?? false,
      priority: overrides.priority || 'normal',
      order_date: overrides.order_date || '2026-12-05',
      delivery_date: overrides.delivery_date || '2026-12-20',
      portal_token: overrides.portal_token || 'tok',
      portal_token_expires: overrides.portal_token_expires || '2027-01-01',
      qr_token: overrides.qr_token || 'qr',
      created_at: overrides.created_at || '2026-12-05T19:00:00.000Z',
      created_by: overrides.created_by || 'admin_1',
      images: overrides.images || [],
      ...overrides,
    };
  }

  function makeTool(overrides: Partial<CNCTool> = {}): CNCTool {
    return {
      id: overrides.id || 'tool_1',
      tool_code: overrides.tool_code || 'BIT-BN06-01',
      name: overrides.name || 'Ball nose 6 mm',
      tool_type: overrides.tool_type || 'Ball Nose',
      diameter_mm: overrides.diameter_mm || '6mm',
      quantity_in_stock: overrides.quantity_in_stock ?? 3,
      min_stock_level: overrides.min_stock_level ?? 1,
      unit_cost: overrides.unit_cost ?? 950,
      condition: overrides.condition || 'Good',
      total_run_hours: overrides.total_run_hours ?? 12,
      status: overrides.status || 'In stock',
      updated_at: overrides.updated_at || '2026-12-05T18:45:00.000Z',
      ...overrides,
    };
  }


  function makeUser(overrides: Partial<User> = {}): User {
    return {
      id: overrides.id || 'user_1',
      name: overrides.name || 'Test User',
      email: overrides.email || 'user@example.com',
      role: overrides.role || 'cnc_operator',
      initials: overrides.initials || 'TU',
      status: overrides.status || 'ACTIVE',
      is_active: overrides.is_active ?? true,
      created_at: overrides.created_at || '2026-12-01T00:00:00Z',
      ...overrides,
    };
  }

  describe('Phase 5 Audit Regression: 1. Asia/Kolkata (IST) Date, Boundary & Time Utilities', () => {
    it('converts UTC timestamps near IST midnight accurately in utils.ts, cncHelpers.ts & toISTDateYMD', () => {
      // 2026-12-05T18:29:59.000Z -> 2026-12-05 23:59:59 IST
      const justBeforeMidnight = '2026-12-05T18:29:59.000Z';
      // 2026-12-05T18:30:00.000Z -> 2026-12-06 00:00:00 IST
      const exactMidnightIST = '2026-12-05T18:30:00.000Z';

      assert.equal(toISTDateYMD(justBeforeMidnight), '2026-12-05');
      assert.equal(toISTDateYMD(exactMidnightIST), '2026-12-06');

      assert.equal(formatToDDMMYYYY(justBeforeMidnight), '05/12/2026');
      assert.equal(formatToDDMMYYYY(exactMidnightIST), '06/12/2026');
      assert.equal(parseToInputDate(justBeforeMidnight), '2026-12-05');
      assert.equal(parseToInputDate(exactMidnightIST), '2026-12-06');

      assert.equal(formatCNCHelperDDMMYYYY(exactMidnightIST), '06/12/2026');
      assert.equal(getLocalDateYYYYMMDD(new Date(exactMidnightIST)), '2026-12-06');
      assert.equal(getKolkataTimeHHMM(new Date(exactMidnightIST)), '00:00');
      assert.equal(getLocalTimeHHMM(new Date(justBeforeMidnight)), '23:59');
    });

    it('handles Firestore Timestamp-like objects and month/year boundary transitions cleanly', () => {
      const firestoreTs = { seconds: Math.floor(new Date('2025-12-31T19:00:00.000Z').getTime() / 1000), nanoseconds: 0 };
      assert.equal(toISTDateYMD(firestoreTs), '2026-01-01');
      assert.equal(formatToDDMMYYYY(firestoreTs), '01/01/2026');
      assert.equal(parseToInputDate(firestoreTs), '2026-01-01');

      // Jan 1 00:15 IST -> Yesterday must be 2025-12-31, Last Month must be Dec 2025
      const jan1MorningIST = new Date('2025-12-31T18:45:00.000Z');
      const yesterday = getCNCDateFilterBounds('yesterday', undefined, undefined, jan1MorningIST);
      assert.equal(yesterday.startYMD, '2025-12-31');
      assert.equal(yesterday.endYMD, '2025-12-31');

      const lastMonth = getCNCDateFilterBounds('lastmonth', undefined, undefined, jan1MorningIST);
      assert.equal(lastMonth.startYMD, '2025-12-01');
      assert.equal(lastMonth.endYMD, '2025-12-31');

      // Mar 1 2024 (leap year) -> Yesterday must be 2024-02-29, Last Month must end 2024-02-29
      const mar1LeapIST = new Date('2024-03-01T09:00:00+05:30');
      const leapYest = getCNCDateFilterBounds('yesterday', undefined, undefined, mar1LeapIST);
      assert.equal(leapYest.startYMD, '2024-02-29');
      const leapLastMonth = getCNCDateFilterBounds('lastmonth', undefined, undefined, mar1LeapIST);
      assert.equal(leapLastMonth.endYMD, '2024-02-29');
    });

    it('rejects invalid calendar dates and missing dates without silently defaulting to today', () => {
      assert.equal(toISTDateYMD(''), null);
      assert.equal(toISTDateYMD(null), null);
      assert.equal(toISTDateYMD('2026-02-29'), null); // 2026 is not leap year
      assert.equal(toISTDateYMD('31/04/2026'), null); // April has 30 days
      assert.equal(formatToDDMMYYYY(''), '');
      assert.equal(parseToInputDate(''), '');

      // Malformed DD/MM/YYYY should not contribute machining minutes to any date
      const jobBadDate = makeJob({
        id: 'bad_dmy',
        job_date: '31/02/2026',
        run_time_minutes: 90,
      });
      assert.deepEqual(splitCNCJobMachiningMinutesByISTDate(jobBadDate), {});
    });
  });

  describe('Phase 5 Audit Regression: 2. Dashboard KPIs, Pending Orders, Tools & KPI-to-Queue Parity', () => {
    const NOW = new Date('2026-12-06T10:00:00+05:30');

    it('attributes pending orders by IST date and excludes soft-deleted pending orders & tools', () => {
      // Created 2026-12-05T19:00:00Z == 2026-12-06T00:30 IST (Today!)
      const activeTodayOrder = makeOrder({ id: 'ord_today', created_at: '2026-12-05T19:00:00.000Z' });
      // Created 2026-12-05T18:00:00Z == 2026-12-05T23:30 IST (Yesterday!)
      const yesterdayOrder = makeOrder({ id: 'ord_yest', created_at: '2026-12-05T18:00:00.000Z' });
      // Soft-deleted today order (must be excluded)
      const deletedOrder = makeOrder({
        id: 'ord_del',
        created_at: '2026-12-06T09:00:00+05:30',
        is_deleted: true,
      } as any);

      const tools: CNCTool[] = [
        makeTool({ id: 't_ok', quantity_in_stock: 5, min_stock_level: 2, condition: 'Good', status: 'In stock' }),
        makeTool({ id: 't_broken', quantity_in_stock: 5, min_stock_level: 1, condition: 'Broken/Retired' }),
        makeTool({ id: 't_out_status', quantity_in_stock: 2, min_stock_level: 1, condition: 'Good', status: 'Out of stock' }),
        makeTool({
          id: 't_deleted',
          quantity_in_stock: 0,
          condition: 'Worn Out',
          is_deleted: true,
        } as any),
      ];

      const todayMetrics = computeCNCDashboardMetrics({
        cncJobs: [],
        pendingQueueOrders: [activeTodayOrder, yesterdayOrder, deletedOrder],
        cncTools: tools,
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      assert.equal(todayMetrics.activeQueueCount, 1);
      assert.equal(todayMetrics.toolsNeedingAttentionCount, 2);
    });

    it('guarantees exact KPI-to-Queue drilldown parity across currentmonth (MTD) and completed views', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'mtd_done_today',
          job_date: '2026-12-04',
          completion_date: '2026-12-06',
          amount: 2000,
          status: 'Completed',
        }),
        // Future-dated within Dec (must NOT leak into Current Month MTD ending Dec 6)
        makeJob({
          id: 'future_dec',
          job_date: '2026-12-10',
          completion_date: '2026-12-10',
          amount: 9999,
          status: 'Completed',
        }),
      ];

      const dashMTD = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'currentmonth',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      const drilldown = resolveQueueFilterFromDashboardDrilldown({
        preset: 'currentmonth',
        bounds: dashMTD.bounds,
        dateDimension: 'completion_date',
        statusFilter: 'Completed',
      });

      const queueBounds = getQueueDateFilterBounds(
        drilldown.datePreset,
        drilldown.customStartDate,
        drilldown.customEndDate,
        NOW
      );

      const queueMatched = filterCNCJobsByReportingDimension({
        jobs,
        startYMD: queueBounds.startYMD,
        endYMD: queueBounds.endYMD,
        isValid: queueBounds.isValid,
        dateDimension: drilldown.dateDimension,
      }).filter((j) => drilldown.statusFilter === 'all' || j.status === drilldown.statusFilter);

      assert.equal(dashMTD.completedJobsCount, 1);
      assert.equal(queueMatched.length, dashMTD.completedJobsCount);
      assert.equal(queueMatched[0].id, 'mtd_done_today');
    });
  });

  describe('Phase 5 Audit Regression: 3. Queue Time Bounds, Stop-Only Sessions, Rework & Soft Deletes', () => {
    const NOW = new Date('2026-12-06T10:00:00+05:30');

    it('matches stop-only overnight record on baseYMD+1 rather than baseYMD', () => {
      const stopOnlyOvernight = makeJob({
        id: 'stop_only_on',
        job_date: '2026-12-05',
        start_time: '',
        stop_time: '01:30',
        is_overnight: true,
        status: 'Completed',
        completion_date: '2026-12-06',
      });

      // Dec 5 01:00..02:00 must NOT match (the 01:30 stop occurred on Dec 6 post-midnight)
      const matchDec5 = matchesQueueDateAndTimeFilter(
        { job_date: stopOnlyOvernight.job_date, rawJob: stopOnlyOvernight },
        {
          datePreset: 'custom',
          customStartDate: '2026-12-05',
          customEndDate: '2026-12-05',
          startTime: '01:00',
          endTime: '02:00',
        },
        NOW
      );
      assert.equal(matchDec5, false);

      // Custom Dec 5..Dec 6 with 01:00..02:00 MUST match because job_date=Dec 5 and stop interval is Dec 6 01:30
      const matchDec5To6 = matchesQueueDateAndTimeFilter(
        { job_date: stopOnlyOvernight.job_date, rawJob: stopOnlyOvernight },
        {
          datePreset: 'custom',
          customStartDate: '2026-12-05',
          customEndDate: '2026-12-06',
          startTime: '01:00',
          endTime: '02:00',
        },
        NOW
      );
      assert.equal(matchDec5To6, true);
    });

    it('rejects Step-3 created_at time fallback when created_at IST date falls outside date range', () => {
      // Job scheduled for Dec 6 (no run times yet), but created on Dec 4 at 11:00 IST
      const pendingScheduledToday = makeJob({
        id: 'created_dec4_sched_dec6',
        job_date: '2026-12-06',
        created_at: '2026-12-04T11:00:00+05:30',
        start_time: undefined,
        stop_time: undefined,
        time_sessions: undefined,
        run_time_minutes: 0,
        status: 'Queued',
      });

      const matchesTodayMorning = matchesQueueDateAndTimeFilter(
        { job_date: pendingScheduledToday.job_date, rawJob: pendingScheduledToday },
        {
          datePreset: 'today',
          customStartDate: '',
          customEndDate: '',
          startTime: '10:30',
          endTime: '11:30',
        },
        NOW
      );
      assert.equal(matchesTodayMorning, false);
    });

    it('supports Rework dimension/status and excludes soft-deleted jobs across queue, user filters & machining hours', () => {
      const op = makeUser({ id: 'op_ramesh', role: 'cnc_operator', name: 'Ramesh' });
      const jobs: CNCJob[] = [
        makeJob({ id: 'active_rework', status: 'Rework', operator_id: 'op_ramesh', run_time_minutes: 45 }),
        makeJob({
          id: 'soft_deleted_job',
          status: 'Completed',
          operator_id: 'op_ramesh',
          is_deleted: true,
          deleted_at: '2026-12-06T09:00:00Z',
          run_time_minutes: 120,
        }),
        makeJob({ id: 'active_rework', status: 'Rework', operator_id: 'op_ramesh', run_time_minutes: 45 }), // duplicate ID
      ];

      const visibleToOp = filterJobsForUser(jobs, op);
      assert.equal(visibleToOp.length, 1);
      assert.equal(visibleToOp[0].id, 'active_rework');

      const opStats = computeOperatorJobStats(op, jobs);
      assert.equal(opStats.assignedCount, 1);
      assert.equal(opStats.totalRunningMinutes, 45);

      assert.equal(sumCNCJobMachiningMinutesInRange(jobs[1], null, null), 0);
      assert.equal(deduplicateCNCJobs(jobs).length, 1);

      const queueActive = filterCNCJobsByReportingDimension({
        jobs,
        startYMD: '2026-12-05',
        endYMD: '2026-12-05',
        dateDimension: 'job_date',
      });
      assert.equal(queueActive.length, 2); // array filter before dedup, excludes soft-deleted
    });
  });

  describe('Phase 5 Audit Regression: 4. Financial Integrity, Confirmed Order Carryover & Permissions', () => {
    it('carries confirmed customer order amounts into CNC jobs without overwriting with zero', () => {
      const explicitCncOrder = makeOrder({ id: 'ord_cnc_amt', cnc_amount: 4500, total_amount: 12000 });
      const totalOnlyOrder = makeOrder({ id: 'ord_total_only', cnc_amount: undefined, total_amount: 8200 });
      const zeroCncOrder = makeOrder({ id: 'ord_zero_cnc', cnc_amount: 0, total_amount: 6400 });

      assert.equal(resolveConfirmedOrderCNCAmount(explicitCncOrder), 4500);
      assert.equal(resolveConfirmedOrderCNCAmount(totalOnlyOrder), 8200);
      assert.equal(resolveConfirmedOrderCNCAmount(zeroCncOrder), 6400);
      assert.equal(resolveConfirmedOrderCNCAmount(undefined, 1500), 1500);
    });

    it('enforces RBAC, owner elevation, Trash scope, Activity Timeline & atomic audit rules', () => {
      const owner = makeUser({ id: 'u_owner', email: 'luceecode@gmail.com', role: 'admin' });
      const stdAdmin = makeUser({ id: 'u_admin', email: 'admin2@example.com', role: 'admin' });
      const cncMgr = makeUser({ id: 'u_mgr', email: 'cnc@example.com', role: 'cnc_workshop' });
      const opsMgr = makeUser({ id: 'u_ops', email: 'ops@example.com', role: 'manager' });
      const operator = makeUser({ id: 'u_op', email: 'op@example.com', role: 'cnc_operator' });

      assert.equal(isOwnerAccount(owner), true);
      assert.equal(getEffectiveUserRole(owner), 'super_admin');
      assert.equal(canPermanentlyDeleteTrash(owner), true);

      assert.equal(canViewRecentlyDeleted(stdAdmin), true);
      assert.equal(canRestoreRecentlyDeleted(stdAdmin), true);
      assert.equal(canViewActivityTimeline(stdAdmin), true);
      assert.equal(canPermanentlyDeleteTrash(stdAdmin), false); // Reserved for Super Admin / Owner

      // Non-CNC general manager must not access CNC program file / job deletion
      assert.equal(canMoveModuleRecordToTrash(opsMgr, 'cnc_workshop', 'cnc_program_file'), false);
      assert.equal(canMoveModuleRecordToTrash(opsMgr, 'cnc_workshop', 'cnc_job'), false);

      // CNC Manager can soft-delete CNC job/tool/file and adjust job amount, but cannot edit cost config
      assert.equal(canMoveModuleRecordToTrash(cncMgr, 'cnc_workshop', 'cnc_job'), true);
      assert.equal(canMoveModuleRecordToTrash(cncMgr, 'cnc_workshop', 'cnc_tool'), true);
      assert.equal(canRoleModifyCostConfig(cncMgr.role), false);
      assert.equal(
        canRoleModifyCNCAmount(cncMgr.role, makeJob({ status: 'Completed' })).allowed,
        true
      );

      // Operator can only archive program files on trash policy, never jobs/tools, never cost/amounts
      assert.equal(canMoveModuleRecordToTrash(operator, 'cnc_workshop', 'cnc_program_file'), true);
      assert.equal(canMoveModuleRecordToTrash(operator, 'cnc_workshop', 'cnc_job'), false);
      assert.equal(canRoleModifyCNCAmount(operator.role).allowed, false);
      assert.equal(isUserAuthorized(operator, 'cost_config'), false);

      // Manager operational target hides salary breakdown
      const sanitized = sanitizeCostConfigToOperationalTarget(DEFAULT_COST_CONFIG);
      assert.equal('worker1Salary' in sanitized, false);
      assert.equal(sanitized.monthlyBreakEvenTotal, 70000);

      // Manual override requires admin + reason
      assert.equal(
        validateCNCStatusTransition({
          role: 'admin',
          fromStatus: 'Completed',
          toStatus: 'Queued',
          reason: '',
          isManualFormOverride: true,
        }).allowed,
        false
      );

      const bundle = buildCNCStatusCorrectionAuditBundle({
        job: makeJob({ id: 'j_corr', status: 'Completed' }),
        toStatus: 'Rework',
        reason: 'Re-carve depth tolerance.',
        actor: {
          authUid: 'uid_owner',
          userId: owner.id,
          name: owner.name,
          email: owner.email,
          role: 'super_admin',
        },
        auditLogId: 'aud_1',
        activityEventId: 'act_1',
        now: new Date('2026-12-06T12:00:00+05:30'),
      });
      assert.equal(bundle.jobPatch.status, 'Rework');
      assert.equal(bundle.activityEvent.proof.collection, 'cncJobs');
    });
  });

  describe('Phase 5 Audit Regression: 5. Completion Reporting Uses Original Job Date (Not completion_date/completed_at)', () => {
    const DEC_6_NOW = new Date('2026-12-06T15:00:00+05:30');

    it('attributes Dec 5 job completed on Dec 6 strictly to Dec 5 across Dashboard KPI, totals, and Queue drilldown while preserving Dec 6 audit timestamp', () => {
      const dec5JobCompletedDec6 = makeJob({
        id: 'job_dec5_comp_dec6',
        job_number: 'CNC-2026-505',
        job_date: '2026-12-05',
        created_at: '2026-12-05T14:00:00+05:30',
        completion_date: '2026-12-06',
        completed_at: '2026-12-06T11:30:00+05:30',
        updated_at: '2026-12-06T12:00:00+05:30',
        amount: 4200,
        status: 'Completed',
      });

      // Legacy fallback case: missing job_date, created Dec 5 IST, completed Dec 6 IST
      const legacyFallbackDec5Job = makeJob({
        id: 'job_legacy_dec5_created',
        job_number: 'CNC-2026-506',
        job_date: '',
        created_at: '2026-12-05T18:00:00.000Z', // 23:30 IST on Dec 5
        completion_date: '2026-12-06',
        completed_at: '2026-12-06T09:15:00+05:30',
        updated_at: '2026-12-06T09:15:00+05:30',
        amount: 1800,
        status: 'Completed',
      });

      const jobs = [dec5JobCompletedDec6, legacyFallbackDec5Job];

      // Reporting completion date uses original operational date (Dec 5), never completion_date/completed_at (Dec 6)
      assert.equal(getJobCompletionDateIST(dec5JobCompletedDec6), '2026-12-05');
      assert.equal(getJobCompletionDateIST(legacyFallbackDec5Job), '2026-12-05');

      // Actual completion timestamps remain preserved for audit/history
      assert.equal(dec5JobCompletedDec6.completion_date, '2026-12-06');
      assert.equal(dec5JobCompletedDec6.completed_at, '2026-12-06T11:30:00+05:30');
      assert.equal(legacyFallbackDec5Job.completed_at, '2026-12-06T09:15:00+05:30');

      // 1. Yesterday (Dec 5): both jobs appear in Dec 5 Completed KPI & Queue drilldown
      const dec5Metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'yesterday',
        costConfig: DEFAULT_COST_CONFIG,
        now: DEC_6_NOW,
      });
      assert.equal(dec5Metrics.completedJobsCount, 2);
      assert.equal(dec5Metrics.completedJobValue, 6000);
      assert.equal(dec5Metrics.revenueEarned, 6000);

      const dec5Drilldown = resolveQueueFilterFromDashboardDrilldown({
        preset: 'yesterday',
        bounds: dec5Metrics.bounds,
        dateDimension: 'completion_date',
        statusFilter: 'Completed',
      });
      const dec5QueueBounds = getQueueDateFilterBounds(
        dec5Drilldown.datePreset,
        dec5Drilldown.customStartDate,
        dec5Drilldown.customEndDate,
        DEC_6_NOW
      );
      const dec5QueueMatches = filterCNCJobsByReportingDimension({
        jobs,
        startYMD: dec5QueueBounds.startYMD,
        endYMD: dec5QueueBounds.endYMD,
        isValid: dec5QueueBounds.isValid,
        dateDimension: dec5Drilldown.dateDimension,
      });
      assert.deepEqual(
        dec5QueueMatches.map((j) => j.id).sort(),
        ['job_dec5_comp_dec6', 'job_legacy_dec5_created']
      );

      // 2. Today (Dec 6): neither job appears in Dec 6 Completed KPI or Dec 6 Queue drilldown
      const dec6Metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: DEC_6_NOW,
      });
      assert.equal(dec6Metrics.completedJobsCount, 0);
      assert.equal(dec6Metrics.completedJobValue, 0);
      assert.equal(dec6Metrics.revenueEarned, 0);

      const dec6Drilldown = resolveQueueFilterFromDashboardDrilldown({
        preset: 'today',
        bounds: dec6Metrics.bounds,
        dateDimension: 'completion_date',
        statusFilter: 'Completed',
      });
      const dec6QueueBounds = getQueueDateFilterBounds(
        dec6Drilldown.datePreset,
        dec6Drilldown.customStartDate,
        dec6Drilldown.customEndDate,
        DEC_6_NOW
      );
      const dec6QueueMatches = filterCNCJobsByReportingDimension({
        jobs,
        startYMD: dec6QueueBounds.startYMD,
        endYMD: dec6QueueBounds.endYMD,
        isValid: dec6QueueBounds.isValid,
        dateDimension: dec6Drilldown.dateDimension,
      });
      assert.equal(dec6QueueMatches.length, 0);

      // 3. Switching across wider ranges (7days, currentmonth, custom Dec 5..Dec 6) preserves exact totals
      const span7 = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: '7days',
        costConfig: DEFAULT_COST_CONFIG,
        now: DEC_6_NOW,
      });
      const spanMonth = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'currentmonth',
        costConfig: DEFAULT_COST_CONFIG,
        now: DEC_6_NOW,
      });
      const spanCustom = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'custom',
        customStart: '2026-12-05',
        customEnd: '2026-12-06',
        costConfig: DEFAULT_COST_CONFIG,
        now: DEC_6_NOW,
      });

      assert.equal(span7.completedJobsCount, 2);
      assert.equal(span7.completedJobValue, 6000);
      assert.equal(spanMonth.completedJobsCount, 2);
      assert.equal(spanMonth.completedJobValue, 6000);
      assert.equal(spanCustom.completedJobsCount, 2);
      assert.equal(spanCustom.completedJobValue, 6000);
      assert.equal(spanCustom.revenueEarned, 6000);
    });
  });

  describe('Phase 5 Audit Regression: 6. Job Queue Sorting (Operational Date Descending, Session Start Time Ascending)', () => {
    const NOW = new Date('2026-12-06T15:00:00+05:30');

    function toQueueItem(job: CNCJob) {
      return {
        id: job.id,
        article_no: job.article_no || job.job_number,
        job_date: job.job_date,
        start_time: job.start_time,
        stop_time: job.stop_time,
        is_overnight: job.is_overnight,
        rawJob: job,
      };
    }

    it('orders operational dates descending (Dec 7 -> Dec 6 -> Dec 5 -> Dec 4) and within each date orders start times ascending with missing/stop-only last', () => {
      const unorderedJobs: CNCJob[] = [
        // Dec 5 jobs (must ALL appear AFTER all Dec 6 jobs)
        makeJob({
          id: 'dec5_no_time',
          job_number: 'CNC-505',
          job_date: '2026-12-05',
          start_time: '',
          stop_time: '',
          run_time_minutes: 0,
          status: 'Queued',
          created_at: '2026-12-05T07:00:00+05:30',
        }),
        makeJob({
          id: 'dec5_stop_only',
          job_number: 'CNC-506',
          job_date: '2026-12-05',
          start_time: '',
          stop_time: '12:00',
          run_time_minutes: 60,
          created_at: '2026-12-05T12:05:00+05:30',
        }),
        makeJob({
          id: 'dec5_1400',
          job_number: 'CNC-503',
          job_date: '2026-12-05',
          start_time: '14:00',
          stop_time: '14:30',
          run_time_minutes: 30,
        }),
        makeJob({
          id: 'dec5_2300_overnight',
          job_number: 'CNC-504',
          job_date: '2026-12-05',
          start_time: '23:00',
          stop_time: '02:00',
          is_overnight: true,
          run_time_minutes: 180,
        }),
        makeJob({
          id: 'dec5_0800',
          job_number: 'CNC-501',
          job_date: '2026-12-05',
          start_time: '08:00',
          stop_time: '13:00',
          run_time_minutes: 300,
        }),
        // Dec 6 jobs (unordered: 14:30, 10:05, missing, 15:30, 09:22, overnight 23:00, 12:30)
        makeJob({
          id: 'dec6_1430',
          job_number: 'CNC-604',
          job_date: '2026-12-06',
          start_time: '14:30',
          stop_time: '15:15',
          run_time_minutes: 45,
        }),
        makeJob({
          id: 'dec6_1005',
          job_number: 'CNC-602',
          job_date: '2026-12-06',
          start_time: '10:05',
          stop_time: '12:00',
          run_time_minutes: 115,
        }),
        makeJob({
          id: 'dec6_no_time',
          job_number: 'CNC-607',
          job_date: '2026-12-06',
          start_time: '',
          stop_time: '',
          status: 'Queued',
          run_time_minutes: 0,
        }),
        makeJob({
          id: 'dec6_1530',
          job_number: 'CNC-605',
          job_date: '2026-12-06',
          start_time: '15:30',
          stop_time: '17:00',
          run_time_minutes: 90,
        }),
        makeJob({
          id: 'dec6_0922',
          job_number: 'CNC-601',
          job_date: '2026-12-06',
          start_time: '09:22',
          stop_time: '12:00',
          run_time_minutes: 158,
        }),
        makeJob({
          id: 'dec6_2300_overnight',
          job_number: 'CNC-606',
          job_date: '2026-12-06',
          start_time: '23:00',
          stop_time: '01:30',
          is_overnight: true,
          run_time_minutes: 150,
        }),
        makeJob({
          id: 'dec6_1230',
          job_number: 'CNC-603',
          job_date: '2026-12-06',
          start_time: '12:30',
          stop_time: '14:00',
          run_time_minutes: 90,
        }),
        // Dec 7 job -> latest date appears first
        makeJob({
          id: 'dec7_1100',
          job_number: 'CNC-701',
          job_date: '2026-12-07',
          start_time: '11:00',
          stop_time: '12:00',
          run_time_minutes: 60,
        }),
        // Dec 4 job -> oldest date appears last
        makeJob({
          id: 'dec4_1900',
          job_number: 'CNC-401',
          job_date: '2026-12-04',
          start_time: '19:00',
          stop_time: '21:00',
          run_time_minutes: 120,
        }),
      ];

      const sorted = unorderedJobs.map(toQueueItem).sort(compareCNCQueueItemsChronologically);

      assert.deepEqual(
        sorted.map((x) => x.id),
        [
          'dec7_1100',
          'dec6_0922',
          'dec6_1005',
          'dec6_1230',
          'dec6_1430',
          'dec6_1530',
          'dec6_2300_overnight',
          'dec6_no_time',
          'dec5_0800',
          'dec5_1400',
          'dec5_2300_overnight',
          'dec5_no_time',
          'dec5_stop_only',
          'dec4_1900',
        ]
      );
    });

    it('uses earliest valid session start time across multi-session jobs and applies deterministic tie-breakers & IST UTC boundaries', () => {
      // Out-of-order sessions in array: 16:00 first, 09:15 second -> effective start is 09:15
      const multiSessionJob = makeJob({
        id: 'multi_0915',
        job_number: 'CNC-702',
        job_date: '2026-12-05',
        start_time: '16:00',
        run_time_minutes: 150,
        time_sessions: [
          {
            id: 's_late',
            start_time: '16:00',
            stop_time: '17:30',
            running_time: '01:30',
            duration_minutes: 90,
            is_overnight: false,
          },
          {
            id: 's_early',
            start_time: '09:15',
            stop_time: '10:15',
            running_time: '01:00',
            duration_minutes: 60,
            is_overnight: false,
          },
        ],
      });

      const single1100 = makeJob({
        id: 'single_1100',
        job_number: 'CNC-701',
        job_date: '2026-12-05',
        start_time: '11:00',
        stop_time: '12:00',
        run_time_minutes: 60,
      });

      // Identical start time 09:15 -> tie breaks by created_at ascending then article_no/id
      const tie0915EarlierCreated = makeJob({
        id: 'tie_0915_first',
        job_number: 'CNC-700',
        job_date: '2026-12-05',
        start_time: '09:15',
        stop_time: '09:45',
        created_at: '2026-12-05T08:00:00+05:30',
        run_time_minutes: 30,
      });

      // UTC timestamp crossing IST midnight (2026-12-05T19:00:00Z == 2026-12-06T00:30:00+05:30 -> Dec 6 in IST!)
      const utcMidnightCrossedDec6 = makeJob({
        id: 'utc_dec6_ist',
        job_number: 'CNC-703',
        job_date: '2026-12-05T19:00:00.000Z',
        start_time: '00:30',
        stop_time: '01:30',
        run_time_minutes: 60,
      });

      const sorted = [single1100, multiSessionJob, utcMidnightCrossedDec6, tie0915EarlierCreated]
        .map(toQueueItem)
        .sort(compareCNCQueueItemsChronologically);

      assert.ok(
        (getQueueItemRunningStartTimestampMs(toQueueItem(multiSessionJob)) ?? 0) <
          (getQueueItemRunningStartTimestampMs(toQueueItem(single1100)) ?? 0)
      );
      // Dec 6 appears before all Dec 5 jobs; within Dec 5, 09:15 tie-broken < 09:15 multi < 11:00
      assert.deepEqual(
        sorted.map((x) => x.id),
        ['utc_dec6_ist', 'tie_0915_first', 'multi_0915', 'single_1100']
      );
    });

    it('preserves ascending chronological order when search, date, time, reporting dimension, and status filters change', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'f_1530',
          job_number: 'CNC-803',
          job_date: '2026-12-05',
          start_time: '15:30',
          stop_time: '16:30',
          status: 'Completed',
        }),
        makeJob({
          id: 'f_0815',
          job_number: 'CNC-801',
          job_date: '2026-12-05',
          start_time: '08:15',
          stop_time: '09:00',
          status: 'Completed',
        }),
        makeJob({
          id: 'f_1045',
          job_number: 'CNC-802',
          job_date: '2026-12-05',
          start_time: '10:45',
          stop_time: '12:00',
          status: 'In Progress',
        }),
      ];

      // Filter yesterday (Dec 5), morning-afternoon 08:00..16:00, status 'all'
      const filteredAll = jobs
        .map(toQueueItem)
        .filter((item) =>
          matchesQueueDateAndTimeFilter(
            item,
            {
              datePreset: 'yesterday',
              customStartDate: '',
              customEndDate: '',
              startTime: '08:00',
              endTime: '16:00',
              dateDimension: 'job_date',
            },
            NOW
          )
        )
        .sort(compareCNCQueueItemsChronologically);
      assert.deepEqual(
        filteredAll.map((x) => x.id),
        ['f_0815', 'f_1045', 'f_1530']
      );

      // Switch filter to completion_date + Completed only
      const filteredCompleted = jobs
        .map(toQueueItem)
        .filter(
          (item) =>
            item.rawJob?.status === 'Completed' &&
            matchesQueueDateAndTimeFilter(
              item,
              {
                datePreset: 'yesterday',
                customStartDate: '',
                customEndDate: '',
                startTime: '',
                endTime: '',
                dateDimension: 'completion_date',
              },
              NOW
            )
        )
        .sort(compareCNCQueueItemsChronologically);
      assert.deepEqual(
        filteredCompleted.map((x) => x.id),
        ['f_0815', 'f_1530']
      );
    });
  });

  // ---------------------------------------------------------------------------
  // SUITE 7 — Separate Small & Big CNC Machine Running Hours
  // ---------------------------------------------------------------------------
  describe('Suite 7: Separate Small & Big CNC Machine Running Hours', () => {
    const NOW = new Date('2026-12-06T12:00:00+05:30');

    it('Test 1: calculates Small (120m = 2.0h) and Big (180m = 3.0h) machine hours separately', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'small_120',
          job_number: 'CNC-M1',
          machine_name: 'Small',
          job_date: '2026-12-06',
          start_time: '09:00',
          stop_time: '11:00',
          run_time_minutes: 120,
        }),
        makeJob({
          id: 'big_180',
          job_number: 'CNC-M2',
          machine_name: 'Big',
          job_date: '2026-12-06',
          start_time: '12:00',
          stop_time: '15:00',
          run_time_minutes: 180,
        }),
      ];

      const metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      assert.equal(metrics.smallMachineMinutes, 120);
      assert.equal(metrics.smallMachineHours, '2.0');
      assert.equal(metrics.bigMachineMinutes, 180);
      assert.equal(metrics.bigMachineHours, '3.0');
      assert.equal(metrics.machiningMinutes, 300);
      assert.equal(metrics.machiningHours, '5.0');
    });

    it('Test 2: sums multiple Small machine jobs and multi-session jobs accurately', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'small_a',
          job_number: 'CNC-S1',
          machine_name: 'Small',
          job_date: '2026-12-06',
          time_sessions: [
            {
              id: 's_a1',
              session_date: '2026-12-06',
              start_time: '08:00',
              stop_time: '09:30',
              running_time: '01:30',
              duration_minutes: 90,
              is_overnight: false,
            },
            {
              id: 's_a2',
              session_date: '2026-12-06',
              start_time: '10:00',
              stop_time: '12:30',
              running_time: '02:30',
              duration_minutes: 150,
              is_overnight: false,
            },
          ],
        }),
        makeJob({
          id: 'small_b',
          job_number: 'CNC-S2',
          machine_name: ' small ',
          job_date: '2026-12-06',
          start_time: '13:00',
          stop_time: '17:30',
          run_time_minutes: 270,
        }),
      ];

      const metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      // 90 + 150 + 270 = 510 minutes = 8.5 hrs
      assert.equal(metrics.smallMachineMinutes, 510);
      assert.equal(metrics.smallMachineHours, '8.5');
      assert.equal(metrics.bigMachineMinutes, 0);
      assert.equal(metrics.bigMachineHours, '0.0');
    });

    it('Test 3: sums multiple Big machine jobs accurately with one decimal place', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'big_a',
          job_number: 'CNC-B1',
          machine_name: 'Big',
          job_date: '2026-12-06',
          start_time: '08:00',
          stop_time: '11:36',
          run_time_minutes: 216,
        }),
        makeJob({
          id: 'big_b',
          job_number: 'CNC-B2',
          machine_name: 'BIG',
          job_date: '2026-12-06',
          start_time: '14:00',
          stop_time: '17:00',
          run_time_minutes: 180,
        }),
      ];

      const metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      // 216 + 180 = 396 minutes = 6.6 hrs
      assert.equal(metrics.bigMachineMinutes, 396);
      assert.equal(metrics.bigMachineHours, '6.6');
      assert.equal(metrics.smallMachineMinutes, 0);
      assert.equal(metrics.smallMachineHours, '0.0');
    });

    it('Test 4: updates both Small and Big machine hours dynamically across all Dashboard date presets', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'd_today_small',
          job_number: 'CNC-D1',
          machine_name: 'Small',
          job_date: '2026-12-06',
          start_time: '09:00',
          stop_time: '10:00', // 60m on Dec 6 (today)
        }),
        makeJob({
          id: 'd_yest_big',
          job_number: 'CNC-D2',
          machine_name: 'Big',
          job_date: '2026-12-05',
          start_time: '09:00',
          stop_time: '11:00', // 120m on Dec 5 (yesterday)
        }),
        makeJob({
          id: 'd_7d_small',
          job_number: 'CNC-D3',
          machine_name: 'Small',
          job_date: '2026-12-02',
          start_time: '10:00',
          stop_time: '11:30', // 90m on Dec 2 (within 7days & currentmonth)
        }),
        makeJob({
          id: 'd_30d_big',
          job_number: 'CNC-D4',
          machine_name: 'Big',
          job_date: '2026-11-20',
          start_time: '10:00',
          stop_time: '13:00', // 180m on Nov 20 (lastmonth & 30days)
        }),
      ];

      const runPreset = (
        preset:
          | 'today'
          | 'yesterday'
          | '7days'
          | '30days'
          | 'currentmonth'
          | 'lastmonth'
          | 'all'
          | 'custom',
        customStart?: string,
        customEnd?: string
      ) =>
        computeCNCDashboardMetrics({
          cncJobs: jobs,
          pendingQueueOrders: [],
          cncTools: [],
          preset,
          customStart,
          customEnd,
          costConfig: DEFAULT_COST_CONFIG,
          now: NOW,
        });

      assert.equal(runPreset('today').smallMachineHours, '1.0');
      assert.equal(runPreset('today').bigMachineHours, '0.0');

      assert.equal(runPreset('yesterday').smallMachineHours, '0.0');
      assert.equal(runPreset('yesterday').bigMachineHours, '2.0');

      assert.equal(runPreset('7days').smallMachineHours, '2.5'); // 60 + 90 = 150m
      assert.equal(runPreset('7days').bigMachineHours, '2.0');

      assert.equal(runPreset('currentmonth').smallMachineHours, '2.5');
      assert.equal(runPreset('currentmonth').bigMachineHours, '2.0');

      assert.equal(runPreset('lastmonth').smallMachineHours, '0.0');
      assert.equal(runPreset('lastmonth').bigMachineHours, '3.0');

      assert.equal(runPreset('30days').smallMachineHours, '2.5');
      assert.equal(runPreset('30days').bigMachineHours, '5.0'); // 120 + 180 = 300m

      assert.equal(runPreset('custom', '2026-12-05', '2026-12-06').smallMachineHours, '1.0');
      assert.equal(runPreset('custom', '2026-12-05', '2026-12-06').bigMachineHours, '2.0');

      assert.equal(runPreset('all').smallMachineHours, '2.5');
      assert.equal(runPreset('all').bigMachineHours, '5.0');
    });

    it('Test 5: preserves overnight IST midnight splitting independently per machine', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'ovn_small',
          job_number: 'CNC-OS',
          machine_name: 'Small',
          job_date: '2026-12-05',
          time_sessions: [
            {
              id: 'os1',
              session_date: '2026-12-05',
              start_time: '23:00',
              stop_time: '02:00', // 60m on Dec 5, 120m on Dec 6
              running_time: '03:00',
              duration_minutes: 180,
              is_overnight: true,
            },
          ],
        }),
        makeJob({
          id: 'ovn_big',
          job_number: 'CNC-OB',
          machine_name: 'Big',
          job_date: '2026-12-05',
          time_sessions: [
            {
              id: 'ob1',
              session_date: '2026-12-05',
              start_time: '22:30',
              stop_time: '01:00', // 90m on Dec 5, 60m on Dec 6
              running_time: '02:30',
              duration_minutes: 150,
              is_overnight: true,
            },
          ],
        }),
      ];

      const dec5 = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'yesterday',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });
      assert.equal(dec5.smallMachineMinutes, 60);
      assert.equal(dec5.smallMachineHours, '1.0');
      assert.equal(dec5.bigMachineMinutes, 90);
      assert.equal(dec5.bigMachineHours, '1.5');

      const dec6 = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });
      assert.equal(dec6.smallMachineMinutes, 120);
      assert.equal(dec6.smallMachineHours, '2.0');
      assert.equal(dec6.bigMachineMinutes, 60);
      assert.equal(dec6.bigMachineHours, '1.0');
    });

    it('Test 6: excludes soft-deleted jobs, cancelled jobs, and designing time', () => {
      const jobs: CNCJob[] = [
        makeJob({
          id: 'valid_small_design_ignored',
          job_number: 'CNC-EX1',
          machine_name: 'Small',
          job_date: '2026-12-06',
          design_time_minutes: 240, // must NEVER be counted as machine running time
          start_time: '09:00',
          stop_time: '09:30', // 30m actual machine running
          run_time_minutes: 30,
        }),
        makeJob({
          id: 'design_only_big_no_run',
          job_number: 'CNC-EX2',
          machine_name: 'Big',
          job_date: '2026-12-06',
          design_time_minutes: 300, // designing only, 0 machine run time
          start_time: '',
          stop_time: '',
          run_time_minutes: 0,
        }),
        makeJob({
          id: 'deleted_big',
          job_number: 'CNC-EX3',
          machine_name: 'Big',
          job_date: '2026-12-06',
          is_deleted: true,
          deleted_at: '2026-12-06T10:00:00+05:30',
          start_time: '08:00',
          stop_time: '12:00',
        }),
        makeJob({
          id: 'cancelled_small',
          job_number: 'CNC-EX4',
          machine_name: 'Small',
          job_date: '2026-12-06',
          status: 'Cancelled' as unknown as CNCJob['status'],
          start_time: '08:00',
          stop_time: '12:00',
        }),
      ];

      const metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      assert.equal(metrics.smallMachineMinutes, 30);
      assert.equal(metrics.smallMachineHours, '0.5');
      assert.equal(metrics.bigMachineMinutes, 0);
      assert.equal(metrics.bigMachineHours, '0.0');
    });

    it('Test 7: ignores missing or unrecognized machine_name rather than assigning to Small or Big', () => {
      assert.equal(resolveNormalizedCNCMachine(undefined), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine(null), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine(''), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine('Medium'), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine('CNC Router 1'), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine('Small'), 'Small');
      assert.equal(resolveNormalizedCNCMachine(' Big '), 'Big');

      const jobs: CNCJob[] = [
        makeJob({
          id: 'missing_machine',
          job_number: 'CNC-U1',
          machine_name: undefined,
          job_date: '2026-12-06',
          start_time: '09:00',
          stop_time: '11:00',
        }),
        makeJob({
          id: 'unexpected_machine',
          job_number: 'CNC-U2',
          machine_name: 'Medium Router',
          job_date: '2026-12-06',
          start_time: '12:00',
          stop_time: '14:00',
        }),
        makeJob({
          id: 'valid_big',
          job_number: 'CNC-U3',
          machine_name: 'Big',
          job_date: '2026-12-06',
          start_time: '15:00',
          stop_time: '16:00',
        }),
      ];

      const metrics = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      // Unknown machine jobs must NEVER be silently dumped into Small or Big
      assert.equal(metrics.smallMachineMinutes, 0);
      assert.equal(metrics.smallMachineHours, '0.0');
      assert.equal(metrics.bigMachineMinutes, 60);
      assert.equal(metrics.bigMachineHours, '1.0');
    });

    it('Test 8: prevents double-counting duplicate jobs/sessions and skips cancelled or invalid sessions', () => {
      const duplicateSmallJob = makeJob({
        id: 'dup_small_job',
        job_number: 'CNC-DUP',
        machine_name: 'Small',
        job_date: '2026-12-06',
        time_sessions: [
          {
            id: 'sess_valid',
            session_date: '2026-12-06',
            start_time: '09:00',
            stop_time: '10:30', // 90m valid
            running_time: '01:30',
            duration_minutes: 90,
            is_overnight: false,
          },
          {
            id: 'sess_valid', // duplicate session ID — must not count twice
            session_date: '2026-12-06',
            start_time: '09:00',
            stop_time: '10:30',
            running_time: '01:30',
            duration_minutes: 90,
            is_overnight: false,
          },
          {
            id: 'sess_cancelled',
            session_date: '2026-12-06',
            start_time: '11:00',
            stop_time: '12:00',
            running_time: '01:00',
            duration_minutes: 60,
            is_overnight: false,
            is_cancelled: true,
          } as CNCJob['time_sessions'] extends Array<infer T> ? T & { is_cancelled: boolean } : never,
          {
            id: 'sess_equal_times', // invalid 0-span even if duration_minutes was poisoned
            session_date: '2026-12-06',
            start_time: '14:00',
            stop_time: '14:00',
            running_time: '00:00',
            duration_minutes: 45,
            is_overnight: false,
          },
        ],
      });

      const jobs: CNCJob[] = [duplicateSmallJob, { ...duplicateSmallJob }];

      for (const preset of ['today', 'all'] as const) {
        const metrics = computeCNCDashboardMetrics({
          cncJobs: jobs,
          pendingQueueOrders: [],
          cncTools: [],
          preset,
          costConfig: DEFAULT_COST_CONFIG,
          now: NOW,
        });

        assert.equal(metrics.smallMachineMinutes, 90);
        assert.equal(metrics.smallMachineHours, '1.5');
        assert.equal(metrics.bigMachineMinutes, 0);
      }
    });
  });

  // ============================================================================
  // SUITE 8: CNC Completed Work Value & Production Reporting Consistency
  // ============================================================================

  describe('Suite 8: CNC Completed Work Value, Order Carryover & Reporting Consistency', () => {
    const COST_55K = {
      loanEmi: 30000,
      worker1Salary: 0,
      worker2Salary: 15000,
      toolsConsumables: 5000,
      electricityMisc: 5000,
      workingDays: 26,
    };
    const DEC6_NOW = new Date('2026-12-06T12:00:00+05:30');
    const DEC31_NOW = new Date('2026-12-31T18:00:00+05:30');

    it('1. Confirmed customer order carries confirmed amount into CNC job (cnc_amount or total_amount fallback)', () => {
      const orderWithCnc = makeOrder({ id: 'ord_1', cnc_amount: 1850, total_amount: 9500 });
      const orderWithTotalOnly = makeOrder({ id: 'ord_2', cnc_amount: undefined, total_amount: 4200 });
      const orderZeroCnc = makeOrder({ id: 'ord_3', cnc_amount: 0, total_amount: 3100 });

      assert.equal(resolveConfirmedOrderCNCAmount(orderWithCnc), 1850);
      assert.equal(resolveConfirmedOrderCNCAmount(orderWithTotalOnly), 4200);
      assert.equal(resolveConfirmedOrderCNCAmount(orderZeroCnc), 3100);
      assert.equal(resolveConfirmedOrderCNCAmount(undefined, 900), 900);
    });

    it('2 & 4. Five completed jobs on Dec 6 contribute ₹3,550 Completed Work Value regardless of invoice fields & yield surplus + 8.6h / 6.5h', () => {
      const fiveCompletedJobs: CNCJob[] = [
        makeJob({
          id: 'j_dec6_1',
          job_number: 'CNC-101',
          job_date: '2026-12-06',
          machine_name: 'Small',
          start_time: '09:00',
          stop_time: '13:18', // 258m = 4.3h
          run_time_minutes: 258,
          amount: 800,
          status: 'Completed',
        }),
        makeJob({
          id: 'j_dec6_2',
          job_number: 'CNC-102',
          job_date: '2026-12-06',
          machine_name: 'Small',
          start_time: '13:30',
          stop_time: '17:48', // 258m = 4.3h -> total Small 516m = 8.6h
          run_time_minutes: 258,
          amount: 750,
          status: 'Completed',
          billing_status: 'uninvoiced', // Legacy field must NEVER block completed work value
        }),
        makeJob({
          id: 'j_dec6_3',
          job_number: 'CNC-103',
          job_date: '2026-12-06',
          machine_name: 'Big',
          start_time: '09:00',
          stop_time: '12:00', // 180m = 3.0h
          run_time_minutes: 180,
          amount: 700,
          status: 'Completed',
          billing_status: 'invoiced',
          invoiced_amount: 0, // Must use confirmed job.amount (700)
        }),
        makeJob({
          id: 'j_dec6_4',
          job_number: 'CNC-104',
          job_date: '2026-12-06',
          machine_name: 'Big',
          start_time: '12:30',
          stop_time: '14:30', // 120m = 2.0h
          run_time_minutes: 120,
          amount: 650,
          status: 'Completed',
          completion_date: undefined,
          completed_at: undefined, // Missing completion timestamps must still count on Dec 6
        }),
        makeJob({
          id: 'j_dec6_5',
          job_number: 'CNC-105',
          job_date: '2026-12-06',
          machine_name: 'Big',
          start_time: '15:00',
          stop_time: '16:30', // 90m = 1.5h -> total Big 390m = 6.5h
          run_time_minutes: 90,
          amount: 650,
          status: 'Completed',
          billing_status: 'paid',
        }),
      ];

      const dash = computeCNCDashboardMetrics({
        cncJobs: fiveCompletedJobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: COST_55K,
        now: DEC6_NOW,
      });

      assert.equal(dash.completedJobsCount, 5);
      assert.equal(dash.completedJobValue, 3550);
      assert.equal(dash.revenueEarned, 3550);
      assert.equal(Math.round(dash.periodBreakEvenTarget), 2115);
      assert.ok(Math.abs(dash.netSurplus - (3550 - 55000 / 26)) < 0.01);
      assert.equal(dash.isSurplus, true);
      assert.ok(Math.abs(dash.targetAchievementPct - (3550 / (55000 / 26)) * 100) < 0.01);
      assert.equal(dash.smallMachineHours, '8.6');
      assert.equal(dash.bigMachineHours, '6.5');
    });

    it('3. Pending, Queued, In Progress, and Rework jobs do not contribute to Completed Work Value', () => {
      const mixedStatusJobs: CNCJob[] = [
        makeJob({ id: 'st_comp', job_date: '2026-12-06', amount: 1250, status: 'Completed' }),
        makeJob({ id: 'st_pend', job_date: '2026-12-06', amount: 4000, status: 'Pending' }),
        makeJob({ id: 'st_queue', job_date: '2026-12-06', amount: 3000, status: 'Queued' }),
        makeJob({ id: 'st_prog', job_date: '2026-12-06', amount: 2500, status: 'In Progress' }),
        makeJob({ id: 'st_rework', job_date: '2026-12-06', amount: 1800, status: 'Rework' }),
      ];

      const dash = computeCNCDashboardMetrics({
        cncJobs: mixedStatusJobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: COST_55K,
        now: DEC6_NOW,
      });

      assert.equal(dash.completedJobsCount, 1);
      assert.equal(dash.completedJobValue, 1250);
      assert.equal(dash.revenueEarned, 1250);
      assert.equal(dash.activeQueueCount, 2); // Queued + In Progress active machine queue jobs
    });

    it('5. Enforces full Dashboard vs Job Queue vs Monthly Report parity in IST across single day and month boundaries', () => {
      const fixtureJobs: CNCJob[] = [
        makeJob({
          id: 'con_1',
          job_date: '2026-12-05T19:00:00Z', // 2026-12-06 00:30 IST
          machine_name: 'Small',
          start_time: '08:00',
          stop_time: '12:00', // 240m = 4.0h
          amount: 1400,
          status: 'Completed',
        }),
        makeJob({
          id: 'con_2',
          job_date: '2026-12-06',
          completion_date: '2026-12-07',
          machine_name: 'Big',
          start_time: '09:30',
          stop_time: '12:00', // 150m = 2.5h
          amount: 1600,
          status: 'Completed',
        }),
        makeJob({
          id: 'con_3',
          job_date: '2026-12-06',
          machine_name: 'Small',
          start_time: '13:00',
          stop_time: '15:30', // 150m = 2.5h -> Small total Dec 6 = 6.5h
          amount: 900,
          status: 'Completed',
        }),
        // Nov 30 overnight job finishing Dec 1 02:00 IST (120m = 2.0h in Dec; work value attributed to Nov 30)
        makeJob({
          id: 'nov_overnight',
          job_date: '2026-11-30',
          machine_name: 'Big',
          start_time: '23:00',
          stop_time: '02:00',
          is_overnight: true, // 60m Nov 30 + 120m Dec 1
          amount: 2400,
          status: 'Completed',
        }),
      ];

      // A. Single-day (Dec 6) parity: Dashboard === Monthly Report (Dec 6) === Queue Summary
      const dayDash = computeCNCDashboardMetrics({
        cncJobs: fixtureJobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: COST_55K,
        now: DEC6_NOW,
      });

      const dayReport = computeCNCReportSummary({
        cncJobs: fixtureJobs,
        startYMD: '2026-12-06',
        endYMD: '2026-12-06',
      });

      const queueCompletedDec6 = filterCNCJobsByReportingDimension({
        jobs: fixtureJobs,
        startYMD: '2026-12-06',
        endYMD: '2026-12-06',
        dateDimension: 'completion_date',
      });
      const queueSummary = computeCNCQueueSummary({
        jobs: queueCompletedDec6,
        startYMD: '2026-12-06',
        endYMD: '2026-12-06',
      });

      assert.equal(dayDash.completedJobsCount, 3);
      assert.equal(dayReport.completedJobsCount, dayDash.completedJobsCount);
      assert.equal(queueSummary.completedJobsCount, dayDash.completedJobsCount);
      assert.equal(dayDash.completedJobValue, 3900); // 1400 + 1600 + 900
      assert.equal(dayDash.revenueEarned, 3900);
      assert.equal(dayReport.completedWorkValue, dayDash.completedJobValue);
      assert.equal(queueSummary.completedJobValue, dayDash.completedJobValue);
      assert.equal(dayDash.smallMachineHours, '6.5');
      assert.equal(dayReport.smallMachineHours, '6.5');
      assert.equal(queueSummary.smallMachineHours, '6.5');
      assert.equal(dayDash.bigMachineHours, '2.5');
      assert.equal(dayReport.bigMachineHours, '2.5');
      assert.equal(queueSummary.bigMachineHours, '2.5');

      // B. Full-month (Dec 2026) Dashboard vs Monthly Report parity
      const monthDash = computeCNCDashboardMetrics({
        cncJobs: fixtureJobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'currentmonth',
        costConfig: COST_55K,
        now: DEC31_NOW,
      });
      const monthReport = computeCNCReportSummary({
        cncJobs: fixtureJobs,
        startYMD: '2026-12-01',
        endYMD: '2026-12-31',
      });

      assert.equal(monthDash.completedJobsCount, 3);
      assert.equal(monthReport.completedJobsCount, monthDash.completedJobsCount);
      assert.equal(monthReport.completedWorkValue, monthDash.completedJobValue);
      assert.equal(monthDash.completedJobValue, 3900);
      assert.equal(monthReport.smallMachineHours, monthDash.smallMachineHours);
      assert.equal(monthReport.bigMachineHours, monthDash.bigMachineHours);
      assert.equal(monthReport.smallMachineHours, '6.5');
      assert.equal(monthReport.bigMachineHours, '4.5'); // 2.5h Dec 6 + 2.0h Dec 1 tail from Nov 30 overnight
    });

    it('6. Updating existing completed CNC jobs preserves confirmed amounts & legacy fields without overwriting with zero', () => {
      const historicalCompletedJob = makeJob({
        id: 'hist_1',
        job_date: '2026-12-06',
        amount: 2750,
        status: 'Completed',
        completion_date: '2026-12-06',
        billing_status: 'paid',
        invoice_ref: 'INV-HIST-12',
      });

      // Simulate preserving existing fields on operational edit (spread `...(editingJob || {})` + resolved amount)
      const fallbackAmount = resolveConfirmedOrderCNCAmount(undefined, historicalCompletedJob.amount);
      const updatedRecord: CNCJob = {
        ...historicalCompletedJob,
        notes: 'Updated spindle bit note',
        amount: fallbackAmount,
      };

      assert.equal(updatedRecord.amount, 2750);
      assert.equal(updatedRecord.billing_status, 'paid');
      assert.equal(updatedRecord.invoice_ref, 'INV-HIST-12');

      const dash = computeCNCDashboardMetrics({
        cncJobs: [updatedRecord],
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: COST_55K,
        now: DEC6_NOW,
      });
      assert.equal(dash.completedJobValue, 2750);
      assert.equal(dash.completedJobsCount, 1);
    });

    it('7. Keeps Small & Big machine hours strictly independent and excludes unmapped/blank machines', () => {
      assert.equal(resolveNormalizedCNCMachine('small'), 'Small');
      assert.equal(resolveNormalizedCNCMachine('Big'), 'Big');
      assert.equal(resolveNormalizedCNCMachine('Small CNC'), 'Unknown');
      assert.equal(resolveNormalizedCNCMachine('Router-X'), 'Unknown');

      const jobs: CNCJob[] = [
        makeJob({
          id: 'mh_small',
          job_date: '2026-12-06',
          machine_name: 'Small',
          start_time: '08:00',
          stop_time: '16:36', // 516m = 8.6h
          run_time_minutes: 516,
          amount: 1000,
          status: 'Completed',
        }),
        makeJob({
          id: 'mh_big',
          job_date: '2026-12-06',
          machine_name: 'Big',
          start_time: '09:00',
          stop_time: '15:30', // 390m = 6.5h
          run_time_minutes: 390,
          amount: 1000,
          status: 'Completed',
        }),
        makeJob({
          id: 'mh_unmapped',
          job_date: '2026-12-06',
          machine_name: 'Laser',
          run_time_minutes: 300,
          amount: 500,
          status: 'Completed',
        }),
      ];

      const dash = computeCNCDashboardMetrics({
        cncJobs: jobs,
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: COST_55K,
        now: DEC6_NOW,
      });

      assert.equal(dash.smallMachineHours, '8.6');
      assert.equal(dash.bigMachineHours, '6.5');
      assert.equal(dash.completedJobValue, 2500);
    });
  });

  describe('Phase 6 Regression: Firestore CNCJob Sanitization & Operator Diff Isolation', () => {
    it('strips null optional fields, drops unknown legacy keys, and normalizes dates/times/timestamps', () => {
      const serverTs = {
        seconds: 1796700000,
        nanoseconds: 0,
        toDate: () => new Date(1796700000 * 1000),
      };

      const dirtyJob = {
        id: 'cnc_job_legacy_1',
        jobName: 'Dinesh fali 1',
        job_number: 'CNC-2026-101',
        job_date: '08/12/2026',
        completion_date: '08/12/2026',
        job_type: 'Carving',
        status: 'Completed',
        machine_name: '   ', // empty/whitespace must be omitted rather than sent as ''
        start_time: '9:10',
        stop_time: '13:10',
        amount: '350',
        run_time_minutes: 240,
        operator_id: null,
        order_id: null,
        tool_id: null,
        customer_name: null,
        billing_date: null,
        notes: null,
        legacy_extra_field: 'should be stripped',
        __typename: 'LegacyCNCJob',
        created_at: { seconds: 1796600000, nanoseconds: 0 },
        updated_at: '2026-12-09T10:00:00.000Z',
      } as unknown as CNCJob & Record<string, unknown>;

      const sanitized = sanitizeCNCJobForFirestore(dirtyJob, { preservedCreatedAt: serverTs });
      const allowedSet = new Set<string>(CNC_JOB_ALLOWED_FIRESTORE_KEYS);

      for (const [k, v] of Object.entries(sanitized)) {
        assert.equal(allowedSet.has(k), true, `Unexpected key leaked: ${k}`);
        assert.notEqual(v, null, `Null optional value leaked for key: ${k}`);
        assert.notEqual(v, undefined, `Undefined value leaked for key: ${k}`);
      }

      assert.equal(sanitized.id, 'cnc_job_legacy_1');
      assert.equal(sanitized.job_date, '2026-12-08');
      assert.equal(sanitized.completion_date, '2026-12-08');
      assert.equal(sanitized.start_time, '09:10');
      assert.equal(sanitized.stop_time, '13:10');
      assert.equal(sanitized.amount, 350);
      assert.equal('machine_name' in sanitized, false);
      assert.equal('legacy_extra_field' in (sanitized as unknown as Record<string, unknown>), false);
      assert.equal(sanitized.created_at, serverTs as unknown as string);
    });

    it('restricts operator update diffs strictly to CNC_OPERATOR_EDITABLE_KEYS', () => {
      const existingDoc: Record<string, unknown> = {
        id: 'cnc_job_op_1',
        order_id: 'ord_1',
        operator_id: 'op_swapnil',
        operator_name: 'swapnildesigner',
        job_date: '2026-12-08',
        job_type: 'Turning',
        machine_name: 'Big',
        amount: 600,
        status: 'In Progress',
        created_at: '2026-12-08T04:00:00.000Z',
        billing_status: 'uninvoiced',
      };

      const nextSanitized = sanitizeCNCJobForFirestore({
        ...(existingDoc as unknown as CNCJob),
        amount: 9999, // restricted field attempt
        order_id: 'tampered_ord', // restricted field attempt
        status: 'Completed',
        completion_date: '2026-12-08',
        completed_at: '2026-12-08T12:30:00.000Z',
        updated_at: '2026-12-08T12:30:00.000Z',
      });

      const patch = buildOperatorCNCJobUpdatePatch(nextSanitized, existingDoc);
      const editableSet = new Set<string>(CNC_OPERATOR_EDITABLE_KEYS);
      for (const k of Object.keys(patch)) {
        assert.equal(editableSet.has(k), true, `Non-operator key included in patch: ${k}`);
      }
      assert.equal(patch.status, 'Completed');
      assert.equal(patch.completion_date, '2026-12-08');
      assert.equal('amount' in patch, false);
      assert.equal('order_id' in patch, false);
      assert.equal('created_at' in patch, false);
    });
  });

  describe('CNC Production Overview Machine-Type Card Drilldown & Queue Filtering', () => {
    const NOW = new Date('2026-12-06T12:00:00+05:30');

    it('maps Small and Big Machine Hours card drilldowns to exact machineFilter while preserving date range', () => {
      const dashToday = computeCNCDashboardMetrics({
        cncJobs: [],
        pendingQueueOrders: [],
        cncTools: [],
        preset: 'today',
        costConfig: DEFAULT_COST_CONFIG,
        now: NOW,
      });

      const smallDrill = resolveQueueFilterFromDashboardDrilldown({
        preset: 'today',
        bounds: dashToday.bounds,
        dateDimension: 'job_date',
        statusFilter: 'all',
        machineFilter: 'Small',
      });
      assert.equal(smallDrill.datePreset, 'today');
      assert.equal(smallDrill.dateDimension, 'job_date');
      assert.equal(smallDrill.statusFilter, 'all');
      assert.equal(smallDrill.machineFilter, 'Small');

      const bigDrill = resolveQueueFilterFromDashboardDrilldown({
        preset: 'today',
        bounds: dashToday.bounds,
        dateDimension: 'job_date',
        statusFilter: 'all',
        machineFilter: 'Big',
      });
      assert.equal(bigDrill.datePreset, 'today');
      assert.equal(bigDrill.machineFilter, 'Big');

      // Existing non-machine KPI drilldowns still reset machineFilter to 'all'
      const completedDrill = resolveQueueFilterFromDashboardDrilldown({
        preset: 'today',
        bounds: dashToday.bounds,
        dateDimension: 'completion_date',
        statusFilter: 'Completed',
      });
      assert.equal(completedDrill.machineFilter, 'all');
    });

    it('filters Job Queue strictly by Small / Big machine while preserving date filter, sorting, and All Machines reset', () => {
      const smallJobMorning = makeJob({
        id: 'q_small_1',
        job_number: 'CNC-S1',
        machine_name: 'Small',
        job_date: '2026-12-06',
        start_time: '09:00',
        stop_time: '10:00',
        status: 'Completed',
      });
      const smallJobNormalized = makeJob({
        id: 'q_small_2',
        job_number: 'CNC-S2',
        machine_name: ' small ',
        job_date: '2026-12-06',
        start_time: '11:00',
        stop_time: '12:00',
        status: 'In Progress',
      });
      const bigJobToday = makeJob({
        id: 'q_big_1',
        job_number: 'CNC-B1',
        machine_name: 'Big',
        job_date: '2026-12-06',
        start_time: '10:30',
        stop_time: '13:30',
        status: 'Completed',
      });
      const bigJobYesterday = makeJob({
        id: 'q_big_yest',
        job_number: 'CNC-B2',
        machine_name: 'BIG',
        job_date: '2026-12-05',
        start_time: '14:00',
        stop_time: '15:00',
        status: 'Completed',
      });
      const unknownMachineJob = makeJob({
        id: 'q_unknown_1',
        job_number: 'CNC-U1',
        machine_name: '',
        job_date: '2026-12-06',
        start_time: '15:00',
        stop_time: '16:00',
        status: 'Queued',
      });

      const queueItems = [
        ...[smallJobNormalized, bigJobToday, smallJobMorning, bigJobYesterday, unknownMachineJob].map(
          (job) => ({
            id: job.id,
            article_no: job.job_number,
            job_date: job.job_date,
            machine_name: job.machine_name || 'Small',
            start_time: job.start_time,
            stop_time: job.stop_time,
            isOrderPendingOnly: false,
            rawJob: job,
          })
        ),
        {
          id: 'pending_ord_101',
          article_no: 'ORD-101',
          job_date: '2026-12-06',
          machine_name: 'Small',
          isOrderPendingOnly: true,
        },
      ];

      const applyFilters = (machineFilter: 'all' | 'Small' | 'Big', datePreset: 'today' | 'all') =>
        queueItems
          .filter(
            (item) =>
              matchesQueueMachineFilter(item, machineFilter) &&
              matchesQueueDateAndTimeFilter(
                item,
                {
                  datePreset,
                  customStartDate: '',
                  customEndDate: '',
                  startTime: '',
                  endTime: '',
                  dateDimension: 'job_date',
                },
                NOW
              )
          )
          .sort(compareCNCQueueItemsChronologically);

      // 1. Small Machine + Today -> only Small jobs today in chronological order (excludes Big, blank machine, and unassigned pending orders)
      const smallToday = applyFilters('Small', 'today');
      assert.deepEqual(
        smallToday.map((i) => i.id),
        ['q_small_1', 'q_small_2']
      );

      // 2. Big Machine + Today -> only Big jobs today (excludes Dec 5 Big job and Small jobs)
      const bigToday = applyFilters('Big', 'today');
      assert.deepEqual(
        bigToday.map((i) => i.id),
        ['q_big_1']
      );

      // 3. Big Machine + All Dates -> includes Dec 6 & Dec 5 Big jobs sorted latest date first
      const bigAllDates = applyFilters('Big', 'all');
      assert.deepEqual(
        bigAllDates.map((i) => i.id),
        ['q_big_1', 'q_big_yest']
      );

      // 4. All Machines + All Dates -> restores full queue (including unknown & pending order)
      const allMachinesAllDates = applyFilters('all', 'all');
      assert.equal(allMachinesAllDates.length, 6);
    });
  });
