import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export type StaffRole = string;

export const CREDENTIAL_FORMAT_VERSION = 1 as const;
export const CREDENTIAL_ALGORITHM = 'scrypt' as const;

export const SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 64,
  saltBytes: 32,
  maxmem: 64 * 1024 * 1024,
} as const;

export const PASSWORD_POLICY = {
  minLength: 8,
  maxLength: 128,
} as const;

export const AUTH_METHOD_UID_PASSWORD = 'uid_password' as const;

export interface VersionedScryptCredential {
  v: typeof CREDENTIAL_FORMAT_VERSION;
  algo: typeof CREDENTIAL_ALGORITHM;
  N: number;
  r: number;
  p: number;
  keyLen: number;
  salt: string;
  hash: string;
  must_change_password: boolean;
  password_version: number;
  updated_at: string;
  updated_by?: string;
}

export interface PasswordValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates server-side password length and complexity requirements.
 * Never returns or echoes the raw password value.
 */
export function validatePasswordPolicy(password: unknown): PasswordValidationResult {
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password must be a string.' };
  }
  if (password.length < PASSWORD_POLICY.minLength) {
    return {
      valid: false,
      error: `Password must be at least ${PASSWORD_POLICY.minLength} characters long.`,
    };
  }
  if (password.length > PASSWORD_POLICY.maxLength) {
    return {
      valid: false,
      error: `Password must not exceed ${PASSWORD_POLICY.maxLength} characters.`,
    };
  }
  if (password.trim().length === 0) {
    return { valid: false, error: 'Password cannot be whitespace only.' };
  }

  let charClasses = 0;
  if (/[a-z]/.test(password)) charClasses += 1;
  if (/[A-Z]/.test(password)) charClasses += 1;
  if (/[0-9]/.test(password)) charClasses += 1;
  if (/[^a-zA-Z0-9\s]/.test(password)) charClasses += 1;

  if (charClasses < 2) {
    return {
      valid: false,
      error:
        'Password must include at least two character types (uppercase, lowercase, numbers, or symbols).',
    };
  }

  return { valid: true };
}

function deriveScryptKey(
  password: string,
  salt: Buffer,
  keyLen: number,
  N: number,
  r: number,
  p: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      keyLen,
      { N, r, p, maxmem: SCRYPT_PARAMS.maxmem },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

export async function hashPasswordScrypt(
  password: string,
  options: {
    mustChangePassword: boolean;
    passwordVersion?: number;
    updatedAt?: string;
    updatedBy?: string;
  }
): Promise<VersionedScryptCredential> {
  const saltBuf = randomBytes(SCRYPT_PARAMS.saltBytes);
  const hashBuf = await deriveScryptKey(
    password,
    saltBuf,
    SCRYPT_PARAMS.keyLen,
    SCRYPT_PARAMS.N,
    SCRYPT_PARAMS.r,
    SCRYPT_PARAMS.p
  );

  const record: VersionedScryptCredential = {
    v: CREDENTIAL_FORMAT_VERSION,
    algo: CREDENTIAL_ALGORITHM,
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keyLen: SCRYPT_PARAMS.keyLen,
    salt: saltBuf.toString('hex'),
    hash: hashBuf.toString('hex'),
    must_change_password: options.mustChangePassword,
    password_version: options.passwordVersion ?? 1,
    updated_at: options.updatedAt ?? new Date().toISOString(),
  };

  if (options.updatedBy) {
    record.updated_by = options.updatedBy;
  }

  return record;
}

export function isValidScryptCredential(
  raw: unknown
): raw is VersionedScryptCredential {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  if (r.v !== CREDENTIAL_FORMAT_VERSION) return false;
  if (r.algo !== CREDENTIAL_ALGORITHM) return false;
  if (typeof r.N !== 'number' || !Number.isInteger(r.N) || r.N < 1024 || r.N > 131072) {
    return false;
  }
  if (typeof r.r !== 'number' || !Number.isInteger(r.r) || r.r < 1 || r.r > 32) {
    return false;
  }
  if (typeof r.p !== 'number' || !Number.isInteger(r.p) || r.p < 1 || r.p > 8) {
    return false;
  }
  if (typeof r.keyLen !== 'number' || !Number.isInteger(r.keyLen) || r.keyLen < 32 || r.keyLen > 128) {
    return false;
  }
  if (typeof r.salt !== 'string' || !/^[0-9a-f]+$/i.test(r.salt) || r.salt.length < 32) {
    return false;
  }
  if (typeof r.hash !== 'string' || !/^[0-9a-f]+$/i.test(r.hash) || r.hash.length !== r.keyLen * 2) {
    return false;
  }
  return true;
}

/**
 * Verifies a password against a stored versioned scrypt credential using constant-time comparison.
 */
export async function verifyPasswordScrypt(
  password: string,
  credential: unknown
): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_POLICY.maxLength) {
    return false;
  }
  if (!isValidScryptCredential(credential)) {
    return false;
  }
  try {
    const saltBuf = Buffer.from(credential.salt, 'hex');
    const storedHashBuf = Buffer.from(credential.hash, 'hex');
    const derivedBuf = await deriveScryptKey(
      password,
      saltBuf,
      credential.keyLen,
      credential.N,
      credential.r,
      credential.p
    );
    if (derivedBuf.length !== storedHashBuf.length) {
      return false;
    }
    return timingSafeEqual(derivedBuf, storedHashBuf);
  } catch {
    return false;
  }
}

