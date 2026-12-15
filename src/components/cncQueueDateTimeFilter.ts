/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CNCJob,
  CNCReportingDateDimension,
  Order,
} from '../types';
import {
  CNCDateFilterBounds,
  CNCDashboardDatePreset,
  getJobCompletionDateIST,
  getJobOperationalDateIST,
  isValidYMD,
  toISTDateYMD,
} from './cncDashboardDateFilter';
import {
  CNCMachineOption,
  resolveNormalizedCNCMachine,
} from './cncHelpers';
import {
  ASIA_KOLKATA_TZ,
  getKolkataDateParts,
  getKolkataDateString,
  istDayEndMs,
  istDayStartMs,
  parseDateTimestampMs,
  shiftYMD,
} from './DateRangeFilter';

export type CNCQueueDatePreset =
  | 'all'
  | 'today'
  | 'yesterday'
  | 'thisweek'
  | 'thismonth'
  | 'thisyear'
  | 'custom';

export const CNC_QUEUE_DATE_OPTIONS: ReadonlyArray<{
  id: CNCQueueDatePreset;
  label: string;
}> = [
  { id: 'all', label: 'All Dates' },
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'thisweek', label: 'This Week' },
  { id: 'thismonth', label: 'This Month' },
  { id: 'thisyear', label: 'This Year' },
  { id: 'custom', label: 'Custom Date Range' },
];

export interface CNCQueueDateTimeFilterState {
  datePreset: CNCQueueDatePreset;
  customStartDate: string;
  customEndDate: string;
  startTime: string; // HH:MM (24h) or ''
  endTime: string; // HH:MM (24h) or ''
  dateDimension?: CNCReportingDateDimension; // defaults to 'job_date'
}

export type CNCMachineFilter = 'all' | CNCMachineOption;

export const CNC_MACHINE_FILTER_OPTIONS: ReadonlyArray<{
  id: CNCMachineFilter;
  label: string;
}> = [
  { id: 'all', label: 'All Machines' },
  { id: 'Small', label: 'Small Machine' },
  { id: 'Big', label: 'Big Machine' },
];

export interface QueueFilterableItem {
  id?: string;
  article_no?: string;
  job_date: string;
  machine_name?: string;
  start_time?: string;
  stop_time?: string;
  is_overnight?: boolean;
  isOrderPendingOnly?: boolean;
  rawJob?: CNCJob;
  rawOrder?: Order;
}

/**
 * Evaluates whether a CNC Job Queue item matches the active machine-type filter.
 * Uses canonical machine classification (`Small` / `Big`), keeping unassigned pending orders
 * visible only under `all`.
 */
