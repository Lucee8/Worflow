/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  QueryConstraint,
  QueryDocumentSnapshot,
  DocumentData,
  DocumentReference,
  Firestore,
  serverTimestamp,
  setDoc,
  startAfter,
  Timestamp,
  where,
  writeBatch,
  WriteBatch,
} from 'firebase/firestore';
import { db, auth, handleFirestoreError, OperationType } from './firebase';
import {
  ActivityAction,
  ActivityEvent,
  ActivityFieldChange,
  ActivityModule,
  ActivityProof,
  UserRole,
} from '../types';
import {
  AuthorizableUser,
  canViewActivityTimeline,
  getEffectiveUserRole,
  isActiveUserRecord,
  isOwnerEmail,
} from '../permissions';

export interface ActivityAuthContext {
  uid: string;
  email?: string | null;
  emailVerified?: boolean;
}

export type ActivityActorUser = AuthorizableUser & {
  id: string;
  name?: string;
  email?: string | null;
  role?: UserRole | string | null;
  auth_uid?: string;
};

export interface ResolvedActivityActor {
  authUid: string;
  userId: string;
  name: string;
  email: string;
  role: UserRole | string;
}

export type RuleBoundActivityAction = Exclude<
  ActivityAction,
  'LOGIN' | 'EXPORT' | 'LOGIN_DENIED' | 'ACCESS_DENIED'
>;

export type TelemetryActivityAction = 'LOGIN' | 'EXPORT' | 'LOGIN_DENIED' | 'ACCESS_DENIED';

export interface RuleBoundActivityParams {
  actor: ActivityActorUser;
  module: ActivityModule;
  action: RuleBoundActivityAction;
  entityType: string;
  entityId: string;
  entityLabel: string;
  summary: string;
  proof: ActivityProof;
  changes?: ActivityFieldChange[];
  metadata?: Record<string, string | number | boolean | null>;
  activityId?: string;
  firestore?: Firestore;
  authOverride?: ActivityAuthContext | null;
}

export interface ClientTelemetryActivityParams {
  actor?: ActivityActorUser | null;
  module: ActivityModule;
  action: TelemetryActivityAction;
  entityType: string;
  entityId: string;
  entityLabel: string;
  summary: string;
  metadata?: Record<string, string | number | boolean | null>;
  activityId?: string;
  firestore?: Firestore;
  authOverride?: ActivityAuthContext | null;
}

export interface ActivityTimelinePageOptions {
  actor: AuthorizableUser;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  module?: ActivityModule;
  action?: ActivityAction;
  actorUserId?: string;
  entityType?: string;
  fromIso?: string;
  toIso?: string;
  firestore?: Firestore;
}

