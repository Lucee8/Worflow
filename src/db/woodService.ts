/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  doc,
  Firestore,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  ActivityActorUser,
  buildRuleBoundActivityWrite,
  generateSafeFirestoreId,
} from './activityService';
import {
  resolveVerifiedHardwareActorContext,
  resolveVerifiedHardwareActorInTransaction,
  VerifiedHardwareActorContext,
} from './hardwarePermissionService';
import {
  ConsumptionLog,
  WoodItem,
} from '../components/mrpHelpers';
import {
  HardwareItemV2,
  Order,
  ProjectBOMLineItem,
  ProjectBOMRecord,
  PurchaseRequisitionLine,
  PurchaseRequisitionRecord,
  PurchaseRequisitionScope,
  PurchaseRequisitionStatus,
  WoodAllocation,
  WoodCategory,
  WoodItemV2,
  WoodLedgerTransaction,
  WoodPurchaseBatch,
  WoodReversibleTxType,
  WoodSupplier,
} from '../types';
import {
  extractConfirmedOrderFlowProductLines,
  mergeOrScaleAutoBomItems,
} from '../components/mrpBomHelpers';
import {
  applyStockInflow,
  applyStockOutflow,
  buildOpeningMigrationTxId,
  buildReversalTxId,
  buildWoodAllocationId,
  computePurchaseLineValuation,
  computeWoodFreeStock,
  getISTDateString,
  MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY,
  normalizeWoodItemCode,
  normalizeWoodItemForUI,
  planLegacyWoodOpeningMigration,
  planWoodPurchaseInvoiceBatch,
  QTY_EPSILON,
  recomputePurchaseRateHistory,
  replayWoodItemLedger,
  roundCurrency,
  roundQty,
  roundRate,
  toWoodValuationState,
  validateWoodAdjustment,
  validateWoodConsumption,
  validateWoodRelease,
  validateWoodReserve,
  validateWoodReturn,
  verifyWoodPurchaseReversalHistoryConsistency,
} from '../components/woodAccounting';

export const WOOD_COLLECTIONS = {
  items: 'mrp_wood',
  suppliers: 'mrp_wood_suppliers',
  ledger: 'mrp_wood_ledger',
  purchaseBatches: 'mrp_wood_purchase_batches',
  allocations: 'mrp_wood_allocations',
  consumptionLogs: 'mrp_consumption_logs',
  boms: 'mrp_project_boms',
  purchaseRequisitions: 'mrp_purchase_requisitions',
} as const;

export interface WoodActorContext {
  actor?: ActivityActorUser | null;
  firestore?: Firestore;
}

const WOOD_OPERATOR_ROLES = new Set([
  'super_admin',
  'admin',
  'wood_tab_manager',
]);

const WOOD_ADMIN_ROLES = new Set(['super_admin', 'admin']);

export function isWoodOperatorContext(ctx: VerifiedHardwareActorContext): boolean {
  if (ctx.isVerifiedSuperAdmin) return true;
  const role = String(ctx.actor.role || ctx.userDoc.role || '')
    .trim()
    .toLowerCase();
  const perms = Array.isArray(ctx.userDoc.permissions)
    ? ctx.userDoc.permissions.map((p) => String(p).trim().toLowerCase())
    : [];
  const hasCustomMrp = perms.includes('mrp') || perms.includes('*');
  return WOOD_OPERATOR_ROLES.has(role) || hasCustomMrp;
}

export function assertWoodOperator(
  ctx: VerifiedHardwareActorContext,
  operationLabel: string
): void {
  if (isWoodOperatorContext(ctx)) {
    return;
  }
  throw new Error(
    `PERMISSION_DENIED: Verified Wood Manager, custom MRP permission, or Admin access is required to ${operationLabel}.`
  );
}

export function assertBomAutoInitActor(
  ctx: VerifiedHardwareActorContext,
  operationLabel: string
): void {
  if (isWoodOperatorContext(ctx)) return;
  const role = String(ctx.actor.role || ctx.userDoc.role || '')
    .trim()
    .toLowerCase();
  if (role === 'manager') return;
  throw new Error(
    `PERMISSION_DENIED: Manager, Wood Manager, or Admin access is required to ${operationLabel}.`
  );
}

export function assertWoodAdmin(
  ctx: VerifiedHardwareActorContext,
  operationLabel: string
): void {
  if (ctx.isVerifiedSuperAdmin) return;
  const role = String(ctx.actor.role || ctx.userDoc.role || '')
    .trim()
    .toLowerCase();
  if (WOOD_ADMIN_ROLES.has(role)) return;
  throw new Error(
    `PERMISSION_DENIED: Admin authority is required to ${operationLabel}.`
  );
}

function wrapAndRethrowWoodError(
  error: unknown,
  operationType: OperationType,
  path: string
): never {
  if (error instanceof Error) {
    const codePrefix = error.message.split(':')[0];
    if (/^[A-Z0-9_]+$/.test(codePrefix) && codePrefix !== 'PERMISSION_DENIED') {
      throw error;
    }
  }
  handleFirestoreError(error, operationType, path);
  if (error instanceof Error) {
    throw error;
  }
  throw new Error(String(error || 'Unknown Wood MRP Firestore error'));
}

export function parseFriendlyWoodError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || 'Unknown error');
  if (raw.includes('permission-denied') || raw.includes('PERMISSION_DENIED')) {
    return (
      raw.replace(/^.*PERMISSION_DENIED:\s*/, '') ||
      'Access denied: Your account does not hold permission for this Wood MRP action.'
    );
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0 && colonIdx < 52 && /^[A-Z0-9_]+$/.test(raw.slice(0, colonIdx))) {
    return raw.slice(colonIdx + 1).trim();
  }
  return raw;
}

// ============================================================================
// 1. WOOD & BOARDS MASTER CRUD, ARCHIVAL & LEGACY OPENING MIGRATION
// ============================================================================

export interface CreateWoodItemInput extends WoodActorContext {
  id?: string;
  name: string;
  category: WoodCategory | string;
  item_code?: string;
  brand?: string;
  thickness: string;
  size_spec?: string;
  grade: string;
  unit: string;
  low_threshold: number;
  opening_stock: number;
  opening_unit_cost: number;
  supplier: string;
  default_supplier_id?: string;
  transaction_date?: string;
}

export async function createWoodItemTransaction(
  input: CreateWoodItemInput
): Promise<{ item: WoodItemV2; openingTx: WoodLedgerTransaction }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'create wood material');

  const cleanName = (input.name || '').trim();
  if (!cleanName) {
    throw new Error('INVALID_WOOD_NAME: Material name is required.');
  }

  const itemId = (input.id || generateSafeFirestoreId('wood')).trim();
  const rawCode = (input.item_code || itemId).trim();
  const normalizedCode = normalizeWoodItemCode(rawCode);
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  const openingQty = roundQty(Math.max(0, Number(input.opening_stock) || 0));
  const openingRate = roundRate(Math.max(0, Number(input.opening_unit_cost) || 0));
  const openingValue = openingQty > 0 ? roundCurrency(openingQty * openingRate) : 0;
  const openingTxId = buildOpeningMigrationTxId(`wd_${itemId}`);

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, itemId);
  const openingTxRef = doc(firestore, WOOD_COLLECTIONS.ledger, openingTxId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'create wood material');

      const [itemSnap, txSnap] = await Promise.all([tx.get(itemRef), tx.get(openingTxRef)]);
      if (itemSnap.exists()) {
        throw new Error(`ITEM_ALREADY_EXISTS: Wood material "${itemId}" already exists.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Opening ledger entry "${openingTxId}" already exists.`);
      }

      const openingTx: WoodLedgerTransaction = {
        id: openingTxId,
        item_id: itemId,
        item_code: normalizedCode,
        item_name: cleanName,
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: txDate,
        quantity: openingQty,
        signed_quantity: openingQty,
        unit_cost: openingRate,
        total_cost_excl_gst: openingValue,
        stock_before: 0,
        stock_after: openingQty,
        avg_cost_before: 0,
        avg_cost_after: openingRate,
        stock_value_before: 0,
        stock_value_after: openingValue,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const item: WoodItemV2 = {
        id: itemId,
        name: cleanName,
        category: (input.category || 'Plywood').trim(),
        item_code: rawCode.toUpperCase(),
        item_code_normalized: normalizedCode,
        ...(input.brand?.trim() ? { brand: input.brand.trim() } : {}),
        thickness: (input.thickness || 'Standard').trim(),
        ...(input.size_spec?.trim() ? { size_spec: input.size_spec.trim() } : {}),
        grade: (input.grade || 'Standard').trim(),
        unit: (input.unit || 'sheets').trim(),
        low_threshold: roundQty(Math.max(0, Number(input.low_threshold) || 0)),
        available_stock: openingQty,
        reserved_stock: 0,
        unit_cost: openingRate,
        avg_unit_cost: openingRate,
        stock_value: openingValue,
        supplier: (input.supplier || '').trim(),
        ...(input.default_supplier_id ? { default_supplier_id: input.default_supplier_id } : {}),
        first_purchase_rate: null,
        previous_purchase_rate: null,
        latest_unit_cost: openingRate,
        purchase_count: 0,
        opening_qty: openingQty,
        purchased_qty: 0,
        consumed_qty: 0,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 1,
        last_ledger_tx_id: openingTxId,
        ledger_migrated: true,
        is_archived: false,
        created_at: nowIso,
        created_by: ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'CREATE',
        entityType: 'mrp_wood',
        entityId: itemId,
        entityLabel: `${item.item_code} · ${item.name}`,
        summary: `Added Wood & Board item "${item.name}" with opening stock ${openingQty} ${item.unit} @ ₹${openingRate}`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: itemId },
        metadata: {
          item_code: normalizedCode,
          opening_qty: openingQty,
          opening_rate: openingRate,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(itemRef, item);
      tx.set(openingTxRef, openingTx);
      tx.set(activityEntry.ref, activityEntry.data);

      return { item, openingTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.items}/${itemId}`);
  }
}

export interface UpdateWoodMetadataInput extends WoodActorContext {
  item_id: string;
  name?: string;
  category?: WoodCategory | string;
  item_code?: string;
  brand?: string;
  thickness?: string;
  size_spec?: string;
  grade?: string;
  unit?: string;
  low_threshold?: number;
  supplier?: string;
  default_supplier_id?: string;
}

export async function updateWoodItemMetadataTransaction(
  input: UpdateWoodMetadataInput
): Promise<WoodItemV2> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'update wood material metadata');

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'update wood material metadata');

      const snap = await tx.get(itemRef);
      if (!snap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      const rawDoc: Record<string, unknown> = { ...(snap.data() as Record<string, unknown>), id: snap.id };
      const current = normalizeWoodItemForUI(rawDoc as unknown as WoodItem);

      const nextCodeRaw =
        input.item_code !== undefined ? input.item_code.trim() : current.item_code || current.id;
      const nextCodeNorm = normalizeWoodItemCode(nextCodeRaw);

      const updatedPayload = {
        ...rawDoc,
        name: input.name !== undefined ? input.name.trim() || current.name : current.name,
        category: input.category !== undefined ? input.category.trim() || current.category : current.category,
        item_code: nextCodeRaw.toUpperCase(),
        item_code_normalized: nextCodeNorm,
        ...(input.brand !== undefined
          ? { brand: input.brand.trim() }
          : rawDoc.brand !== undefined
          ? { brand: rawDoc.brand }
          : {}),
        thickness: input.thickness !== undefined ? input.thickness.trim() || current.thickness : current.thickness,
        ...(input.size_spec !== undefined
          ? { size_spec: input.size_spec.trim() }
          : rawDoc.size_spec !== undefined
          ? { size_spec: rawDoc.size_spec }
          : {}),
        grade: input.grade !== undefined ? input.grade.trim() || current.grade : current.grade,
        unit: input.unit !== undefined ? input.unit.trim() || current.unit : current.unit,
        low_threshold:
          input.low_threshold !== undefined
            ? roundQty(Math.max(0, Number(input.low_threshold) || 0))
            : current.low_threshold,
        supplier: input.supplier !== undefined ? input.supplier.trim() : current.supplier,
        ...(input.default_supplier_id !== undefined && input.default_supplier_id
          ? { default_supplier_id: input.default_supplier_id }
          : {}),
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const updated = normalizeWoodItemForUI(updatedPayload as unknown as WoodItem);

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${updated.item_code || updated.id} · ${updated.name}`,
        summary: `Updated metadata for Wood material "${updated.name}"`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(itemRef, updatedPayload);
      tx.set(activityEntry.ref, activityEntry.data);

      return updated;
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.UPDATE, `${WOOD_COLLECTIONS.items}/${input.item_id}`);
  }
}

