/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  StaffPasswordAuthAdminLike,
  StaffPasswordCollectionRef,
  StaffPasswordDocRef,
  StaffPasswordDocSnapshot,
  StaffPasswordFirestoreLike,
  StaffPasswordTransactionLike,
} from './setStaffLoginPassword.js';

export const OWNER_USER_ID = 'user_lucee_gmail';
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_INLINE_MAX_BYTES = 650 * 1024;
export const TRASH_CHUNK_MAX_BYTES = 500 * 1024;

export const ALLOWED_STAFF_ROLES = new Set<string>([
  'super_admin',
  'admin',
  'manager',
  'staff',
  'wood_tab_manager',
  'cnc_workshop',
  'cnc_manager',
  'cnc_operator',
  'carpenter',
  'polish_person',
  'qc_staff',
]);

export const ALLOWED_STAFF_STATUSES = new Set<string>([
  'ACTIVE',
  'INACTIVE',
  'SUSPENDED',
  'LOCKED',
]);

export const INACTIVE_STAFF_STATUSES = new Set<string>([
  'INACTIVE',
  'SUSPENDED',
  'LOCKED',
]);

export type StaffAccountRole =
  | 'super_admin'
  | 'admin'
  | 'manager'
  | 'staff'
  | 'wood_tab_manager'
  | 'cnc_workshop'
  | 'cnc_manager'
  | 'cnc_operator'
  | 'carpenter'
  | 'polish_person'
  | 'qc_staff';

export type StaffAccountStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'LOCKED';
export type InactiveStaffStatus = 'INACTIVE' | 'SUSPENDED' | 'LOCKED';

export type StaffAccountErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
  | 'already-exists'
  | 'failed-precondition'
  | 'not-found'
  | 'internal';

export class ServerStaffAccountError extends Error {
  public readonly code: StaffAccountErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: StaffAccountErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ServerStaffAccountError';
    this.code = code;
    this.details = details;
  }
}

export interface StaffAccountDocRef extends StaffPasswordDocRef {
  collection(subcollectionPath: string): StaffAccountCollectionRef;
}

export interface StaffAccountCollectionRef extends StaffPasswordCollectionRef {
  doc(id: string): StaffAccountDocRef;
}

export interface StaffAccountTransactionLike extends StaffPasswordTransactionLike {
  get(ref: StaffPasswordDocRef): Promise<StaffPasswordDocSnapshot>;
  set(
    ref: StaffPasswordDocRef,
    data: Record<string, unknown>,
    options?: { merge?: boolean }
  ): unknown;
  update(ref: StaffPasswordDocRef, data: Record<string, unknown>): unknown;
  delete(ref: StaffPasswordDocRef): unknown;
}

export interface StaffAccountFirestoreLike extends StaffPasswordFirestoreLike {
  collection(path: string): StaffAccountCollectionRef;
  doc(path: string): StaffAccountDocRef;
  runTransaction<T>(fn: (tx: StaffAccountTransactionLike) => Promise<T>): Promise<T>;
}

export interface StaffAccountAuthAdminLike extends StaffPasswordAuthAdminLike {
  deleteUser?(uid: string): Promise<void>;
}

export interface StaffAccountLifecycleDeps {
  db: StaffAccountFirestoreLike;
  auth: StaffAccountAuthAdminLike;
  serverTimestamp: () => unknown;
  fromMillis: (ms: number) => unknown;
  nowMs?: () => number;
}

export interface VerifiedLifecycleCaller {
  uid: string;
  userId: string;
  name: string;
  email: string;
  role: 'admin' | 'super_admin';
  isVerifiedOwner: boolean;
}

export interface PartialFailureDetail {
  step:
    | 'auth_update'
    | 'claims_sync'
    | 'session_revocation'
    | 'credential_cleanup'
    | 'audit_log'
    | 'rollback_firestore'
    | 'rollback_auth';
  message: string;
  recoverable: boolean;
}