export interface ActivityTimelinePageResult {
  items: ActivityEvent[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export const RULE_BOUND_ACTIVITY_ACTIONS: ReadonlySet<ActivityAction> = new Set<ActivityAction>([
  'CREATE',
  'UPDATE',
  'DELETE',
  'RESTORE',
  'PURGE',
  'STAGE_CHANGE',
  'STATUS_CHANGE',
  'ASSIGN',
  'PAYMENT',
  'UPLOAD',
]);

export const CLIENT_TELEMETRY_ACTIONS: ReadonlySet<ActivityAction> = new Set<ActivityAction>([
  'LOGIN',
  'EXPORT',
  'LOGIN_DENIED',
  'ACCESS_DENIED',
]);

export function generateSafeFirestoreId(prefix: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'id';
  const rand =
    typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  return `${cleanPrefix}_${Date.now()}_${rand}`;
}

export function normalizeFirestoreTimestampToIso(value: unknown, fallbackIso = ''): string {
  if (!value) return fallbackIso;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === 'object' && value !== null) {
    const maybeTs = value as { toDate?: () => Date; seconds?: number; nanoseconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      return maybeTs.toDate().toISOString();
    }
    if (typeof maybeTs.seconds === 'number') {
      return new Date(maybeTs.seconds * 1000).toISOString();
    }
  }
  return fallbackIso;
}

export function resolveActivityActor(
  actorUser: ActivityActorUser | null | undefined,
  authOverride?: ActivityAuthContext | null,
  options?: { allowInactiveForDenial?: boolean }
): ResolvedActivityActor {
  const currentAuth = authOverride !== undefined ? authOverride : auth.currentUser;
  if (!currentAuth || !currentAuth.uid) {
    throw new Error('Authentication required: Active Firebase session is missing for Activity recording.');
  }
  if (!actorUser || !actorUser.id) {
    throw new Error('Authorization required: Missing staff user profile for Activity recording.');
  }
  if (!options?.allowInactiveForDenial && !isActiveUserRecord(actorUser)) {
    throw new Error('Permission Denied: Inactive or suspended accounts cannot record operational events.');
  }

  const normalizedEmail = (actorUser.email || currentAuth.email || '').trim().toLowerCase();
  const isVerifiedOwner =
    isOwnerEmail(normalizedEmail) &&
    currentAuth.email?.trim().toLowerCase() === normalizedEmail &&
    Boolean(currentAuth.emailVerified);

  const resolvedRole = isVerifiedOwner
    ? getEffectiveUserRole({ ...actorUser, email: normalizedEmail })
    : String(actorUser.role || 'carpenter');

  return {
    authUid: currentAuth.uid,
    userId: actorUser.id,
    name: String(actorUser.name || normalizedEmail || actorUser.id).slice(0, 120),
    email: normalizedEmail.slice(0, 180),
    role: String(resolvedRole).slice(0, 40),
  };
}

function sanitizeChanges(changes?: ActivityFieldChange[]): ActivityFieldChange[] | undefined {
  if (!Array.isArray(changes) || changes.length === 0) return undefined;
  return changes.slice(0, 30).map((c) => ({
    field: String(c.field || '').slice(0, 100),
    ...(c.from !== undefined ? { from: c.from ?? null } : {}),
    ...(c.to !== undefined ? { to: c.to ?? null } : {}),
  }));
}

function sanitizeMetadata(
  metadata?: Record<string, string | number | boolean | null>
): Record<string, string | number | boolean | null> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const entries = Object.entries(metadata)
    .filter(([, val]) => val !== undefined)
    .slice(0, 20);
  if (entries.length === 0) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of entries) {
    out[key] = typeof val === 'string' ? val.slice(0, 500) : val;
  }
  return out;
}

function sanitizeProof(proof: ActivityProof): ActivityProof {
  if (!proof || !proof.collection || !proof.documentId) {
    throw new Error('RULE_BOUND_MUTATION events require a valid proof (collection + documentId).');
  }
  const cleanProof: ActivityProof = {
    collection: proof.collection,
    documentId: proof.documentId,
  };
  if (proof.parentId) {
    cleanProof.parentId = proof.parentId;
  }
  if (proof.trashId) {
    cleanProof.trashId = proof.trashId;
  }
  return cleanProof;
}

/**
 * Builds a rule-bound Activity Timeline write payload for attachment to the caller's atomic writeBatch.
 * Always sets `source: 'web_client'` and `verificationStatus: 'RULE_BOUND_MUTATION'`.
 */
export function buildRuleBoundActivityWrite(params: RuleBoundActivityParams): {
  id: string;
  ref: DocumentReference<DocumentData>;
  data: Record<string, unknown>;
} {
  if (!RULE_BOUND_ACTIVITY_ACTIONS.has(params.action)) {
    throw new Error(`Invalid RULE_BOUND_MUTATION action: ${params.action}`);
  }
  const firestore = params.firestore ?? db;
  const actor = resolveActivityActor(params.actor, params.authOverride);
  const id = params.activityId || generateSafeFirestoreId('act');
  const cleanProof = sanitizeProof(params.proof);
  const cleanChanges = sanitizeChanges(params.changes);
  const cleanMetadata = sanitizeMetadata(params.metadata);

  const data: Record<string, unknown> = {
    id,
    module: params.module,
    action: params.action,
    entityType: String(params.entityType).slice(0, 64),
    entityId: String(params.entityId).slice(0, 256),
    entityLabel: String(params.entityLabel || params.entityId).slice(0, 240),
    actorAuthUid: actor.authUid,
    actorUserId: actor.userId,
    actorName: actor.name,
    actorEmail: actor.email,
    actorRole: actor.role,
    summary: String(params.summary || `${params.action} ${params.entityLabel}`).slice(0, 500),
    proof: cleanProof,
    verificationStatus: 'RULE_BOUND_MUTATION',
    source: 'web_client',
    createdAt: serverTimestamp(),
  };

  if (cleanChanges && cleanChanges.length > 0) {
    data.changes = cleanChanges;
  }
  if (cleanMetadata) {
    data.metadata = cleanMetadata;
  }

  return {
    id,
    ref: doc(firestore, 'activityTimeline', id),
    data,
  };
}