export async function archiveWoodItemTransaction(
  input: WoodActorContext & { item_id: string; archive: boolean; reason: string }
): Promise<WoodItemV2> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, input.archive ? 'archive wood material' : 'restore wood material');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('ARCHIVE_REASON_REQUIRED: Archiving or restoring a wood material requires a reason.');
  }

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, input.archive ? 'archive wood material' : 'restore wood material');

      const snap = await tx.get(itemRef);
      if (!snap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      const rawDoc: Record<string, unknown> = { ...(snap.data() as Record<string, unknown>), id: snap.id };
      const current = normalizeWoodItemForUI(rawDoc as unknown as WoodItem);

      if (input.archive && roundQty(current.reserved_stock) > QTY_EPSILON) {
        throw new Error(
          `ITEM_HAS_ACTIVE_RESERVATIONS: Cannot archive "${current.name}" while ${current.reserved_stock} ${current.unit} remain reserved for BOM orders. Release or consume reservations first.`
        );
      }

      const updatedPayload = {
        ...rawDoc,
        is_archived: input.archive,
        ...(input.archive
          ? {
              archived_at: nowIso,
              archived_by: ctx.userId,
              archive_reason: reason,
            }
          : {
              archive_reason: `Restored: ${reason}`,
            }),
        updated_at: nowIso,
        updated_by: ctx.userId,
      };
      const updated = normalizeWoodItemForUI(updatedPayload as unknown as WoodItem);

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: current.name,
        summary: `${input.archive ? 'Archived' : 'Restored'} Wood material "${current.name}" (${reason})`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          is_archived: input.archive,
          reason,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(itemRef, updatedPayload);
      tx.set(activityEntry.ref, activityEntry.data);

      return updated;
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.UPDATE, `${WOOD_COLLECTIONS.items}/${input.item_id}`);
  }
}

export async function migrateLegacyWoodItemsTransaction(
  input: WoodActorContext & { item_ids?: string[]; transaction_date?: string } = {}
): Promise<{
  migratedCount: number;
  skippedCount: number;
  migratedItemIds: string[];
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'migrate legacy wood inventory to ledger');

  const itemsSnap = await getDocs(collection(firestore, WOOD_COLLECTIONS.items));
  const targetSet =
    input.item_ids && input.item_ids.length > 0 ? new Set(input.item_ids) : null;
  const candidates = itemsSnap.docs
    .map((d) => ({ ...(d.data() as Omit<WoodItem, 'id'>), id: d.id }) as WoodItem)
    .filter((it) => (!targetSet || targetSet.has(it.id)) && !it.ledger_migrated);

  if (candidates.length === 0) {
    return {
      migratedCount: 0,
      skippedCount: itemsSnap.docs.length,
      migratedItemIds: [],
    };
  }

  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  let migratedCount = 0;
  const migratedItemIds: string[] = [];

  for (const candidate of candidates) {
    const itemRef = doc(firestore, WOOD_COLLECTIONS.items, candidate.id);
    const openingTxId = buildOpeningMigrationTxId(`wd_${candidate.id}`);
    const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, openingTxId);

    const didMigrate = await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'migrate legacy wood inventory to ledger');

      const [itemSnap, txSnap] = await Promise.all([tx.get(itemRef), tx.get(txRef)]);
      if (!itemSnap.exists()) return false;
      const latest = { ...(itemSnap.data() as Omit<WoodItem, 'id'>), id: itemSnap.id } as WoodItem;
      if (latest.ledger_migrated || txSnap.exists()) return false;

      const planned = planLegacyWoodOpeningMigration([latest], {
        userId: ctx.userId,
        name: ctx.userDoc.name || ctx.userId,
        role: String(ctx.actor.role || 'staff'),
        timestampIso: nowIso,
        transactionDate: txDate,
      });
      if (planned.length === 0) return false;

      const entry = planned[0];
      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: entry.item_id,
        entityLabel: entry.updated_item.name,
        summary: `Migrated legacy Wood opening stock for "${entry.updated_item.name}" (${entry.opening_tx.quantity} ${entry.updated_item.unit})`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: entry.item_id },
        metadata: {
          opening_tx_id: entry.opening_tx.id,
          opening_qty: entry.opening_tx.quantity,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(itemRef, entry.updated_item);
      tx.set(txRef, entry.opening_tx);
      tx.set(activityEntry.ref, activityEntry.data);
      return true;
    });

    if (didMigrate) {
      migratedCount += 1;
      migratedItemIds.push(candidate.id);
    }
  }

  return {
    migratedCount,
    skippedCount: Math.max(0, itemsSnap.docs.length - migratedCount),
    migratedItemIds,
  };
}

// ============================================================================
// 2. WOOD SUPPLIERS
// ============================================================================

export interface UpsertWoodSupplierInput extends WoodActorContext {
  id?: string;
  name: string;
  contact_person?: string;
  phone?: string;
  email?: string;
  gst_number?: string;
  address?: string;
  notes?: string;
  is_active?: boolean;
}

export async function upsertWoodSupplierTransaction(
  input: UpsertWoodSupplierInput
): Promise<WoodSupplier> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'manage wood suppliers');

  const cleanName = (input.name || '').trim();
  if (!cleanName) {
    throw new Error('SUPPLIER_NAME_REQUIRED: Supplier name is required.');
  }

  const supplierId = (input.id || generateSafeFirestoreId('wdsup')).trim();
  const supRef = doc(firestore, WOOD_COLLECTIONS.suppliers, supplierId);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'manage wood suppliers');

      const snap = await tx.get(supRef);
      const existing = snap.exists() ? (snap.data() as WoodSupplier) : null;

      const supplier: WoodSupplier = {
        id: supplierId,
        name: cleanName,
        ...(input.contact_person?.trim() ? { contact_person: input.contact_person.trim() } : {}),
        ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
        ...(input.email?.trim() ? { email: input.email.trim() } : {}),
        ...(input.gst_number?.trim() ? { gst_number: input.gst_number.trim().toUpperCase() } : {}),
        ...(input.address?.trim() ? { address: input.address.trim() } : {}),
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        is_active: input.is_active !== undefined ? input.is_active : existing?.is_active ?? true,
        created_at: existing?.created_at || nowIso,
        created_by: existing?.created_by || ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: existing ? 'UPDATE' : 'CREATE',
        entityType: 'mrp_wood_supplier',
        entityId: supplierId,
        entityLabel: supplier.name,
        summary: `${existing ? 'Updated' : 'Added'} Wood supplier "${supplier.name}"`,
        proof: { collection: WOOD_COLLECTIONS.suppliers, documentId: supplierId },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(supRef, supplier);
      tx.set(activityEntry.ref, activityEntry.data);

      return supplier;
    });
  } catch (error) {
    wrapAndRethrowWoodError(
      error,
      OperationType.WRITE,
      `${WOOD_COLLECTIONS.suppliers}/${supplierId}`
    );
  }
}

// ============================================================================
// 3. WOOD PURCHASES (MULTI-LINE INVOICE BATCHES, WMA EXCL. GST + GST METADATA)
// ============================================================================

export interface WoodPurchaseLineInput {
  tx_id?: string;
  item_id: string;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent?: number;
  notes?: string;
}

export interface RecordWoodPurchaseBatchInput extends WoodActorContext {
  batch_id?: string;
  transaction_date?: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
  lines: WoodPurchaseLineInput[];
}

