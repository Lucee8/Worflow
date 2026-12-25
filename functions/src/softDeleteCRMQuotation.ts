/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';

export const OWNER_ACCOUNT_EMAIL = 'luceecode@gmail.com';
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_INLINE_MAX_BYTES = 650 * 1024;
export const TRASH_CHUNK_MAX_BYTES = 500 * 1024;

export interface CallableAuthContext {
  uid: string;
  token?: {
    email?: string;
    email_verified?: boolean;
    [key: string]: unknown;
  };
}

export interface ServerDocSnapshot {
  id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface ServerDocRef {
  id: string;
  path: string;
  get(): Promise<ServerDocSnapshot>;
  collection(subcollectionPath: string): ServerCollectionRef;
}

export interface ServerCollectionRef {
  doc(id: string): ServerDocRef;
}

export interface ServerTransaction {
  get(ref: ServerDocRef): Promise<ServerDocSnapshot>;
  set(ref: ServerDocRef, data: Record<string, unknown>): unknown;
  delete(ref: ServerDocRef): unknown;
}

export interface ServerFirestoreLike {
  collection(path: string): ServerCollectionRef;
  doc(path: string): ServerDocRef;
  runTransaction<T>(fn: (tx: ServerTransaction) => Promise<T>): Promise<T>;
}

export type ServerErrorCode =
  | 'unauthenticated'
  | 'permission-denied'
  | 'invalid-argument'
  | 'not-found'
  | 'internal';

export class ServerSoftDeleteError extends Error {
  public readonly code: ServerErrorCode;
  constructor(code: ServerErrorCode, message: string) {
    super(message);
    this.name = 'ServerSoftDeleteError';
    this.code = code;
  }
}

export interface SoftDeleteQuotationDeps {
  db: ServerFirestoreLike;
  serverTimestamp: () => unknown;
  fromMillis: (ms: number) => unknown;
  nowMs?: () => number;
}

export interface SoftDeleteQuotationResult {
  trashId: string;
  activityId: string;
  quotationId: string;
  snapshotMode: 'inline' | 'chunked';
  chunkCount: number;
  status: 'IN_TRASH';
}

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function generateSafeId(prefix: string): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = randomBytes(6).toString('hex');
  return `${safePrefix}_${Date.now()}_${suffix}`;
}

function sanitizeValueForSnapshot(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null) {
    const maybeToDate = value as { toDate?: () => Date };
    if (typeof maybeToDate.toDate === 'function') {
      try {
        return maybeToDate.toDate().toISOString();
      } catch {
        return String(value);
      }
    }
    if (Array.isArray(value)) {
      return value
        .map((item) => sanitizeValueForSnapshot(item))
        .filter((item) => item !== undefined);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const sanitized = sanitizeValueForSnapshot(v);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out;
  }
  return value;
}

