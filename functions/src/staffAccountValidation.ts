/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { OWNER_ACCOUNT_EMAIL } from './softDeleteCRMQuotation.js';
import {
  isInternalSyntheticAuthEmail,
  isValidAssignedLoginId,
  normalizeLoginId,
  toInternalStaffAuthEmail,
} from './loginIdUtils.js';
import { validatePasswordPolicy } from './passwordCredentials.js';
import {
  ALLOWED_STAFF_ROLES,
  ALLOWED_STAFF_STATUSES,
  INACTIVE_STAFF_STATUSES,
  OWNER_USER_ID,
  ServerStaffAccountError,
  type CreateStaffAccountRequest,
  type DeactivateStaffAccountRequest,
  type DeleteStaffAccountRequest,
  type InactiveStaffStatus,
  type ReactivateStaffAccountRequest,
  type RevokeStaffSessionsRequest,
  type StaffAccountRole,
  type StaffAccountStatus,
  type UpdateStaffAccountRequest,
  type ValidatedCreateStaffAccountInput,
  type ValidatedDeactivateStaffAccountInput,
  type ValidatedDeleteStaffAccountInput,
  type ValidatedReactivateStaffAccountInput,
  type ValidatedRevokeStaffSessionsInput,
  type ValidatedUpdateStaffAccountInput,
  type VerifiedLifecycleCaller,
} from './staffAccountTypes.js';

export const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;
const FORBIDDEN_UPDATE_KEYS = new Set<string>([
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'password_hash',
  'salt',
  'hash',
  'auth_uid',
  'authUid',
  'google_linked',
  'googleLinked',
  'password_configured',
  'passwordConfigured',
  'must_change_password',
  'mustChangePassword',
  'password_updated_at',
  'passwordUpdatedAt',
  'activation_status',
  'activationStatus',
  'id',
  'created_at',
  'created_by',
]);

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isValidDocId(raw: unknown): raw is string {
  return typeof raw === 'string' && VALID_DOC_ID_RE.test(raw);
}

export function normalizeRole(raw: unknown): string {
  return typeof raw === 'string'
    ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : '';
}

export function normalizeUserStatus(data: Record<string, unknown>): StaffAccountStatus {
  if (typeof data.status === 'string' && data.status.trim()) {
    const upper = data.status.trim().toUpperCase();
    if (ALLOWED_STAFF_STATUSES.has(upper)) {
      return upper as StaffAccountStatus;
    }
  }
  return data.is_active !== false ? 'ACTIVE' : 'INACTIVE';
}

export function isPlaceholderEmail(email: string): boolean {
  const lower = email.trim().toLowerCase();
  return lower.endsWith('@example.com') || isInternalSyntheticAuthEmail(lower);
}

export function resolveCanonicalAuthEmail(params: {
  contactEmail?: string | null;
  existingEmail?: string | null;
  loginIdNormalized?: string;
}): string {
  const explicit = typeof params.contactEmail === 'string' ? params.contactEmail.trim().toLowerCase() : '';
  if (explicit && !isPlaceholderEmail(explicit)) {
    return explicit;
  }

  // Explicitly cleared contact email: fall back to deterministic internal identifier
  if (params.contactEmail === null && params.loginIdNormalized) {
    return toInternalStaffAuthEmail(params.loginIdNormalized);
  }

  const existing = typeof params.existingEmail === 'string' ? params.existingEmail.trim().toLowerCase() : '';
  if (existing && !isPlaceholderEmail(existing)) {
    return existing;
  }

  if (params.loginIdNormalized) {
    return toInternalStaffAuthEmail(params.loginIdNormalized);
  }

  return existing;
}

function validateIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Idempotency key must be a string.');
  }
  const clean = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(clean)) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Idempotency key must be 8–128 characters (letters, numbers, ., _, :, or -).'
    );
  }
  return clean;
}

function validateOptionalReason(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Reason must be a string.');
  }
  const clean = raw.trim();
  if (clean.length > 500) {
    throw new ServerStaffAccountError('invalid-argument', 'Reason cannot exceed 500 characters.');
  }
  return clean || undefined;
}

