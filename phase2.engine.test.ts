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
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  Firestore,
  getDoc,
  getDocs,
  setDoc,
  Timestamp,
} from 'firebase/firestore';
import {
  moveToTrash,
  restoreFromTrash,
  fetchRecentlyDeletedPage,
  fetchTrashItemDetails,
  checkTrashRestoreDependencies,
  inspectArchivalDependencies,
  verifyNoStoragePathReferences,
  TrashCollisionError,
  TrashDependencyError,
} from './src/db/trashService';
import {
  commitMutationWithActivity,
  recordClientTelemetryActivity,
  fetchActivityTimelinePage,
} from './src/db/activityService';
import { sha256Hex } from './src/components/cncHelpers';
import { TRASH_CHUNK_MAX_BYTES, TRASH_INLINE_MAX_BYTES } from './src/types';

const PROJECT_ID = 'demo-orderflow-phase2';
const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');

let testEnv: RulesTestEnvironment;

interface TestActor {
  uid: string;
  id: string;
  name: string;
  email: string;
  role: string;
  status: 'ACTIVE';
  is_active: true;
  emailVerified: boolean;
}

const ACTORS: Record<string, TestActor> = {
  owner: {
    uid: 'auth_owner_lucee',
    id: 'user_lucee_gmail',
    name: 'Lucee Code Administrator',
    email: 'luceecode@gmail.com',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  admin: {
    uid: 'auth_admin_std',
    id: 'user_admin',
    name: 'Admin Manager',
    email: 'admin@bhisesworkshop.com',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  manager: {
    uid: 'auth_manager',
    id: 'user_yogesh_mgr',
    name: 'Yogesh Manager',
    email: 'yogesh@gmail.com',
    role: 'manager',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  woodManager: {
    uid: 'auth_wood_mgr',
    id: 'user_wood_mgr',
    name: 'Wood Manager',
    email: 'wood@bhisesworkshop.com',
    role: 'wood_tab_manager',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  cncManager: {
    uid: 'auth_cnc_mgr',
    id: 'user_cnc_mgr',
    name: 'CNC Workshop Manager',
    email: 'cncmgr@bhisesworkshop.com',
    role: 'cnc_workshop',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  cncOperatorSwapnil: {
    uid: 'auth_op_swapnil',
    id: 'op_swapnil',
    name: 'Swapnil Operator',
    email: 'swapnil@bhisesworkshop.com',
    role: 'cnc_operator',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  cncOperatorVaibhav: {
    uid: 'auth_op_vaibhav',
    id: 'op_vaibhav',
    name: 'Vaibhav Operator',
    email: 'vaibhav@bhisesworkshop.com',
    role: 'cnc_operator',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  carpenter: {
    uid: 'auth_carpenter',
    id: 'user_dinesh_carp',
    name: 'Dinesh Carpenter',
    email: 'dinesh@bhisesworkshop.com',
    role: 'carpenter',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
};

function actorContext(actor: TestActor) {
  const firestore = testEnv
    .authenticatedContext(actor.uid, {
      email: actor.email,
      email_verified: actor.emailVerified,
    })
    .firestore() as unknown as Firestore;

  const authOverride = {
    uid: actor.uid,
    email: actor.email,
    emailVerified: actor.emailVerified,
  };

  return { firestore, authOverride };
}

async function seedPhase2Data() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();

    for (const actor of Object.values(ACTORS)) {
      await setDoc(doc(db, 'users', actor.id), {
        id: actor.id,
        auth_uid: actor.uid,
        name: actor.name,
        email: actor.email,
        role: actor.role,
        initials: actor.name.slice(0, 2).toUpperCase(),
        status: 'ACTIVE',
        is_active: true,
      });
      await setDoc(doc(db, 'userAuthMap', actor.uid), {
        auth_uid: actor.uid,
        userId: actor.id,
        email: actor.email,
        name: actor.name,
        role: actor.role,
        status: 'ACTIVE',
      });
    }

    const inviteHash = await sha256Hex(ACTORS.carpenter.email);
    await setDoc(doc(db, 'operatorInvites', inviteHash), {
      userId: ACTORS.carpenter.id,
      name: ACTORS.carpenter.name,
      initials: 'DC',
      role: ACTORS.carpenter.role,
      status: 'ACTIVE',
      password_configured: true,
      is_operator: false,
    });

    await setDoc(doc(db, 'customers', 'cust_1'), {
      id: 'cust_1',
      name: 'Rajesh Sharma',
      phone: '9876543210',
      address: 'Pune',
      whatsapp_opt_in: true,
      created_at: '2026-11-20T09:00:00Z',
    });

    await setDoc(doc(db, 'crmCustomers', 'cust_1'), {
      id: 'cust_1',
      name: 'Rajesh Sharma',
      phone: '9876543210',
      address: 'Pune',
      source: 'Walkin',
      status: 'Order Confirmed',
      created_at: '2026-11-20T09:00:00Z',
    });

    await setDoc(doc(db, 'orders', 'ord_1'), {
      id: 'ord_1',
      article_no: 'ART-101',
      customer_id: 'cust_1',
      category: 'Dining',
      sub_category: 'Teak Dining Table',
      current_status: 'Pending',
      stage: 'Pending',
      wood_schedule_status: 'Pending',
      created_at: '2026-11-25T08:00:00Z',
    });

    for (let i = 1; i <= 4; i++) {
      await setDoc(doc(db, 'statusLogs', `log_ord1_${i}`), {
        id: `log_ord1_${i}`,
        order_id: 'ord_1',
        stage: i === 1 ? 'Pending' : 'Wood Work',
        changed_by: ACTORS.admin.id,
        changed_by_name: ACTORS.admin.name,
        changed_by_role: ACTORS.admin.role,
        timestamp: `2026-11-25T08:0${i}:00Z`,
        note: `Stage entry ${i}`,
      });
    }

    await setDoc(doc(db, 'payments', 'pay_ord1_1'), {
      id: 'pay_ord1_1',
      order_id: 'ord_1',
      total_amount: 50000,
      advance_paid: 20000,
      balance_due: 30000,
      payment_date: '2026-11-25',
      payment_mode: 'upi',
    });

    await setDoc(doc(db, 'cncJobs', 'job_own'), {
      id: 'job_own',
      job_number: 'CNC-101',
      article_no: 'ART-101',
      job_date: '2026-11-25',
      job_type: 'Carving',
      machine_name: 'Router-1',
      status: 'In Progress',
      operator_id: ACTORS.cncOperatorSwapnil.id,
      operator_name: ACTORS.cncOperatorSwapnil.name,
      storagePath: 'cnc-programs/job_own/main_panel.nc',
      created_at: '2026-11-25T06:00:00Z',
    });

    await setDoc(doc(db, 'cncJobs', 'job_own', 'programFiles', 'file_own_1'), {
      id: 'file_own_1',
      jobId: 'job_own',
      fileName: 'panel_v1.nc',
      extension: '.nc',
      storagePath: 'cnc-programs/job_own/file_own_1/panel_v1.nc',
      fileUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/cnc-programs%2Fjob_own%2Ffile_own_1%2Fpanel_v1.nc?alt=media',
      size: 1024,
      version: 1,
      uploadedAt: '2026-11-25T06:05:00Z',
      uploadedBy: ACTORS.cncOperatorSwapnil.id,
      isActive: true,
    });

    await setDoc(doc(db, 'cncJobs', 'job_other'), {
      id: 'job_other',
      job_number: 'CNC-102',
      job_date: '2026-11-25',
      job_type: 'Cutting',
      machine_name: 'Router-2',
      status: 'Pending',
      operator_id: ACTORS.cncOperatorVaibhav.id,
      operator_name: ACTORS.cncOperatorVaibhav.name,
      created_at: '2026-11-25T06:10:00Z',
    });

    await setDoc(doc(db, 'cncJobs', 'job_other', 'programFiles', 'file_other_1'), {
      id: 'file_other_1',
      jobId: 'job_other',
      fileName: 'door_carving.dxf',
      extension: '.dxf',
      storagePath: 'cnc-programs/job_other/file_other_1/door_carving.dxf',
      fileUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/cnc-programs%2Fjob_other%2Ffile_other_1%2Fdoor_carving.dxf?alt=media',
      size: 2048,
      version: 1,
      uploadedAt: '2026-11-25T06:12:00Z',
      uploadedBy: ACTORS.cncOperatorVaibhav.id,
      isActive: true,
    });

    await setDoc(doc(db, 'cncTools', 'tool_1'), {
      id: 'tool_1',
      name: '6mm Ball Nose',
      tool_code: 'BN-06',
      tool_type: 'Ball Nose',
      quantity_in_stock: 5,
      condition: 'Good',
    });

    await setDoc(doc(db, 'crmQuotations', 'quote_small'), {
      id: 'quote_small',
      customer_id: 'cust_1',
      customer_name: 'Rajesh Sharma',
      status: 'Draft',
      totalAmount: 45000,
      items: [],
    });
  });
}

describe('OrderFlow Pro — Phase 2 Centralized Trash & Activity Timeline Engine Suite', () => {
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
    await seedPhase2Data();
  });

  it('1. verifies STAGE_CHANGE using real Order fields (current_status/stage) and archives/restores Order + cascaded statusLogs/payments', async () => {
    const adminCtx = actorContext(ACTORS.admin);

    // Real Order stage change on current_status & stage
    await commitMutationWithActivity(
      (batch) => {
        batch.set(
          doc(adminCtx.firestore, 'orders', 'ord_1'),
          {
            id: 'ord_1',
            article_no: 'ART-101',
            customer_id: 'cust_1',
            current_status: 'Wood Work',
            stage: 'Wood Work',
          },
          { merge: true }
        );
      },
      {
        actor: ACTORS.admin,
        module: 'orders',
        action: 'STAGE_CHANGE',
        entityType: 'order',
        entityId: 'ord_1',
        entityLabel: 'Order ART-101',
        summary: 'Moved Order ART-101 from Pending to Wood Work',
        proof: { collection: 'orders', documentId: 'ord_1' },
        firestore: adminCtx.firestore,
        authOverride: adminCtx.authOverride,
      }
    );

    // Move Order to Trash (1 order + 4 statusLogs + 1 payment = 5 related children)
    const trashRes = await moveToTrash({
      actor: ACTORS.admin,
      module: 'orders',
      entityType: 'order',
      originalId: 'ord_1',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    assert.equal(trashRes.snapshotMode, 'inline');
    assert.equal(trashRes.relatedCount, 5);

    const liveOrderAfterDelete = await getDoc(doc(adminCtx.firestore, 'orders', 'ord_1'));
    assert.equal(liveOrderAfterDelete.exists(), false);
    const liveLogAfterDelete = await getDoc(doc(adminCtx.firestore, 'statusLogs', 'log_ord1_1'));
    assert.equal(liveLogAfterDelete.exists(), false);
    const livePayAfterDelete = await getDoc(doc(adminCtx.firestore, 'payments', 'pay_ord1_1'));
    assert.equal(livePayAfterDelete.exists(), false);

    // Restore Order preserving original ID and restoring all 5 children
    const restoreRes = await restoreFromTrash({
      actor: ACTORS.admin,
      trashId: trashRes.trashId,
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    assert.equal(restoreRes.restoreTargetId, 'ord_1');
    assert.equal(restoreRes.wasRemapped, false);
    assert.equal(restoreRes.restoredRelatedCount, 5);

    const restoredOrder = await getDoc(doc(adminCtx.firestore, 'orders', 'ord_1'));
    assert.equal(restoredOrder.exists(), true);
    assert.equal(restoredOrder.data()?.current_status, 'Wood Work');

    const restoredLog = await getDoc(doc(adminCtx.firestore, 'statusLogs', 'log_ord1_4'));
    assert.equal(restoredLog.exists(), true);
    const restoredPay = await getDoc(doc(adminCtx.firestore, 'payments', 'pay_ord1_1'));
    assert.equal(restoredPay.exists(), true);

    const trashSnap = await getDoc(doc(adminCtx.firestore, 'recentlyDeleted', trashRes.trashId));
    assert.equal(trashSnap.data()?.status, 'RESTORED');
  });

  it('2. detects ID collisions without overwriting live records and remaps foreign keys when conflictStrategy="new_id"', async () => {
    const adminCtx = actorContext(ACTORS.admin);

    const trashRes = await moveToTrash({
      actor: ACTORS.admin,
      module: 'orders',
      entityType: 'order',
      originalId: 'ord_1',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    // Simulate a new active record occupying the original ID
    await setDoc(doc(adminCtx.firestore, 'orders', 'ord_1'), {
      id: 'ord_1',
      article_no: 'ART-NEW-LIVE',
      customer_id: 'cust_1',
      current_status: 'Pending',
      stage: 'Pending',
    });

    const details = await fetchTrashItemDetails(trashRes.trashId, ACTORS.admin, adminCtx.firestore);
    const depCheck = await checkTrashRestoreDependencies(details.item, {
      firestore: adminCtx.firestore,
      payload: details.reconstructedPayload,
    });
    assert.equal(depCheck.hasIdCollision, true);
    assert.equal(depCheck.canRestore, false);

    // Default restore must fail and NOT overwrite live orders/ord_1
    await assert.rejects(
      () =>
        restoreFromTrash({
          actor: ACTORS.admin,
          trashId: trashRes.trashId,
          firestore: adminCtx.firestore,
          authOverride: adminCtx.authOverride,
        }),
      (err: unknown) => err instanceof TrashCollisionError
    );
    const untouchedLive = await getDoc(doc(adminCtx.firestore, 'orders', 'ord_1'));
    assert.equal(untouchedLive.data()?.article_no, 'ART-NEW-LIVE');

    // Recovery under new ID remaps child foreign keys cleanly
    const remapped = await restoreFromTrash({
      actor: ACTORS.admin,
      trashId: trashRes.trashId,
      conflictStrategy: 'new_id',
      newTargetId: 'ord_1_recovered',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    assert.equal(remapped.wasRemapped, true);
    assert.equal(remapped.restoreTargetId, 'ord_1_recovered');

    const recoveredOrder = await getDoc(doc(adminCtx.firestore, 'orders', 'ord_1_recovered'));
    assert.equal(recoveredOrder.exists(), true);
    assert.equal(recoveredOrder.data()?.article_no, 'ART-101');

    const recoveredPay = await getDoc(doc(adminCtx.firestore, 'payments', 'pay_ord1_1'));
    assert.equal(recoveredPay.data()?.order_id, 'ord_1_recovered');
  });

  it('3. blocks cnc_program_file restore while parent cnc_job is in Trash and unblocks once parent is restored', async () => {
    const adminCtx = actorContext(ACTORS.admin);

    // Archive standalone program file first
    const fileTrash = await moveToTrash({
      actor: ACTORS.admin,
      module: 'cnc_workshop',
      entityType: 'cnc_program_file',
      originalId: 'file_other_1',
      parentId: 'job_other',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    // Then archive parent job
    const jobTrash = await moveToTrash({
      actor: ACTORS.admin,
      module: 'cnc_workshop',
      entityType: 'cnc_job',
      originalId: 'job_other',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    const fileDetails = await fetchTrashItemDetails(fileTrash.trashId, ACTORS.admin, adminCtx.firestore);
    const depCheck = await checkTrashRestoreDependencies(fileDetails.item, {
      firestore: adminCtx.firestore,
      payload: fileDetails.reconstructedPayload,
    });
    assert.equal(depCheck.canRestore, false);
    assert.equal(depCheck.missingDependencies[0].entityType, 'cnc_job');
    assert.equal(depCheck.missingDependencies[0].matchingTrashId, jobTrash.trashId);

    await assert.rejects(
      () =>
        restoreFromTrash({
          actor: ACTORS.admin,
          trashId: fileTrash.trashId,
          firestore: adminCtx.firestore,
          authOverride: adminCtx.authOverride,
        }),
      (err: unknown) => err instanceof TrashDependencyError
    );

    // Restore parent job first, then program file succeeds
    await restoreFromTrash({
      actor: ACTORS.admin,
      trashId: jobTrash.trashId,
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    const restoredFile = await restoreFromTrash({
      actor: ACTORS.admin,
      trashId: fileTrash.trashId,
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });
    assert.equal(restoredFile.restoreTargetId, 'file_other_1');

    const pfSnap = await getDoc(
      doc(adminCtx.firestore, 'cncJobs', 'job_other', 'programFiles', 'file_other_1')
    );
    assert.equal(pfSnap.exists(), true);
  });

  it('4. chunks >650 KB documents into <=500 KB UTF-8 slices and reconstructs/restores byte-for-byte', async () => {
    const adminCtx = actorContext(ACTORS.admin);
    const largeImageData = 'data:image/jpeg;base64,' + 'A'.repeat(295_000);
    const largeQuote = {
      id: 'quote_huge',
      customer_id: 'cust_1',
      customer_name: 'Rajesh Sharma — प्रीमियम सागवान',
      status: 'Sent',
      totalAmount: 250000,
      items: [
        { id: 'item_1', furnitureItem: 'Carved Sofa 🛋️', images: [{ url: largeImageData, description: 'Front' }] },
        { id: 'item_2', furnitureItem: 'Dining Set', images: [{ url: largeImageData, description: 'Top' }] },
        { id: 'item_3', furnitureItem: 'Wardrobe', images: [{ url: largeImageData, description: 'Side' }] },
      ],
    };

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'crmQuotations', 'quote_huge'), largeQuote);
    });

    const trashRes = await moveToTrash({
      actor: ACTORS.admin,
      module: 'crm',
      entityType: 'crm_quotation',
      originalId: 'quote_huge',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    assert.equal(trashRes.snapshotMode, 'chunked');
    assert.ok(trashRes.payloadBytes > TRASH_INLINE_MAX_BYTES);
    assert.ok(trashRes.chunkCount >= 2);

    const parentSnap = await getDoc(doc(adminCtx.firestore, 'recentlyDeleted', trashRes.trashId));
    assert.equal(parentSnap.data()?.payload, undefined);

    const details = await fetchTrashItemDetails(trashRes.trashId, ACTORS.admin, adminCtx.firestore);
    assert.equal(details.chunks.length, trashRes.chunkCount);
    for (const c of details.chunks) {
      assert.ok(c.byteLength <= TRASH_CHUNK_MAX_BYTES);
    }
    assert.deepEqual(details.reconstructedPayload, largeQuote);

    await restoreFromTrash({
      actor: ACTORS.admin,
      trashId: trashRes.trashId,
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    const restoredSnap = await getDoc(doc(adminCtx.firestore, 'crmQuotations', 'quote_huge'));
    assert.deepEqual(restoredSnap.data(), largeQuote);
  });

  it('5. defers CNC Storage deletion and verifies storagePath references before any future purge', async () => {
    const adminCtx = actorContext(ACTORS.admin);

    const jobTrash = await moveToTrash({
      actor: ACTORS.admin,
      module: 'cnc_workshop',
      entityType: 'cnc_job',
      originalId: 'job_own',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    assert.ok(jobTrash.storagePaths.includes('cnc-programs/job_own/main_panel.nc'));
    assert.ok(jobTrash.storagePaths.includes('cnc-programs/job_own/file_own_1/panel_v1.nc'));

    // Storage path still referenced by IN_TRASH record -> must NOT mark safeToDelete
    const refCheckWithTrash = await verifyNoStoragePathReferences(
      ['cnc-programs/job_own/file_own_1/panel_v1.nc', 'cnc-programs/orphan/unused.nc'],
      { firestore: adminCtx.firestore }
    );
    assert.deepEqual(refCheckWithTrash.safeToDelete, ['cnc-programs/orphan/unused.nc']);
    assert.equal(refCheckWithTrash.referencedPaths.length, 1);
    assert.equal(refCheckWithTrash.referencedPaths[0].referencedBy[0].location, 'recentlyDeleted');

    // Excluding that specific trash item frees the unreferenced path
    const refCheckExcludingTrash = await verifyNoStoragePathReferences(
      ['cnc-programs/job_own/file_own_1/panel_v1.nc'],
      { excludeTrashId: jobTrash.trashId, firestore: adminCtx.firestore }
    );
    assert.deepEqual(refCheckExcludingTrash.safeToDelete, ['cnc-programs/job_own/file_own_1/panel_v1.nc']);
  });

  it('6. enforces Phase 1 RBAC on moveToTrash, restoreFromTrash, Trash/Timeline reads, and Owner parity', async () => {
    const carpCtx = actorContext(ACTORS.carpenter);
    const mgrCtx = actorContext(ACTORS.manager);
    const opSwapnilCtx = actorContext(ACTORS.cncOperatorSwapnil);
    const ownerCtx = actorContext(ACTORS.owner);

    // Carpenter & Manager cannot move orders to Trash or read Trash/Timeline
    await assert.rejects(() =>
      moveToTrash({
        actor: ACTORS.carpenter,
        module: 'orders',
        entityType: 'order',
        originalId: 'ord_1',
        firestore: carpCtx.firestore,
        authOverride: carpCtx.authOverride,
      })
    );
    await assert.rejects(() =>
      moveToTrash({
        actor: ACTORS.manager,
        module: 'orders',
        entityType: 'order',
        originalId: 'ord_1',
        firestore: mgrCtx.firestore,
        authOverride: mgrCtx.authOverride,
      })
    );
    // Manager cannot call client-side moveToTrash on crm_quotation (must use trusted server callable)
    await assert.rejects(() =>
      moveToTrash({
        actor: ACTORS.manager,
        module: 'crm',
        entityType: 'crm_quotation',
        originalId: 'quote_small',
        firestore: mgrCtx.firestore,
        authOverride: mgrCtx.authOverride,
      })
    );
    const untouchedQuote = await getDoc(doc(actorContext(ACTORS.admin).firestore, 'crmQuotations', 'quote_small'));
    assert.equal(untouchedQuote.exists(), true);
    await assert.rejects(() =>
      fetchRecentlyDeletedPage({ actor: ACTORS.manager, firestore: mgrCtx.firestore })
    );
    await assert.rejects(() =>
      fetchActivityTimelinePage({ actor: ACTORS.carpenter, firestore: carpCtx.firestore })
    );

    // Operator Swapnil can archive own program file, but denied on Vaibhav's file or cnc_tool
    const ownFileTrash = await moveToTrash({
      actor: ACTORS.cncOperatorSwapnil,
      module: 'cnc_workshop',
      entityType: 'cnc_program_file',
      originalId: 'file_own_1',
      parentId: 'job_own',
      firestore: opSwapnilCtx.firestore,
      authOverride: opSwapnilCtx.authOverride,
    });
    assert.equal(ownFileTrash.originalId, 'file_own_1');

    await assert.rejects(() =>
      moveToTrash({
        actor: ACTORS.cncOperatorSwapnil,
        module: 'cnc_workshop',
        entityType: 'cnc_program_file',
        originalId: 'file_other_1',
        parentId: 'job_other',
        firestore: opSwapnilCtx.firestore,
        authOverride: opSwapnilCtx.authOverride,
      })
    );
    await assert.rejects(() =>
      moveToTrash({
        actor: ACTORS.cncOperatorSwapnil,
        module: 'cnc_workshop',
        entityType: 'cnc_tool',
        originalId: 'tool_1',
        firestore: opSwapnilCtx.firestore,
        authOverride: opSwapnilCtx.authOverride,
      })
    );

    // Verified Owner (stored role='admin' in /users) can inspect dependencies, archive user w/ related, restore, and record ACCESS_DENIED telemetry
    const userDeps = await inspectArchivalDependencies({
      module: 'users',
      entityType: 'user',
      originalId: ACTORS.carpenter.id,
      firestore: ownerCtx.firestore,
    });
    assert.equal(userDeps.relatedRecords.length, 2); // operatorInvites + userAuthMap

    const userTrash = await moveToTrash({
      actor: ACTORS.owner,
      module: 'users',
      entityType: 'user',
      originalId: ACTORS.carpenter.id,
      firestore: ownerCtx.firestore,
      authOverride: ownerCtx.authOverride,
    });
    assert.equal(userTrash.relatedCount, 2);

    const restoredUser = await restoreFromTrash({
      actor: ACTORS.owner,
      trashId: userTrash.trashId,
      firestore: ownerCtx.firestore,
      authOverride: ownerCtx.authOverride,
    });
    assert.equal(restoredUser.restoredRelatedCount, 2);

    const deniedActId = await recordClientTelemetryActivity({
      actor: ACTORS.owner,
      module: 'auth',
      action: 'ACCESS_DENIED',
      entityType: 'tab_access',
      entityId: 'test_tab',
      entityLabel: 'test_tab',
      summary: 'Owner verification of ACCESS_DENIED rule parity',
      firestore: ownerCtx.firestore,
      authOverride: ownerCtx.authOverride,
    });
    assert.ok(deniedActId);
  });

  it('7. supports bounded cursor pagination across Trash & Activity Timeline and separates CLIENT_TELEMETRY vs RULE_BOUND_MUTATION', async () => {
    const adminCtx = actorContext(ACTORS.admin);

    // Create 3 Trash items (tool, quote, order) and telemetry LOGIN + EXPORT events
    await moveToTrash({
      actor: ACTORS.admin,
      module: 'cnc_workshop',
      entityType: 'cnc_tool',
      originalId: 'tool_1',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });
    await moveToTrash({
      actor: ACTORS.admin,
      module: 'crm',
      entityType: 'crm_quotation',
      originalId: 'quote_small',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });
    await moveToTrash({
      actor: ACTORS.admin,
      module: 'orders',
      entityType: 'order',
      originalId: 'ord_1',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    await recordClientTelemetryActivity({
      actor: ACTORS.admin,
      module: 'auth',
      action: 'LOGIN',
      entityType: 'session',
      entityId: ACTORS.admin.id,
      entityLabel: ACTORS.admin.name,
      summary: 'Admin signed in',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    await recordClientTelemetryActivity({
      actor: ACTORS.admin,
      module: 'orders',
      action: 'EXPORT',
      entityType: 'report',
      entityId: 'orders_csv',
      entityLabel: 'Orders CSV',
      summary: 'Exported orders CSV',
      firestore: adminCtx.firestore,
      authOverride: adminCtx.authOverride,
    });

    // Paginate Trash with pageSize=2
    const trashP1 = await fetchRecentlyDeletedPage({
      actor: ACTORS.admin,
      pageSize: 2,
      firestore: adminCtx.firestore,
    });
    assert.equal(trashP1.items.length, 2);
    assert.equal(trashP1.hasMore, true);
    assert.ok(trashP1.nextCursor);

    const trashP2 = await fetchRecentlyDeletedPage({
      actor: ACTORS.admin,
      pageSize: 2,
      cursor: trashP1.nextCursor,
      firestore: adminCtx.firestore,
    });
    assert.equal(trashP2.items.length, 1);
    assert.equal(trashP2.hasMore, false);

    // Ensure no duplicate IDs across pages
    const trashIds = new Set([...trashP1.items, ...trashP2.items].map((i) => i.id));
    assert.equal(trashIds.size, 3);

    // Paginate Activity Timeline with pageSize=2
    const actP1 = await fetchActivityTimelinePage({
      actor: ACTORS.admin,
      pageSize: 2,
      firestore: adminCtx.firestore,
    });
    assert.equal(actP1.items.length, 2);
    assert.equal(actP1.hasMore, true);

    const actP2 = await fetchActivityTimelinePage({
      actor: ACTORS.admin,
      pageSize: 2,
      cursor: actP1.nextCursor,
      firestore: adminCtx.firestore,
    });
    assert.equal(actP2.items.length, 2);
    assert.equal(actP2.hasMore, true);

    const actP3 = await fetchActivityTimelinePage({
      actor: ACTORS.admin,
      pageSize: 2,
      cursor: actP2.nextCursor,
      firestore: adminCtx.firestore,
    });
    assert.equal(actP3.items.length, 1);
    assert.equal(actP3.hasMore, false);

    const allEvents = [...actP1.items, ...actP2.items, ...actP3.items];
    assert.equal(new Set(allEvents.map((e) => e.id)).size, 5);
    assert.ok(allEvents.every((e) => e.source === 'web_client'));
    assert.ok(allEvents.every((e) => e.verificationStatus !== 'SERVER_VERIFIED'));
    assert.equal(allEvents.filter((e) => e.verificationStatus === 'RULE_BOUND_MUTATION').length, 3);
    assert.equal(allEvents.filter((e) => e.verificationStatus === 'CLIENT_TELEMETRY').length, 2);

    // Confirm raw Firestore collection has 5 docs total
    const rawActSnap = await getDocs(collection(adminCtx.firestore, 'activityTimeline'));
    assert.equal(rawActSnap.size, 5);
  });
});