export async function recordWoodPurchaseBatchTransaction(
  input: RecordWoodPurchaseBatchInput
): Promise<{
  batch: WoodPurchaseBatch;
  ledgerTxs: WoodLedgerTransaction[];
  items: WoodItemV2[];
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'record wood & boards purchase invoice');

  if (!input.lines || input.lines.length === 0) {
    throw new Error('EMPTY_PURCHASE_INVOICE: Purchase invoice requires at least one line item.');
  }

  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i];
    if (!String(line.item_id || '').trim()) {
      throw new Error(`INVALID_ITEM_ID: Purchase line ${i + 1} is missing a wood item ID.`);
    }
    computePurchaseLineValuation({
      quantity: line.quantity,
      unitRateExclGst: line.unit_rate_excl_gst,
      gstPercent: line.gst_percent,
    });
  }

  const batchId = (input.batch_id || generateSafeFirestoreId('wdinv')).trim();
  const txDate = input.transaction_date || getISTDateString();
  const nowIso = new Date().toISOString();

  const resolvedLines = input.lines.map((l) => ({
    ...l,
    tx_id: (l.tx_id || generateSafeFirestoreId('wd_pur')).trim(),
  }));

  const uniqueTxIds = new Set(resolvedLines.map((l) => l.tx_id));
  if (uniqueTxIds.size !== resolvedLines.length) {
    throw new Error('DUPLICATE_TX_ID: Duplicate transaction ID detected within wood purchase batch.');
  }

  const uniqueItemIds = Array.from(new Set(resolvedLines.map((l) => l.item_id.trim())));

  // Pre-fetch bounded purchase history per item so backdated purchases recompute price trends accurately
  const preHistoryIdsByItem = new Map<string, string[]>();
  await Promise.all(
    uniqueItemIds.map(async (itemId) => {
      try {
        const [purSnap, revSnap] = await Promise.all([
          getDocs(
            query(
              collection(firestore, WOOD_COLLECTIONS.ledger),
              where('item_id', '==', itemId),
              where('tx_type', '==', 'PURCHASE'),
              limit(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY + 1)
            )
          ),
          getDocs(
            query(
              collection(firestore, WOOD_COLLECTIONS.ledger),
              where('item_id', '==', itemId),
              where('tx_type', '==', 'REVERSAL'),
              where('reversed_tx_type', '==', 'PURCHASE'),
              limit(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY + 1)
            )
          ),
        ]);
        preHistoryIdsByItem.set(
          itemId,
          Array.from(new Set([...purSnap.docs.map((d) => d.id), ...revSnap.docs.map((d) => d.id)]))
        );
      } catch {
        preHistoryIdsByItem.set(itemId, []);
      }
    })
  );

  const batchRef = doc(firestore, WOOD_COLLECTIONS.purchaseBatches, batchId);
  const supplierRef = input.supplier_id
    ? doc(firestore, WOOD_COLLECTIONS.suppliers, input.supplier_id)
    : null;

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'record wood & boards purchase invoice');

      const itemRefs = uniqueItemIds.map((id) => doc(firestore, WOOD_COLLECTIONS.items, id));
      const txRefs = resolvedLines.map((l) => doc(firestore, WOOD_COLLECTIONS.ledger, l.tx_id));
      const allHistoryIds = Array.from(
        new Set(Array.from(preHistoryIdsByItem.values()).flat())
      );
      const historyRefs = allHistoryIds.map((id) => doc(firestore, WOOD_COLLECTIONS.ledger, id));

      const [batchSnap, supplierSnap, ...restSnaps] = await Promise.all([
        tx.get(batchRef),
        supplierRef ? tx.get(supplierRef) : Promise.resolve(null),
        ...itemRefs.map((r) => tx.get(r)),
        ...txRefs.map((r) => tx.get(r)),
        ...historyRefs.map((r) => tx.get(r)),
      ]);

      if (batchSnap.exists()) {
        throw new Error(`DUPLICATE_BATCH_ID: Wood purchase batch "${batchId}" already exists.`);
      }

      const itemSnaps = restSnaps.slice(0, itemRefs.length);
      const txSnaps = restSnaps.slice(itemRefs.length, itemRefs.length + txRefs.length);
      const historySnaps = restSnaps.slice(itemRefs.length + txRefs.length);

      for (let i = 0; i < txSnaps.length; i++) {
        if (txSnaps[i].exists()) {
          throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${resolvedLines[i].tx_id}" already exists.`);
        }
      }

      const itemsMap = new Map<string, WoodItemV2>();
      for (let i = 0; i < itemRefs.length; i++) {
        const snap = itemSnaps[i];
        if (!snap.exists()) {
          throw new Error(`ITEM_NOT_FOUND: Wood material "${uniqueItemIds[i]}" does not exist.`);
        }
        const normItem = normalizeWoodItemForUI({
          ...(snap.data() as Omit<WoodItem, 'id'>),
          id: snap.id,
        });
        if (normItem.is_archived) {
          throw new Error(
            `ITEM_ARCHIVED: Cannot record purchase for archived material "${normItem.name}".`
          );
        }
        itemsMap.set(snap.id, normItem);
      }

      const historyDocs = historySnaps
        .filter((s) => s.exists())
        .map((s) => ({ ...(s.data() as WoodLedgerTransaction), id: s.id }));
      const activePurchaseHistoryByItemId = new Map<string, WoodLedgerTransaction[]>();
      for (const itemId of uniqueItemIds) {
        const itemDocs = historyDocs.filter((d) => d.item_id === itemId);
        const revIds = new Set(
          itemDocs
            .filter((d) => d.tx_type === 'REVERSAL' && d.reversed_tx_id)
            .map((d) => d.reversed_tx_id as string)
        );
        activePurchaseHistoryByItemId.set(
          itemId,
          itemDocs.filter((d) => d.tx_type === 'PURCHASE' && !revIds.has(d.id))
        );
      }

      const resolvedSupplierName = supplierSnap?.exists()
        ? (supplierSnap.data() as WoodSupplier).name
        : input.supplier_name?.trim() || undefined;

      const planned = planWoodPurchaseInvoiceBatch({
        batchId,
        transaction_date: txDate,
        supplier_id: input.supplier_id,
        supplier_name: resolvedSupplierName,
        invoice_no: input.invoice_no,
        notes: input.notes,
        lines: resolvedLines.map((l) => ({
          tx_id: l.tx_id,
          item: itemsMap.get(l.item_id.trim())!,
          quantity: l.quantity,
          unit_rate_excl_gst: l.unit_rate_excl_gst,
          gst_percent: l.gst_percent,
          notes: l.notes,
        })),
        activePurchaseHistoryByItemId,
        actor: {
          userId: ctx.userId,
          name: ctx.userDoc.name || ctx.userId,
          role: String(ctx.actor.role || 'staff'),
          timestampIso: nowIso,
        },
      });

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'CREATE',
        entityType: 'mrp_wood_purchase_batch',
        entityId: batchId,
        entityLabel: `${planned.batch.invoice_no || batchId} (${planned.batch.line_count} line${planned.batch.line_count === 1 ? '' : 's'})`,
        summary: `Recorded Wood purchase invoice (${planned.batch.line_count} line${planned.batch.line_count === 1 ? '' : 's'}) totaling ₹${planned.batch.taxable_total} excl. GST`,
        proof: { collection: WOOD_COLLECTIONS.purchaseBatches, documentId: batchId },
        metadata: {
          invoice_batch_id: batchId,
          line_count: planned.batch.line_count,
          taxable_total: planned.batch.taxable_total,
          gst_total: planned.batch.gst_total,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(batchRef, planned.batch);
      for (const ltx of planned.ledgerTxs) {
        tx.set(doc(firestore, WOOD_COLLECTIONS.ledger, ltx.id), ltx);
      }
      for (const updItem of planned.updatedItems) {
        tx.set(doc(firestore, WOOD_COLLECTIONS.items, updItem.id), updItem);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return {
        batch: planned.batch,
        ledgerTxs: planned.ledgerTxs,
        items: planned.updatedItems,
      };
    });
  } catch (error) {
    wrapAndRethrowWoodError(
      error,
      OperationType.WRITE,
      `${WOOD_COLLECTIONS.purchaseBatches}/${batchId}`
    );
  }
}

// ============================================================================
// 4. BOM WOOD RESERVATION, RELEASE, CONSUMPTION & LOCKED-COST RETURNS
// ============================================================================

function syncBomLineQuantities(
  bomData: ProjectBOMRecord | null,
  matcher: { bom_line_id?: string; item_id: string },
  delta: { reserved?: number; issued?: number; returned?: number },
  nowIso: string,
  actorId: string
): ProjectBOMRecord | null {
  if (!bomData || !Array.isArray(bomData.items)) return null;
  let touched = false;
  const nextItems: ProjectBOMLineItem[] = bomData.items.map((line) => {
    const matchesLine =
      (matcher.bom_line_id && line.id === matcher.bom_line_id) ||
      (line.type === 'wood' && (line.material_id === matcher.item_id || line.id === matcher.item_id));
    if (!matchesLine || touched) return line;
    touched = true;
    const nextReserved = roundQty(
      Math.max(0, (Number(line.reserved_qty) || 0) + (delta.reserved || 0))
    );
    const nextIssued = roundQty(
      Math.max(0, (Number(line.issued_qty) || 0) + (delta.issued || 0))
    );
    const nextReturned = roundQty(
      Math.max(0, (Number(line.returned_qty) || 0) + (delta.returned || 0))
    );
    return {
      ...line,
      reserved_qty: nextReserved,
      issued_qty: nextIssued,
      returned_qty: nextReturned,
      updated_at: nowIso,
    };
  });
  if (!touched) return null;
  return {
    ...bomData,
    items: nextItems,
    updated_at: nowIso,
    updated_by: actorId,
  };
}

export interface ReserveWoodInput extends WoodActorContext {
  tx_id?: string;
  item_id: string;
  order_id: string;
  order_line_id?: string;
  article_no: string;
  product_name?: string;
  bom_line_id?: string;
  quantity: number;
  transaction_date?: string;
  notes?: string;
}

