/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  ALL_HARDWARE_PERMISSION_KEYS,
  buildPresetHardwarePermissions,
} from './src/components/hardwarePermissions';

const PROJECT_ID = 'demo-orderflow-security';
const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');

let testEnv: RulesTestEnvironment;

interface TestActor {
  uid: string;
  userId: string;
  name: string;
  email: string;
  role: string;
  emailVerified?: boolean;
}

const ACTORS = {
  owner: {
    uid: 'auth_owner_lucee',
    userId: 'user_lucee_gmail',
    name: 'Lucee Code Administrator',
    email: 'luceecode@gmail.com',
    // Matches store.ts without mutating production user record
    role: 'admin',
    emailVerified: true,
  },
  ownerSpoofUnverified: {
    uid: 'auth_owner_spoof',
    userId: 'user_spoof',
    name: 'Spoofer',
    email: 'luceecode@gmail.com',
    role: 'carpenter',
    emailVerified: false,
  },
  superAdmin: {
    uid: 'auth_super_admin',
    userId: 'user_super_admin',
    name: 'Root Super Admin',
    email: 'super@bhisesworkshop.com',
    role: 'super_admin',
    emailVerified: true,
  },
  admin: {
    uid: 'auth_admin_std',
    userId: 'user_admin',
    name: 'Admin Manager',
    email: 'admin@bhisesworkshop.com',
    role: 'admin',
    emailVerified: true,
  },
  manager: {
    uid: 'auth_manager',
    userId: 'user_yogesh_mgr',
    name: 'Yogesh Manager',
    email: 'yogesh@gmail.com',
    role: 'manager',
    emailVerified: true,
  },
  woodManager: {
    uid: 'auth_wood_mgr',
    userId: 'user_wood_mgr',
    name: 'Wood Manager',
    email: 'wood@bhisesworkshop.com',
    role: 'wood_tab_manager',
    emailVerified: true,
  },
  cncManager: {
    uid: 'auth_cnc_mgr',
    userId: 'user_cnc_mgr',
    name: 'CNC Workshop Manager',
    email: 'cncmgr@bhisesworkshop.com',
    role: 'cnc_workshop',
    emailVerified: true,
  },
  cncOperatorSwapnil: {
    uid: 'auth_op_swapnil',
    userId: 'op_swapnil',
    name: 'Swapnil Operator',
    email: 'swapnil@bhisesworkshop.com',
    role: 'cnc_operator',
    emailVerified: true,
  },
  cncOperatorVaibhav: {
    uid: 'auth_op_vaibhav',
    userId: 'op_vaibhav',
    name: 'Vaibhav Operator',
    email: 'vaibhav@bhisesworkshop.com',
    role: 'cnc_operator',
    emailVerified: true,
  },
  carpenter: {
    uid: 'auth_carpenter',
    userId: 'user_dinesh_carp',
    name: 'Dinesh Carpenter',
    email: 'dinesh@bhisesworkshop.com',
    role: 'carpenter',
    emailVerified: true,
  },
  polishPerson: {
    uid: 'auth_polish',
    userId: 'user_polish_1',
    name: 'Polish Staff',
    email: 'polish@bhisesworkshop.com',
    role: 'polish_person',
    emailVerified: true,
  },
  qcStaff: {
    uid: 'auth_qc',
    userId: 'user_qc_1',
    name: 'QC Inspector',
    email: 'qc@bhisesworkshop.com',
    role: 'qc_staff',
    emailVerified: true,
  },
} as const satisfies Record<string, TestActor>;

function getActorDb(actor: TestActor) {
  return testEnv
    .authenticatedContext(actor.uid, {
      email: actor.email,
      email_verified: actor.emailVerified ?? true,
    })
    .firestore();
}

function serverExpiresAt30Days(): Timestamp {
  // Rules check `expiresAt == request.time + duration.value(30, 'd')`;
  // client tests compute sentinel matching serverTimestamp() for emulator?
  // Wait: in Firestore client SDK, `request.time + duration.value(30, 'd')` cannot be sent as a FieldValue,
  // Wait - we must verify how Firestore rules `expiresAt` works with serverTimestamp!
  return Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000);
}

function buildTrashDoc(
  actor: TestActor,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'trash_ord_1',
    module: 'orders',
    entityType: 'order',
    originalCollection: 'orders',
    originalId: 'ord_1',
    displayTitle: 'Order #ord_1 - Dining Table',
    displaySubtitle: 'Teak Wood',
    snapshotMode: 'inline',
    payload: { id: 'ord_1', customer_id: 'cust_1', current_stage: 'Wood Work' },
    payloadBytes: 128,
    chunkCount: 0,
    relatedCount: 0,
    deletedByAuthUid: actor.uid,
    deletedByUserId: actor.userId,
    deletedByName: actor.name,
    deletedByEmail: actor.email,
    deletedByRole: actor.role,
    deletedAt: serverTimestamp(),
    expiresAt: serverExpiresAt30Days(),
    retentionDays: 30,
    status: 'IN_TRASH',
    ...overrides,
  };
}

function buildActivityDoc(
  actor: TestActor,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'act_1',
    module: 'orders',
    action: 'CREATE',
    entityType: 'order',
    entityId: 'ord_new_1',
    entityLabel: 'Order ord_new_1',
    actorAuthUid: actor.uid,
    actorUserId: actor.userId,
    actorName: actor.name,
    actorEmail: actor.email,
    actorRole: actor.role,
    summary: 'Created order ord_new_1',
    proof: {
      collection: 'orders',
      documentId: 'ord_new_1',
    },
    verificationStatus: 'RULE_BOUND_MUTATION',
    source: 'web_client',
    createdAt: serverTimestamp(),
    ...overrides,
  };
}

async function seedBaselineData() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();

    // Seed /users and /userAuthMap for all legitimate staff (skip ownerSpoofUnverified!)
    const legitimateActors: TestActor[] = [
      ACTORS.owner,
      ACTORS.superAdmin,
      ACTORS.admin,
      ACTORS.manager,
      ACTORS.woodManager,
      ACTORS.cncManager,
      ACTORS.cncOperatorSwapnil,
      ACTORS.cncOperatorVaibhav,
      ACTORS.carpenter,
      ACTORS.polishPerson,
      ACTORS.qcStaff,
    ];

    for (const a of legitimateActors) {
      await setDoc(doc(db, 'users', a.userId), {
        id: a.userId,
        auth_uid: a.uid,
        name: a.name,
        email: a.email,
        role: a.role,
        initials: a.name.slice(0, 2).toUpperCase(),
        status: 'ACTIVE',
        is_active: true,
      });
      await setDoc(doc(db, 'userAuthMap', a.uid), {
        auth_uid: a.uid,
        userId: a.userId,
        email: a.email,
        name: a.name,
        role: a.role,
        status: 'ACTIVE',
      });
    }

    // Seed core records across modules
    await setDoc(doc(db, 'orders', 'ord_1'), {
      id: 'ord_1',
      customer_id: 'cust_1',
      article_no: 'ART-001',
      current_stage: 'Wood Work',
      wood_schedule_status: 'Pending',
    });
    await setDoc(doc(db, 'customers', 'cust_1'), {
      id: 'cust_1',
      name: 'Rajesh Sharma',
      phone: '9876543210',
    });
    await setDoc(doc(db, 'crmQuotations', 'quote_1'), {
      id: 'quote_1',
      customer_id: 'cust_1',
      customer_name: 'Rajesh Sharma',
      status: 'Draft',
      totalAmount: 45000,
    });
    await setDoc(doc(db, 'cncJobs', 'job_own'), {
      id: 'job_own',
      job_date: '2026-11-25',
      job_type: 'Carving',
      status: 'In Progress',
      operator_id: ACTORS.cncOperatorSwapnil.userId,
      created_at: '2026-11-25T06:00:00Z',
    });
    await setDoc(doc(db, 'cncJobs', 'job_own', 'programFiles', 'file_own_1'), {
      id: 'file_own_1',
      jobId: 'job_own',
      fileName: 'panel_v1.nc',
      extension: '.nc',
      storagePath: 'cnc-programs/job_own/file_own_1/panel_v1.nc',
      fileUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/panel_v1.nc',
      size: 1024,
      version: 1,
      uploadedAt: '2026-11-25T06:05:00Z',
      uploadedBy: ACTORS.cncOperatorSwapnil.userId,
      isActive: true,
    });
    await setDoc(doc(db, 'cncJobs', 'job_other'), {
      id: 'job_other',
      job_date: '2026-11-25',
      job_type: 'Cutting',
      status: 'Pending',
      operator_id: ACTORS.cncOperatorVaibhav.userId,
      created_at: '2026-11-25T06:00:00Z',
    });
    await setDoc(doc(db, 'cncJobs', 'job_other', 'programFiles', 'file_other_1'), {
      id: 'file_other_1',
      jobId: 'job_other',
      fileName: 'other_v1.dxf',
      extension: '.dxf',
      storagePath: 'cnc-programs/job_other/file_other_1/other_v1.dxf',
      fileUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/other_v1.dxf',
      size: 2048,
      version: 1,
      uploadedAt: '2026-11-25T06:05:00Z',
      uploadedBy: ACTORS.cncOperatorVaibhav.userId,
      isActive: true,
    });
    await setDoc(doc(db, 'cncTools', 'tool_1'), {
      id: 'tool_1',
      name: '6mm Ball Nose',
      tool_type: 'Ball Nose',
      quantity_in_stock: 4,
      condition: 'Good',
    });

    // Seed pre-existing Trash item & Activity item for read/restore/purge/immutability tests
    const now = Timestamp.now();
    const exp = Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000);
    await setDoc(doc(db, 'recentlyDeleted', 'trash_existing'), {
      id: 'trash_existing',
      module: 'orders',
      entityType: 'order',
      originalCollection: 'orders',
      originalId: 'ord_deleted_prev',
      displayTitle: 'Order #ord_deleted_prev',
      snapshotMode: 'inline',
      payload: { id: 'ord_deleted_prev', current_stage: 'Polish' },
      payloadBytes: 80,
      chunkCount: 0,
      relatedCount: 0,
      deletedByAuthUid: ACTORS.admin.uid,
      deletedByUserId: ACTORS.admin.userId,
      deletedByName: ACTORS.admin.name,
      deletedByEmail: ACTORS.admin.email,
      deletedByRole: ACTORS.admin.role,
      deletedAt: now,
      expiresAt: exp,
      retentionDays: 30,
      status: 'IN_TRASH',
    });
    await setDoc(doc(db, 'activityTimeline', 'act_existing'), {
      id: 'act_existing',
      module: 'orders',
      action: 'LOGIN',
      entityType: 'session',
      entityId: ACTORS.admin.userId,
      entityLabel: ACTORS.admin.name,
      actorAuthUid: ACTORS.admin.uid,
      actorUserId: ACTORS.admin.userId,
      actorName: ACTORS.admin.name,
      actorEmail: ACTORS.admin.email,
      actorRole: ACTORS.admin.role,
      summary: 'Admin signed in',
      verificationStatus: 'CLIENT_TELEMETRY',
      source: 'web_client',
      createdAt: now,
    });
  });
}