/**
 * Attaches a RULE_BOUND_MUTATION ActivityEvent into an existing Firestore WriteBatch.
 */
export function attachRuleBoundActivityToBatch(
  batch: WriteBatch,
  params: RuleBoundActivityParams
): string {
  const entry = buildRuleBoundActivityWrite(params);
  batch.set(entry.ref, entry.data);
  return entry.id;
}

/**
 * Executes a caller-populated batch mutation together with an atomic RULE_BOUND_MUTATION ActivityEvent.
 */
export async function commitMutationWithActivity(
  populateBatch: (batch: WriteBatch) => void,
  activityParams: RuleBoundActivityParams
): Promise<string> {
  const firestore = activityParams.firestore ?? db;
  const batch = writeBatch(firestore);
  populateBatch(batch);
  const activityId = attachRuleBoundActivityToBatch(batch, activityParams);
  try {
    await batch.commit();
    return activityId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `activityTimeline/${activityId}`);
    throw error;
  }
}

/**
 * Records non-mutating telemetry events (`LOGIN`, `EXPORT`, `LOGIN_DENIED`, `ACCESS_DENIED`).
 * Never emits `SERVER_VERIFIED` or `server_trusted`.
 */
export async function recordClientTelemetryActivity(
  params: ClientTelemetryActivityParams
): Promise<string | null> {
  if (!CLIENT_TELEMETRY_ACTIONS.has(params.action)) {
    throw new Error(`Action ${params.action} cannot be recorded as CLIENT_TELEMETRY.`);
  }
  const firestore = params.firestore ?? db;
  const currentAuth = params.authOverride !== undefined ? params.authOverride : auth.currentUser;
  if (!currentAuth || !currentAuth.uid) {
    // Unauthenticated pre-auth events cannot write to /activityTimeline under security rules.
    return null;
  }

  const isDenial = params.action === 'LOGIN_DENIED' || params.action === 'ACCESS_DENIED';
  let actor: ResolvedActivityActor;
  if (params.actor && params.actor.id) {
    actor = resolveActivityActor(params.actor, currentAuth, { allowInactiveForDenial: isDenial });
  } else if (isDenial) {
    const emailLower = (currentAuth.email || '').trim().toLowerCase();
    actor = {
      authUid: currentAuth.uid,
      userId: currentAuth.uid,
      name: emailLower || 'Unmapped Account',
      email: emailLower,
      role: 'unknown',
    };
  } else {
    throw new Error('Active staff actor profile required to record telemetry activity.');
  }

  const id = params.activityId || generateSafeFirestoreId('act');
  const cleanMetadata = sanitizeMetadata(params.metadata);
  const docData: Record<string, unknown> = {
    id,
    module: params.module,
    action: params.action,
    entityType: String(params.entityType).slice(0, 64),
    entityId: String(params.entityId).slice(0, 256),
    entityLabel: String(params.entityLabel || params.entityId).slice(0, 240),
    actorAuthUid: actor.authUid,
    actorUserId: actor.userId,
    actorName: actor.name,
    actorEmail: actor.email,
    actorRole: actor.role,
    summary: String(params.summary).slice(0, 500),
    verificationStatus: 'CLIENT_TELEMETRY',
    source: 'web_client',
    createdAt: serverTimestamp(),
  };

  if (cleanMetadata) {
    docData.metadata = cleanMetadata;
  }

  const ref = doc(firestore, 'activityTimeline', id);
  try {
    await setDoc(ref, docData);
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `activityTimeline/${id}`);
    throw error;
  }
}