export async function reserveWoodForBomTransaction(
  input: ReserveWoodInput
): Promise<{
  item: WoodItemV2;
  allocation: WoodAllocation;
  ledgerTx: WoodLedgerTransaction;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'reserve wood stock for BOM');

  const orderId = (input.order_id || '').trim();
  if (!orderId) throw new Error('ORDER_REQUIRED: Order ID is required for Wood BOM reservation.');
  const orderLineId = (input.order_line_id || orderId).trim();
  const txId = (input.tx_id || generateSafeFirestoreId('wd_res')).trim();
  const allocId = buildWoodAllocationId(orderId, orderLineId, input.item_id);
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const allocRef = doc(firestore, WOOD_COLLECTIONS.allocations, allocId);
  const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, txId);
  const bomRef = doc(firestore, WOOD_COLLECTIONS.boms, orderId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'reserve wood stock for BOM');

      const [itemSnap, allocSnap, txSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        tx.get(allocRef),
        tx.get(txRef),
        tx.get(bomRef),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${txId}" already exists.`);
      }

      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });
      const existingAlloc = allocSnap.exists()
        ? ({ ...(allocSnap.data() as WoodAllocation), id: allocSnap.id } as WoodAllocation)
        : null;

      const validated = validateWoodReserve(current, input.quantity);
      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const state = toWoodValuationState(current);
      const rate = roundRate(state.avg_unit_cost || current.unit_cost || 0);
      const reservedBefore = roundQty(current.reserved_stock || 0);

      const ledgerTx: WoodLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'RESERVE',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: validated.quantity,
        signed_quantity: 0,
        reserved_delta: validated.quantity,
        reserved_before: reservedBefore,
        reserved_after: validated.nextReservedStock,
        unit_cost: rate,
        total_cost_excl_gst: roundCurrency(validated.quantity * rate),
        order_id: orderId,
        order_line_id: orderLineId,
        article_no: (input.article_no || orderId).trim(),
        ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : {}),
        allocation_id: allocId,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        stock_before: state.available_stock,
        stock_after: state.available_stock,
        avg_cost_before: state.avg_unit_cost,
        avg_cost_after: state.avg_unit_cost,
        stock_value_before: state.stock_value,
        stock_value_after: state.stock_value,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const nextAlloc: WoodAllocation = existingAlloc
        ? {
            ...existingAlloc,
            reserved_quantity: roundQty((existingAlloc.reserved_quantity || 0) + validated.quantity),
            ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : {}),
            last_tx_id: txId,
            updated_at: nowIso,
          }
        : {
            id: allocId,
            item_id: current.id,
            ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
            item_name: current.name,
            order_id: orderId,
            order_line_id: orderLineId,
            article_no: (input.article_no || orderId).trim(),
            ...(input.product_name ? { product_name: input.product_name } : {}),
            ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : {}),
            reserved_quantity: validated.quantity,
            issued_quantity: 0,
            returned_quantity: 0,
            remaining_returnable_quantity: 0,
            locked_unit_cost: rate,
            is_reversed: false,
            last_tx_id: txId,
            created_at: nowIso,
            created_by: ctx.userId,
            updated_at: nowIso,
          };

      const updatedItem: WoodItemV2 = {
        ...current,
        reserved_stock: validated.nextReservedStock,
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const nextBom = bomSnap.exists()
        ? syncBomLineQuantities(
            bomSnap.data() as ProjectBOMRecord,
            { bom_line_id: input.bom_line_id, item_id: current.id },
            { reserved: validated.quantity },
            nowIso,
            ctx.userId
          )
        : null;

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${current.name} → ${input.article_no || orderId}`,
        summary: `Reserved ${validated.quantity} ${current.unit} of "${current.name}" for ${input.article_no || orderId}`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'RESERVE',
          order_id: orderId,
          quantity: validated.quantity,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(txRef, ledgerTx);
      tx.set(allocRef, nextAlloc);
      tx.set(itemRef, updatedItem);
      if (nextBom) {
        tx.set(bomRef, nextBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, allocation: nextAlloc, ledgerTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface ReleaseWoodReservationInput extends WoodActorContext {
  tx_id?: string;
  item_id: string;
  order_id: string;
  order_line_id?: string;
  article_no: string;
  bom_line_id?: string;
  quantity: number;
  reason?: string;
  transaction_date?: string;
}

export async function releaseWoodReservationTransaction(
  input: ReleaseWoodReservationInput
): Promise<{
  item: WoodItemV2;
  allocation: WoodAllocation;
  ledgerTx: WoodLedgerTransaction;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'release reserved wood stock');

  const orderId = (input.order_id || '').trim();
  const orderLineId = (input.order_line_id || orderId).trim();
  const txId = (input.tx_id || generateSafeFirestoreId('wd_rel')).trim();
  const allocId = buildWoodAllocationId(orderId, orderLineId, input.item_id);
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const allocRef = doc(firestore, WOOD_COLLECTIONS.allocations, allocId);
  const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, txId);
  const bomRef = doc(firestore, WOOD_COLLECTIONS.boms, orderId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'release reserved wood stock');

      const [itemSnap, allocSnap, txSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        tx.get(allocRef),
        tx.get(txRef),
        tx.get(bomRef),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      if (!allocSnap.exists()) {
        throw new Error(`ALLOCATION_NOT_FOUND: No wood reservation exists for order "${orderId}".`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${txId}" already exists.`);
      }

      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });
      const existingAlloc = { ...(allocSnap.data() as WoodAllocation), id: allocSnap.id };
      const validated = validateWoodRelease(current, existingAlloc, input.quantity);

      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const state = toWoodValuationState(current);
      const rate = roundRate(state.avg_unit_cost || current.unit_cost || 0);
      const reservedBefore = roundQty(current.reserved_stock || 0);

      const ledgerTx: WoodLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'RELEASE',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: validated.quantity,
        signed_quantity: 0,
        reserved_delta: -validated.quantity,
        reserved_before: reservedBefore,
        reserved_after: validated.nextItemReserved,
        unit_cost: rate,
        total_cost_excl_gst: roundCurrency(validated.quantity * rate),
        order_id: orderId,
        order_line_id: orderLineId,
        article_no: (input.article_no || existingAlloc.article_no || orderId).trim(),
        ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : {}),
        allocation_id: allocId,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        stock_before: state.available_stock,
        stock_after: state.available_stock,
        avg_cost_before: state.avg_unit_cost,
        avg_cost_after: state.avg_unit_cost,
        stock_value_before: state.stock_value,
        stock_value_after: state.stock_value,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const nextAlloc: WoodAllocation = {
        ...existingAlloc,
        reserved_quantity: validated.nextAllocationReserved,
        last_tx_id: txId,
        updated_at: nowIso,
      };

      const updatedItem: WoodItemV2 = {
        ...current,
        reserved_stock: validated.nextItemReserved,
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const nextBom = bomSnap.exists()
        ? syncBomLineQuantities(
            bomSnap.data() as ProjectBOMRecord,
            { bom_line_id: input.bom_line_id, item_id: current.id },
            { reserved: -validated.quantity },
            nowIso,
            ctx.userId
          )
        : null;

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${current.name} ← ${existingAlloc.article_no}`,
        summary: `Released ${validated.quantity} ${current.unit} reservation of "${current.name}" from ${existingAlloc.article_no}`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'RELEASE',
          order_id: orderId,
          quantity: validated.quantity,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(txRef, ledgerTx);
      tx.set(allocRef, nextAlloc);
      tx.set(itemRef, updatedItem);
      if (nextBom) {
        tx.set(bomRef, nextBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, allocation: nextAlloc, ledgerTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface ConsumeWoodInput extends WoodActorContext {
  tx_id?: string;
  item_id: string;
  quantity: number;
  order_id?: string;
  order_line_id?: string;
  article_no?: string;
  product_name?: string;
  bom_line_id?: string;
  transaction_date?: string;
  notes?: string;
}

export async function consumeWoodForBomTransaction(
  input: ConsumeWoodInput
): Promise<{
  item: WoodItemV2;
  allocation: WoodAllocation;
  ledgerTx: WoodLedgerTransaction;
  consumptionLog: ConsumptionLog;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'consume / issue wood stock');

  const txId = (input.tx_id || generateSafeFirestoreId('wd_con')).trim();
  const hasOrder = Boolean(input.order_id && input.order_id.trim());
  const orderId = hasOrder ? input.order_id!.trim() : 'WORKSHOP_DIRECT';
  const orderLineId = hasOrder ? (input.order_line_id || orderId).trim() : txId;
  const allocId = buildWoodAllocationId(orderId, orderLineId, input.item_id);
  const logId = generateSafeFirestoreId('wdlog');
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const allocRef = doc(firestore, WOOD_COLLECTIONS.allocations, allocId);
  const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, txId);
  const logRef = doc(firestore, WOOD_COLLECTIONS.consumptionLogs, logId);
  const bomRef = hasOrder ? doc(firestore, WOOD_COLLECTIONS.boms, orderId) : null;

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'consume / issue wood stock');

      const [itemSnap, allocSnap, txSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        tx.get(allocRef),
        tx.get(txRef),
        bomRef ? tx.get(bomRef) : Promise.resolve(null),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${txId}" already exists.`);
      }

      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });
      const existingAlloc = allocSnap.exists()
        ? ({ ...(allocSnap.data() as WoodAllocation), id: allocSnap.id } as WoodAllocation)
        : null;

      const validated = validateWoodConsumption(current, existingAlloc, input.quantity);
      const state = toWoodValuationState(current);
      const lockedRate = roundRate(
        state.avg_unit_cost > 0
          ? state.avg_unit_cost
          : state.latest_unit_cost > 0
          ? state.latest_unit_cost
          : Math.max(0, Number(current.unit_cost) || 0)
      );

      const step = applyStockOutflow(state, validated.quantity, lockedRate);
      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const reservedBefore = roundQty(current.reserved_stock || 0);
      const reservedDelta = validated.consumedFromReserved > 0 ? -validated.consumedFromReserved : 0;
      const cleanArticle = (input.article_no || (hasOrder ? orderId : 'WORKSHOP-DIRECT')).trim();

      const ledgerTx: WoodLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'CONSUMPTION',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: validated.quantity,
        signed_quantity: -validated.quantity,
        reserved_delta: reservedDelta,
        reserved_before: reservedBefore,
        reserved_after: validated.nextReservedStock,
        unit_cost: lockedRate,
        total_cost_excl_gst: step.total_cost_excl_gst,
        ...(hasOrder ? { order_id: orderId, order_line_id: orderLineId } : {}),
        article_no: cleanArticle,
        ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : {}),
        allocation_id: allocId,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        stock_before: step.stock_before,
        stock_after: step.stock_after,
        avg_cost_before: step.avg_cost_before,
        avg_cost_after: step.avg_cost_after,
        stock_value_before: step.stock_value_before,
        stock_value_after: step.stock_value_after,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const prevIssued = roundQty(existingAlloc?.issued_quantity || 0);
      const prevReturned = roundQty(existingAlloc?.returned_quantity || 0);
      const prevOpenRemaining = roundQty(existingAlloc?.remaining_returnable_quantity || 0);
      const prevLockedRate = roundRate(existingAlloc?.locked_unit_cost || 0);
      const nextIssued = roundQty(prevIssued + validated.quantity);
      const nextOpenRemaining = roundQty(Math.max(0, nextIssued - prevReturned));
      const nextLockedRate =
        prevOpenRemaining > 0 && nextOpenRemaining > 0
          ? roundRate(
              (prevOpenRemaining * prevLockedRate + validated.quantity * lockedRate) /
                (prevOpenRemaining + validated.quantity)
            )
          : lockedRate;

      const nextAlloc: WoodAllocation = {
        id: allocId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        order_id: orderId,
        order_line_id: orderLineId,
        article_no: cleanArticle,
        ...(input.product_name ? { product_name: input.product_name } : existingAlloc?.product_name ? { product_name: existingAlloc.product_name } : {}),
        ...(input.bom_line_id ? { bom_line_id: input.bom_line_id } : existingAlloc?.bom_line_id ? { bom_line_id: existingAlloc.bom_line_id } : {}),
        reserved_quantity: roundQty(
          Math.max(0, (existingAlloc?.reserved_quantity || 0) - validated.consumedFromReserved)
        ),
        issued_quantity: nextIssued,
        returned_quantity: prevReturned,
        remaining_returnable_quantity: nextOpenRemaining,
        locked_unit_cost: nextLockedRate,
        is_reversed: false,
        last_tx_id: txId,
        created_at: existingAlloc?.created_at || nowIso,
        created_by: existingAlloc?.created_by || ctx.userId,
        updated_at: nowIso,
      };

      const updatedItem: WoodItemV2 = {
        ...current,
        available_stock: step.available_stock,
        reserved_stock: validated.nextReservedStock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        unit_cost: step.avg_unit_cost,
        consumed_qty: roundQty((Number(current.consumed_qty) || 0) + validated.quantity),
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const consumptionLog: ConsumptionLog = {
        id: logId,
        itemName: current.name,
        quantityConsumed: validated.quantity,
        unit: current.unit,
        orderArticleNo: cleanArticle,
        timestamp: nowIso,
      };

      const nextBom =
        bomRef && bomSnap && bomSnap.exists()
          ? syncBomLineQuantities(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: input.bom_line_id, item_id: current.id },
              {
                reserved: -validated.consumedFromReserved,
                issued: validated.quantity,
              },
              nowIso,
              ctx.userId
            )
          : null;

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${current.name} → ${cleanArticle}`,
        summary: `Consumed ${validated.quantity} ${current.unit} of "${current.name}" for ${cleanArticle} @ ₹${lockedRate}`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'CONSUMPTION',
          quantity: validated.quantity,
          from_reserved: validated.consumedFromReserved,
          from_free: validated.consumedFromFree,
          locked_unit_cost: lockedRate,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(txRef, ledgerTx);
      tx.set(allocRef, nextAlloc);
      tx.set(itemRef, updatedItem);
      tx.set(logRef, consumptionLog);
      if (bomRef && nextBom) {
        tx.set(bomRef, nextBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, allocation: nextAlloc, ledgerTx, consumptionLog };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface ReturnWoodInput extends WoodActorContext {
  tx_id?: string;
  allocation_id: string;
  quantity: number;
  reason: string;
  transaction_date?: string;
  notes?: string;
}

export async function returnWoodAgainstAllocationTransaction(
  input: ReturnWoodInput
): Promise<{
  item: WoodItemV2;
  allocation: WoodAllocation;
  ledgerTx: WoodLedgerTransaction;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'return unused wood stock');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('RETURN_REASON_REQUIRED: Returning wood material requires a descriptive reason.');
  }

  const txId = (input.tx_id || generateSafeFirestoreId('wd_ret')).trim();
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || getISTDateString();

  const allocRef = doc(firestore, WOOD_COLLECTIONS.allocations, input.allocation_id);
  const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, txId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'return unused wood stock');

      const [allocSnap, txSnap] = await Promise.all([tx.get(allocRef), tx.get(txRef)]);
      if (!allocSnap.exists()) {
        throw new Error(`ALLOCATION_NOT_FOUND: Wood allocation "${input.allocation_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Return transaction "${txId}" already exists.`);
      }

      const alloc = { ...(allocSnap.data() as WoodAllocation), id: allocSnap.id };
      const itemRef = doc(firestore, WOOD_COLLECTIONS.items, alloc.item_id);
      const hasOrderBom = alloc.order_id && alloc.order_id !== 'WORKSHOP_DIRECT';
      const bomRef = hasOrderBom ? doc(firestore, WOOD_COLLECTIONS.boms, alloc.order_id) : null;

      const [itemSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        bomRef ? tx.get(bomRef) : Promise.resolve(null),
      ]);
      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${alloc.item_id}" does not exist.`);
      }
      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });

      const validated = validateWoodReturn(alloc, input.quantity);
      const qty = roundQty(Number(input.quantity));
      const step = applyStockInflow(toWoodValuationState(current), qty, validated.locked_unit_cost);
      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;

      const ledgerTx: WoodLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'RETURN',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: qty,
        signed_quantity: qty,
        unit_cost: validated.locked_unit_cost,
        total_cost_excl_gst: validated.total_return_cost,
        ...(hasOrderBom ? { order_id: alloc.order_id, order_line_id: alloc.order_line_id } : {}),
        article_no: alloc.article_no,
        ...(alloc.bom_line_id ? { bom_line_id: alloc.bom_line_id } : {}),
        allocation_id: alloc.id,
        reason,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        stock_before: step.stock_before,
        stock_after: step.stock_after,
        avg_cost_before: step.avg_cost_before,
        avg_cost_after: step.avg_cost_after,
        stock_value_before: step.stock_value_before,
        stock_value_after: step.stock_value_after,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const nextAlloc: WoodAllocation = {
        ...alloc,
        returned_quantity: validated.new_returned_quantity,
        remaining_returnable_quantity: validated.new_remaining_returnable_quantity,
        last_tx_id: txId,
        updated_at: nowIso,
      };

      const updatedItem: WoodItemV2 = {
        ...current,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        unit_cost: step.avg_unit_cost,
        returned_qty: roundQty((Number(current.returned_qty) || 0) + qty),
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const nextBom =
        bomRef && bomSnap && bomSnap.exists()
          ? syncBomLineQuantities(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: alloc.bom_line_id, item_id: current.id },
              { returned: qty },
              nowIso,
              ctx.userId
            )
          : null;

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${current.name} ← ${alloc.article_no}`,
        summary: `Returned ${qty} ${current.unit} of "${current.name}" from ${alloc.article_no} @ ₹${validated.locked_unit_cost} (${reason})`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'RETURN',
          quantity: qty,
          locked_unit_cost: validated.locked_unit_cost,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(txRef, ledgerTx);
      tx.set(allocRef, nextAlloc);
      tx.set(itemRef, updatedItem);
      if (bomRef && nextBom) {
        tx.set(bomRef, nextBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, allocation: nextAlloc, ledgerTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${txId}`);
  }
}