export function matchesQueueMachineFilter(
  item: Pick<QueueFilterableItem, 'rawJob' | 'machine_name' | 'isOrderPendingOnly'>,
  machineFilter: CNCMachineFilter = 'all'
): boolean {
  if (machineFilter === 'all') return true;
  if (item.isOrderPendingOnly) return false;
  const machineSource = item.rawJob ? item.rawJob.machine_name : item.machine_name;
  return resolveNormalizedCNCMachine(machineSource) === machineFilter;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Computes inclusive Asia/Kolkata epoch ms bounds for Job Queue date presets.
 */
export function getQueueDateFilterBounds(
  preset: CNCQueueDatePreset,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): {
  startYMD: string | null;
  endYMD: string | null;
  startMs: number | null;
  endMs: number | null;
  isValid: boolean;
} {
  if (preset === 'all') {
    return { startYMD: null, endYMD: null, startMs: null, endMs: null, isValid: true };
  }

  const todayYMD = getKolkataDateString(now);
  const { year, month } = getKolkataDateParts(now);

  if (preset === 'today') {
    return {
      startYMD: todayYMD,
      endYMD: todayYMD,
      startMs: istDayStartMs(todayYMD),
      endMs: istDayEndMs(todayYMD),
      isValid: true,
    };
  }

  if (preset === 'yesterday') {
    const yestYMD = shiftYMD(todayYMD, -1);
    return {
      startYMD: yestYMD,
      endYMD: yestYMD,
      startMs: istDayStartMs(yestYMD),
      endMs: istDayEndMs(yestYMD),
      isValid: true,
    };
  }

  if (preset === 'thisweek') {
    // ISO week in Asia/Kolkata: Monday..Sunday containing todayYMD
    const [y, m, d] = todayYMD.split('-').map(Number);
    const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
    const diffFromMonday = (dayOfWeek + 6) % 7;
    const weekStartYMD = shiftYMD(todayYMD, -diffFromMonday);
    const weekEndYMD = shiftYMD(weekStartYMD, 6);
    return {
      startYMD: weekStartYMD,
      endYMD: weekEndYMD,
      startMs: istDayStartMs(weekStartYMD),
      endMs: istDayEndMs(weekEndYMD),
      isValid: true,
    };
  }

  if (preset === 'thismonth') {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const startYMD = `${year}-${pad2(month)}-01`;
    const endYMD = `${year}-${pad2(month)}-${pad2(lastDay)}`;
    return {
      startYMD,
      endYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(endYMD),
      isValid: true,
    };
  }

  if (preset === 'thisyear') {
    const startYMD = `${year}-01-01`;
    const endYMD = `${year}-12-31`;
    return {
      startYMD,
      endYMD,
      startMs: istDayStartMs(startYMD),
      endMs: istDayEndMs(endYMD),
      isValid: true,
    };
  }

  // 'custom'
  const s = customStart?.trim() || '';
  const e = customEnd?.trim() || '';
  const validStart = isValidYMD(s) ? s : null;
  const validEnd = isValidYMD(e) ? e : null;

  if (validStart && validEnd && validEnd < validStart) {
    return {
      startYMD: validStart,
      endYMD: validEnd,
      startMs: Number.POSITIVE_INFINITY,
      endMs: Number.NEGATIVE_INFINITY,
      isValid: false,
    };
  }

  return {
    startYMD: validStart,
    endYMD: validEnd,
    startMs: validStart ? istDayStartMs(validStart) : null,
    endMs: validEnd ? istDayEndMs(validEnd) : null,
    isValid: true,
  };
}

/**
 * Parses 24-hour "HH:MM" into minutes since midnight [0..1439].
 */
export function parseHHMMToMinutes(hhmm?: string | null): number | null {
  if (!hhmm) return null;
  const match = hhmm.trim().match(/^(\d{1,2}):([0-5]\d)$/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23) return null;
  return h * 60 + m;
}

/**
 * Extracts minutes since midnight in Asia/Kolkata from an ISO timestamp / Date / epoch ms.
 */
export function getKolkataMinutesOfDay(dateInput: unknown): number | null {
  if (!dateInput) return null;
  if (
    typeof dateInput === 'string' &&
    (/^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim()) ||
      /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}$/.test(dateInput.trim()))
  ) {
    return null;
  }
  const ms = parseDateTimestampMs(dateInput);
  if (ms === null) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: ASIA_KOLKATA_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));

  const hourStr = parts.find((p) => p.type === 'hour')?.value;
  const minStr = parts.find((p) => p.type === 'minute')?.value;
  if (!hourStr || !minStr) return null;
  const hour = Number(hourStr) % 24;
  const minute = Number(minStr);
  if (Number.isNaN(hour) || Number.isNaN(minute)) return null;
  return hour * 60 + minute;
}

function intervalMatchesTimeBounds(
  intervalStart: number,
  intervalEnd: number,
  filterStart: number | null,
  filterEnd: number | null
): boolean {
  if (filterStart !== null && filterEnd !== null) {
    if (filterEnd < filterStart) return false;
    return intervalStart <= filterEnd && intervalEnd >= filterStart;
  }
  if (filterStart !== null) {
    return intervalEnd >= filterStart;
  }
  if (filterEnd !== null) {
    return intervalStart <= filterEnd;
  }
  return true;
}

interface DatedTimeInterval {
  ymd: string | null;
  start: number;
  end: number;
}

function isYMDInside(
  ymd: string | null,
  startYMD: string | null,
  endYMD: string | null
): boolean {
  if (!startYMD && !endYMD) return true;
  if (!ymd) return false;
  if (startYMD && ymd < startYMD) return false;
  if (endYMD && ymd > endYMD) return false;
  return true;
}