function validateOptionalContactEmail(raw: unknown, allowNull: boolean): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return allowNull ? null : undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Contact email must be a string.');
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return allowNull ? null : undefined;
  if (clean.length < 3 || clean.length > 180 || !EMAIL_RE.test(clean)) {
    throw new ServerStaffAccountError('invalid-argument', 'Contact email format is invalid.');
  }
  if (clean.endsWith('@example.com')) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Placeholder @example.com emails are not permitted. Leave contact email blank to use the assigned Login ID.'
    );
  }
  if (isInternalSyntheticAuthEmail(clean)) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Internal synthetic staff domain emails cannot be supplied as contact emails.'
    );
  }
  return clean;
}

function validateRole(raw: unknown): StaffAccountRole {
  const normalized = normalizeRole(raw);
  if (!normalized || !ALLOWED_STAFF_ROLES.has(normalized)) {
    throw new ServerStaffAccountError('invalid-argument', 'Invalid staff role specified.');
  }
  return normalized as StaffAccountRole;
}

function validateStatus(raw: unknown): StaffAccountStatus {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ServerStaffAccountError('invalid-argument', 'Account status must be a non-empty string.');
  }
  const upper = raw.trim().toUpperCase();
  if (!ALLOWED_STAFF_STATUSES.has(upper)) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Account status must be one of ACTIVE, INACTIVE, SUSPENDED, or LOCKED.'
    );
  }
  return upper as StaffAccountStatus;
}

function validateInitials(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Initials are required.');
  }
  const clean = raw.trim().toUpperCase();
  if (clean.length < 1 || clean.length > 6 || !/^[A-Z0-9]+$/.test(clean)) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Initials must be 1 to 6 uppercase letters or digits.'
    );
  }
  return clean;
}

function validateName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Full name is required.');
  }
  const clean = raw.trim();
  if (clean.length < 1 || clean.length > 120) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Full name must be between 1 and 120 characters.'
    );
  }
  return clean;
}

function validateOptionalPhone(raw: unknown, allowNull: boolean): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return allowNull ? null : undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Phone number must be a string.');
  }
  const clean = raw.trim();
  if (clean.length > 40) {
    throw new ServerStaffAccountError('invalid-argument', 'Phone number cannot exceed 40 characters.');
  }
  return clean || (allowNull ? null : undefined);
}

function validateOptionalDepartment(raw: unknown, allowNull: boolean): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return allowNull ? null : undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Department must be a string.');
  }
  const clean = raw.trim();
  if (clean.length > 64) {
    throw new ServerStaffAccountError('invalid-argument', 'Department cannot exceed 64 characters.');
  }
  return clean || (allowNull ? null : undefined);
}

function validateOptionalNotes(raw: unknown, allowNull: boolean): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return allowNull ? null : undefined;
  if (typeof raw !== 'string') {
    throw new ServerStaffAccountError('invalid-argument', 'Notes must be a string.');
  }
  const clean = raw.trim();
  if (clean.length > 1000) {
    throw new ServerStaffAccountError('invalid-argument', 'Notes cannot exceed 1000 characters.');
  }
  return clean || (allowNull ? null : undefined);
}

function validateOptionalHourlyRate(raw: unknown, allowNull: boolean): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return allowNull ? null : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1_000_000) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Hourly rate must be a finite number between 0 and 1,000,000.'
    );
  }
  return raw;
}

