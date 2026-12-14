/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  doc,
  DocumentSnapshot,
  Firestore,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  startAfter,
  where,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions, handleFirestoreError, OperationType } from './firebase';
import {
  ActivityActorUser,
  buildRuleBoundActivityWrite,
  generateSafeFirestoreId,
} from './activityService';
import {
  assertAllHardwareCapabilities,
  assertHardwareCapability,
  resolveHardwareAuthSession,
  resolveVerifiedHardwareActorContext,
  resolveVerifiedHardwareActorInTransaction,
} from './hardwarePermissionService';
import { isOwnerEmail } from '../permissions';
import {
  hasAnyHardwareCapability,
  hasHardwareCapability,
} from '../components/hardwarePermissions';
import {
  HardwareCountersDoc,
  HardwareDashboardJobSummaryProjection,
  HardwareDashboardMovementProjection,
  HardwareDashboardProjection,
  HardwareIssueAllocation,
  HardwareItemCodeReservation,
  HardwareItemV2,
  HardwareJob,
  HardwareJobStatus,
  HardwareLedgerTransaction,
  HardwarePriceTrendPointProjection,
  HardwarePriceTrendSummaryProjection,
  HardwarePurchaseBatch,
  HardwareReversibleTxType,
  HardwareStaffCodeReservation,
  HardwareStaffMember,
  HardwareSupplier,
  Order,
  ProjectBOMLineItem,
  ProjectBOMRecord,
  User,
} from '../types';
import type { HardwareItem } from '../components/mrpHelpers';
import {
  allocateNextJobCounter,
  applyStockInflow,
  applyStockOutflow,
  buildHardwareJobId,
  buildOpeningMigrationTxId,
  buildReversalTxId,
  computePurchaseLineValuation,
  getISTDateString,
  MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY,
  normalizeHardwareItemCode,
  normalizeHardwareStaffCode,
  planLegacyHardwareOpeningMigration,
  planPurchaseInvoiceBatch,
  planPurchaseInvoiceBatchReversal,
  QTY_EPSILON,
  recomputePurchaseRateHistory,
  replayItemLedger,
  resolveJobSellingPrice,
  roundCurrency,
  roundQty,
  roundRate,
  validateReturnAllocation,
  ValuationState,
  verifyPurchaseReversalHistoryConsistency,
} from '../components/hardwareAccounting';

export const HARDWARE_COLLECTIONS = {
  items: 'mrp_hardware',
  itemCodes: 'mrp_hardware_item_codes',
  suppliers: 'mrp_hardware_suppliers',
  ledger: 'mrp_hardware_ledger',
  purchaseBatches: 'mrp_hardware_purchase_batches',
  allocations: 'mrp_hardware_issue_allocations',
  jobs: 'mrp_hardware_jobs',
  staff: 'mrp_hardware_staff',
  staffCodes: 'mrp_hardware_staff_codes',
  meta: 'mrp_hardware_meta',
} as const;

export interface HardwareActorContext {
  /** Optional cross-check hint only; identity and capabilities are strictly resolved from Firebase Auth + Firestore bindings */
  actor?: ActivityActorUser | null;
  firestore?: Firestore;
}

function todayISTDateString(): string {
  return getISTDateString();
}

function wrapAndRethrowFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string
): never {
  const info = handleFirestoreError(error, operationType, path);
  if (error instanceof Error) {
    throw error;
  }
  throw new Error(JSON.stringify(info));
}

function toValuationState(item: Partial<HardwareItemV2>): ValuationState {
  const available = roundQty(Number(item.available_stock) || 0);
  const avg = roundRate(
    typeof item.avg_unit_cost === 'number' && Number.isFinite(item.avg_unit_cost)
      ? item.avg_unit_cost
      : Number(item.unit_cost) || 0
  );
  const stockValue = roundCurrency(
    typeof item.stock_value === 'number' && Number.isFinite(item.stock_value)
      ? Math.max(0, item.stock_value)
      : available > 0
      ? available * avg
      : 0
  );
  const latest = roundRate(
    typeof item.latest_unit_cost === 'number' && Number.isFinite(item.latest_unit_cost)
      ? item.latest_unit_cost
      : avg
  );
  return {
    available_stock: available,
    stock_value: stockValue,
    avg_unit_cost: avg,
    latest_unit_cost: latest,
  };
}

// ==========================================
// 1. HARDWARE ITEM MASTER & SKU TRANSACTIONS
// ==========================================

export interface CreateHardwareItemInput extends HardwareActorContext {
  id?: string;
  name: string;
  category: HardwareItemV2['category'];
  item_code: string;
  brand?: string;
  unit: string;
  low_threshold: number;
  opening_stock: number;
  opening_unit_cost: number;
  supplier: string;
  default_supplier_id?: string;
  transaction_date?: string;
}

export async function createHardwareItemTransaction(
  input: CreateHardwareItemInput
): Promise<{ item: HardwareItemV2; openingTx: HardwareLedgerTransaction; codeDoc: HardwareItemCodeReservation }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'items.manage', 'create hardware item');

  const itemId = (input.id || generateSafeFirestoreId('hw')).trim();
  const normalizedCode = normalizeHardwareItemCode(input.item_code);
  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || todayISTDateString();

  const openingQty = roundQty(Math.max(0, Number(input.opening_stock) || 0));
  const openingRate = roundRate(Math.max(0, Number(input.opening_unit_cost) || 0));
  const openingValue = openingQty > 0 ? roundCurrency(openingQty * openingRate) : 0;
  const openingTxId = buildOpeningMigrationTxId(itemId);

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, itemId);
  const codeRef = doc(firestore, HARDWARE_COLLECTIONS.itemCodes, normalizedCode);
  const openingTxRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, openingTxId);

  try {
    return await runTransaction(firestore, async (tx) => {
      // All reads before any writes
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'items.manage', 'create hardware item');
      const [itemSnap, codeSnap] = await Promise.all([tx.get(itemRef), tx.get(codeRef)]);

      if (itemSnap.exists()) {
        throw new Error(`ITEM_ALREADY_EXISTS: Hardware item "${itemId}" already exists.`);
      }
      if (codeSnap.exists()) {
        const existingCode = codeSnap.data() as HardwareItemCodeReservation;
        if (existingCode.active && existingCode.item_id !== itemId) {
          throw new Error(
            `SKU_ALREADY_EXISTS: Hardware item code "${normalizedCode}" is already assigned to item "${existingCode.item_id}".`
          );
        }
      }

      const codeDoc: HardwareItemCodeReservation = {
        id: normalizedCode,
        item_code: input.item_code.trim().toUpperCase(),
        item_code_normalized: normalizedCode,
        item_id: itemId,
        active: true,
        created_at: nowIso,
        created_by: ctx.userId,
      };

      const openingTx: HardwareLedgerTransaction = {
        id: openingTxId,
        item_id: itemId,
        item_code: normalizedCode,
        item_name: input.name.trim(),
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

      const item: HardwareItemV2 = {
        id: itemId,
        name: input.name.trim(),
        category: input.category,
        item_code: input.item_code.trim().toUpperCase(),
        item_code_normalized: normalizedCode,
        ...(input.brand ? { brand: input.brand.trim() } : {}),
        unit: (input.unit || 'pcs').trim(),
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
        issued_qty: 0,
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
        entityType: 'mrp_hardware',
        entityId: itemId,
        entityLabel: `${normalizedCode} - ${item.name}`,
        summary: `Created hardware item ${item.name} (${normalizedCode}) with opening stock ${openingQty} @ ₹${openingRate}`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: itemId },
        metadata: { item_code: normalizedCode, opening_qty: openingQty, opening_rate: openingRate },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(codeRef, codeDoc);
      tx.set(openingTxRef, openingTx);
      tx.set(itemRef, item);
      tx.set(activityEntry.ref, activityEntry.data);

      return { item, openingTx, codeDoc };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.items}/${itemId}`);
  }
}

export interface UpdateHardwareItemMetadataInput extends HardwareActorContext {
  item_id: string;
  name?: string;
  category?: HardwareItemV2['category'];
  item_code?: string;
  brand?: string;
  unit?: string;
  low_threshold?: number;
  supplier?: string;
  default_supplier_id?: string | null;
}

export async function updateHardwareItemMetadataTransaction(
  input: UpdateHardwareItemMetadataInput
): Promise<HardwareItemV2> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'items.manage', 'update hardware item metadata');

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, input.item_id);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'items.manage', 'update hardware item metadata');

      const itemSnap = await tx.get(itemRef);
      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${input.item_id}" does not exist.`);
      }

      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };
      const oldNormalized = current.item_code_normalized || (current.item_code ? normalizeHardwareItemCode(current.item_code) : undefined);
      const nextNormalized = input.item_code ? normalizeHardwareItemCode(input.item_code) : oldNormalized;

      const isCodeChanged = Boolean(nextNormalized && nextNormalized !== oldNormalized);
      const oldCodeRef = oldNormalized ? doc(firestore, HARDWARE_COLLECTIONS.itemCodes, oldNormalized) : null;
      const newCodeRef = nextNormalized ? doc(firestore, HARDWARE_COLLECTIONS.itemCodes, nextNormalized) : null;

      const [oldCodeSnap, newCodeSnap] = await Promise.all([
        isCodeChanged && oldCodeRef ? tx.get(oldCodeRef) : Promise.resolve(null),
        isCodeChanged && newCodeRef ? tx.get(newCodeRef) : Promise.resolve(null),
      ]);

      if (isCodeChanged && newCodeSnap && newCodeSnap.exists()) {
        const held = newCodeSnap.data() as HardwareItemCodeReservation;
        if (held.active && held.item_id !== current.id) {
          throw new Error(
            `SKU_ALREADY_EXISTS: Hardware item code "${nextNormalized}" is already assigned to item "${held.item_id}".`
          );
        }
      }

      const resolvedDefaultSupplierId =
        input.default_supplier_id === undefined
          ? current.default_supplier_id
          : input.default_supplier_id
          ? input.default_supplier_id
          : undefined;

      const updated: HardwareItemV2 = {
        ...current,
        name: input.name !== undefined ? input.name.trim() : current.name,
        category: input.category !== undefined ? input.category : current.category,
        item_code: input.item_code !== undefined ? input.item_code.trim().toUpperCase() : current.item_code,
        item_code_normalized: nextNormalized,
        brand: input.brand !== undefined ? input.brand.trim() : current.brand,
        unit: input.unit !== undefined ? input.unit.trim() : current.unit,
        low_threshold:
          input.low_threshold !== undefined
            ? roundQty(Math.max(0, Number(input.low_threshold) || 0))
            : current.low_threshold,
        supplier: input.supplier !== undefined ? input.supplier.trim() : current.supplier,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };
      if (resolvedDefaultSupplierId) {
        updated.default_supplier_id = resolvedDefaultSupplierId;
      } else {
        delete updated.default_supplier_id;
      }

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware',
        entityId: current.id,
        entityLabel: `${updated.item_code_normalized || updated.id} - ${updated.name}`,
        summary: `Updated metadata for hardware item ${updated.name}`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        firestore,
        authOverride: ctx.session,
      });

      if (isCodeChanged && oldCodeRef && oldCodeSnap?.exists()) {
        tx.update(oldCodeRef, {
          active: false,
          updated_at: nowIso,
          updated_by: ctx.userId,
        });
      }
      if (isCodeChanged && newCodeRef && nextNormalized) {
        const reservation: HardwareItemCodeReservation = {
          id: nextNormalized,
          item_code: updated.item_code || nextNormalized,
          item_code_normalized: nextNormalized,
          item_id: current.id,
          active: true,
          created_at: nowIso,
          created_by: ctx.userId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };
        tx.set(newCodeRef, reservation);
      }

      tx.set(itemRef, updated);
      tx.set(activityEntry.ref, activityEntry.data);

      return updated;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.UPDATE, `${HARDWARE_COLLECTIONS.items}/${input.item_id}`);
  }
}

export interface ArchiveHardwareItemInput extends HardwareActorContext {
  item_id: string;
  reason: string;
  release_sku?: boolean;
}

export async function archiveHardwareItemTransaction(
  input: ArchiveHardwareItemInput
): Promise<HardwareItemV2> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'items.archive', 'archive hardware item');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('ARCHIVE_REASON_REQUIRED: Archiving a hardware item requires a brief reason.');
  }

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, input.item_id);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'items.archive', 'archive hardware item');

      const itemSnap = await tx.get(itemRef);
      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${input.item_id}" does not exist.`);
      }
      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };
      const codeRef = current.item_code_normalized
        ? doc(firestore, HARDWARE_COLLECTIONS.itemCodes, current.item_code_normalized)
        : null;
      const codeSnap = input.release_sku && codeRef ? await tx.get(codeRef) : null;

      const updated: HardwareItemV2 = {
        ...current,
        is_archived: true,
        archived_at: nowIso,
        archived_by: ctx.userId,
        archive_reason: reason,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware',
        entityId: current.id,
        entityLabel: `${current.item_code_normalized || current.id} - ${current.name}`,
        summary: `Soft-archived hardware item ${current.name}: ${reason}`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        changes: [{ field: 'is_archived', from: Boolean(current.is_archived), to: true }],
        firestore,
        authOverride: ctx.session,
      });

      if (input.release_sku && codeRef && codeSnap?.exists()) {
        tx.update(codeRef, {
          active: false,
          updated_at: nowIso,
          updated_by: ctx.userId,
        });
      }

      tx.set(itemRef, updated);
      tx.set(activityEntry.ref, activityEntry.data);
      return updated;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.UPDATE, `${HARDWARE_COLLECTIONS.items}/${input.item_id}`);
  }
}

