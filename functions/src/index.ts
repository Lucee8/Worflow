/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import {
  executeSoftDeleteCRMQuotation,
  ServerFirestoreLike,
  ServerSoftDeleteError,
} from './softDeleteCRMQuotation.js';
import {
  executeFlagLinkedHardwareJobsForOrderEvent,
  executeGetHardwareDashboardProjection,
  executeGetHardwareLinkedUsersDirectory,
  executeUpsertHardwareUserPermissions,
  HardwareServerFirestoreLike,
} from './hardwareServerOps.js';
import {
  executeSetStaffLoginPassword,
  ServerStaffPasswordError,
  StaffPasswordAuthAdminLike,
  StaffPasswordFirestoreLike,
} from './setStaffLoginPassword.js';
import {
  executeAuthenticateWithLoginId,
  LoginAuthAdminLike,
  ServerLoginAuthError,
} from './authenticateWithLoginId.js';
import {
  executeChangeOwnPassword,
  ServerChangePasswordError,
} from './changeOwnPassword.js';
import {
  executeCreateStaffAccount,
  executeDeactivateStaffAccount,
  executeDeleteStaffAccount,
  executeReactivateStaffAccount,
  executeRevokeStaffSessions,
  executeUpdateStaffAccount,
} from './staffAccountOps.js';
import {
  ServerStaffAccountError,
  type CreateStaffAccountRequest,
  type DeactivateStaffAccountRequest,
  type DeleteStaffAccountRequest,
  type ReactivateStaffAccountRequest,
  type RevokeStaffSessionsRequest,
  type StaffAccountAuthAdminLike,
  type StaffAccountFirestoreLike,
  type UpdateStaffAccountRequest,
} from './staffAccountTypes.js';
import {
  executeAssignUserRole,
  executeCreateCustomRole,
  executeDeleteCustomRole,
  executeDuplicateCustomRole,
  executeListRolesAndAssignments,
  executeUpdateCustomRole,
  type AssignUserRoleRequest,
  type CreateCustomRoleRequest,
  type DeleteCustomRoleRequest,
  type DuplicateCustomRoleRequest,
  type RbacAuthAdminLike,
  type RbacFirestoreLike,
  type UpdateCustomRoleRequest,
} from './rbacOps.js';
import { ServerRbacError } from './rbacTypes.js';

const app = getApps().length ? getApp() : initializeApp();
const databaseId = process.env.FIRESTORE_DATABASE_ID;
const adminDb = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
const adminAuth = getAuth(app);

export const softDeleteCRMQuotation = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeSoftDeleteCRMQuotation(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      (request.data || {}) as { quotationId?: unknown },
      {
        db: adminDb as unknown as ServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
        fromMillis: (ms: number) => Timestamp.fromMillis(ms),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to soft-delete quotation.';
    throw new HttpsError('internal', message);
  }
});

export const getHardwareDashboardProjection = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeGetHardwareDashboardProjection(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      {
        db: adminDb as unknown as HardwareServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to load Hardware dashboard projection.';
    throw new HttpsError('internal', message);
  }
});

export const getHardwareLinkedUsersDirectory = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeGetHardwareLinkedUsersDirectory(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      {
        db: adminDb as unknown as HardwareServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to load Hardware linked users directory.';
    throw new HttpsError('internal', message);
  }
});

export const upsertHardwareUserPermissions = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeUpsertHardwareUserPermissions(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      (request.data || {}) as {
        target_user_id?: unknown;
        permissions?: unknown;
        reason?: unknown;
      },
      {
        db: adminDb as unknown as HardwareServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to update Hardware permissions.';
    throw new HttpsError('internal', message);
  }
});

export const flagLinkedHardwareJobsForOrderEvent = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeFlagLinkedHardwareJobsForOrderEvent(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      (request.data || {}) as {
        orderId?: unknown;
        reason?: unknown;
      },
      {
        db: adminDb as unknown as HardwareServerFirestoreLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerSoftDeleteError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to flag linked Hardware jobs.';
    throw new HttpsError('internal', message);
  }
});

export const setStaffLoginPassword = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeSetStaffLoginPassword(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      (request.data || {}) as {
        userId?: unknown;
        loginId?: unknown;
        newPassword?: unknown;
        mustChangePassword?: unknown;
        role?: unknown;
        status?: unknown;
        isActive?: unknown;
      },
      {
        db: adminDb as unknown as StaffPasswordFirestoreLike,
        auth: adminAuth as unknown as StaffPasswordAuthAdminLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerStaffPasswordError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to set staff login password.';
    throw new HttpsError('internal', message);
  }
});