// ============================================================================
// 5. WOOD ADJUSTMENT & ADMIN REVERSALS
// ============================================================================

export interface RecordWoodAdjustmentInput extends WoodActorContext {
  tx_id?: string;
  item_id: string;
  signed_quantity: number;
  reason: string;
  unit_cost_override?: number;
  transaction_date?: string;
  notes?: string;
}

export async function recordWoodAdjustmentTransaction(
  input: RecordWoodAdjustmentInput
): Promise<{ item: WoodItemV2; ledgerTx: WoodLedgerTransaction }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'record wood stock adjustment');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('ADJUSTMENT_REASON_REQUIRED: Stock adjustments require an audit reason.');
  }

  const signedQty = roundQty(Number(input.signed_quantity));
  if (!Number.isFinite(signedQty) || Math.abs(signedQty) <= QTY_EPSILON) {
    throw new Error('INVALID_ADJUSTMENT_QTY: Adjustment quantity cannot be zero.');
  }

  const txId = (input.tx_id || generateSafeFirestoreId('wd_adj')).trim();
  const txDate = input.transaction_date || getISTDateString();
  const nowIso = new Date().toISOString();

  const itemRef = doc(firestore, WOOD_COLLECTIONS.items, input.item_id);
  const txRef = doc(firestore, WOOD_COLLECTIONS.ledger, txId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'record wood stock adjustment');

      const [itemSnap, txSnap] = await Promise.all([tx.get(itemRef), tx.get(txRef)]);
      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Adjustment transaction "${txId}" already exists.`);
      }

      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });

      const { signed_quantity: validatedSignedQty, reason: validatedReason } =
        validateWoodAdjustment(current, signedQty, reason);
      void validatedSignedQty;
      void validatedReason;

      const state = toWoodValuationState(current);
      const effectiveRate = roundRate(
        input.unit_cost_override !== undefined && input.unit_cost_override >= 0
          ? input.unit_cost_override
          : state.avg_unit_cost > 0
          ? state.avg_unit_cost
          : state.latest_unit_cost
      );

      const step =
        signedQty > 0
          ? applyStockInflow(state, signedQty, effectiveRate)
          : applyStockOutflow(state, Math.abs(signedQty), effectiveRate);

      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const ledgerTx: WoodLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'ADJUSTMENT',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: roundQty(Math.abs(signedQty)),
        signed_quantity: signedQty,
        unit_cost: effectiveRate,
        total_cost_excl_gst: step.total_cost_excl_gst,
        reason,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        stock_before: step.stock_before,
        stock_after: step.stock_after,
        avg_cost_before: step.avg_cost_before,
        avg_cost_after: step.avg_cost_after,
        stock_value_before: step.stock_value_before,
        stock_value_after: step.stock_value_after,
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        created_by_role: String(ctx.actor.role || 'staff'),
      };

      const updatedItem: WoodItemV2 = {
        ...current,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        unit_cost: step.avg_unit_cost,
        adjusted_qty: roundQty((Number(current.adjusted_qty) || 0) + signedQty),
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: current.name,
        summary: `Adjusted "${current.name}" by ${signedQty > 0 ? `+${signedQty}` : signedQty} ${current.unit} (${reason})`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'ADJUSTMENT',
          signed_quantity: signedQty,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(txRef, ledgerTx);
      tx.set(itemRef, updatedItem);
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, ledgerTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${txId}`);
  }
}