function pushDatedSessionIntervals(
  intervals: DatedTimeInterval[],
  baseYMD: string | null,
  startMin: number | null,
  stopMin: number | null,
  isOvernight?: boolean
): void {
  if (startMin !== null && stopMin !== null) {
    if (isOvernight || stopMin < startMin) {
      intervals.push({ ymd: baseYMD, start: startMin, end: 1439 });
      if (stopMin > 0) {
        intervals.push({
          ymd: baseYMD ? shiftYMD(baseYMD, 1) : null,
          start: 0,
          end: stopMin,
        });
      }
    } else {
      intervals.push({ ymd: baseYMD, start: startMin, end: stopMin });
    }
    return;
  }
  if (startMin !== null) {
    intervals.push({ ymd: baseYMD, start: startMin, end: startMin });
  } else if (stopMin !== null) {
    const stopYMD = isOvernight && baseYMD ? shiftYMD(baseYMD, 1) : baseYMD;
    intervals.push({ ymd: stopYMD, start: stopMin, end: stopMin });
  }
}

function matchesItemTimeBounds(
  item: QueueFilterableItem,
  filterStartMin: number | null,
  filterEndMin: number | null,
  rangeStartYMD: string | null,
  rangeEndYMD: string | null
): boolean {
  if (filterStartMin === null && filterEndMin === null) return true;
  if (
    filterStartMin !== null &&
    filterEndMin !== null &&
    filterEndMin < filterStartMin
  ) {
    return false;
  }

  const jobBaseYMD = toISTDateYMD(
    item.job_date || item.rawJob?.job_date || item.rawJob?.created_at || item.rawOrder?.created_at
  );

  // 1. Check recorded multi-session machine times (anchored per session IST date)
  const sessions = item.rawJob?.time_sessions;
  if (Array.isArray(sessions) && sessions.length > 0) {
    const validIntervals: DatedTimeInterval[] = [];
    for (const s of sessions) {
      const sessionYMD = toISTDateYMD(s?.session_date) || jobBaseYMD;
      pushDatedSessionIntervals(
        validIntervals,
        sessionYMD,
        parseHHMMToMinutes(s?.start_time),
        parseHHMMToMinutes(s?.stop_time),
        s?.is_overnight
      );
    }
    if (validIntervals.length > 0) {
      return validIntervals.some(
        (iv) =>
          isYMDInside(iv.ymd, rangeStartYMD, rangeEndYMD) &&
          intervalMatchesTimeBounds(iv.start, iv.end, filterStartMin, filterEndMin)
      );
    }
  }

  // 2. Check legacy single start_time / stop_time
  const startMin = parseHHMMToMinutes(item.start_time ?? item.rawJob?.start_time);
  const stopMin = parseHHMMToMinutes(item.stop_time ?? item.rawJob?.stop_time);
  if (startMin !== null || stopMin !== null) {
    const legacyIntervals: DatedTimeInterval[] = [];
    pushDatedSessionIntervals(
      legacyIntervals,
      jobBaseYMD,
      startMin,
      stopMin,
      item.is_overnight || item.rawJob?.is_overnight
    );
    return legacyIntervals.some(
      (iv) =>
        isYMDInside(iv.ymd, rangeStartYMD, rangeEndYMD) &&
        intervalMatchesTimeBounds(iv.start, iv.end, filterStartMin, filterEndMin)
    );
  }

  // 3. Fallback to Asia/Kolkata creation time if no spindle run times logged yet
  const createdTs = item.rawJob?.created_at || item.rawOrder?.created_at;
  const fallbackMins = getKolkataMinutesOfDay(createdTs);
  if (fallbackMins !== null) {
    const createdYMD = toISTDateYMD(createdTs);
    if (!isYMDInside(createdYMD, rangeStartYMD, rangeEndYMD)) {
      return false;
    }
    return intervalMatchesTimeBounds(
      fallbackMins,
      fallbackMins,
      filterStartMin,
      filterEndMin
    );
  }

  return false;
}

/**
 * Resolves whether a Queue item matches the given inclusive IST [startYMD, endYMD] bounds
 * under the chosen reporting date dimension.
 */