function validatePermissions(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ServerStaffAccountError('invalid-argument', 'Permissions must be an array of strings.');
  }
  if (raw.length > 30) {
    throw new ServerStaffAccountError('invalid-argument', 'Permissions cannot exceed 30 entries.');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ServerStaffAccountError('invalid-argument', 'Each permission entry must be a string.');
    }
    const clean = item.trim().toLowerCase();
    if (!clean || clean.length > 64 || !/^[a-z0-9._*-]+$/.test(clean)) {
      throw new ServerStaffAccountError('invalid-argument', `Invalid permission key "${item}".`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function validateCreateStaffAccountInput(
  rawData: CreateStaffAccountRequest | null | undefined
): ValidatedCreateStaffAccountInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }

  let userId: string | undefined;
  if (rawData.userId !== undefined && rawData.userId !== null && String(rawData.userId).trim() !== '') {
    const trimmed = String(rawData.userId).trim();
    if (!isValidDocId(trimmed)) {
      throw new ServerStaffAccountError(
        'invalid-argument',
        'Provided userId must be 1–128 characters using letters, numbers, underscores, or hyphens.'
      );
    }
    userId = trimmed;
  }

  const name = validateName(rawData.name);

  if (typeof rawData.loginId !== 'string' || !rawData.loginId.trim()) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid Login ID is required.');
  }
  const loginId = rawData.loginId.trim();
  const loginIdNormalized = normalizeLoginId(loginId);
  if (!isValidAssignedLoginId(loginIdNormalized)) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Login ID must be 3 to 64 characters using only letters, numbers, dots, underscores, or hyphens.'
    );
  }

  const contactEmail = validateOptionalContactEmail(rawData.email, false) ?? undefined;
  const role = validateRole(rawData.role);
  const initials = validateInitials(rawData.initials);
  const status: StaffAccountStatus =
    rawData.status !== undefined && rawData.status !== null && String(rawData.status).trim() !== ''
      ? validateStatus(rawData.status)
      : 'ACTIVE';

  const phone = validateOptionalPhone(rawData.phone, false) ?? undefined;
  const department = validateOptionalDepartment(rawData.department, false) ?? undefined;
  const hourlyRate = validateOptionalHourlyRate(rawData.hourlyRate, false) ?? undefined;
  const notes = validateOptionalNotes(rawData.notes, false) ?? undefined;
  const permissions = validatePermissions(rawData.permissions);

  let initialPassword: string | undefined;
  if (rawData.initialPassword !== undefined && rawData.initialPassword !== null && rawData.initialPassword !== '') {
    if (typeof rawData.initialPassword !== 'string') {
      throw new ServerStaffAccountError('invalid-argument', 'Initial password must be a string.');
    }
    const policy = validatePasswordPolicy(rawData.initialPassword);
    if (!policy.valid) {
      throw new ServerStaffAccountError(
        'invalid-argument',
        policy.error || 'Initial password does not meet security requirements.'
      );
    }
    initialPassword = rawData.initialPassword;
  }

  const mustChangePassword =
    rawData.mustChangePassword === false ? false : Boolean(initialPassword);
  const idempotencyKey = validateIdempotencyKey(rawData.idempotencyKey);

  return {
    userId,
    name,
    loginId,
    loginIdNormalized,
    contactEmail,
    role,
    initials,
    status,
    phone,
    department,
    hourlyRate,
    notes,
    permissions,
    initialPassword,
    mustChangePassword,
    idempotencyKey,
  };
}

export function validateUpdateStaffAccountInput(
  rawData: UpdateStaffAccountRequest | null | undefined
): ValidatedUpdateStaffAccountInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }

  const rawRecord = rawData as Record<string, unknown>;
  for (const key of Object.keys(rawRecord)) {
    if (FORBIDDEN_UPDATE_KEYS.has(key)) {
      throw new ServerStaffAccountError(
        'invalid-argument',
        `Field "${key}" cannot be modified via updateStaffAccount. Use dedicated credential management for password/auth identity updates.`
      );
    }
  }

  const userId = typeof rawData.userId === 'string' ? rawData.userId.trim() : '';
  if (!isValidDocId(userId)) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid staff userId is required.');
  }

  const name = rawData.name !== undefined ? validateName(rawData.name) : undefined;

  let loginId: string | undefined;
  let loginIdNormalized: string | undefined;
  if (rawData.loginId !== undefined) {
    if (typeof rawData.loginId !== 'string' || !rawData.loginId.trim()) {
      throw new ServerStaffAccountError('invalid-argument', 'Login ID cannot be empty.');
    }
    loginId = rawData.loginId.trim();
    loginIdNormalized = normalizeLoginId(loginId);
    if (!isValidAssignedLoginId(loginIdNormalized)) {
      throw new ServerStaffAccountError(
        'invalid-argument',
        'Login ID must be 3 to 64 characters using only letters, numbers, dots, underscores, or hyphens.'
      );
    }
  }

  const contactEmail = validateOptionalContactEmail(rawData.email, true);
  const role = rawData.role !== undefined ? validateRole(rawData.role) : undefined;
  const initials = rawData.initials !== undefined ? validateInitials(rawData.initials) : undefined;
  const status = rawData.status !== undefined ? validateStatus(rawData.status) : undefined;

  if (rawData.isActive !== undefined && typeof rawData.isActive !== 'boolean') {
    throw new ServerStaffAccountError('invalid-argument', 'isActive must be a boolean.');
  }
  const isActive = typeof rawData.isActive === 'boolean' ? rawData.isActive : undefined;

  const phone = validateOptionalPhone(rawData.phone, true);
  const department = validateOptionalDepartment(rawData.department, true);
  const hourlyRate = validateOptionalHourlyRate(rawData.hourlyRate, true);
  const notes = validateOptionalNotes(rawData.notes, true);
  const permissions = validatePermissions(rawData.permissions);
  const idempotencyKey = validateIdempotencyKey(rawData.idempotencyKey);

  const hasAnyUpdate =
    name !== undefined ||
    loginId !== undefined ||
    contactEmail !== undefined ||
    role !== undefined ||
    initials !== undefined ||
    status !== undefined ||
    isActive !== undefined ||
    phone !== undefined ||
    department !== undefined ||
    hourlyRate !== undefined ||
    notes !== undefined ||
    permissions !== undefined;

  if (!hasAnyUpdate) {
    throw new ServerStaffAccountError(
      'invalid-argument',
      'Provide at least one profile, role, Login ID, or status field to update.'
    );
  }

  return {
    userId,
    name,
    loginId,
    loginIdNormalized,
    contactEmail,
    role,
    initials,
    status,
    isActive,
    phone,
    department,
    hourlyRate,
    notes,
    permissions,
    idempotencyKey,
  };
}