export async function reverseWoodLedgerTransaction(
  input: WoodActorContext & {
    original_tx_id: string;
    reversal_reason: string;
    transaction_date?: string;
    history_limit?: number;
  }
): Promise<{
  item: WoodItemV2;
  reversalTx: WoodLedgerTransaction;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodAdmin(preCtx, 'reverse wood ledger transactions');

  const reversalReason = (input.reversal_reason || '').trim();
  if (reversalReason.length < 3) {
    throw new Error('REVERSAL_REASON_REQUIRED: Reversing a wood ledger entry requires an audit reason.');
  }

  const historyLimit = Math.max(
    1,
    Math.floor(input.history_limit ?? MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY)
  );
  const origTxId = String(input.original_tx_id || '').trim();
  const revTxId = buildReversalTxId(origTxId);
  const txDate = input.transaction_date || getISTDateString();
  const nowIso = new Date().toISOString();

  const origTxRef = doc(firestore, WOOD_COLLECTIONS.ledger, origTxId);
  const revTxRef = doc(firestore, WOOD_COLLECTIONS.ledger, revTxId);

  let preOrigItemId: string | null = null;
  let preHistoryIds: string[] = [];

  const preOrigSnap = await getDoc(origTxRef);
  if (preOrigSnap.exists()) {
    const preOrig = preOrigSnap.data() as WoodLedgerTransaction;
    preOrigItemId = preOrig.item_id;
    if (preOrig.tx_type === 'PURCHASE' || preOrig.tx_type === 'OPENING') {
      const histSnap = await getDocs(
        query(
          collection(firestore, WOOD_COLLECTIONS.ledger),
          where('item_id', '==', preOrigItemId),
          orderBy('ledger_sequence', 'asc'),
          limit(historyLimit + 1)
        )
      );
      if (histSnap.docs.length > historyLimit) {
        throw new Error(
          `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Material "${preOrigItemId}" exceeds ${historyLimit} ledger entries.`
        );
      }
      preHistoryIds = histSnap.docs.map((d) => d.id);
    }
  }

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodAdmin(ctx, 'reverse wood ledger transactions');

      const [origSnap, revSnap] = await Promise.all([tx.get(origTxRef), tx.get(revTxRef)]);
      if (!origSnap.exists()) {
        throw new Error(`ORIGINAL_TX_NOT_FOUND: Wood ledger entry "${origTxId}" does not exist.`);
      }
      if (revSnap.exists()) {
        throw new Error(`DUPLICATE_REVERSAL: Entry "${origTxId}" has already been reversed.`);
      }

      const origTx = { ...(origSnap.data() as WoodLedgerTransaction), id: origSnap.id };
      if (
        origTx.tx_type === 'REVERSAL' ||
        origTx.tx_type === 'RESERVE' ||
        origTx.tx_type === 'RELEASE'
      ) {
        throw new Error(
          `CANNOT_REVERSE_TX_TYPE: "${origTx.tx_type}" entries cannot be reversed; use Release for reservations.`
        );
      }
      if (preOrigItemId && preOrigItemId !== origTx.item_id) {
        throw new Error('CONCURRENT_ITEM_MISMATCH: Ledger item mismatch during reversal.');
      }

      const itemRef = doc(firestore, WOOD_COLLECTIONS.items, origTx.item_id);
      const allocRef = origTx.allocation_id
        ? doc(firestore, WOOD_COLLECTIONS.allocations, origTx.allocation_id)
        : null;
      const hasOrderBom = origTx.order_id && origTx.order_id !== 'WORKSHOP_DIRECT';
      const bomRef = hasOrderBom ? doc(firestore, WOOD_COLLECTIONS.boms, origTx.order_id!) : null;
      const batchRef =
        origTx.tx_type === 'PURCHASE' && origTx.invoice_batch_id
          ? doc(firestore, WOOD_COLLECTIONS.purchaseBatches, origTx.invoice_batch_id)
          : null;
      const historyRefs =
        origTx.tx_type === 'PURCHASE' || origTx.tx_type === 'OPENING'
          ? preHistoryIds.map((id) => doc(firestore, WOOD_COLLECTIONS.ledger, id))
          : [];

      const [itemSnap, allocSnap, bomSnap, batchSnap, ...historySnaps] = await Promise.all([
        tx.get(itemRef),
        allocRef ? tx.get(allocRef) : Promise.resolve(null),
        bomRef ? tx.get(bomRef) : Promise.resolve(null),
        batchRef ? tx.get(batchRef) : Promise.resolve(null),
        ...historyRefs.map((r) => tx.get(r)),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Wood material "${origTx.item_id}" does not exist.`);
      }
      const current = normalizeWoodItemForUI({
        ...(itemSnap.data() as Omit<WoodItem, 'id'>),
        id: itemSnap.id,
      });

      const currentAlloc: WoodAllocation | null =
        allocSnap && allocSnap.exists()
          ? ({ ...(allocSnap.data() as WoodAllocation), id: allocSnap.id } as WoodAllocation)
          : null;

      const currentBatch: WoodPurchaseBatch | null =
        batchSnap && batchSnap.exists()
          ? ({ ...(batchSnap.data() as WoodPurchaseBatch), id: batchSnap.id } as WoodPurchaseBatch)
          : null;

      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const reversibleType = origTx.tx_type as WoodReversibleTxType;
      const stateBefore = toWoodValuationState(current);

      let reversalTx: WoodLedgerTransaction;
      let updatedItem: WoodItemV2;
      let updatedAlloc: WoodAllocation | null = currentAlloc;
      let updatedBom: ProjectBOMRecord | null = null;
      let updatedBatch: WoodPurchaseBatch | null = null;

      if (origTx.tx_type === 'PURCHASE' || origTx.tx_type === 'OPENING') {
        const readHistory = historySnaps
          .filter((s) => s.exists())
          .map((s) => ({ ...(s.data() as WoodLedgerTransaction), id: s.id }));
        verifyWoodPurchaseReversalHistoryConsistency(current, readHistory, origTx.id, historyLimit);

        const draftReversal: WoodLedgerTransaction = {
          id: revTxId,
          item_id: current.id,
          ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
          item_name: current.name,
          tx_type: 'REVERSAL',
          ledger_sequence: nextSeq,
          transaction_date: txDate,
          quantity: origTx.quantity,
          signed_quantity: roundQty(-origTx.signed_quantity),
          unit_cost: origTx.unit_cost,
          total_cost_excl_gst: origTx.total_cost_excl_gst,
          ...(origTx.invoice_batch_id ? { invoice_batch_id: origTx.invoice_batch_id } : {}),
          ...(origTx.invoice_no ? { invoice_no: origTx.invoice_no } : {}),
          reversed_tx_id: origTx.id,
          reversed_tx_type: reversibleType,
          reversal_reason: reversalReason,
          stock_before: stateBefore.available_stock,
          stock_after: stateBefore.available_stock,
          avg_cost_before: stateBefore.avg_unit_cost,
          avg_cost_after: stateBefore.avg_unit_cost,
          stock_value_before: stateBefore.stock_value,
          stock_value_after: stateBefore.stock_value,
          created_at: nowIso,
          created_by: ctx.userId,
          created_by_name: ctx.userDoc.name || ctx.userId,
          created_by_role: String(ctx.actor.role || 'staff'),
        };

        const replay = replayWoodItemLedger([...readHistory, draftReversal], 0);
        if (replay.available_stock + QTY_EPSILON < replay.reserved_stock) {
          throw new Error(
            `RESERVED_STOCK_PROTECTION: Reversing ${origTx.tx_type} would reduce physical stock (${replay.available_stock}) below reserved stock (${replay.reserved_stock}). Release BOM reservations first.`
          );
        }

        reversalTx = {
          ...draftReversal,
          stock_after: replay.available_stock,
          avg_cost_after: replay.avg_unit_cost,
          stock_value_after: replay.stock_value,
        };

        updatedItem = {
          ...current,
          available_stock: replay.available_stock,
          reserved_stock: replay.reserved_stock,
          stock_value: replay.stock_value,
          avg_unit_cost: replay.avg_unit_cost,
          unit_cost: replay.unit_cost,
          opening_qty: replay.opening_qty,
          purchased_qty: replay.purchased_qty,
          consumed_qty: replay.consumed_qty,
          returned_qty: replay.returned_qty,
          adjusted_qty: replay.adjusted_qty,
          first_purchase_rate: replay.first_purchase_rate,
          previous_purchase_rate: replay.previous_purchase_rate,
          latest_unit_cost: replay.latest_unit_cost,
          latest_purchase_date: replay.latest_purchase_date,
          purchase_count: replay.purchase_count,
          ledger_sequence: nextSeq,
          last_ledger_tx_id: revTxId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };

        if (currentBatch) {
          const nextReversedIds = Array.from(
            new Set([...(currentBatch.reversed_tx_ids || []), revTxId])
          );
          const allReversed =
            (currentBatch.tx_ids || []).length > 0 &&
            currentBatch.tx_ids.every((tid) => nextReversedIds.includes(buildReversalTxId(tid)));
          updatedBatch = {
            ...currentBatch,
            status: allReversed ? 'Reversed' : 'Partially Reversed',
            reversed_tx_ids: nextReversedIds,
            ...(allReversed
              ? {
                  reversed_at: nowIso,
                  reversed_by: ctx.userId,
                  reversal_reason: reversalReason,
                }
              : {}),
          };
        }
      } else {
        const oppositeSigned = roundQty(-origTx.signed_quantity);
        const oppositeReservedDelta =
          typeof origTx.reserved_delta === 'number' && origTx.reserved_delta !== 0
            ? roundQty(-origTx.reserved_delta)
            : 0;
        const nextReservedStock = roundQty(
          Math.max(0, (current.reserved_stock || 0) + oppositeReservedDelta)
        );

        const step =
          oppositeSigned >= 0
            ? applyStockInflow(stateBefore, oppositeSigned, origTx.unit_cost, {
                allowZeroOpening: oppositeSigned === 0,
              })
            : applyStockOutflow(stateBefore, Math.abs(oppositeSigned), origTx.unit_cost);

        if (step.available_stock + QTY_EPSILON < nextReservedStock) {
          throw new Error(
            `RESERVED_STOCK_PROTECTION: Reversal would drop physical stock (${step.available_stock}) below reserved stock (${nextReservedStock}).`
          );
        }

        if (origTx.tx_type === 'CONSUMPTION' && currentAlloc) {
          const nextIssued = roundQty(currentAlloc.issued_quantity - origTx.quantity);
          if (nextIssued + QTY_EPSILON < currentAlloc.returned_quantity) {
            throw new Error(
              `CONSUMPTION_HAS_RETURNS_MUST_REVERSE_RETURNS_FIRST: Reverse returns on "${currentAlloc.article_no}" before reversing consumption.`
            );
          }
          updatedAlloc = {
            ...currentAlloc,
            reserved_quantity: roundQty(
              Math.max(0, (currentAlloc.reserved_quantity || 0) + oppositeReservedDelta)
            ),
            issued_quantity: Math.max(0, nextIssued),
            remaining_returnable_quantity: roundQty(
              Math.max(0, Math.max(0, nextIssued) - currentAlloc.returned_quantity)
            ),
            last_tx_id: revTxId,
            updated_at: nowIso,
          };
          if (bomSnap && bomSnap.exists()) {
            updatedBom = syncBomLineQuantities(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: origTx.bom_line_id, item_id: current.id },
              {
                reserved: oppositeReservedDelta,
                issued: -origTx.quantity,
              },
              nowIso,
              ctx.userId
            );
          }
        } else if (origTx.tx_type === 'RETURN' && currentAlloc) {
          const nextReturned = roundQty(
            Math.max(0, currentAlloc.returned_quantity - origTx.quantity)
          );
          updatedAlloc = {
            ...currentAlloc,
            returned_quantity: nextReturned,
            remaining_returnable_quantity: roundQty(
              Math.max(0, currentAlloc.issued_quantity - nextReturned)
            ),
            last_tx_id: revTxId,
            updated_at: nowIso,
          };
          if (bomSnap && bomSnap.exists()) {
            updatedBom = syncBomLineQuantities(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: origTx.bom_line_id, item_id: current.id },
              { returned: -origTx.quantity },
              nowIso,
              ctx.userId
            );
          }
        }

        reversalTx = {
          id: revTxId,
          item_id: current.id,
          ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
          item_name: current.name,
          tx_type: 'REVERSAL',
          ledger_sequence: nextSeq,
          transaction_date: txDate,
          quantity: origTx.quantity,
          signed_quantity: oppositeSigned,
          ...(oppositeReservedDelta !== 0
            ? {
                reserved_delta: oppositeReservedDelta,
                reserved_before: roundQty(current.reserved_stock || 0),
                reserved_after: nextReservedStock,
              }
            : {}),
          unit_cost: origTx.unit_cost,
          total_cost_excl_gst: origTx.total_cost_excl_gst,
          reversed_tx_id: origTx.id,
          reversed_tx_type: reversibleType,
          reversal_reason: reversalReason,
          ...(origTx.allocation_id ? { allocation_id: origTx.allocation_id } : {}),
          ...(origTx.order_id ? { order_id: origTx.order_id, order_line_id: origTx.order_line_id, article_no: origTx.article_no } : {}),
          stock_before: step.stock_before,
          stock_after: step.stock_after,
          avg_cost_before: step.avg_cost_before,
          avg_cost_after: step.avg_cost_after,
          stock_value_before: step.stock_value_before,
          stock_value_after: step.stock_value_after,
          created_at: nowIso,
          created_by: ctx.userId,
          created_by_name: ctx.userDoc.name || ctx.userId,
          created_by_role: String(ctx.actor.role || 'staff'),
        };

        updatedItem = {
          ...current,
          available_stock: step.available_stock,
          reserved_stock: nextReservedStock,
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
          unit_cost: step.avg_unit_cost,
          ...(origTx.tx_type === 'CONSUMPTION'
            ? {
                consumed_qty: roundQty(
                  Math.max(0, (Number(current.consumed_qty) || 0) - origTx.quantity)
                ),
              }
            : origTx.tx_type === 'RETURN'
            ? {
                returned_qty: roundQty(
                  Math.max(0, (Number(current.returned_qty) || 0) - origTx.quantity)
                ),
              }
            : {
                adjusted_qty: roundQty((Number(current.adjusted_qty) || 0) + oppositeSigned),
              }),
          ledger_sequence: nextSeq,
          last_ledger_tx_id: revTxId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };
      }

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_wood',
        entityId: current.id,
        entityLabel: `${current.name} (${origTx.tx_type} Reversal)`,
        summary: `Reversed Wood ${origTx.tx_type} (${origTx.id}) on "${current.name}": ${reversalReason}`,
        proof: { collection: WOOD_COLLECTIONS.items, documentId: current.id },
        metadata: {
          rev_tx_id: revTxId,
          reversed_tx_id: origTx.id,
          reversed_tx_type: origTx.tx_type,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(revTxRef, reversalTx);
      tx.set(itemRef, updatedItem);
      if (allocRef && updatedAlloc) {
        tx.set(allocRef, updatedAlloc);
      }
      if (bomRef && updatedBom) {
        tx.set(bomRef, updatedBom);
      }
      if (batchRef && updatedBatch) {
        tx.set(batchRef, updatedBatch);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, reversalTx };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.ledger}/${revTxId}`);
  }
}

