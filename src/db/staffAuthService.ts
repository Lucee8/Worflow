/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { httpsCallable } from 'firebase/functions';
import {
  signInWithCustomToken,
  type UserCredential,
} from 'firebase/auth';
import { auth, authPersistenceReady, functions } from './firebase';
import { normalizeLoginId } from './loginIdUtils';
import type { User, UserRole, UserStatus } from '../types';
import type {
  CustomRoleDefinition,
  RbacAction,
  RbacModule,
  RbacPermissionMatrix,
  RoleScope,
} from '../rbac';

export interface SetStaffLoginPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  email: string;
  loginId?: string;
  role?: string;
  status?: string;
  mustChangePassword?: boolean;
  action: 'updated_existing_uid' | 'created_new_uid';
  preservedGoogleProvider: boolean;
  sessionsRevoked?: boolean;
  claimsSynced?: boolean;
  partialFailure?: boolean;
  partialFailures?: StaffLifecyclePartialFailure[];
  syncStatus?: StaffLifecycleSyncStatus;
}

export interface AuthenticateWithLoginIdResponse {
  ok: true;
  customToken: string;
  uid: string;
  userId: string;
  mustChangePassword?: boolean;
}

export interface ChangeOwnPasswordResponse {
  ok: true;
  userId: string;
  uid: string;
  mustChangePassword: false;
  sessionsRevoked: boolean;
}

export async function setStaffLoginPasswordRemote(params: {
  userId: string;
  loginId?: string;
  newPassword?: string;
  mustChangePassword?: boolean;
  role?: string;
  status?: string;
  isActive?: boolean;
}): Promise<SetStaffLoginPasswordResponse> {
  const fn = httpsCallable<
    {
      userId: string;
      loginId?: string;
      newPassword?: string;
      mustChangePassword?: boolean;
      role?: string;
      status?: string;
      isActive?: boolean;
    },
    SetStaffLoginPasswordResponse
  >(functions, 'setStaffLoginPassword');
  const res = await fn(params);
  return res.data;
}

export async function authenticateWithLoginIdRemote(params: {
  loginId: string;
  password: string;
}): Promise<AuthenticateWithLoginIdResponse> {
  const fn = httpsCallable<
    { loginId: string; password: string },
    AuthenticateWithLoginIdResponse
  >(functions, 'authenticateWithLoginId');
  const res = await fn(params);
  return res.data;
}

export async function changeOwnPasswordRemote(params: {
  currentPassword: string;
  newPassword: string;
}): Promise<ChangeOwnPasswordResponse> {
  const fn = httpsCallable<
    { currentPassword: string; newPassword: string },
    ChangeOwnPasswordResponse
  >(functions, 'changeOwnPassword');
  const res = await fn(params);
  return res.data;
}

// ---------------------------------------------------------------------------
// Phase 2 — Stage 1 Staff Account Lifecycle Callable Contracts
// ---------------------------------------------------------------------------

export type StaffLifecycleInactiveStatus = 'INACTIVE' | 'SUSPENDED' | 'LOCKED';

export interface StaffLifecyclePartialFailure {
  step:
    | 'auth_update'
    | 'claims_sync'
    | 'session_revocation'
    | 'credential_cleanup'
    | 'audit_log'
    | 'activity_timeline'
    | 'rollback_firestore'
    | 'rollback_auth';
  message: string;
  recoverable: boolean;
}

export interface StaffLifecycleSyncStatus {
  authUpdated: boolean;
  claimsSynced: boolean;
  sessionsRevoked: boolean;
  credentialsDeleted?: boolean;
}