export function validateDeactivateStaffAccountInput(
  rawData: DeactivateStaffAccountRequest | null | undefined
): ValidatedDeactivateStaffAccountInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }
  const userId = typeof rawData.userId === 'string' ? rawData.userId.trim() : '';
  if (!isValidDocId(userId)) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid staff userId is required.');
  }

  let status: InactiveStaffStatus = 'INACTIVE';
  if (rawData.status !== undefined && rawData.status !== null && String(rawData.status).trim() !== '') {
    const upper = String(rawData.status).trim().toUpperCase();
    if (!INACTIVE_STAFF_STATUSES.has(upper)) {
      throw new ServerStaffAccountError(
        'invalid-argument',
        'Deactivation status must be INACTIVE, SUSPENDED, or LOCKED.'
      );
    }
    status = upper as InactiveStaffStatus;
  }

  return {
    userId,
    status,
    reason: validateOptionalReason(rawData.reason),
    idempotencyKey: validateIdempotencyKey(rawData.idempotencyKey),
  };
}

export function validateReactivateStaffAccountInput(
  rawData: ReactivateStaffAccountRequest | null | undefined
): ValidatedReactivateStaffAccountInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }
  const userId = typeof rawData.userId === 'string' ? rawData.userId.trim() : '';
  if (!isValidDocId(userId)) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid staff userId is required.');
  }

  return {
    userId,
    reason: validateOptionalReason(rawData.reason),
    idempotencyKey: validateIdempotencyKey(rawData.idempotencyKey),
  };
}

export function validateRevokeStaffSessionsInput(
  rawData: RevokeStaffSessionsRequest | null | undefined
): ValidatedRevokeStaffSessionsInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }
  const userId = typeof rawData.userId === 'string' ? rawData.userId.trim() : '';
  if (!isValidDocId(userId)) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid staff userId is required.');
  }

  return {
    userId,
    reason: validateOptionalReason(rawData.reason),
  };
}

export function validateDeleteStaffAccountInput(
  rawData: DeleteStaffAccountRequest | null | undefined
): ValidatedDeleteStaffAccountInput {
  if (!rawData || typeof rawData !== 'object') {
    throw new ServerStaffAccountError('invalid-argument', 'Request payload is required.');
  }
  const userId = typeof rawData.userId === 'string' ? rawData.userId.trim() : '';
  if (!isValidDocId(userId)) {
    throw new ServerStaffAccountError('invalid-argument', 'A valid staff userId is required.');
  }
  if (rawData.disableAuth !== undefined && typeof rawData.disableAuth !== 'boolean') {
    throw new ServerStaffAccountError('invalid-argument', 'disableAuth must be a boolean.');
  }

  return {
    userId,
    reason: validateOptionalReason(rawData.reason),
    disableAuth: rawData.disableAuth !== false,
    idempotencyKey: validateIdempotencyKey(rawData.idempotencyKey),
  };
}

export function isOwnerTarget(userId: string, email?: string | null): boolean {
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return userId === OWNER_USER_ID || cleanEmail === OWNER_ACCOUNT_EMAIL;
}