// ============================================================================
// 6. PROJECT BOM PERSISTENCE
// ============================================================================

export async function saveProjectBomTransaction(
  input: WoodActorContext & {
    projectId: string;
    order_id?: string;
    order_line_id?: string;
    article_no?: string;
    items: ProjectBOMLineItem[];
    source_order_units?: number;
    auto_generated_at?: string;
    skipArchivedCheck?: boolean;
  }
): Promise<ProjectBOMRecord> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'save project BOM requirements');

  const projectId = (input.projectId || '').trim();
  if (!projectId) {
    throw new Error('PROJECT_REQUIRED: Project / Order ID is required to save BOM.');
  }

  const bomRef = doc(firestore, WOOD_COLLECTIONS.boms, projectId);
  const nowIso = new Date().toISOString();

  const linkedWoodIds = Array.from(
    new Set(
      (input.items || [])
        .filter((l) => l.type !== 'hardware' && l.material_id)
        .map((l) => String(l.material_id).trim())
        .filter(Boolean)
    )
  );
  const linkedHwIds = Array.from(
    new Set(
      (input.items || [])
        .filter((l) => l.type === 'hardware' && l.material_id)
        .map((l) => String(l.material_id).trim())
        .filter(Boolean)
    )
  );

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'save project BOM requirements');

      const woodRefs = input.skipArchivedCheck
        ? []
        : linkedWoodIds.map((id) => doc(firestore, WOOD_COLLECTIONS.items, id));
      const hwRefs = input.skipArchivedCheck
        ? []
        : linkedHwIds.map((id) => doc(firestore, 'mrp_hardware', id));

      const [snap, ...masterSnaps] = await Promise.all([
        tx.get(bomRef),
        ...woodRefs.map((r) => tx.get(r)),
        ...hwRefs.map((r) => tx.get(r)),
      ]);
      const existed = snap.exists();
      const existingData = existed ? (snap.data() as ProjectBOMRecord) : null;
      const existingLineById = new Map<string, ProjectBOMLineItem>(
        (existingData?.items || []).map((l) => [l.id, l])
      );

      if (!input.skipArchivedCheck) {
        const archivedMasterIds = new Set<string>();
        const archivedNameById = new Map<string, string>();
        masterSnaps.forEach((ms) => {
          if (ms.exists()) {
            const d = ms.data() as { is_archived?: boolean; name?: string };
            if (d.is_archived) {
              archivedMasterIds.add(ms.id);
              archivedNameById.set(ms.id, d.name || ms.id);
            }
          }
        });
        for (const line of input.items || []) {
          if (!line.material_id || !archivedMasterIds.has(line.material_id)) continue;
          const prev = existingLineById.get(line.id);
          const isNewlyLinkedOrIncreased =
            !prev ||
            prev.material_id !== line.material_id ||
            Number(line.required_qty) > Number(prev.required_qty);
          if (isNewlyLinkedOrIncreased) {
            throw new Error(
              `ITEM_ARCHIVED: Cannot link or increase BOM requirement for archived material "${archivedNameById.get(line.material_id)}".`
            );
          }
        }
      }

      const sanitizedItems: ProjectBOMLineItem[] = (input.items || []).map((line) => ({
        id: String(line.id || generateSafeFirestoreId('bomline')),
        ...(line.material_id ? { material_id: line.material_id } : {}),
        name: String(line.name || '').trim(),
        type: line.type === 'hardware' ? 'hardware' : 'wood',
        ...(line.order_line_id ? { order_line_id: line.order_line_id } : {}),
        required_qty: roundQty(Math.max(0.0001, Number(line.required_qty) || 0)),
        ...(typeof line.per_unit_qty === 'number' && line.per_unit_qty > 0
          ? { per_unit_qty: roundQty(line.per_unit_qty) }
          : {}),
        ...(typeof line.scaled_from_units === 'number' && line.scaled_from_units > 0
          ? { scaled_from_units: Math.max(1, Math.round(line.scaled_from_units)) }
          : {}),
        reserved_qty: roundQty(Math.max(0, Number(line.reserved_qty) || 0)),
        issued_qty: roundQty(Math.max(0, Number(line.issued_qty) || 0)),
        returned_qty: roundQty(Math.max(0, Number(line.returned_qty) || 0)),
        unit: String(line.unit || 'pcs').trim(),
        ...(line.notes ? { notes: line.notes.trim() } : {}),
        ...(typeof line.is_auto_generated === 'boolean'
          ? { is_auto_generated: line.is_auto_generated }
          : {}),
        ...(typeof line.is_manually_edited === 'boolean'
          ? { is_manually_edited: line.is_manually_edited }
          : {}),
        ...(line.auto_key ? { auto_key: line.auto_key } : {}),
        updated_at: line.updated_at || nowIso,
      }));

      const record: ProjectBOMRecord = {
        projectId,
        ...(input.order_id ? { order_id: input.order_id } : { order_id: projectId }),
        ...(input.order_line_id ? { order_line_id: input.order_line_id } : {}),
        ...(input.article_no ? { article_no: input.article_no } : {}),
        items: sanitizedItems,
        ...(typeof input.source_order_units === 'number'
          ? { source_order_units: input.source_order_units }
          : typeof existingData?.source_order_units === 'number'
          ? { source_order_units: existingData.source_order_units }
          : {}),
        ...(input.auto_generated_at
          ? { auto_generated_at: input.auto_generated_at }
          : existingData?.auto_generated_at
          ? { auto_generated_at: existingData.auto_generated_at }
          : {}),
        ...(existingData?.last_hw_tx_id ? { last_hw_tx_id: existingData.last_hw_tx_id } : {}),
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: existed ? 'UPDATE' : 'CREATE',
        entityType: 'mrp_bom',
        entityId: projectId,
        entityLabel: input.article_no || projectId,
        summary: `Updated BOM for ${input.article_no || projectId} (${sanitizedItems.length} material line${sanitizedItems.length === 1 ? '' : 's'})`,
        proof: { collection: WOOD_COLLECTIONS.boms, documentId: projectId },
        metadata: {
          line_count: sanitizedItems.length,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(bomRef, record);
      tx.set(activityEntry.ref, activityEntry.data);

      return record;
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, `${WOOD_COLLECTIONS.boms}/${projectId}`);
  }
}