export interface StaffAccountSummary {
  id: string;
  name: string;
  email: string;
  loginId: string;
  role: UserRole;
  initials: string;
  status: UserStatus;
  isActive: boolean;
  authUid?: string;
  passwordConfigured: boolean;
  mustChangePassword: boolean;
  activationStatus: 'ACTIVE' | 'PENDING_ACTIVATION';
  googleLinked: boolean;
  phone?: string;
  hourlyRate?: number;
  notes?: string;
  permissions?: string[];
  createdAt?: string;
  createdBy?: string;
  passwordUpdatedAt?: string;
  customRoleId?: string;
  customRoleName?: string;
  department?: string;
  roleUpdatedAt?: string;
  roleUpdatedBy?: string;
}

export interface CreateStaffAccountParams {
  userId?: string;
  name: string;
  loginId: string;
  email?: string;
  role: UserRole;
  initials: string;
  status?: UserStatus;
  phone?: string;
  department?: string;
  hourlyRate?: number;
  notes?: string;
  permissions?: string[];
  initialPassword?: string;
  mustChangePassword?: boolean;
  idempotencyKey?: string;
}

export interface CreateStaffAccountResponse {
  ok: true;
  userId: string;
  authUid?: string;
  loginId: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  passwordConfigured: boolean;
  mustChangePassword: boolean;
  activationStatus: 'ACTIVE' | 'PENDING_ACTIVATION';
  authAccountCreated: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
  syncStatus: StaffLifecycleSyncStatus;
  user: StaffAccountSummary;
}

export interface UpdateStaffAccountParams {
  userId: string;
  name?: string;
  loginId?: string;
  email?: string | null;
  role?: UserRole;
  initials?: string;
  status?: UserStatus;
  isActive?: boolean;
  phone?: string | null;
  department?: string | null;
  hourlyRate?: number | null;
  notes?: string | null;
  permissions?: string[];
  idempotencyKey?: string;
}

export interface UpdateStaffAccountResponse {
  ok: true;
  userId: string;
  authUid?: string;
  loginId?: string;
  role: UserRole;
  status: UserStatus;
  isActive: boolean;
  changed: boolean;
  roleChanged: boolean;
  statusChanged: boolean;
  loginIdChanged: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
  syncStatus: StaffLifecycleSyncStatus;
  user: StaffAccountSummary;
}

export interface DeactivateStaffAccountParams {
  userId: string;
  status: StaffLifecycleInactiveStatus;
  reason?: string;
  idempotencyKey?: string;
}

export interface DeactivateStaffAccountResponse {
  ok: true;
  userId: string;
  authUid?: string;
  status: StaffLifecycleInactiveStatus;
  alreadyDeactivated: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
  syncStatus: StaffLifecycleSyncStatus;
}