export const authenticateWithLoginId = onCall({ region: 'us-central1' }, async (request) => {
  try {
    const rawForwarded = request.rawRequest?.headers?.['x-forwarded-for'];
    const clientIp =
      typeof rawForwarded === 'string'
        ? rawForwarded.split(',')[0]?.trim()
        : request.rawRequest?.ip || null;

    return await executeAuthenticateWithLoginId(
      (request.data || {}) as { loginId?: unknown; password?: unknown },
      {
        db: adminDb as unknown as StaffPasswordFirestoreLike,
        auth: adminAuth as unknown as LoginAuthAdminLike,
        clientIp,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerLoginAuthError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Authentication failed.';
    throw new HttpsError('internal', message);
  }
});

export const changeOwnPassword = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeChangeOwnPassword(
      request.auth
        ? {
            uid: request.auth.uid,
            token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
          }
        : null,
      (request.data || {}) as { currentPassword?: unknown; newPassword?: unknown },
      {
        db: adminDb as unknown as StaffPasswordFirestoreLike,
        auth: adminAuth as unknown as StaffPasswordAuthAdminLike,
        serverTimestamp: () => FieldValue.serverTimestamp(),
      }
    );
  } catch (err: unknown) {
    if (err instanceof ServerChangePasswordError) {
      throw new HttpsError(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : 'Failed to change password.';
    throw new HttpsError('internal', message);
  }
});

function buildLifecycleDeps() {
  return {
    db: adminDb as unknown as StaffAccountFirestoreLike,
    auth: adminAuth as unknown as StaffAccountAuthAdminLike,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    fromMillis: (ms: number) => Timestamp.fromMillis(ms),
    deleteField: () => FieldValue.delete(),
  };
}

function buildLifecycleAuthCtx(request: {
  auth?: { uid: string; token: Record<string, unknown> } | null;
}) {
  return request.auth
    ? {
        uid: request.auth.uid,
        token: request.auth.token as { email?: string; email_verified?: boolean; [key: string]: unknown },
      }
    : null;
}

function mapLifecycleError(
  err: unknown,
  fallbackMessage: string,
  fnName = 'staffLifecycle'
): HttpsError {
  if (err instanceof ServerStaffAccountError) {
    console.error(`[${fnName}] ServerStaffAccountError`, {
      code: err.code,
      details: err.details,
      message: err.message,
    });
    return new HttpsError(err.code, err.message, err.details);
  }
  if (err instanceof ServerStaffPasswordError) {
    console.error(`[${fnName}] ServerStaffPasswordError`, {
      code: err.code,
      message: err.message,
    });
    return new HttpsError(err.code, err.message, { category: 'auth' });
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  const rawCode = (err as { code?: unknown })?.code;
  console.error(`[${fnName}] Unhandled error`, {
    rawCode: rawCode ?? null,
    name: err instanceof Error ? err.name : typeof err,
    message,
  });

  // Map common Firestore gRPC / Auth runtime error codes cleanly
  if (rawCode === 7 || rawCode === 'permission-denied' || rawCode === 'PERMISSION_DENIED') {
    return new HttpsError('permission-denied', message, {
      category: 'firestore_permission',
      rawCode: String(rawCode),
    });
  }
  if (rawCode === 10 || rawCode === 'aborted' || rawCode === 'ABORTED') {
    return new HttpsError('aborted', message, {
      category: 'firestore_transaction',
      rawCode: String(rawCode),
    });
  }
  if (rawCode === 4 || rawCode === 'deadline-exceeded' || rawCode === 'DEADLINE_EXCEEDED') {
    return new HttpsError('deadline-exceeded', message, {
      category: 'unavailable',
      rawCode: String(rawCode),
    });
  }
  if (rawCode === 14 || rawCode === 'unavailable' || rawCode === 'UNAVAILABLE') {
    return new HttpsError('unavailable', message, {
      category: 'unavailable',
      rawCode: String(rawCode),
    });
  }
  if (rawCode === 3 || rawCode === 'invalid-argument' || rawCode === 'INVALID_ARGUMENT') {
    return new HttpsError('invalid-argument', message, {
      category: 'firestore_validation',
      rawCode: String(rawCode),
    });
  }
  if (typeof rawCode === 'string' && rawCode.startsWith('auth/')) {
    return new HttpsError('internal', message, {
      category: 'auth',
      rawCode,
    });
  }

  return new HttpsError('internal', message, { category: 'runtime_internal' });
}

export const createStaffAccount = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeCreateStaffAccount(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as CreateStaffAccountRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to create staff account.', 'createStaffAccount');
  }
});

export const updateStaffAccount = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeUpdateStaffAccount(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as UpdateStaffAccountRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to update staff account.');
  }
});

export const deactivateStaffAccount = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeDeactivateStaffAccount(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as DeactivateStaffAccountRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to deactivate staff account.');
  }
});

export const reactivateStaffAccount = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeReactivateStaffAccount(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as ReactivateStaffAccountRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to reactivate staff account.');
  }
});

export const revokeStaffSessions = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeRevokeStaffSessions(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as RevokeStaffSessionsRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to revoke staff sessions.');
  }
});

export const deleteStaffAccount = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeDeleteStaffAccount(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as DeleteStaffAccountRequest,
      buildLifecycleDeps()
    );
  } catch (err: unknown) {
    throw mapLifecycleError(err, 'Failed to delete staff account.', 'deleteStaffAccount');
  }
});

function buildRbacDeps() {
  return {
    db: adminDb as unknown as RbacFirestoreLike,
    auth: adminAuth as unknown as RbacAuthAdminLike,
    serverTimestamp: () => FieldValue.serverTimestamp(),
  };
}

function mapRbacError(err: unknown, fallbackMessage: string): HttpsError {
  if (err instanceof ServerRbacError) {
    return new HttpsError(err.code, err.message);
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  return new HttpsError('internal', message);
}

export const listRolesAndAssignments = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeListRolesAndAssignments(
      buildLifecycleAuthCtx(request),
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to load roles and assignments.');
  }
});

export const createCustomRole = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeCreateCustomRole(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as CreateCustomRoleRequest,
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to create custom role.');
  }
});

export const updateCustomRole = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeUpdateCustomRole(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as UpdateCustomRoleRequest,
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to update custom role.');
  }
});

export const duplicateCustomRole = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeDuplicateCustomRole(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as DuplicateCustomRoleRequest,
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to duplicate role.');
  }
});

export const assignUserRole = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeAssignUserRole(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as AssignUserRoleRequest,
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to assign user role.');
  }
});

export const deleteCustomRole = onCall({ region: 'us-central1' }, async (request) => {
  try {
    return await executeDeleteCustomRole(
      buildLifecycleAuthCtx(request),
      (request.data || {}) as DeleteCustomRoleRequest,
      buildRbacDeps()
    );
  } catch (err: unknown) {
    throw mapRbacError(err, 'Failed to delete custom role.');
  }
});