export async function syncOrderFlowBomsTransaction(
  input: WoodActorContext & {
    orders: ReadonlyArray<Order>;
    woodInventory?: ReadonlyArray<WoodItemV2>;
    hardwareInventory?: ReadonlyArray<HardwareItemV2>;
    populateMissingWhenNonEmpty?: boolean;
  }
): Promise<{
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  records: ProjectBOMRecord[];
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertBomAutoInitActor(preCtx, 'initialize OrderFlow project BOMs');

  const lines = extractConfirmedOrderFlowProductLines(input.orders, [], {
    includeDispatched: false,
  });
  if (lines.length === 0) {
    return { createdCount: 0, updatedCount: 0, skippedCount: 0, records: [] };
  }

  let woodInv = input.woodInventory ? [...input.woodInventory] : [];
  let hwInv = input.hardwareInventory ? [...input.hardwareInventory] : [];

  if (woodInv.length === 0) {
    try {
      const wSnap = await getDocs(collection(firestore, WOOD_COLLECTIONS.items));
      woodInv = wSnap.docs.map((d) =>
        normalizeWoodItemForUI({ ...(d.data() as Omit<WoodItem, 'id'>), id: d.id })
      );
    } catch {
      woodInv = [];
    }
  }
  if (hwInv.length === 0) {
    try {
      const hSnap = await getDocs(collection(firestore, 'mrp_hardware'));
      hwInv = hSnap.docs.map((d) => ({ ...(d.data() as HardwareItemV2), id: d.id }));
    } catch {
      hwInv = [];
    }
  }

  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertBomAutoInitActor(ctx, 'initialize OrderFlow project BOMs');
      const fullOperator = isWoodOperatorContext(ctx);

      const bomRefs = lines.map((l) => doc(firestore, WOOD_COLLECTIONS.boms, l.order_id));
      const bomSnaps = await Promise.all(bomRefs.map((r) => tx.get(r)));

      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      const records: ProjectBOMRecord[] = [];
      const pendingWrites: Array<{
        ref: ReturnType<typeof doc>;
        record: ProjectBOMRecord;
        existed: boolean;
        articleNo: string;
        addedCount: number;
        rescaledCount: number;
      }> = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const snap = bomSnaps[i];
        const existed = snap.exists();

        if (existed && !fullOperator) {
          skippedCount += 1;
          continue;
        }

        const existingData = existed ? (snap.data() as ProjectBOMRecord) : null;
        const existingItems = existingData?.items || [];

        const merged = mergeOrScaleAutoBomItems({
          existingItems,
          orderLine: line,
          woodInventory: woodInv,
          hardwareInventory: hwInv,
          nowIso,
          populateMissingWhenNonEmpty: Boolean(input.populateMissingWhenNonEmpty),
        });

        if (!merged.changed || merged.items.length === 0) {
          skippedCount += 1;
          continue;
        }

        const record: ProjectBOMRecord = {
          projectId: line.order_id,
          order_id: line.order_id,
          order_line_id: line.order_line_id,
          article_no: line.article_no,
          items: merged.items,
          source_order_units: line.quantity_units,
          auto_generated_at: existingData?.auto_generated_at || nowIso,
          ...(existingData?.last_hw_tx_id ? { last_hw_tx_id: existingData.last_hw_tx_id } : {}),
          updated_at: nowIso,
          updated_by: ctx.userId,
        };

        pendingWrites.push({
          ref: bomRefs[i],
          record,
          existed,
          articleNo: line.article_no,
          addedCount: merged.addedCount,
          rescaledCount: merged.rescaledCount,
        });
        records.push(record);
      }

      for (const w of pendingWrites) {
        tx.set(w.ref, w.record);
        const activityEntry = buildRuleBoundActivityWrite({
          actor: ctx.actor,
          module: 'mrp',
          action: w.existed ? 'UPDATE' : 'CREATE',
          entityType: 'mrp_bom',
          entityId: w.record.projectId,
          entityLabel: w.articleNo,
          summary: w.existed
            ? `Scaled/synced auto-BOM for ${w.articleNo} (${w.rescaledCount} rescaled, ${w.addedCount} added)`
            : `Auto-generated BOM for ${w.articleNo} (${w.record.items.length} material line${w.record.items.length === 1 ? '' : 's'})`,
          proof: { collection: WOOD_COLLECTIONS.boms, documentId: w.record.projectId },
          metadata: {
            source_order_units: w.record.source_order_units || 1,
            line_count: w.record.items.length,
          },
          firestore,
          authOverride: ctx.session,
        });
        tx.set(activityEntry.ref, activityEntry.data);

        if (w.existed) updatedCount += 1;
        else createdCount += 1;
      }

      return { createdCount, updatedCount, skippedCount, records };
    });
  } catch (error) {
    wrapAndRethrowWoodError(error, OperationType.WRITE, WOOD_COLLECTIONS.boms);
  }
}

// ============================================================================
// 7. PERSISTENT COMBINED PURCHASE REQUISITIONS
// ============================================================================

export async function createPurchaseRequisitionTransaction(
  input: WoodActorContext & {
    req_id?: string;
    scope: PurchaseRequisitionScope;
    source_order_ids: string[];
    source_article_nos: string[];
    parent_group_id?: string;
    lines: PurchaseRequisitionLine[];
    total_shortage_lines?: number;
    total_estimated_cost: number | null;
    has_restricted_hardware_costs: boolean;
    demand_signature: string;
    notes?: string;
    initial_status?: 'Draft' | 'Submitted';
  }
): Promise<PurchaseRequisitionRecord> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'create purchase requisition');

  if (!input.lines || input.lines.length === 0) {
    throw new Error('EMPTY_REQUISITION: Cannot save an empty Purchase Requisition.');
  }
  const sig = String(input.demand_signature || '').trim();
  if (!sig) {
    throw new Error('INVALID_DEMAND_SIGNATURE: Purchase requisition requires a demand signature.');
  }

  // Prevent duplicate active requisitions for identical unmet demand
  const dupSnap = await getDocs(
    query(
      collection(firestore, WOOD_COLLECTIONS.purchaseRequisitions),
      where('demand_signature', '==', sig),
      limit(5)
    )
  );
  const activeDuplicate = dupSnap.docs
    .map((d) => ({ ...(d.data() as PurchaseRequisitionRecord), id: d.id }))
    .find((r) => r.status !== 'Cancelled' && r.status !== 'Ordered');

  if (activeDuplicate) {
    throw new Error(
      `DUPLICATE_REQUISITION: Active Purchase Requisition "${activeDuplicate.requisition_number}" (${activeDuplicate.status}) already covers this exact shortage.`
    );
  }

  const reqId = (input.req_id || generateSafeFirestoreId('pr')).trim();
  const ymd = getISTDateString().replace(/-/g, '');
  const reqNumber = `PR-${ymd}-${reqId.slice(-4).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const status: PurchaseRequisitionStatus =
    input.initial_status === 'Submitted' ? 'Submitted' : 'Draft';

  const reqRef = doc(firestore, WOOD_COLLECTIONS.purchaseRequisitions, reqId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'create purchase requisition');

      const existingSnap = await tx.get(reqRef);
      if (existingSnap.exists()) {
        throw new Error(`DUPLICATE_REQ_ID: Purchase Requisition "${reqId}" already exists.`);
      }

      const normalizedCost =
        input.total_estimated_cost === null || input.total_estimated_cost === undefined
          ? null
          : roundCurrency(Math.max(0, Number(input.total_estimated_cost) || 0));

      const record: PurchaseRequisitionRecord = {
        id: reqId,
        requisition_number: reqNumber,
        scope: input.scope,
        status,
        source_order_ids: Array.from(new Set(input.source_order_ids)),
        source_article_nos: Array.from(new Set(input.source_article_nos)),
        ...(input.parent_group_id ? { parent_group_id: input.parent_group_id } : {}),
        demand_signature: sig,
        lines: input.lines,
        total_shortage_lines: Math.max(
          input.lines.length,
          Number(input.total_shortage_lines) || input.lines.length
        ),
        total_estimated_cost: normalizedCost,
        has_restricted_hardware_costs: Boolean(input.has_restricted_hardware_costs),
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        created_at: nowIso,
        created_by: ctx.userId,
        created_by_name: ctx.userDoc.name || ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'CREATE',
        entityType: 'mrp_purchase_requisition',
        entityId: reqId,
        entityLabel: `${reqNumber} (${record.lines.length} line${record.lines.length === 1 ? '' : 's'})`,
        summary: `Created Purchase Requisition ${reqNumber} (${status}) covering ${record.source_article_nos.join(', ') || 'open orders'}`,
        proof: { collection: WOOD_COLLECTIONS.purchaseRequisitions, documentId: reqId },
        metadata: {
          requisition_number: reqNumber,
          scope: record.scope,
          status: record.status,
          line_count: record.lines.length,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(reqRef, record);
      tx.set(activityEntry.ref, activityEntry.data);

      return record;
    });
  } catch (error) {
    wrapAndRethrowWoodError(
      error,
      OperationType.WRITE,
      `${WOOD_COLLECTIONS.purchaseRequisitions}/${reqId}`
    );
  }
}

export async function updatePurchaseRequisitionStatusTransaction(
  input: WoodActorContext & {
    req_id: string;
    status: PurchaseRequisitionStatus;
    notes?: string;
  }
): Promise<PurchaseRequisitionRecord> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertWoodOperator(preCtx, 'update purchase requisition status');

  const reqId = (input.req_id || '').trim();
  if (!reqId) {
    throw new Error('REQ_ID_REQUIRED: Purchase requisition ID is required.');
  }

  const reqRef = doc(firestore, WOOD_COLLECTIONS.purchaseRequisitions, reqId);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertWoodOperator(ctx, 'update purchase requisition status');

      const snap = await tx.get(reqRef);
      if (!snap.exists()) {
        throw new Error(`REQ_NOT_FOUND: Purchase requisition "${reqId}" does not exist.`);
      }
      const existing = { ...(snap.data() as PurchaseRequisitionRecord), id: snap.id };
      const updated: PurchaseRequisitionRecord = {
        ...existing,
        status: input.status,
        ...(input.notes !== undefined
          ? input.notes.trim()
            ? { notes: input.notes.trim() }
            : {}
          : {}),
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_purchase_requisition',
        entityId: reqId,
        entityLabel: `${existing.requisition_number} (${existing.status} -> ${input.status})`,
        summary: `Updated Purchase Requisition ${existing.requisition_number} status from ${existing.status} to ${input.status}`,
        proof: { collection: WOOD_COLLECTIONS.purchaseRequisitions, documentId: reqId },
        metadata: {
          requisition_number: existing.requisition_number,
          prev_status: existing.status,
          next_status: input.status,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(reqRef, updated);
      tx.set(activityEntry.ref, activityEntry.data);

      return updated;
    });
  } catch (error) {
    wrapAndRethrowWoodError(
      error,
      OperationType.WRITE,
      `${WOOD_COLLECTIONS.purchaseRequisitions}/${reqId}`
    );
  }
}

export { recomputePurchaseRateHistory };