export interface ReactivateStaffAccountParams {
  userId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ReactivateStaffAccountResponse {
  ok: true;
  userId: string;
  authUid?: string;
  status: 'ACTIVE';
  alreadyActive: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
  syncStatus: StaffLifecycleSyncStatus;
}

export interface RevokeStaffSessionsParams {
  userId: string;
  reason?: string;
}

export interface RevokeStaffSessionsResponse {
  ok: true;
  userId: string;
  authUid?: string;
  sessionsRevoked: boolean;
  claimsSynced: boolean;
  reason?: string;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
}

export interface DeleteStaffAccountParams {
  userId: string;
  reason?: string;
  disableAuth?: boolean;
  idempotencyKey?: string;
}

export interface DeleteStaffAccountResponse {
  ok: true;
  userId: string;
  authUid?: string;
  trashId: string;
  activityId: string;
  status: 'IN_TRASH';
  snapshotMode: 'inline' | 'chunked';
  chunkCount: number;
  relatedCount: number;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: StaffLifecyclePartialFailure[];
  syncStatus: StaffLifecycleSyncStatus;
}

export function staffAccountSummaryToUser(
  summary: StaffAccountSummary,
  existing?: User | null
): User {
  const loginId = summary.loginId || existing?.login_id || '';
  const loginIdNormalized = loginId ? normalizeLoginId(loginId) : existing?.login_id_normalized;
  return {
    ...(existing || {}),
    id: summary.id,
    name: summary.name,
    email: summary.email,
    role: summary.role,
    initials: summary.initials,
    status: summary.status,
    is_active: summary.isActive,
    ...(loginId ? { login_id: loginId } : {}),
    ...(loginIdNormalized ? { login_id_normalized: loginIdNormalized } : {}),
    ...(summary.authUid !== undefined
      ? { auth_uid: summary.authUid }
      : existing?.auth_uid
        ? { auth_uid: existing.auth_uid }
        : {}),
    password_configured: summary.passwordConfigured,
    must_change_password: summary.mustChangePassword,
    activation_status: summary.activationStatus,
    google_linked: summary.googleLinked,
    ...(summary.phone !== undefined ? { phone: summary.phone } : { phone: undefined }),
    ...(summary.hourlyRate !== undefined
      ? { hourly_rate: summary.hourlyRate }
      : existing?.hourly_rate !== undefined
        ? { hourly_rate: existing.hourly_rate }
        : {}),
    ...(summary.notes !== undefined
      ? { notes: summary.notes }
      : existing?.notes !== undefined
        ? { notes: existing.notes }
        : {}),
    ...(summary.permissions !== undefined
      ? { permissions: summary.permissions }
      : existing?.permissions
        ? { permissions: existing.permissions }
        : {}),
    created_at: summary.createdAt || existing?.created_at || new Date().toISOString(),
    ...(summary.createdBy !== undefined
      ? { created_by: summary.createdBy }
      : existing?.created_by
        ? { created_by: existing.created_by }
        : {}),
    ...(summary.passwordUpdatedAt !== undefined
      ? { password_updated_at: summary.passwordUpdatedAt }
      : existing?.password_updated_at
        ? { password_updated_at: existing.password_updated_at }
        : {}),
    ...(summary.customRoleId !== undefined
      ? { custom_role_id: summary.customRoleId }
      : existing?.custom_role_id !== undefined
        ? { custom_role_id: existing.custom_role_id }
        : {}),
    ...(summary.customRoleName !== undefined
      ? { custom_role_name: summary.customRoleName }
      : existing?.custom_role_name !== undefined
        ? { custom_role_name: existing.custom_role_name }
        : {}),
    ...(summary.department !== undefined
      ? { department: summary.department }
      : existing?.department !== undefined
        ? { department: existing.department }
        : {}),
    ...(summary.roleUpdatedAt !== undefined
      ? { role_updated_at: summary.roleUpdatedAt }
      : existing?.role_updated_at !== undefined
        ? { role_updated_at: existing.role_updated_at }
        : {}),
    ...(summary.roleUpdatedBy !== undefined
      ? { role_updated_by: summary.roleUpdatedBy }
      : existing?.role_updated_by !== undefined
        ? { role_updated_by: existing.role_updated_by }
        : {}),
    last_seen: existing?.last_seen || 'Never active yet',
  };
}

export async function createStaffAccountRemote(
  params: CreateStaffAccountParams
): Promise<CreateStaffAccountResponse> {
  const fn = httpsCallable<CreateStaffAccountParams, CreateStaffAccountResponse>(
    functions,
    'createStaffAccount'
  );
  const res = await fn(params);
  return res.data;
}

export async function updateStaffAccountRemote(
  params: UpdateStaffAccountParams
): Promise<UpdateStaffAccountResponse> {
  const fn = httpsCallable<UpdateStaffAccountParams, UpdateStaffAccountResponse>(
    functions,
    'updateStaffAccount'
  );
  const res = await fn(params);
  return res.data;
}

export async function deactivateStaffAccountRemote(
  params: DeactivateStaffAccountParams
): Promise<DeactivateStaffAccountResponse> {
  const fn = httpsCallable<DeactivateStaffAccountParams, DeactivateStaffAccountResponse>(
    functions,
    'deactivateStaffAccount'
  );
  const res = await fn(params);
  return res.data;
}

export async function reactivateStaffAccountRemote(
  params: ReactivateStaffAccountParams
): Promise<ReactivateStaffAccountResponse> {
  const fn = httpsCallable<ReactivateStaffAccountParams, ReactivateStaffAccountResponse>(
    functions,
    'reactivateStaffAccount'
  );
  const res = await fn(params);
  return res.data;
}

export async function revokeStaffSessionsRemote(
  params: RevokeStaffSessionsParams
): Promise<RevokeStaffSessionsResponse> {
  const fn = httpsCallable<RevokeStaffSessionsParams, RevokeStaffSessionsResponse>(
    functions,
    'revokeStaffSessions'
  );
  const res = await fn(params);
  return res.data;
}

export async function deleteStaffAccountRemote(
  params: DeleteStaffAccountParams
): Promise<DeleteStaffAccountResponse> {
  const fn = httpsCallable<DeleteStaffAccountParams, DeleteStaffAccountResponse>(
    functions,
    'deleteStaffAccount'
  );
  const res = await fn(params);
  return res.data;
}

export function formatStaffLifecyclePartialFailures(
  partialFailures: StaffLifecyclePartialFailure[] | undefined
): string | null {
  if (!Array.isArray(partialFailures) || partialFailures.length === 0) return null;
  const labels: Record<StaffLifecyclePartialFailure['step'], string> = {
    auth_update: 'Firebase Auth status update',
    claims_sync: 'security claim sync',
    session_revocation: 'session revocation',
    credential_cleanup: 'credential cleanup',
    audit_log: 'audit log recording',
    activity_timeline: 'activity timeline recording',
    rollback_firestore: 'profile rollback',
    rollback_auth: 'Auth rollback',
  };
  const steps = partialFailures
    .map((item) => labels[item.step] || item.step)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  return `Follow-up sync incomplete (${steps.join(', ')}). Retry or revoke sessions to finish syncing.`;
}

/**
 * Translates Firebase Cloud Function errors from Stage 1 staff account lifecycle callables
 * into safe, plain-language messages without falling back to direct Firestore writes.
 */
export function formatStaffLifecycleError(error: unknown, actionLabel = 'update this account'): string {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const details = (error as { details?: Record<string, unknown> })?.details;
  const category = typeof details?.category === 'string' ? details.category.trim().toLowerCase() : '';
  const rawMessage =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
        ? (error as { message: string }).message.trim()
        : '';
  const lowerMessage = rawMessage.toLowerCase();

  if (code === 'unauthenticated') {
    return 'Your login session could not be verified. Please sign out, sign back in as an active Admin or Super Admin, and try again.';
  }
  if (code === 'permission-denied') {
    if (category === 'self_deletion_blocked') {
      return rawMessage || 'You cannot delete your own active account.';
    }
    if (category === 'protected_account') {
      return rawMessage || 'This account is protected (Owner or Super Admin) and cannot be modified or deleted by your role.';
    }
    if (category === 'firestore_permission') {
      return `The backend service lacks Firestore permission to ${actionLabel}. Verify the Cloud Functions runtime service account IAM role (roles/datastore.user).`;
    }
    return rawMessage && !rawMessage.includes('PERMISSION_DENIED') && !rawMessage.includes('projects/')
      ? rawMessage
      : 'Permission denied. Only an active Admin (for non-privileged staff) or Super Admin can perform this account action.';
  }
  if (code === 'already-exists') {
    return rawMessage || 'This Login ID or staff account already exists. Choose a unique Login ID and try again.';
  }
  if (code === 'invalid-argument') {
    return rawMessage || `Invalid account details provided while attempting to ${actionLabel}.`;
  }
  if (code === 'failed-precondition') {
    return rawMessage || `This account is not in a valid state to ${actionLabel}.`;
  }
  if (code === 'aborted' || category === 'firestore_transaction') {
    return `A Firestore transaction failure occurred while attempting to ${actionLabel}. No partial deletion was applied — please retry.`;
  }
  if (category === 'auth' || code.startsWith('auth/')) {
    return rawMessage && lowerMessage !== 'internal'
      ? `Firebase Authentication failure while attempting to ${actionLabel}: ${rawMessage.slice(0, 180)}.`
      : `A Firebase Authentication failure occurred while attempting to ${actionLabel}. Verify Auth user state and runtime permissions.`;
  }
  if (code === 'not-found') {
    if (
      category === 'user_not_found' ||
      lowerMessage.includes('staff') ||
      lowerMessage.includes('account') ||
      lowerMessage.includes('profile') ||
      lowerMessage.includes('role')
    ) {
      return 'This record could not be found. Refresh the directory and try again.';
    }
    return `The backend function endpoint is not deployed yet, so OrderFlow could not safely ${actionLabel}. Deploy the Cloud Functions in us-central1 and retry.`;
  }
  if (code === 'unimplemented') {
    return `This backend action is not implemented or not deployed yet, so OrderFlow could not safely ${actionLabel}. Deploy the Cloud Functions and retry.`;
  }
  if (code === 'internal') {
    if (lowerMessage.includes('cors') || lowerMessage.includes('404') || lowerMessage.includes('not found')) {
      return `The backend service could not be reached (CORS or endpoint missing) while attempting to ${actionLabel}. Verify the Cloud Function is deployed in us-central1 and retry.`;
    }
    if (!lowerMessage || lowerMessage === 'internal') {
      return `The backend service returned an internal error while attempting to ${actionLabel}. Confirm the Cloud Function is deployed in us-central1 and inspect Cloud Functions logs if this persists. No partial client-side write was performed.`;
    }
    return `A server error occurred while attempting to ${actionLabel}: ${rawMessage.slice(0, 180)}. No partial client-side write was performed.`;
  }
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    category === 'unavailable' ||
    lowerMessage.includes('network') ||
    lowerMessage.includes('failed to fetch') ||
    lowerMessage.includes('offline')
  ) {
    return `Unable to reach the account management service to ${actionLabel}. Check your connection and try again.`;
  }
  if (code === 'resource-exhausted') {
    return 'Too many account management requests. Please wait a moment and try again.';
  }
  return `Unable to ${actionLabel}. No direct fallback write was performed.`;
}