export function matchesQueueItemDateBoundsByDimension(
  item: QueueFilterableItem,
  startYMD: string | null,
  endYMD: string | null,
  dimension: CNCReportingDateDimension = 'job_date'
): boolean {
  if (item.rawJob?.is_deleted || item.rawJob?.deleted_at) {
    return false;
  }

  if (!startYMD && !endYMD) {
    if (dimension === 'completion_date') {
      return Boolean(item.rawJob && item.rawJob.status === 'Completed');
    }
    return true;
  }

  let targetYMD: string | null = null;
  if (item.rawJob) {
    targetYMD =
      dimension === 'completion_date'
        ? getJobCompletionDateIST(item.rawJob)
        : getJobOperationalDateIST(item.rawJob);
  } else {
    if (dimension !== 'job_date') {
      return false;
    }
    targetYMD = toISTDateYMD(item.job_date || item.rawOrder?.created_at);
  }

  return isYMDInside(targetYMD, startYMD, endYMD);
}

/**
 * Filters CNCJob records for a specific IST [startYMD, endYMD] window and reporting
 * date dimension so Queue and Dashboard comparisons operate on an identical basis.
 */
export function filterCNCJobsByReportingDimension(params: {
  jobs: ReadonlyArray<CNCJob>;
  startYMD: string | null;
  endYMD: string | null;
  isValid?: boolean;
  dateDimension: CNCReportingDateDimension;
}): CNCJob[] {
  const {
    jobs,
    startYMD,
    endYMD,
    isValid = true,
    dateDimension,
  } = params;
  if (!isValid) return [];
  return (jobs || []).filter((job) =>
    matchesQueueItemDateBoundsByDimension(
      { job_date: job.job_date, rawJob: job },
      startYMD,
      endYMD,
      dateDimension
    )
  );
}

/**
 * Evaluates whether a CNC Job Queue item matches the active Date & Time filter.
 */
export function matchesQueueDateAndTimeFilter(
  item: QueueFilterableItem,
  filter: CNCQueueDateTimeFilterState,
  now: Date = new Date()
): boolean {
  if (item.rawJob?.is_deleted || item.rawJob?.deleted_at) {
    return false;
  }

  const { startYMD, endYMD, isValid } = getQueueDateFilterBounds(
    filter.datePreset,
    filter.customStartDate,
    filter.customEndDate,
    now
  );

  if (!isValid) {
    return false;
  }

  const dimension = filter.dateDimension ?? 'job_date';
  if (
    !matchesQueueItemDateBoundsByDimension(
      item,
      startYMD,
      endYMD,
      dimension
    )
  ) {
    return false;
  }

  const filterStartMin = parseHHMMToMinutes(filter.startTime);
  const filterEndMin = parseHHMMToMinutes(filter.endTime);

  return matchesItemTimeBounds(
    item,
    filterStartMin,
    filterEndMin,
    startYMD,
    endYMD
  );
}

/**
 * Maps a Dashboard preset + computed IST bounds + KPI reporting dimension into
 * an exact Job Queue filter state so KPI drill-downs show the exact counted records.
 */
export function resolveQueueFilterFromDashboardDrilldown(params: {
  preset: CNCDashboardDatePreset;
  bounds: CNCDateFilterBounds;
  dateDimension: CNCReportingDateDimension;
  statusFilter?: string;
  machineFilter?: CNCMachineFilter;
}): {
  datePreset: CNCQueueDatePreset;
  customStartDate: string;
  customEndDate: string;
  dateDimension: CNCReportingDateDimension;
  statusFilter: string;
  machineFilter: CNCMachineFilter;
} {
  const {
    preset,
    bounds,
    dateDimension,
    statusFilter = 'all',
    machineFilter = 'all',
  } = params;
  let datePreset: CNCQueueDatePreset = 'custom';
  let customStartDate = bounds.startYMD || '';
  let customEndDate = bounds.endYMD || '';

  if (preset === 'all') {
    datePreset = 'all';
    customStartDate = '';
    customEndDate = '';
  } else if (preset === 'today' || preset === 'yesterday') {
    datePreset = preset;
    customStartDate = '';
    customEndDate = '';
  }

  return {
    datePreset,
    customStartDate,
    customEndDate,
    dateDimension,
    statusFilter,
    machineFilter,
  };
}

/**
 * Resolves the canonical Asia/Kolkata operational date (`YYYY-MM-DD`) for a Queue item.
 * Primary: `job_date`; fallback: `created_at`.
 */
export function getQueueItemOperationalDateIST(
  item: QueueFilterableItem
): string | null {
  if (item.rawJob) {
    return getJobOperationalDateIST(item.rawJob);
  }
  return toISTDateYMD(item.job_date || item.rawOrder?.created_at);
}