export const BUILT_IN_STAFF_ROLE_IDS = new Set<string>([
  'super_admin',
  'admin',
  'manager',
  'staff',
  'wood_tab_manager',
  'cnc_workshop',
  'cnc_manager',
  'cnc_operator',
  'operator',
  'carpenter',
  'polish_person',
  'qc_staff',
]);

export function normalizeCustomRoleIdClaim(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 48) return null;
  if (BUILT_IN_STAFF_ROLE_IDS.has(trimmed)) return null;
  return /^[a-z0-9][a-z0-9_]{1,47}$/.test(trimmed) ? trimmed : null;
}

export function resolveCustomRoleIdFromUserData(
  userData: Record<string, unknown> | undefined | null
): string | null {
  if (!userData || typeof userData !== 'object') return null;
  const explicit = normalizeCustomRoleIdClaim(userData.custom_role_id);
  if (explicit) return explicit;
  return normalizeCustomRoleIdClaim(userData.role);
}

export interface StaffCustomClaims {
  bhisezStaff: boolean;
  staffActive: boolean;
  staffRole: StaffRole;
  staffUserId: string;
  staffCustomRoleId: string | null;
  authMethod: typeof AUTH_METHOD_UID_PASSWORD;
}

export function buildStaffCustomClaims(params: {
  role: StaffRole;
  userId: string;
  active: boolean;
  customRoleId?: string | null;
}): StaffCustomClaims {
  return {
    bhisezStaff: true,
    staffActive: params.active,
    staffRole: params.role,
    staffUserId: params.userId,
    staffCustomRoleId: normalizeCustomRoleIdClaim(params.customRoleId),
    authMethod: AUTH_METHOD_UID_PASSWORD,
  };
}

/**
 * Merges staff claims into any existing custom claims without deleting unrelated keys.
 */
export function mergeStaffCustomClaims(
  existingClaims: Record<string, unknown> | undefined | null,
  staffClaims: StaffCustomClaims
): Record<string, unknown> {
  const base: Record<string, unknown> =
    existingClaims && typeof existingClaims === 'object' ? { ...existingClaims } : {};
  return {
    ...base,
    bhisezStaff: staffClaims.bhisezStaff,
    staffActive: staffClaims.staffActive,
    staffRole: staffClaims.staffRole,
    staffUserId: staffClaims.staffUserId,
    staffCustomRoleId: staffClaims.staffCustomRoleId ?? null,
    authMethod: staffClaims.authMethod,
  };
}

export function hasMatchingStaffCustomClaims(
  existingClaims: Record<string, unknown> | undefined | null,
  expected: StaffCustomClaims
): boolean {
  if (!existingClaims || typeof existingClaims !== 'object') return false;
  const existingCustomRoleId =
    existingClaims.staffCustomRoleId === undefined || existingClaims.staffCustomRoleId === null
      ? null
      : existingClaims.staffCustomRoleId;
  const expectedCustomRoleId = expected.staffCustomRoleId ?? null;
  return (
    existingClaims.bhisezStaff === expected.bhisezStaff &&
    existingClaims.staffActive === expected.staffActive &&
    existingClaims.staffRole === expected.staffRole &&
    existingClaims.staffUserId === expected.staffUserId &&
    existingCustomRoleId === expectedCustomRoleId &&
    existingClaims.authMethod === expected.authMethod
  );
}

// ---------------------------------------------------------------------------
// Server-only brute-force rate limiting (authRateLimits/{sha256Key})
// ---------------------------------------------------------------------------

export const AUTH_RATE_LIMIT_CONFIG = {
  windowMs: 15 * 60 * 1000, // 15-minute rolling window
  loginIdMaxAttempts: 5,
  ipMaxAttempts: 20,
  baseLockoutMs: 60 * 1000, // 1 minute progressive delay after threshold
  maxLockoutMs: 15 * 60 * 1000, // Cap at 15 minutes (no permanent DoS lockout)
  ttlCleanupMs: 24 * 60 * 60 * 1000, // 24-hour expiry metadata
} as const;