function isUndeployedFunctionError(error: unknown): boolean {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const msg = (error instanceof Error ? error.message : String(error || '')).toLowerCase();

  if (code === 'not-found' || code === 'unimplemented') return true;
  if (
    code === 'internal' &&
    (!msg || msg === 'internal' || msg.includes('cors') || msg.includes('404') || msg.includes('not found'))
  ) {
    return true;
  }
  return false;
}

export const STAFF_PASSWORD_POLICY = {
  minLength: 8,
  maxLength: 128,
} as const;

/**
 * Mirrors server-side password policy (`functions/src/passwordCredentials.ts`)
 * so frontend validation gives consistent feedback before invoking Cloud Functions.
 */
export function validateStaffPasswordPolicy(password: unknown): {
  valid: boolean;
  error?: string;
} {
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password must be a string.' };
  }
  if (password.length < STAFF_PASSWORD_POLICY.minLength) {
    return {
      valid: false,
      error: `Password must be at least ${STAFF_PASSWORD_POLICY.minLength} characters long.`,
    };
  }
  if (password.length > STAFF_PASSWORD_POLICY.maxLength) {
    return {
      valid: false,
      error: `Password must not exceed ${STAFF_PASSWORD_POLICY.maxLength} characters.`,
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

/**
 * Authenticates a user strictly via User ID + Password using server-side scrypt
 * verification (`authenticateWithLoginId`) and Firebase Custom Token sign-in.
 * No client-side password verification or Email/Password shortcut is performed.
 */
export async function signInWithUserIdAndPassword(
  rawLoginId: string,
  password: string
): Promise<UserCredential> {
  const cleanLoginId = normalizeLoginId(rawLoginId);
  if (!cleanLoginId) {
    const err = new Error('Please enter your assigned User ID.') as Error & { code: string };
    err.code = 'auth/invalid-login-id';
    throw err;
  }
  if (!password) {
    const err = new Error('Please enter your password.') as Error & { code: string };
    err.code = 'auth/missing-password';
    throw err;
  }

  await authPersistenceReady;

  try {
    const remote = await authenticateWithLoginIdRemote({
      loginId: cleanLoginId,
      password,
    });
    return await signInWithCustomToken(auth, remote.customToken);
  } catch (remoteErr: unknown) {
    if (isUndeployedFunctionError(remoteErr)) {
      const err = new Error(
        'Authentication service is currently unavailable. Please contact your Super Admin.'
      ) as Error & { code: string };
      err.code = 'auth/service-unavailable';
      throw err;
    }
    throw remoteErr;
  }
}

export function formatUserIdSignInError(error: unknown): {
  message: string;
  isAccessDenied: boolean;
} {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const rawMsg =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message.trim()
      : '';
  const lowerMsg = rawMsg.toLowerCase();

  if (code === 'auth/invalid-login-id') {
    return { message: 'Please enter your assigned User ID.', isAccessDenied: false };
  }
  if (code === 'auth/missing-password') {
    return { message: 'Please enter your password.', isAccessDenied: false };
  }
  if (code === 'permission-denied' || code === 'auth/user-disabled') {
    return {
      message:
        rawMsg && !rawMsg.includes('PERMISSION_DENIED') && !rawMsg.includes('projects/')
          ? rawMsg
          : 'Access denied: Your account is currently inactive or disabled. Contact an Administrator.',
      isAccessDenied: true,
    };
  }
  if (
    code === 'unauthenticated' ||
    code === 'auth/wrong-password' ||
    code === 'auth/invalid-credential' ||
    code === 'auth/user-not-found' ||
    code === 'auth/invalid-email'
  ) {
    return {
      message:
        'Invalid User ID or password. Please verify your credentials or contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (code === 'resource-exhausted' || code === 'auth/too-many-requests') {
    return {
      message:
        'Too many unsuccessful login attempts. Please wait a few minutes before trying again.',
      isAccessDenied: false,
    };
  }
  if (code === 'failed-precondition') {
    return {
      message:
        rawMsg || 'Authentication service requires configuration. Contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'auth/network-request-failed' ||
    lowerMsg.includes('network') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('offline')
  ) {
    return {
      message:
        'Unable to reach the authentication service. Please check your internet connection and try again.',
      isAccessDenied: false,
    };
  }
  if (code === 'auth/service-unavailable') {
    return {
      message:
        'Authentication service is currently unavailable. Please contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (code === 'auth/invalid-custom-token' || code === 'auth/custom-token-mismatch') {
    return {
      message:
        'Your authentication token could not be verified. Please try signing in again or contact your Super Admin.',
      isAccessDenied: false,
    };
  }
  if (code === 'auth/operation-not-allowed' || lowerMsg.includes('operation-not-allowed')) {
    return {
      message:
        'Firebase authentication provider configuration is incomplete. Contact your Super Admin.',
      isAccessDenied: false,
    };
  }

  return {
    message: 'Sign-in could not be completed. Please verify your User ID and password and try again.',
    isAccessDenied: false,
  };
}

export function formatChangePasswordError(error: unknown): string {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;
  const rawMsg =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message.trim()
      : '';

  if (code === 'unauthenticated') {
    return 'Your session expired. Please sign in again and retry.';
  }
  if (code === 'permission-denied') {
    if (rawMsg.toLowerCase().includes('current password')) {
      return 'Current password is incorrect.';
    }
    return 'Password update was denied. Confirm your account is active and your current password is correct.';
  }
  if (code === 'invalid-argument' && rawMsg && !rawMsg.includes('projects/')) {
    return rawMsg;
  }
  if (code === 'failed-precondition' && rawMsg && !rawMsg.includes('projects/')) {
    return rawMsg;
  }
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return 'Unable to reach the authentication service. Please check your connection and try again.';
  }
  return 'Could not update password. Please verify your current password and try again.';
}

/**
 * Translates Firebase Cloud Function / network errors from `setStaffLoginPassword`
 * into clear, user-friendly messages without exposing raw error codes, stack traces,
 * internal technical details, or passwords.
 */
export function formatStaffPasswordUpdateError(error: unknown): string {
  const rawCode =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code.trim().toLowerCase()
      : '';
  const code = rawCode.startsWith('functions/')
    ? rawCode.slice('functions/'.length)
    : rawCode;

  const rawMessage =
    error instanceof Error
      ? error.message.trim()
      : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message.trim()
      : '';
  const lowerMessage = rawMessage.toLowerCase();

  if (code === 'unauthenticated') {
    return 'Your login session could not be verified. Please sign out, sign back in as an active Admin or Super Admin, and try again.';
  }

  if (code === 'permission-denied') {
    return 'Permission denied. Only an active Admin (for non-privileged staff) or Super Admin can assign or reset staff login credentials.';
  }

  if (code === 'already-exists') {
    return rawMessage || 'This Login ID is already assigned to another staff account. Choose a unique Login ID.';
  }

  if (code === 'invalid-argument') {
    if (lowerMessage.includes('login id')) {
      return 'Invalid Login ID. Use 3 to 64 characters (letters, numbers, dots, underscores, or hyphens).';
    }
    if (lowerMessage.includes('password')) {
      return 'Invalid password. Use 8 to 128 characters with at least two character types (uppercase, lowercase, numbers, or symbols).';
    }
    if (lowerMessage.includes('user id') || lowerMessage.includes('userid')) {
      return 'Invalid staff account selected. Please reopen this user and try again.';
    }
    return 'Invalid input provided. Check the Login ID and password (8 to 128 characters, at least two character types), then try again.';
  }

  if (code === 'failed-precondition') {
    if (lowerMessage.includes('@example.com') || lowerMessage.includes('placeholder')) {
      return 'Placeholder @example.com emails cannot be assigned a login password. Assign a Login ID or update the email first.';
    }
    if (lowerMessage.includes('email') || lowerMessage.includes('login id')) {
      return 'Assign a valid Login ID (or email address) on this staff profile before provisioning credentials.';
    }
    return 'This account is not ready for credential assignment. Please check the staff profile details and try again.';
  }

  if (code === 'not-found') {
    if (lowerMessage.includes('staff user')) {
      return 'This staff profile could not be found in the directory. Please refresh the page and try again.';
    }
    return 'The password update service is not deployed yet. Staff profile changes were saved, but the login password could not be updated until the Cloud Function is deployed.';
  }

  if (code === 'unimplemented') {
    return 'The password update service is not deployed yet. Staff profile changes were saved, but the login password could not be updated until the Cloud Function is deployed.';
  }

  if (code === 'internal') {
    const looksLikeMissingDeploymentOrCors =
      !lowerMessage ||
      lowerMessage === 'internal' ||
      lowerMessage.includes('cors') ||
      lowerMessage.includes('404') ||
      lowerMessage.includes('not found');

    if (looksLikeMissingDeploymentOrCors) {
      return 'The password update service is not deployed or could not be reached. Staff profile changes were saved, but the login password was not updated. Deploy the password Cloud Function and try again.';
    }

    return 'An unexpected server failure occurred while updating the login password. Staff profile changes were saved, but the password was not changed. Please try again later.';
  }

  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    lowerMessage.includes('network') ||
    lowerMessage.includes('failed to fetch') ||
    lowerMessage.includes('offline')
  ) {
    return 'Unable to reach the password update service right now. Please check your internet connection and try again.';
  }

  if (code === 'resource-exhausted') {
    return 'Too many password update attempts. Please wait a moment and try again.';
  }

  return 'An unexpected server failure occurred while updating the login password. Staff profile changes were saved, but the password was not changed. Please try again.';
}

// ---------------------------------------------------------------------------
// RBAC — Custom Roles & Permission Management Callables
// ---------------------------------------------------------------------------

export interface ListRolesAndAssignmentsResponse {
  ok: true;
  roles: CustomRoleDefinition[];
  permissionsCatalog: Array<{
    id: string;
    module: RbacModule;
    action: RbacAction;
    label: string;
  }>;
  modules: RbacModule[];
  actions: RbacAction[];
}

export interface CreateCustomRoleParams {
  name: string;
  slug?: string;
  description?: string;
  permissions: RbacPermissionMatrix;
  scope: RoleScope;
  department?: string;
}

export interface UpdateCustomRoleParams {
  roleId: string;
  name?: string;
  description?: string;
  permissions?: RbacPermissionMatrix;
  scope?: RoleScope;
  department?: string;
  isActive?: boolean;
}

export interface DuplicateCustomRoleParams {
  sourceRoleId: string;
  name: string;
  slug?: string;
  description?: string;
}

export interface AssignUserRoleParams {
  userId: string;
  roleId: string;
  department?: string;
  reason?: string;
}

export interface AssignUserRoleResponse {
  ok: true;
  userId: string;
  roleId: string;
  roleName: string;
  previousRoleId: string;
  department?: string;
  version: number;
  claimsSynced: boolean;
  sessionsRevoked: boolean;
  partialFailure: boolean;
  partialFailures: Array<{
    step: 'claims_sync' | 'session_revocation' | 'audit_log' | 'activity_timeline';
    message: string;
    recoverable: boolean;
  }>;
}

export async function listRolesAndAssignmentsRemote(): Promise<ListRolesAndAssignmentsResponse> {
  const fn = httpsCallable<Record<string, never>, ListRolesAndAssignmentsResponse>(
    functions,
    'listRolesAndAssignments'
  );
  const res = await fn({});
  return res.data;
}

export async function createCustomRoleRemote(
  params: CreateCustomRoleParams
): Promise<{ ok: true; role: CustomRoleDefinition }> {
  const fn = httpsCallable<CreateCustomRoleParams, { ok: true; role: CustomRoleDefinition }>(
    functions,
    'createCustomRole'
  );
  const res = await fn(params);
  return res.data;
}

export async function updateCustomRoleRemote(
  params: UpdateCustomRoleParams
): Promise<{ ok: true; role: CustomRoleDefinition }> {
  const fn = httpsCallable<UpdateCustomRoleParams, { ok: true; role: CustomRoleDefinition }>(
    functions,
    'updateCustomRole'
  );
  const res = await fn(params);
  return res.data;
}

export async function duplicateCustomRoleRemote(
  params: DuplicateCustomRoleParams
): Promise<{ ok: true; role: CustomRoleDefinition; strippedPermissionCount: number }> {
  const fn = httpsCallable<
    DuplicateCustomRoleParams,
    { ok: true; role: CustomRoleDefinition; strippedPermissionCount: number }
  >(functions, 'duplicateCustomRole');
  const res = await fn(params);
  return res.data;
}

export async function assignUserRoleRemote(
  params: AssignUserRoleParams
): Promise<AssignUserRoleResponse> {
  const fn = httpsCallable<AssignUserRoleParams, AssignUserRoleResponse>(
    functions,
    'assignUserRole'
  );
  const res = await fn(params);
  return res.data;
}

export async function deleteCustomRoleRemote(params: {
  roleId: string;
}): Promise<{ ok: true; roleId: string; roleName: string }> {
  const fn = httpsCallable<
    { roleId: string },
    { ok: true; roleId: string; roleName: string }
  >(functions, 'deleteCustomRole');
  const res = await fn(params);
  return res.data;
}