function resolveSessionStartTimestampMs(
  rawStartTime: string | undefined | null,
  anchorYMD: string | null
): number | null {
  if (!rawStartTime) return null;
  const trimmed = rawStartTime.trim();
  if (!trimmed) return null;

  const hhmmMins = parseHHMMToMinutes(trimmed);
  if (hhmmMins !== null) {
    if (!anchorYMD) return null;
    return istDayStartMs(anchorYMD) + hhmmMins * 60_000;
  }

  // Fallback for ISO/timestamp start values stored in Asia/Kolkata
  if (getKolkataMinutesOfDay(trimmed) !== null) {
    return parseDateTimestampMs(trimmed);
  }

  return null;
}

/**
 * Resolves the earliest valid machine running session start timestamp (epoch ms in IST)
 * for a Queue item. Uses multi-session `time_sessions` first (picking the earliest valid
 * start timestamp regardless of array order or running duration), then falls back to
 * top-level `start_time`. Returns `null` if the item has no valid running start time.
 */
export function getQueueItemRunningStartTimestampMs(
  item: QueueFilterableItem
): number | null {
  const jobBaseYMD = getQueueItemOperationalDateIST(item);

  const sessions = item.rawJob?.time_sessions;
  if (Array.isArray(sessions) && sessions.length > 0) {
    let earliestMs: number | null = null;
    for (const session of sessions) {
      const sessionYMD = toISTDateYMD(session?.session_date) || jobBaseYMD;
      const candidateMs = resolveSessionStartTimestampMs(
        session?.start_time,
        sessionYMD
      );
      if (candidateMs !== null && (earliestMs === null || candidateMs < earliestMs)) {
        earliestMs = candidateMs;
      }
    }
    if (earliestMs !== null) {
      return earliestMs;
    }
  }

  return resolveSessionStartTimestampMs(
    item.start_time ?? item.rawJob?.start_time,
    jobBaseYMD
  );
}

/**
 * Canonical comparator for the CNC Job Queue:
 * 1. Operational job date descending (latest date first, e.g. Dec 7 -> Dec 6 -> Dec 5; missing dates last).
 * 2. Within the same date, earliest valid machine running session start timestamp ascending
 *    (earliest morning first -> latest evening last; missing/stop-only start times last).
 * 3. Stable secondary tie-breaker: created_at ascending, natural article/job number ascending, id ascending.
 * Never sorts by running duration and never mutates job records.
 */
export function compareCNCQueueItemsChronologically(
  a: QueueFilterableItem,
  b: QueueFilterableItem
): number {
  const ymdA = getQueueItemOperationalDateIST(a);
  const ymdB = getQueueItemOperationalDateIST(b);

  if (ymdA !== ymdB) {
    if (ymdA !== null && ymdB !== null) {
      return ymdB.localeCompare(ymdA);
    }
    return ymdA !== null ? -1 : 1;
  }

  const startMsA = getQueueItemRunningStartTimestampMs(a);
  const startMsB = getQueueItemRunningStartTimestampMs(b);

  if (startMsA !== startMsB) {
    if (startMsA !== null && startMsB !== null) {
      return startMsA - startMsB;
    }
    return startMsA !== null ? -1 : 1;
  }

  const createdA = parseDateTimestampMs(
    a.rawJob?.created_at || a.rawOrder?.created_at
  );
  const createdB = parseDateTimestampMs(
    b.rawJob?.created_at || b.rawOrder?.created_at
  );
  if (createdA !== createdB) {
    if (createdA !== null && createdB !== null) {
      return createdA - createdB;
    }
    return createdA !== null ? -1 : 1;
  }

  const labelA = (a.article_no || a.rawJob?.job_number || '').trim();
  const labelB = (b.article_no || b.rawJob?.job_number || '').trim();
  if (labelA !== labelB) {
    const labelComp = labelA.localeCompare(labelB, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (labelComp !== 0) return labelComp;
  }

  const idA = (a.id || a.rawJob?.id || a.rawOrder?.id || '').trim();
  const idB = (b.id || b.rawJob?.id || b.rawOrder?.id || '').trim();
  return idA.localeCompare(idB);
}