export function assertCallerCanManageTarget(params: {
  caller: VerifiedLifecycleCaller;
  targetUserId: string;
  targetEmail?: string | null;
  currentTargetRole?: string;
  requestedRole?: StaffAccountRole;
  requestedStatus?: StaffAccountStatus;
  requestedIsActive?: boolean;
  action: 'create' | 'update' | 'deactivate' | 'reactivate' | 'revoke_sessions' | 'delete';
}): { deniedReason?: string } {
  const {
    caller,
    targetUserId,
    targetEmail,
    currentTargetRole,
    requestedRole,
    requestedStatus,
    requestedIsActive,
    action,
  } = params;

  const targetIsOwner = isOwnerTarget(targetUserId, targetEmail);
  const targetIsSuperAdmin = currentTargetRole === 'super_admin' || targetIsOwner;
  const isSelf = caller.userId === targetUserId;
  const isDeactivating =
    action === 'deactivate' ||
    (requestedStatus !== undefined && requestedStatus !== 'ACTIVE') ||
    requestedIsActive === false;
  const roleChanged =
    requestedRole !== undefined &&
    currentTargetRole !== undefined &&
    requestedRole !== currentTargetRole;

  if (caller.role === 'admin') {
    if (action !== 'create' && targetIsSuperAdmin) {
      return { deniedReason: 'Admins cannot manage Super Admin or owner accounts.' };
    }
    if (requestedRole === 'super_admin') {
      return { deniedReason: 'Only a Super Admin can assign the Super Admin role.' };
    }
    if (isSelf && roleChanged) {
      return { deniedReason: 'Admins cannot modify their own role.' };
    }
    if (isSelf && isDeactivating) {
      return { deniedReason: 'Admins cannot deactivate, suspend, or lock their own account.' };
    }
    if (isSelf && action === 'delete') {
      return { deniedReason: 'Admins cannot delete their own account.' };
    }
    return {};
  }

  // Super Admin / Verified Owner guardrails
  if (targetIsOwner) {
    if (action === 'delete') {
      return { deniedReason: 'The primary owner account cannot be deleted.' };
    }
    if (isDeactivating) {
      return { deniedReason: 'The primary owner account cannot be deactivated or locked.' };
    }
    if (requestedRole !== undefined && requestedRole !== 'super_admin') {
      return { deniedReason: 'The primary owner account cannot be demoted.' };
    }
  }

  if (isSelf) {
    if (action === 'delete') {
      return { deniedReason: 'You cannot delete your own active account.' };
    }
    if (isDeactivating) {
      return { deniedReason: 'You cannot deactivate, suspend, or lock your own active account.' };
    }
    if (roleChanged) {
      return { deniedReason: 'You cannot demote or change your own active Super Admin role.' };
    }
  }

  return {};
}

export function sanitizeValueForTrashSnapshot(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';

    // Handle binary buffers / Uint8Array safely without expanding into numeric index maps
    if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
      return {
        _type: 'bytes',
        byteLength: value.byteLength,
      };
    }

    // Handle Firestore Timestamp-like objects
    const maybeToDate = value as { toDate?: () => Date };
    if (typeof maybeToDate.toDate === 'function') {
      try {
        const d = maybeToDate.toDate();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : String(d);
      } catch {
        return String(value);
      }
    }

    // Handle Firestore DocumentReference-like objects (avoid circular _firestore internals)
    const maybeDocRef = value as { path?: unknown; id?: unknown; firestore?: unknown };
    if (typeof maybeDocRef.path === 'string' && typeof maybeDocRef.id === 'string' && 'firestore' in maybeDocRef) {
      return { _type: 'ref', path: maybeDocRef.path };
    }

    // Handle Firestore GeoPoint-like objects
    const maybeGeo = value as { latitude?: unknown; longitude?: unknown };
    if (
      typeof maybeGeo.latitude === 'number' &&
      typeof maybeGeo.longitude === 'number' &&
      Object.keys(value as Record<string, unknown>).length <= 4
    ) {
      return { latitude: maybeGeo.latitude, longitude: maybeGeo.longitude };
    }

    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value
          .map((item) => sanitizeValueForTrashSnapshot(item, seen))
          .filter((item) => item !== undefined);
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!k || k.startsWith('__') && k.endsWith('__')) continue;
        const sanitized = sanitizeValueForTrashSnapshot(v, seen);
        if (sanitized !== undefined) {
          out[k] = sanitized;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

export function splitUtf8IntoTrashChunks(jsonString: string, maxChunkBytes: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of jsonString) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxChunkBytes && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}