// ==========================================
// 2. IDEMPOTENT LEGACY OPENING MIGRATION
// ==========================================

export async function migrateLegacyHardwareItemsTransaction(
  input: HardwareActorContext & {
    items: ReadonlyArray<HardwareItem>;
    transaction_date?: string;
  }
): Promise<{ migratedIds: string[]; skippedIds: string[] }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'items.migrate_legacy', 'migrate legacy hardware opening balances');

  const nowIso = new Date().toISOString();
  const txDate = input.transaction_date || todayISTDateString();

  const migratedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const legacyItem of input.items) {
    const openingTxId = buildOpeningMigrationTxId(legacyItem.id);
    const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, legacyItem.id);
    const openingRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, openingTxId);
    const normalizedCode = legacyItem.item_code?.trim()
      ? normalizeHardwareItemCode(legacyItem.item_code)
      : undefined;
    const codeRef = normalizedCode ? doc(firestore, HARDWARE_COLLECTIONS.itemCodes, normalizedCode) : null;

    try {
      const migrated = await runTransaction(firestore, async (tx) => {
        const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
        assertHardwareCapability(ctx, 'items.migrate_legacy', 'migrate legacy hardware opening balances');

        const [itemSnap, openingSnap, codeSnap] = await Promise.all([
          tx.get(itemRef),
          tx.get(openingRef),
          codeRef ? tx.get(codeRef) : Promise.resolve(null),
        ]);

        if (!itemSnap.exists()) {
          return false;
        }
        const liveItem = { ...(itemSnap.data() as HardwareItem), id: itemSnap.id };
        if (liveItem.ledger_migrated || openingSnap.exists()) {
          return false;
        }

        const existingCodeMap = new Map<string, HardwareItemCodeReservation>();
        if (codeSnap && codeSnap.exists() && normalizedCode) {
          existingCodeMap.set(normalizedCode, codeSnap.data() as HardwareItemCodeReservation);
        }

        const plan = planLegacyHardwareOpeningMigration(
          [liveItem],
          new Set<string>(),
          existingCodeMap,
          {
            userId: ctx.userId,
            name: ctx.userDoc.name || ctx.userId,
            role: String(ctx.actor.role || 'staff'),
            timestampIso: nowIso,
            transactionDate: txDate,
          }
        );

        const entry = plan.toMigrate[0];
        if (!entry) return false;

        const mergedItem: HardwareItemV2 = {
          ...(liveItem as unknown as HardwareItemV2),
          ...entry.updated_item_fields,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };

        const activityEntry = buildRuleBoundActivityWrite({
          actor: ctx.actor,
          module: 'mrp',
          action: 'UPDATE',
          entityType: 'mrp_hardware',
          entityId: liveItem.id,
          entityLabel: liveItem.name,
          summary: `Migrated legacy opening stock (${mergedItem.opening_qty} @ ₹${mergedItem.unit_cost}) to ledger`,
          proof: { collection: HARDWARE_COLLECTIONS.items, documentId: liveItem.id },
          metadata: { tx_id: entry.opening_tx.id, ledger_sequence: 1 },
          firestore,
          authOverride: ctx.session,
        });

        if (codeRef && entry.code_reservation) {
          tx.set(codeRef, entry.code_reservation);
        }
        tx.set(openingRef, entry.opening_tx);
        tx.set(itemRef, mergedItem);
        tx.set(activityEntry.ref, activityEntry.data);
        return true;
      });

      if (migrated) migratedIds.push(legacyItem.id);
      else skippedIds.push(legacyItem.id);
    } catch (error) {
      wrapAndRethrowFirestoreError(
        error,
        OperationType.WRITE,
        `${HARDWARE_COLLECTIONS.items}/${legacyItem.id}`
      );
    }
  }

  return { migratedIds, skippedIds };
}

// ==========================================
// 3. SUPPLIERS & HARDWARE JOBS TRANSACTIONS
// ==========================================

export interface UpsertHardwareSupplierInput extends HardwareActorContext {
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

export async function upsertHardwareSupplierTransaction(
  input: UpsertHardwareSupplierInput
): Promise<HardwareSupplier> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'suppliers.manage', 'save hardware supplier');

  const name = (input.name || '').trim();
  if (!name) {
    throw new Error('INVALID_SUPPLIER: Supplier name is required.');
  }

  const supplierId = (input.id || generateSafeFirestoreId('sup')).trim();
  const supplierRef = doc(firestore, HARDWARE_COLLECTIONS.suppliers, supplierId);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'suppliers.manage', 'save hardware supplier');

      const existingSnap = await tx.get(supplierRef);
      const isCreate = !existingSnap.exists();
      const prev = existingSnap.exists() ? (existingSnap.data() as HardwareSupplier) : null;

      const supplier: HardwareSupplier = {
        id: supplierId,
        name,
        ...(input.contact_person !== undefined
          ? { contact_person: input.contact_person.trim() }
          : prev?.contact_person
          ? { contact_person: prev.contact_person }
          : {}),
        ...(input.phone !== undefined
          ? { phone: input.phone.trim() }
          : prev?.phone
          ? { phone: prev.phone }
          : {}),
        ...(input.email !== undefined
          ? { email: input.email.trim() }
          : prev?.email
          ? { email: prev.email }
          : {}),
        ...(input.gst_number !== undefined
          ? { gst_number: input.gst_number.trim().toUpperCase() }
          : prev?.gst_number
          ? { gst_number: prev.gst_number }
          : {}),
        ...(input.address !== undefined
          ? { address: input.address.trim() }
          : prev?.address
          ? { address: prev.address }
          : {}),
        ...(input.notes !== undefined
          ? { notes: input.notes.trim() }
          : prev?.notes
          ? { notes: prev.notes }
          : {}),
        is_active: input.is_active ?? prev?.is_active ?? true,
        created_at: prev?.created_at || nowIso,
        created_by: prev?.created_by || ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: isCreate ? 'CREATE' : 'UPDATE',
        entityType: 'mrp_hardware_supplier',
        entityId: supplierId,
        entityLabel: name,
        summary: `${isCreate ? 'Created' : 'Updated'} hardware supplier ${name}`,
        proof: { collection: HARDWARE_COLLECTIONS.suppliers, documentId: supplierId },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(supplierRef, supplier);
      tx.set(activityEntry.ref, activityEntry.data);
      return supplier;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(
      error,
      OperationType.WRITE,
      `${HARDWARE_COLLECTIONS.suppliers}/${supplierId}`
    );
  }
}

export interface UpsertHardwareStaffInput extends HardwareActorContext {
  id?: string;
  staff_code: string;
  name: string;
  designation: string;
  phone?: string;
  email?: string;
  linked_user_id?: string;
  linked_user_email?: string;
  is_active?: boolean;
  notes?: string;
}

export async function upsertHardwareStaffTransaction(
  input: UpsertHardwareStaffInput
): Promise<HardwareStaffMember> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'staff.manage', 'save hardware staff directory member');

  const name = (input.name || '').trim();
  if (!name) {
    throw new Error('INVALID_STAFF_NAME: Staff name is required.');
  }
  const designation = (input.designation || '').trim();
  if (!designation) {
    throw new Error('INVALID_STAFF_DESIGNATION: Staff designation is required.');
  }

  const normalizedCode = normalizeHardwareStaffCode(input.staff_code);
  const rawStaffCode = input.staff_code.trim().toUpperCase();
  const staffId = (input.id || generateSafeFirestoreId('hwstaff')).trim();
  const staffRef = doc(firestore, HARDWARE_COLLECTIONS.staff, staffId);
  const newCodeRef = doc(firestore, HARDWARE_COLLECTIONS.staffCodes, normalizedCode);
  const linkedUserId = (input.linked_user_id || '').trim() || undefined;
  const linkedUserRef = linkedUserId ? doc(firestore, 'users', linkedUserId) : null;
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'staff.manage', 'save hardware staff directory member');

      const [staffSnap, newCodeSnap, linkedUserSnap] = await Promise.all([
        tx.get(staffRef),
        tx.get(newCodeRef),
        linkedUserRef ? tx.get(linkedUserRef) : Promise.resolve(null),
      ]);

      const isCreate = !staffSnap.exists();
      const prev = staffSnap.exists() ? (staffSnap.data() as HardwareStaffMember) : null;
      const oldNormalizedCode = prev?.staff_code_normalized;
      const isCodeChanged = Boolean(oldNormalizedCode && oldNormalizedCode !== normalizedCode);
      const oldCodeRef =
        isCodeChanged && oldNormalizedCode
          ? doc(firestore, HARDWARE_COLLECTIONS.staffCodes, oldNormalizedCode)
          : null;
      const oldCodeSnap = oldCodeRef ? await tx.get(oldCodeRef) : null;

      if (newCodeSnap.exists()) {
        const reservation = newCodeSnap.data() as HardwareStaffCodeReservation;
        if (reservation.active && reservation.staff_id !== staffId) {
          throw new Error(
            `DUPLICATE_STAFF_CODE: Staff code "${normalizedCode}" is already assigned to "${reservation.staff_id}".`
          );
        }
      }

      let resolvedLinkedEmail = input.linked_user_email?.trim() || undefined;
      if (linkedUserId) {
        if (!linkedUserSnap || !linkedUserSnap.exists()) {
          throw new Error(`LINKED_USER_NOT_FOUND: Linked OrderFlow user "${linkedUserId}" does not exist.`);
        }
        const linkedUser = linkedUserSnap.data() as User;
        resolvedLinkedEmail = linkedUser.email || resolvedLinkedEmail;
      }

      const nextPhone =
        input.phone !== undefined ? input.phone.trim() : prev?.phone;
      const nextEmail =
        input.email !== undefined ? input.email.trim() : prev?.email;
      const nextNotes =
        input.notes !== undefined ? input.notes.trim() : prev?.notes;

      const staffMember: HardwareStaffMember = {
        id: staffId,
        staff_code: rawStaffCode,
        staff_code_normalized: normalizedCode,
        name,
        designation,
        ...(nextPhone ? { phone: nextPhone } : {}),
        ...(nextEmail ? { email: nextEmail } : {}),
        has_login_account: Boolean(linkedUserId),
        ...(linkedUserId ? { linked_user_id: linkedUserId } : {}),
        ...(linkedUserId && resolvedLinkedEmail ? { linked_user_email: resolvedLinkedEmail } : {}),
        is_active: input.is_active ?? prev?.is_active ?? true,
        ...(nextNotes ? { notes: nextNotes } : {}),
        created_at: prev?.created_at || nowIso,
        created_by: prev?.created_by || ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: isCreate ? 'CREATE' : 'UPDATE',
        entityType: 'mrp_hardware_staff',
        entityId: staffId,
        entityLabel: `${rawStaffCode} - ${name}`,
        summary: `${isCreate ? 'Created' : 'Updated'} hardware staff member ${name} (${rawStaffCode})`,
        proof: { collection: HARDWARE_COLLECTIONS.staff, documentId: staffId },
        metadata: {
          staff_code: normalizedCode,
          has_login_account: staffMember.has_login_account,
          ...(linkedUserId ? { linked_user_id: linkedUserId } : {}),
          is_active: staffMember.is_active,
        },
        firestore,
        authOverride: ctx.session,
      });

      if (isCodeChanged && oldCodeRef && oldCodeSnap?.exists()) {
        tx.update(oldCodeRef, {
          active: false,
          updated_at: nowIso,
          updated_by: ctx.userId,
        });
      }

      const codeReservation: HardwareStaffCodeReservation = {
        id: normalizedCode,
        staff_code: rawStaffCode,
        staff_code_normalized: normalizedCode,
        staff_id: staffId,
        active: true,
        created_at: prev?.created_at || nowIso,
        created_by: prev?.created_by || ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      tx.set(newCodeRef, codeReservation);
      tx.set(staffRef, staffMember);
      tx.set(activityEntry.ref, activityEntry.data);

      return staffMember;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(
      error,
      OperationType.WRITE,
      `${HARDWARE_COLLECTIONS.staff}/${staffId}`
    );
  }
}

export interface CreateHardwareJobInput extends HardwareActorContext {
  order_id: string;
  order_line_id?: string;
  parent_order_id?: string;
  order_doc_id?: string;
  product_name?: string;
  category?: string;
  sub_category?: string;
  quantity_units?: number;
  customer_name: string;
  selling_price_override?: number | null;
}