function normalizeActivityDoc(docSnap: QueryDocumentSnapshot<DocumentData>): ActivityEvent {
  const raw = docSnap.data();
  return {
    id: String(raw.id || docSnap.id),
    module: raw.module as ActivityModule,
    action: raw.action as ActivityAction,
    entityType: String(raw.entityType || ''),
    entityId: String(raw.entityId || ''),
    entityLabel: String(raw.entityLabel || ''),
    actorAuthUid: String(raw.actorAuthUid || ''),
    actorUserId: String(raw.actorUserId || ''),
    actorName: String(raw.actorName || ''),
    actorEmail: String(raw.actorEmail || ''),
    actorRole: String(raw.actorRole || ''),
    summary: String(raw.summary || ''),
    ...(Array.isArray(raw.changes) ? { changes: raw.changes as ActivityFieldChange[] } : {}),
    ...(raw.metadata && typeof raw.metadata === 'object'
      ? { metadata: raw.metadata as Record<string, string | number | boolean | null> }
      : {}),
    ...(raw.proof && typeof raw.proof === 'object' ? { proof: raw.proof as ActivityProof } : {}),
    verificationStatus: raw.verificationStatus as ActivityEvent['verificationStatus'],
    source: raw.source === 'server_trusted' ? 'server_trusted' : 'web_client',
    createdAt: normalizeFirestoreTimestampToIso(raw.createdAt),
  };
}

function matchesActivityFilters(item: ActivityEvent, options: ActivityTimelinePageOptions): boolean {
  if (options.module && item.module !== options.module) return false;
  if (options.action && item.action !== options.action) return false;
  if (options.actorUserId && item.actorUserId !== options.actorUserId) return false;
  if (options.entityType && item.entityType !== options.entityType) return false;
  if (options.fromIso && item.createdAt && item.createdAt < options.fromIso) return false;
  if (options.toIso && item.createdAt && item.createdAt > options.toIso) return false;
  return true;
}

/**
 * Bounded cursor-paginated reader for `/activityTimeline`.
 * Strictly gated to Admin, Super Admin, and verified Owner. Never uses unbounded `onSnapshot`.
 */
export async function fetchActivityTimelinePage(
  options: ActivityTimelinePageOptions
): Promise<ActivityTimelinePageResult> {
  if (!canViewActivityTimeline(options.actor)) {
    throw new Error('Permission Denied: Only Admin and Super Admin can access the Activity Timeline.');
  }

  const firestore = options.firestore ?? db;
  const pageSize = Math.min(Math.max(1, Math.floor(options.pageSize ?? 50)), 100);
  const colRef = collection(firestore, 'activityTimeline');

  const constraints: QueryConstraint[] = [];
  if (options.module) constraints.push(where('module', '==', options.module));
  if (options.action) constraints.push(where('action', '==', options.action));
  if (options.actorUserId) constraints.push(where('actorUserId', '==', options.actorUserId));
  if (options.entityType) constraints.push(where('entityType', '==', options.entityType));
  constraints.push(orderBy('createdAt', 'desc'));
  if (options.cursor) constraints.push(startAfter(options.cursor));
  constraints.push(limit(pageSize + 1));

  try {
    const snap = await getDocs(query(colRef, ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const items = pageDocs
      .map(normalizeActivityDoc)
      .filter((item) => matchesActivityFilters(item, options));
    return {
      items,
      nextCursor: pageDocs.length > 0 && hasMore ? pageDocs[pageDocs.length - 1] : null,
      hasMore,
    };
  } catch (error) {
    const errCode = (error as { code?: string })?.code || '';
    const errMsg = error instanceof Error ? error.message : String(error);
    // Graceful fallback if composite index for combined filter + orderBy is not yet deployed in production
    if (errCode === 'failed-precondition' || errMsg.toLowerCase().includes('index')) {
      const fallbackConstraints: QueryConstraint[] = [orderBy('createdAt', 'desc')];
      if (options.cursor) fallbackConstraints.push(startAfter(options.cursor));
      fallbackConstraints.push(limit(pageSize + 1));
      const snap = await getDocs(query(colRef, ...fallbackConstraints));
      const hasMore = snap.docs.length > pageSize;
      const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
      const items = pageDocs
        .map(normalizeActivityDoc)
        .filter((item) => matchesActivityFilters(item, options));
      return {
        items,
        nextCursor: pageDocs.length > 0 && hasMore ? pageDocs[pageDocs.length - 1] : null,
        hasMore,
      };
    }
    handleFirestoreError(error, OperationType.LIST, 'activityTimeline');
    throw error;
  }
}
