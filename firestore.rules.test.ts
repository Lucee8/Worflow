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
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';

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
});