function splitUtf8IntoChunks(jsonString: string, maxChunkBytes: number): string[] {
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

/**
 * Trusted server-side handler for CRM quotation soft-delete.
 * Authenticates caller via Firebase Auth + `/userAuthMap/{uid}` + `/users/{userId}`,
 * authorizes active `manager`, `admin`, `super_admin`, or verified bootstrap owner,
 * and atomically moves the quotation to `/recentlyDeleted` + logs `SERVER_VERIFIED` audit entry.
 */
export async function executeSoftDeleteCRMQuotation(
  auth: CallableAuthContext | null | undefined,
  rawData: { quotationId?: unknown } | null | undefined,
  deps: SoftDeleteQuotationDeps
): Promise<SoftDeleteQuotationResult> {
  // 1. Server Authentication Guard
  if (!auth || !auth.uid || !VALID_DOC_ID_RE.test(auth.uid)) {
    throw new ServerSoftDeleteError('unauthenticated', 'Authentication is required.');
  }

  const tokenEmail = typeof auth.token?.email === 'string' ? auth.token.email.trim().toLowerCase() : '';
  const emailVerified = auth.token?.email_verified === true;
  const isVerifiedOwner = tokenEmail === OWNER_ACCOUNT_EMAIL && emailVerified;

  if (auth.token?.bhisezStaff === true && auth.token?.staffActive === false) {
    throw new ServerSoftDeleteError('permission-denied', 'Staff account session is inactive.');
  }

  // 2. Input Validation
  const quotationId = typeof rawData?.quotationId === 'string' ? rawData.quotationId.trim() : '';
  if (!quotationId || !VALID_DOC_ID_RE.test(quotationId)) {
    throw new ServerSoftDeleteError('invalid-argument', 'A valid quotationId is required.');
  }

  // 3. Server-Side Role & Status Verification via /userAuthMap + /users
  const authMapSnap = await deps.db.doc(`userAuthMap/${auth.uid}`).get();

  let resolvedUserId = '';
  let resolvedRole = '';
  let resolvedName = '';
  let resolvedEmail = tokenEmail;

  if (authMapSnap.exists) {
    const mapData = authMapSnap.data() || {};
    if (String(mapData.status || '').toUpperCase() !== 'ACTIVE') {
      throw new ServerSoftDeleteError('permission-denied', 'Account mapping is not active.');
    }
    const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';
    if (mapAuthUid && mapAuthUid !== auth.uid) {
      throw new ServerSoftDeleteError('permission-denied', 'Auth UID does not match user mapping.');
    }
    const mapUserId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
    const mapRole = typeof mapData.role === 'string' ? mapData.role.trim().toLowerCase() : '';
    const mapEmail = typeof mapData.email === 'string' ? mapData.email.trim().toLowerCase() : '';
    if (!mapUserId || !VALID_DOC_ID_RE.test(mapUserId)) {
      throw new ServerSoftDeleteError('permission-denied', 'Invalid user identity mapping.');
    }
    if (mapEmail && tokenEmail && mapEmail !== tokenEmail) {
      throw new ServerSoftDeleteError('permission-denied', 'Authenticated email does not match user mapping.');
    }

    const userSnap = await deps.db.doc(`users/${mapUserId}`).get();
    if (!userSnap.exists) {
      throw new ServerSoftDeleteError('permission-denied', 'Staff profile record does not exist.');
    }
    const userData = userSnap.data() || {};
    const userStatus = String(userData.status || (userData.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    if (
      userData.deleted === true ||
      userData.is_deleted === true ||
      userStatus !== 'ACTIVE' ||
      userData.is_active === false
    ) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        userData.deleted === true || userData.is_deleted === true
          ? 'Staff account has been deleted.'
          : 'Staff account is inactive or suspended.'
      );
    }
    const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
    if (userAuthUid && userAuthUid !== auth.uid) {
      throw new ServerSoftDeleteError('permission-denied', 'Authenticated UID does not match staff record.');
    }
    const userEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
    if (userEmail && tokenEmail && userEmail !== tokenEmail) {
      throw new ServerSoftDeleteError('permission-denied', 'Authenticated email does not match staff record.');
    }
    const userDocId = typeof userData.id === 'string' ? userData.id.trim() : '';
    const authMethod =
      typeof auth.token?.authMethod === 'string'
        ? auth.token.authMethod.trim().toLowerCase()
        : '';
    const isVerifiedUidPasswordStaffClaims =
      authMethod === 'uid_password' &&
      auth.token?.bhisezStaff === true &&
      auth.token?.staffActive === true &&
      typeof auth.token?.staffUserId === 'string' &&
      auth.token.staffUserId.trim() === mapUserId;
    const isVerifiedOwnerUidPassword =
      isVerifiedUidPasswordStaffClaims &&
      mapUserId === 'user_lucee_gmail' &&
      (!userDocId || userDocId === 'user_lucee_gmail') &&
      userAuthUid === auth.uid &&
      userEmail === OWNER_ACCOUNT_EMAIL &&
      (!mapEmail || mapEmail === OWNER_ACCOUNT_EMAIL);
    const isVerifiedOwnerCaller = isVerifiedOwner || isVerifiedOwnerUidPassword;

    const userRole = typeof userData.role === 'string' ? userData.role.trim().toLowerCase() : mapRole;
    if (
      mapRole &&
      userRole &&
      mapRole !== userRole &&
      !(isVerifiedOwnerCaller && ['admin', 'super_admin'].includes(userRole))
    ) {
      throw new ServerSoftDeleteError('permission-denied', 'Role mismatch between auth map and staff profile.');
    }

    const assignmentSnap = await deps.db.doc(`userRoleAssignments/${mapUserId}`).get();
    const assignmentRoleRaw = assignmentSnap.exists ? assignmentSnap.data()?.roleId : undefined;
    const assignmentRole =
      typeof assignmentRoleRaw === 'string' ? assignmentRoleRaw.trim().toLowerCase() : '';
    const userCustomRole =
      typeof userData.custom_role_id === 'string' ? userData.custom_role_id.trim().toLowerCase() : '';

    resolvedUserId = mapUserId;
    resolvedRole = isVerifiedOwnerCaller
      ? 'super_admin'
      : assignmentRole || userCustomRole || userRole || mapRole;
    resolvedName =
      (typeof userData.name === 'string' && userData.name.trim()) ||
      (typeof mapData.name === 'string' && mapData.name.trim()) ||
      tokenEmail ||
      mapUserId;
    resolvedEmail = userEmail || mapEmail || tokenEmail;
  } else if (isVerifiedOwner) {
    resolvedUserId = 'user_lucee_gmail';
    resolvedRole = 'super_admin';
    resolvedName = 'Owner Administrator';
  } else {
    throw new ServerSoftDeleteError('permission-denied', 'User is not registered in auth mapping.');
  }

  // Strictly permit super_admin, or roles authorized via RBAC roles/{roleId} (quotations:delete)
  // while preserving built-in admin & manager when no overriding role document denies it.
  if (resolvedRole !== 'super_admin') {
    let authorized = false;
    const roleSnap = resolvedRole && VALID_DOC_ID_RE.test(resolvedRole)
      ? await deps.db.doc(`roles/${resolvedRole}`).get()
      : null;

    if (roleSnap?.exists) {
      const roleData = roleSnap.data() || {};
      const isActiveRole = roleData.isActive !== false;
      const perms = (roleData.permissions || {}) as Record<string, unknown>;
      const quoteActions = Array.isArray(perms.quotations) ? perms.quotations : [];
      authorized = isActiveRole && quoteActions.includes('delete');
    } else {
      authorized = ['manager', 'admin', 'super_admin'].includes(resolvedRole);
    }

    if (!authorized) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        `Permission Denied: Role '${resolvedRole || 'unknown'}' is not authorized to soft-delete CRM quotations.`
      );
    }
  }

  // 4. Atomic Transaction: Read Quotation -> Write Recently Deleted (+ chunks) -> Write Activity Timeline -> Delete Original
  const quoteRef = deps.db.doc(`crmQuotations/${quotationId}`);
  const trashId = generateSafeId('tr');
  const activityId = generateSafeId('act');
  const trashRef = deps.db.doc(`recentlyDeleted/${trashId}`);
  const activityRef = deps.db.doc(`activityTimeline/${activityId}`);

  const now = deps.nowMs ? deps.nowMs() : Date.now();
  const expiresAt = deps.fromMillis(now + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  return deps.db.runTransaction(async (tx) => {
    const quoteSnap = await tx.get(quoteRef);
    if (!quoteSnap.exists) {
      throw new ServerSoftDeleteError('not-found', `Quotation ${quotationId} not found or already deleted.`);
    }

    const rawQuote = quoteSnap.data() || {};
    const sanitizedPayload = (sanitizeValueForSnapshot({ ...rawQuote, id: quotationId }) || {
      id: quotationId,
    }) as Record<string, unknown>;

    const jsonString = JSON.stringify(sanitizedPayload);
    const payloadBytes = Buffer.byteLength(jsonString, 'utf8');
    const isChunked = payloadBytes > TRASH_INLINE_MAX_BYTES;
    const chunks = isChunked ? splitUtf8IntoChunks(jsonString, TRASH_CHUNK_MAX_BYTES) : [];

    const customerName =
      typeof sanitizedPayload.customer_name === 'string' && sanitizedPayload.customer_name.trim()
        ? sanitizedPayload.customer_name.trim()
        : 'Customer';
    const statusLabel = typeof sanitizedPayload.status === 'string' ? sanitizedPayload.status : 'Draft';
    const totalAmt = Number(sanitizedPayload.totalAmount || 0);

    const trashDoc: Record<string, unknown> = {
      id: trashId,
      module: 'crm',
      entityType: 'crm_quotation',
      originalCollection: 'crmQuotations',
      originalId: quotationId,
      displayTitle: `Quotation ${quotationId} (${customerName})`,
      displaySubtitle: `${statusLabel} • ₹${totalAmt.toLocaleString('en-IN')}`,
      snapshotMode: isChunked ? 'chunked' : 'inline',
      ...(isChunked ? {} : { payload: sanitizedPayload }),
      payloadBytes,
      chunkCount: chunks.length,
      relatedCount: 0,
      deletedByAuthUid: auth.uid,
      deletedByUserId: resolvedUserId,
      deletedByName: resolvedName.slice(0, 120),
      deletedByEmail: resolvedEmail.slice(0, 180),
      deletedByRole: resolvedRole,
      deletedAt: deps.serverTimestamp(),
      expiresAt,
      retentionDays: TRASH_RETENTION_DAYS,
      status: 'IN_TRASH',
    };

    const activityDoc: Record<string, unknown> = {
      id: activityId,
      module: 'crm',
      action: 'DELETE',
      entityType: 'crm_quotation',
      entityId: quotationId,
      entityLabel: `Quotation ${quotationId} (${customerName})`,
      actorAuthUid: auth.uid,
      actorUserId: resolvedUserId,
      actorName: resolvedName.slice(0, 120),
      actorEmail: resolvedEmail.slice(0, 180),
      actorRole: resolvedRole,
      summary: `Moved quotation ${quotationId} (${customerName}) to Recently Deleted (verified server soft-delete)`,
      proof: {
        collection: 'crmQuotations',
        documentId: quotationId,
        trashId,
      },
      metadata: {
        status: statusLabel,
        totalAmount: totalAmt,
        payloadHash: createHash('sha256').update(jsonString).digest('hex').slice(0, 16),
      },
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    };

    tx.set(trashRef, trashDoc);

    chunks.forEach((chunkStr, idx) => {
      const chunkId = `chunk_${String(idx).padStart(4, '0')}`;
      const chunkRef = trashRef.collection('chunks').doc(chunkId);
      tx.set(chunkRef, {
        id: chunkId,
        trashId,
        chunkIndex: idx,
        totalChunks: chunks.length,
        encoding: 'utf-8-json-slice',
        data: chunkStr,
        byteLength: Buffer.byteLength(chunkStr, 'utf8'),
        createdAt: deps.serverTimestamp(),
      });
    });

    tx.set(activityRef, activityDoc);
    tx.delete(quoteRef);

    return {
      trashId,
      activityId,
      quotationId,
      snapshotMode: isChunked ? 'chunked' : 'inline',
      chunkCount: chunks.length,
      status: 'IN_TRASH',
    };
  });
}
