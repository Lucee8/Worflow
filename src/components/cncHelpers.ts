  /**
   * @license
   * SPDX-License-Identifier: Apache-2.0
   */

  import { CNCJob, CNCMachineTimeSession, CNCMachineTimeSessionStatus, User, UserRole } from '../types';
  import { getKolkataDateString, parseDateTimestampMs, shiftYMD } from './DateRangeFilter';

  export const CNC_MACHINES = ['Small', 'Big'] as const;
  export type CNCMachineOption = (typeof CNC_MACHINES)[number];
  export type NormalizedCNCMachineType = CNCMachineOption | 'Unknown';

  /**
   * Classifies a job's assigned machine strictly into 'Small', 'Big', or 'Unknown'.
   * Missing, blank, or unrecognized values return 'Unknown' and are never silently
   * mapped to 'Small' or 'Big'.
   */
  export function resolveNormalizedCNCMachine(
    machineName?: string | null
  ): NormalizedCNCMachineType {
    if (typeof machineName !== 'string') return 'Unknown';
    const normalized = machineName.trim().toLowerCase();
    if (normalized === 'small') return 'Small';
    if (normalized === 'big') return 'Big';
    return 'Unknown';
  }

  export const CNC_STANDARD_MATERIALS = ['Teak Wood', 'Akashi', 'Shivan'] as const;
  export const CNC_MATERIAL_OPTIONS = ['Teak Wood', 'Akashi', 'Shivan', 'Other'] as const;
  export type CNCMaterialOption = (typeof CNC_MATERIAL_OPTIONS)[number];

  export const CNC_TOOL_OPTIONS: readonly string[] = [
    '60° V-Groove Carving Bit (1/2" Shank)',
    '6mm Solid Carbide Ball Nose',
    '90° V-Carve Chamfer Bit (1/2" Shank)',
    'Ball nose 1.5 mm',
    'Ball nose 2 mm',
    'Ball nose 4 mm',
    'Ball nose 5 mm',
    'Ball nose 6 mm',
    'Ball nose 8 mm',
    'Ball nose 12 mm',
    'Flat end mill 6 mm',
    'Flat end mill 12 mm',
    'Straight router 6 mm',
    'Straight router 12 mm',
    'Surfacing bit 25 mm',
    'Taper Ball nose 1 mm',
    'Taper Ball nose 3 mm',
    'Taper Ball nose 4 mm',
    'Tapper Ballnose 1.5 mm',
    'Tapper Ballnose 2 mm',
    'Turning Bit',
    'V-bit 60° (carving)',
    'V-bit 90°',
  ] as const;

  export function parseMaterialSelection(savedMaterial?: string | null): {
    materialOption: CNCMaterialOption;
    customMaterial: string;
  } {
    const trimmed = (savedMaterial || '').trim();
    if (!trimmed) {
      return { materialOption: 'Teak Wood', customMaterial: '' };
    }
    const matchedPreset = CNC_STANDARD_MATERIALS.find(
      (opt) => opt.toLowerCase() === trimmed.toLowerCase()
    );
    if (matchedPreset) {
      return { materialOption: matchedPreset, customMaterial: '' };
    }
    if (trimmed.toLowerCase() === 'other') {
      return { materialOption: 'Other', customMaterial: '' };
    }
    return { materialOption: 'Other', customMaterial: trimmed };
  }

  export function resolveMaterialForSave(
    materialOption: CNCMaterialOption,
    customMaterial: string
  ): { isValid: boolean; value: string; error?: string } {
    if (materialOption === 'Other') {
      const trimmedCustom = (customMaterial || '').trim();
      if (!trimmedCustom) {
        return {
          isValid: false,
          value: '',
          error: 'Please enter a custom Wood / Material name.',
        };
      }
      if (trimmedCustom.toLowerCase() === 'other') {
        return {
          isValid: false,
          value: '',
          error: 'Please enter the actual material name instead of "Other".',
        };
      }
      return { isValid: true, value: trimmedCustom };
    }
    return { isValid: true, value: materialOption };
  }

  export function getJobDisplayName(job?: Partial<CNCJob> | null): string {
    if (!job) return '';
    return (job.jobName || '').trim() || (job.customer_name || '').trim() || '';
  }

  /**
   * Returns Asia/Kolkata (IST) calendar date in YYYY-MM-DD without OS-timezone drift.
   */
  export function getLocalDateYYYYMMDD(date: Date = new Date()): string {
    return getKolkataDateString(date);
  }

  /**
   * Returns current time in Asia/Kolkata (IST) in strict 24-hour HH:MM format.
   */
  export function getKolkataTimeHHMM(date: Date = new Date()): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const rawHour = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const hour = rawHour === '24' ? '00' : rawHour.padStart(2, '0');
    const minute = (parts.find((p) => p.type === 'minute')?.value ?? '00').padStart(2, '0');
    return `${hour}:${minute}`;
  }

  /**
   * Returns current workshop time (Asia/Kolkata IST) in 24-hour HH:MM format.
   */
  export function getLocalTimeHHMM(date: Date = new Date()): string {
    return getKolkataTimeHHMM(date);
  }

  /**
   * Formats a YYYY-MM-DD string, ISO timestamp, or Date into DD/MM/YYYY.
   */
  export function formatDateDDMMYYYY(dateInput?: string | Date | null): string {
    if (!dateInput) return '—';
    if (dateInput instanceof Date) {
      if (isNaN(dateInput.getTime())) return '—';
      const [yyyy, mm, dd] = getKolkataDateString(dateInput).split('-');
      return `${dd}/${mm}/${yyyy}`;
    }
    const str = String(dateInput).trim();
    if (!str) return '—';
    const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymdMatch) {
      return `${ymdMatch[3]}/${ymdMatch[2]}/${ymdMatch[1]}`;
    }
    const dmyMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (dmyMatch) {
      return str;
    }
    const parsedMs = parseDateTimestampMs(str);
    if (parsedMs !== null) {
      const [yyyy, mm, dd] = getKolkataDateString(new Date(parsedMs)).split('-');
      return `${dd}/${mm}/${yyyy}`;
    }
    return str;
  }

  /**
   * Validates strict 24-hour HH:MM format (00:00 to 23:59).
   */
  export function isValid24HourTime(value?: string | null): boolean {
    if (!value) return false;
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim());
  }

  /**
   * Normalizes single-digit hours like "9:30" -> "09:30" on blur if valid.
   */
  export function normalize24HourTimeInput(value: string): string {
    const trimmed = value.trim();
    const match = trimmed.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return trimmed;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return trimmed;
  }

  export function parse24HourTimeToMinutes(hhmm?: string | null): number | null {
    if (!hhmm || !isValid24HourTime(hhmm)) return null;
    const [hStr, mStr] = hhmm.trim().split(':');
    return Number(hStr) * 60 + Number(mStr);
  }

  export type TimePeriod = 'AM' | 'PM';

  export interface Time12HourParts {
    hour: number; // 1..12
    minute: number; // 0..59
    period: TimePeriod;
  }

  /**
   * Converts a 24-hour HH:MM string (e.g. "00:15", "09:30", "13:45") into 12-hour parts.
   * Returns null if the input is empty or invalid.
   */
  export function parse24HourTo12Hour(hhmm?: string | null): Time12HourParts | null {
    if (!hhmm) return null;
    const normalized = normalize24HourTimeInput(hhmm);
    if (!isValid24HourTime(normalized)) return null;
    const [hStr, mStr] = normalized.split(':');
    const h24 = Number(hStr);
    const minute = Number(mStr);
    const period: TimePeriod = h24 >= 12 ? 'PM' : 'AM';
    const hour = h24 % 12 === 0 ? 12 : h24 % 12;
    return { hour, minute, period };
  }

  /**
   * Converts 12-hour parts (hour 1..12, minute 0..59, AM/PM) into strict 24-hour HH:MM.
   */
  export function format12HourTo24Hour(hour: number, minute: number, period: TimePeriod): string {
    const safeHour = Math.max(1, Math.min(12, Math.round(hour)));
    const safeMinute = Math.max(0, Math.min(59, Math.round(minute)));
    let h24 = safeHour % 12;
    if (period === 'PM') {
      h24 += 12;
    }
    return `${String(h24).padStart(2, '0')}:${String(safeMinute).padStart(2, '0')}`;
  }

  /**
   * Formats 12-hour parts as "hh:mm AM/PM" (e.g. "09:30 AM").
   */
  export function format12HourPartsDisplay(parts: Time12HourParts): string {
    return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')} ${parts.period}`;
  }

  /**
   * Formats a 24-hour HH:MM string as "hh:mm AM/PM" (e.g. "13:45" -> "01:45 PM").
   * Returns empty string if input is empty or invalid.
   */
  export function format24HourTo12HourDisplay(hhmm?: string | null): string {
    const parts = parse24HourTo12Hour(hhmm);
    if (!parts) return '';
    return format12HourPartsDisplay(parts);
  }

  /**
   * Formats integer minutes into 24-hour duration HH:MM (e.g. 150 -> "02:30").
   */
  export function formatMinutesToHHMM(totalMinutes: number): string {
    const safe = Math.max(0, Math.round(Number(totalMinutes) || 0));
    const hrs = Math.floor(safe / 60);
    const mins = safe % 60;
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  }

  export const CNC_SESSION_RUNNING_LABEL = 'Running – Stop Time Pending';
  export const CNC_SESSION_COMPLETED_LABEL = 'Completed';

  export interface RunningTimeResult {
    isValid: boolean;
    status: 'running' | 'completed' | 'invalid';
    formatted: string;
    minutes: number;
    isOvernight: boolean;
    error?: string;
  }

  /**
   * Calculates CNC Machine Running Time in HH:MM from 24-hour Start Time and optional Stop Time.
   * - When only Start Time is entered (Stop Time empty), marks session valid with status='running'
   *   ("Running – Stop Time Pending") and contributes 0 completed minutes.
   * - Supports same-day (Stop > Start) and overnight shifts (Stop < Start when isOvernight=true).
   */
  export function calculateMachineRunningTime(
    startTime?: string | null,
    stopTime?: string | null,
    isOvernight = false
  ): RunningTimeResult {
    const startRaw = (startTime || '').trim();
    const stopRaw = (stopTime || '').trim();

    if (!startRaw && !stopRaw) {
      return {
        isValid: false,
        status: 'invalid',
        formatted: '',
        minutes: 0,
        isOvernight,
        error: 'Start Time is required.',
      };
    }

    if (!startRaw && stopRaw) {
      return {
        isValid: false,
        status: 'invalid',
        formatted: '',
        minutes: 0,
        isOvernight,
        error: 'Start Time is required when Stop Time is entered.',
      };
    }

    const start = normalize24HourTimeInput(startRaw);
    if (!isValid24HourTime(start)) {
      return {
        isValid: false,
        status: 'invalid',
        formatted: '',
        minutes: 0,
        isOvernight,
        error: 'Select a valid Start Time value.',
      };
    }

    // Start Time present & valid, Stop Time still pending
    if (!stopRaw) {
      return {
        isValid: true,
        status: 'running',
        formatted: '',
        minutes: 0,
        isOvernight: Boolean(isOvernight),
      };
    }

    const stop = normalize24HourTimeInput(stopRaw);
    if (!isValid24HourTime(stop)) {
      return {
        isValid: false,
        status: 'invalid',
        formatted: '',
        minutes: 0,
        isOvernight,
        error: 'Select a valid Stop Time value.',
      };
    }

    const startMins = parse24HourTimeToMinutes(start)!;
    const stopMins = parse24HourTimeToMinutes(stop)!;

    if (startMins === stopMins) {
      return {
        isValid: false,
        status: 'invalid',
        formatted: '',
        minutes: 0,
        isOvernight,
        error: 'Stop Time cannot be the same as Start Time.',
      };
    }

    let diffMinutes = 0;
    if (stopMins > startMins) {
      diffMinutes = stopMins - startMins;
    } else {
      if (!isOvernight) {
        const startDisplay = format24HourTo12HourDisplay(start) || start;
        const stopDisplay = format24HourTo12HourDisplay(stop) || stop;
        return {
          isValid: false,
          status: 'invalid',
          formatted: '',
          minutes: 0,
          isOvernight: false,
          error: `Stop Time (${stopDisplay}) is earlier than Start Time (${startDisplay}). Enable "Overnight shift" if the job ran past midnight.`,
        };
      }
      diffMinutes = 24 * 60 - startMins + stopMins;
    }

    return {
      isValid: true,
      status: 'completed',
      formatted: formatMinutesToHHMM(diffMinutes),
      minutes: diffMinutes,
      isOvernight: stopMins < startMins ? true : isOvernight,
    };
  }

  export interface TimeSessionDraft {
    id: string;
    session_date?: string;
    start_time: string;
    stop_time: string;
    is_overnight: boolean;
    status?: CNCMachineTimeSessionStatus;
  }

  export interface EvaluatedTimeSession extends TimeSessionDraft {
    index: number;
    result: RunningTimeResult;
  }

  export interface MultiSessionEvaluation {
    sessions: EvaluatedTimeSession[];
    validSessions: CNCMachineTimeSession[];
    totalMinutes: number;
    totalFormatted: string;
    completedCount: number;
    pendingCount: number;
    hasPendingSessions: boolean;
    allValid: boolean;
    hasAnyInput: boolean;
    error?: string;
  }

  export function isTimeSessionUnfinished(
    session?: Partial<CNCMachineTimeSession | TimeSessionDraft> | null
  ): boolean {
    if (!session) return false;
    const raw = session as Partial<CNCMachineTimeSession> & {
      is_cancelled?: boolean;
      cancelled?: boolean;
      is_deleted?: boolean;
      deleted_at?: unknown;
    };
    if (raw.is_cancelled || raw.cancelled || raw.is_deleted || Boolean(raw.deleted_at)) {
      return false;
    }
    const startRaw = (session.start_time || '').trim();
    const stopRaw = (session.stop_time || '').trim();
    if (startRaw && !stopRaw) {
      return isValid24HourTime(normalize24HourTimeInput(startRaw));
    }
    if (session.status === 'running') {
      return !stopRaw || !isValid24HourTime(normalize24HourTimeInput(stopRaw));
    }
    return false;
  }

  export function resolveTimeSessionStatus(
    session?: Partial<CNCMachineTimeSession | TimeSessionDraft> | null
  ): CNCMachineTimeSessionStatus {
    return isTimeSessionUnfinished(session) ? 'running' : 'completed';
  }

  export function getTimeSessionStatusLabel(
    session?: Partial<CNCMachineTimeSession | TimeSessionDraft> | null
  ): string {
    return resolveTimeSessionStatus(session) === 'running'
      ? CNC_SESSION_RUNNING_LABEL
      : CNC_SESSION_COMPLETED_LABEL;
  }

  export function createEmptyTimeSession(id?: string): TimeSessionDraft {
    return {
      id: id || `session_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      start_time: '',
      stop_time: '',
      is_overnight: false,
      status: 'running',
    };
  }

  export function normalizeJobTimeSessions(job?: Partial<CNCJob> | null): TimeSessionDraft[] {
    if (Array.isArray(job?.time_sessions) && job.time_sessions.length > 0) {
      return job.time_sessions.map((s, idx) => {
        const start_time = (s?.start_time || '').trim();
        const stop_time = (s?.stop_time || '').trim();
        return {
          id: (s?.id || '').trim() || `session_${idx + 1}`,
          session_date: s?.session_date ? s.session_date.trim() : undefined,
          start_time,
          stop_time,
          is_overnight: Boolean(s?.is_overnight),
          status:
            s?.status === 'running' || (Boolean(start_time) && !stop_time)
              ? 'running'
              : 'completed',
        };
      });
    }
    if ((job?.start_time || '').trim() || (job?.stop_time || '').trim()) {
      const start_time = (job?.start_time || '').trim();
      const stop_time = (job?.stop_time || '').trim();
      return [
        {
          id: 'session_1',
          session_date: job?.job_date ? job.job_date.trim() : undefined,
          start_time,
          stop_time,
          is_overnight: Boolean(job?.is_overnight),
          status: Boolean(start_time) && !stop_time ? 'running' : 'completed',
        },
      ];
    }
    return [createEmptyTimeSession('session_1')];
  }

  export function evaluateTimeSessions(sessions: TimeSessionDraft[]): MultiSessionEvaluation {
    const safeSessions = sessions.length > 0 ? sessions : [createEmptyTimeSession('session_1')];
    const evaluated: EvaluatedTimeSession[] = safeSessions.map((session, index) => {
      const result = calculateMachineRunningTime(
        session.start_time,
        session.stop_time,
        Boolean(session.is_overnight)
      );
      return {
        ...session,
        status: result.status === 'completed' ? 'completed' : 'running',
        index,
        result,
      };
    });

    const hasAnyInput = evaluated.some(
      (s) => Boolean(s.start_time.trim()) || Boolean(s.stop_time.trim())
    );

    const validSessions: CNCMachineTimeSession[] = [];
    let totalMinutes = 0;
    let completedCount = 0;
    let pendingCount = 0;
    let firstError: string | undefined;

    evaluated.forEach((item) => {
      if (item.result.isValid) {
        const sessionDateField =
          item.session_date && /^\d{4}-\d{2}-\d{2}$/.test(item.session_date.trim())
            ? { session_date: item.session_date.trim() }
            : {};
        if (item.result.status === 'running') {
          pendingCount += 1;
          validSessions.push({
            id: item.id,
            ...sessionDateField,
            start_time: normalize24HourTimeInput(item.start_time),
            stop_time: '',
            running_time: '',
            duration_minutes: 0,
            is_overnight: Boolean(item.is_overnight),
            status: 'running',
          });
        } else {
          completedCount += 1;
          totalMinutes += item.result.minutes;
          validSessions.push({
            id: item.id,
            ...sessionDateField,
            start_time: normalize24HourTimeInput(item.start_time),
            stop_time: normalize24HourTimeInput(item.stop_time),
            running_time: item.result.formatted,
            duration_minutes: item.result.minutes,
            is_overnight: item.result.isOvernight,
            status: 'completed',
          });
        }
      } else if (!firstError) {
        const prefix = evaluated.length > 1 ? `Session ${item.index + 1}: ` : '';
        firstError = `${prefix}${item.result.error || 'Select a valid Start Time value.'}`;
      }
    });

    const allValid = evaluated.every((s) => s.result.isValid);

    return {
      sessions: evaluated,
      validSessions,
      totalMinutes,
      totalFormatted: formatMinutesToHHMM(totalMinutes),
      completedCount,
      pendingCount,
      hasPendingSessions: pendingCount > 0,
      allValid,
      hasAnyInput,
      error: allValid ? undefined : firstError,
    };
  }

  export function normalizeUserRole(role?: UserRole | string | null): string {
    if (!role) return '';
    return String(role).trim().toLowerCase().replace(/[\s-]+/g, '_');
  }

  export function isSuperAdminRole(role?: UserRole | string | null): boolean {
    return normalizeUserRole(role) === 'super_admin';
  }

  export function isAdminRole(role?: UserRole | string | null): boolean {
    const norm = normalizeUserRole(role);
    return norm === 'admin' || norm === 'super_admin';
  }

  export function isOperatorRole(role?: UserRole | string | null): boolean {
    const norm = normalizeUserRole(role);
    return norm === 'cnc_operator' || norm === 'operator';
  }

  export function isCNCManagerRole(role?: UserRole | string | null): boolean {
    const norm = normalizeUserRole(role);
    return norm === 'cnc_workshop' || norm === 'cnc_manager';
  }

  export function isUserActiveStatus(user?: { status?: string; is_active?: boolean } | null): boolean {
    if (!user) return false;
    const status = (user.status || (user.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    return status === 'ACTIVE';
  }

  /**
   * Returns all CNC operators (active + inactive) from the central user directory.
   */
  export function getAllCNCOperators(users: User[]): User[] {
    const seen = new Set<string>();
    return (users || []).filter((u) => {
      if (!u || !u.id || seen.has(u.id)) return false;
      if (!isOperatorRole(u.role)) return false;
      seen.add(u.id);
      return true;
    });
  }

  /**
   * Returns only ACTIVE CNC operators for dropdowns & job assignments.
   */
  export function getActiveCNCOperators(users: User[]): User[] {
    return getAllCNCOperators(users).filter((u) => isUserActiveStatus(u));
  }

  /**
   * Checks whether a CNCJob belongs to the given operator (by operator_id or legacy operator_name fallback).
   */
  export function jobBelongsToOperator(job: CNCJob, user: User): boolean {
    if (!job || !user) return false;
    if (job.operator_id && job.operator_id.trim()) {
      return job.operator_id.trim() === user.id;
    }
    const jobOpName = (job.operator_name || '').trim().toLowerCase();
    const userName = (user.name || '').trim().toLowerCase();
    return Boolean(jobOpName && userName && jobOpName === userName);
  }

  /**
   * Filters active (non-deleted), deduplicated CNC jobs according to role permissions:
   * - Operators see ONLY their own assigned jobs.
   * - Admins / Super Admins / CNC Managers see all active jobs.
   */
  export function filterJobsForUser(jobs: CNCJob[], currentUser: User): CNCJob[] {
    if (!currentUser) return [];
    const seen = new Set<string>();
    const activeUnique = (jobs || []).filter((j) => {
      if (!j || !j.id || j.is_deleted || Boolean(j.deleted_at)) return false;
      if (seen.has(j.id)) return false;
      seen.add(j.id);
      return true;
    });
    if (isOperatorRole(currentUser.role)) {
      return activeUnique.filter((j) => jobBelongsToOperator(j, currentUser));
    }
    return activeUnique;
  }

  function isCancelledCNCStatus(status?: string | null): boolean {
    return String(status || '').trim().toLowerCase() === 'cancelled';
  }

  function isInvalidOrCancelledSession(session?: CNCMachineTimeSession | null): boolean {
    if (!session) return true;
    const raw = session as CNCMachineTimeSession & {
      is_cancelled?: boolean;
      cancelled?: boolean;
      is_deleted?: boolean;
      deleted_at?: unknown;
    };
    if (raw.is_cancelled || raw.cancelled || raw.is_deleted || Boolean(raw.deleted_at)) {
      return true;
    }
    const hasStartInput = Boolean(raw.start_time && String(raw.start_time).trim());
    const hasStopInput = Boolean(raw.stop_time && String(raw.stop_time).trim());
    if (hasStartInput || hasStopInput) {
      const startNorm = raw.start_time ? normalize24HourTimeInput(raw.start_time) : '';
      const stopNorm = raw.stop_time ? normalize24HourTimeInput(raw.stop_time) : '';
      const startM = parse24HourTimeToMinutes(startNorm);
      const stopM = parse24HourTimeToMinutes(stopNorm);
      if (hasStartInput && hasStopInput) {
        if (startM === null || stopM === null || startM === stopM) {
          return true;
        }
      } else if (hasStartInput && startM === null) {
        return true;
      } else if (hasStopInput && stopM === null) {
        return true;
      }
    }
    return false;
  }

  export function hasJobPendingRunningSession(job?: Partial<CNCJob> | null): boolean {
    if (!job || job.is_deleted || Boolean(job.deleted_at) || isCancelledCNCStatus(job.status)) {
      return false;
    }
    if (Array.isArray(job.time_sessions) && job.time_sessions.length > 0) {
      return job.time_sessions.some(
        (s) => !isInvalidOrCancelledSession(s) && isTimeSessionUnfinished(s)
      );
    }
    const startRaw = (job.start_time || '').trim();
    const stopRaw = (job.stop_time || '').trim();
    return Boolean(startRaw) && !stopRaw && isValid24HourTime(normalize24HourTimeInput(startRaw));
  }

  /**
   * Resolves numeric completed machine running minutes from time_sessions, machine_running_time, or legacy run_time_minutes.
   * Strictly excludes unfinished ("Running – Stop Time Pending") sessions.
   */
  export function getJobRunningMinutes(job: CNCJob): number {
    if (!job || job.is_deleted || Boolean(job.deleted_at) || isCancelledCNCStatus(job.status)) {
      return 0;
    }
    if (Array.isArray(job.time_sessions) && job.time_sessions.length > 0) {
      const seenSessionIds = new Set<string>();
      let sum = 0;
      for (const s of job.time_sessions) {
        if (isInvalidOrCancelledSession(s) || isTimeSessionUnfinished(s)) continue;
        const sessionId = typeof s.id === 'string' ? s.id.trim() : '';
        if (sessionId) {
          if (seenSessionIds.has(sessionId)) continue;
          seenSessionIds.add(sessionId);
        }
        const startNorm = s.start_time ? normalize24HourTimeInput(s.start_time) : '';
        const stopNorm = s.stop_time ? normalize24HourTimeInput(s.stop_time) : '';
        const startM = parse24HourTimeToMinutes(startNorm);
        const stopM = parse24HourTimeToMinutes(stopNorm);
        if (startM !== null && stopM !== null && startM !== stopM) {
          const span = s.is_overnight || stopM < startM ? 1440 - startM + stopM : stopM - startM;
          sum += Math.max(0, Math.round(span));
        } else if (!s.start_time && !s.stop_time && s.status !== 'running') {
          sum += Math.max(0, Math.round(Number(s.duration_minutes) || 0));
        }
      }
      return sum;
    }
    if ((job.start_time || '').trim() && !(job.stop_time || '').trim()) {
      return 0;
    }
    if (job.machine_running_time) {
      const match = job.machine_running_time.trim().match(/^(\d+):([0-5]\d)$/);
      if (match) {
        return Number(match[1]) * 60 + Number(match[2]);
      }
    }
    return Math.max(0, Math.round(Number(job.run_time_minutes ?? job.completion_time_minutes ?? 0) || 0));
  }

  function normalizeISTCalendarYMD(input?: unknown): string | null {
    if (input === null || input === undefined || input === '') return null;
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const [y, m, d] = trimmed.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        if (
          dt.getUTCFullYear() === y &&
          dt.getUTCMonth() === m - 1 &&
          dt.getUTCDate() === d
        ) {
          return trimmed;
        }
        return null;
      }
      const dmy = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (dmy) {
        const d = Number(dmy[1]);
        const m = Number(dmy[2]);
        const y = Number(dmy[3]);
        const dt = new Date(Date.UTC(y, m - 1, d));
        if (
          dt.getUTCFullYear() === y &&
          dt.getUTCMonth() === m - 1 &&
          dt.getUTCDate() === d
        ) {
          return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }
        return null;
      }
    }
    const ms = parseDateTimestampMs(input);
    if (ms === null) return null;
    return getKolkataDateString(new Date(ms));
  }

  function addMinutesSlice(
    map: Record<string, number>,
    ymd: string,
    minutes: number
  ): void {
    const safeMins = Math.max(0, Math.round(minutes));
    if (safeMins <= 0) return;
    map[ymd] = (map[ymd] || 0) + safeMins;
  }

  function allocateIntervalMinutesByISTDate(
    map: Record<string, number>,
    baseYMD: string,
    startTime?: string | null,
    stopTime?: string | null,
    isOvernight?: boolean,
    fallbackDurationMinutes?: number
  ): boolean {
    const hasStartInput = Boolean(startTime && String(startTime).trim());
    const hasStopInput = Boolean(stopTime && String(stopTime).trim());
    const startNorm = startTime ? normalize24HourTimeInput(startTime) : '';
    const stopNorm = stopTime ? normalize24HourTimeInput(stopTime) : '';
    const startM = parse24HourTimeToMinutes(startNorm);
    const stopM = parse24HourTimeToMinutes(stopNorm);

    if (startM !== null && stopM !== null && startM !== stopM) {
      if (isOvernight || stopM < startM) {
        // Split cleanly across Asia/Kolkata midnight boundary:
        // [start_time -> 24:00) on baseYMD, [00:00 -> stop_time] on baseYMD + 1 day
        const preMidnight = 1440 - startM;
        const postMidnight = stopM;
        addMinutesSlice(map, baseYMD, preMidnight);
        if (postMidnight > 0) {
          addMinutesSlice(map, shiftYMD(baseYMD, 1), postMidnight);
        }
        return true;
      }
      addMinutesSlice(map, baseYMD, stopM - startM);
      return true;
    }

    // Only allow fallback duration when no explicit interval strings were provided (true duration-only legacy sessions).
    // Reject invalid intervals (e.g. equal start/stop times or unparseable timestamps).
    if (!hasStartInput && !hasStopInput && fallbackDurationMinutes && fallbackDurationMinutes > 0) {
      addMinutesSlice(map, baseYMD, fallbackDurationMinutes);
      return true;
    }

    return false;
  }

  /**
   * Splits a CNCJob's machining minutes across its actual Asia/Kolkata calendar dates.
   * Overnight sessions (e.g., 23:00 on Dec 5 -> 02:00 on Dec 6) allocate 60 min to Dec 5
   * and 120 min to Dec 6 instead of attributing the entire duration to one date.
   */
  export function splitCNCJobMachiningMinutesByISTDate(
    job: CNCJob
  ): Record<string, number> {
    const slices: Record<string, number> = {};
    if (!job || job.is_deleted || Boolean(job.deleted_at) || isCancelledCNCStatus(job.status)) {
      return slices;
    }

    const jobBaseYMD = normalizeISTCalendarYMD(job.job_date);

    if (Array.isArray(job.time_sessions) && job.time_sessions.length > 0) {
      const seenSessionIds = new Set<string>();
      for (const session of job.time_sessions) {
        if (isInvalidOrCancelledSession(session) || isTimeSessionUnfinished(session)) continue;
        const sessionId = typeof session.id === 'string' ? session.id.trim() : '';
        if (sessionId) {
          if (seenSessionIds.has(sessionId)) continue;
          seenSessionIds.add(sessionId);
        }
        const sessionBaseYMD =
          normalizeISTCalendarYMD(session?.session_date) || jobBaseYMD;
        if (!sessionBaseYMD) continue;
        allocateIntervalMinutesByISTDate(
          slices,
          sessionBaseYMD,
          session?.start_time,
          session?.stop_time,
          Boolean(session?.is_overnight),
          Number(session?.duration_minutes) || 0
        );
      }
      return slices;
    }

    if (!jobBaseYMD) return slices;

    if (job.start_time || job.stop_time) {
      // Unfinished Start-Time-only job must contribute 0 completed minutes
      if ((job.start_time || '').trim() && !(job.stop_time || '').trim()) {
        return slices;
      }
      const allocatedLegacyInterval = allocateIntervalMinutesByISTDate(
        slices,
        jobBaseYMD,
        job.start_time,
        job.stop_time,
        Boolean(job.is_overnight),
        getJobRunningMinutes(job)
      );
      if (allocatedLegacyInterval) return slices;
      // Do not fall back to generic duration when start_time == stop_time or invalid explicit timestamps exist
      if (job.start_time && job.stop_time) return slices;
    }

    const fallbackTotal = getJobRunningMinutes(job);
    if (fallbackTotal > 0) {
      addMinutesSlice(slices, jobBaseYMD, fallbackTotal);
    }
    return slices;
  }

  /**
   * Returns total machining minutes contributed by a job within inclusive IST date bounds.
   * When startYMD and endYMD are both null (All Time), returns full running minutes.
   */
  export function sumCNCJobMachiningMinutesInRange(
    job: CNCJob,
    startYMD: string | null,
    endYMD: string | null
  ): number {
    if (!job || job.is_deleted || Boolean(job.deleted_at) || isCancelledCNCStatus(job.status)) {
      return 0;
    }
    const slices = splitCNCJobMachiningMinutesByISTDate(job);
    if (!startYMD && !endYMD) {
      const sliceSum = Object.values(slices).reduce((sum, m) => sum + m, 0);
      return sliceSum > 0 ? sliceSum : getJobRunningMinutes(job);
    }

    let total = 0;
    for (const [ymd, mins] of Object.entries(slices)) {
      if (startYMD && ymd < startYMD) continue;
      if (endYMD && ymd > endYMD) continue;
      total += mins;
    }
    return total;
  }

  /**
   * Convenience helper returning machining minutes logged on a single IST YYYY-MM-DD date.
   */
  export function getJobMachiningMinutesOnDate(job: CNCJob, ymd: string): number {
    return sumCNCJobMachiningMinutesInRange(job, ymd, ymd);
  }

  /**
   * Returns HH:MM string for completed display in queue, dashboard, and reports,
   * or 'Running – Pending' when a job only has active pending session(s).
   */
  export function getJobRunningTimeDisplay(job: CNCJob): string {
    const mins = getJobRunningMinutes(job);
    if (mins > 0) {
      return formatMinutesToHHMM(mins);
    }
    if (hasJobPendingRunningSession(job)) {
      return 'Running – Pending';
    }
    return '—';
  }

  export interface OperatorJobStats {
    assignedCount: number;
    queuedCount: number;
    inProgressCount: number;
    completedCount: number;
    totalRunningMinutes: number;
    totalRunningHHMM: string;
    assignedJobs: CNCJob[];
  }

  export function computeOperatorJobStats(operator: User, jobs: CNCJob[]): OperatorJobStats {
    const seen = new Set<string>();
    const assignedJobs = (jobs || []).filter((j) => {
      if (!j || !j.id || j.is_deleted || Boolean(j.deleted_at)) return false;
      if (seen.has(j.id)) return false;
      seen.add(j.id);
      return jobBelongsToOperator(j, operator);
    });
    const queuedCount = assignedJobs.filter((j) => j.status === 'Queued' || j.status === 'Pending').length;
    const inProgressCount = assignedJobs.filter((j) => j.status === 'In Progress').length;
    const completedCount = assignedJobs.filter((j) => j.status === 'Completed').length;
    const totalRunningMinutes = assignedJobs.reduce((sum, j) => sum + getJobRunningMinutes(j), 0);

    return {
      assignedCount: assignedJobs.length,
      queuedCount,
      inProgressCount,
      completedCount,
      totalRunningMinutes,
      totalRunningHHMM: formatMinutesToHHMM(totalRunningMinutes),
      assignedJobs,
    };
  }

  /**
   * Generates deterministic SHA-256 hex digest (used for privacy-preserving operatorInvites document IDs).
   */
  export async function sha256Hex(input: string): Promise<string> {
    const normalized = input.trim().toLowerCase();
    const data = new TextEncoder().encode(normalized);
    const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  export const CNC_ALLOWED_JOB_TYPES = [
    'Cutting',
    'Carving',
    'Turning',
    'Pillar',
    'Jali Cutting',
    '3D Relief',
    'Grooving',
    'Engraving',
    'Profile Cutting',
    'Moulding',
    'Surfacing',
    'Other',
  ] as const;

  export const CNC_ALLOWED_STATUSES = [
    'Pending',
    'Queued',
    'In Progress',
    'Completed',
    'Rework',
  ] as const;

  export const CNC_ALLOWED_BILLING_STATUSES = [
    'uninvoiced',
    'invoiced',
    'partially_paid',
    'paid',
  ] as const;

  export const CNC_JOB_ALLOWED_FIRESTORE_KEYS = [
    'id', 'order_id', 'article_no', 'customer_name', 'jobName', 'job_number', 'job_date',
    'completion_date', 'billing_status', 'billing_date', 'invoiced_amount', 'invoice_ref',
    'invoiced_at', 'invoiced_by', 'paid_amount', 'payment_transactions',
    'status_correction_reason', 'status_corrected_by', 'status_corrected_at',
    'date_review_status', 'is_deleted', 'deleted_at',
    'product_name', 'material', 'dimensions', 'job_type', 'machine_name',
    'tool_id', 'tool_name', 'run_time_minutes', 'design_time_minutes',
    'design_time_value', 'design_time_unit', 'completion_time_minutes',
    'completion_time_value', 'completion_time_unit',
    'start_time', 'stop_time', 'machine_running_time', 'is_overnight', 'time_sessions',
    'operator_id', 'operator_name', 'amount', 'status', 'notes',
    'design_file', 'fileName', 'fileUrl', 'storagePath', 'fileSize', 'uploadedAt',
    'design_file_url', 'design_file_name', 'design_file_size', 'design_file_uploaded_at',
    'program_files_count', 'image_url', 'job_images', 'completed_at', 'created_at', 'created_by', 'updated_at',
  ] as const;

  export const CNC_OPERATOR_EDITABLE_KEYS = [
    'job_date', 'article_no', 'job_number', 'customer_name', 'jobName', 'job_type', 'machine_name',
    'tool_id', 'tool_name', 'material',
    'design_time_minutes', 'design_time_value', 'design_time_unit',
    'completion_time_minutes', 'completion_time_value', 'completion_time_unit',
    'run_time_minutes', 'start_time', 'stop_time', 'machine_running_time', 'is_overnight', 'time_sessions',
    'status', 'notes', 'fileName', 'fileUrl', 'storagePath', 'fileSize', 'uploadedAt',
    'program_files_count', 'design_file', 'design_file_url', 'design_file_name',
    'design_file_size', 'design_file_uploaded_at', 'image_url', 'job_images', 'completed_at', 'completion_date', 'updated_at',
  ] as const;

  export const CNC_MANAGER_RESTRICTED_KEYS = [
    'billing_status', 'billing_date', 'invoiced_amount', 'invoice_ref',
    'invoiced_at', 'invoiced_by', 'paid_amount', 'payment_transactions',
    'status_correction_reason', 'status_corrected_by', 'status_corrected_at',
  ] as const;

  const CNC_JOB_ALLOWED_KEY_SET: ReadonlySet<string> = new Set(CNC_JOB_ALLOWED_FIRESTORE_KEYS);
  const CNC_MANAGER_RESTRICTED_KEY_SET: ReadonlySet<string> = new Set(CNC_MANAGER_RESTRICTED_KEYS);
  const CNC_LOCKED_BILLING_STATUSES: ReadonlySet<string> = new Set([
    'invoiced',
    'partially_paid',
    'paid',
  ]);

  function stripNullsAndUndefinedDeep<T>(value: T): T {
    if (Array.isArray(value)) {
      return value
        .filter((item) => item !== undefined && item !== null)
        .map((item) => stripNullsAndUndefinedDeep(item)) as unknown as T;
    }
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      const maybeTimestamp = value as { toDate?: () => Date; seconds?: unknown };
      if (typeof maybeTimestamp.toDate === 'function' || typeof maybeTimestamp.seconds === 'number') {
        return value;
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        out[k] = stripNullsAndUndefinedDeep(v);
      }
      return out as T;
    }
    return value;
  }

  function coerceTimestampToIsoString(val: unknown): string | undefined {
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed ? trimmed.slice(0, 64) : undefined;
    }
    if (val instanceof Date && !isNaN(val.getTime())) {
      return val.toISOString();
    }
    if (typeof val === 'object') {
      const maybe = val as { toDate?: () => Date; seconds?: number };
      if (typeof maybe.toDate === 'function') {
        const dt = maybe.toDate();
        if (dt instanceof Date && !isNaN(dt.getTime())) {
          return dt.toISOString();
        }
      }
      if (typeof maybe.seconds === 'number' && Number.isFinite(maybe.seconds)) {
        return new Date(maybe.seconds * 1000).toISOString();
      }
    }
    return undefined;
  }

  function isFirestoreTimestampLike(val: unknown): boolean {
    if (!val || typeof val !== 'object') return false;
    const maybe = val as { toDate?: unknown; seconds?: unknown; nanoseconds?: unknown };
    return typeof maybe.toDate === 'function' && typeof maybe.seconds === 'number' && typeof maybe.nanoseconds === 'number';
  }

  function coerceBoundedString(val: unknown, maxLen: number): string | undefined {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'string') return undefined;
    return val.slice(0, maxLen);
  }

  function coerceFiniteNumber(val: unknown, min: number, max: number): number | undefined {
    if (val === undefined || val === null || val === '') return undefined;
    const num = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(num)) return undefined;
    return Math.min(max, Math.max(min, num));
  }

  /**
   * Sanitizes a CNCJob object so every key, enum, date, time, string bound, and numeric field
   * satisfies firestore.rules `isValidCncJob(...)` without `null` optional fields or legacy keys.
   */
  export function sanitizeCNCJobForFirestore(
    job: Partial<CNCJob> & Record<string, unknown>,
    options?: { preservedCreatedAt?: unknown }
  ): CNCJob {
    const raw = (job || {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(raw)) {
      if (!CNC_JOB_ALLOWED_KEY_SET.has(key)) continue;
      if (value === undefined || value === null) continue;
      out[key] = value;
    }

    // 1. Required fields in isValidCncJob: id, job_date, job_type, status, created_at
    const rawId = typeof out.id === 'string' ? out.id.trim() : '';
    const safeId = /^[a-zA-Z0-9_-]{1,128}$/.test(rawId)
      ? rawId
      : rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || `cnc_job_${Date.now()}`;
    out.id = safeId;

    const normJobDate = normalizeISTCalendarYMD(out.job_date) || getKolkataDateString();
    out.job_date = normJobDate;

    const rawJobType = typeof out.job_type === 'string' ? out.job_type.trim() : '';
    const matchedJobType = CNC_ALLOWED_JOB_TYPES.find(
      (t) => t.toLowerCase() === rawJobType.toLowerCase()
    );
    out.job_type = matchedJobType || 'Other';

    const rawStatus = typeof out.status === 'string' ? out.status.trim() : '';
    const matchedStatus = CNC_ALLOWED_STATUSES.find(
      (s) => s.toLowerCase() === rawStatus.toLowerCase()
    );
    out.status = matchedStatus || 'Queued';

    if (options?.preservedCreatedAt !== undefined) {
      if (isFirestoreTimestampLike(options.preservedCreatedAt)) {
        out.created_at = options.preservedCreatedAt;
      } else if (
        typeof options.preservedCreatedAt === 'string' &&
        options.preservedCreatedAt.length > 0 &&
        options.preservedCreatedAt.length <= 64
      ) {
        // Preserve exact existing string (without trimming) so firestore.rules equality check passes
        out.created_at = options.preservedCreatedAt;
      } else {
        const preservedStr = coerceTimestampToIsoString(options.preservedCreatedAt);
        out.created_at = preservedStr || coerceTimestampToIsoString(out.created_at) || new Date().toISOString();
      }
    } else if (isFirestoreTimestampLike(out.created_at)) {
      // Preserve native Firestore Timestamp if present on server
    } else {
      out.created_at = coerceTimestampToIsoString(out.created_at) || new Date().toISOString();
    }

    // 2. Date & timestamp optional strings
    if ('completion_date' in out) {
      if (out.completion_date === '') {
        out.completion_date = '';
      } else {
        const normCompDate = normalizeISTCalendarYMD(out.completion_date);
        if (normCompDate) {
          out.completion_date = normCompDate;
        } else {
          delete out.completion_date;
        }
      }
    }

    if ('billing_date' in out) {
      if (out.billing_date === '') {
        out.billing_date = '';
      } else {
        const normBillDate = normalizeISTCalendarYMD(out.billing_date);
        if (normBillDate) {
          out.billing_date = normBillDate;
        } else {
          delete out.billing_date;
        }
      }
    }

    for (const tsKey of [
      'invoiced_at',
      'status_corrected_at',
      'deleted_at',
      'uploadedAt',
      'design_file_uploaded_at',
      'completed_at',
      'updated_at',
    ] as const) {
      if (tsKey in out) {
        const iso = coerceTimestampToIsoString(out[tsKey]);
        if (iso !== undefined) {
          out[tsKey] = iso;
        } else {
          delete out[tsKey];
        }
      }
    }

    // 3. Enums & booleans
    if ('billing_status' in out) {
      const val = String(out.billing_status);
      if (!(CNC_ALLOWED_BILLING_STATUSES as readonly string[]).includes(val)) {
        delete out.billing_status;
      }
    }

    if ('date_review_status' in out) {
      if (out.date_review_status !== 'verified' && out.date_review_status !== 'needs_review') {
        delete out.date_review_status;
      }
    }

    for (const boolKey of ['is_deleted', 'is_overnight'] as const) {
      if (boolKey in out && typeof out[boolKey] !== 'boolean') {
        delete out[boolKey];
      }
    }

    // 4. Bounded strings & non-empty machine_name rule
    if ('machine_name' in out) {
      const trimmedMachine = typeof out.machine_name === 'string' ? out.machine_name.trim() : '';
      if (trimmedMachine.length >= 1) {
        out.machine_name = trimmedMachine.slice(0, 60);
      } else {
        delete out.machine_name;
      }
    }

    const stringBounds: Array<[string, number]> = [
      ['order_id', 128],
      ['article_no', 120],
      ['customer_name', 160],
      ['jobName', 160],
      ['job_number', 120],
      ['invoice_ref', 120],
      ['invoiced_by', 128],
      ['status_correction_reason', 500],
      ['status_corrected_by', 128],
      ['product_name', 240],
      ['material', 120],
      ['dimensions', 120],
      ['tool_id', 128],
      ['tool_name', 160],
      ['design_time_unit', 32],
      ['completion_time_unit', 32],
      ['machine_running_time', 16],
      ['operator_id', 128],
      ['operator_name', 120],
      ['notes', 2000],
      ['design_file', 512],
      ['fileName', 255],
      ['fileUrl', 2048],
      ['storagePath', 512],
      ['design_file_url', 2048],
      ['design_file_name', 255],
      ['image_url', 2048],
      ['created_by', 128],
    ];
    for (const [key, maxLen] of stringBounds) {
      if (key in out) {
        const coerced = coerceBoundedString(out[key], maxLen);
        if (coerced !== undefined) {
          out[key] = coerced;
        } else {
          delete out[key];
        }
      }
    }

    // 5. Strict 24h HH:MM times
    for (const timeKey of ['start_time', 'stop_time'] as const) {
      if (timeKey in out) {
        if (out[timeKey] === '') {
          out[timeKey] = '';
        } else if (typeof out[timeKey] === 'string') {
          const normalized = normalize24HourTimeInput(out[timeKey] as string);
          if (isValid24HourTime(normalized)) {
            out[timeKey] = normalized;
          } else {
            delete out[timeKey];
          }
        } else {
          delete out[timeKey];
        }
      }
    }

    // 6. Numbers
    const numberBounds: Array<[string, number, number]> = [
      ['invoiced_amount', 0, 10000000],
      ['paid_amount', 0, 10000000],
      ['amount', 0, 10000000],
      ['run_time_minutes', 0, 100000],
      ['design_time_minutes', 0, 100000],
      ['design_time_value', 0, 100000],
      ['completion_time_minutes', 0, 100000],
      ['completion_time_value', 0, 100000],
      ['fileSize', 0, 104857600],
      ['design_file_size', 0, 104857600],
      ['program_files_count', 0, 10000],
    ];
    for (const [key, minVal, maxVal] of numberBounds) {
      if (key in out) {
        const num = coerceFiniteNumber(out[key], minVal, maxVal);
        if (num !== undefined) {
          out[key] = num;
        } else {
          delete out[key];
        }
      }
    }

    // 7. Bounded arrays
    if ('time_sessions' in out) {
      if (Array.isArray(out.time_sessions)) {
        const sanitizedSessions = out.time_sessions
          .slice(0, 50)
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((rawSession, idx) => {
            const id = coerceBoundedString(rawSession.id, 128) || `session_${idx + 1}`;
            const sessionDateRaw = coerceBoundedString(rawSession.session_date, 32);
            const session_date =
              sessionDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(sessionDateRaw)
                ? sessionDateRaw
                : undefined;
            const startRaw = typeof rawSession.start_time === 'string' ? rawSession.start_time.trim() : '';
            const stopRaw = typeof rawSession.stop_time === 'string' ? rawSession.stop_time.trim() : '';
            const start_time = startRaw ? normalize24HourTimeInput(startRaw) : '';
            const stop_time = stopRaw ? normalize24HourTimeInput(stopRaw) : '';
            const is_overnight = Boolean(rawSession.is_overnight);
            const isRunningPending =
              Boolean(start_time && isValid24HourTime(start_time) && !stop_time) ||
              (rawSession.status === 'running' && !stop_time);
            const duration_minutes = isRunningPending
              ? 0
              : coerceFiniteNumber(rawSession.duration_minutes, 0, 100000) ?? 0;
            const running_time = isRunningPending
              ? ''
              : coerceBoundedString(rawSession.running_time, 16) || '';
            const status: CNCMachineTimeSessionStatus = isRunningPending ? 'running' : 'completed';

            return {
              id,
              ...(session_date ? { session_date } : {}),
              start_time,
              stop_time: isRunningPending ? '' : stop_time,
              running_time,
              duration_minutes,
              is_overnight,
              status,
            };
          });
        out.time_sessions = sanitizedSessions;
      } else {
        delete out.time_sessions;
      }
    }
    if ('payment_transactions' in out) {
      if (Array.isArray(out.payment_transactions)) {
        out.payment_transactions = stripNullsAndUndefinedDeep(out.payment_transactions.slice(0, 100));
      } else {
        delete out.payment_transactions;
      }
    }
    if ('job_images' in out) {
      if (Array.isArray(out.job_images)) {
        const sanitizedImages = out.job_images
          .slice(0, 20)
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((img) => {
            const id = coerceBoundedString(img.id, 128);
            const fileName = coerceBoundedString(img.fileName, 255);
            const contentType = coerceBoundedString(img.contentType, 64) || 'image/jpeg';
            const storagePath = coerceBoundedString(img.storagePath, 512);
            const rawImageUrl = typeof img.imageUrl === 'string' ? img.imageUrl : '';
            const isInlinePath = Boolean(storagePath && storagePath.startsWith('inline:') && storagePath.length >= 8);
            const isAllowedInlineUrl =
              rawImageUrl.startsWith('data:image/jpeg;base64,') ||
              rawImageUrl.startsWith('data:image/png;base64,') ||
              rawImageUrl.startsWith('data:image/webp;base64,');
            const imageUrl = isInlinePath
              ? isAllowedInlineUrl && rawImageUrl.length <= 350_000
                ? rawImageUrl
                : undefined
              : rawImageUrl.startsWith('data:')
              ? undefined
              : coerceBoundedString(rawImageUrl, 2048);
            const size = coerceFiniteNumber(img.size, 0, 52428800) ?? 0;
            const uploadedAt = coerceTimestampToIsoString(img.uploadedAt) || new Date().toISOString();
            const uploadedBy = coerceBoundedString(img.uploadedBy, 120);
            if (!id || !fileName || !storagePath || !imageUrl) return null;
            return {
              id,
              fileName,
              contentType,
              storagePath,
              imageUrl,
              size,
              uploadedAt,
              ...(uploadedBy ? { uploadedBy } : {}),
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        out.job_images = sanitizedImages;
      } else {
        delete out.job_images;
      }
    }

    return out as unknown as CNCJob;
  }

  /**
   * Builds a minimal partial update payload restricted to operator-editable fields in firestore.rules,
   * preventing null-stripping on untouched non-operator keys from triggering affectedKeys() denials.
   */
  export function buildOperatorCNCJobUpdatePatch(
    sanitizedJob: CNCJob,
    prevData?: Record<string, unknown>,
    deleteFieldSentinel?: () => unknown
  ): Record<string, unknown> {
    const src = sanitizedJob as unknown as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of CNC_OPERATOR_EDITABLE_KEYS) {
      const prevVal = prevData ? prevData[key] : undefined;
      if (!(key in src) || src[key] === undefined) {
        if (prevVal === null && deleteFieldSentinel) {
          patch[key] = deleteFieldSentinel();
        }
        continue;
      }
      const nextVal = src[key];
      const isEqual =
        typeof nextVal === 'object' || typeof prevVal === 'object'
          ? JSON.stringify(nextVal ?? null) === JSON.stringify(prevVal ?? null)
          : nextVal === prevVal;
      if (!isEqual) {
        patch[key] = nextVal;
      }
    }
    if (Object.keys(patch).length === 0) {
      patch.updated_at =
        typeof src.updated_at === 'string' && src.updated_at
          ? src.updated_at
          : new Date().toISOString();
    }
    return patch;
  }

  /**
   * Builds a minimal partial update patch for non-Admin CNC Managers (`cnc_workshop` / `cnc_manager`).
   * Never touches restricted billing/audit keys (even if legacy docs contain `null` or extra subfields)
   * and omits `amount` when unchanged on locked/invoiced jobs so `affectedKeys()` rules pass cleanly.
   */
  export function buildCNCJobManagerUpdatePatch(
    sanitizedJob: CNCJob,
    prevData?: Record<string, unknown>,
    deleteFieldSentinel?: () => unknown
  ): Record<string, unknown> {
    const src = sanitizedJob as unknown as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    const prevBillingStatus =
      prevData && typeof prevData.billing_status === 'string' ? prevData.billing_status : '';
    const isAmountLocked = CNC_LOCKED_BILLING_STATUSES.has(prevBillingStatus);

    const areValuesEqual = (a: unknown, b: unknown): boolean => {
      if (a === b) return true;
      if (typeof a === 'object' || typeof b === 'object') {
        try {
          return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        } catch {
          return false;
        }
      }
      return false;
    };

    for (const key of CNC_JOB_ALLOWED_FIRESTORE_KEYS) {
      if (key === 'id' || key === 'created_at') continue;
      if (CNC_MANAGER_RESTRICTED_KEY_SET.has(key)) continue;

      const prevVal = prevData ? prevData[key] : undefined;
      if (key === 'amount' && isAmountLocked) {
        // Never touch `amount` on invoiced/paid jobs when value is unchanged
        continue;
      }

      if (!(key in src) || src[key] === undefined) {
        if (prevData && key in prevData && prevVal === null && deleteFieldSentinel) {
          patch[key] = deleteFieldSentinel();
        }
        continue;
      }

      const nextVal = src[key];
      if (!areValuesEqual(nextVal, prevVal)) {
        patch[key] = nextVal;
      }
    }

    // Remove legacy unknown keys outside `isValidCncJob(...).hasOnly(...)`
    if (prevData && deleteFieldSentinel) {
      for (const prevKey of Object.keys(prevData)) {
        if (!CNC_JOB_ALLOWED_KEY_SET.has(prevKey)) {
          patch[prevKey] = deleteFieldSentinel();
        }
      }
    }

    if (Object.keys(patch).length === 0) {
      patch.updated_at =
        typeof src.updated_at === 'string' && src.updated_at
          ? src.updated_at
          : new Date().toISOString();
    }
    return patch;
  }

  /**
   * Read-only diagnostic helper identifying likely Firestore Security Rules denials
   * on CNC job updates without exposing secrets or personal data.
   */
  export function diagnoseCNCJobWriteRuleIssue(params: {
    jobId: string;
    sanitizedJob: CNCJob;
    prevData?: Record<string, unknown>;
    patch?: Record<string, unknown> | null;
    actorId?: string | null;
    actorRole?: string | null;
    actorAuthUid?: string | null;
    activityRole?: string | null;
    authUid?: string | null;
    authEmail?: string | null;
    authEmailVerified?: boolean | null;
    authMap?: {
      userId?: string;
      role?: string;
      status?: string;
    } | null;
    authMapLookupSucceeded?: boolean;
    authMapLookupErrorCode?: string | null;
  }): string | null {
    const {
      jobId,
      sanitizedJob,
      prevData,
      patch,
      actorId,
      actorRole,
      actorAuthUid,
      activityRole,
      authUid,
      authEmail,
      authEmailVerified,
      authMap,
      authMapLookupSucceeded,
      authMapLookupErrorCode,
    } = params;

    const reasons: string[] = [];
    const normActorRole = normalizeUserRole(actorRole);

    if (authMapLookupErrorCode) {
      reasons.push(`auth_map_read_failed:${authMapLookupErrorCode}`);
    }

    if (authUid && actorAuthUid && authUid !== actorAuthUid) {
      reasons.push('actor_uid_mismatch');
    }

    if (authMapLookupSucceeded) {
      if (!authMap) {
        reasons.push('auth_map_missing');
      } else {
        if (String(authMap.status || '').toUpperCase() !== 'ACTIVE') {
          reasons.push(`auth_map_inactive:${String(authMap.status || 'unknown').toLowerCase()}`);
        }
        if (actorId && authMap.userId && authMap.userId !== actorId) {
          reasons.push('auth_map_user_mismatch');
        }
        const mapRole = normalizeUserRole(authMap.role);
        if (normActorRole && mapRole && mapRole !== normActorRole) {
          reasons.push(`auth_map_role_mismatch:map=${mapRole},ui=${normActorRole}`);
        }
        const normActivityRole = normalizeUserRole(activityRole);
        const isVerifiedOwnerAuth = Boolean(
          authEmailVerified === true &&
            typeof authEmail === 'string' &&
            authEmail.trim().toLowerCase() === 'luceecode@gmail.com'
        );
        if (
          normActivityRole &&
          mapRole &&
          normActivityRole !== mapRole &&
          !(isVerifiedOwnerAuth && (normActivityRole === 'admin' || normActivityRole === 'super_admin'))
        ) {
          reasons.push(`activity_role_mismatch:map=${mapRole},activity=${normActivityRole}`);
        }
      }
    }

    const hasActiveBoundAdminMap = Boolean(
      authMapLookupSucceeded !== false &&
        authMap &&
        String(authMap.status || '').toUpperCase() === 'ACTIVE' &&
        ['admin', 'super_admin'].includes(normalizeUserRole(authMap.role)) &&
        (!actorId || !authMap.userId || authMap.userId === actorId) &&
        (!authUid || !actorAuthUid || authUid === actorAuthUid)
    );
    if (
      authEmail &&
      authEmail.trim().toLowerCase() === 'luceecode@gmail.com' &&
      authEmailVerified === false &&
      !hasActiveBoundAdminMap
    ) {
      reasons.push('owner_email_unverified');
    }

    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) {
      reasons.push('invalid_job_id');
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(sanitizedJob.job_date || ''))) {
      reasons.push('invalid_job_date');
    }
    if (
      sanitizedJob.completion_date &&
      !/^\d{4}-\d{2}-\d{2}$/.test(String(sanitizedJob.completion_date))
    ) {
      reasons.push('invalid_completion_date');
    }
    if (
      sanitizedJob.start_time &&
      !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(sanitizedJob.start_time))
    ) {
      reasons.push('invalid_start_time');
    }
    if (
      sanitizedJob.stop_time &&
      !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(sanitizedJob.stop_time))
    ) {
      reasons.push('invalid_stop_time');
    }
    if (
      !(CNC_ALLOWED_JOB_TYPES as readonly string[]).includes(String(sanitizedJob.job_type || ''))
    ) {
      reasons.push('invalid_job_type');
    }
    if (
      !(CNC_ALLOWED_STATUSES as readonly string[]).includes(String(sanitizedJob.status || ''))
    ) {
      reasons.push('invalid_status');
    }
    if (typeof sanitizedJob.notes === 'string' && sanitizedJob.notes.length > 2000) {
      reasons.push('notes_too_long');
    }
    if (Array.isArray(sanitizedJob.time_sessions) && sanitizedJob.time_sessions.length > 50) {
      reasons.push(`too_many_time_sessions:${sanitizedJob.time_sessions.length}`);
    }

    const effectiveRole = normalizeUserRole(authMap?.role || actorRole);
    const isAdminEffective = effectiveRole === 'admin' || effectiveRole === 'super_admin';

    if (prevData) {
      if (prevData.id !== undefined && prevData.id !== jobId) {
        reasons.push('immutable_id_mismatch');
      }
      if (typeof prevData.created_at === 'string' && prevData.created_at !== sanitizedJob.created_at) {
        reasons.push('created_at_mismatch');
      } else if (
        prevData.created_at !== undefined &&
        typeof prevData.created_at !== 'string' &&
        !isFirestoreTimestampLike(prevData.created_at)
      ) {
        reasons.push('created_at_invalid_type');
      }

      if (!isAdminEffective && prevData.status === 'Completed' && sanitizedJob.status !== 'Completed') {
        reasons.push('completed_status_downgrade');
      }

      for (const rKey of CNC_MANAGER_RESTRICTED_KEYS) {
        if (rKey in prevData && prevData[rKey] === null) {
          reasons.push(`legacy_null_${rKey}`);
          break;
        }
      }

      if (
        prevData.billing_status !== undefined &&
        prevData.billing_status !== null &&
        !(CNC_ALLOWED_BILLING_STATUSES as readonly string[]).includes(String(prevData.billing_status))
      ) {
        reasons.push('invalid_existing_billing_status');
      }

      if (
        !isAdminEffective &&
        typeof prevData.billing_status === 'string' &&
        CNC_LOCKED_BILLING_STATUSES.has(prevData.billing_status) &&
        patch &&
        'amount' in patch
      ) {
        reasons.push('locked_amount_diff');
      }

      if (
        !isAdminEffective &&
        typeof prevData.billing_status === 'string' &&
        CNC_LOCKED_BILLING_STATUSES.has(prevData.billing_status) &&
        prevData.amount !== undefined &&
        typeof prevData.amount !== 'number'
      ) {
        reasons.push('locked_amount_invalid_type');
      }

      if (!isAdminEffective && patch) {
        for (const key of Object.keys(patch)) {
          if (CNC_MANAGER_RESTRICTED_KEY_SET.has(key)) {
            reasons.push(`restricted_field_diff:${key}`);
            break;
          }
        }
      }
    }

    if (Array.isArray(sanitizedJob.job_images)) {
      if (sanitizedJob.job_images.length > 20) {
        reasons.push(`too_many_images:${sanitizedJob.job_images.length}`);
      } else {
        let totalInlineChars = 0;
        for (const img of sanitizedJob.job_images) {
          const isInline =
            typeof img.storagePath === 'string' &&
            img.storagePath.length >= 8 &&
            img.storagePath.length <= 512 &&
            img.storagePath.startsWith('inline:');
          const isStorage =
            typeof img.storagePath === 'string' &&
            img.storagePath.length >= 16 &&
            img.storagePath.length <= 512 &&
            img.storagePath.startsWith('cnc-job-images/');
          const isSafeInlineDataUrl =
            typeof img.imageUrl === 'string' &&
            (img.imageUrl.startsWith('data:image/jpeg;base64,') ||
              img.imageUrl.startsWith('data:image/png;base64,') ||
              img.imageUrl.startsWith('data:image/webp;base64,'));

          if (!img.id || img.id.length > 128) reasons.push('invalid_image_id');
          else if (!img.fileName || img.fileName.length > 255) reasons.push('invalid_image_name');
          else if (!isStorage && !isInline) {
            reasons.push('invalid_image_path');
          } else if (isStorage && (!img.imageUrl || img.imageUrl.length > 2048)) {
            reasons.push('invalid_image_url');
          } else if (isInline && (!isSafeInlineDataUrl || img.imageUrl.length > 350_000)) {
            reasons.push('invalid_inline_image_url');
          } else if (typeof img.size !== 'number' || img.size < 0 || img.size > 52428800) {
            reasons.push('invalid_image_size');
          }
          if (isInline && typeof img.imageUrl === 'string') {
            totalInlineChars += img.imageUrl.length;
          }
          if (reasons.length > 0 && reasons[reasons.length - 1].startsWith('invalid_')) break;
        }
        if (totalInlineChars > 750_000) {
          reasons.push('inline_images_too_large');
        }
      }
    }

    return reasons.length > 0 ? reasons.slice(0, 3).join(',') : null;
  }

