/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  doc,
  DocumentData,
  Firestore,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  QueryConstraint,
  QueryDocumentSnapshot,
  serverTimestamp,
  startAfter,
  Timestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  RecentlyDeletedItem,
  TRASH_CHUNK_MAX_BYTES,
  TRASH_INLINE_MAX_BYTES,
  TRASH_RETENTION_DAYS,
  TrashDependencyCheck,
  TrashEntityType,
  TrashModule,
  TrashPayloadChunk,
  TrashRelatedRecord,
  TrashRelatedRef,
  TrashStatus,
  UserRole,
} from '../types';
import {
  AuthorizableUser,
  canMoveModuleRecordToTrash,
  canRestoreRecentlyDeleted,
  canViewRecentlyDeleted,
} from '../permissions';
import {
  ActivityActorUser,
  ActivityAuthContext,
  attachRuleBoundActivityToBatch,
  generateSafeFirestoreId,
  normalizeFirestoreTimestampToIso,
  resolveActivityActor,
} from './activityService';
import { sha256Hex } from '../components/cncHelpers';
import { flagLinkedHardwareJobsForOrderEventTransaction } from './hardwareService';
import { normalizeLoginId } from './loginIdUtils';

export const TRASH_COLLECTION_MAP: Record<string, string> = {
  'orders:order': 'orders',
  'customers:customer': 'customers',
  'crm:crm_customer': 'crmCustomers',
  'crm:crm_quotation': 'crmQuotations',
  'crm:crm_followup': 'crmFollowUps',
  'crm:crm_payment': 'crmPayments',
  'crm:crm_note': 'crmNotes',
  'crm:crm_attachment': 'crmAttachments',
  'cnc_workshop:cnc_job': 'cncJobs',
  'cnc_workshop:cnc_tool': 'cncTools',
  'wood_management:wood_request': 'woodRequests',
  'mrp:mrp_hardware': 'mrp_hardware',
  'mrp:mrp_wood': 'mrp_wood',
  'mrp:mrp_bom': 'mrp_project_boms',
  'users:user': 'users',
};

export interface DiscoveredRelatedRecord {
  entityType: TrashEntityType | string;
  originalCollection: string;
  originalId: string;
  payload: Record<string, unknown>;
  displayLabel?: string;
}

export interface ArchivalDependencyReport {
  originalCollection: string;
  sourceExists: boolean;
  sourcePayload: Record<string, unknown> | null;
  relatedRecords: DiscoveredRelatedRecord[];
  storagePaths: string[];
  activeReferenceWarnings: string[];
}

export interface MoveToTrashParams {
  actor: ActivityActorUser;
  module: TrashModule;
  entityType: TrashEntityType;
  originalId: string;
  parentId?: string;
  displayTitle?: string;
  displaySubtitle?: string;
  batchId?: string;
  parentTrashId?: string;
  trashId?: string;
  skipRelatedCascade?: boolean;
  /** Optional explicit snapshot only for local-only woodRequests fallback */
  fallbackPayload?: Record<string, unknown>;
  firestore?: Firestore;
  authOverride?: ActivityAuthContext | null;
}

export interface MoveToTrashResult {
  trashId: string;
  activityId: string;
  originalCollection: string;
  originalId: string;
  snapshotMode: 'inline' | 'chunked';
  payloadBytes: number;
  chunkCount: number;
  relatedCount: number;
  storagePaths: string[];
  deletedPayload: Record<string, unknown>;
  relatedRecords: DiscoveredRelatedRecord[];
}

export interface RestoreFromTrashParams {
  actor: AuthorizableUser & { id: string; name?: string; email?: string | null; role?: UserRole | string | null };
  trashId: string;
  conflictStrategy?: 'fail' | 'new_id';
  newTargetId?: string;
  allowMissingSoftLinks?: boolean;
  firestore?: Firestore;
  authOverride?: ActivityAuthContext | null;
}

export interface RestoreFromTrashResult {
  trashId: string;
  activityId: string;
  originalCollection: string;
  originalId: string;
  restoreTargetId: string;
  wasRemapped: boolean;
  restoredPayload: Record<string, unknown>;
  restoredRelatedCount: number;
  preservedStoragePaths: string[];
}

export interface TrashPageOptions {
  actor: AuthorizableUser;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  status?: TrashStatus;
  module?: TrashModule;
  entityType?: TrashEntityType;
  firestore?: Firestore;
}

