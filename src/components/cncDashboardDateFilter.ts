/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ActivityEvent,
  CNCDuplicateCluster,
  CNCJob,
  CNCJobStatus,
  CNCOperationalTargetSummary,
  CNCReportingDateDimension,
  CNCStatusCorrectionAuditPayload,
  CNCTool,
  Order,
  UserRole,
} from '../types';
import {
  isAdminRole,
  isCNCManagerRole,
  isOperatorRole,
  resolveNormalizedCNCMachine,
  sumCNCJobMachiningMinutesInRange,
} from './cncHelpers';
import {
  getKolkataDateParts,
  getKolkataDateString,
  isDateInBounds,
  istDayEndMs,
  istDayStartMs,
  parseDateTimestampMs,
  shiftYMD,
} from './DateRangeFilter';

export type CNCDashboardDatePreset =
  | 'today'
  | 'yesterday'
  | '7days'
  | '30days'
  | 'currentmonth'
  | 'lastmonth'
  | 'all'
  | 'custom';

export const CNC_DATE_FILTER_OPTIONS: ReadonlyArray<{
  id: CNCDashboardDatePreset;
  label: string;
}> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7days', label: '7 Days' },
  { id: '30days', label: '30 Days' },
  { id: 'currentmonth', label: 'Current Month' },
  { id: 'lastmonth', label: 'Last Month' },
  { id: 'all', label: 'All Time' },
  { id: 'custom', label: 'Custom Range' },
];

export interface WorkshopCostParameters {
  loanEmi: number;
  worker1Salary: number;
  worker2Salary: number;
  toolsConsumables: number;
  electricityMisc: number;
  workingDays: number;
}

export interface CNCDateFilterBounds {
  preset: CNCDashboardDatePreset;
  startYMD: string | null;
  endYMD: string | null;
  startMs: number | null;
  endMs: number | null;
  isValid: boolean;
  displayLabel: string;
  compactBadgeLabel: string;
  periodDays: number | null;
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function isValidYMD(value?: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return false;
  const [y, m, d] = value.trim().split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Converts any date string, ISO timestamp, Date, epoch ms, or Firestore Timestamp
 * into an Asia/Kolkata calendar date string (YYYY-MM-DD), or null if invalid.
 * Never falls back to today's date.
 */
export function toISTDateYMD(input: unknown): string | null {
  if (input === null || input === undefined || input === '') return null;
  if (typeof input === 'string') {
    const trimmed: string = input.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return isValidYMD(trimmed) ? trimmed : null;
    }
    const dmy = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmy) {
      const candidate = `${dmy[3]}-${pad2(Number(dmy[2]))}-${pad2(Number(dmy[1]))}`;
      return isValidYMD(candidate) ? candidate : null;
    }
  }
  const ms = parseDateTimestampMs(input);
  if (ms === null || Number.isNaN(ms)) return null;
  const ymd = getKolkataDateString(new Date(ms));
  return isValidYMD(ymd) ? ymd : null;
}

export function isYMDInBounds(
  ymd: string | null,
  bounds: Pick<CNCDateFilterBounds, 'preset' | 'startYMD' | 'endYMD' | 'isValid'>
): boolean {
  if (!bounds.isValid) return false;
  if (bounds.preset === 'all') return true;
  if (!ymd || !isValidYMD(ymd)) return false;
  if (bounds.startYMD && ymd < bounds.startYMD) return false;
  if (bounds.endYMD && ymd > bounds.endYMD) return false;
  return true;
}