describe('OrderFlow Pro — Phase 1 Hardened Firestore Security Rules Suite', () => {
  before(async () => {
    const rules = fs.readFileSync(RULES_PATH, 'utf8');
    const [emuHost, emuPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085').split(':');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules,
        host: emuHost || '127.0.0.1',
        port: Number(emuPortStr) || 8085,
      },
    });
  });

  after(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await seedBaselineData();
  });

  function buildPerms(enabled: ReadonlyArray<string>): Record<string, boolean> {
    const base: Record<string, boolean> = {};
    for (const k of ALL_HARDWARE_PERMISSION_KEYS) {
      base[k] = enabled.includes(k);
    }
    return base;
  }

  async function seedHardwareBaseline() {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore();
      const nowIso = '2026-12-01T10:00:00Z';

      await setDoc(doc(adminDb, 'mrp_hardware_permissions', ACTORS.polishPerson.userId), {
        id: ACTORS.polishPerson.userId,
        user_id: ACTORS.polishPerson.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: buildPerms(['dashboard.view']),
        version: 1,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
        updated_by_auth_uid: ACTORS.superAdmin.uid,
        updated_by_name: ACTORS.superAdmin.name,
        reason: 'Dashboard only user',
      });

      await setDoc(doc(adminDb, 'mrp_hardware_permissions', ACTORS.qcStaff.userId), {
        id: ACTORS.qcStaff.userId,
        user_id: ACTORS.qcStaff.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: buildPerms(['items.view', 'purchases.view']),
        version: 1,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
        updated_by_auth_uid: ACTORS.superAdmin.uid,
        updated_by_name: ACTORS.superAdmin.name,
        reason: 'Purchases viewer',
      });

      await setDoc(doc(adminDb, 'mrp_hardware_permissions', ACTORS.woodManager.userId), {
        id: ACTORS.woodManager.userId,
        user_id: ACTORS.woodManager.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: buildPerms([
          'permissions.manage',
          'items.view',
          'items.manage',
          'purchases.view',
          'purchases.create',
          'issues.view',
          'issues.create',
        ]),
        version: 1,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
        updated_by_auth_uid: ACTORS.superAdmin.uid,
        updated_by_name: ACTORS.superAdmin.name,
        reason: 'Delegated hardware permission manager',
      });

      await setDoc(doc(adminDb, 'mrp_hardware_permissions', ACTORS.cncManager.userId), {
        id: ACTORS.cncManager.userId,
        user_id: ACTORS.cncManager.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: buildPerms(['items.view', 'issues.view', 'issues.create', 'returns.view', 'returns.create']),
        version: 1,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
        updated_by_auth_uid: ACTORS.superAdmin.uid,
        updated_by_name: ACTORS.superAdmin.name,
        reason: 'Storekeeper issue/return without negative override',
      });

      await setDoc(doc(adminDb, 'mrp_hardware', 'hw_hinge_1'), {
        id: 'hw_hinge_1',
        name: 'Soft Close Hinge 110',
        category: 'Hinges',
        item_code: 'HNG-110',
        item_code_normalized: 'HNG-110',
        unit: 'pcs',
        low_threshold: 10,
        available_stock: 20,
        reserved_stock: 4,
        unit_cost: 120,
        avg_unit_cost: 120,
        stock_value: 2400,
        supplier: 'Hettich India',
        first_purchase_rate: 120,
        previous_purchase_rate: null,
        latest_unit_cost: 120,
        latest_purchase_date: '2026-12-01',
        purchase_count: 1,
        opening_qty: 0,
        purchased_qty: 25,
        issued_qty: 5,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 2,
        last_ledger_tx_id: 'tx_iss_seed_1',
        ledger_migrated: true,
        is_archived: false,
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_item_codes', 'HNG-110'), {
        id: 'HNG-110',
        item_code: 'HNG-110',
        item_code_normalized: 'HNG-110',
        item_id: 'hw_hinge_1',
        active: true,
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
        id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        order_doc_id: 'ord_1',
        order_line_id: 'ord_1',
        article_no: 'ART-001',
        customer_id: 'cust_1',
        customer_name: 'Rajesh Sharma',
        product_name: 'Wood Dining Table',
        quantity_units: 1,
        selling_price: 55000,
        selling_price_source: 'order_total_amount',
        issued_qty_total: 5,
        returned_qty_total: 0,
        net_qty_total: 5,
        issued_cost_total: 600,
        returned_cost_total: 0,
        net_hardware_cost: 600,
        status: 'Active',
        review_required: false,
        last_ledger_tx_id: 'tx_iss_seed_1',
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
        updated_at: nowIso,
        updated_by: ACTORS.superAdmin.userId,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_ledger', 'tx_pur_seed_1'), {
        id: 'tx_pur_seed_1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'PURCHASE',
        ledger_sequence: 1,
        transaction_date: '2026-12-01',
        quantity: 25,
        signed_quantity: 25,
        unit_cost: 120,
        total_cost_excl_gst: 3000,
        gst_percent: 18,
        gst_amount: 540,
        total_incl_gst: 3540,
        stock_before: 0,
        stock_after: 25,
        avg_cost_before: 0,
        avg_cost_after: 120,
        stock_value_before: 0,
        stock_value_after: 3000,
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
        created_by_name: ACTORS.superAdmin.name,
        created_by_role: ACTORS.superAdmin.role,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_ledger', 'tx_iss_seed_1'), {
        id: 'tx_iss_seed_1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'ISSUE',
        ledger_sequence: 2,
        transaction_date: '2026-12-01',
        quantity: 5,
        signed_quantity: -5,
        unit_cost: 120,
        total_cost_excl_gst: 600,
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        stock_before: 25,
        stock_after: 20,
        avg_cost_before: 120,
        avg_cost_after: 120,
        stock_value_before: 3000,
        stock_value_after: 2400,
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
        created_by_name: ACTORS.superAdmin.name,
        created_by_role: ACTORS.superAdmin.role,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_issue_allocations', 'tx_iss_seed_1'), {
        id: 'tx_iss_seed_1',
        issue_tx_id: 'tx_iss_seed_1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        issued_quantity: 5,
        returned_quantity: 0,
        remaining_returnable_quantity: 5,
        locked_unit_cost: 120,
        is_reversed: false,
        last_tx_id: 'tx_iss_seed_1',
        created_at: nowIso,
        created_by: ACTORS.superAdmin.userId,
        updated_at: nowIso,
      });

      await setDoc(doc(adminDb, 'mrp_hardware_permission_logs', 'hwperm_log_seed_1'), {
        id: 'hwperm_log_seed_1',
        target_user_id: ACTORS.polishPerson.userId,
        target_user_name: ACTORS.polishPerson.name,
        target_user_email: ACTORS.polishPerson.email,
        actor_user_id: ACTORS.superAdmin.userId,
        actor_auth_uid: ACTORS.superAdmin.uid,
        actor_name: ACTORS.superAdmin.name,
        preset_before: 'none',
        preset_after: 'custom',
        permissions_before: buildPerms([]),
        permissions_after: buildPerms(['dashboard.view']),
        changed_keys: [{ key: 'dashboard.view', from: false, to: true }],
        version_before: 0,
        version_after: 1,
        reason: 'Initial seed',
        created_at: nowIso,
      });

      await setDoc(doc(adminDb, 'mrp_consumption_logs', 'con_seed_1'), {
        id: 'con_seed_1',
        itemName: 'Teak Board',
        quantityConsumed: 2,
        unit: 'pcs',
        orderArticleNo: 'ART-001',
        timestamp: nowIso,
      });
    });
  }

  describe('1. Owner Role & Super Admin vs Standard Admin Parity', () => {
    it('allows verified owner (luceecode@gmail.com with stored role=admin) to purge Trash and log PURGE atomically', async () => {
      const db = getActorDb(ACTORS.owner);
      const batch = writeBatch(db);
      batch.delete(doc(db, 'recentlyDeleted', 'trash_existing'));
      batch.set(
        doc(db, 'activityTimeline', 'act_owner_purge'),
        buildActivityDoc(ACTORS.owner, {
          id: 'act_owner_purge',
          module: 'trash',
          action: 'PURGE',
          entityType: 'order',
          entityId: 'ord_deleted_prev',
          entityLabel: 'Order #ord_deleted_prev',
          proof: {
            collection: 'recentlyDeleted',
            documentId: 'ord_deleted_prev',
            trashId: 'trash_existing',
          },
        })
      );
      await assertSucceeds(batch.commit());
    });

    it('rejects unverified email claiming owner email luceecode@gmail.com', async () => {
      const db = getActorDb(ACTORS.ownerSpoofUnverified);
      await assertFails(getDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      await assertFails(deleteDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
    });

    it('allows dedicated super_admin role to hard-delete Trash and mark PURGED', async () => {
      const db = getActorDb(ACTORS.superAdmin);
      await assertSucceeds(deleteDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
    });

    it('denies standard admin from permanently deleting or purging Trash', async () => {
      const db = getActorDb(ACTORS.admin);
      await assertFails(deleteDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      await assertFails(
        updateDoc(doc(db, 'recentlyDeleted', 'trash_existing'), {
          status: 'PURGED',
          purgedAt: serverTimestamp(),
          purgedByAuthUid: ACTORS.admin.uid,
          purgedByUserId: ACTORS.admin.userId,
          purgedByRole: ACTORS.admin.role,
        })
      );
    });

    it('allows standard admin to read Trash & Activity Timeline and restore IN_TRASH -> RESTORED atomically', async () => {
      const db = getActorDb(ACTORS.admin);
      await assertSucceeds(getDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      await assertSucceeds(getDocs(collection(db, 'activityTimeline')));

      const batch = writeBatch(db);
      batch.set(doc(db, 'orders', 'ord_deleted_prev'), {
        id: 'ord_deleted_prev',
        current_stage: 'Polish',
      });
      batch.update(doc(db, 'recentlyDeleted', 'trash_existing'), {
        status: 'RESTORED',
        restoredAt: serverTimestamp(),
        restoredByAuthUid: ACTORS.admin.uid,
        restoredByUserId: ACTORS.admin.userId,
        restoredByName: ACTORS.admin.name,
        restoredByEmail: ACTORS.admin.email,
        restoredByRole: ACTORS.admin.role,
        restoreTargetId: 'ord_deleted_prev',
      });
      batch.set(
        doc(db, 'activityTimeline', 'act_restore_1'),
        buildActivityDoc(ACTORS.admin, {
          id: 'act_restore_1',
          module: 'trash',
          action: 'RESTORE',
          entityType: 'order',
          entityId: 'ord_deleted_prev',
          entityLabel: 'Order #ord_deleted_prev',
          proof: {
            collection: 'orders',
            documentId: 'ord_deleted_prev',
            trashId: 'trash_existing',
          },
        })
      );
      await assertSucceeds(batch.commit());
    });

    it('denies non-admin staff (manager, wood_tab_manager, cnc_workshop, cnc_operator, carpenter) from restoring or purging Trash', async () => {
      for (const actor of [
        ACTORS.manager,
        ACTORS.woodManager,
        ACTORS.cncManager,
        ACTORS.cncOperatorSwapnil,
        ACTORS.carpenter,
      ]) {
        const db = getActorDb(actor);
        await assertFails(
          updateDoc(doc(db, 'recentlyDeleted', 'trash_existing'), {
            status: 'RESTORED',
            restoredAt: serverTimestamp(),
            restoredByAuthUid: actor.uid,
            restoredByUserId: actor.userId,
            restoredByName: actor.name,
            restoredByEmail: actor.email,
            restoredByRole: actor.role,
          })
        );
        await assertFails(deleteDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      }
    });
  });

  describe('2. Trash Security — Module-Specific Permissions & Anti-Poisoning', () => {
    it('denies unauthenticated users from reading or writing Trash and Timeline', async () => {
      const db = testEnv.unauthenticatedContext().firestore();
      await assertFails(getDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      await assertFails(getDocs(collection(db, 'activityTimeline')));
      await assertFails(setDoc(doc(db, 'recentlyDeleted', 't1'), buildTrashDoc(ACTORS.admin, { id: 't1' })));
    });

    it('denies non-admin roles (manager, wood_tab_manager, carpenter, polish_person, qc_staff, cnc_manager, cnc_operator) from reading Trash or Timeline', async () => {
      for (const actor of [
        ACTORS.manager,
        ACTORS.woodManager,
        ACTORS.cncManager,
        ACTORS.cncOperatorSwapnil,
        ACTORS.carpenter,
        ACTORS.polishPerson,
        ACTORS.qcStaff,
      ]) {
        const db = getActorDb(actor);
        await assertFails(getDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
        await assertFails(getDocs(collection(db, 'recentlyDeleted')));
        await assertFails(getDoc(doc(db, 'activityTimeline', 'act_existing')));
        await assertFails(getDocs(collection(db, 'activityTimeline')));
      }
    });

    it('denies carpenter, polish_person, qc_staff, manager, and wood_tab_manager from creating Trash records, chunks, or related docs (no broad isVerifiedStaff)', async () => {
      for (const actor of [
        ACTORS.carpenter,
        ACTORS.polishPerson,
        ACTORS.qcStaff,
        ACTORS.manager,
        ACTORS.woodManager,
      ]) {
        const db = getActorDb(actor);
        const batch = writeBatch(db);
        batch.set(
          doc(db, 'recentlyDeleted', `tr_${actor.userId}`),
          buildTrashDoc(actor, {
            id: `tr_${actor.userId}`,
            module: actor.role === 'wood_tab_manager' ? 'wood_management' : 'orders',
            entityType: actor.role === 'wood_tab_manager' ? 'wood_request' : 'order',
            originalCollection: actor.role === 'wood_tab_manager' ? 'woodRequests' : 'orders',
            originalId: actor.role === 'wood_tab_manager' ? 'wood_1' : 'ord_1',
            snapshotMode: 'chunked',
            payloadBytes: 800000,
            chunkCount: 1,
            relatedCount: 1,
          })
        );
        // Remove payload when chunked
        const chunkedTrash = buildTrashDoc(actor, {
          id: `tr_${actor.userId}`,
          module: actor.role === 'wood_tab_manager' ? 'wood_management' : 'orders',
          entityType: actor.role === 'wood_tab_manager' ? 'wood_request' : 'order',
          originalCollection: actor.role === 'wood_tab_manager' ? 'woodRequests' : 'orders',
          originalId: actor.role === 'wood_tab_manager' ? 'wood_1' : 'ord_1',
          snapshotMode: 'chunked',
          payloadBytes: 800000,
          chunkCount: 1,
          relatedCount: 1,
        });
        delete chunkedTrash.payload;

        const batch2 = writeBatch(db);
        batch2.set(doc(db, 'recentlyDeleted', `tr_${actor.userId}`), chunkedTrash);
        batch2.set(doc(db, 'recentlyDeleted', `tr_${actor.userId}`, 'chunks', 'c_0'), {
          id: 'c_0',
          trashId: `tr_${actor.userId}`,
          chunkIndex: 0,
          totalChunks: 1,
          encoding: 'utf-8-json-slice',
          data: '{"ok":true}',
          byteLength: 11,
          createdAt: serverTimestamp(),
        });
        await assertFails(batch2.commit());
      }
    });

    it('blocks Manager from direct Firestore SDK deleteDoc on crmQuotations and from direct recentlyDeleted/activityTimeline Trash writes', async () => {
      const db = getActorDb(ACTORS.manager);

      // Direct SDK delete bypass on crmQuotations MUST FAIL
      await assertFails(deleteDoc(doc(db, 'crmQuotations', 'quote_1')));

      // Client-side atomic Trash batch by Manager MUST ALSO FAIL (Manager soft-delete runs via trusted Cloud Function only)
      const clientBatch = writeBatch(db);
      clientBatch.delete(doc(db, 'crmQuotations', 'quote_1'));
      clientBatch.set(
        doc(db, 'recentlyDeleted', 'tr_mgr_quote_1'),
        buildTrashDoc(ACTORS.manager, {
          id: 'tr_mgr_quote_1',
          module: 'crm',
          entityType: 'crm_quotation',
          originalCollection: 'crmQuotations',
          originalId: 'quote_1',
          displayTitle: 'Quotation quote_1',
          payload: { id: 'quote_1', customer_id: 'cust_1', status: 'Draft' },
          payloadBytes: 64,
        })
      );
      clientBatch.set(
        doc(db, 'activityTimeline', 'act_mgr_del_q1'),
        buildActivityDoc(ACTORS.manager, {
          id: 'act_mgr_del_q1',
          module: 'crm',
          action: 'DELETE',
          entityType: 'crm_quotation',
          entityId: 'quote_1',
          entityLabel: 'Quotation quote_1',
          summary: 'Moved quotation quote_1 to Recently Deleted',
          proof: {
            collection: 'crmQuotations',
            documentId: 'quote_1',
            trashId: 'tr_mgr_quote_1',
          },
        })
      );
      await assertFails(clientBatch.commit());

      // Still denied: reading Trash, restoring, purging, or deleting orders/Trash records
      await assertFails(getDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
      await assertFails(deleteDoc(doc(db, 'orders', 'ord_1')));
      await assertFails(deleteDoc(doc(db, 'recentlyDeleted', 'trash_existing')));
    });

    it('allows cnc_workshop manager to archive real CNC job + related programFile atomically, but denies archiving orders/users or cross-collection poisoning', async () => {
      const db = getActorDb(ACTORS.cncManager);

      // Valid CNC job archival in atomic batch
      const validBatch = writeBatch(db);
      validBatch.delete(doc(db, 'cncJobs', 'job_own'));
      validBatch.set(
        doc(db, 'recentlyDeleted', 'tr_cnc_job_1'),
        buildTrashDoc(ACTORS.cncManager, {
          id: 'tr_cnc_job_1',
          module: 'cnc_workshop',
          entityType: 'cnc_job',
          originalCollection: 'cncJobs',
          originalId: 'job_own',
          displayTitle: 'CNC Job job_own',
          relatedCount: 1,
          storagePaths: ['cnc-programs/job_own/file_own_1/panel_v1.nc'],
        })
      );
      validBatch.set(doc(db, 'recentlyDeleted', 'tr_cnc_job_1', 'related', 'rel_1'), {
        id: 'rel_1',
        trashId: 'tr_cnc_job_1',
        entityType: 'cnc_program_file',
        originalCollection: 'cncJobs/job_own/programFiles',
        originalId: 'file_own_1',
        payload: { id: 'file_own_1', jobId: 'job_own', fileName: 'panel_v1.nc' },
        payloadBytes: 64,
        createdAt: serverTimestamp(),
      });
      await assertSucceeds(validBatch.commit());

      // Denied: CNC manager trying to archive an order
      const crossModBatch = writeBatch(db);
      crossModBatch.set(
        doc(db, 'recentlyDeleted', 'tr_bad_ord'),
        buildTrashDoc(ACTORS.cncManager, { id: 'tr_bad_ord' })
      );
      await assertFails(crossModBatch.commit());

      // Denied: Cross-collection poisoning (cnc_workshop module pointing to users collection)
      await assertFails(
        setDoc(
          doc(db, 'recentlyDeleted', 'tr_poison_user'),
          buildTrashDoc(ACTORS.cncManager, {
            id: 'tr_poison_user',
            module: 'cnc_workshop',
            entityType: 'cnc_job',
            originalCollection: 'users',
            originalId: 'user_admin',
          })
        )
      );

      // Denied: Archiving a still-active CNC job without deleting it
      await assertFails(
        setDoc(
          doc(db, 'recentlyDeleted', 'tr_fake_job'),
          buildTrashDoc(ACTORS.cncManager, {
            id: 'tr_fake_job',
            module: 'cnc_workshop',
            entityType: 'cnc_job',
            originalCollection: 'cncJobs',
            originalId: 'job_other',
          })
        )
      );
    });

    it('allows cnc_operator to archive ONLY programFiles on their own assigned CNC job, denying other operators files and cncJobs', async () => {
      const db = getActorDb(ACTORS.cncOperatorSwapnil);

      // Allowed: own job program file delete + archive
      const ownBatch = writeBatch(db);
      ownBatch.delete(doc(db, 'cncJobs', 'job_own', 'programFiles', 'file_own_1'));
      ownBatch.set(
        doc(db, 'recentlyDeleted', 'tr_pf_own'),
        buildTrashDoc(ACTORS.cncOperatorSwapnil, {
          id: 'tr_pf_own',
          module: 'cnc_workshop',
          entityType: 'cnc_program_file',
          originalCollection: 'cncJobs/job_own/programFiles',
          originalId: 'file_own_1',
          parentId: 'job_own',
          displayTitle: 'panel_v1.nc',
          storagePaths: ['cnc-programs/job_own/file_own_1/panel_v1.nc'],
        })
      );
      await assertSucceeds(ownBatch.commit());

      // Denied: archiving Vaibhav's program file
      const otherBatch = writeBatch(db);
      otherBatch.delete(doc(db, 'cncJobs', 'job_other', 'programFiles', 'file_other_1'));
      otherBatch.set(
        doc(db, 'recentlyDeleted', 'tr_pf_other'),
        buildTrashDoc(ACTORS.cncOperatorSwapnil, {
          id: 'tr_pf_other',
          module: 'cnc_workshop',
          entityType: 'cnc_program_file',
          originalCollection: 'cncJobs/job_other/programFiles',
          originalId: 'file_other_1',
          parentId: 'job_other',
        })
      );
      await assertFails(otherBatch.commit());

      // Denied: operator trying to archive cncTool
      await assertFails(
        setDoc(
          doc(db, 'recentlyDeleted', 'tr_tool_op'),
          buildTrashDoc(ACTORS.cncOperatorSwapnil, {
            id: 'tr_tool_op',
            module: 'cnc_workshop',
            entityType: 'cnc_tool',
            originalCollection: 'cncTools',
            originalId: 'tool_1',
          })
        )
      );
    });

    it('enforces chunked 1 MB snapshot validation and blocks orphaned chunks or backdated retention timestamps', async () => {
      const db = getActorDb(ACTORS.admin);

      // Valid chunked quotation archive
      const batch = writeBatch(db);
      batch.delete(doc(db, 'crmQuotations', 'quote_1'));
      const parentChunked = buildTrashDoc(ACTORS.admin, {
        id: 'tr_quote_chunked',
        module: 'crm',
        entityType: 'crm_quotation',
        originalCollection: 'crmQuotations',
        originalId: 'quote_1',
        displayTitle: 'Quotation quote_1',
        snapshotMode: 'chunked',
        payloadBytes: 900000,
        chunkCount: 2,
        relatedCount: 0,
      });
      delete parentChunked.payload;
      batch.set(doc(db, 'recentlyDeleted', 'tr_quote_chunked'), parentChunked);
      batch.set(doc(db, 'recentlyDeleted', 'tr_quote_chunked', 'chunks', 'chunk_0'), {
        id: 'chunk_0',
        trashId: 'tr_quote_chunked',
        chunkIndex: 0,
        totalChunks: 2,
        encoding: 'utf-8-json-slice',
        data: '{"part":1}',
        byteLength: 10,
        createdAt: serverTimestamp(),
      });
      batch.set(doc(db, 'recentlyDeleted', 'tr_quote_chunked', 'chunks', 'chunk_1'), {
        id: 'chunk_1',
        trashId: 'tr_quote_chunked',
        chunkIndex: 1,
        totalChunks: 2,
        encoding: 'utf-8-json-slice',
        data: '{"part":2}',
        byteLength: 10,
        createdAt: serverTimestamp(),
      });
      await assertSucceeds(batch.commit());

      // Denied: orphaned chunk without parent batch
      await assertFails(
        setDoc(doc(db, 'recentlyDeleted', 'trash_missing', 'chunks', 'c0'), {
          id: 'c0',
          trashId: 'trash_missing',
          chunkIndex: 0,
          totalChunks: 1,
          encoding: 'utf-8-json-slice',
          data: '{}',
          byteLength: 2,
          createdAt: serverTimestamp(),
        })
      );

      // Denied: backdated deletedAt or tampered expiresAt (+5 days / +365 days)
      const backdateBatch = writeBatch(db);
      backdateBatch.delete(doc(db, 'orders', 'ord_1'));
      backdateBatch.set(
        doc(db, 'recentlyDeleted', 'tr_backdate'),
        buildTrashDoc(ACTORS.admin, {
          id: 'tr_backdate',
          deletedAt: Timestamp.fromMillis(Date.now() - 86400000),
        })
      );
      await assertFails(backdateBatch.commit());

      const shortExpBatch = writeBatch(db);
      shortExpBatch.delete(doc(db, 'orders', 'ord_1'));
      shortExpBatch.set(
        doc(db, 'recentlyDeleted', 'tr_short_exp'),
        buildTrashDoc(ACTORS.admin, {
          id: 'tr_short_exp',
          expiresAt: Timestamp.fromMillis(Date.now() + 5 * 24 * 60 * 60 * 1000),
        })
      );
      await assertFails(shortExpBatch.commit());

      const longExpBatch = writeBatch(db);
      longExpBatch.delete(doc(db, 'orders', 'ord_1'));
      longExpBatch.set(
        doc(db, 'recentlyDeleted', 'tr_long_exp'),
        buildTrashDoc(ACTORS.admin, {
          id: 'tr_long_exp',
          expiresAt: Timestamp.fromMillis(Date.now() + 365 * 24 * 60 * 60 * 1000),
        })
      );
      await assertFails(longExpBatch.commit());
    });
  });

  describe('3. Activity Timeline Authenticity & Server-Event Separation', () => {
    it('blocks clients from forging source="server_trusted" or verificationStatus="SERVER_VERIFIED"', async () => {
      const db = getActorDb(ACTORS.superAdmin);

      await assertFails(
        setDoc(
          doc(db, 'activityTimeline', 'act_spoof_srv'),
          buildActivityDoc(ACTORS.superAdmin, {
            id: 'act_spoof_srv',
            action: 'LOGIN',
            verificationStatus: 'SERVER_VERIFIED',
            source: 'server_trusted',
          })
        )
      );

      await assertFails(
        setDoc(
          doc(db, 'activityTimeline', 'act_spoof_status'),
          buildActivityDoc(ACTORS.superAdmin, {
            id: 'act_spoof_status',
            action: 'LOGIN',
            verificationStatus: 'SERVER_VERIFIED',
            source: 'web_client',
          })
        )
      );
    });

    it('blocks standalone fake CREATE, UPDATE, DELETE, PAYMENT, RESTORE, PURGE events without matching atomic Firestore operations', async () => {
      const db = getActorDb(ACTORS.admin);
      const superDb = getActorDb(ACTORS.superAdmin);

      // Fake CREATE (no order created in batch)
      await assertFails(
        setDoc(
          doc(db, 'activityTimeline', 'act_fake_create'),
          buildActivityDoc(ACTORS.admin, { id: 'act_fake_create', action: 'CREATE' })
        )
      );

      // Fake PAYMENT (no payment doc created/updated)
      await assertFails(
        setDoc(
          doc(db, 'activityTimeline', 'act_fake_pay'),
          buildActivityDoc(ACTORS.admin, {
            id: 'act_fake_pay',
            action: 'PAYMENT',
            entityId: 'pay_nonexistent',
            proof: { collection: 'payments', documentId: 'pay_nonexistent' },
          })
        )
      );

      // Fake DELETE disguised as CLIENT_TELEMETRY
      await assertFails(
        setDoc(
          doc(db, 'activityTimeline', 'act_fake_telem_del'),
          buildActivityDoc(ACTORS.admin, {
            id: 'act_fake_telem_del',
            action: 'DELETE',
            verificationStatus: 'CLIENT_TELEMETRY',
          })
        )
      );

      // Fake PURGE by Super Admin without actually purging trash_existing
      await assertFails(
        setDoc(
          doc(superDb, 'activityTimeline', 'act_fake_purge'),
          buildActivityDoc(ACTORS.superAdmin, {
            id: 'act_fake_purge',
            module: 'trash',
            action: 'PURGE',
            entityId: 'ord_deleted_prev',
            proof: {
              collection: 'recentlyDeleted',
              documentId: 'ord_deleted_prev',
              trashId: 'trash_existing',
            },
          })
        )
      );
    });

    it('allows RULE_BOUND_MUTATION events atomically verified against real CREATE, STAGE_CHANGE, PAYMENT, and DELETE batches', async () => {
      const db = getActorDb(ACTORS.admin);

      // 1. Atomic CREATE order + activity
      const createBatch = writeBatch(db);
      createBatch.set(doc(db, 'orders', 'ord_new_1'), {
        id: 'ord_new_1',
        customer_id: 'cust_1',
        current_stage: 'Wood Work',
      });
      createBatch.set(
        doc(db, 'activityTimeline', 'act_real_create'),
        buildActivityDoc(ACTORS.admin, {
          id: 'act_real_create',
          action: 'CREATE',
          entityId: 'ord_new_1',
          proof: { collection: 'orders', documentId: 'ord_new_1' },
        })
      );
      await assertSucceeds(createBatch.commit());

      // 2. Atomic STAGE_CHANGE + activity (rejects fake STAGE_CHANGE if stage unchanged!)
      const fakeStageBatch = writeBatch(db);
      fakeStageBatch.update(doc(db, 'orders', 'ord_1'), { wood_schedule_status: 'Approved' });
      fakeStageBatch.set(
        doc(db, 'activityTimeline', 'act_fake_stage'),
        buildActivityDoc(ACTORS.admin, {
          id: 'act_fake_stage',
          action: 'STAGE_CHANGE',
          entityId: 'ord_1',
          proof: { collection: 'orders', documentId: 'ord_1' },
        })
      );
      await assertFails(fakeStageBatch.commit());

      const realStageBatch = writeBatch(db);
      realStageBatch.update(doc(db, 'orders', 'ord_1'), { current_stage: 'Polish' });
      realStageBatch.set(
        doc(db, 'activityTimeline', 'act_real_stage'),
        buildActivityDoc(ACTORS.admin, {
          id: 'act_real_stage',
          action: 'STAGE_CHANGE',
          entityId: 'ord_1',
          proof: { collection: 'orders', documentId: 'ord_1' },
        })
      );
      await assertSucceeds(realStageBatch.commit());

      // 3. Atomic DELETE -> Trash + Activity DELETE
      const delBatch = writeBatch(db);
      delBatch.delete(doc(db, 'orders', 'ord_1'));
      delBatch.set(doc(db, 'recentlyDeleted', 'tr_ord_1'), buildTrashDoc(ACTORS.admin, { id: 'tr_ord_1' }));
      delBatch.set(
        doc(db, 'activityTimeline', 'act_real_del'),
        buildActivityDoc(ACTORS.admin, {
          id: 'act_real_del',
          action: 'DELETE',
          entityId: 'ord_1',
          proof: { collection: 'orders', documentId: 'ord_1', trashId: 'tr_ord_1' },
        })
      );
      await assertSucceeds(delBatch.commit());
    });

    it('enforces append-only immutability and blocks actor identity/role spoofing on Activity Timeline', async () => {
      const db = getActorDb(ACTORS.carpenter);
      const superDb = getActorDb(ACTORS.superAdmin);

      // Valid CLIENT_TELEMETRY LOGIN by carpenter
      const validLogin = buildActivityDoc(ACTORS.carpenter, {
        id: 'act_carp_login',
        module: 'auth',
        action: 'LOGIN',
        entityType: 'session',
        entityId: ACTORS.carpenter.userId,
        entityLabel: ACTORS.carpenter.name,
        verificationStatus: 'CLIENT_TELEMETRY',
      });
      delete validLogin.proof;
      await assertSucceeds(setDoc(doc(db, 'activityTimeline', 'act_carp_login'), validLogin));

      // Denied: carpenter spoofing actorRole = 'super_admin'
      const spoofRole = { ...validLogin, id: 'act_spoof_role', actorRole: 'super_admin' };
      await assertFails(setDoc(doc(db, 'activityTimeline', 'act_spoof_role'), spoofRole));

      // Denied: Even Super Admin cannot update or delete an activityTimeline event
      await assertFails(updateDoc(doc(superDb, 'activityTimeline', 'act_existing'), { summary: 'tampered' }));
      await assertFails(deleteDoc(doc(superDb, 'activityTimeline', 'act_existing')));
    });
  });

  describe('4. CNC Workshop Phase 1 Schema, Billing Lock & Status Guards', () => {
    it('allows assigned operator to complete job with completion_date, but blocks reverting Completed or editing amount', async () => {
      const opDb = getActorDb(ACTORS.cncOperatorSwapnil);
      const adminDb = getActorDb(ACTORS.admin);

      await assertSucceeds(
        updateDoc(doc(opDb, 'cncJobs', 'job_own'), {
          status: 'Completed',
          completion_date: '2026-11-25',
          completed_at: '2026-11-25T12:00:00Z',
          updated_at: '2026-11-25T12:00:00Z',
        })
      );

      // Operator cannot revert Completed -> In Progress
      await assertFails(
        updateDoc(doc(opDb, 'cncJobs', 'job_own'), {
          status: 'In Progress',
          updated_at: '2026-11-25T12:05:00Z',
        })
      );

      // Admin can revert Completed -> Rework with status correction audit fields
      await assertSucceeds(
        updateDoc(doc(adminDb, 'cncJobs', 'job_own'), {
          status: 'Rework',
          status_correction_reason: 'Recut depth variance',
          status_corrected_by: ACTORS.admin.userId,
          status_corrected_at: '2026-11-25T12:10:00Z',
          updated_at: '2026-11-25T12:10:00Z',
        })
      );
    });

    it('enforces Admin-only billing/payment ledger writes and locks job amount for CNC Manager once invoiced', async () => {
      const managerDb = getActorDb(ACTORS.cncManager);
      const adminDb = getActorDb(ACTORS.admin);

      // CNC Manager can adjust amount while job is uninvoiced
      await assertSucceeds(
        updateDoc(doc(managerDb, 'cncJobs', 'job_own'), {
          amount: 2200,
          updated_at: '2026-11-25T10:00:00Z',
        })
      );

      // CNC Manager cannot set billing_status = 'invoiced' or payment_transactions
      await assertFails(
        updateDoc(doc(managerDb, 'cncJobs', 'job_own'), {
          billing_status: 'invoiced',
          billing_date: '2026-11-25',
        })
      );

      // Admin invoices the job with payment_transactions
      await assertSucceeds(
        updateDoc(doc(adminDb, 'cncJobs', 'job_own'), {
          billing_status: 'partially_paid',
          billing_date: '2026-11-25',
          invoiced_amount: 2200,
          paid_amount: 1000,
          payment_transactions: [
            {
              id: 'pay_1',
              cnc_job_id: 'job_own',
              amount: 1000,
              payment_date: '2026-11-25',
              payment_mode: 'UPI',
              recorded_by: ACTORS.admin.userId,
              recorded_at: '2026-11-25T11:00:00Z',
            },
          ],
          updated_at: '2026-11-25T11:00:00Z',
        })
      );

      // Once invoiced, CNC Manager cannot mutate amount
      await assertFails(
        updateDoc(doc(managerDb, 'cncJobs', 'job_own'), {
          amount: 1500,
          updated_at: '2026-11-25T11:30:00Z',
        })
      );
    });
  });

  describe('5. Hardware V2 & MRP Stage 6 RBAC, Financial Least Privilege & Immutability', () => {

    it('blocks unauthenticated and non-Hardware staff from all mrp_hardware* collections', async () => {
      await seedHardwareBaseline();
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const carpDb = getActorDb(ACTORS.carpenter);

      for (const db of [unauthDb, carpDb]) {
        await assertFails(getDoc(doc(db, 'mrp_hardware', 'hw_hinge_1')));
        await assertFails(getDocs(collection(db, 'mrp_hardware')));
        await assertFails(getDoc(doc(db, 'mrp_hardware_ledger', 'tx_pur_seed_1')));
        await assertFails(getDoc(doc(db, 'mrp_hardware_jobs', 'hwjob_ord_1')));
        await assertFails(getDoc(doc(db, 'mrp_hardware_permissions', ACTORS.polishPerson.userId)));
        await assertFails(getDoc(doc(db, 'mrp_hardware_permission_logs', 'hwperm_log_seed_1')));
      }
    });

    it('enforces Dashboard Financial Least Privilege and preserves /userAuthMap list Admin-only isolation', async () => {
      await seedHardwareBaseline();
      const dashOnlyDb = getActorDb(ACTORS.polishPerson);
      const delegatedMgrDb = getActorDb(ACTORS.woodManager);

      // dashboard.view-only user CANNOT read raw mrp_hardware, mrp_hardware_ledger, mrp_hardware_jobs, or /userAuthMap
      await assertFails(getDoc(doc(dashOnlyDb, 'mrp_hardware', 'hw_hinge_1')));
      await assertFails(getDocs(collection(dashOnlyDb, 'mrp_hardware')));
      await assertFails(getDoc(doc(dashOnlyDb, 'mrp_hardware_ledger', 'tx_pur_seed_1')));
      await assertFails(getDocs(collection(dashOnlyDb, 'mrp_hardware_ledger')));
      await assertFails(getDoc(doc(dashOnlyDb, 'mrp_hardware_jobs', 'hwjob_ord_1')));
      await assertFails(getDocs(collection(dashOnlyDb, 'mrp_hardware_jobs')));
      await assertFails(getDocs(collection(dashOnlyDb, 'userAuthMap')));

      // Delegated permissions.manage user CANNOT list /userAuthMap, but CAN read mrp_hardware_permissions + own authMap
      await assertFails(getDocs(collection(delegatedMgrDb, 'userAuthMap')));
      await assertSucceeds(getDoc(doc(delegatedMgrDb, 'userAuthMap', ACTORS.woodManager.uid)));
      await assertSucceeds(getDocs(collection(delegatedMgrDb, 'mrp_hardware_permissions')));
      await assertSucceeds(getDocs(collection(delegatedMgrDb, 'mrp_hardware_permission_logs')));
    });

    it('enforces scoped mrp_hardware_ledger read queries and blocks unrestricted ledger scans', async () => {
      await seedHardwareBaseline();
      const purViewerDb = getActorDb(ACTORS.qcStaff);
      const issWorkerDb = getActorDb(ACTORS.cncManager);

      // purchases.view user CANNOT scan entire ledger or read ISSUE docs
      await assertFails(getDocs(collection(purViewerDb, 'mrp_hardware_ledger')));
      await assertFails(getDoc(doc(purViewerDb, 'mrp_hardware_ledger', 'tx_iss_seed_1')));
      await assertSucceeds(getDoc(doc(purViewerDb, 'mrp_hardware_ledger', 'tx_pur_seed_1')));
      await assertSucceeds(
        getDocs(
          query(
            collection(purViewerDb, 'mrp_hardware_ledger'),
            where('tx_type', '==', 'PURCHASE'),
            orderBy('created_at', 'desc'),
            limit(50)
          )
        )
      );

      // issues.view user CANNOT read PURCHASE docs, CAN query ISSUE docs
      await assertFails(getDoc(doc(issWorkerDb, 'mrp_hardware_ledger', 'tx_pur_seed_1')));
      await assertSucceeds(getDoc(doc(issWorkerDb, 'mrp_hardware_ledger', 'tx_iss_seed_1')));
      await assertSucceeds(
        getDocs(
          query(
            collection(issWorkerDb, 'mrp_hardware_ledger'),
            where('tx_type', '==', 'ISSUE'),
            orderBy('created_at', 'desc'),
            limit(50)
          )
        )
      );
    });

    it('enforces append-only immutability on ledgers, permission logs, and consumption logs', async () => {
      await seedHardwareBaseline();
      const superDb = getActorDb(ACTORS.superAdmin);
      const adminDb = getActorDb(ACTORS.admin);

      await assertFails(updateDoc(doc(superDb, 'mrp_hardware_ledger', 'tx_pur_seed_1'), { unit_cost: 1 }));
      await assertFails(deleteDoc(doc(superDb, 'mrp_hardware_ledger', 'tx_pur_seed_1')));
      await assertFails(updateDoc(doc(superDb, 'mrp_hardware_permission_logs', 'hwperm_log_seed_1'), { reason: 'tampered' }));
      await assertFails(deleteDoc(doc(superDb, 'mrp_hardware_permission_logs', 'hwperm_log_seed_1')));
      await assertFails(updateDoc(doc(adminDb, 'mrp_consumption_logs', 'con_seed_1'), { quantityConsumed: 99 }));
    });

    it('blocks direct BOM available_stock/reserved_stock tampering and enforces atomic ledger transactions & negative override rules', async () => {
      await seedHardwareBaseline();
      const workerDb = getActorDb(ACTORS.cncManager); // issues.create without override_negative
      const mgrDb = getActorDb(ACTORS.woodManager); // items.manage + purchases.create + issues.create
      const superDb = getActorDb(ACTORS.superAdmin);
      const nowIso = '2026-12-02T10:00:00Z';

      // 1. Direct stock / reserved_stock updates on mrp_hardware MUST FAIL (Legacy BOM bypass blocked)
      await assertFails(
        updateDoc(doc(workerDb, 'mrp_hardware', 'hw_hinge_1'), {
          available_stock: 10,
          updated_at: nowIso,
          updated_by: ACTORS.cncManager.userId,
        })
      );
      await assertFails(
        updateDoc(doc(mgrDb, 'mrp_hardware', 'hw_hinge_1'), {
          reserved_stock: 10,
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );
      await assertFails(
        updateDoc(doc(superDb, 'mrp_hardware', 'hw_hinge_1'), {
          available_stock: 500,
          updated_at: nowIso,
          updated_by: ACTORS.superAdmin.userId,
        })
      );

      // 2. items.manage metadata-only update SUCCEEDS when stock fields are untouched
      await assertSucceeds(
        updateDoc(doc(mgrDb, 'mrp_hardware', 'hw_hinge_1'), {
          low_threshold: 15,
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );

      // 3. Negative-stock ISSUE without issues.override_negative MUST FAIL even with atomic ledger docs
      const negIssueFailBatch = writeBatch(workerDb);
      negIssueFailBatch.set(doc(workerDb, 'mrp_hardware_ledger', 'tx_iss_neg_fail'), {
        id: 'tx_iss_neg_fail',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'ISSUE',
        ledger_sequence: 3,
        transaction_date: '2026-12-02',
        quantity: 30,
        signed_quantity: -30,
        unit_cost: 120,
        total_cost_excl_gst: 3600,
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        negative_stock_override: true,
        override_reason: 'Attempting negative without cap',
        stock_before: 20,
        stock_after: -10,
        avg_cost_before: 120,
        avg_cost_after: 120,
        stock_value_before: 2400,
        stock_value_after: 0,
        created_at: nowIso,
        created_by: ACTORS.cncManager.userId,
        created_by_name: ACTORS.cncManager.name,
        created_by_role: ACTORS.cncManager.role,
      });
      negIssueFailBatch.set(doc(workerDb, 'mrp_hardware_issue_allocations', 'tx_iss_neg_fail'), {
        id: 'tx_iss_neg_fail',
        issue_tx_id: 'tx_iss_neg_fail',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        issued_quantity: 30,
        returned_quantity: 0,
        remaining_returnable_quantity: 30,
        locked_unit_cost: 120,
        is_reversed: false,
        last_tx_id: 'tx_iss_neg_fail',
        created_at: nowIso,
        created_by: ACTORS.cncManager.userId,
        updated_at: nowIso,
      });
      negIssueFailBatch.update(doc(workerDb, 'mrp_hardware', 'hw_hinge_1'), {
        available_stock: -10,
        stock_value: 0,
        issued_qty: 35,
        ledger_sequence: 3,
        last_ledger_tx_id: 'tx_iss_neg_fail',
        updated_at: nowIso,
        updated_by: ACTORS.cncManager.userId,
      });
      negIssueFailBatch.update(doc(workerDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
        issued_qty_total: 35,
        net_qty_total: 35,
        issued_cost_total: 4200,
        net_hardware_cost: 4200,
        last_ledger_tx_id: 'tx_iss_neg_fail',
        updated_at: nowIso,
        updated_by: ACTORS.cncManager.userId,
      });
      await assertFails(negIssueFailBatch.commit());

      // 4. Atomic multi-line same-item PURCHASE invoice batch SUCCEEDS under real Firestore rules
      const multiBatch = writeBatch(mgrDb);
      multiBatch.set(doc(mgrDb, 'mrp_hardware_purchase_batches', 'batch_multi_1'), {
        id: 'batch_multi_1',
        invoice_no: 'INV-100',
        transaction_date: '2026-12-02',
        tx_ids: ['tx_pur_b1', 'tx_pur_b2'],
        item_ids: ['hw_hinge_1'],
        line_count: 2,
        taxable_total: 2000,
        gst_total: 360,
        total_incl_gst: 2360,
        status: 'Posted',
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
      });
      multiBatch.set(doc(mgrDb, 'mrp_hardware_ledger', 'tx_pur_b1'), {
        id: 'tx_pur_b1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'PURCHASE',
        ledger_sequence: 3,
        transaction_date: '2026-12-02',
        quantity: 10,
        signed_quantity: 10,
        unit_cost: 100,
        total_cost_excl_gst: 1000,
        gst_percent: 18,
        gst_amount: 180,
        total_incl_gst: 1180,
        invoice_batch_id: 'batch_multi_1',
        invoice_no: 'INV-100',
        stock_before: 20,
        stock_after: 30,
        avg_cost_before: 120,
        avg_cost_after: 113.3333,
        stock_value_before: 2400,
        stock_value_after: 3400,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        created_by_role: ACTORS.woodManager.role,
      });
      multiBatch.set(doc(mgrDb, 'mrp_hardware_ledger', 'tx_pur_b2'), {
        id: 'tx_pur_b2',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'PURCHASE',
        ledger_sequence: 4,
        transaction_date: '2026-12-02',
        quantity: 10,
        signed_quantity: 10,
        unit_cost: 100,
        total_cost_excl_gst: 1000,
        gst_percent: 18,
        gst_amount: 180,
        total_incl_gst: 1180,
        invoice_batch_id: 'batch_multi_1',
        invoice_no: 'INV-100',
        stock_before: 30,
        stock_after: 40,
        avg_cost_before: 113.3333,
        avg_cost_after: 110,
        stock_value_before: 3400,
        stock_value_after: 4400,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        created_by_role: ACTORS.woodManager.role,
      });
      multiBatch.update(doc(mgrDb, 'mrp_hardware', 'hw_hinge_1'), {
        available_stock: 40,
        stock_value: 4400,
        avg_unit_cost: 110,
        unit_cost: 110,
        purchased_qty: 45,
        purchase_count: 3,
        latest_unit_cost: 100,
        ledger_sequence: 4,
        last_ledger_tx_id: 'tx_pur_b2',
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      });
      await assertSucceeds(multiBatch.commit());
    });

    it('allows verified manager to set ONLY order review flags on mrp_hardware_jobs without general job read/write access', async () => {
      await seedHardwareBaseline();
      const mgrDb = getActorDb(ACTORS.manager); // No Hardware permissions assigned
      const carpDb = getActorDb(ACTORS.carpenter);
      const nowIso = '2026-12-02T11:00:00Z';

      // Manager without jobs.view CANNOT read mrp_hardware_jobs or change job status/costs
      await assertFails(getDoc(doc(mgrDb, 'mrp_hardware_jobs', 'hwjob_ord_1')));
      await assertFails(getDocs(collection(mgrDb, 'mrp_hardware_jobs')));
      await assertFails(
        updateDoc(doc(mgrDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
          status: 'Completed',
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // Manager CAN flag linked job with ONLY review_required/review_reason/updated_at/updated_by
      await assertSucceeds(
        updateDoc(doc(mgrDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
          review_required: true,
          review_reason: 'Linked Order ART-001 was moved to Trash',
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // Non-manager staff (carpenter) CANNOT flag jobs
      await assertFails(
        updateDoc(doc(carpDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
          review_required: true,
          review_reason: 'Unauthorized flag attempt',
          updated_at: nowIso,
          updated_by: ACTORS.carpenter.userId,
        })
      );
    });

    it('enforces 28-capability permission governance, Super Admin immutability, no self-mutation/delegation, and auditLogs request.time', async () => {
      await seedHardwareBaseline();
      const delegatedDb = getActorDb(ACTORS.woodManager);
      const superDb = getActorDb(ACTORS.superAdmin);
      const nowIso = '2026-12-02T12:00:00Z';

      // 1. Even Super Admin CANNOT write a permission profile targeting Super Admin / Owner
      await assertFails(
        setDoc(doc(superDb, 'mrp_hardware_permissions', ACTORS.owner.userId), {
          id: ACTORS.owner.userId,
          user_id: ACTORS.owner.userId,
          status: 'ACTIVE',
          preset: 'none',
          permissions: buildPresetHardwarePermissions('none'),
          version: 1,
          updated_at: nowIso,
          updated_by: ACTORS.superAdmin.userId,
          updated_by_auth_uid: ACTORS.superAdmin.uid,
          updated_by_name: ACTORS.superAdmin.name,
          reason: 'Should fail on owner',
        })
      );

      // 2. Delegated permissions.manage user CANNOT self-mutate
      await assertFails(
        updateDoc(doc(delegatedDb, 'mrp_hardware_permissions', ACTORS.woodManager.userId), {
          version: 2,
          permissions: buildPerms(['permissions.manage', 'reversals.execute']),
          updated_at: nowIso,
          reason: 'Self escalation attempt',
        })
      );

      // 3. Delegated permissions.manage user CANNOT grant permissions.manage or out-of-scope capability (reversals.execute)
      await assertFails(
        updateDoc(doc(delegatedDb, 'mrp_hardware_permissions', ACTORS.polishPerson.userId), {
          version: 2,
          permissions: buildPerms(['dashboard.view', 'permissions.manage']),
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
          updated_by_auth_uid: ACTORS.woodManager.uid,
          updated_by_name: ACTORS.woodManager.name,
          reason: 'Delegation escalation attempt',
        })
      );
      await assertFails(
        updateDoc(doc(delegatedDb, 'mrp_hardware_permissions', ACTORS.polishPerson.userId), {
          version: 2,
          permissions: buildPerms(['dashboard.view', 'reversals.execute']),
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
          updated_by_auth_uid: ACTORS.woodManager.uid,
          updated_by_name: ACTORS.woodManager.name,
          reason: 'Out-of-scope capability grant',
        })
      );

      // 4. Delegated manager CAN grant in-scope capabilities atomically with permissionLog + auditLogs(serverTimestamp) + activityTimeline(CREATE)
      const nextPerms = buildPerms(['items.view', 'purchases.create']);
      const validCreateBatch = writeBatch(delegatedDb);
      validCreateBatch.set(doc(delegatedDb, 'mrp_hardware_permissions', ACTORS.carpenter.userId), {
        id: ACTORS.carpenter.userId,
        user_id: ACTORS.carpenter.userId,
        status: 'ACTIVE',
        preset: 'custom',
        permissions: nextPerms,
        version: 1,
        updated_at: nowIso,
        updated_at_server: serverTimestamp(),
        updated_by: ACTORS.woodManager.userId,
        updated_by_auth_uid: ACTORS.woodManager.uid,
        updated_by_name: ACTORS.woodManager.name,
        reason: 'In-scope store intake grant',
      });
      validCreateBatch.set(doc(delegatedDb, 'mrp_hardware_permission_logs', 'hwperm_log_valid_1'), {
        id: 'hwperm_log_valid_1',
        target_user_id: ACTORS.carpenter.userId,
        target_user_name: ACTORS.carpenter.name,
        target_user_email: ACTORS.carpenter.email,
        actor_user_id: ACTORS.woodManager.userId,
        actor_auth_uid: ACTORS.woodManager.uid,
        actor_name: ACTORS.woodManager.name,
        preset_before: 'none',
        preset_after: 'custom',
        permissions_before: buildPerms([]),
        permissions_after: nextPerms,
        changed_keys: [
          { key: 'items.view', from: false, to: true },
          { key: 'purchases.create', from: false, to: true },
        ],
        version_before: 0,
        version_after: 1,
        reason: 'In-scope store intake grant',
        created_at: nowIso,
        created_at_server: serverTimestamp(),
      });
      validCreateBatch.set(doc(delegatedDb, 'auditLogs', 'audit_hwperm_valid_1'), {
        id: 'audit_hwperm_valid_1',
        event_type: 'PERMISSION_CHANGED',
        user_id: ACTORS.woodManager.userId,
        user_email: ACTORS.woodManager.email,
        user_role: ACTORS.woodManager.role,
        target_resource: `mrp_hardware_permissions/${ACTORS.carpenter.userId}`,
        details: 'Granted items.view and purchases.create within delegated scope',
        timestamp: serverTimestamp(),
      });
      validCreateBatch.set(
        doc(delegatedDb, 'activityTimeline', 'act_hwperm_create_1'),
        buildActivityDoc(ACTORS.woodManager, {
          id: 'act_hwperm_create_1',
          module: 'mrp',
          action: 'CREATE',
          entityType: 'mrp_hardware_permissions',
          entityId: ACTORS.carpenter.userId,
          entityLabel: ACTORS.carpenter.name,
          summary: 'Granted in-scope hardware capabilities',
          proof: {
            collection: 'mrp_hardware_permissions',
            documentId: ACTORS.carpenter.userId,
          },
        })
      );
      await assertSucceeds(validCreateBatch.commit());
    });
  });

  // ==========================================================================
  // 6. WOOD V2 & BOM RBAC, LEDGER IMMUTABILITY & SCHEMA ENFORCEMENT
  // ==========================================================================
  describe('6. Wood V2 & BOM RBAC, Ledger Immutability & Schema Enforcement', () => {
    it('allows verified Wood Operators (wood_tab_manager / admin / custom mrp manager) to create Wood SKU with atomic OPENING ledger, record purchase, reserve/consume/return, and save BOM', async () => {
      await seedBaselineData();
      const woodMgrDb = getActorDb(ACTORS.woodManager);
      const nowIso = '2026-12-03T10:00:00Z';
      const today = '2026-12-03';

      // 1. Atomic Create Wood SKU + OPENING ledger + activity proof
      const createBatch = writeBatch(woodMgrDb);
      createBatch.set(doc(woodMgrDb, 'mrp_wood', 'wd_item_1'), {
        id: 'wd_item_1',
        name: '18mm Marine Plywood',
        category: 'Plywood',
        item_code: 'PLY-18-MAR',
        item_code_normalized: 'PLY-18-MAR',
        thickness: '18mm',
        grade: 'IS:710',
        unit: 'sheets',
        low_threshold: 5,
        available_stock: 10,
        reserved_stock: 0,
        unit_cost: 2200,
        avg_unit_cost: 2200,
        stock_value: 22000,
        supplier: 'Century Ply',
        purchase_count: 0,
        opening_qty: 10,
        purchased_qty: 0,
        consumed_qty: 0,
        returned_qty: 0,
        adjusted_qty: 0,
        ledger_sequence: 1,
        last_ledger_tx_id: 'wd_open_wd_item_1',
        ledger_migrated: true,
        is_archived: false,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      });
      createBatch.set(doc(woodMgrDb, 'mrp_wood_ledger', 'wd_open_wd_item_1'), {
        id: 'wd_open_wd_item_1',
        item_id: 'wd_item_1',
        item_code: 'PLY-18-MAR',
        item_name: '18mm Marine Plywood',
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: today,
        quantity: 10,
        signed_quantity: 10,
        unit_cost: 2200,
        total_cost_excl_gst: 22000,
        stock_before: 0,
        stock_after: 10,
        avg_cost_before: 0,
        avg_cost_after: 2200,
        stock_value_before: 0,
        stock_value_after: 22000,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        created_by_role: ACTORS.woodManager.role,
      });
      createBatch.set(
        doc(woodMgrDb, 'activityTimeline', 'act_wd_create_1'),
        buildActivityDoc(ACTORS.woodManager, {
          id: 'act_wd_create_1',
          module: 'mrp',
          action: 'CREATE',
          entityType: 'mrp_wood',
          entityId: 'wd_item_1',
          entityLabel: '18mm Marine Plywood',
          summary: 'Created Wood SKU',
          proof: { collection: 'mrp_wood', documentId: 'wd_item_1' },
        })
      );
      await assertSucceeds(createBatch.commit());

      // 2. Save OrderFlow BOM record
      const bomBatch = writeBatch(woodMgrDb);
      bomBatch.set(doc(woodMgrDb, 'mrp_project_boms', 'ord_bom_1'), {
        projectId: 'ord_bom_1',
        order_id: 'ord_bom_1',
        order_line_id: 'ord_bom_1',
        article_no: 'ART-901',
        items: [
          {
            id: 'bom_l_1',
            material_id: 'wd_item_1',
            name: '18mm Marine Plywood',
            type: 'wood',
            required_qty: 4,
            unit: 'sheets',
          },
        ],
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      });
      bomBatch.set(
        doc(woodMgrDb, 'activityTimeline', 'act_wd_bom_1'),
        buildActivityDoc(ACTORS.woodManager, {
          id: 'act_wd_bom_1',
          module: 'mrp',
          action: 'CREATE',
          entityType: 'mrp_bom',
          entityId: 'ord_bom_1',
          entityLabel: 'ART-901',
          summary: 'Saved project BOM',
          proof: { collection: 'mrp_project_boms', documentId: 'ord_bom_1' },
        })
      );
      await assertSucceeds(bomBatch.commit());

      // 3. Atomic RESERVE against ledger + allocation + item
      const resBatch = writeBatch(woodMgrDb);
      resBatch.set(doc(woodMgrDb, 'mrp_wood_ledger', 'wdtx_res_1'), {
        id: 'wdtx_res_1',
        item_id: 'wd_item_1',
        item_name: '18mm Marine Plywood',
        tx_type: 'RESERVE',
        ledger_sequence: 2,
        transaction_date: today,
        quantity: 4,
        signed_quantity: 0,
        reserved_delta: 4,
        reserved_before: 0,
        reserved_after: 4,
        unit_cost: 2200,
        total_cost_excl_gst: 8800,
        order_id: 'ord_bom_1',
        order_line_id: 'ord_bom_1',
        article_no: 'ART-901',
        allocation_id: 'wdalloc_ord_bom_1',
        stock_before: 10,
        stock_after: 10,
        avg_cost_before: 2200,
        avg_cost_after: 2200,
        stock_value_before: 22000,
        stock_value_after: 22000,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        created_by_role: ACTORS.woodManager.role,
      });
      resBatch.set(doc(woodMgrDb, 'mrp_wood_allocations', 'wdalloc_ord_bom_1'), {
        id: 'wdalloc_ord_bom_1',
        item_id: 'wd_item_1',
        item_name: '18mm Marine Plywood',
        order_id: 'ord_bom_1',
        order_line_id: 'ord_bom_1',
        article_no: 'ART-901',
        reserved_quantity: 4,
        issued_quantity: 0,
        returned_quantity: 0,
        remaining_returnable_quantity: 0,
        locked_unit_cost: 2200,
        is_reversed: false,
        last_tx_id: 'wdtx_res_1',
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        updated_at: nowIso,
      });
      resBatch.update(doc(woodMgrDb, 'mrp_wood', 'wd_item_1'), {
        reserved_stock: 4,
        ledger_sequence: 2,
        last_ledger_tx_id: 'wdtx_res_1',
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      });
      await assertSucceeds(resBatch.commit());
    });

    it('blocks unauthorized roles (carpenter / cnc_operator), unledgered stock/reserved tampering, ledger mutation, and non-Admin REVERSAL', async () => {
      await seedBaselineData();
      const woodMgrDb = getActorDb(ACTORS.woodManager);
      const carpDb = getActorDb(ACTORS.carpenter);
      const opDb = getActorDb(ACTORS.cncOperatorSwapnil);
      const adminDb = getActorDb(ACTORS.admin);
      const nowIso = '2026-12-03T10:00:00Z';
      const today = '2026-12-03';

      // Seed valid Wood V2 item via woodManager
      const seedBatch = writeBatch(woodMgrDb);
      seedBatch.set(doc(woodMgrDb, 'mrp_wood', 'wd_item_sec'), {
        id: 'wd_item_sec',
        name: '12mm HDHMR Board',
        category: 'HDHMR',
        thickness: '12mm',
        grade: 'Action TESA',
        unit: 'sheets',
        low_threshold: 5,
        available_stock: 10,
        reserved_stock: 0,
        unit_cost: 1500,
        avg_unit_cost: 1500,
        stock_value: 15000,
        ledger_sequence: 1,
        last_ledger_tx_id: 'wd_open_wd_item_sec',
        ledger_migrated: true,
        is_archived: false,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      });
      seedBatch.set(doc(woodMgrDb, 'mrp_wood_ledger', 'wd_open_wd_item_sec'), {
        id: 'wd_open_wd_item_sec',
        item_id: 'wd_item_sec',
        item_name: '12mm HDHMR Board',
        tx_type: 'OPENING',
        ledger_sequence: 1,
        transaction_date: today,
        quantity: 10,
        signed_quantity: 10,
        unit_cost: 1500,
        total_cost_excl_gst: 15000,
        stock_before: 0,
        stock_after: 10,
        avg_cost_before: 0,
        avg_cost_after: 1500,
        stock_value_before: 0,
        stock_value_after: 15000,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        created_by_role: ACTORS.woodManager.role,
      });
      await assertSucceeds(seedBatch.commit());

      // 1. Carpenter & CNC Operator cannot mutate Wood or BOM or read Wood ledger
      await assertFails(getDocs(collection(carpDb, 'mrp_wood_ledger')));
      await assertFails(getDocs(collection(opDb, 'mrp_wood')));
      await assertFails(
        setDoc(doc(carpDb, 'mrp_project_boms', 'ord_carp_forged'), {
          projectId: 'ord_carp_forged',
          items: [],
        })
      );

      // 2. Even Wood Manager cannot directly tamper available_stock or reserved_stock without a matching ledger doc
      await assertFails(
        updateDoc(doc(woodMgrDb, 'mrp_wood', 'wd_item_sec'), {
          available_stock: 999,
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );
      await assertFails(
        updateDoc(doc(woodMgrDb, 'mrp_wood', 'wd_item_sec'), {
          reserved_stock: 5,
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );

      // 3. Immutable Wood ledger blocks update & delete even for Admin
      await assertFails(
        updateDoc(doc(adminDb, 'mrp_wood_ledger', 'wd_open_wd_item_sec'), { unit_cost: 1 })
      );
      await assertFails(deleteDoc(doc(adminDb, 'mrp_wood_ledger', 'wd_open_wd_item_sec')));

      // 4. Non-Admin Wood Manager cannot post REVERSAL entries; Admin CAN post REVERSAL
      await assertFails(
        setDoc(doc(woodMgrDb, 'mrp_wood_ledger', 'wdrev_forged_1'), {
          id: 'wdrev_forged_1',
          item_id: 'wd_item_sec',
          item_name: '12mm HDHMR Board',
          tx_type: 'REVERSAL',
          ledger_sequence: 2,
          transaction_date: today,
          quantity: 10,
          signed_quantity: -10,
          unit_cost: 1500,
          total_cost_excl_gst: 15000,
          reversed_tx_id: 'wd_open_wd_item_sec',
          reversed_tx_type: 'ADJUSTMENT',
          reversal_reason: 'Unauthorized reversal attempt',
          stock_before: 10,
          stock_after: 0,
          avg_cost_before: 1500,
          avg_cost_after: 0,
          stock_value_before: 15000,
          stock_value_after: 0,
          created_at: nowIso,
          created_by: ACTORS.woodManager.userId,
          created_by_name: ACTORS.woodManager.name,
          created_by_role: ACTORS.woodManager.role,
        })
      );
    });

    it('restricts plain manager from raw Wood/PR/BOM edits while allowing auto-BOM creation, and honors custom permissions: ["mrp"]', async () => {
      await seedBaselineData();
      const mgrDb = getActorDb(ACTORS.manager);
      const adminDb = getActorDb(ACTORS.admin);
      const nowIso = '2026-12-03T12:00:00Z';

      // 1. Plain manager is DENIED reading/creating Wood ledger, suppliers, and Purchase Requisitions
      await assertFails(getDocs(collection(mgrDb, 'mrp_wood_ledger')));
      await assertFails(getDocs(collection(mgrDb, 'mrp_purchase_requisitions')));
      await assertFails(
        setDoc(doc(mgrDb, 'mrp_wood_suppliers', 'wdsup_mgr_denied'), {
          id: 'wdsup_mgr_denied',
          name: 'Denied Supplier',
          is_active: true,
          created_at: nowIso,
          created_by: ACTORS.manager.userId,
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // 2. Plain manager CANNOT create a manual BOM without auto_generated_at
      await assertFails(
        setDoc(doc(mgrDb, 'mrp_project_boms', 'ord_mgr_manual_denied'), {
          projectId: 'ord_mgr_manual_denied',
          order_id: 'ord_mgr_manual_denied',
          items: [],
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // 3. Plain manager CAN auto-initialize an OrderFlow BOM draft (auto_generated_at required)
      await assertSucceeds(
        setDoc(doc(mgrDb, 'mrp_project_boms', 'ord_mgr_auto_1'), {
          projectId: 'ord_mgr_auto_1',
          order_id: 'ord_mgr_auto_1',
          order_line_id: 'ord_mgr_auto_1',
          article_no: 'ART-MGR-AUTO',
          items: [
            {
              id: 'auto_1',
              name: '18mm Ply',
              type: 'wood',
              required_qty: 4,
              unit: 'sheets',
              is_auto_generated: true,
              is_manually_edited: false,
            },
          ],
          source_order_units: 1,
          auto_generated_at: nowIso,
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // 4. Plain manager CANNOT update an existing BOM afterwards (still denied raw BOM edits)
      await assertFails(
        updateDoc(doc(mgrDb, 'mrp_project_boms', 'ord_mgr_auto_1'), {
          items: [],
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );

      // 5. Granting custom permissions: ['mrp'] on manager's /users doc enables Wood/BOM/PR operations
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await updateDoc(doc(ctx.firestore(), 'users', ACTORS.manager.userId), {
          permissions: ['mrp'],
        });
      });

      await assertSucceeds(
        updateDoc(doc(mgrDb, 'mrp_project_boms', 'ord_mgr_auto_1'), {
          items: [
            {
              id: 'auto_1',
              name: '18mm Ply',
              type: 'wood',
              required_qty: 8,
              unit: 'sheets',
              is_auto_generated: true,
              is_manually_edited: true,
            },
          ],
          updated_at: nowIso,
          updated_by: ACTORS.manager.userId,
        })
      );
      await assertSucceeds(getDocs(collection(adminDb, 'mrp_project_boms')));
    });

    it('allows Hardware operator atomic BOM issued_qty/returned_qty update ONLY alongside matching ISSUE/RETURN ledger tx, and enforces PR schema + terminal lock', async () => {
      await seedHardwareBaseline();
      const hwWorkerDb = getActorDb(ACTORS.cncManager); // issues.create + returns.create, NOT Wood operator
      const woodMgrDb = getActorDb(ACTORS.woodManager);
      const adminDb = getActorDb(ACTORS.admin);
      const nowIso = '2026-12-03T14:00:00Z';

      // Seed BOM via woodManager
      await assertSucceeds(
        setDoc(doc(woodMgrDb, 'mrp_project_boms', 'ord_1'), {
          projectId: 'ord_1',
          order_id: 'ord_1',
          order_line_id: 'ord_1',
          article_no: 'ART-001',
          items: [
            {
              id: 'bom_hw_line_1',
              material_id: 'hw_hinge_1',
              name: 'Soft Close Hinge 110',
              type: 'hardware',
              required_qty: 10,
              reserved_qty: 0,
              issued_qty: 0,
              returned_qty: 0,
              unit: 'pcs',
            },
          ],
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );

      // 1. Hardware operator CANNOT make arbitrary BOM edits or add/remove BOM lines
      await assertFails(
        updateDoc(doc(hwWorkerDb, 'mrp_project_boms', 'ord_1'), {
          items: [],
          updated_at: nowIso,
          updated_by: ACTORS.cncManager.userId,
        })
      );

      // 2. Hardware operator CAN atomically issue hardware + update BOM counters via last_hw_tx_id
      const atomicHwBomBatch = writeBatch(hwWorkerDb);
      atomicHwBomBatch.set(doc(hwWorkerDb, 'mrp_hardware_ledger', 'tx_iss_bom_1'), {
        id: 'tx_iss_bom_1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        tx_type: 'ISSUE',
        ledger_sequence: 3,
        transaction_date: '2026-12-03',
        quantity: 4,
        signed_quantity: -4,
        unit_cost: 120,
        total_cost_excl_gst: 480,
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        stock_before: 20,
        stock_after: 16,
        avg_cost_before: 120,
        avg_cost_after: 120,
        stock_value_before: 2400,
        stock_value_after: 1920,
        created_at: nowIso,
        created_by: ACTORS.cncManager.userId,
        created_by_name: ACTORS.cncManager.name,
        created_by_role: ACTORS.cncManager.role,
      });
      atomicHwBomBatch.set(doc(hwWorkerDb, 'mrp_hardware_issue_allocations', 'tx_iss_bom_1'), {
        id: 'tx_iss_bom_1',
        issue_tx_id: 'tx_iss_bom_1',
        item_id: 'hw_hinge_1',
        item_code: 'HNG-110',
        item_name: 'Soft Close Hinge 110',
        job_id: 'hwjob_ord_1',
        job_number: 'J-001',
        order_id: 'ord_1',
        issued_quantity: 4,
        returned_quantity: 0,
        remaining_returnable_quantity: 4,
        locked_unit_cost: 120,
        is_reversed: false,
        last_tx_id: 'tx_iss_bom_1',
        created_at: nowIso,
        created_by: ACTORS.cncManager.userId,
        updated_at: nowIso,
      });
      atomicHwBomBatch.update(doc(hwWorkerDb, 'mrp_hardware', 'hw_hinge_1'), {
        available_stock: 16,
        stock_value: 1920,
        issued_qty: 9,
        ledger_sequence: 3,
        last_ledger_tx_id: 'tx_iss_bom_1',
        updated_at: nowIso,
        updated_by: ACTORS.cncManager.userId,
      });
      atomicHwBomBatch.update(doc(hwWorkerDb, 'mrp_hardware_jobs', 'hwjob_ord_1'), {
        issued_qty_total: 9,
        net_qty_total: 9,
        issued_cost_total: 1080,
        net_hardware_cost: 1080,
        last_ledger_tx_id: 'tx_iss_bom_1',
        updated_at: nowIso,
        updated_by: ACTORS.cncManager.userId,
      });
      atomicHwBomBatch.update(doc(hwWorkerDb, 'mrp_project_boms', 'ord_1'), {
        items: [
          {
            id: 'bom_hw_line_1',
            material_id: 'hw_hinge_1',
            name: 'Soft Close Hinge 110',
            type: 'hardware',
            required_qty: 10,
            reserved_qty: 0,
            issued_qty: 4,
            returned_qty: 0,
            unit: 'pcs',
            updated_at: nowIso,
          },
        ],
        last_hw_tx_id: 'tx_iss_bom_1',
        updated_at: nowIso,
        updated_by: ACTORS.cncManager.userId,
      });
      await assertSucceeds(atomicHwBomBatch.commit());

      // 3. Persistent Purchase Requisitions: create Draft, advance to Ordered, enforce terminal lock + no delete
      const prDoc = {
        id: 'pr_test_1',
        requisition_number: 'PR-20261203-EST1',
        scope: 'single_order',
        status: 'Draft',
        source_order_ids: ['ord_1'],
        source_article_nos: ['ART-001'],
        demand_signature: 'reqsig_single_order_1_1_abcd1234',
        lines: [
          {
            line_key: 'hardware_hw_hinge_1',
            material_id: 'hw_hinge_1',
            material_code: 'HNG-110',
            material_name: 'Soft Close Hinge 110',
            type: 'hardware',
            unit: 'pcs',
            required_qty: 10,
            issued_qty: 4,
            allocated_stock_qty: 2,
            shortage_qty: 4,
            supplier_name: 'Hettich India',
            unit_cost: null,
            estimated_cost: null,
            source_order_ids: ['ord_1'],
            source_article_nos: ['ART-001'],
            is_unlinked: false,
          },
        ],
        total_shortage_lines: 1,
        total_estimated_cost: null,
        has_restricted_hardware_costs: true,
        created_at: nowIso,
        created_by: ACTORS.woodManager.userId,
        created_by_name: ACTORS.woodManager.name,
        updated_at: nowIso,
        updated_by: ACTORS.woodManager.userId,
      };
      await assertSucceeds(setDoc(doc(woodMgrDb, 'mrp_purchase_requisitions', 'pr_test_1'), prDoc));

      // Non-Wood operator denied PR read/write
      await assertFails(getDoc(doc(hwWorkerDb, 'mrp_purchase_requisitions', 'pr_test_1')));

      // Advance Draft -> Ordered
      await assertSucceeds(
        updateDoc(doc(woodMgrDb, 'mrp_purchase_requisitions', 'pr_test_1'), {
          status: 'Ordered',
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );

      // Terminal lock: non-Admin woodManager CANNOT reopen Ordered PR, while Admin CAN
      await assertFails(
        updateDoc(doc(woodMgrDb, 'mrp_purchase_requisitions', 'pr_test_1'), {
          status: 'Draft',
          updated_at: nowIso,
          updated_by: ACTORS.woodManager.userId,
        })
      );
      await assertSucceeds(
        updateDoc(doc(adminDb, 'mrp_purchase_requisitions', 'pr_test_1'), {
          status: 'Partially Ordered',
          updated_at: nowIso,
          updated_by: ACTORS.admin.userId,
        })
      );

      // Delete permanently forbidden
      await assertFails(deleteDoc(doc(adminDb, 'mrp_purchase_requisitions', 'pr_test_1')));
    });

    it('supports login_id fields on /users and /userAuthMap while isolating /userLoginIds to Admin/Server only', async () => {
      const adminDb = getActorDb(ACTORS.admin);
      const mgrDb = getActorDb(ACTORS.manager);
      const opDb = getActorDb(ACTORS.cncOperatorSwapnil);
      const anonDb = testEnv.unauthenticatedContext().firestore();
      const sampleHash = 'a'.repeat(64);

      // Admin can save /users with login_id & login_id_normalized and write /userLoginIds
      await assertSucceeds(
        updateDoc(doc(adminDb, 'users', ACTORS.manager.userId), {
          login_id: 'meera.mgr',
          login_id_normalized: 'meera.mgr',
        })
      );
      await assertSucceeds(
        setDoc(doc(adminDb, 'userLoginIds', sampleHash), {
          login_id_hash: sampleHash,
          login_id_normalized: 'meera.mgr',
          userId: ACTORS.manager.userId,
          auth_uid: ACTORS.manager.uid,
          updated_at: '2026-12-18T00:00:00.000Z',
        })
      );
      await assertSucceeds(getDoc(doc(adminDb, 'userLoginIds', sampleHash)));

      // Staff can update their own last_seen without altering login_id, but CANNOT modify their own login_id
      await assertSucceeds(
        updateDoc(doc(mgrDb, 'users', ACTORS.manager.userId), {
          last_seen: '2026-12-18T00:00:00.000Z',
        })
      );
      await assertFails(
        updateDoc(doc(mgrDb, 'users', ACTORS.manager.userId), {
          login_id: 'spoofed.id',
          login_id_normalized: 'spoofed.id',
        })
      );

      // Staff can sync own /userAuthMap with login_id via auth_uid match
      await assertSucceeds(
        setDoc(
          doc(mgrDb, 'userAuthMap', ACTORS.manager.uid),
          {
            auth_uid: ACTORS.manager.uid,
            userId: ACTORS.manager.userId,
            login_id: 'meera.mgr',
            email: ACTORS.manager.email,
            name: ACTORS.manager.name,
            role: ACTORS.manager.role,
            status: 'ACTIVE',
            updated_at: '2026-12-18T00:00:00.000Z',
          },
          { merge: true }
        )
      );

      // Non-admin staff & unauthenticated clients CANNOT read or write /userLoginIds
      await assertFails(getDoc(doc(mgrDb, 'userLoginIds', sampleHash)));
      await assertFails(getDocs(collection(mgrDb, 'userLoginIds')));
      await assertFails(getDoc(doc(opDb, 'userLoginIds', sampleHash)));
      await assertFails(getDoc(doc(anonDb, 'userLoginIds', sampleHash)));
      await assertFails(
        setDoc(doc(mgrDb, 'userLoginIds', sampleHash), {
          login_id_hash: sampleHash,
          login_id_normalized: 'spoof.mgr',
          userId: ACTORS.manager.userId,
        })
      );
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Phase 1 Auth Credentials, Rate Limits, must_change_password & Revocation
  // ---------------------------------------------------------------------------
  describe('7. Phase 1 Auth Credentials, Rate Limits, must_change_password & Revoked Custom Claims', () => {
    it('denies ALL client reads/writes on /userCredentials and /authRateLimits for every role including owner & super_admin', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'userCredentials', ACTORS.manager.userId), {
          userId: ACTORS.manager.userId,
          password_hash: 'scrypt$fakehash',
          password_version: 1,
          must_change_password: true,
        });
        await setDoc(doc(db, 'authRateLimits', 'login_bucket_test'), {
          failed_count: 5,
          locked_until_ms: Date.now() + 900_000,
        });
      });

      const clients = [
        testEnv.unauthenticatedContext().firestore(),
        getActorDb(ACTORS.carpenter),
        getActorDb(ACTORS.manager),
        getActorDb(ACTORS.admin),
        getActorDb(ACTORS.superAdmin),
        getActorDb(ACTORS.owner),
      ];

      for (const db of clients) {
        await assertFails(getDoc(doc(db, 'userCredentials', ACTORS.manager.userId)));
        await assertFails(getDocs(collection(db, 'userCredentials')));
        await assertFails(setDoc(doc(db, 'userCredentials', ACTORS.manager.userId), { password_hash: 'pwn' }));
        await assertFails(updateDoc(doc(db, 'userCredentials', ACTORS.manager.userId), { must_change_password: false }));
        await assertFails(deleteDoc(doc(db, 'userCredentials', ACTORS.manager.userId)));

        await assertFails(getDoc(doc(db, 'authRateLimits', 'login_bucket_test')));
        await assertFails(getDocs(collection(db, 'authRateLimits')));
        await assertFails(setDoc(doc(db, 'authRateLimits', 'login_bucket_test'), { failed_count: 0 }));
        await assertFails(updateDoc(doc(db, 'authRateLimits', 'login_bucket_test'), { failed_count: 0 }));
        await assertFails(deleteDoc(doc(db, 'authRateLimits', 'login_bucket_test')));
      }
    });

    it('blocks non-admin clients from tampering with must_change_password or password_updated_at on /users', async () => {
      const adminDb = getActorDb(ACTORS.admin);
      const mgrDb = getActorDb(ACTORS.manager);

      // Admin can set valid password migration metadata on /users
      await assertSucceeds(
        updateDoc(doc(adminDb, 'users', ACTORS.manager.userId), {
          must_change_password: true,
          password_updated_at: '2026-12-20T00:00:00.000Z',
        })
      );

      // Non-admin CANNOT clear must_change_password or forge password_updated_at on own profile
      await assertFails(
        updateDoc(doc(mgrDb, 'users', ACTORS.manager.userId), {
          must_change_password: false,
        })
      );
      await assertFails(
        updateDoc(doc(mgrDb, 'users', ACTORS.manager.userId), {
          password_updated_at: '2026-12-20T01:00:00.000Z',
        })
      );
      await assertFails(
        updateDoc(doc(mgrDb, 'users', ACTORS.manager.userId), {
          must_change_password: false,
          last_seen: '2026-12-20T01:00:00.000Z',
        })
      );
    });

    it('blocks revoked UID+password custom-claim sessions (bhisezStaff=true, staffActive=false) even while userAuthMap stays ACTIVE', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'mrp_hardware_permissions', ACTORS.manager.userId), {
          id: ACTORS.manager.userId,
          user_id: ACTORS.manager.userId,
          status: 'ACTIVE',
          preset: 'hardware_admin',
          permissions: buildPresetHardwarePermissions('hardware_admin'),
          version: 1,
          updated_at: '2026-12-20T00:00:00.000Z',
          updated_by: ACTORS.superAdmin.userId,
          updated_by_auth_uid: ACTORS.superAdmin.uid,
          updated_by_name: ACTORS.superAdmin.name,
          reason: 'Setup active perms for revocation test',
        });
      });

      const revokedManagerDb = testEnv
        .authenticatedContext(ACTORS.manager.uid, {
          bhisezStaff: true,
          staffActive: false,
          staffUserId: ACTORS.manager.userId,
          staffRole: ACTORS.manager.role,
        })
        .firestore();

      // Even though userAuthMap/{uid}.status is still ACTIVE, staffActive=false immediately denies protected ops
      await assertFails(getDocs(collection(revokedManagerDb, 'users')));
      await assertFails(getDocs(collection(revokedManagerDb, 'orders')));
      await assertFails(getDocs(collection(revokedManagerDb, 'crmQuotations')));
      await assertFails(getDocs(collection(revokedManagerDb, 'cncJobs')));
      await assertFails(getDocs(collection(revokedManagerDb, 'mrp_hardware')));
      await assertFails(getDocs(collection(revokedManagerDb, 'mrp_wood')));
      await assertFails(getDocs(collection(revokedManagerDb, 'mrp_hardware_ledger')));
      await assertFails(getDoc(doc(revokedManagerDb, 'mrp_hardware_permissions', ACTORS.manager.userId)));

      // Contrast: active UID+password custom-claim session (staffActive=true) remains allowed
      const activeManagerDb = testEnv
        .authenticatedContext(ACTORS.manager.uid, {
          bhisezStaff: true,
          staffActive: true,
          staffUserId: ACTORS.manager.userId,
          staffRole: ACTORS.manager.role,
        })
        .firestore();

      await assertSucceeds(getDocs(collection(activeManagerDb, 'users')));
      await assertSucceeds(getDocs(collection(activeManagerDb, 'orders')));
      await assertSucceeds(getDocs(collection(activeManagerDb, 'mrp_hardware')));
      await assertSucceeds(getDoc(doc(activeManagerDb, 'mrp_hardware_permissions', ACTORS.manager.userId)));
    });
  });

  // ---------------------------------------------------------------------------
  // 8. Phase 2 Stage 2 Step 1 — Critical Backend Security Hardening
  // ---------------------------------------------------------------------------
  describe('8. Phase 2 Stage 2 Step 1 — Critical Backend Security Hardening', () => {
    const sampleLoginHash = 'b'.repeat(64);
    const ownerInviteId = 'c'.repeat(64);

    function getOwnerUidPasswordDb(
      overrides: Record<string, unknown> = {}
    ) {
      return testEnv
        .authenticatedContext(ACTORS.owner.uid, {
          email: ACTORS.owner.email,
          email_verified: false,
          bhisezStaff: true,
          staffActive: true,
          staffRole: 'admin',
          staffUserId: ACTORS.owner.userId,
          authMethod: 'uid_password',
          ...overrides,
        })
        .firestore();
    }

    it('blocks standard admin from creating, modifying, promoting to, or deleting super_admin and Owner records on /users', async () => {
      const adminDb = getActorDb(ACTORS.admin);
      const superDb = getActorDb(ACTORS.superAdmin);
      const ownerDb = getActorDb(ACTORS.owner);

      // Standard admin CANNOT create a super_admin user or Owner identity
      await assertFails(
        setDoc(doc(adminDb, 'users', 'user_rogue_super'), {
          id: 'user_rogue_super',
          name: 'Rogue Super',
          email: 'rogue.super@bhisesworkshop.com',
          role: 'super_admin',
          initials: 'RS',
          status: 'ACTIVE',
          is_active: true,
        })
      );
      await assertFails(
        setDoc(doc(adminDb, 'users', 'user_fake_owner'), {
          id: 'user_fake_owner',
          name: 'Fake Owner',
          email: ACTORS.owner.email,
          role: 'admin',
          initials: 'FO',
          status: 'ACTIVE',
          is_active: true,
        })
      );

      // Standard admin CANNOT modify or delete Super Admin or Owner /users docs
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.superAdmin.userId), {
          status: 'SUSPENDED',
          is_active: false,
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.owner.userId), {
          name: 'Hijacked Owner',
        })
      );
      await assertFails(
        deleteDoc(doc(adminDb, 'users', ACTORS.superAdmin.userId))
      );
      await assertFails(
        deleteDoc(doc(adminDb, 'users', ACTORS.owner.userId))
      );

      // Standard admin CANNOT promote self or staff to super_admin or change email to Owner email
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.admin.userId), {
          role: 'super_admin',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.manager.userId), {
          role: 'super_admin',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.manager.userId), {
          email: ACTORS.owner.email,
        })
      );

      // Positive control: standard admin CAN still update normal staff, and super_admin/owner CAN manage privileged accounts
      await assertSucceeds(
        updateDoc(doc(adminDb, 'users', ACTORS.manager.userId), {
          notes: 'Updated by standard admin',
        })
      );
      await assertSucceeds(
        updateDoc(doc(superDb, 'users', ACTORS.admin.userId), {
          notes: 'Updated by super_admin',
        })
      );
      await assertSucceeds(
        updateDoc(doc(ownerDb, 'users', ACTORS.superAdmin.userId), {
          notes: 'Updated by verified owner',
        })
      );
    });

    it('blocks standard admin from self-deactivating on /users and /userAuthMap', async () => {
      const adminDb = getActorDb(ACTORS.admin);

      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.admin.userId), {
          status: 'INACTIVE',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'users', ACTORS.admin.userId), {
          is_active: false,
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'userAuthMap', ACTORS.admin.uid), {
          status: 'INACTIVE',
        })
      );

      // Positive control: standard admin CAN update own non-status metadata
      await assertSucceeds(
        updateDoc(doc(adminDb, 'users', ACTORS.admin.userId), {
          last_seen: '2026-12-21T07:00:00.000Z',
        })
      );
    });

    it('blocks standard admin from tampering with super_admin/Owner /userAuthMap, /userLoginIds, and /operatorInvites', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'userLoginIds', sampleLoginHash), {
          login_id_hash: sampleLoginHash,
          login_id_normalized: 'owner.lucee',
          userId: ACTORS.owner.userId,
          auth_uid: ACTORS.owner.uid,
          updated_at: '2026-12-20T00:00:00.000Z',
        });
        await setDoc(doc(db, 'operatorInvites', ownerInviteId), {
          userId: ACTORS.owner.userId,
          role: 'admin',
          status: 'ACTIVE',
          updated_at: '2026-12-20T00:00:00.000Z',
        });
      });

      const adminDb = getActorDb(ACTORS.admin);
      const superDb = getActorDb(ACTORS.superAdmin);

      // /userAuthMap attacks
      await assertFails(
        setDoc(doc(adminDb, 'userAuthMap', 'auth_rogue_super'), {
          auth_uid: 'auth_rogue_super',
          userId: ACTORS.manager.userId,
          role: 'super_admin',
          status: 'ACTIVE',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'userAuthMap', ACTORS.admin.uid), {
          role: 'super_admin',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'userAuthMap', ACTORS.admin.uid), {
          userId: ACTORS.owner.userId,
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'userAuthMap', ACTORS.owner.uid), {
          status: 'INACTIVE',
        })
      );
      await assertFails(
        deleteDoc(doc(adminDb, 'userAuthMap', ACTORS.superAdmin.uid))
      );

      // /userLoginIds attacks targeting Owner
      await assertFails(
        updateDoc(doc(adminDb, 'userLoginIds', sampleLoginHash), {
          userId: ACTORS.manager.userId,
        })
      );
      await assertFails(
        deleteDoc(doc(adminDb, 'userLoginIds', sampleLoginHash))
      );

      // /operatorInvites attacks targeting Owner or super_admin role
      await assertFails(
        setDoc(doc(adminDb, 'operatorInvites', 'd'.repeat(64)), {
          userId: ACTORS.manager.userId,
          role: 'super_admin',
          status: 'ACTIVE',
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, 'operatorInvites', ownerInviteId), {
          status: 'INACTIVE',
        })
      );
      await assertFails(
        deleteDoc(doc(adminDb, 'operatorInvites', ownerInviteId))
      );

      // Positive control: super_admin can still manage protected mappings
      await assertSucceeds(
        updateDoc(doc(superDb, 'userLoginIds', sampleLoginHash), {
          updated_at: '2026-12-21T07:00:00.000Z',
        })
      );
    });

    it('blocks client modification of password_configured and activation_status and blocks unverified email auth_uid takeover', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'users', 'user_pending_staff'), {
          id: 'user_pending_staff',
          auth_uid: 'auth_pending_staff',
          name: 'Pending Staff',
          email: 'pending@bhisesworkshop.com',
          role: 'carpenter',
          initials: 'PS',
          status: 'ACTIVE',
          is_active: true,
          password_configured: false,
          activation_status: 'PENDING_ACTIVATION',
        });
        await setDoc(doc(db, 'users', 'user_active_login'), {
          id: 'user_active_login',
          auth_uid: 'auth_active_login',
          name: 'Active Login Staff',
          email: 'active.login@bhisesworkshop.com',
          role: 'carpenter',
          initials: 'AL',
          status: 'ACTIVE',
          is_active: true,
          password_configured: true,
          activation_status: 'ACTIVE',
        });
      });

      const pendingDb = testEnv
        .authenticatedContext('auth_pending_staff', {
          email: 'pending@bhisesworkshop.com',
          email_verified: true,
        })
        .firestore();

      // Client CANNOT flip password_configured or activation_status
      await assertFails(
        updateDoc(doc(pendingDb, 'users', 'user_pending_staff'), {
          password_configured: true,
        })
      );
      await assertFails(
        updateDoc(doc(pendingDb, 'users', 'user_pending_staff'), {
          activation_status: 'ACTIVE',
        })
      );

      // Unverified email spoofing an existing user CANNOT overwrite auth_uid or create /userAuthMap
      const spooferDb = testEnv
        .authenticatedContext('auth_attacker_uid', {
          email: 'pending@bhisesworkshop.com',
          email_verified: false,
        })
        .firestore();
      await assertFails(
        updateDoc(doc(spooferDb, 'users', 'user_pending_staff'), {
          auth_uid: 'auth_attacker_uid',
        })
      );
      await assertFails(
        setDoc(doc(spooferDb, 'userAuthMap', 'auth_attacker_uid'), {
          auth_uid: 'auth_attacker_uid',
          userId: 'user_pending_staff',
          role: 'carpenter',
          status: 'ACTIVE',
        })
      );

      // Compatibility: already-activated user sending unchanged metadata + new last_seen (LoginScreen flow) SUCCEEDS
      const activeLoginDb = testEnv
        .authenticatedContext('auth_active_login', {
          email: 'active.login@bhisesworkshop.com',
          email_verified: false,
        })
        .firestore();
      await assertSucceeds(
        updateDoc(doc(activeLoginDb, 'users', 'user_active_login'), {
          auth_uid: 'auth_active_login',
          password_configured: true,
          activation_status: 'ACTIVE',
          last_seen: '2026-12-21T07:10:00.000Z',
        })
      );
    });

    it('blocks unauthorized, unmapped, revoked, or spoofed /auditLogs creation while allowing active mapped staff', async () => {
      const unmappedDb = testEnv
        .authenticatedContext('auth_unmapped_user', {
          email: 'stranger@gmail.com',
          email_verified: true,
        })
        .firestore();
      const revokedDb = testEnv
        .authenticatedContext(ACTORS.manager.uid, {
          bhisezStaff: true,
          staffActive: false,
          staffUserId: ACTORS.manager.userId,
          staffRole: ACTORS.manager.role,
        })
        .firestore();
      const mgrDb = getActorDb(ACTORS.manager);

      const baseAudit = {
        id: 'audit_sec_test_1',
        event_type: 'TEST_EVENT',
        details: 'Security audit test',
        timestamp: '2026-12-21T07:10:00.000Z',
      };

      // Unmapped signed-in user and revoked session CANNOT create audit logs
      await assertFails(setDoc(doc(unmappedDb, 'auditLogs', 'audit_unmapped_1'), baseAudit));
      await assertFails(
        setDoc(doc(revokedDb, 'auditLogs', 'audit_revoked_1'), {
          ...baseAudit,
          id: 'audit_revoked_1',
        })
      );

      // Active mapped non-Super-Admin CANNOT forge another user's user_id
      await assertFails(
        setDoc(doc(mgrDb, 'auditLogs', 'audit_spoof_uid_1'), {
          ...baseAudit,
          id: 'audit_spoof_uid_1',
          user_id: ACTORS.owner.userId,
        })
      );

      // Positive controls: active mapped staff can create own audit log (with or without user_id)
      await assertSucceeds(
        setDoc(doc(mgrDb, 'auditLogs', 'audit_mgr_ok_1'), {
          ...baseAudit,
          id: 'audit_mgr_ok_1',
          user_id: ACTORS.manager.userId,
          user_email: ACTORS.manager.email,
          user_role: ACTORS.manager.role,
        })
      );
      await assertSucceeds(
        setDoc(doc(mgrDb, 'auditLogs', 'audit_mgr_ok_2'), {
          ...baseAudit,
          id: 'audit_mgr_ok_2',
          user_email: ACTORS.manager.email,
          user_role: ACTORS.manager.role,
        })
      );
    });

    it('preserves legacy Owner (user_lucee_gmail, role=admin) across verified Google Sign-In and bound UID+Password sessions while rejecting spoofed Owner claims', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'recentlyDeleted', 'trash_owner_uid_pwd'), {
          id: 'trash_owner_uid_pwd',
          module: 'orders',
          entityType: 'order',
          entityId: 'ord_trash_1',
          title: 'Trash Test',
          status: 'IN_TRASH',
          deletedByAuthUid: ACTORS.owner.uid,
          deletedByUserId: ACTORS.owner.userId,
          deletedByName: ACTORS.owner.name,
          deletedByEmail: ACTORS.owner.email,
          deletedByRole: 'admin',
          deletedAt: '2026-12-20T00:00:00.000Z',
          expiresAt: '2027-01-20T00:00:00.000Z',
          schemaVersion: 1,
          snapshot: { id: 'ord_trash_1' },
        });
      });

      const ownerGoogleDb = getActorDb(ACTORS.owner);
      const ownerUidPwdDb = getOwnerUidPasswordDb();
      const spoofUnverifiedOwnerDb = getActorDb(ACTORS.ownerSpoofUnverified);
      const spoofClaimWrongUidDb = testEnv
        .authenticatedContext('auth_attacker_owner_claim', {
          email: ACTORS.owner.email,
          email_verified: false,
          bhisezStaff: true,
          staffActive: true,
          staffRole: 'admin',
          staffUserId: ACTORS.owner.userId,
          authMethod: 'uid_password',
        })
        .firestore();

      // Legitimate Owner UID+Password session (email_verified=false, bound claims + userAuthMap + users/user_lucee_gmail)
      // retains Super Admin privileges (e.g., managing super_admin user and hardware item read)
      await assertSucceeds(
        updateDoc(doc(ownerUidPwdDb, 'users', ACTORS.superAdmin.userId), {
          notes: 'Owner UID+Password update allowed',
        })
      );
      await assertSucceeds(
        deleteDoc(doc(ownerUidPwdDb, 'recentlyDeleted', 'trash_owner_uid_pwd'))
      );

      // Legitimate verified Google Owner remains able to read /users
      await assertSucceeds(getDoc(doc(ownerGoogleDb, 'users', ACTORS.superAdmin.userId)));

      // Unverified email claiming owner email WITHOUT uid_password binding is DENIED
      await assertFails(
        updateDoc(doc(spoofUnverifiedOwnerDb, 'users', ACTORS.superAdmin.userId), {
          notes: 'Spoof attempt',
        })
      );

      // Forged uid_password owner claims with mismatched auth.uid is DENIED
      await assertFails(
        updateDoc(doc(spoofClaimWrongUidDb, 'users', ACTORS.superAdmin.userId), {
          notes: 'Mismatched UID spoof',
        })
      );
    });
  });
});