export interface TrashPageResult {
  items: RecentlyDeletedItem[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export interface TrashItemDetails {
  item: RecentlyDeletedItem;
  reconstructedPayload: Record<string, unknown>;
  chunks: TrashPayloadChunk[];
  related: TrashRelatedRecord[];
}

export interface StorageReferenceCheckResult {
  safeToDelete: string[];
  referencedPaths: Array<{
    storagePath: string;
    referencedBy: Array<{
      location: 'cncJobs' | 'cncProgramFiles' | 'recentlyDeleted' | 'crmAttachments';
      documentPath: string;
    }>;
  }>;
}

export class TrashCollisionError extends Error {
  public readonly dependencyCheck: TrashDependencyCheck;
  constructor(message: string, dependencyCheck: TrashDependencyCheck) {
    super(message);
    this.name = 'TrashCollisionError';
    this.dependencyCheck = dependencyCheck;
  }
}

export class TrashDependencyError extends Error {
  public readonly dependencyCheck: TrashDependencyCheck;
  constructor(message: string, dependencyCheck: TrashDependencyCheck) {
    super(message);
    this.name = 'TrashDependencyError';
    this.dependencyCheck = dependencyCheck;
  }
}

export function resolveTrashOriginalCollection(
  module: TrashModule,
  entityType: TrashEntityType,
  parentId?: string
): string {
  if (module === 'cnc_workshop' && entityType === 'cnc_program_file') {
    if (!parentId || !parentId.trim()) {
      throw new Error('parentId (CNC Job ID) is required when archiving or restoring cnc_program_file.');
    }
    return `cncJobs/${parentId.trim()}/programFiles`;
  }
  const mapped = TRASH_COLLECTION_MAP[`${module}:${entityType}`];
  if (!mapped) {
    throw new Error(`Unsupported Trash target mapping: ${module}:${entityType}`);
  }
  return mapped;
}

function resolveActivityProofCollection(
  entityType: TrashEntityType,
  originalCollection: string
): string {
  if (entityType === 'cnc_program_file') {
    return 'cncProgramFiles';
  }
  return originalCollection;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Strips `undefined` recursively and converts Dates/Timestamps cleanly into JSON-safe values
 * for snapshot serialization while keeping nested objects/arrays intact.
 */
export function sanitizeSnapshotObject(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === 'object' && value !== null) {
    const maybeTs = value as { toDate?: () => Date };
    if (typeof maybeTs.toDate === 'function') {
      return maybeTs.toDate().toISOString();
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeSnapshotObject(item))
      .filter((item) => item !== undefined);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const sanitized = sanitizeSnapshotObject(v);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out;
  }
  return value;
}

const utf8Encoder = new TextEncoder();

export function getUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Splits a UTF-8 JSON string into slices whose UTF-8 byte length (and character count)
 * never exceeds `maxChunkBytes` without ever breaking UTF-16 surrogate pairs.
 */
export function splitUtf8JsonIntoChunks(
  jsonText: string,
  maxChunkBytes: number = TRASH_CHUNK_MAX_BYTES
): Array<{ data: string; byteLength: number }> {
  if (!jsonText) {
    return [{ data: '{}', byteLength: 2 }];
  }
  if (maxChunkBytes < 1024) {
    throw new Error('Chunk max byte size must be at least 1024 bytes.');
  }

  const chunks: Array<{ data: string; byteLength: number }> = [];
  let startIdx = 0;
  let currentBytes = 0;
  let i = 0;

  while (i < jsonText.length) {
    const cp = jsonText.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const charUtf8Bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;

    if (currentBytes + charUtf8Bytes > maxChunkBytes && i > startIdx) {
      const slice = jsonText.slice(startIdx, i);
      chunks.push({ data: slice, byteLength: currentBytes });
      startIdx = i;
      currentBytes = 0;
    }

    currentBytes += charUtf8Bytes;
    i += charLen;
  }

  if (startIdx < jsonText.length) {
    const slice = jsonText.slice(startIdx);
    chunks.push({ data: slice, byteLength: currentBytes });
  }

  return chunks;
}

/**
 * Reassembles an inline or chunked Trash payload byte-for-byte.
 */
export function reconstructTrashPayload(
  item: Pick<RecentlyDeletedItem, 'id' | 'snapshotMode' | 'payload' | 'chunkCount'>,
  chunks: TrashPayloadChunk[]
): Record<string, unknown> {
  if (item.snapshotMode === 'inline') {
    if (!item.payload || typeof item.payload !== 'object') {
      throw new Error(`Trash item ${item.id} is marked inline but has no payload.`);
    }
    return item.payload as Record<string, unknown>;
  }

  const expected = item.chunkCount || 0;
  if (expected < 1) {
    throw new Error(`Trash item ${item.id} is marked chunked with invalid chunkCount (${expected}).`);
  }

  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  if (sorted.length !== expected) {
    throw new Error(
      `Trash item ${item.id} is incomplete: expected ${expected} chunks, found ${sorted.length}.`
    );
  }

  for (let idx = 0; idx < expected; idx++) {
    if (sorted[idx].chunkIndex !== idx) {
      throw new Error(`Trash item ${item.id} chunk sequence gap at index ${idx}.`);
    }
  }

  const fullJson = sorted.map((c) => c.data).join('');
  const parsed = JSON.parse(fullJson) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Trash item ${item.id} reconstructed payload is not an object.`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Extracts normalized Firebase Storage object paths from CNC jobs, CNC program files,
 * and CRM attachments without touching Storage objects.
 */
export function extractStoragePathFromUrlOrPath(raw?: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return trimmed.slice(0, 512);
  }

  if (trimmed.includes('firebasestorage.googleapis.com')) {
    const match = trimmed.match(/\/o\/([^?]+)/);
    if (match && match[1]) {
      try {
        return decodeURIComponent(match[1]).slice(0, 512);
      } catch {
        return match[1].slice(0, 512);
      }
    }
  }
  return null;
}

export function collectStoragePaths(
  payload: Record<string, unknown>,
  relatedRecords: DiscoveredRelatedRecord[] = []
): string[] {
  const paths = new Set<string>();
  const addCandidate = (candidate: unknown) => {
    const extracted = extractStoragePathFromUrlOrPath(candidate);
    if (extracted) {
      paths.add(extracted);
    }
  };

  addCandidate(payload.storagePath);
  addCandidate(payload.fileUrl);
  addCandidate(payload.design_file_url);
  if (typeof payload.url === 'string' && payload.url.includes('firebasestorage.googleapis.com')) {
    addCandidate(payload.url);
  }

  for (const rel of relatedRecords) {
    addCandidate(rel.payload.storagePath);
    addCandidate(rel.payload.fileUrl);
    addCandidate(rel.payload.design_file_url);
  }

  return Array.from(paths).slice(0, 50);
}

/**
 * Discovers cascaded child records and active references prior to Trash archival.
 * Does NOT mutate any documents or delete any Storage binaries.
 */
export async function inspectArchivalDependencies(params: {
  module: TrashModule;
  entityType: TrashEntityType;
  originalId: string;
  parentId?: string;
  firestore?: Firestore;
}): Promise<ArchivalDependencyReport> {
  const firestore = params.firestore ?? db;
  const originalCollection = resolveTrashOriginalCollection(
    params.module,
    params.entityType,
    params.parentId
  );

  let sourceExists = false;
  let sourcePayload: Record<string, unknown> | null = null;
  const relatedRecords: DiscoveredRelatedRecord[] = [];
  const activeReferenceWarnings: string[] = [];

  if (originalCollection !== 'woodRequests') {
    const sourceSnap = await getDoc(doc(firestore, originalCollection, params.originalId));
    if (sourceSnap.exists()) {
      sourceExists = true;
      sourcePayload = sanitizeSnapshotObject({
        ...sourceSnap.data(),
        id: sourceSnap.id,
      }) as Record<string, unknown>;
    }
  }

  if (params.entityType === 'order') {
    const [logsSnap, paySnap] = await Promise.all([
      getDocs(query(collection(firestore, 'statusLogs'), where('order_id', '==', params.originalId))),
      getDocs(query(collection(firestore, 'payments'), where('order_id', '==', params.originalId))),
    ]);
    logsSnap.forEach((d) => {
      const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
      relatedRecords.push({
        entityType: 'status_log',
        originalCollection: 'statusLogs',
        originalId: d.id,
        payload: data,
        displayLabel: `Stage Log: ${String(data.stage || d.id)}`,
      });
    });
    paySnap.forEach((d) => {
      const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
      relatedRecords.push({
        entityType: 'payment',
        originalCollection: 'payments',
        originalId: d.id,
        payload: data,
        displayLabel: `Payment: ₹${String(data.advance_paid ?? data.total_amount ?? 0)}`,
      });
    });
  } else if (params.entityType === 'cnc_job') {
    const filesSnap = await getDocs(collection(firestore, 'cncJobs', params.originalId, 'programFiles'));
    filesSnap.forEach((d) => {
      const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
      relatedRecords.push({
        entityType: 'cnc_program_file',
        originalCollection: `cncJobs/${params.originalId}/programFiles`,
        originalId: d.id,
        payload: data,
        displayLabel: String(data.fileName || d.id),
      });
    });
  } else if (params.entityType === 'user' && sourcePayload) {
    const email = typeof sourcePayload.email === 'string' ? sourcePayload.email.trim().toLowerCase() : '';
    const linkedAuthUid = typeof sourcePayload.auth_uid === 'string' ? sourcePayload.auth_uid.trim() : '';
    const loginIdNormalized = normalizeLoginId(sourcePayload.login_id_normalized || sourcePayload.login_id);

    if (loginIdNormalized) {
      try {
        const loginIdHash = await sha256Hex(loginIdNormalized);
        const loginIdSnap = await getDoc(doc(firestore, 'userLoginIds', loginIdHash));
        if (loginIdSnap.exists()) {
          const data = sanitizeSnapshotObject(loginIdSnap.data()) as Record<string, unknown>;
          relatedRecords.push({
            entityType: 'user_login_id',
            originalCollection: 'userLoginIds',
            originalId: loginIdSnap.id,
            payload: data,
            displayLabel: `Login ID (${loginIdNormalized})`,
          });
        }
      } catch {
        // Non-fatal if userLoginIds doc absent or inaccessible
      }
    }

    if (email && !email.endsWith('@example.com')) {
      try {
        const inviteId = await sha256Hex(email);
        const inviteSnap = await getDoc(doc(firestore, 'operatorInvites', inviteId));
        if (inviteSnap.exists()) {
          const data = sanitizeSnapshotObject(inviteSnap.data()) as Record<string, unknown>;
          relatedRecords.push({
            entityType: 'operator_invite',
            originalCollection: 'operatorInvites',
            originalId: inviteSnap.id,
            payload: data,
            displayLabel: `Invite (${email})`,
          });
        }
      } catch {
        // Non-fatal if invite doc absent or inaccessible
      }
    }

    if (linkedAuthUid) {
      try {
        const mapSnap = await getDoc(doc(firestore, 'userAuthMap', linkedAuthUid));
        if (mapSnap.exists()) {
          const data = sanitizeSnapshotObject(mapSnap.data()) as Record<string, unknown>;
          relatedRecords.push({
            entityType: 'user_auth_map',
            originalCollection: 'userAuthMap',
            originalId: mapSnap.id,
            payload: data,
            displayLabel: `Auth Map (${linkedAuthUid})`,
          });
        }
      } catch {
        // Non-fatal
      }
    }
  } else if (params.entityType === 'crm_customer' || params.entityType === 'customer') {
    const [followSnap, paySnap, noteSnap, attachSnap, ordSnap, quoteSnap] = await Promise.all([
      getDocs(query(collection(firestore, 'crmFollowUps'), where('customer_id', '==', params.originalId))),
      getDocs(query(collection(firestore, 'crmPayments'), where('customer_id', '==', params.originalId))),
      getDocs(query(collection(firestore, 'crmNotes'), where('customer_id', '==', params.originalId))),
      getDocs(query(collection(firestore, 'crmAttachments'), where('customer_id', '==', params.originalId))),
      getDocs(query(collection(firestore, 'orders'), where('customer_id', '==', params.originalId), limit(5))),
      getDocs(query(collection(firestore, 'crmQuotations'), where('customer_id', '==', params.originalId), limit(5))),
    ]);

    if (params.entityType === 'crm_customer') {
      followSnap.forEach((d) => {
        const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'crm_followup',
          originalCollection: 'crmFollowUps',
          originalId: d.id,
          payload: data,
          displayLabel: String(data.reminder || d.id),
        });
      });
      paySnap.forEach((d) => {
        const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'crm_payment',
          originalCollection: 'crmPayments',
          originalId: d.id,
          payload: data,
          displayLabel: `CRM Payment: ₹${String(data.advance_paid ?? 0)}`,
        });
      });
      noteSnap.forEach((d) => {
        const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'crm_note',
          originalCollection: 'crmNotes',
          originalId: d.id,
          payload: data,
          displayLabel: `Note by ${String(data.author || 'Staff')}`,
        });
      });
      attachSnap.forEach((d) => {
        const data = sanitizeSnapshotObject({ ...d.data(), id: d.id }) as Record<string, unknown>;
        relatedRecords.push({
          entityType: 'crm_attachment',
          originalCollection: 'crmAttachments',
          originalId: d.id,
          payload: data,
          displayLabel: String(data.fileName || d.id),
        });
      });
    }

    if (!ordSnap.empty) {
      activeReferenceWarnings.push(`${ordSnap.size}+ production order(s) reference customer ${params.originalId}.`);
    }
    if (!quoteSnap.empty) {
      activeReferenceWarnings.push(`${quoteSnap.size}+ CRM quotation(s) reference customer ${params.originalId}.`);
    }
  }

  const storagePaths = sourcePayload
    ? collectStoragePaths(sourcePayload, relatedRecords)
    : [];

  return {
    originalCollection,
    sourceExists,
    sourcePayload,
    relatedRecords,
    storagePaths,
    activeReferenceWarnings,
  };
}

function buildDefaultDisplayMeta(
  entityType: TrashEntityType,
  originalId: string,
  payload: Record<string, unknown>
): { displayTitle: string; displaySubtitle?: string } {
  switch (entityType) {
    case 'order':
      return {
        displayTitle: `Order ${String(payload.article_no || originalId)}`,
        displaySubtitle: [payload.category, payload.sub_category].filter(Boolean).join(' • ') || undefined,
      };
    case 'customer':
    case 'crm_customer':
      return {
        displayTitle: String(payload.name || `Customer ${originalId}`),
        displaySubtitle: typeof payload.phone === 'string' && payload.phone ? payload.phone : undefined,
      };
    case 'crm_quotation':
      return {
        displayTitle: `Quotation ${originalId}`,
        displaySubtitle: [payload.customer_name, payload.status].filter(Boolean).join(' • ') || undefined,
      };
    case 'crm_followup':
      return {
        displayTitle: String(payload.reminder || `Follow-up ${originalId}`),
        displaySubtitle: [payload.customer_name, payload.date].filter(Boolean).join(' • ') || undefined,
      };
    case 'crm_payment':
      return {
        displayTitle: `CRM Payment ${originalId}`,
        displaySubtitle: `₹${String(payload.advance_paid ?? payload.total_amount ?? 0)}`,
      };
    case 'crm_note':
      return {
        displayTitle: `CRM Note (${String(payload.author || originalId)})`,
        displaySubtitle: typeof payload.note === 'string' ? payload.note.slice(0, 120) : undefined,
      };
    case 'crm_attachment':
      return {
        displayTitle: String(payload.fileName || `Attachment ${originalId}`),
        displaySubtitle: typeof payload.fileCategory === 'string' ? payload.fileCategory : undefined,
      };
    case 'cnc_job':
      return {
        displayTitle: `CNC Job ${String(payload.job_number || payload.article_no || originalId)}`,
        displaySubtitle: [payload.product_name, payload.job_type].filter(Boolean).join(' • ') || undefined,
      };
    case 'cnc_program_file':
      return {
        displayTitle: String(payload.fileName || `Program File ${originalId}`),
        displaySubtitle: `v${String(payload.version || 1)} (${String(payload.extension || '.nc')})`,
      };
    case 'cnc_tool':
      return {
        displayTitle: String(payload.name || `CNC Tool ${originalId}`),
        displaySubtitle: typeof payload.tool_code === 'string' ? payload.tool_code : undefined,
      };
    case 'user':
      return {
        displayTitle: String(payload.name || `User ${originalId}`),
        displaySubtitle: [payload.email, payload.role].filter(Boolean).join(' • ') || undefined,
      };
    default:
      return {
        displayTitle: `${entityType} ${originalId}`,
      };
  }
}

/**
 * Atomically deletes the live record (and its cascaded child documents), archives a full
 * 30-day Trash snapshot (inline <= 650 KB or UTF-8 JSON chunked > 650 KB), preserves
 * Firebase Storage paths untouched, and writes a RULE_BOUND_MUTATION DELETE event.
 */
export async function moveToTrash(params: MoveToTrashParams): Promise<MoveToTrashResult> {
  const firestore = params.firestore ?? db;
  const actor = resolveActivityActor(params.actor, params.authOverride);

  if (!canMoveModuleRecordToTrash(params.actor, params.module, params.entityType)) {
    throw new Error(
      `Permission Denied: Role '${actor.role}' is not authorized to move ${params.module}/${params.entityType} records to Trash.`
    );
  }

  const originalCollection = resolveTrashOriginalCollection(
    params.module,
    params.entityType,
    params.parentId
  );

  // Additional operator ownership check aligned with Firestore rules
  if (
    params.entityType === 'cnc_program_file' &&
    params.parentId &&
    (actor.role === 'cnc_operator' || actor.role === 'operator')
  ) {
    const parentJobSnap = await getDoc(doc(firestore, 'cncJobs', params.parentId));
    if (!parentJobSnap.exists() || parentJobSnap.data().operator_id !== actor.userId) {
      throw new Error(
        `Permission Denied: CNC Operators can only delete program files on CNC jobs assigned to them.`
      );
    }
  }

  const deps = await inspectArchivalDependencies({
    module: params.module,
    entityType: params.entityType,
    originalId: params.originalId,
    parentId: params.parentId,
    firestore,
  });

  const sourcePayload =
    deps.sourcePayload ?? (originalCollection === 'woodRequests' ? params.fallbackPayload ?? null : null);

  if (!sourcePayload) {
    throw new Error(`Record not found in ${originalCollection}/${params.originalId}.`);
  }

  const relatedRecords = params.skipRelatedCascade ? [] : deps.relatedRecords;
  const storagePaths = collectStoragePaths(sourcePayload, relatedRecords);
  const serialized = JSON.stringify(sourcePayload);
  const payloadBytes = getUtf8ByteLength(serialized);
  const isChunked = payloadBytes > TRASH_INLINE_MAX_BYTES;
  const chunks = isChunked ? splitUtf8JsonIntoChunks(serialized, TRASH_CHUNK_MAX_BYTES) : [];

  if (chunks.length > 200) {
    throw new Error(`Payload exceeds maximum supported Trash chunk count (${chunks.length} > 200).`);
  }

  // Firestore single WriteBatch hard cap is 500 operations.
  // Ops = 1 (delete source) + 1 (trash doc) + chunks.length + (relatedRecords.length * 2) + 1 (activity)
  const totalBatchOps = 3 + chunks.length + relatedRecords.length * 2;
  if (totalBatchOps > 490) {
    throw new Error(
      `Atomic archival batch exceeds Firestore 500-op limit (${totalBatchOps} operations). Archive child items incrementally first.`
    );
  }

  const trashId = params.trashId || generateSafeFirestoreId('tr');
  const defaults = buildDefaultDisplayMeta(params.entityType, params.originalId, sourcePayload);
  const displayTitle = (params.displayTitle || defaults.displayTitle).slice(0, 240);
  const displaySubtitle = (params.displaySubtitle ?? defaults.displaySubtitle)?.slice(0, 320);

  const expiresAtTs = Timestamp.fromMillis(
    Date.now() + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
  );

  const relatedRefs: TrashRelatedRef[] = relatedRecords.slice(0, 50).map((r) => ({
    id: r.originalId,
    collection: r.originalCollection,
    entityType: r.entityType,
    ...(r.displayLabel ? { displayLabel: r.displayLabel.slice(0, 120) } : {}),
  }));

  const trashDocData: Record<string, unknown> = {
    id: trashId,
    module: params.module,
    entityType: params.entityType,
    originalCollection,
    originalId: params.originalId,
    ...(params.parentId ? { parentId: params.parentId } : {}),
    displayTitle,
    ...(displaySubtitle ? { displaySubtitle } : {}),
    snapshotMode: isChunked ? 'chunked' : 'inline',
    ...(!isChunked ? { payload: sourcePayload } : {}),
    payloadBytes,
    chunkCount: isChunked ? chunks.length : 0,
    relatedCount: relatedRecords.length,
    ...(relatedRefs.length > 0 ? { relatedRefs } : {}),
    ...(storagePaths.length > 0 ? { storagePaths } : {}),
    ...(params.parentTrashId ? { parentTrashId: params.parentTrashId } : {}),
    ...(params.batchId ? { batchId: params.batchId } : {}),
    deletedByAuthUid: actor.authUid,
    deletedByUserId: actor.userId,
    deletedByName: actor.name,
    deletedByEmail: actor.email,
    deletedByRole: actor.role,
    deletedAt: serverTimestamp(),
    expiresAt: expiresAtTs,
    retentionDays: TRASH_RETENTION_DAYS,
    status: 'IN_TRASH',
  };

  const batch = writeBatch(firestore);

  // 1. Delete live source doc (except local-only woodRequests if nonexistent remotely)
  if (deps.sourceExists) {
    batch.delete(doc(firestore, originalCollection, params.originalId));
  }

  // 2. Write parent Trash envelope
  batch.set(doc(firestore, 'recentlyDeleted', trashId), trashDocData);

  // 3. Write UTF-8 JSON chunks when payload > 650 KB
  chunks.forEach((chunk, index) => {
    const chunkId = `chunk_${index}`;
    batch.set(doc(firestore, 'recentlyDeleted', trashId, 'chunks', chunkId), {
      id: chunkId,
      trashId,
      chunkIndex: index,
      totalChunks: chunks.length,
      encoding: 'utf-8-json-slice',
      data: chunk.data,
      byteLength: chunk.byteLength,
      createdAt: serverTimestamp(),
    });
  });

  // 4. Write & delete cascaded child records atomically
  relatedRecords.forEach((rel, idx) => {
    const relDocId = `rel_${idx}_${rel.originalId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
    const relBytes = getUtf8ByteLength(JSON.stringify(rel.payload));
    batch.set(doc(firestore, 'recentlyDeleted', trashId, 'related', relDocId), {
      id: relDocId,
      trashId,
      entityType: rel.entityType,
      originalCollection: rel.originalCollection,
      originalId: rel.originalId,
      payload: rel.payload,
      payloadBytes: relBytes,
      createdAt: serverTimestamp(),
    });
    batch.delete(doc(firestore, rel.originalCollection, rel.originalId));
  });

  // 5. Write atomic RULE_BOUND_MUTATION DELETE activity event
  const proofCollection = resolveActivityProofCollection(params.entityType, originalCollection);
  const activityId = attachRuleBoundActivityToBatch(batch, {
    actor: params.actor,
    module: params.module,
    action: 'DELETE',
    entityType: params.entityType,
    entityId: params.originalId,
    entityLabel: displayTitle,
    summary: `Moved ${displayTitle} (${params.entityType}) to Recently Deleted Trash${relatedRecords.length > 0 ? ` with ${relatedRecords.length} related record(s)` : ''}`,
    proof: {
      collection: proofCollection,
      documentId: params.originalId,
      ...(params.parentId ? { parentId: params.parentId } : {}),
      trashId,
    },
    metadata: {
      trashId,
      snapshotMode: isChunked ? 'chunked' : 'inline',
      payloadBytes,
      relatedCount: relatedRecords.length,
      storagePathsPreserved: storagePaths.length,
    },
    firestore,
    authOverride: params.authOverride,
  });

  try {
    await batch.commit();
    if (params.entityType === 'order') {
      const articleLabel =
        typeof sourcePayload.article_no === 'string' && sourcePayload.article_no.trim()
          ? sourcePayload.article_no.trim()
          : params.originalId;
      await flagLinkedHardwareJobsForOrderEventTransaction({
        orderId: params.originalId,
        reason: `Linked order ${articleLabel} was archived to Recently Deleted Trash`,
        actorId: actor.userId,
        firestore,
      }).catch((hwErr) => {
        console.warn('Non-fatal notice flagging linked hardware jobs after order Trash archival:', hwErr);
      });
    }
    return {
      trashId,
      activityId,
      originalCollection,
      originalId: params.originalId,
      snapshotMode: isChunked ? 'chunked' : 'inline',
      payloadBytes,
      chunkCount: chunks.length,
      relatedCount: relatedRecords.length,
      storagePaths,
      deletedPayload: sourcePayload,
      relatedRecords,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${originalCollection}/${params.originalId}`);
    throw error;
  }
}

async function findMatchingActiveTrashId(
  firestore: Firestore,
  entityType: TrashEntityType,
  originalId: string
): Promise<string | undefined> {
  try {
    const snap = await getDocs(
      query(
        collection(firestore, 'recentlyDeleted'),
        where('status', '==', 'IN_TRASH'),
        where('entityType', '==', entityType),
        where('originalId', '==', originalId),
        limit(1)
      )
    );
    if (!snap.empty) {
      return snap.docs[0].id;
    }
  } catch {
    // Non-fatal lookup
  }
  return undefined;
}

/**
 * Inspects ID collisions and structural/soft dependencies prior to restoring a Trash item.
 * Never modifies Firestore or overwrites active records.
 */
export async function checkTrashRestoreDependencies(
  trashItem: RecentlyDeletedItem,
  options?: { firestore?: Firestore; payload?: Record<string, unknown> }
): Promise<TrashDependencyCheck> {
  const firestore = options?.firestore ?? db;
  const missingDependencies: TrashDependencyCheck['missingDependencies'] = [];

  // 1. Primary ID collision check
  let hasIdCollision = false;
  let existingActiveRecordId: string | undefined;
  if (trashItem.originalCollection !== 'woodRequests') {
    const activeSnap = await getDoc(
      doc(firestore, trashItem.originalCollection, trashItem.originalId)
    );
    if (activeSnap.exists()) {
      hasIdCollision = true;
      existingActiveRecordId = trashItem.originalId;
    }
  }

  let canRestore = !hasIdCollision;

  // 2. Hard structural parent check (subcollection parent)
  if (trashItem.entityType === 'cnc_program_file') {
    const parentJobId =
      trashItem.parentId ||
      (typeof options?.payload?.jobId === 'string' ? options.payload.jobId : '');
    if (!parentJobId) {
      canRestore = false;
      missingDependencies.push({
        entityType: 'cnc_job',
        originalCollection: 'cncJobs',
        originalId: 'unknown',
        reason: 'Missing parent CNC Job ID for nested program file.',
      });
    } else {
      const parentSnap = await getDoc(doc(firestore, 'cncJobs', parentJobId));
      if (!parentSnap.exists()) {
        const matchingTrashId = await findMatchingActiveTrashId(firestore, 'cnc_job', parentJobId);
        canRestore = false;
        missingDependencies.push({
          entityType: 'cnc_job',
          originalCollection: 'cncJobs',
          originalId: parentJobId,
          ...(matchingTrashId ? { matchingTrashId } : {}),
          reason: matchingTrashId
            ? `Parent CNC Job (${parentJobId}) is currently in Recently Deleted and must be restored first.`
            : `Parent CNC Job (${parentJobId}) no longer exists in active cncJobs.`,
        });
      }
    }
  }

  // 3. Soft relational dependency hints (customer_id / order_id)
  const payload = options?.payload || (trashItem.payload as Record<string, unknown> | undefined);
  if (payload) {
    const customerId = typeof payload.customer_id === 'string' ? payload.customer_id.trim() : '';
    if (
      customerId &&
      ['order', 'crm_quotation', 'crm_followup', 'crm_payment', 'crm_note', 'crm_attachment'].includes(
        trashItem.entityType
      )
    ) {
      const custCollection = trashItem.entityType === 'order' ? 'customers' : 'crmCustomers';
      const custSnap = await getDoc(doc(firestore, custCollection, customerId));
      if (!custSnap.exists()) {
        const matchingTrashId = await findMatchingActiveTrashId(
          firestore,
          trashItem.entityType === 'order' ? 'customer' : 'crm_customer',
          customerId
        );
        missingDependencies.push({
          entityType: trashItem.entityType === 'order' ? 'customer' : 'crm_customer',
          originalCollection: custCollection,
          originalId: customerId,
          ...(matchingTrashId ? { matchingTrashId } : {}),
          reason: matchingTrashId
            ? `Linked customer (${customerId}) is currently in Recently Deleted.`
            : `Linked customer (${customerId}) is missing from ${custCollection}.`,
        });
      }
    }
  }

  return {
    canRestore,
    hasIdCollision,
    ...(existingActiveRecordId ? { existingActiveRecordId } : {}),
    missingDependencies,
  };
}

function remapChildForeignKeys(
  child: TrashRelatedRecord,
  parentEntityType: TrashEntityType,
  oldParentId: string,
  newParentId: string
): { targetCollection: string; targetId: string; payload: Record<string, unknown> } {
  const payload = { ...child.payload };
  let targetCollection = child.originalCollection;
  let targetId = child.originalId;

  if (oldParentId !== newParentId) {
    if (parentEntityType === 'order') {
      if ('order_id' in payload || child.entityType === 'status_log' || child.entityType === 'payment') {
        payload.order_id = newParentId;
      }
    } else if (parentEntityType === 'cnc_job') {
      payload.jobId = newParentId;
      targetCollection = `cncJobs/${newParentId}/programFiles`;
    } else if (parentEntityType === 'customer' || parentEntityType === 'crm_customer') {
      payload.customer_id = newParentId;
    } else if (parentEntityType === 'user') {
      if (
        child.entityType === 'operator_invite' ||
        child.entityType === 'user_auth_map' ||
        child.entityType === 'user_login_id'
      ) {
        payload.userId = newParentId;
      }
    }
  }

  if (
    targetCollection !== 'operatorInvites' &&
    targetCollection !== 'userAuthMap' &&
    targetCollection !== 'userLoginIds'
  ) {
    payload.id = targetId;
  }

  return { targetCollection, targetId, payload };
}

function normalizeTrashDoc(docSnap: QueryDocumentSnapshot<DocumentData>): RecentlyDeletedItem {
  const raw = docSnap.data();
  const normalized: RecentlyDeletedItem = {
    id: String(raw.id || docSnap.id),
    module: raw.module as TrashModule,
    entityType: raw.entityType as TrashEntityType,
    originalCollection: String(raw.originalCollection || ''),
    originalId: String(raw.originalId || ''),
    ...(raw.parentId ? { parentId: String(raw.parentId) } : {}),
    displayTitle: String(raw.displayTitle || raw.originalId || docSnap.id),
    ...(raw.displaySubtitle ? { displaySubtitle: String(raw.displaySubtitle) } : {}),
    snapshotMode: raw.snapshotMode === 'chunked' ? 'chunked' : 'inline',
    ...(raw.payload && typeof raw.payload === 'object'
      ? { payload: raw.payload as Record<string, unknown> }
      : {}),
    payloadBytes: Number(raw.payloadBytes || 0),
    chunkCount: Number(raw.chunkCount || 0),
    relatedCount: Number(raw.relatedCount || 0),
    ...(Array.isArray(raw.relatedRefs) ? { relatedRefs: raw.relatedRefs as TrashRelatedRef[] } : {}),
    ...(Array.isArray(raw.storagePaths) ? { storagePaths: raw.storagePaths as string[] } : {}),
    ...(raw.parentTrashId ? { parentTrashId: String(raw.parentTrashId) } : {}),
    ...(raw.batchId ? { batchId: String(raw.batchId) } : {}),
    deletedByAuthUid: String(raw.deletedByAuthUid || ''),
    deletedByUserId: String(raw.deletedByUserId || ''),
    deletedByName: String(raw.deletedByName || ''),
    deletedByEmail: String(raw.deletedByEmail || ''),
    deletedByRole: String(raw.deletedByRole || ''),
    deletedAt: normalizeFirestoreTimestampToIso(raw.deletedAt),
    expiresAt: normalizeFirestoreTimestampToIso(raw.expiresAt),
    retentionDays: Number(raw.retentionDays || TRASH_RETENTION_DAYS),
    status: (raw.status as TrashStatus) || 'IN_TRASH',
    ...(raw.restoredAt ? { restoredAt: normalizeFirestoreTimestampToIso(raw.restoredAt) } : {}),
    ...(raw.restoredByAuthUid ? { restoredByAuthUid: String(raw.restoredByAuthUid) } : {}),
    ...(raw.restoredByUserId ? { restoredByUserId: String(raw.restoredByUserId) } : {}),
    ...(raw.restoredByName ? { restoredByName: String(raw.restoredByName) } : {}),
    ...(raw.restoredByEmail ? { restoredByEmail: String(raw.restoredByEmail) } : {}),
    ...(raw.restoredByRole ? { restoredByRole: String(raw.restoredByRole) } : {}),
    ...(raw.restoreTargetId ? { restoreTargetId: String(raw.restoreTargetId) } : {}),
    ...(raw.purgedAt ? { purgedAt: normalizeFirestoreTimestampToIso(raw.purgedAt) } : {}),
    ...(raw.purgedByAuthUid ? { purgedByAuthUid: String(raw.purgedByAuthUid) } : {}),
    ...(raw.purgedByUserId ? { purgedByUserId: String(raw.purgedByUserId) } : {}),
    ...(raw.purgedByRole ? { purgedByRole: String(raw.purgedByRole) } : {}),
  };
  return normalized;
}

/**
 * Fetches a Trash item together with its reassembled payload (inline or chunked)
 * and cascaded `/related` records on demand.
 */
export async function fetchTrashItemDetails(
  trashId: string,
  actor: AuthorizableUser,
  firestore: Firestore = db
): Promise<TrashItemDetails> {
  if (!canViewRecentlyDeleted(actor)) {
    throw new Error('Permission Denied: Only Admin and Super Admin can inspect Recently Deleted items.');
  }

  const trashSnap = await getDoc(doc(firestore, 'recentlyDeleted', trashId));
  if (!trashSnap.exists()) {
    throw new Error(`Trash item '${trashId}' not found.`);
  }

  const item = normalizeTrashDoc(trashSnap as QueryDocumentSnapshot<DocumentData>);

  let chunks: TrashPayloadChunk[] = [];
  if (item.snapshotMode === 'chunked') {
    const chunksSnap = await getDocs(collection(firestore, 'recentlyDeleted', trashId, 'chunks'));
    chunks = chunksSnap.docs.map((d) => {
      const c = d.data();
      return {
        id: String(c.id || d.id),
        trashId: String(c.trashId || trashId),
        chunkIndex: Number(c.chunkIndex ?? 0),
        totalChunks: Number(c.totalChunks ?? 1),
        encoding: 'utf-8-json-slice',
        data: String(c.data || ''),
        byteLength: Number(c.byteLength ?? 0),
        createdAt: normalizeFirestoreTimestampToIso(c.createdAt),
      };
    });
  }

  let related: TrashRelatedRecord[] = [];
  if (item.relatedCount > 0) {
    const relatedSnap = await getDocs(collection(firestore, 'recentlyDeleted', trashId, 'related'));
    related = relatedSnap.docs.map((d) => {
      const r = d.data();
      return {
        id: String(r.id || d.id),
        trashId: String(r.trashId || trashId),
        entityType: String(r.entityType || ''),
        originalCollection: String(r.originalCollection || ''),
        originalId: String(r.originalId || ''),
        payload: (r.payload as Record<string, unknown>) || {},
        payloadBytes: Number(r.payloadBytes || 0),
        createdAt: normalizeFirestoreTimestampToIso(r.createdAt),
      };
    });
  }

  const reconstructedPayload = reconstructTrashPayload(item, chunks);

  return {
    item,
    reconstructedPayload,
    chunks,
    related,
  };
}

/**
 * Restores a Trash item (plus any chunked payload & cascaded child records) atomically.
 * Preserves the original document ID by default; prevents silent overwrite on ID collision
 * unless `conflictStrategy: 'new_id'` is explicitly requested.
 */
export async function restoreFromTrash(
  params: RestoreFromTrashParams
): Promise<RestoreFromTrashResult> {
  const firestore = params.firestore ?? db;
  if (!canRestoreRecentlyDeleted(params.actor)) {
    throw new Error('Permission Denied: Only Admin and Super Admin can restore Recently Deleted items.');
  }

  const actor = resolveActivityActor(params.actor, params.authOverride);
  const details = await fetchTrashItemDetails(params.trashId, params.actor, firestore);
  const { item, reconstructedPayload, related } = details;

  if (item.status !== 'IN_TRASH') {
    throw new Error(`Trash item '${params.trashId}' cannot be restored (current status: ${item.status}).`);
  }

  const depCheck = await checkTrashRestoreDependencies(item, {
    firestore,
    payload: reconstructedPayload,
  });

  // Check hard structural parent dependencies (e.g., cnc_job parent for cnc_program_file)
  const hardMissing = depCheck.missingDependencies.filter((d) => d.entityType === 'cnc_job');
  if (hardMissing.length > 0) {
    throw new TrashDependencyError(hardMissing[0].reason, depCheck);
  }

  if (params.allowMissingSoftLinks === false && depCheck.missingDependencies.length > 0) {
    throw new TrashDependencyError(depCheck.missingDependencies[0].reason, depCheck);
  }

  const strategy = params.conflictStrategy ?? 'fail';
  let targetId = item.originalId;
  let wasRemapped = false;

  if (depCheck.hasIdCollision) {
    if (strategy !== 'new_id') {
      throw new TrashCollisionError(
        `Active record already exists at ${item.originalCollection}/${item.originalId}. Choose a new ID to avoid overwriting live data.`,
        depCheck
      );
    }
    targetId = params.newTargetId?.trim() || generateSafeFirestoreId(`${item.originalId}_restored`).slice(0, 120);
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(targetId)) {
      throw new Error(`Invalid restoreTargetId '${targetId}'.`);
    }
    const targetCollisionCheck = await getDoc(doc(firestore, item.originalCollection, targetId));
    if (targetCollisionCheck.exists()) {
      throw new TrashCollisionError(
        `Target ID ${item.originalCollection}/${targetId} already exists.`,
        depCheck
      );
    }
    wasRemapped = targetId !== item.originalId;
  }

  const restoredPayload: Record<string, unknown> = {
    ...reconstructedPayload,
    ...(item.originalCollection !== 'mrp_project_boms' ? { id: targetId } : {}),
  };

  if (related.length * 2 + 3 > 490) {
    throw new Error('Restore batch exceeds Firestore 500-op transaction cap.');
  }

  const batch = writeBatch(firestore);

  // 1. Restore primary document
  batch.set(doc(firestore, item.originalCollection, targetId), restoredPayload);

  // 2. Restore cascaded child records with foreign-key remapping if ID was remapped
  for (const child of related) {
    const remapped = remapChildForeignKeys(child, item.entityType, item.originalId, targetId);
    batch.set(doc(firestore, remapped.targetCollection, remapped.targetId), remapped.payload);
  }

  // 3. Mark Trash item as RESTORED atomically
  batch.update(doc(firestore, 'recentlyDeleted', item.id), {
    status: 'RESTORED',
    restoredAt: serverTimestamp(),
    restoredByAuthUid: actor.authUid,
    restoredByUserId: actor.userId,
    restoredByName: actor.name,
    restoredByEmail: actor.email,
    restoredByRole: actor.role,
    restoreTargetId: targetId,
  });

  // 4. Write atomic RULE_BOUND_MUTATION RESTORE activity
  const proofCollection = resolveActivityProofCollection(item.entityType, item.originalCollection);
  const activityId = attachRuleBoundActivityToBatch(batch, {
    actor: params.actor,
    module: 'trash',
    action: 'RESTORE',
    entityType: item.entityType,
    entityId: targetId,
    entityLabel: item.displayTitle,
    summary: wasRemapped
      ? `Restored ${item.displayTitle} from Trash under new ID ${targetId} (collision avoided on ${item.originalId})`
      : `Restored ${item.displayTitle} from Trash to ${item.originalCollection}/${targetId}`,
    proof: {
      collection: proofCollection,
      documentId: targetId,
      ...(item.parentId ? { parentId: item.parentId } : {}),
      trashId: item.id,
    },
    metadata: {
      trashId: item.id,
      originalId: item.originalId,
      restoreTargetId: targetId,
      wasRemapped,
      restoredRelatedCount: related.length,
    },
    firestore,
    authOverride: params.authOverride,
  });

  try {
    await batch.commit();
    return {
      trashId: item.id,
      activityId,
      originalCollection: item.originalCollection,
      originalId: item.originalId,
      restoreTargetId: targetId,
      wasRemapped,
      restoredPayload,
      restoredRelatedCount: related.length,
      preservedStoragePaths: item.storagePaths || [],
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `recentlyDeleted/${item.id}`);
    throw error;
  }
}

function matchesTrashFilters(item: RecentlyDeletedItem, options: TrashPageOptions): boolean {
  if (options.status && item.status !== options.status) return false;
  if (options.module && item.module !== options.module) return false;
  if (options.entityType && item.entityType !== options.entityType) return false;
  return true;
}

/**
 * Bounded cursor-paginated reader for `/recentlyDeleted`.
 * Strictly gated to Admin, Super Admin, and verified Owner.
 * Does NOT load `/chunks` or `/related` subcollections during list pagination.
 */
export async function fetchRecentlyDeletedPage(options: TrashPageOptions): Promise<TrashPageResult> {
  if (!canViewRecentlyDeleted(options.actor)) {
    throw new Error('Permission Denied: Only Admin and Super Admin can view Recently Deleted records.');
  }

  const firestore = options.firestore ?? db;
  const pageSize = Math.min(Math.max(1, Math.floor(options.pageSize ?? 25)), 100);
  const colRef = collection(firestore, 'recentlyDeleted');

  const constraints: QueryConstraint[] = [];
  if (options.status) constraints.push(where('status', '==', options.status));
  if (options.module) constraints.push(where('module', '==', options.module));
  if (options.entityType) constraints.push(where('entityType', '==', options.entityType));
  constraints.push(orderBy('deletedAt', 'desc'));
  if (options.cursor) constraints.push(startAfter(options.cursor));
  constraints.push(limit(pageSize + 1));

  try {
    const snap = await getDocs(query(colRef, ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const items = pageDocs
      .map(normalizeTrashDoc)
      .filter((item) => matchesTrashFilters(item, options));
    return {
      items,
      nextCursor: pageDocs.length > 0 && hasMore ? pageDocs[pageDocs.length - 1] : null,
      hasMore,
    };
  } catch (error) {
    const errCode = (error as { code?: string })?.code || '';
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errCode === 'failed-precondition' || errMsg.toLowerCase().includes('index')) {
      const fallbackConstraints: QueryConstraint[] = [orderBy('deletedAt', 'desc')];
      if (options.cursor) fallbackConstraints.push(startAfter(options.cursor));
      fallbackConstraints.push(limit(pageSize + 1));
      const snap = await getDocs(query(colRef, ...fallbackConstraints));
      const hasMore = snap.docs.length > pageSize;
      const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
      const items = pageDocs
        .map(normalizeTrashDoc)
        .filter((item) => matchesTrashFilters(item, options));
      return {
        items,
        nextCursor: pageDocs.length > 0 && hasMore ? pageDocs[pageDocs.length - 1] : null,
        hasMore,
      };
    }
    handleFirestoreError(error, OperationType.LIST, 'recentlyDeleted');
    throw error;
  }
}

/**
 * Storage reference verification helper reserved for future authorized Phase 3 purge flows.
 * Checks active `cncJobs`, `cncJobs/{jobId}/programFiles`, active `crmAttachments`, and retained
 * `/recentlyDeleted` (`IN_TRASH`) items so no Storage binary is ever deleted while referenced.
 * Does NOT delete any Storage object or Trash document.
 */
export async function verifyNoStoragePathReferences(
  storagePaths: string[],
  options?: { excludeTrashId?: string; firestore?: Firestore }
): Promise<StorageReferenceCheckResult> {
  const firestore = options?.firestore ?? db;
  const targets = Array.from(new Set(storagePaths.map((p) => p.trim()).filter(Boolean)));
  if (targets.length === 0) {
    return { safeToDelete: [], referencedPaths: [] };
  }

  const refMap = new Map<
    string,
    Array<{
      location: 'cncJobs' | 'cncProgramFiles' | 'recentlyDeleted' | 'crmAttachments';
      documentPath: string;
    }>
  >();
  targets.forEach((p) => refMap.set(p, []));

  const recordMatch = (
    rawCandidate: unknown,
    location: 'cncJobs' | 'cncProgramFiles' | 'recentlyDeleted' | 'crmAttachments',
    documentPath: string
  ) => {
    const extracted = extractStoragePathFromUrlOrPath(rawCandidate);
    if (extracted && refMap.has(extracted)) {
      refMap.get(extracted)!.push({ location, documentPath });
    }
  };

  // 1. Check active CNC Jobs + their programFiles subcollections
  const jobsSnap = await getDocs(collection(firestore, 'cncJobs'));
  const subFilePromises: Array<Promise<void>> = [];
  jobsSnap.forEach((jobDoc) => {
    const d = jobDoc.data();
    const jobPath = `cncJobs/${jobDoc.id}`;
    recordMatch(d.storagePath, 'cncJobs', jobPath);
    recordMatch(d.fileUrl, 'cncJobs', jobPath);
    recordMatch(d.design_file_url, 'cncJobs', jobPath);
    if (Array.isArray(d.job_images)) {
      for (const img of d.job_images) {
        if (img && typeof img === 'object') {
          const imgObj = img as Record<string, unknown>;
          recordMatch(imgObj.storagePath, 'cncJobs', jobPath);
          recordMatch(imgObj.imageUrl, 'cncJobs', jobPath);
        }
      }
    }

    subFilePromises.push(
      getDocs(collection(firestore, 'cncJobs', jobDoc.id, 'programFiles')).then((pfSnap) => {
        pfSnap.forEach((pfDoc) => {
          const pf = pfDoc.data();
          const pfPath = `cncJobs/${jobDoc.id}/programFiles/${pfDoc.id}`;
          recordMatch(pf.storagePath, 'cncProgramFiles', pfPath);
          recordMatch(pf.fileUrl, 'cncProgramFiles', pfPath);
        });
      })
    );
  });
  await Promise.all(subFilePromises);

  // 2. Check active CRM attachments (best effort)
  try {
    const attachSnap = await getDocs(collection(firestore, 'crmAttachments'));
    attachSnap.forEach((d) => {
      const data = d.data();
      recordMatch(data.storagePath, 'crmAttachments', `crmAttachments/${d.id}`);
      recordMatch(data.url, 'crmAttachments', `crmAttachments/${d.id}`);
    });
  } catch {
    // Operators do not read crmAttachments; skip cleanly if restricted
  }

  // 3. Check retained IN_TRASH records (excluding the specific Trash item being inspected for purge)
  try {
    const trashSnap = await getDocs(
      query(collection(firestore, 'recentlyDeleted'), where('status', '==', 'IN_TRASH'))
    );
    trashSnap.forEach((tDoc) => {
      if (options?.excludeTrashId && tDoc.id === options.excludeTrashId) return;
      const tData = tDoc.data();
      if (Array.isArray(tData.storagePaths)) {
        for (const sp of tData.storagePaths) {
          recordMatch(sp, 'recentlyDeleted', `recentlyDeleted/${tDoc.id}`);
        }
      }
    });
  } catch {
    // Non-admin roles cannot list recentlyDeleted
  }

  const safeToDelete: string[] = [];
  const referencedPaths: StorageReferenceCheckResult['referencedPaths'] = [];
  for (const p of targets) {
    const refs = refMap.get(p) || [];
    if (refs.length === 0) {
      safeToDelete.push(p);
    } else {
      referencedPaths.push({ storagePath: p, referencedBy: refs });
    }
  }

  return { safeToDelete, referencedPaths };
}