export interface RateLimitRecord {
  bucket: 'login_id' | 'ip';
  attempts: number;
  window_start_ms: number;
  locked_until_ms: number;
  last_attempt_ms: number;
  expires_at_ms: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface RateLimitStore {
  get(key: string): Promise<RateLimitRecord | null>;
  set(key: string, value: RateLimitRecord): Promise<void>;
  delete(key: string): Promise<void>;
}

export function hashRateLimitKey(bucket: 'login_id' | 'ip', rawValue: string): string {
  const normalized = rawValue.trim().toLowerCase();
  return createHash('sha256').update(`auth_rl:${bucket}:${normalized}`).digest('hex');
}

export function normalizeClientIp(rawIp: unknown): string | null {
  if (typeof rawIp !== 'string') return null;
  const first = rawIp.split(',')[0]?.trim();
  if (!first || first.length > 64) return null;
  // Basic safe character check for IPv4 / IPv6 addresses
  if (!/^[0-9a-fA-F.:]+$/.test(first)) return null;
  return first;
}

export async function checkRateLimit(
  store: RateLimitStore,
  key: string,
  nowMs: number
): Promise<RateLimitCheckResult> {
  const record = await store.get(key);
  if (!record) return { allowed: true, retryAfterMs: 0 };

  // Window expired cleanly — allow without keeping stale lockouts forever
  if (
    typeof record.expires_at_ms === 'number' &&
    record.expires_at_ms > 0 &&
    nowMs >= record.expires_at_ms
  ) {
    return { allowed: true, retryAfterMs: 0 };
  }

  if (typeof record.locked_until_ms === 'number' && record.locked_until_ms > nowMs) {
    return { allowed: false, retryAfterMs: record.locked_until_ms - nowMs };
  }

  return { allowed: true, retryAfterMs: 0 };
}

export function computeNextRateLimitRecord(
  bucket: 'login_id' | 'ip',
  existing: RateLimitRecord | null,
  nowMs: number
): RateLimitRecord {
  const maxAttempts =
    bucket === 'login_id'
      ? AUTH_RATE_LIMIT_CONFIG.loginIdMaxAttempts
      : AUTH_RATE_LIMIT_CONFIG.ipMaxAttempts;

  const isExpired =
    !existing ||
    existing.window_start_ms <= 0 ||
    nowMs - existing.window_start_ms >= AUTH_RATE_LIMIT_CONFIG.windowMs;

  const attempts = isExpired ? 1 : existing.attempts + 1;
  const windowStartMs = isExpired ? nowMs : existing.window_start_ms;

  let lockedUntilMs = 0;
  if (attempts >= maxAttempts) {
    const exponent = Math.min(attempts - maxAttempts, 5);
    const lockoutDuration = Math.min(
      AUTH_RATE_LIMIT_CONFIG.baseLockoutMs * 2 ** exponent,
      AUTH_RATE_LIMIT_CONFIG.maxLockoutMs
    );
    lockedUntilMs = nowMs + lockoutDuration;
  }

  return {
    bucket,
    attempts,
    window_start_ms: windowStartMs,
    locked_until_ms: lockedUntilMs,
    last_attempt_ms: nowMs,
    expires_at_ms: Math.max(
      nowMs + AUTH_RATE_LIMIT_CONFIG.ttlCleanupMs,
      lockedUntilMs + AUTH_RATE_LIMIT_CONFIG.windowMs
    ),
  };
}

export async function recordFailedAttempt(
  store: RateLimitStore,
  bucket: 'login_id' | 'ip',
  key: string,
  nowMs: number
): Promise<RateLimitRecord> {
  const existing = await store.get(key);
  const next = computeNextRateLimitRecord(bucket, existing, nowMs);
  await store.set(key, next);
  return next;
}

export async function clearRateLimit(store: RateLimitStore, key: string): Promise<void> {
  await store.delete(key);
}

// ---------------------------------------------------------------------------
// Server-side authentication audit logging (never logs passwords/hashes/salts)
// ---------------------------------------------------------------------------

export type ServerAuthAuditEventType =
  | 'LOGIN_SUCCESS'
  | 'LOGIN_DENIED'
  | 'PASSWORD_CHANGED'
  | 'PASSWORD_RESET'
  | 'ACCOUNT_DEACTIVATED'
  | 'ACCOUNT_ACTIVATED'
  | 'ACCESS_DENIED'
  | 'SENSITIVE_ACTION';

export interface ServerAuthAuditEntry {
  event_type: ServerAuthAuditEventType;
  actor_user_id: string;
  actor_role: StaffRole | 'unauthenticated';
  target_type: 'user';
  target_id: string;
  summary: string;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILED';
  metadata?: Record<string, string | number | boolean | null>;
}

const FORBIDDEN_AUDIT_KEY_PATTERN = /(pass(word)?|secret|token|hash|salt|credential)/i;

export function sanitizeAuditMetadata(
  raw: Record<string, string | number | boolean | null> | undefined
): Record<string, string | number | boolean | null> | undefined {
  if (!raw) return undefined;
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_AUDIT_KEY_PATTERN.test(k)) continue;
    if (typeof v === 'string') {
      clean[k] = v.slice(0, 120);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}
