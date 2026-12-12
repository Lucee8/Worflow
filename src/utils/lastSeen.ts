/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ASIA_KOLKATA_TZ, getKolkataDateString, shiftYMD } from '../components/DateRangeFilter';
import type { User } from '../types';

export const NEVER_ACTIVE_LABEL = 'Never active yet';

const PLACEHOLDER_STRINGS = new Set([
  'never active yet',
  'never active',
  'just now',
  'n/a',
  'na',
  'null',
  'undefined',
  '-',
  '—',
]);

const SHORT_MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

function buildISTDate(
  year: number,
  month: number,
  day: number,
  hour24: number,
  minute: number,
  second = 0
): Date | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  if (
    !Number.isInteger(hour24) ||
    hour24 < 0 ||
    hour24 > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const iso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour24)}:${pad2(minute)}:${pad2(second)}+05:30`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function to24Hour(hour12: number, ampm: string): number | null {
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  const upper = ampm.toUpperCase();
  if (upper !== 'AM' && upper !== 'PM') return null;
  const base = hour12 % 12;
  return upper === 'PM' ? base + 12 : base;
}

function epochNumberToDate(num: number): Date | null {
  if (!Number.isFinite(num) || num <= 0) return null;
  // Unix seconds (< 1e12) vs Unix milliseconds (>= 1e12)
  const ms = Math.abs(num) < 1e12 ? num * 1000 : num;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Generates the canonical UTC ISO-8601 timestamp string written to Firestore `users/{id}.last_seen`.
 */
export function createCanonicalLastSeenTimestamp(now: Date = new Date()): string {
  const validNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return validNow.toISOString();
}

/**
 * Safely parses any supported Last Seen value into a valid Date:
 * - Date instances
 * - Firestore Timestamp objects (`.toDate()` or `{ seconds, nanoseconds }`)
 * - Unix epoch numbers (seconds or milliseconds) or numeric strings
 * - ISO-8601 strings (UTC `Z`, explicit offset, or naive ISO in Asia/Kolkata)
 * - Legacy app strings (e.g. `"Today, 5:45 PM (01/12/2026)"`, `"01 Dec 2026, 5:45 PM"`, `"01/12/2026, 5:45 PM"`)
 * Returns `null` for missing, placeholder, or invalid timestamps.
 */
export function parseLastSeenTimestamp(input: unknown): Date | null {
  if (input === null || input === undefined || typeof input === 'boolean') return null;

  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : new Date(input.getTime());
  }

  if (typeof input === 'number') {
    return epochNumberToDate(input);
  }

  if (typeof input === 'object') {
    const maybeTs = input as {
      toDate?: () => Date;
      seconds?: unknown;
      nanoseconds?: unknown;
      _seconds?: unknown;
      _nanoseconds?: unknown;
    };
    if (typeof maybeTs.toDate === 'function') {
      try {
        const d = maybeTs.toDate();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? new Date(d.getTime()) : null;
      } catch {
        return null;
      }
    }
    const rawSec = maybeTs.seconds ?? maybeTs._seconds;
    if (typeof rawSec === 'number' && Number.isFinite(rawSec) && rawSec > 0) {
      const rawNsec = maybeTs.nanoseconds ?? maybeTs._nanoseconds;
      const nsec = typeof rawNsec === 'number' && Number.isFinite(rawNsec) ? rawNsec : 0;
      const ms = rawSec * 1000 + Math.floor(nsec / 1e6);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
  }

  if (typeof input !== 'string') return null;

  const raw = input.trim();
  if (!raw) return null;
  if (PLACEHOLDER_STRINGS.has(raw.toLowerCase())) return null;

  // Numeric Unix timestamp stored as string (seconds or milliseconds)
  if (/^\d{9,16}(?:\.\d+)?$/.test(raw)) {
    return epochNumberToDate(Number(raw));
  }

  // Legacy app format: "Today, 5:45 PM (01/12/2026)" or "Yesterday, 4:20 PM (11/12/2026)"
  const legacyRelativeMatch = raw.match(
    /^(?:Today|Yesterday),\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\s*\((\d{1,2})\/(\d{1,2})\/(\d{4})\)$/i
  );
  if (legacyRelativeMatch) {
    const hour24 = to24Hour(Number(legacyRelativeMatch[1]), legacyRelativeMatch[4]);
    if (hour24 === null) return null;
    const minute = Number(legacyRelativeMatch[2]);
    const second = legacyRelativeMatch[3] ? Number(legacyRelativeMatch[3]) : 0;
    const day = Number(legacyRelativeMatch[5]);
    const month = Number(legacyRelativeMatch[6]);
    const year = Number(legacyRelativeMatch[7]);
    return buildISTDate(year, month, day, hour24, minute, second);
  }

  // Explicit IST display format: "01 Dec 2026, 5:45 PM"
  const namedMonthMatch = raw.match(
    /^(\d{1,2})\s+([A-Za-z]{3,4})\s+(\d{4}),\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i
  );
  if (namedMonthMatch) {
    const month = SHORT_MONTHS[namedMonthMatch[2].toLowerCase()];
    if (!month) return null;
    const hour24 = to24Hour(Number(namedMonthMatch[4]), namedMonthMatch[7]);
    if (hour24 === null) return null;
    const day = Number(namedMonthMatch[1]);
    const year = Number(namedMonthMatch[3]);
    const minute = Number(namedMonthMatch[5]);
    const second = namedMonthMatch[6] ? Number(namedMonthMatch[6]) : 0;
    return buildISTDate(year, month, day, hour24, minute, second);
  }

  // DD/MM/YYYY with 12-hour time: "01/12/2026, 5:45 PM"
  const dmyTimeMatch = raw.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i
  );
  if (dmyTimeMatch) {
    const hour24 = to24Hour(Number(dmyTimeMatch[4]), dmyTimeMatch[7]);
    if (hour24 === null) return null;
    const day = Number(dmyTimeMatch[1]);
    const month = Number(dmyTimeMatch[2]);
    const year = Number(dmyTimeMatch[3]);
    const minute = Number(dmyTimeMatch[5]);
    const second = dmyTimeMatch[6] ? Number(dmyTimeMatch[6]) : 0;
    return buildISTDate(year, month, day, hour24, minute, second);
  }

  // ISO-8601 datetime (with explicit timezone Z/offset OR naive in IST)
  const isoMatch = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/i
  );
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const normalizedIso = isoMatch[8]
      ? raw.replace(' ', 'T')
      : `${raw.replace(' ', 'T')}+05:30`;
    const parsedMs = Date.parse(normalizedIso);
    return Number.isNaN(parsedMs) ? null : new Date(parsedMs);
  }

  // ISO date-only YYYY-MM-DD (interpreted at IST noon)
  const isoDateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDateOnly) {
    return buildISTDate(Number(isoDateOnly[1]), Number(isoDateOnly[2]), Number(isoDateOnly[3]), 12, 0, 0);
  }

  // Standard RFC 2822 / JS Date.toString() formats (contain GMT/UTC/offset)
  if (/^(?:[A-Za-z]{3},?\s+)?[A-Za-z]{3}\s+\d{1,2}\s+\d{4}\b|GMT|UTC/i.test(raw)) {
    const parsedMs = Date.parse(raw);
    return Number.isNaN(parsedMs) ? null : new Date(parsedMs);
  }

  return null;
}

/**
 * Formats a Last Seen timestamp strictly using Asia/Kolkata (IST) calendar days:
 * - Same IST date: `Today, 6:53 PM`
 * - Previous IST date: `Yesterday, 4:20 PM`
 * - Older dates: `01 Dec 2026, 5:45 PM`
 * - Missing / invalid timestamps: `Never active yet`
 */
export function formatLastSeenIST(input: unknown, now: Date = new Date()): string {
  const date = parseLastSeenTimestamp(input);
  if (!date) return NEVER_ACTIVE_LABEL;

  const validNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const targetYMD = getKolkataDateString(date);
  const todayYMD = getKolkataDateString(validNow);
  const yesterdayYMD = shiftYMD(todayYMD, -1);

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone: ASIA_KOLKATA_TZ,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(date)
    .replace(/[\u00a0\u202f\s]+/g, ' ')
    .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase())
    .trim();

  if (targetYMD === todayYMD) {
    return `Today, ${timeStr}`;
  }
  if (targetYMD === yesterdayYMD) {
    return `Yesterday, ${timeStr}`;
  }

  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: ASIA_KOLKATA_TZ,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).formatToParts(date);

  const day = dateParts.find((p) => p.type === 'day')?.value ?? '01';
  const month = dateParts.find((p) => p.type === 'month')?.value ?? 'Jan';
  const year = dateParts.find((p) => p.type === 'year')?.value ?? '1970';

  return `${day} ${month} ${year}, ${timeStr}`;
}

export interface LoginMetadataWrite {
  auth_uid: string;
  google_linked?: boolean;
  password_configured?: boolean;
  activation_status: 'ACTIVE';
  last_seen: string;
}

/**
 * Builds the canonical user snapshot and Firestore login metadata payload
 * for an interactive Google SSO, Email/Password, or Account Activation login.
 */
export function buildLoginSessionUser(
  matched: User,
  firebaseUid: string,
  authMethod: 'google' | 'password' | 'activation',
  now: Date = new Date()
): { updatedUser: User; metadataPayload: LoginMetadataWrite } {
  const emailLower = matched.email.trim().toLowerCase();
  const canonicalLastSeen = createCanonicalLastSeenTimestamp(now);
  const googleLinked = authMethod === 'google' ? true : matched.google_linked;
  const passwordConfigured =
    authMethod === 'password' || authMethod === 'activation' ? true : matched.password_configured;

  const updatedUser: User = {
    ...matched,
    email: emailLower,
    auth_uid: firebaseUid,
    google_linked: googleLinked,
    password_configured: passwordConfigured,
    activation_status: 'ACTIVE',
    last_seen: canonicalLastSeen,
  };

  const metadataPayload: LoginMetadataWrite = {
    auth_uid: firebaseUid,
    google_linked: googleLinked,
    password_configured: passwordConfigured,
    activation_status: 'ACTIVE',
    last_seen: canonicalLastSeen,
  };

  return { updatedUser, metadataPayload };
}

