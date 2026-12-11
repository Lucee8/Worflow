/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';

export type DateRangePreset =
  | 'today'
  | '7days'
  | '30days'
  | '4months'
  | 'currentmonth'
  | 'all'
  | 'custom';

export const ASIA_KOLKATA_TZ = 'Asia/Kolkata';

export const DATE_FILTER_OPTIONS: ReadonlyArray<{ id: DateRangePreset; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '7days', label: '7 Days' },
  { id: '30days', label: '30 Days' },
  { id: '4months', label: '4 Months' },
  { id: 'currentmonth', label: 'Current Month' },
  { id: 'all', label: 'All Time' },
  { id: 'custom', label: 'Custom Range' },
];

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Returns YYYY-MM-DD in Asia/Kolkata (IST, UTC+05:30) for the given Date.
 */
export function getKolkataDateString(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ASIA_KOLKATA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

/**
 * Returns { year, month (1..12), day } in Asia/Kolkata timezone.
 */
export function getKolkataDateParts(date: Date = new Date()): {
  year: number;
  month: number;
  day: number;
} {
  const [y, m, d] = getKolkataDateString(date).split('-').map(Number);
  return { year: y, month: m, day: d };
}

/**
 * Shifts an IST YYYY-MM-DD date string by deltaDays using UTC calendar arithmetic
 * (safe because IST has no DST and YYYY-MM-DD maps 1:1 to calendar days).
 */
export function shiftYMD(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/**
 * Subtracts months from an IST YYYY-MM-DD string, clamping day to the target month's length.
 */
function subtractMonthsYMD(ymd: string, monthsBack: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) - monthsBack;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthZeroBased = ((totalMonths % 12) + 12) % 12;
  const maxDaysInTargetMonth = new Date(Date.UTC(targetYear, targetMonthZeroBased + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, maxDaysInTargetMonth);
  return `${targetYear}-${pad2(targetMonthZeroBased + 1)}-${pad2(clampedDay)}`;
}

export function getKolkataDaysAgoDateString(daysAgo: number, baseDate: Date = new Date()): string {
  return shiftYMD(getKolkataDateString(baseDate), -daysAgo);
}

export function istDayStartMs(ymd: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const ms = Date.parse(`${ymd}T00:00:00.000+05:30`);
  return Number.isNaN(ms) ? null : ms;
}

export function istDayEndMs(ymd: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const ms = Date.parse(`${ymd}T23:59:59.999+05:30`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Computes inclusive UTC epoch millisecond bounds anchored to Asia/Kolkata calendar days.
 */
export function getDateFilterBounds(
  preset: DateRangePreset,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): { startMs: number | null; endMs: number | null } {
  if (preset === 'all') return { startMs: null, endMs: null };

  const todayYMD = getKolkataDateString(now);
  const endToday = istDayEndMs(todayYMD);

  if (preset === 'today') {
    return { startMs: istDayStartMs(todayYMD), endMs: endToday };
  }

  if (preset === '7days') {
    return { startMs: istDayStartMs(shiftYMD(todayYMD, -6)), endMs: endToday };
  }

  if (preset === '30days') {
    return { startMs: istDayStartMs(shiftYMD(todayYMD, -29)), endMs: endToday };
  }

  if (preset === '4months') {
    return { startMs: istDayStartMs(subtractMonthsYMD(todayYMD, 4)), endMs: endToday };
  }

  if (preset === 'currentmonth') {
    const { year, month } = getKolkataDateParts(now);
    const monthStartYMD = `${year}-${pad2(month)}-01`;
    return { startMs: istDayStartMs(monthStartYMD), endMs: endToday };
  }

  if (preset === 'custom') {
    const startMs = customStart ? istDayStartMs(customStart.trim()) : null;
    const endMs = customEnd ? istDayEndMs(customEnd.trim()) : null;
    return { startMs, endMs };
  }

  return { startMs: null, endMs: null };
}

/**
 * Parses date strings, Date objects, epoch numbers, or Firestore Timestamp objects into UTC epoch ms.
 * Date-only strings (YYYY-MM-DD or DD/MM/YYYY) are anchored to Asia/Kolkata noon (12:00+05:30).
 */
export function parseDateTimestampMs(dateInput: unknown): number | null {
  if (dateInput === null || dateInput === undefined || dateInput === '') return null;

  if (typeof dateInput === 'number') {
    return Number.isFinite(dateInput) ? dateInput : null;
  }

  if (dateInput instanceof Date) {
    const ms = dateInput.getTime();
    return Number.isNaN(ms) ? null : ms;
  }

  if (typeof dateInput === 'object') {
    const maybeTs = dateInput as { toDate?: () => Date; seconds?: number; nanoseconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      const d = maybeTs.toDate();
      const ms = d instanceof Date ? d.getTime() : NaN;
      return Number.isNaN(ms) ? null : ms;
    }
    if (typeof maybeTs.seconds === 'number' && Number.isFinite(maybeTs.seconds)) {
      return maybeTs.seconds * 1000 + Math.floor((maybeTs.nanoseconds || 0) / 1e6);
    }
    return null;
  }

  const str = String(dateInput).trim();
  if (!str) return null;

  // Date-only YYYY-MM-DD -> IST noon
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const ms = Date.parse(`${str}T12:00:00.000+05:30`);
    return Number.isNaN(ms) ? null : ms;
  }

  // Date-only DD/MM/YYYY or DD-MM-YYYY -> IST noon
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.parse(`${year}-${pad2(month)}-${pad2(day)}T12:00:00.000+05:30`);
    return Number.isNaN(ms) ? null : ms;
  }

  // ISO datetime without explicit timezone -> interpret in Asia/Kolkata (+05:30)
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(str)) {
    const normalized = str.replace(' ', 'T') + '+05:30';
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
  }

  // Full ISO timestamp (with Z or offset) or general date string
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isDateInBounds(
  dateInput?: unknown,
  startMs?: number | null,
  endMs?: number | null
): boolean {
  if ((startMs === null || startMs === undefined) && (endMs === null || endMs === undefined)) {
    return true;
  }

  const time = parseDateTimestampMs(dateInput);
  if (time === null || Number.isNaN(time)) return false;

  if (startMs !== null && startMs !== undefined && time < startMs) return false;
  if (endMs !== null && endMs !== undefined && time > endMs) return false;
  return true;
}

export interface DateRangeFilterProps {
  value: DateRangePreset;
  onChange: (preset: DateRangePreset) => void;
  customStartDate: string;
  onCustomStartDateChange: (val: string) => void;
  customEndDate: string;
  onCustomEndDateChange: (val: string) => void;
  className?: string;
}

export const DateRangeFilter: React.FC<DateRangeFilterProps> = ({
  value,
  onChange,
  customStartDate,
  onCustomStartDateChange,
  customEndDate,
  onCustomEndDateChange,
  className = '',
}) => {
  return (
    <div className={`flex flex-col gap-1 ${className}`.trim()}>
      <div className="flex items-center bg-stone-200/70 p-0.5 rounded-2xl gap-0.5 overflow-x-auto max-w-full">
        {DATE_FILTER_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            onClick={() => onChange(option.id)}
            className={`whitespace-nowrap px-3 py-1.5 text-xs font-bold transition rounded-xl cursor-pointer ${
              value === option.id
                ? 'bg-[#593622] text-white shadow-xs'
                : 'text-stone-700 hover:text-stone-900 hover:bg-stone-300/50'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>

      {value === 'custom' && (
        <div className="flex items-center gap-2 pt-1 flex-wrap">
          <span className="text-[11px] font-semibold text-stone-500">From:</span>
          <input
            type="date"
            value={customStartDate}
            onChange={(e) => onCustomStartDateChange(e.target.value)}
            aria-label="Custom start date"
            className="border border-stone-300 rounded-lg px-2 py-1 text-xs text-stone-700 focus:outline-none focus:ring-1 focus:ring-[#593622] bg-white"
          />
          <span className="text-[11px] font-semibold text-stone-500">To:</span>
          <input
            type="date"
            value={customEndDate}
            onChange={(e) => onCustomEndDateChange(e.target.value)}
            aria-label="Custom end date"
            className="border border-stone-300 rounded-lg px-2 py-1 text-xs text-stone-700 focus:outline-none focus:ring-1 focus:ring-[#593622] bg-white"
          />
        </div>
      )}
    </div>
  );
};