export function formatYMDShort(ymd: string, includeYear: boolean = false): string {
  if (!isValidYMD(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const monthLabel = MONTH_SHORT_NAMES[m - 1] ?? '';
  return includeYear ? `${d} ${monthLabel} ${y}` : `${d} ${monthLabel}`;
}

export function countCalendarDaysInclusive(startYMD: string, endYMD: string): number {
  if (!isValidYMD(startYMD) || !isValidYMD(endYMD)) return 1;
  const [sy, sm, sd] = startYMD.split('-').map(Number);
  const [ey, em, ed] = endYMD.split('-').map(Number);
  const sUtc = Date.UTC(sy, sm - 1, sd);
  const eUtc = Date.UTC(ey, em - 1, ed);
  if (eUtc < sUtc) return 0;
  return Math.floor((eUtc - sUtc) / 86_400_000) + 1;
}

/**
 * Counts effective working days across a [startYMD, endYMD] span by capping each
 * calendar month's contribution at `workingDaysPerMonth` (and equating full calendar
 * months to exact `workingDaysPerMonth` so a full month equals 1x monthly overhead).
 */
export function countEffectiveWorkingDaysInSpan(
  startYMD: string,
  endYMD: string,
  workingDaysPerMonth: number
): number {
  const safeWorkingDays = Math.max(1, Math.round(workingDaysPerMonth || 26));
  if (!isValidYMD(startYMD) || !isValidYMD(endYMD) || endYMD < startYMD) {
    return 1;
  }
  if (startYMD === endYMD) return 1;

  const [sy, sm, sd] = startYMD.split('-').map(Number);
  const [ey, em, ed] = endYMD.split('-').map(Number);

  let total = 0;
  let y = sy;
  let m = sm;

  while (y < ey || (y === ey && m <= em)) {
    const daysInThisMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const spanStartDay = y === sy && m === sm ? sd : 1;
    const spanEndDay = y === ey && m === em ? ed : daysInThisMonth;
    const coveredDays = Math.max(0, spanEndDay - spanStartDay + 1);
    const isFullCalendarMonth = spanStartDay === 1 && spanEndDay === daysInThisMonth;

    total += isFullCalendarMonth
      ? safeWorkingDays
      : Math.min(coveredDays, safeWorkingDays);

    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  return Math.max(1, total);
}

/**
 * Resolves inclusive Asia/Kolkata epoch bounds and labels for all 8 CNC Dashboard presets.
 */
export function getCNCDateFilterBounds(
  preset: CNCDashboardDatePreset,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): CNCDateFilterBounds {
  const todayYMD = getKolkataDateString(now);
  const { year, month } = getKolkataDateParts(now);

  if (preset === 'today') {
    return {
      preset,
      startYMD: todayYMD,
      endYMD: todayYMD,
      startMs: istDayStartMs(todayYMD),
      endMs: istDayEndMs(todayYMD),
      isValid: true,
      displayLabel: `Today • ${formatYMDShort(todayYMD, true)}`,
      compactBadgeLabel: `Today • ${formatYMDShort(todayYMD, false)}`,
      periodDays: 1,
    };
  }

  if (preset === 'yesterday') {
    const yestYMD = shiftYMD(todayYMD, -1);
    return {
      preset,
      startYMD: yestYMD,
      endYMD: yestYMD,
      startMs: istDayStartMs(yestYMD),
      endMs: istDayEndMs(yestYMD),
      isValid: true,
      displayLabel: `Yesterday • ${formatYMDShort(yestYMD, true)}`,
      compactBadgeLabel: `Yesterday • ${formatYMDShort(yestYMD, false)}`,
      periodDays: 1,
    };
  }

  if (preset === '7days') {
    const startYMD = shiftYMD(todayYMD, -6);
    return {
      preset,
      startYMD,
      endYMD: todayYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(todayYMD),
      isValid: true,
      displayLabel: `Last 7 Days • ${formatYMDShort(startYMD)} – ${formatYMDShort(todayYMD, true)}`,
      compactBadgeLabel: `7 Days • ${formatYMDShort(startYMD)} – ${formatYMDShort(todayYMD)}`,
      periodDays: 7,
    };
  }

  if (preset === '30days') {
    const startYMD = shiftYMD(todayYMD, -29);
    return {
      preset,
      startYMD,
      endYMD: todayYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(todayYMD),
      isValid: true,
      displayLabel: `Last 30 Days • ${formatYMDShort(startYMD)} – ${formatYMDShort(todayYMD, true)}`,
      compactBadgeLabel: `30 Days • ${formatYMDShort(startYMD)} – ${formatYMDShort(todayYMD)}`,
      periodDays: 30,
    };
  }

  if (preset === 'currentmonth') {
    const startYMD = `${year}-${pad2(month)}-01`;
    const monthTitle = `${MONTH_SHORT_NAMES[month - 1]} ${year}`;
    return {
      preset,
      startYMD,
      endYMD: todayYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(todayYMD),
      isValid: true,
      displayLabel: `Current Month • ${monthTitle} (1 – ${formatYMDShort(todayYMD)})`,
      compactBadgeLabel: `${MONTH_SHORT_NAMES[month - 1]} ${year} MTD`,
      periodDays: countCalendarDaysInclusive(startYMD, todayYMD),
    };
  }

  if (preset === 'lastmonth') {
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    const startYMD = `${prevYear}-${pad2(prevMonth)}-01`;
    const endYMD = `${prevYear}-${pad2(prevMonth)}-${pad2(lastDay)}`;
    const monthTitle = `${MONTH_SHORT_NAMES[prevMonth - 1]} ${prevYear}`;
    return {
      preset,
      startYMD,
      endYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(endYMD),
      isValid: true,
      displayLabel: `Last Month • ${monthTitle}`,
      compactBadgeLabel: `${monthTitle}`,
      periodDays: lastDay,
    };
  }

  if (preset === 'custom') {
    const s = customStart?.trim() || '';
    const e = customEnd?.trim() || '';
    const valid = isValidYMD(s) && isValidYMD(e) && e >= s;
    if (!valid) {
      return {
        preset,
        startYMD: isValidYMD(s) ? s : null,
        endYMD: isValidYMD(e) ? e : null,
        startMs: null,
        endMs: null,
        isValid: false,
        displayLabel: 'Custom Range',
        compactBadgeLabel: 'Custom Range',
        periodDays: null,
      };
    }
    const sameYear = s.slice(0, 4) === e.slice(0, 4);
    const sameDay = s === e;
    const labelRange = sameDay
      ? formatYMDShort(s, true)
      : `${formatYMDShort(s, !sameYear)} – ${formatYMDShort(e, true)}`;
    return {
      preset,
      startYMD: s,
      endYMD: e,
      startMs: istDayStartMs(s),
      endMs: istDayEndMs(e),
      isValid: true,
      displayLabel: `Custom • ${labelRange}`,
      compactBadgeLabel: sameDay
        ? formatYMDShort(s, false)
        : `${formatYMDShort(s, false)} – ${formatYMDShort(e, false)}`,
      periodDays: countCalendarDaysInclusive(s, e),
    };
  }

  // 'all'
  return {
    preset: 'all',
    startYMD: null,
    endYMD: null,
    startMs: null,
    endMs: null,
    isValid: true,
    displayLabel: 'All Time (Complete History)',
    compactBadgeLabel: 'All Time',
    periodDays: null,
  };
}

/**
 * Excludes soft-deleted CNCJob records and deduplicates strictly by Firestore document `id`
 * (retaining the latest record by updated_at/completed_at/created_at).
 * Never drops distinct jobs sharing an `order_id` or `job_number`.
 */
export function deduplicateCNCJobs(
  jobs: ReadonlyArray<CNCJob>,
  deletedJobIds?: ReadonlySet<string> | ReadonlyArray<string>
): CNCJob[] {
  const deletedSet =
    deletedJobIds instanceof Set
      ? deletedJobIds
      : Array.isArray(deletedJobIds)
        ? new Set(deletedJobIds)
        : null;

  const map = new Map<string, CNCJob>();
  for (const job of jobs || []) {
    if (!job || !job.id) continue;
    if (job.is_deleted || job.deleted_at) continue;
    if (deletedSet && deletedSet.has(job.id)) continue;

    const existing = map.get(job.id);
    if (!existing) {
      map.set(job.id, job);
      continue;
    }
    const existingTs =
      parseDateTimestampMs(existing.updated_at || existing.completed_at || existing.created_at) ?? 0;
    const incomingTs =
      parseDateTimestampMs(job.updated_at || job.completed_at || job.created_at) ?? 0;
    if (incomingTs >= existingTs) {
      map.set(job.id, job);
    }
  }
  return Array.from(map.values());
}

/**
 * Non-destructively detects suspected duplicate CNC job records without hiding or discarding any job.
 * Legitimate multiple operations for the same order (e.g., Carving vs. Turning vs. Rework) have
 * different operation/machine/amount/duration signatures and are NOT flagged as duplicates.
 */
export function detectSuspectedDuplicateCNCJobs(
  jobs: ReadonlyArray<CNCJob>
): CNCDuplicateCluster[] {
  const deduped = deduplicateCNCJobs(jobs);
  const clusters: CNCDuplicateCluster[] = [];
  const seenPairs = new Set<string>();

  const orderOpGroups = new Map<string, CNCJob[]>();
  const jobNumberGroups = new Map<string, CNCJob[]>();

  for (const job of deduped) {
    const orderId = (job.order_id || '').trim();
    const jobDate = toISTDateYMD(job.job_date) || '';
    const amount = Math.round((Number(job.amount) || 0) * 100);
    const runMins = Math.round(Number(job.run_time_minutes) || 0);

    if (orderId && jobDate) {
      const key = [
        orderId.toLowerCase(),
        (job.job_type || '').trim().toLowerCase(),
        (job.machine_name || '').trim().toLowerCase(),
        jobDate,
        String(amount),
        String(runMins),
      ].join('|');
      const list = orderOpGroups.get(key) || [];
      list.push(job);
      orderOpGroups.set(key, list);
    }

    const jobNumber = (job.job_number || '').trim().toLowerCase();
    if (jobNumber && jobDate) {
      const key = [
        jobNumber,
        jobDate,
        (job.job_type || '').trim().toLowerCase(),
        String(amount),
        String(runMins),
      ].join('|');
      const list = jobNumberGroups.get(key) || [];
      list.push(job);
      jobNumberGroups.set(key, list);
    }
  }

  for (const [key, group] of orderOpGroups.entries()) {
    if (group.length < 2) continue;
    const idSignature = group
      .map((j) => j.id)
      .sort()
      .join(',');
    seenPairs.add(idSignature);
    clusters.push({
      clusterKey: `order:${key}`,
      matchReason: 'same_order_operation_signature',
      jobIds: group.map((j) => j.id),
      jobs: group,
    });
  }

  for (const [key, group] of jobNumberGroups.entries()) {
    if (group.length < 2) continue;
    const idSignature = group
      .map((j) => j.id)
      .sort()
      .join(',');
    if (seenPairs.has(idSignature)) continue;
    clusters.push({
      clusterKey: `jobnum:${key}`,
      matchReason: 'same_job_number_signature',
      jobIds: group.map((j) => j.id),
      jobs: group,
    });
  }

  return clusters;
}

/**
 * Operational / scheduled work date (IST YYYY-MM-DD) for Queue and active workflow counts.
 */
export function getJobOperationalDateIST(job: CNCJob): string | null {
  return toISTDateYMD(job.job_date) || toISTDateYMD(job.created_at);
}

/**
 * Completion reporting date (IST YYYY-MM-DD) used for Completed Jobs KPI and reports.
 * Uses the original operational CNC job date (`job_date`, falling back to `created_at`).
 * Never uses `completion_date`, `completed_at`, or `updated_at` for reporting attribution;
 * actual completion timestamps remain preserved on the job record for audit/history.
 */
export function getJobCompletionDateIST(job: CNCJob): string | null {
  if (job.status !== 'Completed') return null;
  return getJobOperationalDateIST(job);
}

/**
 * Resolves the confirmed customer order amount (₹) to carry into a CNC Job.
 * Checks explicit CNC amount override first, then confirmed `order.total_amount`.
 * Never falls back to a fake default if a positive confirmed order amount exists.
 */
export function resolveConfirmedOrderCNCAmount(
  order?: Partial<Order> | null,
  fallbackAmount: number = 0
): number {
  if (!order) return Math.max(0, Number(fallbackAmount) || 0);
  const explicitCncAmt = Number(order.cnc_amount);
  if (Number.isFinite(explicitCncAmt) && explicitCncAmt > 0) {
    return explicitCncAmt;
  }
  const confirmedOrderTotal = Number(order.total_amount);
  if (Number.isFinite(confirmedOrderTotal) && confirmedOrderTotal > 0) {
    return confirmedOrderTotal;
  }
  return Math.max(0, Number(fallbackAmount) || 0);
}

/**
 * Completion / reporting timestamp helper.
 */
export function getJobCompletionBillingTimestamp(job: CNCJob): unknown {
  return (
    getJobCompletionDateIST(job) ||
    job.job_date ||
    job.created_at
  );
}

/**
 * Creation / scheduled workflow timestamp used for Active / Queued / Pending jobs.
 */
export function getJobActivityTimestamp(job: CNCJob): unknown {
  return getJobOperationalDateIST(job) || job.job_date || job.created_at;
}

/**
 * Machining-log timestamp used for legacy single-timestamp references.
 */
export function getJobMachiningTimestamp(job: CNCJob): unknown {
  return job.job_date || job.completed_at || job.created_at;
}

/**
 * Resolves the IST date for a job under a specific reporting date dimension.
 */
export function getJobDateByDimensionIST(
  job: CNCJob,
  dimension: CNCReportingDateDimension
): string | null {
  switch (dimension) {
    case 'completion_date':
      return getJobCompletionDateIST(job);
    case 'job_date':
    default:
      return getJobOperationalDateIST(job);
  }
}

/**
 * Projects full Admin cost configuration into a Manager-safe operational target summary
 * without exposing confidential worker salaries or granular overhead expenses.
 */
export function sanitizeCostConfigToOperationalTarget(
  costConfig: WorkshopCostParameters & { version?: number; updated_at?: string }
): CNCOperationalTargetSummary {
  const workingDaysPerMonth = Math.max(
    1,
    Math.min(31, Math.round(Number(costConfig.workingDays) || 26))
  );
  const monthlyBreakEvenTotal =
    Math.max(0, Number(costConfig.loanEmi) || 0) +
    Math.max(0, Number(costConfig.worker1Salary) || 0) +
    Math.max(0, Number(costConfig.worker2Salary) || 0) +
    Math.max(0, Number(costConfig.toolsConsumables) || 0) +
    Math.max(0, Number(costConfig.electricityMisc) || 0);

  const dailyBreakEvenTarget = monthlyBreakEvenTotal / workingDaysPerMonth;
  const recommendedDailyTarget = dailyBreakEvenTarget * 1.2;

  return {
    id: 'cnc_operational_targets',
    dailyBreakEvenTarget,
    recommendedDailyTarget,
    monthlyBreakEvenTotal,
    workingDaysPerMonth,
    ...(costConfig.version !== undefined ? { version: costConfig.version } : {}),
    ...(costConfig.updated_at ? { updated_at: costConfig.updated_at } : {}),
  };
}

/**
 * Pure RBAC guard for CNC Job `amount` edits:
 * - Admins / Super Admins & CNC Managers: allowed to maintain confirmed job amounts.
 * - Operators & others: strictly denied.
 */
export function canRoleModifyCNCAmount(
  role: UserRole | string | undefined,
  _job?: CNCJob
): { allowed: boolean; requiresAudit: boolean; reason?: string } {
  if (isAdminRole(role) || isCNCManagerRole(role)) {
    return {
      allowed: true,
      requiresAudit: false,
    };
  }
  return {
    allowed: false,
    requiresAudit: false,
    reason: 'Operators and non-manager roles cannot set or modify CNC job amounts.',
  };
}

export function canRoleModifyCostConfig(
  role: UserRole | string | undefined
): boolean {
  return isAdminRole(role);
}

export function canRoleSoftDeleteCNCJob(
  role: UserRole | string | undefined
): boolean {
  return isAdminRole(role) || isCNCManagerRole(role);
}

export function canRolePurgeCNCJob(
  role: UserRole | string | undefined
): boolean {
  return isAdminRole(role);
}

export interface CNCStatusTransitionValidation {
  allowed: boolean;
  isManualOverride: boolean;
  requiresReason: boolean;
  requiresAtomicAudit: boolean;
  error?: string;
}

const WORKFLOW_FORWARD_TRANSITIONS: Record<CNCJobStatus, ReadonlyArray<CNCJobStatus>> = {
  Pending: ['Queued', 'In Progress', 'Completed', 'Rework'],
  Queued: ['In Progress', 'Completed', 'Rework', 'Pending'],
  'In Progress': ['Completed', 'Rework', 'Queued'],
  Rework: ['In Progress', 'Completed', 'Queued'],
  Completed: [], // Reverting Completed is strictly an Admin-only manual override
};

export function validateCNCStatusTransition(params: {
  role: UserRole | string | undefined;
  fromStatus: CNCJobStatus;
  toStatus: CNCJobStatus;
  reason?: string;
  isManualFormOverride?: boolean;
}): CNCStatusTransitionValidation {
  const { role, fromStatus, toStatus, reason, isManualFormOverride = false } = params;
  const trimmedReason = (reason || '').trim();

  if (fromStatus === toStatus) {
    return {
      allowed: true,
      isManualOverride: false,
      requiresReason: false,
      requiresAtomicAudit: false,
    };
  }

  const isRevertCompleted = fromStatus === 'Completed' && toStatus !== 'Completed';
  const isWorkflowAllowed = WORKFLOW_FORWARD_TRANSITIONS[fromStatus]?.includes(toStatus) ?? false;

  if (isOperatorRole(role)) {
    if (isManualFormOverride || isRevertCompleted) {
      return {
        allowed: false,
        isManualOverride: true,
        requiresReason: true,
        requiresAtomicAudit: true,
        error: 'Operators cannot perform manual status overrides or revert completed jobs.',
      };
    }
    if (!isWorkflowAllowed) {
      return {
        allowed: false,
        isManualOverride: false,
        requiresReason: false,
        requiresAtomicAudit: false,
        error: `Transition from ${fromStatus} to ${toStatus} is not permitted.`,
      };
    }
    return {
      allowed: true,
      isManualOverride: false,
      requiresReason: false,
      requiresAtomicAudit: false,
    };
  }

  if (isCNCManagerRole(role)) {
    if (isRevertCompleted || isManualFormOverride) {
      return {
        allowed: false,
        isManualOverride: true,
        requiresReason: true,
        requiresAtomicAudit: true,
        error: 'Manual status corrections and reverting Completed jobs require Admin authorization.',
      };
    }
    if (!isWorkflowAllowed) {
      return {
        allowed: false,
        isManualOverride: false,
        requiresReason: false,
        requiresAtomicAudit: false,
        error: `Transition from ${fromStatus} to ${toStatus} is not permitted.`,
      };
    }
    return {
      allowed: true,
      isManualOverride: false,
      requiresReason: false,
      requiresAtomicAudit: false,
    };
  }

  if (isAdminRole(role)) {
    const needsManualAudit = isRevertCompleted || isManualFormOverride;
    if (needsManualAudit && !trimmedReason) {
      return {
        allowed: false,
        isManualOverride: true,
        requiresReason: true,
        requiresAtomicAudit: true,
        error: 'A non-empty correction reason is required for manual status overrides.',
      };
    }
    return {
      allowed: true,
      isManualOverride: needsManualAudit,
      requiresReason: needsManualAudit,
      requiresAtomicAudit: needsManualAudit,
    };
  }

  return {
    allowed: false,
    isManualOverride: isManualFormOverride,
    requiresReason: false,
    requiresAtomicAudit: false,
    error: 'Insufficient permissions to change CNC job status.',
  };
}

/**
 * Builds the deterministic atomic status-correction bundle (job update patch + security audit log
 * + activity timeline proof event) for Phase 2 WriteBatch/Transaction commits.
 */
export function buildCNCStatusCorrectionAuditBundle(params: {
  job: CNCJob;
  toStatus: CNCJobStatus;
  reason: string;
  actor: {
    authUid: string;
    userId: string;
    name: string;
    email: string;
    role: UserRole | string;
  };
  auditLogId: string;
  activityEventId: string;
  now?: Date;
}): {
  jobPatch: Partial<CNCJob>;
  auditPayload: CNCStatusCorrectionAuditPayload;
  activityEvent: Omit<ActivityEvent, 'createdAt'>;
} {
  const { job, toStatus, reason, actor, auditLogId, activityEventId, now = new Date() } = params;
  const validation = validateCNCStatusTransition({
    role: actor.role,
    fromStatus: job.status,
    toStatus,
    reason,
    isManualFormOverride: true,
  });

  if (!validation.allowed) {
    throw new Error(validation.error || 'Unauthorized status correction.');
  }

  const correctedAt = now.toISOString();
  const trimmedReason = reason.trim();

  const jobPatch: Partial<CNCJob> = {
    status: toStatus,
    status_correction_reason: trimmedReason,
    status_corrected_by: actor.userId,
    status_corrected_at: correctedAt,
    updated_at: correctedAt,
    ...(toStatus === 'Completed' && !job.completion_date
      ? {
          completion_date: getKolkataDateString(now),
          completed_at: job.completed_at || correctedAt,
        }
      : {}),
  };

  const auditPayload: CNCStatusCorrectionAuditPayload = {
    jobId: job.id,
    jobNumber: job.job_number,
    fromStatus: job.status,
    toStatus,
    reason: trimmedReason,
    correctedBy: actor.name,
    correctedByUid: actor.authUid,
    correctedByRole: actor.role,
    correctedAt,
  };

  const activityEvent: Omit<ActivityEvent, 'createdAt'> = {
    id: activityEventId,
    module: 'cnc_workshop',
    action: 'STATUS_CHANGE',
    entityType: 'cnc_job',
    entityId: job.id,
    entityLabel: `${job.job_number}${job.jobName ? ` • ${job.jobName}` : ''}`,
    actorAuthUid: actor.authUid,
    actorUserId: actor.userId,
    actorName: actor.name,
    actorEmail: actor.email,
    actorRole: actor.role,
    summary: `Status manually corrected from ${job.status} to ${toStatus}: ${trimmedReason}`,
    changes: [{ field: 'status', from: job.status, to: toStatus }],
    metadata: {
      auditLogId,
      reason: trimmedReason,
    },
    proof: {
      collection: 'cncJobs',
      documentId: job.id,
    },
    verificationStatus: 'RULE_BOUND_MUTATION',
    source: 'web_client',
  };

  return { jobPatch, auditPayload, activityEvent };
}

export interface CNCDashboardComputedMetrics {
  bounds: CNCDateFilterBounds;
  completedJobsCount: number;
  inProgressJobsCount: number;
  queuedJobsCount: number;
  reworkJobsCount: number;
  activeQueueCount: number;
  /** Completed Work Value (₹) summed for completed jobs in the reporting period (canonical revenueEarned alias). */
  revenueEarned: number;
  /** Completed Work Value (₹) summed by operational job date in Asia/Kolkata. */
  completedJobValue: number;
  machiningMinutes: number;
  machiningHours: string;
  smallMachineMinutes: number;
  smallMachineHours: string;
  bigMachineMinutes: number;
  bigMachineHours: string;
  monthlyCostTarget: number;
  dailyBreakEven: number;
  recommendedDailyTarget: number;
  effectiveTargetDays: number;
  periodBreakEvenTarget: number;
  periodRecommendedTarget: number;
  netSurplus: number;
  isSurplus: boolean;
  targetAchievementPct: number;
  surplusPct: number;
  toBreakEvenAmount: number;
  toolsNeedingAttentionCount: number;
  qaPassRatePct: number;
  suspectedDuplicateClusters: CNCDuplicateCluster[];
}

export function computeCNCDashboardMetrics(params: {
  cncJobs: ReadonlyArray<CNCJob>;
  pendingQueueOrders: ReadonlyArray<Order>;
  cncTools: ReadonlyArray<CNCTool>;
  preset: CNCDashboardDatePreset;
  customStart?: string;
  customEnd?: string;
  costConfig?: WorkshopCostParameters;
  operationalTarget?: CNCOperationalTargetSummary;
  deletedJobIds?: ReadonlySet<string> | ReadonlyArray<string>;
  now?: Date;
}): CNCDashboardComputedMetrics {
  const {
    cncJobs,
    pendingQueueOrders,
    cncTools,
    preset,
    customStart,
    customEnd,
    costConfig,
    operationalTarget,
    deletedJobIds,
    now = new Date(),
  } = params;

  const bounds = getCNCDateFilterBounds(preset, customStart, customEnd, now);
  const { startYMD, endYMD } = bounds;

  const dedupedJobs = deduplicateCNCJobs(cncJobs, deletedJobIds);

  // Build set of order IDs already tracked by a CNCJob so pending orders are never double-counted
  const jobOrderIds = new Set<string>();
  for (const job of dedupedJobs) {
    if (job.order_id) jobOrderIds.add(job.order_id);
  }

  // 1. Completed Jobs & Completed Work Value (sum of confirmed amounts for Completed jobs in period)
  const completedJobs = dedupedJobs.filter(
    (j) =>
      j.status === 'Completed' &&
      isYMDInBounds(getJobCompletionDateIST(j), bounds)
  );
  const completedJobValue = completedJobs.reduce(
    (sum, j) => sum + Math.max(0, Number(j.amount) || 0),
    0
  );
  const revenueEarned = completedJobValue;

  // 2. Active / Queued / Rework Jobs: scheduled/operational job_date
  const inProgressJobs = dedupedJobs.filter(
    (j) =>
      j.status === 'In Progress' &&
      isYMDInBounds(getJobOperationalDateIST(j), bounds)
  );
  const queuedJobs = dedupedJobs.filter(
    (j) =>
      (j.status === 'Queued' || j.status === 'Pending') &&
      isYMDInBounds(getJobOperationalDateIST(j), bounds)
  );
  const reworkJobs = dedupedJobs.filter(
    (j) =>
      j.status === 'Rework' &&
      isYMDInBounds(getJobOperationalDateIST(j), bounds)
  );

  const pendingOrdersInRange = !bounds.isValid
    ? []
    : (pendingQueueOrders || []).filter((ord) => {
        if (!ord || (ord as any).is_deleted || (ord as any).deleted_at || jobOrderIds.has(ord.id)) {
          return false;
        }
        return isYMDInBounds(toISTDateYMD(ord.created_at || ord.updated_at), bounds);
      });

  // 3. Machining Hours: strictly IST calendar-date-split machining minutes (overnight-aware),
  // separated cleanly into Small and Big machines via canonical machine classifier.
  let machiningMinutes = 0;
  let smallMachineMinutes = 0;
  let bigMachineMinutes = 0;
  if (bounds.isValid) {
    for (const j of dedupedJobs) {
      const mins = sumCNCJobMachiningMinutesInRange(j, startYMD, endYMD);
      if (mins <= 0) continue;
      machiningMinutes += mins;
      const machineType = resolveNormalizedCNCMachine(j.machine_name);
      if (machineType === 'Small') {
        smallMachineMinutes += mins;
      } else if (machineType === 'Big') {
        bigMachineMinutes += mins;
      }
    }
  }
  const machiningHours = (machiningMinutes / 60).toFixed(1);
  const smallMachineHours = (smallMachineMinutes / 60).toFixed(1);
  const bigMachineHours = (bigMachineMinutes / 60).toFixed(1);

  // 4. Workshop Cost Structure Targets: supports both full Admin costConfig and Manager-safe operationalTarget
  const resolvedTarget: CNCOperationalTargetSummary = costConfig
    ? sanitizeCostConfigToOperationalTarget(costConfig)
    : operationalTarget || {
        dailyBreakEvenTarget: 0,
        recommendedDailyTarget: 0,
        monthlyBreakEvenTotal: 0,
        workingDaysPerMonth: 26,
      };

  const monthlyCostTarget = resolvedTarget.monthlyBreakEvenTotal;
  const workingDays = Math.max(1, Number(resolvedTarget.workingDaysPerMonth) || 26);
  const dailyBreakEven = resolvedTarget.dailyBreakEvenTarget;
  const recommendedDailyTarget = resolvedTarget.recommendedDailyTarget;

  let effectiveTargetDays = 1;
  if (bounds.preset === 'today' || bounds.preset === 'yesterday') {
    effectiveTargetDays = 1;
  } else if (bounds.preset === 'lastmonth') {
    effectiveTargetDays = workingDays;
  } else if (bounds.preset === 'all') {
    const todayYMD = getKolkataDateString(now);
    let earliestMs: number | null = null;
    for (const j of dedupedJobs) {
      const candidates = [
        j.completion_date,
        j.completed_at,
        j.job_date,
        j.created_at,
      ];
      for (const c of candidates) {
        const ms = parseDateTimestampMs(c);
        if (ms !== null && (earliestMs === null || ms < earliestMs)) {
          earliestMs = ms;
        }
      }
    }
    const earliestYMD =
      earliestMs !== null ? getKolkataDateString(new Date(earliestMs)) : todayYMD;
    const spanStart = earliestYMD <= todayYMD ? earliestYMD : todayYMD;
    effectiveTargetDays = countEffectiveWorkingDaysInSpan(
      spanStart,
      todayYMD,
      workingDays
    );
  } else if (bounds.startYMD && bounds.endYMD && bounds.isValid) {
    effectiveTargetDays = countEffectiveWorkingDaysInSpan(
      bounds.startYMD,
      bounds.endYMD,
      workingDays
    );
  }

  const periodBreakEvenTarget =
    bounds.preset === 'lastmonth'
      ? monthlyCostTarget
      : dailyBreakEven * effectiveTargetDays;
  const periodRecommendedTarget = periodBreakEvenTarget * 1.2;

  const netSurplus = completedJobValue - periodBreakEvenTarget;
  const isSurplus = netSurplus >= 0;
  const targetAchievementPct =
    periodBreakEvenTarget > 0 ? (completedJobValue / periodBreakEvenTarget) * 100 : 0;
  const surplusPct =
    periodBreakEvenTarget > 0
      ? ((completedJobValue - periodBreakEvenTarget) / periodBreakEvenTarget) * 100
      : 0;
  const toBreakEvenAmount = Math.max(0, Math.round(periodBreakEvenTarget - completedJobValue));

  // Tool Health remains real-time workshop bit stock/condition alerts
  const toolsNeedingAttentionCount = (cncTools || []).filter((t) => {
    if (!t || (t as any).is_deleted || (t as any).deleted_at) return false;
    return (
      t.condition === 'Needs Resharpening' ||
      t.condition === 'Worn Out' ||
      t.condition === 'Dull' ||
      t.condition === 'Broken/Retired' ||
      t.status === 'Out of stock' ||
      t.status === 'Low stock' ||
      t.quantity_in_stock <= (t.min_stock_level ?? t.reorder_level ?? 1)
    );
  }).length;

  const totalQualitySample = completedJobs.length + reworkJobs.length;
  const qaPassRatePct =
    totalQualitySample > 0
      ? Math.round((completedJobs.length / totalQualitySample) * 100)
      : 100;

  const suspectedDuplicateClusters = detectSuspectedDuplicateCNCJobs(dedupedJobs);

  return {
    bounds,
    completedJobsCount: completedJobs.length,
    inProgressJobsCount: inProgressJobs.length,
    queuedJobsCount: queuedJobs.length,
    reworkJobsCount: reworkJobs.length,
    activeQueueCount: queuedJobs.length + pendingOrdersInRange.length,
    revenueEarned,
    completedJobValue,
    machiningMinutes,
    machiningHours,
    smallMachineMinutes,
    smallMachineHours,
    bigMachineMinutes,
    bigMachineHours,
    monthlyCostTarget,
    dailyBreakEven,
    recommendedDailyTarget,
    effectiveTargetDays,
    periodBreakEvenTarget,
    periodRecommendedTarget,
    netSurplus,
    isSurplus,
    targetAchievementPct,
    surplusPct,
    toBreakEvenAmount,
    toolsNeedingAttentionCount,
    qaPassRatePct,
    suspectedDuplicateClusters,
  };
}

export interface CNCReportComputedSummary {
  operationalJobs: CNCJob[];
  scheduledWorkValue: number;
  completedJobsCount: number;
  completedWorkValue: number;
  machiningMinutes: number;
  machiningHours: string;
  smallMachineMinutes: number;
  smallMachineHours: string;
  bigMachineMinutes: number;
  bigMachineHours: string;
}

/**
 * Authoritative Monthly / Date Report summary sharing exact IST production date rules
 * and independent Small/Big machine-hour splitting with Dashboard.
 */
export function computeCNCReportSummary(params: {
  cncJobs: ReadonlyArray<CNCJob>;
  startYMD: string | null;
  endYMD: string | null;
  isValid?: boolean;
  deletedJobIds?: ReadonlySet<string> | ReadonlyArray<string>;
}): CNCReportComputedSummary {
  const {
    cncJobs,
    startYMD,
    endYMD,
    isValid = true,
    deletedJobIds,
  } = params;

  if (!isValid) {
    return {
      operationalJobs: [],
      scheduledWorkValue: 0,
      completedJobsCount: 0,
      completedWorkValue: 0,
      machiningMinutes: 0,
      machiningHours: '0.0',
      smallMachineMinutes: 0,
      smallMachineHours: '0.0',
      bigMachineMinutes: 0,
      bigMachineHours: '0.0',
    };
  }

  const dedupedJobs = deduplicateCNCJobs(cncJobs, deletedJobIds);

  const windowBounds: Pick<
    CNCDateFilterBounds,
    'preset' | 'startYMD' | 'endYMD' | 'isValid'
  > = {
    preset: startYMD || endYMD ? 'custom' : 'all',
    startYMD,
    endYMD,
    isValid: true,
  };

  const operationalJobs = dedupedJobs
    .filter((j) => isYMDInBounds(getJobOperationalDateIST(j), windowBounds))
    .sort((a, b) => {
      const ymdA = getJobOperationalDateIST(a) || '';
      const ymdB = getJobOperationalDateIST(b) || '';
      if (ymdB !== ymdA) return ymdB.localeCompare(ymdA);
      return (b.created_at || '').localeCompare(a.created_at || '');
    });

  let scheduledWorkValue = 0;
  let completedJobsCount = 0;
  let completedWorkValue = 0;

  for (const j of operationalJobs) {
    const amt = Math.max(0, Number(j.amount) || 0);
    scheduledWorkValue += amt;
    if (j.status === 'Completed') {
      completedJobsCount += 1;
      completedWorkValue += amt;
    }
  }

  let machiningMinutes = 0;
  let smallMachineMinutes = 0;
  let bigMachineMinutes = 0;
  for (const j of dedupedJobs) {
    const mins = sumCNCJobMachiningMinutesInRange(j, startYMD, endYMD);
    if (mins <= 0) continue;
    machiningMinutes += mins;
    const machineType = resolveNormalizedCNCMachine(j.machine_name);
    if (machineType === 'Small') {
      smallMachineMinutes += mins;
    } else if (machineType === 'Big') {
      bigMachineMinutes += mins;
    }
  }

  return {
    operationalJobs,
    scheduledWorkValue,
    completedJobsCount,
    completedWorkValue,
    machiningMinutes,
    machiningHours: (machiningMinutes / 60).toFixed(1),
    smallMachineMinutes,
    smallMachineHours: (smallMachineMinutes / 60).toFixed(1),
    bigMachineMinutes,
    bigMachineHours: (bigMachineMinutes / 60).toFixed(1),
  };
}

export interface CNCQueueComputedSummary {
  totalJobs: number;
  completedJobsCount: number;
  completedJobValue: number;
  machiningMinutes: number;
  smallMachineHours: string;
  bigMachineHours: string;
}

/**
 * Computes consistent production & runtime totals across a filtered set of active CNCJobs.
 */
export function computeCNCQueueSummary(params: {
  jobs: ReadonlyArray<CNCJob>;
  startYMD?: string | null;
  endYMD?: string | null;
}): CNCQueueComputedSummary {
  const { jobs, startYMD = null, endYMD = null } = params;
  const deduped = deduplicateCNCJobs(jobs);

  let completedJobsCount = 0;
  let completedJobValue = 0;
  let machiningMinutes = 0;
  let smallMachineMinutes = 0;
  let bigMachineMinutes = 0;

  for (const job of deduped) {
    const amt = Math.max(0, Number(job.amount) || 0);
    if (job.status === 'Completed') {
      completedJobsCount += 1;
      completedJobValue += amt;
    }

    const mins = sumCNCJobMachiningMinutesInRange(job, startYMD, endYMD);
    if (mins > 0) {
      machiningMinutes += mins;
      const mType = resolveNormalizedCNCMachine(job.machine_name);
      if (mType === 'Small') smallMachineMinutes += mins;
      else if (mType === 'Big') bigMachineMinutes += mins;
    }
  }

  return {
    totalJobs: deduped.length,
    completedJobsCount,
    completedJobValue,
    machiningMinutes,
    smallMachineHours: (smallMachineMinutes / 60).toFixed(1),
    bigMachineHours: (bigMachineMinutes / 60).toFixed(1),
  };
}