export interface LifecycleSyncStatus {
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
  role: StaffAccountRole;
  initials: string;
  status: StaffAccountStatus;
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

// ---------------------------------------------------------------------------
// Request DTOs
// ---------------------------------------------------------------------------

export interface CreateStaffAccountRequest {
  userId?: unknown;
  name?: unknown;
  loginId?: unknown;
  email?: unknown;
  role?: unknown;
  initials?: unknown;
  status?: unknown;
  phone?: unknown;
  department?: unknown;
  hourlyRate?: unknown;
  notes?: unknown;
  permissions?: unknown;
  initialPassword?: unknown;
  mustChangePassword?: unknown;
  idempotencyKey?: unknown;
}

export interface UpdateStaffAccountRequest {
  userId?: unknown;
  name?: unknown;
  loginId?: unknown;
  email?: unknown;
  role?: unknown;
  initials?: unknown;
  status?: unknown;
  isActive?: unknown;
  phone?: unknown;
  department?: unknown;
  hourlyRate?: unknown;
  notes?: unknown;
  permissions?: unknown;
  idempotencyKey?: unknown;
}

export interface DeactivateStaffAccountRequest {
  userId?: unknown;
  status?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

export interface ReactivateStaffAccountRequest {
  userId?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

export interface RevokeStaffSessionsRequest {
  userId?: unknown;
  reason?: unknown;
}

export interface DeleteStaffAccountRequest {
  userId?: unknown;
  reason?: unknown;
  disableAuth?: unknown;
  idempotencyKey?: unknown;
}

// ---------------------------------------------------------------------------
// Normalized validated inputs
// ---------------------------------------------------------------------------

export interface ValidatedCreateStaffAccountInput {
  userId?: string;
  name: string;
  loginId: string;
  loginIdNormalized: string;
  contactEmail?: string;
  role: StaffAccountRole;
  initials: string;
  status: StaffAccountStatus;
  phone?: string;
  department?: string;
  hourlyRate?: number;
  notes?: string;
  permissions?: string[];
  initialPassword?: string;
  mustChangePassword: boolean;
  idempotencyKey?: string;
}

export interface ValidatedUpdateStaffAccountInput {
  userId: string;
  name?: string;
  loginId?: string;
  loginIdNormalized?: string;
  contactEmail?: string | null;
  role?: StaffAccountRole;
  initials?: string;
  status?: StaffAccountStatus;
  isActive?: boolean;
  phone?: string | null;
  department?: string | null;
  hourlyRate?: number | null;
  notes?: string | null;
  permissions?: string[];
  idempotencyKey?: string;
}

export interface ValidatedDeactivateStaffAccountInput {
  userId: string;
  status: InactiveStaffStatus;
  reason?: string;
  idempotencyKey?: string;
}

export interface ValidatedReactivateStaffAccountInput {
  userId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ValidatedRevokeStaffSessionsInput {
  userId: string;
  reason?: string;
}

export interface ValidatedDeleteStaffAccountInput {
  userId: string;
  reason?: string;
  disableAuth: boolean;
  idempotencyKey?: string;
}

// ---------------------------------------------------------------------------
// Response DTOs
// ---------------------------------------------------------------------------

export interface CreateStaffAccountResult {
  ok: true;
  userId: string;
  authUid?: string;
  loginId: string;
  email: string;
  role: StaffAccountRole;
  status: StaffAccountStatus;
  passwordConfigured: boolean;
  mustChangePassword: boolean;
  activationStatus: 'ACTIVE' | 'PENDING_ACTIVATION';
  authAccountCreated: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: PartialFailureDetail[];
  syncStatus: LifecycleSyncStatus;
  user: StaffAccountSummary;
}

export interface UpdateStaffAccountResult {
  ok: true;
  userId: string;
  authUid?: string;
  loginId?: string;
  role: StaffAccountRole;
  status: StaffAccountStatus;
  isActive: boolean;
  changed: boolean;
  roleChanged: boolean;
  statusChanged: boolean;
  loginIdChanged: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: PartialFailureDetail[];
  syncStatus: LifecycleSyncStatus;
  user: StaffAccountSummary;
}

export interface DeactivateStaffAccountResult {
  ok: true;
  userId: string;
  authUid?: string;
  status: InactiveStaffStatus;
  alreadyDeactivated: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: PartialFailureDetail[];
  syncStatus: LifecycleSyncStatus;
}

export interface ReactivateStaffAccountResult {
  ok: true;
  userId: string;
  authUid?: string;
  status: 'ACTIVE';
  alreadyActive: boolean;
  idempotentReplay: boolean;
  partialFailure: boolean;
  partialFailures: PartialFailureDetail[];
  syncStatus: LifecycleSyncStatus;
}

export interface RevokeStaffSessionsResult {
  ok: true;
  userId: string;
  authUid?: string;
  sessionsRevoked: boolean;
  claimsSynced: boolean;
  reason?: string;
  partialFailure: boolean;
  partialFailures: PartialFailureDetail[];
}

export interface DeleteStaffAccountResult {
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
  partialFailures: PartialFailureDetail[];
  syncStatus: LifecycleSyncStatus;
}

export type StaffLifecycleAuditEventType =
  | 'USER_CREATED'
  | 'USER_MODIFIED'
  | 'USER_DELETED'
  | 'ROLE_CHANGED'
  | 'STATUS_CHANGED'
  | 'ACCOUNT_DEACTIVATED'
  | 'ACCOUNT_ACTIVATED'
  | 'ACCESS_DENIED'
  | 'SENSITIVE_ACTION';

export interface TrashRelatedRecordDraft {
  entityType: 'user_login_id' | 'operator_invite' | 'user_auth_map' | 'user_role_assignment';
  originalCollection: 'userLoginIds' | 'operatorInvites' | 'userAuthMap' | 'userRoleAssignments';
  originalId: string;
  payload: Record<string, unknown>;
  displayLabel: string;
}