export async function createHardwareJobTransaction(
  input: CreateHardwareJobInput
): Promise<HardwareJob> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'jobs.manage', 'create hardware job');

  const requestedLineId = (input.order_line_id || '').trim();
  const jobId = buildHardwareJobId(input.order_id, requestedLineId || undefined);
  const legacyJobId = buildHardwareJobId(input.order_id);
  const orderRef = doc(firestore, 'orders', input.order_id);
  const jobRef = doc(firestore, HARDWARE_COLLECTIONS.jobs, jobId);
  const legacyJobRef =
    jobId !== legacyJobId ? doc(firestore, HARDWARE_COLLECTIONS.jobs, legacyJobId) : null;
  const counterRef = doc(firestore, HARDWARE_COLLECTIONS.meta, 'counters');
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'jobs.manage', 'create hardware job');

      const [orderSnap, jobSnap, legacyJobSnap, counterSnap] = await Promise.all([
        tx.get(orderRef),
        tx.get(jobRef),
        legacyJobRef ? tx.get(legacyJobRef) : Promise.resolve(null),
        tx.get(counterRef),
      ]);

      if (!orderSnap.exists()) {
        throw new Error(`ORDER_NOT_FOUND: Linked OrderFlow order "${input.order_id}" was not found.`);
      }

      const order = { ...(orderSnap.data() as Order), id: orderSnap.id };
      const resolvedLineId = requestedLineId || order.quotation_item_id || order.id;

      if (jobSnap.exists()) {
        throw new Error(
          `DUPLICATE_HARDWARE_JOB: Hardware Job "${jobId}" already exists for order "${input.order_id}" and line "${resolvedLineId}".`
        );
      }
      if (legacyJobSnap && legacyJobSnap.exists()) {
        const legacyJob = legacyJobSnap.data() as HardwareJob;
        if ((legacyJob.order_line_id || '').trim() === resolvedLineId) {
          throw new Error(
            `DUPLICATE_HARDWARE_JOB: Hardware Job "${legacyJob.id}" already exists for order "${input.order_id}" and line "${resolvedLineId}".`
          );
        }
      }

      const counterData = counterSnap.exists()
        ? (counterSnap.data() as HardwareCountersDoc)
        : null;

      const { job_number, next_counter_doc } = allocateNextJobCounter(
        counterData,
        jobId,
        nowIso,
        ctx.userId
      );

      const { selling_price, selling_price_source } = resolveJobSellingPrice(
        order,
        input.selling_price_override
      );

      const resolvedCategory = input.category !== undefined ? input.category : order.category;
      const resolvedSubCategory = input.sub_category !== undefined ? input.sub_category : order.sub_category;
      const productName =
        (input.product_name || '').trim() ||
        [resolvedCategory, resolvedSubCategory].filter(Boolean).join(' - ') ||
        order.article_no ||
        order.id;

      const job: HardwareJob = {
        id: jobId,
        job_number,
        order_id: order.id,
        order_line_id: resolvedLineId,
        parent_order_id: input.parent_order_id || order.parent_order_id || order.id,
        order_doc_id: input.order_doc_id || order.id,
        article_no: order.article_no || order.id,
        customer_id: order.customer_id,
        customer_name: input.customer_name || order.customer_id || 'Customer',
        product_name: productName,
        category: resolvedCategory,
        sub_category: resolvedSubCategory,
        quantity_units: Number(input.quantity_units ?? order.no_of_units) || 1,
        selling_price,
        selling_price_source,
        issued_qty_total: 0,
        returned_qty_total: 0,
        net_qty_total: 0,
        issued_cost_total: 0,
        returned_cost_total: 0,
        net_hardware_cost: 0,
        status: 'Active',
        review_required: false,
        created_at: nowIso,
        created_by: ctx.userId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'CREATE',
        entityType: 'mrp_hardware_job',
        entityId: jobId,
        entityLabel: `${job_number} - ${order.article_no || productName}`,
        summary: `Created Hardware Job ${job_number} for Order ${order.article_no || order.id} (Line ${resolvedLineId})`,
        proof: { collection: HARDWARE_COLLECTIONS.jobs, documentId: jobId },
        metadata: {
          job_number,
          order_id: order.id,
          order_line_id: resolvedLineId,
          selling_price,
          selling_price_source,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(counterRef, next_counter_doc);
      tx.set(jobRef, job);
      tx.set(activityEntry.ref, activityEntry.data);

      return job;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.jobs}/${jobId}`);
  }
}

export interface FlagLinkedHardwareJobsForOrderInput {
  orderId: string;
  reason: string;
  actorId?: string;
  firestore?: Firestore;
}

/**
 * Flags all `mrp_hardware_jobs` linked to an OrderFlow order (`order_id` or `order_doc_id`)
 * with `review_required = true` when the linked order is deleted/archived or materially
 * modified, while strictly preserving original job snapshots and ledger history.
 */
export async function flagLinkedHardwareJobsForOrderEventTransaction(
  input: FlagLinkedHardwareJobsForOrderInput
): Promise<HardwareJob[]> {
  const cleanOrderId = String(input.orderId || '').trim();
  const cleanReason = String(input.reason || '').trim();
  if (!cleanOrderId || !cleanReason) return [];

  const firestore = input.firestore ?? db;
  let jobIds: string[] = [];
  try {
    const [byOrderSnap, byDocSnap] = await Promise.all([
      getDocs(
        query(collection(firestore, HARDWARE_COLLECTIONS.jobs), where('order_id', '==', cleanOrderId))
      ),
      getDocs(
        query(collection(firestore, HARDWARE_COLLECTIONS.jobs), where('order_doc_id', '==', cleanOrderId))
      ),
    ]);
    jobIds = Array.from(
      new Set([...byOrderSnap.docs.map((d) => d.id), ...byDocSnap.docs.map((d) => d.id)])
    );
  } catch (readErr) {
    if (firestore === db) {
      const fn = httpsCallable<
        { orderId: string; reason: string },
        { flaggedJobIds: string[] }
      >(functions, 'flagLinkedHardwareJobsForOrderEvent');
      await fn({ orderId: cleanOrderId, reason: cleanReason });
      return [];
    }
    throw readErr;
  }
  if (jobIds.length === 0) return [];

  const nowIso = new Date().toISOString();
  let actorId = (input.actorId || 'system').trim();
  const session = resolveHardwareAuthSession(firestore);
  if (session?.uid) {
    try {
      const mapSnap = await getDoc(doc(firestore, 'userAuthMap', session.uid));
      const mapUserId = mapSnap.exists() ? String(mapSnap.data()?.userId || '').trim() : '';
      if (mapUserId) {
        actorId = mapUserId;
      } else if (isOwnerEmail(session.email) && (!input.actorId || input.actorId === 'system')) {
        actorId = 'user_lucee_gmail';
      }
    } catch {
      if (isOwnerEmail(session.email) && (!input.actorId || input.actorId === 'system')) {
        actorId = 'user_lucee_gmail';
      }
    }
  }

  return await runTransaction(firestore, async (tx) => {
    const jobRefs = jobIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.jobs, id));
    const snaps = await Promise.all(jobRefs.map((r) => tx.get(r)));
    const updatedJobs: HardwareJob[] = [];

    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i];
      if (!snap.exists()) continue;
      const current = { ...(snap.data() as HardwareJob), id: snap.id };
      const combinedReason =
        current.review_required && current.review_reason && !current.review_reason.includes(cleanReason)
          ? `${current.review_reason} | ${cleanReason}`.slice(0, 400)
          : cleanReason.slice(0, 400);

      const patch = {
        review_required: true,
        review_reason: combinedReason,
        updated_at: nowIso,
        updated_by: actorId,
      };
      tx.update(jobRefs[i], patch);
      updatedJobs.push({
        ...current,
        ...patch,
      });
    }

    return updatedJobs;
  });
}

export async function updateHardwareJobStatusTransaction(
  input: HardwareActorContext & {
    job_id: string;
    next_status: HardwareJobStatus;
    reason?: string;
  }
): Promise<HardwareJob> {
  const firestore = input.firestore ?? db;
  const requiredCap = input.next_status === 'Completed' ? 'jobs.complete' : 'jobs.reopen';
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(
    preCtx,
    requiredCap,
    input.next_status === 'Completed' ? 'complete hardware job' : 'reopen hardware job'
  );

  const jobRef = doc(firestore, HARDWARE_COLLECTIONS.jobs, input.job_id);
  const nowIso = new Date().toISOString();

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(
        ctx,
        requiredCap,
        input.next_status === 'Completed' ? 'complete hardware job' : 'reopen hardware job'
      );

      const jobSnap = await tx.get(jobRef);
      if (!jobSnap.exists()) {
        throw new Error(`JOB_NOT_FOUND: Hardware job "${input.job_id}" does not exist.`);
      }
      const current = { ...(jobSnap.data() as HardwareJob), id: jobSnap.id };
      if (current.status === input.next_status) {
        return current;
      }

      if (current.status === 'Completed' && input.next_status === 'Active') {
        const reopenReason = (input.reason || '').trim();
        if (reopenReason.length < 3) {
          throw new Error('REOPEN_REASON_REQUIRED: Reopening a Completed Hardware Job requires an audit reason.');
        }
      }

      const updated: HardwareJob = {
        ...current,
        status: input.next_status,
        updated_at: nowIso,
        updated_by: ctx.userId,
        ...(input.next_status === 'Completed'
          ? { completed_at: nowIso, completed_by: ctx.userId }
          : {
              reopened_at: nowIso,
              reopened_by: ctx.userId,
              reopen_reason: (input.reason || '').trim(),
            }),
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'STATUS_CHANGE',
        entityType: 'mrp_hardware_job',
        entityId: current.id,
        entityLabel: `${current.job_number} - ${current.article_no}`,
        summary: `Changed Hardware Job ${current.job_number} status from ${current.status} to ${input.next_status}`,
        proof: { collection: HARDWARE_COLLECTIONS.jobs, documentId: current.id },
        changes: [{ field: 'status', from: current.status, to: input.next_status }],
        firestore,
        authOverride: ctx.session,
      });

      tx.set(jobRef, updated);
      tx.set(activityEntry.ref, activityEntry.data);
      return updated;
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.UPDATE, `${HARDWARE_COLLECTIONS.jobs}/${input.job_id}`);
  }
}

// ==========================================
// 4. LEDGER TRANSACTIONS (PURCHASE, ISSUE, RETURN, ADJUSTMENT, REVERSAL)
// ==========================================

export interface RecordPurchaseInput extends HardwareActorContext {
  tx_id?: string;
  item_id: string;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent?: number;
  transaction_date?: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
}

export async function recordPurchaseTransaction(
  input: RecordPurchaseInput
): Promise<{ item: HardwareItemV2; ledgerTx: HardwareLedgerTransaction }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'purchases.create', 'record hardware purchase');

  const txId = (input.tx_id || generateSafeFirestoreId('tx_pur')).trim();
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();
  const valuation = computePurchaseLineValuation({
    quantity: input.quantity,
    unitRateExclGst: input.unit_rate_excl_gst,
    gstPercent: input.gst_percent,
  });

  // Pre-fetch bounded purchase history in case this is a backdated invoice so price history
  // (`first_purchase_rate`, `previous_purchase_rate`, `latest_unit_cost`) stays 100% in sync
  // with `recomputePurchaseRateHistory`.
  let preFetchedPurchaseIds: string[] = [];
  try {
    const [purSnap, revSnap] = await Promise.all([
      getDocs(
        query(
          collection(firestore, HARDWARE_COLLECTIONS.ledger),
          where('item_id', '==', input.item_id),
          where('tx_type', '==', 'PURCHASE'),
          limit(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY + 1)
        )
      ),
      getDocs(
        query(
          collection(firestore, HARDWARE_COLLECTIONS.ledger),
          where('item_id', '==', input.item_id),
          where('tx_type', '==', 'REVERSAL'),
          where('reversed_tx_type', '==', 'PURCHASE'),
          limit(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY + 1)
        )
      ),
    ]);
    preFetchedPurchaseIds = Array.from(
      new Set([...purSnap.docs.map((d) => d.id), ...revSnap.docs.map((d) => d.id)])
    );
  } catch {
    preFetchedPurchaseIds = [];
  }

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, input.item_id);
  const txRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, txId);
  const supplierRef = input.supplier_id
    ? doc(firestore, HARDWARE_COLLECTIONS.suppliers, input.supplier_id)
    : null;

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'purchases.create', 'record hardware purchase');

      const historyRefs = preFetchedPurchaseIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.ledger, id));
      const [itemSnap, txSnap, supplierSnap, ...historySnaps] = await Promise.all([
        tx.get(itemRef),
        tx.get(txRef),
        supplierRef ? tx.get(supplierRef) : Promise.resolve(null),
        ...historyRefs.map((ref) => tx.get(ref)),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${txId}" already exists.`);
      }
      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };
      if (current.is_archived) {
        throw new Error(`ITEM_ARCHIVED: Cannot record purchase against archived item "${current.name}".`);
      }

      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const step = applyStockInflow(toValuationState(current), valuation.quantity, valuation.unit_rate_excl_gst);

      const resolvedSupplierName = supplierSnap?.exists()
        ? (supplierSnap.data() as HardwareSupplier).name
        : (input.supplier_name || current.supplier || '').trim();

      const ledgerTx: HardwareLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'PURCHASE',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: valuation.quantity,
        signed_quantity: valuation.quantity,
        unit_cost: valuation.unit_rate_excl_gst,
        total_cost_excl_gst: valuation.total_cost_excl_gst,
        gst_percent: valuation.gst_percent,
        gst_amount: valuation.gst_amount,
        total_incl_gst: valuation.total_incl_gst,
        ...(input.invoice_no ? { invoice_no: input.invoice_no.trim() } : {}),
        ...(input.supplier_id ? { supplier_id: input.supplier_id } : {}),
        ...(resolvedSupplierName ? { supplier_name: resolvedSupplierName } : {}),
        ...(input.notes ? { notes: input.notes.trim() } : {}),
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

      // O(1) purchase history fast-path for chronological purchases; full recompute when backdated and within cap
      const isBackdated = Boolean(current.latest_purchase_date && txDate < current.latest_purchase_date);
      let firstPurchaseRate: number | null;
      let previousPurchaseRate: number | null;
      let latestUnitCost: number;
      let latestPurchaseDate: string;
      let purchaseCount: number;

      if (isBackdated && historySnaps.length <= MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY) {
        const allTxs = historySnaps
          .filter((s) => s.exists())
          .map((s) => s.data() as HardwareLedgerTransaction);
        const reversedIds = new Set(
          allTxs.filter((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id).map((t) => t.reversed_tx_id as string)
        );
        const activePurchases = allTxs
          .filter((t) => t.tx_type === 'PURCHASE' && !reversedIds.has(t.id))
          .concat([ledgerTx]);
        const summary = recomputePurchaseRateHistory(activePurchases, current.unit_cost);
        firstPurchaseRate = summary.first_purchase_rate;
        previousPurchaseRate = summary.previous_purchase_rate;
        latestUnitCost = summary.latest_unit_cost;
        latestPurchaseDate = summary.latest_purchase_date || txDate;
        purchaseCount = summary.purchase_count;
      } else {
        const prevCount = Number(current.purchase_count) || 0;
        firstPurchaseRate =
          prevCount === 0 || current.first_purchase_rate === null || current.first_purchase_rate === undefined
            ? valuation.unit_rate_excl_gst
            : roundRate(current.first_purchase_rate);
        previousPurchaseRate =
          prevCount >= 1
            ? roundRate(
                typeof current.latest_unit_cost === 'number' && Number.isFinite(current.latest_unit_cost)
                  ? current.latest_unit_cost
                  : Number(current.avg_unit_cost) || 0
              )
            : null;
        latestUnitCost = valuation.unit_rate_excl_gst;
        latestPurchaseDate =
          !current.latest_purchase_date || txDate >= current.latest_purchase_date
            ? txDate
            : current.latest_purchase_date;
        purchaseCount = prevCount + 1;
      }

      const updatedItem: HardwareItemV2 = {
        ...current,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        unit_cost: step.avg_unit_cost,
        first_purchase_rate: firstPurchaseRate,
        previous_purchase_rate: previousPurchaseRate,
        latest_unit_cost: latestUnitCost,
        latest_purchase_date: latestPurchaseDate,
        purchase_count: purchaseCount,
        purchased_qty: roundQty((Number(current.purchased_qty) || 0) + valuation.quantity),
        supplier: resolvedSupplierName || current.supplier,
        ...(input.supplier_id ? { default_supplier_id: input.supplier_id } : {}),
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware_purchase',
        entityId: current.id,
        entityLabel: `${current.item_code_normalized || current.id} - ${current.name}`,
        summary: `Purchased ${valuation.quantity} ${current.unit} of ${current.name} @ ₹${valuation.unit_rate_excl_gst} (excl. GST)`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'PURCHASE',
          ledger_sequence: nextSeq,
          quantity: valuation.quantity,
          rate_excl_gst: valuation.unit_rate_excl_gst,
          new_wma: step.avg_unit_cost,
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
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface PurchaseInvoiceBatchLineInput {
  tx_id?: string;
  item_id: string;
  quantity: number;
  unit_rate_excl_gst: number;
  gst_percent?: number;
  notes?: string;
}

export interface RecordPurchaseInvoiceBatchInput extends HardwareActorContext {
  batch_id?: string;
  transaction_date?: string;
  supplier_id?: string;
  supplier_name?: string;
  invoice_no?: string;
  notes?: string;
  lines: PurchaseInvoiceBatchLineInput[];
}

export async function recordPurchaseInvoiceBatchTransaction(
  input: RecordPurchaseInvoiceBatchInput
): Promise<{
  batch: HardwarePurchaseBatch;
  ledgerTxs: HardwareLedgerTransaction[];
  items: HardwareItemV2[];
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'purchases.create', 'record multi-line hardware purchase invoice');

  if (!input.lines || input.lines.length === 0) {
    throw new Error('EMPTY_PURCHASE_INVOICE: Purchase invoice requires at least one line item.');
  }

  // Validate every line's quantity and rate upfront so invalid lines reject the entire batch cleanly
  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i];
    if (!String(line.item_id || '').trim()) {
      throw new Error(`INVALID_ITEM_ID: Purchase line ${i + 1} is missing an item ID.`);
    }
    computePurchaseLineValuation({
      quantity: line.quantity,
      unitRateExclGst: line.unit_rate_excl_gst,
      gstPercent: line.gst_percent,
    });
  }

  const batchId = (input.batch_id || generateSafeFirestoreId('invbatch')).trim();
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();

  const resolvedLines = input.lines.map((l) => ({
    ...l,
    tx_id: (l.tx_id || generateSafeFirestoreId('tx_pur')).trim(),
  }));

  const uniqueTxIds = new Set(resolvedLines.map((l) => l.tx_id));
  if (uniqueTxIds.size !== resolvedLines.length) {
    throw new Error('DUPLICATE_TX_ID: Duplicate transaction ID detected within purchase batch.');
  }

  const uniqueItemIds = Array.from(new Set(resolvedLines.map((l) => l.item_id.trim())));

  // Pre-fetch bounded purchase history per unique item so backdated invoices keep price trends in sync
  const preHistoryIdsByItem = new Map<string, string[]>();
  await Promise.all(
    uniqueItemIds.map(async (itemId) => {
      try {
        const [purSnap, revSnap] = await Promise.all([
          getDocs(
            query(
              collection(firestore, HARDWARE_COLLECTIONS.ledger),
              where('item_id', '==', itemId),
              where('tx_type', '==', 'PURCHASE'),
              limit(MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY + 1)
            )
          ),
          getDocs(
            query(
              collection(firestore, HARDWARE_COLLECTIONS.ledger),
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

  const batchRef = doc(firestore, HARDWARE_COLLECTIONS.purchaseBatches, batchId);
  const supplierRef = input.supplier_id
    ? doc(firestore, HARDWARE_COLLECTIONS.suppliers, input.supplier_id)
    : null;

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'purchases.create', 'record multi-line hardware purchase invoice');

      const itemRefs = uniqueItemIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.items, id));
      const txRefs = resolvedLines.map((l) => doc(firestore, HARDWARE_COLLECTIONS.ledger, l.tx_id));
      const allHistoryIds = Array.from(
        new Set(Array.from(preHistoryIdsByItem.values()).flat())
      );
      const historyRefs = allHistoryIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.ledger, id));

      // All reads strictly before any writes
      const [batchSnap, supplierSnap, ...restSnaps] = await Promise.all([
        tx.get(batchRef),
        supplierRef ? tx.get(supplierRef) : Promise.resolve(null),
        ...itemRefs.map((r) => tx.get(r)),
        ...txRefs.map((r) => tx.get(r)),
        ...historyRefs.map((r) => tx.get(r)),
      ]);

      if (batchSnap.exists()) {
        throw new Error(`DUPLICATE_BATCH_ID: Purchase batch "${batchId}" already exists.`);
      }

      const itemSnaps = restSnaps.slice(0, itemRefs.length);
      const txSnaps = restSnaps.slice(itemRefs.length, itemRefs.length + txRefs.length);
      const historySnaps = restSnaps.slice(itemRefs.length + txRefs.length);

      for (let i = 0; i < txSnaps.length; i++) {
        if (txSnaps[i].exists()) {
          throw new Error(`DUPLICATE_TX_ID: Ledger transaction "${resolvedLines[i].tx_id}" already exists.`);
        }
      }

      const itemsMap = new Map<string, HardwareItemV2>();
      for (let i = 0; i < itemRefs.length; i++) {
        const snap = itemSnaps[i];
        if (!snap.exists()) {
          throw new Error(`ITEM_NOT_FOUND: Hardware item "${uniqueItemIds[i]}" does not exist.`);
        }
        itemsMap.set(snap.id, { ...(snap.data() as HardwareItemV2), id: snap.id });
      }

      const historyDocs = historySnaps
        .filter((s) => s.exists())
        .map((s) => ({ ...(s.data() as HardwareLedgerTransaction), id: s.id }));
      const activePurchaseHistoryByItemId = new Map<string, HardwareLedgerTransaction[]>();
      for (const itemId of uniqueItemIds) {
        const itemDocs = historyDocs.filter((d) => d.item_id === itemId);
        const revIds = new Set(
          itemDocs.filter((d) => d.tx_type === 'REVERSAL' && d.reversed_tx_id).map((d) => d.reversed_tx_id as string)
        );
        activePurchaseHistoryByItemId.set(
          itemId,
          itemDocs.filter((d) => d.tx_type === 'PURCHASE' && !revIds.has(d.id))
        );
      }

      const resolvedSupplierName = supplierSnap?.exists()
        ? (supplierSnap.data() as HardwareSupplier).name
        : input.supplier_name?.trim() || undefined;

      const planned = planPurchaseInvoiceBatch({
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
        entityType: 'mrp_hardware_purchase_batch',
        entityId: batchId,
        entityLabel: `${planned.batch.invoice_no || batchId} (${planned.batch.line_count} line${planned.batch.line_count === 1 ? '' : 's'})`,
        summary: `Recorded supplier purchase invoice batch (${planned.batch.line_count} line${planned.batch.line_count === 1 ? '' : 's'}) totaling ₹${planned.batch.taxable_total} excl. GST`,
        proof: { collection: HARDWARE_COLLECTIONS.purchaseBatches, documentId: batchId },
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
        tx.set(doc(firestore, HARDWARE_COLLECTIONS.ledger, ltx.id), ltx);
      }
      for (const updItem of planned.updatedItems) {
        tx.set(doc(firestore, HARDWARE_COLLECTIONS.items, updItem.id), updItem);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return {
        batch: planned.batch,
        ledgerTxs: planned.ledgerTxs,
        items: planned.updatedItems,
      };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(
      error,
      OperationType.WRITE,
      `${HARDWARE_COLLECTIONS.purchaseBatches}/${batchId}`
    );
  }
}

export interface ReversePurchaseInvoiceBatchInput extends HardwareActorContext {
  batch_id: string;
  reversal_reason: string;
  transaction_date?: string;
  history_limit?: number;
}

export async function reversePurchaseInvoiceBatchTransaction(
  input: ReversePurchaseInvoiceBatchInput
): Promise<{
  batch: HardwarePurchaseBatch;
  reversalTxs: HardwareLedgerTransaction[];
  items: HardwareItemV2[];
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertAllHardwareCapabilities(
    preCtx,
    ['purchases.reverse', 'reversals.execute'],
    'reverse purchase invoice batch'
  );

  const reversalReason = (input.reversal_reason || '').trim();
  if (reversalReason.length < 3) {
    throw new Error('REVERSAL_REASON_REQUIRED: Invoice batch reversals require an audit reason.');
  }

  const batchId = String(input.batch_id || '').trim();
  if (!batchId) {
    throw new Error('INVALID_BATCH_ID: invoice_batch_id is required for invoice reversal.');
  }

  const historyLimit = Math.max(1, Math.floor(input.history_limit ?? MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY));
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();
  const batchRef = doc(firestore, HARDWARE_COLLECTIONS.purchaseBatches, batchId);

  let preTxIds: string[] = [];
  let preItemIds: string[] = [];
  const preHistoryIdsByItem = new Map<string, string[]>();

  try {
    const preBatchSnap = await getDoc(batchRef);
    if (!preBatchSnap.exists()) {
      throw new Error(`PURCHASE_BATCH_NOT_FOUND: Purchase invoice batch "${batchId}" does not exist.`);
    }
    const preBatch = { ...(preBatchSnap.data() as HardwarePurchaseBatch), id: preBatchSnap.id };
    if (preBatch.status === 'Reversed') {
      throw new Error(
        `DUPLICATE_INVOICE_REVERSAL: Purchase invoice batch "${batchId}" has already been reversed.`
      );
    }

    preTxIds = [...(preBatch.tx_ids || [])];
    preItemIds = Array.from(new Set(preBatch.item_ids || []));

    if (preTxIds.length === 0) {
      const batchTxSnap = await getDocs(
        query(
          collection(firestore, HARDWARE_COLLECTIONS.ledger),
          where('invoice_batch_id', '==', batchId),
          where('tx_type', '==', 'PURCHASE')
        )
      );
      preTxIds = batchTxSnap.docs.map((d) => d.id);
      preItemIds = Array.from(
        new Set(batchTxSnap.docs.map((d) => (d.data() as HardwareLedgerTransaction).item_id))
      );
    }

    await Promise.all(
      preItemIds.map(async (itemId) => {
        const histSnap = await getDocs(
          query(
            collection(firestore, HARDWARE_COLLECTIONS.ledger),
            where('item_id', '==', itemId),
            orderBy('ledger_sequence', 'asc'),
            limit(historyLimit + 1)
          )
        );
        if (histSnap.docs.length > historyLimit) {
          throw new Error(
            `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Item "${itemId}" has more than ${historyLimit} ledger entries.`
          );
        }
        preHistoryIdsByItem.set(
          itemId,
          histSnap.docs.map((d) => d.id)
        );
      })
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('PURCHASE_BATCH_NOT_FOUND') ||
        error.message.startsWith('DUPLICATE_INVOICE_REVERSAL') ||
        error.message.startsWith('PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED'))
    ) {
      throw error;
    }
    wrapAndRethrowFirestoreError(
      error,
      OperationType.GET,
      `${HARDWARE_COLLECTIONS.purchaseBatches}/${batchId}`
    );
  }

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertAllHardwareCapabilities(
        ctx,
        ['purchases.reverse', 'reversals.execute'],
        'reverse purchase invoice batch'
      );

      const origTxRefs = preTxIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.ledger, id));
      const revTxRefs = preTxIds.map((id) =>
        doc(firestore, HARDWARE_COLLECTIONS.ledger, buildReversalTxId(id))
      );
      const itemRefs = preItemIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.items, id));
      const allHistoryIds = Array.from(
        new Set(Array.from(preHistoryIdsByItem.values()).flat())
      );
      const historyRefs = allHistoryIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.ledger, id));

      const [batchSnap, ...restSnaps] = await Promise.all([
        tx.get(batchRef),
        ...origTxRefs.map((r) => tx.get(r)),
        ...revTxRefs.map((r) => tx.get(r)),
        ...itemRefs.map((r) => tx.get(r)),
        ...historyRefs.map((r) => tx.get(r)),
      ]);

      if (!batchSnap.exists()) {
        throw new Error(`PURCHASE_BATCH_NOT_FOUND: Purchase invoice batch "${batchId}" does not exist.`);
      }
      const batch = { ...(batchSnap.data() as HardwarePurchaseBatch), id: batchSnap.id };
      if (batch.status === 'Reversed') {
        throw new Error(
          `DUPLICATE_INVOICE_REVERSAL: Purchase invoice batch "${batchId}" has already been reversed.`
        );
      }

      const origSnaps = restSnaps.slice(0, origTxRefs.length);
      const revSnaps = restSnaps.slice(origTxRefs.length, origTxRefs.length + revTxRefs.length);
      const itemSnaps = restSnaps.slice(
        origTxRefs.length + revTxRefs.length,
        origTxRefs.length + revTxRefs.length + itemRefs.length
      );
      const historySnaps = restSnaps.slice(
        origTxRefs.length + revTxRefs.length + itemRefs.length
      );

      const unreversedOriginalTxs: HardwareLedgerTransaction[] = [];
      const alreadyReversedTxIds: string[] = [];
      for (let i = 0; i < origSnaps.length; i++) {
        const origSnap = origSnaps[i];
        if (!origSnap.exists()) {
          throw new Error(
            `ORIGINAL_TX_NOT_FOUND: Batch transaction "${preTxIds[i]}" does not exist.`
          );
        }
        if (revSnaps[i].exists()) {
          alreadyReversedTxIds.push(revSnaps[i].id);
        } else {
          unreversedOriginalTxs.push({
            ...(origSnap.data() as HardwareLedgerTransaction),
            id: origSnap.id,
          });
        }
      }

      if (unreversedOriginalTxs.length === 0) {
        throw new Error(
          `DUPLICATE_INVOICE_REVERSAL: Purchase invoice batch "${batchId}" has already been completely reversed.`
        );
      }

      const itemsById = new Map<string, HardwareItemV2>();
      for (let i = 0; i < itemSnaps.length; i++) {
        const s = itemSnaps[i];
        if (!s.exists()) {
          throw new Error(`ITEM_NOT_FOUND: Hardware item "${preItemIds[i]}" does not exist.`);
        }
        itemsById.set(s.id, { ...(s.data() as HardwareItemV2), id: s.id });
      }

      const historyDocs = historySnaps
        .filter((s) => s.exists())
        .map((s) => ({ ...(s.data() as HardwareLedgerTransaction), id: s.id }));
      const itemHistoriesById = new Map<string, HardwareLedgerTransaction[]>();
      for (const itemId of preItemIds) {
        itemHistoriesById.set(
          itemId,
          historyDocs.filter((h) => h.item_id === itemId)
        );
      }

      const planned = planPurchaseInvoiceBatchReversal({
        batch,
        originalTxs: unreversedOriginalTxs,
        alreadyReversedTxIds,
        itemsById,
        itemHistoriesById,
        reversalReason,
        transactionDate: txDate,
        historyLimit,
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
        action: 'UPDATE',
        entityType: 'mrp_hardware_purchase_batch',
        entityId: batchId,
        entityLabel: `${batch.invoice_no || batchId} (Invoice Reversal)`,
        summary: `Reversed purchase invoice batch (${planned.reversalTxs.length} lines): ${reversalReason}`,
        proof: { collection: HARDWARE_COLLECTIONS.purchaseBatches, documentId: batchId },
        metadata: {
          invoice_batch_id: batchId,
          reversed_lines_count: planned.reversalTxs.length,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(batchRef, planned.updatedBatch);
      for (const rtx of planned.reversalTxs) {
        tx.set(doc(firestore, HARDWARE_COLLECTIONS.ledger, rtx.id), rtx);
      }
      for (const updItem of planned.updatedItems) {
        tx.set(doc(firestore, HARDWARE_COLLECTIONS.items, updItem.id), updItem);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return {
        batch: planned.updatedBatch,
        reversalTxs: planned.reversalTxs,
        items: planned.updatedItems,
      };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(
      error,
      OperationType.WRITE,
      `${HARDWARE_COLLECTIONS.purchaseBatches}/${batchId}`
    );
  }
}

function syncHardwareBomLineCounters(
  bomData: ProjectBOMRecord | null,
  matcher: { bom_line_id?: string; item_id: string },
  delta: { issued?: number; returned?: number },
  txId: string,
  nowIso: string,
  actorId: string
): ProjectBOMRecord | null {
  if (!bomData || !Array.isArray(bomData.items)) return null;
  let touched = false;
  const nextItems: ProjectBOMLineItem[] = bomData.items.map((line) => {
    const matchesLine =
      (matcher.bom_line_id && line.id === matcher.bom_line_id) ||
      (line.type === 'hardware' && (line.material_id === matcher.item_id || line.id === matcher.item_id));
    if (!matchesLine || touched) return line;
    touched = true;
    const issuedAdd = delta.issued || 0;
    const returnedAdd = delta.returned || 0;
    const nextIssued = roundQty(Math.max(0, (Number(line.issued_qty) || 0) + issuedAdd));
    const nextReturned = roundQty(Math.max(0, (Number(line.returned_qty) || 0) + returnedAdd));
    const nextReserved =
      issuedAdd > 0
        ? roundQty(Math.max(0, (Number(line.reserved_qty) || 0) - issuedAdd))
        : roundQty(Math.max(0, Number(line.reserved_qty) || 0));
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
    last_hw_tx_id: txId,
    updated_at: nowIso,
    updated_by: actorId,
  };
}

export interface RecordIssueInput extends HardwareActorContext {
  tx_id?: string;
  item_id: string;
  quantity: number;
  transaction_date?: string;
  job_id?: string;
  bom_project_id?: string;
  bom_line_id?: string;
  staff_id?: string;
  staff_name?: string;
  override_reason?: string;
  notes?: string;
}

export async function recordIssueTransaction(
  input: RecordIssueInput
): Promise<{
  item: HardwareItemV2;
  ledgerTx: HardwareLedgerTransaction;
  allocation: HardwareIssueAllocation;
  job: HardwareJob | null;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'issues.create', 'issue hardware stock');

  const txId = (input.tx_id || generateSafeFirestoreId('tx_iss')).trim();
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();
  const qty = roundQty(Number(input.quantity));

  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error('INVALID_ISSUE_QTY: Issue quantity must be greater than 0.');
  }

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, input.item_id);
  const txRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, txId);
  const allocRef = doc(firestore, HARDWARE_COLLECTIONS.allocations, txId);
  const jobRef = input.job_id ? doc(firestore, HARDWARE_COLLECTIONS.jobs, input.job_id) : null;
  const bomRef = input.bom_project_id
    ? doc(firestore, 'mrp_project_boms', input.bom_project_id)
    : null;

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'issues.create', 'issue hardware stock');

      const [itemSnap, txSnap, allocSnap, jobSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        tx.get(txRef),
        tx.get(allocRef),
        jobRef ? tx.get(jobRef) : Promise.resolve(null),
        bomRef ? tx.get(bomRef) : Promise.resolve(null),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists() || allocSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Issue transaction "${txId}" already exists.`);
      }

      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };
      if (current.is_archived) {
        throw new Error(`ITEM_ARCHIVED: Cannot issue archived item "${current.name}".`);
      }

      let currentJob: HardwareJob | null = null;
      if (jobRef) {
        if (!jobSnap || !jobSnap.exists()) {
          throw new Error(`JOB_NOT_FOUND: Hardware job "${input.job_id}" does not exist.`);
        }
        currentJob = { ...(jobSnap.data() as HardwareJob), id: jobSnap.id };
        if (currentJob.status === 'Completed') {
          throw new Error(`JOB_ALREADY_COMPLETED: Cannot issue hardware to Completed job "${currentJob.job_number}".`);
        }
      }

      const willGoNegative = roundQty((Number(current.available_stock) || 0) - qty) < 0;
      const overrideReason = (input.override_reason || '').trim();
      if (willGoNegative) {
        if (!ctx.isVerifiedSuperAdmin && !hasHardwareCapability(ctx.permissions, 'issues.override_negative')) {
          throw new Error(
            `INSUFFICIENT_STOCK_ADMIN_OVERRIDE_REQUIRED: Insufficient stock (${current.available_stock}) for issuing ${qty}. Capability "issues.override_negative" is required.`
          );
        }
        if (overrideReason.length < 3) {
          throw new Error(
            'OVERRIDE_REASON_REQUIRED: Issuing into negative stock requires a descriptive override reason.'
          );
        }
      }

      const state = toValuationState(current);
      const lockedRate = roundRate(
        state.avg_unit_cost > 0
          ? state.avg_unit_cost
          : state.latest_unit_cost > 0
          ? state.latest_unit_cost
          : Math.max(0, Number(current.unit_cost) || 0)
      );

      const step = applyStockOutflow(state, qty, lockedRate);
      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;

      const ledgerTx: HardwareLedgerTransaction = {
        id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        tx_type: 'ISSUE',
        ledger_sequence: nextSeq,
        transaction_date: txDate,
        quantity: qty,
        signed_quantity: -qty,
        unit_cost: lockedRate,
        total_cost_excl_gst: step.total_cost_excl_gst,
        ...(currentJob
          ? {
              job_id: currentJob.id,
              job_number: currentJob.job_number,
              order_id: currentJob.order_id,
              order_line_id: currentJob.order_line_id,
              article_no: currentJob.article_no,
            }
          : {}),
        ...(input.staff_id ? { staff_id: input.staff_id } : {}),
        ...(input.staff_name ? { staff_name: input.staff_name.trim() } : {}),
        ...(willGoNegative
          ? { negative_stock_override: true, override_reason: overrideReason }
          : {}),
        ...(input.notes ? { notes: input.notes.trim() } : {}),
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

      const allocation: HardwareIssueAllocation = {
        id: txId,
        issue_tx_id: txId,
        item_id: current.id,
        ...(current.item_code_normalized ? { item_code: current.item_code_normalized } : {}),
        item_name: current.name,
        ...(currentJob
          ? {
              job_id: currentJob.id,
              job_number: currentJob.job_number,
              order_id: currentJob.order_id,
            }
          : {}),
        issued_quantity: qty,
        returned_quantity: 0,
        remaining_returnable_quantity: qty,
        locked_unit_cost: lockedRate,
        is_reversed: false,
        last_tx_id: txId,
        created_at: nowIso,
        created_by: ctx.userId,
        updated_at: nowIso,
      };

      const updatedItem: HardwareItemV2 = {
        ...current,
        available_stock: step.available_stock,
        stock_value: step.stock_value,
        avg_unit_cost: step.avg_unit_cost,
        unit_cost: step.avg_unit_cost,
        issued_qty: roundQty((Number(current.issued_qty) || 0) + qty),
        ledger_sequence: nextSeq,
        last_ledger_tx_id: txId,
        updated_at: nowIso,
        updated_by: ctx.userId,
      };

      let updatedJob: HardwareJob | null = null;
      if (currentJob && jobRef) {
        const nextIssuedQty = roundQty((Number(currentJob.issued_qty_total) || 0) + qty);
        const nextReturnedQty = roundQty(Number(currentJob.returned_qty_total) || 0);
        const nextIssuedCost = roundCurrency((Number(currentJob.issued_cost_total) || 0) + step.total_cost_excl_gst);
        const nextReturnedCost = roundCurrency(Number(currentJob.returned_cost_total) || 0);

        updatedJob = {
          ...currentJob,
          issued_qty_total: nextIssuedQty,
          returned_qty_total: nextReturnedQty,
          net_qty_total: roundQty(Math.max(0, nextIssuedQty - nextReturnedQty)),
          issued_cost_total: nextIssuedCost,
          returned_cost_total: nextReturnedCost,
          net_hardware_cost: roundCurrency(Math.max(0, nextIssuedCost - nextReturnedCost)),
          last_ledger_tx_id: txId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };
      }

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware_issue',
        entityId: current.id,
        entityLabel: `${current.name}${currentJob ? ` → ${currentJob.job_number}` : ''}`,
        summary: `Issued ${qty} ${current.unit} of ${current.name} @ ₹${lockedRate}${willGoNegative ? ' (Negative-Stock Override)' : ''}`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'ISSUE',
          ledger_sequence: nextSeq,
          quantity: qty,
          locked_unit_cost: lockedRate,
          ...(currentJob ? { job_id: currentJob.id, job_number: currentJob.job_number } : {}),
          negative_stock_override: willGoNegative,
        },
        firestore,
        authOverride: ctx.session,
      });

      const updatedBom =
        bomRef && bomSnap && bomSnap.exists()
          ? syncHardwareBomLineCounters(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: input.bom_line_id, item_id: current.id },
              { issued: qty },
              txId,
              nowIso,
              ctx.userId
            )
          : null;

      tx.set(txRef, ledgerTx);
      tx.set(allocRef, allocation);
      tx.set(itemRef, updatedItem);
      if (jobRef && updatedJob) {
        tx.set(jobRef, updatedJob);
      }
      if (bomRef && updatedBom) {
        tx.set(bomRef, updatedBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, ledgerTx, allocation, job: updatedJob };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface RecordReturnInput extends HardwareActorContext {
  tx_id?: string;
  original_issue_tx_id: string;
  quantity: number;
  reason: string;
  transaction_date?: string;
  bom_project_id?: string;
  bom_line_id?: string;
  staff_id?: string;
  staff_name?: string;
  notes?: string;
}

export async function recordReturnTransaction(
  input: RecordReturnInput
): Promise<{
  item: HardwareItemV2;
  ledgerTx: HardwareLedgerTransaction;
  allocation: HardwareIssueAllocation;
  job: HardwareJob | null;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'returns.create', 'record hardware return');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('RETURN_REASON_REQUIRED: Returning hardware requires a descriptive reason.');
  }

  const txId = (input.tx_id || generateSafeFirestoreId('tx_ret')).trim();
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();

  const origTxRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, input.original_issue_tx_id);
  const allocRef = doc(firestore, HARDWARE_COLLECTIONS.allocations, input.original_issue_tx_id);
  const returnTxRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, txId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'returns.create', 'record hardware return');

      // Phase 1 reads: orig tx, allocation, return tx
      const [origTxSnap, allocSnap, returnTxSnap] = await Promise.all([
        tx.get(origTxRef),
        tx.get(allocRef),
        tx.get(returnTxRef),
      ]);

      if (!origTxSnap.exists() || !allocSnap.exists()) {
        throw new Error(
          `ISSUE_ALLOCATION_NOT_FOUND: Original issue "${input.original_issue_tx_id}" or allocation record does not exist.`
        );
      }
      if (returnTxSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Return transaction "${txId}" already exists.`);
      }

      const origTx = origTxSnap.data() as HardwareLedgerTransaction;
      const alloc = allocSnap.data() as HardwareIssueAllocation;

      if (origTx.tx_type !== 'ISSUE') {
        throw new Error(`INVALID_RETURN_TARGET: Transaction "${origTx.id}" is "${origTx.tx_type}", not ISSUE.`);
      }

      const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, origTx.item_id);
      const jobRef = origTx.job_id ? doc(firestore, HARDWARE_COLLECTIONS.jobs, origTx.job_id) : null;
      const bomRef = input.bom_project_id
        ? doc(firestore, 'mrp_project_boms', input.bom_project_id)
        : null;

      // Phase 2 reads (still before any writes!)
      const [itemSnap, jobSnap, bomSnap] = await Promise.all([
        tx.get(itemRef),
        jobRef ? tx.get(jobRef) : Promise.resolve(null),
        bomRef ? tx.get(bomRef) : Promise.resolve(null),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${origTx.item_id}" does not exist.`);
      }
      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };

      let currentJob: HardwareJob | null = null;
      if (jobRef) {
        if (!jobSnap || !jobSnap.exists()) {
          throw new Error(`JOB_NOT_FOUND: Hardware job "${origTx.job_id}" does not exist.`);
        }
        currentJob = { ...(jobSnap.data() as HardwareJob), id: jobSnap.id };
        if (currentJob.status === 'Completed') {
          throw new Error(`JOB_ALREADY_COMPLETED: Cannot return hardware on Completed job "${currentJob.job_number}".`);
        }
      }

      const validated = validateReturnAllocation(alloc, input.quantity);
      const qty = roundQty(Number(input.quantity));
      const step = applyStockInflow(toValuationState(current), qty, validated.locked_unit_cost);
      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const cleanNotes = (input.notes || '').trim();

      const ledgerTx: HardwareLedgerTransaction = {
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
        original_issue_tx_id: origTx.id,
        ...(currentJob
          ? {
              job_id: currentJob.id,
              job_number: currentJob.job_number,
              order_id: currentJob.order_id,
              order_line_id: currentJob.order_line_id,
              article_no: currentJob.article_no,
            }
          : {}),
        ...(input.staff_id ? { staff_id: input.staff_id } : {}),
        ...(input.staff_name ? { staff_name: input.staff_name.trim() } : {}),
        reason,
        ...(cleanNotes ? { notes: cleanNotes } : {}),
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

      const updatedAlloc: HardwareIssueAllocation = {
        ...alloc,
        returned_quantity: validated.new_returned_quantity,
        remaining_returnable_quantity: validated.new_remaining_returnable_quantity,
        last_tx_id: txId,
        updated_at: nowIso,
      };

      const updatedItem: HardwareItemV2 = {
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

      let updatedJob: HardwareJob | null = null;
      if (currentJob && jobRef) {
        const nextIssuedQty = roundQty(Number(currentJob.issued_qty_total) || 0);
        const nextReturnedQty = roundQty((Number(currentJob.returned_qty_total) || 0) + qty);
        const nextIssuedCost = roundCurrency(Number(currentJob.issued_cost_total) || 0);
        const nextReturnedCost = roundCurrency((Number(currentJob.returned_cost_total) || 0) + validated.total_return_cost);

        updatedJob = {
          ...currentJob,
          issued_qty_total: nextIssuedQty,
          returned_qty_total: nextReturnedQty,
          net_qty_total: roundQty(Math.max(0, nextIssuedQty - nextReturnedQty)),
          issued_cost_total: nextIssuedCost,
          returned_cost_total: nextReturnedCost,
          net_hardware_cost: roundCurrency(Math.max(0, nextIssuedCost - nextReturnedCost)),
          last_ledger_tx_id: txId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };
      }

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware_return',
        entityId: current.id,
        entityLabel: `${current.name}${currentJob ? ` ← ${currentJob.job_number}` : ''}`,
        summary: `Returned ${qty} ${current.unit} of ${current.name} at original issue rate ₹${validated.locked_unit_cost} (${reason})`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'RETURN',
          original_issue_tx_id: origTx.id,
          ledger_sequence: nextSeq,
          quantity: qty,
          locked_unit_cost: validated.locked_unit_cost,
          reason,
        },
        firestore,
        authOverride: ctx.session,
      });

      const updatedBom =
        bomRef && bomSnap && bomSnap.exists()
          ? syncHardwareBomLineCounters(
              bomSnap.data() as ProjectBOMRecord,
              { bom_line_id: input.bom_line_id, item_id: current.id },
              { returned: qty },
              txId,
              nowIso,
              ctx.userId
            )
          : null;

      tx.set(returnTxRef, ledgerTx);
      tx.set(allocRef, updatedAlloc);
      tx.set(itemRef, updatedItem);
      if (jobRef && updatedJob) {
        tx.set(jobRef, updatedJob);
      }
      if (bomRef && updatedBom) {
        tx.set(bomRef, updatedBom);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, ledgerTx, allocation: updatedAlloc, job: updatedJob };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface RecordAdjustmentInput extends HardwareActorContext {
  tx_id?: string;
  item_id: string;
  signed_quantity: number;
  reason: string;
  unit_cost_override?: number;
  transaction_date?: string;
  notes?: string;
}

export async function recordAdjustmentTransaction(
  input: RecordAdjustmentInput
): Promise<{ item: HardwareItemV2; ledgerTx: HardwareLedgerTransaction }> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'adjustments.create', 'record stock adjustment');

  const reason = (input.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('ADJUSTMENT_REASON_REQUIRED: Stock adjustments require an audit reason.');
  }

  const signedQty = roundQty(Number(input.signed_quantity));
  if (!Number.isFinite(signedQty) || Math.abs(signedQty) <= QTY_EPSILON) {
    throw new Error('INVALID_ADJUSTMENT_QTY: Adjustment quantity cannot be zero.');
  }

  const txId = (input.tx_id || generateSafeFirestoreId('tx_adj')).trim();
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();

  const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, input.item_id);
  const txRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, txId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'adjustments.create', 'record stock adjustment');

      const [itemSnap, txSnap] = await Promise.all([tx.get(itemRef), tx.get(txRef)]);
      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${input.item_id}" does not exist.`);
      }
      if (txSnap.exists()) {
        throw new Error(`DUPLICATE_TX_ID: Adjustment transaction "${txId}" already exists.`);
      }

      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };
      const state = toValuationState(current);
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
      const ledgerTx: HardwareLedgerTransaction = {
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
        ...(step.stock_after < 0 ? { negative_stock_override: true, override_reason: reason } : {}),
        ...(input.notes ? { notes: input.notes.trim() } : {}),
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

      const updatedItem: HardwareItemV2 = {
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
        entityType: 'mrp_hardware_adjustment',
        entityId: current.id,
        entityLabel: current.name,
        summary: `Adjusted ${current.name} by ${signedQty > 0 ? `+${signedQty}` : signedQty} ${current.unit} (${reason})`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        metadata: {
          tx_id: txId,
          tx_type: 'ADJUSTMENT',
          ledger_sequence: nextSeq,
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
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.ledger}/${txId}`);
  }
}

export interface ReverseLedgerInput extends HardwareActorContext {
  original_tx_id: string;
  reversal_reason: string;
  transaction_date?: string;
  /** Configurable synchronous history cap (defaults to 150) */
  history_limit?: number;
}

export async function reverseLedgerTransaction(
  input: ReverseLedgerInput
): Promise<{
  item: HardwareItemV2;
  reversalTx: HardwareLedgerTransaction;
  job: HardwareJob | null;
}> {
  const firestore = input.firestore ?? db;
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'reversals.execute', 'reverse hardware ledger transaction');

  const reversalReason = (input.reversal_reason || '').trim();
  if (reversalReason.length < 3) {
    throw new Error('REVERSAL_REASON_REQUIRED: Transaction reversals require an audit reason.');
  }

  const historyLimit = Math.max(1, Math.floor(input.history_limit ?? MAX_SYNCHRONOUS_ITEM_LEDGER_HISTORY));
  const origTxId = String(input.original_tx_id || '').trim();
  const revTxId = buildReversalTxId(origTxId);
  const txDate = input.transaction_date || todayISTDateString();
  const nowIso = new Date().toISOString();

  const origTxRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, origTxId);
  const revTxRef = doc(firestore, HARDWARE_COLLECTIONS.ledger, revTxId);

  // Bounded pre-read outside transaction to determine item_id & collect history doc IDs for PURCHASE reversal.
  // Re-validated transactionally inside `runTransaction` before commit.
  let preOrigItemId: string | null = null;
  let preHistoryIds: string[] = [];
  let preJobId: string | null = null;

  try {
    const preOrigSnap = await getDoc(origTxRef);
    if (preOrigSnap.exists()) {
      const preOrig = preOrigSnap.data() as HardwareLedgerTransaction;
      if (preOrig.tx_type === 'PURCHASE') {
        assertHardwareCapability(preCtx, 'purchases.reverse', 'reverse hardware purchase ledger entry');
      }
      preOrigItemId = preOrig.item_id;
      preJobId = preOrig.job_id || null;

      if (preOrig.tx_type === 'PURCHASE' || preOrig.tx_type === 'OPENING') {
        const histSnap = await getDocs(
          query(
            collection(firestore, HARDWARE_COLLECTIONS.ledger),
            where('item_id', '==', preOrigItemId),
            orderBy('ledger_sequence', 'asc'),
            limit(historyLimit + 1)
          )
        );
        if (histSnap.docs.length > historyLimit) {
          throw new Error(
            `PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED: Item "${preOrigItemId}" has more than ${historyLimit} ledger entries. Synchronous PURCHASE reversal aborted to protect transaction consistency; use the Admin offline reconciliation/adjustment workflow.`
          );
        }
        preHistoryIds = histSnap.docs.map((d) => d.id);
      }
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('PURCHASE_REVERSAL_HISTORY_LIMIT_EXCEEDED') ||
        error.message.startsWith('PERMISSION_DENIED'))
    ) {
      throw error;
    }
    wrapAndRethrowFirestoreError(error, OperationType.GET, `${HARDWARE_COLLECTIONS.ledger}/${origTxId}`);
  }

  try {
    return await runTransaction(firestore, async (tx) => {
      // Phase 1 reads
      const ctx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
      assertHardwareCapability(ctx, 'reversals.execute', 'reverse hardware ledger transaction');

      const [origSnap, revSnap] = await Promise.all([tx.get(origTxRef), tx.get(revTxRef)]);

      if (!origSnap.exists()) {
        throw new Error(`ORIGINAL_TX_NOT_FOUND: Ledger transaction "${origTxId}" does not exist.`);
      }
      if (revSnap.exists()) {
        throw new Error(`DUPLICATE_REVERSAL: Transaction "${origTxId}" has already been reversed by "${revTxId}".`);
      }

      const origTx = { ...(origSnap.data() as HardwareLedgerTransaction), id: origSnap.id };
      if (origTx.tx_type === 'REVERSAL') {
        throw new Error('CANNOT_REVERSE_REVERSAL: Reversing another REVERSAL transaction is prohibited.');
      }
      if (origTx.tx_type === 'PURCHASE') {
        assertHardwareCapability(ctx, 'purchases.reverse', 'reverse hardware purchase ledger entry');
      }

      const itemRef = doc(firestore, HARDWARE_COLLECTIONS.items, origTx.item_id);
      const allocId =
        origTx.tx_type === 'ISSUE'
          ? origTx.id
          : origTx.tx_type === 'RETURN'
          ? origTx.original_issue_tx_id || ''
          : '';
      const allocRef = allocId ? doc(firestore, HARDWARE_COLLECTIONS.allocations, allocId) : null;
      const jobId = origTx.job_id || preJobId || '';
      const jobRef = jobId ? doc(firestore, HARDWARE_COLLECTIONS.jobs, jobId) : null;
      const batchRef =
        origTx.tx_type === 'PURCHASE' && origTx.invoice_batch_id
          ? doc(firestore, HARDWARE_COLLECTIONS.purchaseBatches, origTx.invoice_batch_id)
          : null;

      if ((origTx.tx_type === 'PURCHASE' || origTx.tx_type === 'OPENING') && preHistoryIds.length === 0) {
        throw new Error(
          `PURCHASE_REVERSAL_REQUIRES_HISTORY: Unable to verify ledger history for item "${origTx.item_id}".`
        );
      }
      if (preOrigItemId && preOrigItemId !== origTx.item_id) {
        throw new Error('CONCURRENT_ITEM_MISMATCH: Pre-queried ledger history does not match target item.');
      }

      const historyRefs =
        origTx.tx_type === 'PURCHASE' || origTx.tx_type === 'OPENING'
          ? preHistoryIds.map((id) => doc(firestore, HARDWARE_COLLECTIONS.ledger, id))
          : [];

      // Phase 2 reads (still strictly before any writes)
      const [itemSnap, allocSnap, jobSnap, batchSnap, ...historySnaps] = await Promise.all([
        tx.get(itemRef),
        allocRef ? tx.get(allocRef) : Promise.resolve(null),
        jobRef ? tx.get(jobRef) : Promise.resolve(null),
        batchRef ? tx.get(batchRef) : Promise.resolve(null),
        ...historyRefs.map((r) => tx.get(r)),
      ]);

      if (!itemSnap.exists()) {
        throw new Error(`ITEM_NOT_FOUND: Hardware item "${origTx.item_id}" does not exist.`);
      }
      const current = { ...(itemSnap.data() as HardwareItemV2), id: itemSnap.id };

      let currentAlloc: HardwareIssueAllocation | null = null;
      if (allocRef) {
        if (!allocSnap || !allocSnap.exists()) {
          throw new Error(`ISSUE_ALLOCATION_NOT_FOUND: Missing allocation "${allocId}" for reversal.`);
        }
        currentAlloc = { ...(allocSnap.data() as HardwareIssueAllocation), id: allocSnap.id };
      }

      let currentJob: HardwareJob | null = null;
      if (jobRef) {
        if (!jobSnap || !jobSnap.exists()) {
          throw new Error(`JOB_NOT_FOUND: Hardware job "${jobId}" does not exist.`);
        }
        currentJob = { ...(jobSnap.data() as HardwareJob), id: jobSnap.id };
        if (currentJob.status === 'Completed' && (origTx.tx_type === 'ISSUE' || origTx.tx_type === 'RETURN')) {
          throw new Error(
            `JOB_ALREADY_COMPLETED: Cannot reverse ${origTx.tx_type} on Completed job "${currentJob.job_number}".`
          );
        }
      }

      const currentBatch: HardwarePurchaseBatch | null =
        batchRef && batchSnap && batchSnap.exists()
          ? { ...(batchSnap.data() as HardwarePurchaseBatch), id: batchSnap.id }
          : null;

      if (origTx.tx_type === 'ISSUE' && currentAlloc) {
        if (roundQty(currentAlloc.returned_quantity) > QTY_EPSILON) {
          throw new Error(
            `ISSUE_HAS_RETURNS_MUST_REVERSE_RETURNS_FIRST: Issue "${origTx.id}" has ${currentAlloc.returned_quantity} returned units. Reverse its RETURN transactions before reversing the ISSUE.`
          );
        }
        if (currentAlloc.is_reversed) {
          throw new Error(`DUPLICATE_REVERSAL: Issue allocation "${origTx.id}" is already marked reversed.`);
        }
      }

      const nextSeq = (Number(current.ledger_sequence) || 0) + 1;
      const reversibleType = origTx.tx_type as HardwareReversibleTxType;
      const stateBefore = toValuationState(current);

      let reversalTx: HardwareLedgerTransaction;
      let updatedItem: HardwareItemV2;
      let updatedAlloc: HardwareIssueAllocation | null = currentAlloc;
      let updatedJob: HardwareJob | null = currentJob;
      let updatedBatch: HardwarePurchaseBatch | null = null;

      if (origTx.tx_type === 'PURCHASE' || origTx.tx_type === 'OPENING') {
        const readHistory = historySnaps
          .filter((s) => s.exists())
          .map((s) => ({ ...(s.data() as HardwareLedgerTransaction), id: s.id }));

        verifyPurchaseReversalHistoryConsistency(current, readHistory, origTx.id, historyLimit);

        const draftReversal: HardwareLedgerTransaction = {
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

        const replay = replayItemLedger([...readHistory, draftReversal], 0);
        reversalTx = {
          ...draftReversal,
          stock_after: replay.available_stock,
          avg_cost_after: replay.avg_unit_cost,
          stock_value_after: replay.stock_value,
          ...(replay.available_stock < 0
            ? { negative_stock_override: true, override_reason: reversalReason }
            : {}),
        };

        updatedItem = {
          ...current,
          available_stock: replay.available_stock,
          stock_value: replay.stock_value,
          avg_unit_cost: replay.avg_unit_cost,
          unit_cost: replay.unit_cost,
          opening_qty: replay.opening_qty,
          purchased_qty: replay.purchased_qty,
          issued_qty: replay.issued_qty,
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
      } else {
        // ISSUE, RETURN, or ADJUSTMENT reversal (O(1) deterministic opposite delta at new ledger_sequence)
        const oppositeSigned = roundQty(-origTx.signed_quantity);
        const step =
          oppositeSigned >= 0
            ? applyStockInflow(stateBefore, oppositeSigned, origTx.unit_cost, {
                allowZeroOpening: oppositeSigned === 0,
              })
            : applyStockOutflow(stateBefore, Math.abs(oppositeSigned), origTx.unit_cost);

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
          unit_cost: origTx.unit_cost,
          total_cost_excl_gst: origTx.total_cost_excl_gst,
          reversed_tx_id: origTx.id,
          reversed_tx_type: reversibleType,
          reversal_reason: reversalReason,
          ...(origTx.original_issue_tx_id ? { original_issue_tx_id: origTx.original_issue_tx_id } : {}),
          ...(origTx.job_id ? { job_id: origTx.job_id, job_number: origTx.job_number, order_id: origTx.order_id } : {}),
          ...(step.stock_after < 0 ? { negative_stock_override: true, override_reason: reversalReason } : {}),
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
          stock_value: step.stock_value,
          avg_unit_cost: step.avg_unit_cost,
          unit_cost: step.avg_unit_cost,
          ...(origTx.tx_type === 'ISSUE'
            ? { issued_qty: roundQty(Math.max(0, (Number(current.issued_qty) || 0) - origTx.quantity)) }
            : origTx.tx_type === 'RETURN'
            ? { returned_qty: roundQty(Math.max(0, (Number(current.returned_qty) || 0) - origTx.quantity)) }
            : { adjusted_qty: roundQty((Number(current.adjusted_qty) || 0) + oppositeSigned) }),
          ledger_sequence: nextSeq,
          last_ledger_tx_id: revTxId,
          updated_at: nowIso,
          updated_by: ctx.userId,
        };

        if (origTx.tx_type === 'ISSUE' && currentAlloc) {
          updatedAlloc = {
            ...currentAlloc,
            remaining_returnable_quantity: 0,
            is_reversed: true,
            reversed_by_tx_id: revTxId,
            last_tx_id: revTxId,
            updated_at: nowIso,
          };
        } else if (origTx.tx_type === 'RETURN' && currentAlloc) {
          const nextReturned = roundQty(Math.max(0, currentAlloc.returned_quantity - origTx.quantity));
          updatedAlloc = {
            ...currentAlloc,
            returned_quantity: nextReturned,
            remaining_returnable_quantity: roundQty(Math.max(0, currentAlloc.issued_quantity - nextReturned)),
            last_tx_id: revTxId,
            updated_at: nowIso,
          };
        }

        if (currentJob && jobRef) {
          if (origTx.tx_type === 'ISSUE') {
            const nextIssuedQty = roundQty(Math.max(0, (Number(currentJob.issued_qty_total) || 0) - origTx.quantity));
            const nextReturnedQty = roundQty(Number(currentJob.returned_qty_total) || 0);
            const nextIssuedCost = roundCurrency(
              Math.max(0, (Number(currentJob.issued_cost_total) || 0) - origTx.total_cost_excl_gst)
            );
            const nextReturnedCost = roundCurrency(Number(currentJob.returned_cost_total) || 0);

            updatedJob = {
              ...currentJob,
              issued_qty_total: nextIssuedQty,
              returned_qty_total: nextReturnedQty,
              net_qty_total: roundQty(Math.max(0, nextIssuedQty - nextReturnedQty)),
              issued_cost_total: nextIssuedCost,
              returned_cost_total: nextReturnedCost,
              net_hardware_cost: roundCurrency(Math.max(0, nextIssuedCost - nextReturnedCost)),
              last_ledger_tx_id: revTxId,
              updated_at: nowIso,
              updated_by: ctx.userId,
            };
          } else if (origTx.tx_type === 'RETURN') {
            const nextIssuedQty = roundQty(Number(currentJob.issued_qty_total) || 0);
            const nextReturnedQty = roundQty(
              Math.max(0, (Number(currentJob.returned_qty_total) || 0) - origTx.quantity)
            );
            const nextIssuedCost = roundCurrency(Number(currentJob.issued_cost_total) || 0);
            const nextReturnedCost = roundCurrency(
              Math.max(0, (Number(currentJob.returned_cost_total) || 0) - origTx.total_cost_excl_gst)
            );

            updatedJob = {
              ...currentJob,
              issued_qty_total: nextIssuedQty,
              returned_qty_total: nextReturnedQty,
              net_qty_total: roundQty(Math.max(0, nextIssuedQty - nextReturnedQty)),
              issued_cost_total: nextIssuedCost,
              returned_cost_total: nextReturnedCost,
              net_hardware_cost: roundCurrency(Math.max(0, nextIssuedCost - nextReturnedCost)),
              last_ledger_tx_id: revTxId,
              updated_at: nowIso,
              updated_by: ctx.userId,
            };
          }
        }
      }

      const activityEntry = buildRuleBoundActivityWrite({
        actor: ctx.actor,
        module: 'mrp',
        action: 'UPDATE',
        entityType: 'mrp_hardware_reversal',
        entityId: current.id,
        entityLabel: `${current.name} (${origTx.tx_type} Reversal)`,
        summary: `Reversed ${origTx.tx_type} (${origTx.id}) on ${current.name}: ${reversalReason}`,
        proof: { collection: HARDWARE_COLLECTIONS.items, documentId: current.id },
        metadata: {
          rev_tx_id: revTxId,
          reversed_tx_id: origTx.id,
          reversed_tx_type: origTx.tx_type,
          ledger_sequence: nextSeq,
        },
        firestore,
        authOverride: ctx.session,
      });

      tx.set(revTxRef, reversalTx);
      tx.set(itemRef, updatedItem);
      if (allocRef && updatedAlloc) {
        tx.set(allocRef, updatedAlloc);
      }
      if (jobRef && updatedJob) {
        tx.set(jobRef, updatedJob);
      }
      if (batchRef && updatedBatch) {
        tx.set(batchRef, updatedBatch);
      }
      tx.set(activityEntry.ref, activityEntry.data);

      return { item: updatedItem, reversalTx, job: updatedJob };
    });
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.WRITE, `${HARDWARE_COLLECTIONS.ledger}/${revTxId}`);
  }
}

/**
 * Fetches the complete `mrp_hardware_ledger` collection using cursor pagination (`startAfter`).
 * Strictly gated behind `ledger.view` capability so non-ledger roles cannot invoke broad ledger scans.
 */
export async function fetchCompleteHardwareLedger(
  firestoreInstance: Firestore = db,
  pageSize = 500
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'ledger.view', 'read complete hardware stock ledger');

  const safePageSize = Math.max(50, Math.min(1000, Math.floor(pageSize)));
  const allDocs: HardwareLedgerTransaction[] = [];
  let cursorDoc: DocumentSnapshot | null = null;

  try {
    // Page continuously until exhausted
    while (true) {
      const q = cursorDoc
        ? query(
            collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger),
            orderBy('created_at', 'desc'),
            startAfter(cursorDoc),
            limit(safePageSize)
          )
        : query(
            collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger),
            orderBy('created_at', 'desc'),
            limit(safePageSize)
          );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        allDocs.push({ ...(d.data() as HardwareLedgerTransaction), id: d.id });
      }
      if (snap.docs.length < safePageSize) {
        break;
      }
      cursorDoc = snap.docs[snap.docs.length - 1];
    }
    return allDocs;
  } catch (error) {
    wrapAndRethrowFirestoreError(error, OperationType.LIST, HARDWARE_COLLECTIONS.ledger);
  }
}

// ==========================================
// 5. STAGE 4 LEAST-PRIVILEGE SCOPED READS & PROJECTIONS
// ==========================================

async function fetchLedgerByTxTypeScope(
  firestoreInstance: Firestore,
  targetType: 'PURCHASE' | 'ISSUE' | 'RETURN' | 'ADJUSTMENT',
  limitCount = 500
): Promise<HardwareLedgerTransaction[]> {
  const safeLimit = Math.max(25, Math.min(1000, Math.floor(limitCount)));
  const ledgerCol = collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger);
  const [directSnap, reversalSnap] = await Promise.all([
    getDocs(
      query(
        ledgerCol,
        where('tx_type', '==', targetType),
        orderBy('created_at', 'desc'),
        limit(safeLimit)
      )
    ),
    getDocs(
      query(
        ledgerCol,
        where('tx_type', '==', 'REVERSAL'),
        where('reversed_tx_type', '==', targetType),
        orderBy('created_at', 'desc'),
        limit(safeLimit)
      )
    ),
  ]);

  const byId = new Map<string, HardwareLedgerTransaction>();
  for (const d of directSnap.docs) {
    byId.set(d.id, { ...(d.data() as HardwareLedgerTransaction), id: d.id });
  }
  for (const d of reversalSnap.docs) {
    byId.set(d.id, { ...(d.data() as HardwareLedgerTransaction), id: d.id });
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      const dateCmp = String(b.created_at || '').localeCompare(String(a.created_at || ''));
      if (dateCmp !== 0) return dateCmp;
      return (b.ledger_sequence || 0) - (a.ledger_sequence || 0);
    })
    .slice(0, safeLimit);
}

export async function fetchScopedPurchaseLedgerEntries(
  firestoreInstance: Firestore = db,
  limitCount = 500
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'purchases.view', 'read purchase ledger transactions');
  return fetchLedgerByTxTypeScope(firestoreInstance, 'PURCHASE', limitCount);
}

export async function fetchScopedIssueLedgerEntries(
  firestoreInstance: Firestore = db,
  limitCount = 500
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'issues.view', 'read issue ledger transactions');
  return fetchLedgerByTxTypeScope(firestoreInstance, 'ISSUE', limitCount);
}

export async function fetchScopedReturnLedgerEntries(
  firestoreInstance: Firestore = db,
  limitCount = 500
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'returns.view', 'read return ledger transactions');
  return fetchLedgerByTxTypeScope(firestoreInstance, 'RETURN', limitCount);
}

export async function fetchScopedAdjustmentLedgerEntries(
  firestoreInstance: Firestore = db,
  limitCount = 500
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'adjustments.view', 'read stock adjustment ledger transactions');
  return fetchLedgerByTxTypeScope(firestoreInstance, 'ADJUSTMENT', limitCount);
}

export async function fetchJobScopedLedgerEntries(
  jobId: string,
  firestoreInstance: Firestore = db
): Promise<HardwareLedgerTransaction[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'jobs.view', 'read job-scoped hardware ledger entries');
  const cleanJobId = String(jobId || '').trim();
  if (!cleanJobId) return [];

  const snap = await getDocs(
    query(
      collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger),
      where('job_id', '==', cleanJobId),
      orderBy('created_at', 'desc'),
      limit(300)
    )
  );
  return snap.docs.map((d) => ({ ...(d.data() as HardwareLedgerTransaction), id: d.id }));
}

export interface HardwareDashboardProjectionOptions {
  bypassCallable?: boolean;
  callableInvoker?: (
    name: string,
    data?: unknown
  ) => Promise<HardwareDashboardProjection>;
}

export async function fetchHardwareDashboardProjection(
  firestoreInstance: Firestore = db,
  options?: HardwareDashboardProjectionOptions
): Promise<HardwareDashboardProjection> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'dashboard.view', 'read Hardware Dashboard summary');

  if ((firestoreInstance === db && !options?.bypassCallable) || options?.callableInvoker) {
    const invoke =
      options?.callableInvoker ??
      (async (fnName: string, payload?: unknown) => {
        const fn = httpsCallable<unknown, HardwareDashboardProjection>(functions, fnName);
        const res = await fn(payload);
        return res.data;
      });
    return await invoke('getHardwareDashboardProjection', {});
  }

  const canViewFinancials =
    ctx.isVerifiedSuperAdmin ||
    hasAnyHardwareCapability(ctx.permissions, ['reports.view', 'purchases.view', 'ledger.view']);
  const canViewPriceTrends =
    ctx.isVerifiedSuperAdmin || hasHardwareCapability(ctx.permissions, 'reports.view');
  const canViewJobCosts =
    canViewFinancials || hasHardwareCapability(ctx.permissions, 'jobs.view');

  const todayDate = getISTDateString();

  const [itemsSnap, jobsSnap, recentLedgerSnap, todayLedgerSnap] = await Promise.all([
    getDocs(collection(firestoreInstance, HARDWARE_COLLECTIONS.items)),
    getDocs(collection(firestoreInstance, HARDWARE_COLLECTIONS.jobs)),
    getDocs(
      query(
        collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger),
        orderBy('created_at', 'desc'),
        limit(20)
      )
    ),
    getDocs(
      query(
        collection(firestoreInstance, HARDWARE_COLLECTIONS.ledger),
        where('transaction_date', '==', todayDate),
        limit(200)
      )
    ),
  ]);

  const items = itemsSnap.docs.map((d) => ({ ...(d.data() as HardwareItemV2), id: d.id }));
  const activeItems = items.filter((it) => !it.is_archived);
  const archivedItemsCount = items.length - activeItems.length;

  let totalStockUnits = 0;
  let reorderCount = 0;
  let outOfStockCount = 0;
  let totalInventoryValue = 0;
  const categories = new Set<string>();

  for (const it of activeItems) {
    const stock = roundQty(Number(it.available_stock) || 0);
    const threshold = roundQty(Number(it.low_threshold) || 0);
    totalStockUnits = roundQty(totalStockUnits + Math.max(0, stock));
    if (it.category) categories.add(it.category);
    if (stock <= 0) {
      outOfStockCount += 1;
    } else if (stock <= threshold) {
      reorderCount += 1;
    }
    if (canViewFinancials) {
      const val =
        typeof it.stock_value === 'number' && Number.isFinite(it.stock_value)
          ? Math.max(0, it.stock_value)
          : Math.max(0, stock) * Math.max(0, Number(it.avg_unit_cost ?? it.unit_cost) || 0);
      totalInventoryValue = roundCurrency(totalInventoryValue + val);
    }
  }

  const jobs = jobsSnap.docs.map((d) => ({ ...(d.data() as HardwareJob), id: d.id }));
  const pendingJobsRaw = jobs.filter((j) => j.status === 'Active');
  const pendingOrders = new Set(pendingJobsRaw.map((j) => j.order_id).filter(Boolean));
  const pendingJobs: HardwareDashboardJobSummaryProjection[] = pendingJobsRaw
    .slice(0, 12)
    .map((j) => ({
      id: j.id,
      job_number: j.job_number,
      article_no: j.article_no,
      product_name: j.product_name,
      status: j.status,
      issued_qty_total: roundQty(Number(j.issued_qty_total) || 0),
      review_required: Boolean(j.review_required),
      net_hardware_cost: canViewJobCosts ? roundCurrency(Number(j.net_hardware_cost) || 0) : null,
    }));

  const todayTxs = todayLedgerSnap.docs.map((d) => ({
    ...(d.data() as HardwareLedgerTransaction),
    id: d.id,
  }));
  const reversedTodayIds = new Set(
    todayTxs
      .filter((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id)
      .map((t) => t.reversed_tx_id as string)
  );
  const todayPurchases = todayTxs.filter((t) => t.tx_type === 'PURCHASE' && !reversedTodayIds.has(t.id));
  const todayIssues = todayTxs.filter((t) => t.tx_type === 'ISSUE' && !reversedTodayIds.has(t.id));

  const itemUnitById = new Map<string, string>();
  for (const it of items) {
    itemUnitById.set(it.id, it.unit || 'pcs');
  }

  const recentMovements: HardwareDashboardMovementProjection[] = recentLedgerSnap.docs.map((d) => {
    const t = { ...(d.data() as HardwareLedgerTransaction), id: d.id };
    return {
      id: t.id,
      ledger_sequence: Number(t.ledger_sequence) || 0,
      item_id: t.item_id,
      item_name: t.item_name,
      item_unit: itemUnitById.get(t.item_id) || 'pcs',
      tx_type: t.tx_type,
      quantity: roundQty(Number(t.quantity) || 0),
      signed_quantity: roundQty(Number(t.signed_quantity) || 0),
      transaction_date: t.transaction_date,
      created_at: t.created_at,
      negative_stock_override: Boolean(t.negative_stock_override),
      unit_cost: canViewFinancials ? roundRate(Number(t.unit_cost) || 0) : null,
      total_cost_excl_gst: canViewFinancials ? roundCurrency(Number(t.total_cost_excl_gst) || 0) : null,
    };
  });

  const priceTrendHighlights: HardwarePriceTrendSummaryProjection[] = canViewPriceTrends
    ? activeItems
        .filter((it) => (Number(it.purchase_count) || 0) > 0)
        .slice(0, 6)
        .map((it) => {
          const latest = roundRate(Number(it.latest_unit_cost ?? it.avg_unit_cost) || 0);
          const prev =
            typeof it.previous_purchase_rate === 'number' ? roundRate(it.previous_purchase_rate) : null;
          const pct =
            prev && prev > 0 ? Math.round(((latest - prev) / prev) * 1000) / 10 : null;
          return {
            item_id: it.id,
            item_name: it.name,
            item_code: it.item_code_normalized || it.item_code,
            unit: it.unit,
            latest_unit_cost: latest,
            first_purchase_rate:
              typeof it.first_purchase_rate === 'number' ? roundRate(it.first_purchase_rate) : null,
            previous_purchase_rate: prev,
            pct_change_vs_previous: pct,
            purchase_count: Number(it.purchase_count) || 0,
          };
        })
    : [];

  return {
    canViewFinancials,
    canViewPriceTrends,
    totalActiveItems: activeItems.length,
    archivedItemsCount,
    totalStockUnits,
    distinctCategoriesCount: categories.size,
    reorderCount,
    outOfStockCount,
    totalInventoryValue: canViewFinancials ? totalInventoryValue : null,
    todayDate,
    todayPurchasesCount: todayPurchases.length,
    todayPurchasesTaxable: canViewFinancials
      ? roundCurrency(todayPurchases.reduce((s, t) => s + (Number(t.total_cost_excl_gst) || 0), 0))
      : null,
    todayPurchasesGst: canViewFinancials
      ? roundCurrency(todayPurchases.reduce((s, t) => s + (Number(t.gst_amount) || 0), 0))
      : null,
    todayIssuesCount: todayIssues.length,
    todayIssuesJobsCount: new Set(todayIssues.map((t) => t.job_id).filter(Boolean)).size,
    todayIssuesCost: canViewFinancials
      ? roundCurrency(todayIssues.reduce((s, t) => s + (Number(t.total_cost_excl_gst) || 0), 0))
      : null,
    pendingJobsCount: pendingJobsRaw.length,
    pendingJobsWithZeroStockItemRisk: outOfStockCount > 0 ? Math.min(pendingJobsRaw.length, outOfStockCount) : 0,
    pendingJobsDistinctOrdersCount: pendingOrders.size,
    recentMovements,
    pendingJobs,
    priceTrendHighlights,
  };
}

export async function fetchHardwarePriceTrendsReportProjection(
  firestoreInstance: Firestore = db
): Promise<{
  summaries: HardwarePriceTrendSummaryProjection[];
  pointsByItemId: Record<string, HardwarePriceTrendPointProjection[]>;
}> {
  const ctx = await resolveVerifiedHardwareActorContext(firestoreInstance);
  assertHardwareCapability(ctx, 'reports.view', 'read Hardware Purchase Price Trends report');

  const [itemsSnap, purchaseTxs] = await Promise.all([
    getDocs(collection(firestoreInstance, HARDWARE_COLLECTIONS.items)),
    fetchLedgerByTxTypeScope(firestoreInstance, 'PURCHASE', 800),
  ]);

  const items = itemsSnap.docs.map((d) => ({ ...(d.data() as HardwareItemV2), id: d.id }));
  const reversedIds = new Set(
    purchaseTxs
      .filter((t) => t.tx_type === 'REVERSAL' && t.reversed_tx_id)
      .map((t) => t.reversed_tx_id as string)
  );
  const activePurchases = purchaseTxs.filter(
    (t) => t.tx_type === 'PURCHASE' && !reversedIds.has(t.id)
  );

  const pointsByItemId: Record<string, HardwarePriceTrendPointProjection[]> = {};
  for (const it of items) {
    const itemPurchases = activePurchases
      .filter((t) => t.item_id === it.id)
      .sort(
        (a, b) =>
          (a.transaction_date || '').localeCompare(b.transaction_date || '') ||
          (a.ledger_sequence || 0) - (b.ledger_sequence || 0)
      );
    const points: HardwarePriceTrendPointProjection[] = [];
    for (let i = 0; i < itemPurchases.length; i++) {
      const cur = itemPurchases[i];
      const prevRate = i > 0 ? Number(itemPurchases[i - 1].unit_cost) || 0 : 0;
      const curRate = roundRate(Number(cur.unit_cost) || 0);
      const pct =
        prevRate > 0 ? Math.round(((curRate - prevRate) / prevRate) * 1000) / 10 : null;
      points.push({
        tx_id: cur.id,
        item_id: it.id,
        transaction_date: cur.transaction_date,
        supplier_name: String(cur.supplier_name || it.supplier || 'Direct Purchase'),
        quantity: roundQty(Number(cur.quantity) || 0),
        unit_rate_excl_gst: curRate,
        pct_change_vs_prev: pct,
      });
    }
    if (points.length > 0) {
      pointsByItemId[it.id] = points;
    }
  }

  const summaries: HardwarePriceTrendSummaryProjection[] = items
    .filter((it) => !it.is_archived)
    .map((it) => {
      const pts = pointsByItemId[it.id] || [];
      const latestPt = pts.length > 0 ? pts[pts.length - 1] : null;
      const prevPt = pts.length > 1 ? pts[pts.length - 2] : null;
      const latestRate = latestPt
        ? latestPt.unit_rate_excl_gst
        : roundRate(Number(it.latest_unit_cost ?? it.avg_unit_cost) || 0);
      const prevRate = prevPt
        ? prevPt.unit_rate_excl_gst
        : typeof it.previous_purchase_rate === 'number'
        ? roundRate(it.previous_purchase_rate)
        : null;
      const firstRate =
        pts.length > 0
          ? pts[0].unit_rate_excl_gst
          : typeof it.first_purchase_rate === 'number'
          ? roundRate(it.first_purchase_rate)
          : null;
      const pct =
        prevRate && prevRate > 0 ? Math.round(((latestRate - prevRate) / prevRate) * 1000) / 10 : null;

      return {
        item_id: it.id,
        item_name: it.name,
        item_code: it.item_code_normalized || it.item_code,
        unit: it.unit,
        latest_unit_cost: latestRate,
        first_purchase_rate: firstRate,
        previous_purchase_rate: prevRate,
        pct_change_vs_previous: pct,
        purchase_count: pts.length || Number(it.purchase_count) || 0,
      };
    });

  return { summaries, pointsByItemId };
}


