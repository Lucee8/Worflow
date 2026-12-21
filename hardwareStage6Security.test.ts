/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HARDWARE_PERMISSION_KEYS,
  executeGetHardwareDashboardProjection,
  executeGetHardwareLinkedUsersDirectory,
  executeUpsertHardwareUserPermissions,
  executeFlagLinkedHardwareJobsForOrderEvent,
  type HardwareServerDeps,
  type HardwareServerFirestoreLike,
  type HardwareDocSnapshot,
  type HardwareDocRef,
  type HardwareCollectionRef,
  type HardwareQueryRef,
} from './functions/lib/hardwareServerOps.js';
import { ALL_HARDWARE_PERMISSION_KEYS } from './src/components/hardwarePermissions.js';

// ============================================================================
// Self-Contained Server Firestore Mock for Cloud Function Handler Verification
// ============================================================================

const SERVER_TS_MARKER = { __serverTimestamp: true, iso: '2026-12-13T10:30:00.000Z' };

class InMemoryServerFirestore implements HardwareServerFirestoreLike {
  private readonly store = new Map<string, Record<string, unknown>>();

  setRaw(docPath: string, data: Record<string, unknown>): void {
    this.store.set(docPath, structuredClone(data));
  }

  getRaw(docPath: string): Record<string, unknown> | undefined {
    const found = this.store.get(docPath);
    return found ? structuredClone(found) : undefined;
  }

  listRaw(collectionPath: string): Array<{ id: string; data: Record<string, unknown> }> {
    const prefix = `${collectionPath}/`;
    const results: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const [p, v] of this.store.entries()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (rest.includes('/')) continue;
      results.push({ id: rest, data: structuredClone(v) });
    }
    return results;
  }

  doc(docPath: string): HardwareDocRef {
    const parts = docPath.split('/');
    const id = parts[parts.length - 1] || '';
    const get = async (): Promise<HardwareDocSnapshot> => {
      const data = this.store.get(docPath);
      return {
        id,
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
      };
    };
    return { id, path: docPath, get };
  }

  collection(colPath: string): HardwareCollectionRef {
    const buildQuery = (
      filters: Array<{ field: string; op: '==' | '!='; value: unknown }> = [],
      order?: { field: string; dir: 'asc' | 'desc' },
      lim?: number
    ): HardwareQueryRef => {
      return {
        where: (field, op, value) => buildQuery([...filters, { field, op, value }], order, lim),
        orderBy: (field, dir: 'asc' | 'desc' = 'asc') => buildQuery(filters, { field, dir }, lim),
        limit: (count) => buildQuery(filters, order, count),
        get: async () => {
          let rows = this.listRaw(colPath);
          for (const f of filters) {
            rows = rows.filter((r) => {
              const v = r.data[f.field];
              return f.op === '==' ? v === f.value : v !== f.value;
            });
          }
          if (order) {
            rows.sort((a, b) => {
              const av = a.data[order.field];
              const bv = b.data[order.field];
              const cmp = String(av ?? '').localeCompare(String(bv ?? ''));
              return order.dir === 'desc' ? -cmp : cmp;
            });
          }
          if (typeof lim === 'number') {
            rows = rows.slice(0, lim);
          }
          return {
            docs: rows.map((r) => ({
              id: r.id,
              exists: true,
              data: () => structuredClone(r.data),
            })),
          };
        },
      };
    };

    return {
      ...buildQuery(),
      doc: (id: string) => this.doc(`${colPath}/${id}`),
    };
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: HardwareDocRef) => Promise<HardwareDocSnapshot>;
      set: (ref: HardwareDocRef, data: Record<string, unknown>) => void;
    }) => Promise<T>
  ): Promise<T> {
    const staged = new Map<string, Record<string, unknown>>();
    const tx = {
      get: async (ref: HardwareDocRef) => ref.get(),
      set: (ref: HardwareDocRef, data: Record<string, unknown>) => {
        staged.set(ref.path, structuredClone(data));
      },
    };
    const res = await fn(tx);
    for (const [k, v] of staged.entries()) {
      this.store.set(k, v);
    }
    return res;
  }
}

function makePerms(enabled: ReadonlyArray<string>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const k of HARDWARE_PERMISSION_KEYS) {
    out[k] = enabled.includes(k);
  }
  return out;
}

describe('Hardware V2 & MRP Stage 6 — Server Projections, Directory PII Stripping & RBAC Parity', () => {
  let db: InMemoryServerFirestore;
  let deps: HardwareServerDeps;
  const fixedNowMs = Date.parse('2026-12-13T10:00:00.000Z'); // IST 2026-12-13

  beforeEach(() => {
    db = new InMemoryServerFirestore();
    deps = {
      db,
      serverTimestamp: () => SERVER_TS_MARKER,
      nowMs: () => fixedNowMs,
    };

    // Bootstrap owner (stored role=admin in /users)
    db.setRaw('users/user_lucee_gmail', {
      id: 'user_lucee_gmail',
      auth_uid: 'uid_owner',
      name: 'Lucee Administrator',
      email: 'luceecode@gmail.com',
      phone: '9999999999',
      role: 'admin',
      initials: 'LA',
      status: 'ACTIVE',
      is_active: true,
      password_configured: true,
    });
    db.setRaw('userAuthMap/uid_owner', {
      auth_uid: 'uid_owner',
      userId: 'user_lucee_gmail',
      email: 'luceecode@gmail.com',
      name: 'Lucee Administrator',
      role: 'admin',
      status: 'ACTIVE',
    });

    // Dedicated super_admin
    db.setRaw('users/user_super', {
      id: 'user_super',
      auth_uid: 'uid_super',
      name: 'Super Root',
      email: 'super@bhises.com',
      phone: '9888888888',
      role: 'super_admin',
      initials: 'SR',
      status: 'ACTIVE',
      is_active: true,
    });
    db.setRaw('userAuthMap/uid_super', {
      auth_uid: 'uid_super',
      userId: 'user_super',
      email: 'super@bhises.com',
      role: 'super_admin',
      status: 'ACTIVE',
    });

    // Dashboard-only viewer
    db.setRaw('users/user_dash', {
      id: 'user_dash',
      auth_uid: 'uid_dash',
      name: 'Dash Viewer',
      email: 'dash@bhises.com',
      phone: '9777777777',
      role: 'polish_person',
      initials: 'DV',
      status: 'ACTIVE',
      is_active: true,
    });
    db.setRaw('userAuthMap/uid_dash', {
      auth_uid: 'uid_dash',
      userId: 'user_dash',
      email: 'dash@bhises.com',
      role: 'polish_person',
      status: 'ACTIVE',
    });
    db.setRaw('mrp_hardware_permissions/user_dash', {
      id: 'user_dash',
      user_id: 'user_dash',
      status: 'ACTIVE',
      preset: 'custom',
      permissions: makePerms(['dashboard.view']),
      version: 1,
    });

    // Delegated permissions.manage manager (scoped subset)
    db.setRaw('users/user_mgr', {
      id: 'user_mgr',
      auth_uid: 'uid_mgr',
      name: 'Yogesh Manager',
      email: 'yogesh@bhises.com',
      phone: '9666666666',
      role: 'manager',
      initials: 'YM',
      status: 'ACTIVE',
      is_active: true,
    });
    db.setRaw('userAuthMap/uid_mgr', {
      auth_uid: 'uid_mgr',
      userId: 'user_mgr',
      email: 'yogesh@bhises.com',
      role: 'manager',
      status: 'ACTIVE',
    });
    db.setRaw('mrp_hardware_permissions/user_mgr', {
      id: 'user_mgr',
      user_id: 'user_mgr',
      status: 'ACTIVE',
      preset: 'custom',
      permissions: makePerms([
        'permissions.manage',
        'dashboard.view',
        'items.view',
        'jobs.view',
        'issues.view',
      ]),
      version: 1,
    });

    // Target active staff & inactive staff
    db.setRaw('users/user_target', {
      id: 'user_target',
      auth_uid: 'uid_target',
      name: 'Swapnil Staff',
      email: 'swapnil@bhises.com',
      phone: '9555555555',
      role: 'cnc_workshop',
      initials: 'SS',
      status: 'ACTIVE',
      is_active: true,
      hourly_rate: 450,
    });
    db.setRaw('userAuthMap/uid_target', {
      auth_uid: 'uid_target',
      userId: 'user_target',
      email: 'swapnil@bhises.com',
      role: 'cnc_workshop',
      status: 'ACTIVE',
    });

    db.setRaw('users/user_inactive', {
      id: 'user_inactive',
      auth_uid: 'uid_inactive',
      name: 'Suspended Staff',
      email: 'inactive@bhises.com',
      role: 'carpenter',
      initials: 'IS',
      status: 'SUSPENDED',
      is_active: false,
    });

    // Carpenter without Hardware caps or manager role
    db.setRaw('users/user_carp', {
      id: 'user_carp',
      auth_uid: 'uid_carp',
      name: 'Dinesh Carpenter',
      email: 'carp@bhises.com',
      role: 'carpenter',
      initials: 'DC',
      status: 'ACTIVE',
      is_active: true,
    });
    db.setRaw('userAuthMap/uid_carp', {
      auth_uid: 'uid_carp',
      userId: 'user_carp',
      email: 'carp@bhises.com',
      role: 'carpenter',
      status: 'ACTIVE',
    });

    // Hardware inventory, jobs, and today's IST ledger entries (2026-12-13)
    db.setRaw('mrp_hardware/hw_1', {
      id: 'hw_1',
      name: 'Soft Close Hinge',
      category: 'Hinges',
      item_code: 'HNG-01',
      item_code_normalized: 'HNG-01',
      unit: 'set',
      low_threshold: 5,
      available_stock: 15,
      stock_value: 3000,
      avg_unit_cost: 200,
      latest_unit_cost: 210,
      first_purchase_rate: 180,
      previous_purchase_rate: 195,
      purchase_count: 3,
      is_archived: false,
    });

    db.setRaw('mrp_hardware_jobs/hwjob_ord_100', {
      id: 'hwjob_ord_100',
      job_number: 'J-010',
      order_id: 'ord_100',
      order_doc_id: 'ord_doc_100',
      article_no: 'ART-100',
      customer_name: 'Client One',
      product_name: 'Teak Wardrobe',
      quantity_units: 1,
      selling_price: 85000,
      selling_price_source: 'order_total_amount',
      issued_qty_total: 4,
      returned_qty_total: 0,
      net_qty_total: 4,
      issued_cost_total: 800,
      returned_cost_total: 0,
      net_hardware_cost: 800,
      status: 'Active',
      review_required: false,
    });

    db.setRaw('mrp_hardware_ledger/tx_p1', {
      id: 'tx_p1',
      item_id: 'hw_1',
      item_name: 'Soft Close Hinge',
      tx_type: 'PURCHASE',
      ledger_sequence: 1,
      transaction_date: '2026-12-13',
      quantity: 10,
      signed_quantity: 10,
      unit_cost: 210,
      total_cost_excl_gst: 2100,
      gst_amount: 378,
      created_at: '2026-12-13T08:00:00.000Z',
    });

    db.setRaw('mrp_hardware_ledger/tx_p2_rev_target', {
      id: 'tx_p2_rev_target',
      item_id: 'hw_1',
      item_name: 'Soft Close Hinge',
      tx_type: 'PURCHASE',
      ledger_sequence: 2,
      transaction_date: '2026-12-13',
      quantity: 5,
      signed_quantity: 5,
      unit_cost: 210,
      total_cost_excl_gst: 1050,
      gst_amount: 189,
      created_at: '2026-12-13T08:15:00.000Z',
    });

    db.setRaw('mrp_hardware_ledger/tx_rev_p2', {
      id: 'tx_rev_p2',
      item_id: 'hw_1',
      item_name: 'Soft Close Hinge',
      tx_type: 'REVERSAL',
      reversed_tx_id: 'tx_p2_rev_target',
      reversed_tx_type: 'PURCHASE',
      ledger_sequence: 3,
      transaction_date: '2026-12-13',
      quantity: 5,
      signed_quantity: -5,
      unit_cost: 210,
      total_cost_excl_gst: 1050,
      created_at: '2026-12-13T08:20:00.000Z',
    });

    db.setRaw('mrp_hardware_ledger/tx_i1', {
      id: 'tx_i1',
      item_id: 'hw_1',
      item_name: 'Soft Close Hinge',
      tx_type: 'ISSUE',
      ledger_sequence: 4,
      transaction_date: '2026-12-13',
      quantity: 4,
      signed_quantity: -4,
      unit_cost: 200,
      total_cost_excl_gst: 800,
      job_id: 'hwjob_ord_100',
      created_at: '2026-12-13T09:00:00.000Z',
    });
  });

  it('keeps 28 HardwarePermissionKeys identical across client, server, and firestore.rules', () => {
    assert.equal(ALL_HARDWARE_PERMISSION_KEYS.length, 28);
    assert.deepEqual([...HARDWARE_PERMISSION_KEYS], [...ALL_HARDWARE_PERMISSION_KEYS]);

    const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
      assert.ok(
        rulesText.includes(`'${key}'`),
        `Expected firestore.rules to enforce capability key "${key}"`
      );
    }
  });

  it('masks all financial fields and price trends for dashboard.view-only users while revealing operational metrics and item_unit', async () => {
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          { uid: 'uid_carp', token: { email: 'carp@bhises.com', email_verified: true } },
          deps
        ),
      /dashboard\.view/
    );

    const dashOnly = await executeGetHardwareDashboardProjection(
      { uid: 'uid_dash', token: { email: 'dash@bhises.com', email_verified: true } },
      deps
    );
    assert.equal(dashOnly.canViewFinancials, false);
    assert.equal(dashOnly.canViewPriceTrends, false);
    assert.equal(dashOnly.totalActiveItems, 1);
    assert.equal(dashOnly.totalStockUnits, 15);
    assert.equal(dashOnly.todayPurchasesCount, 1); // tx_p2 excluded by tx_rev_p2
    assert.equal(dashOnly.totalInventoryValue, null);
    assert.equal(dashOnly.todayPurchasesTaxable, null);
    assert.equal(dashOnly.todayPurchasesGst, null);
    assert.equal(dashOnly.todayIssuesCost, null);
    assert.deepEqual(dashOnly.priceTrendHighlights, []);
    assert.equal(dashOnly.recentMovements[0].item_unit, 'set');
    assert.equal(dashOnly.recentMovements[0].unit_cost, null);
    assert.equal(dashOnly.recentMovements[0].total_cost_excl_gst, null);
    assert.equal(dashOnly.pendingJobs[0].net_hardware_cost, null);

    // Manager with dashboard.view + jobs.view gets job cost but still no inventory valuation or price trends
    const mgrProj = await executeGetHardwareDashboardProjection(
      { uid: 'uid_mgr', token: { email: 'yogesh@bhises.com', email_verified: true } },
      deps
    );
    assert.equal(mgrProj.canViewFinancials, false);
    assert.equal(mgrProj.pendingJobs[0].net_hardware_cost, 800);
    assert.equal(mgrProj.totalInventoryValue, null);

    // Super Admin receives full financials and price trends
    const ownerProj = await executeGetHardwareDashboardProjection(
      { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
      deps
    );
    assert.equal(ownerProj.canViewFinancials, true);
    assert.equal(ownerProj.canViewPriceTrends, true);
    assert.equal(ownerProj.totalInventoryValue, 3000);
    assert.equal(ownerProj.todayPurchasesTaxable, 2100);
    assert.equal(ownerProj.todayPurchasesGst, 378);
    assert.equal(ownerProj.todayIssuesCost, 800);
    assert.equal(ownerProj.priceTrendHighlights.length, 1);
  });

  it('strips PII from linked users directory projection and protects owner/super_admin flags', async () => {
    await assert.rejects(
      () =>
        executeGetHardwareLinkedUsersDirectory(
          { uid: 'uid_dash', token: { email: 'dash@bhises.com', email_verified: true } },
          deps
        ),
      /permissions\.manage/
    );

    const res = await executeGetHardwareLinkedUsersDirectory(
      { uid: 'uid_mgr', token: { email: 'yogesh@bhises.com', email_verified: true } },
      deps
    );
    assert.ok(res.users.length >= 5);
    for (const u of res.users) {
      const keys = Object.keys(u).sort();
      assert.deepEqual(keys, [
        'id',
        'initials',
        'is_active',
        'is_super_admin_protected',
        'name',
        'status',
      ]);
      assert.equal((u as unknown as Record<string, unknown>).email, undefined);
      assert.equal((u as unknown as Record<string, unknown>).phone, undefined);
      assert.equal((u as unknown as Record<string, unknown>).auth_uid, undefined);
      assert.equal((u as unknown as Record<string, unknown>).hourly_rate, undefined);
    }

    const ownerProj = res.users.find((u) => u.id === 'user_lucee_gmail');
    const superProj = res.users.find((u) => u.id === 'user_super');
    const normalProj = res.users.find((u) => u.id === 'user_target');
    assert.equal(ownerProj?.is_super_admin_protected, true);
    assert.equal(superProj?.is_super_admin_protected, true);
    assert.equal(normalProj?.is_super_admin_protected, false);
  });

  it('enforces server permission upsert rules, CREATE/UPDATE activity proofs, 8-field auditLogs, and delegation bounds', async () => {
    const mgrAuth = { uid: 'uid_mgr', token: { email: 'yogesh@bhises.com', email_verified: true } };
    const superAuth = { uid: 'uid_super', token: { email: 'super@bhises.com', email_verified: true } };

    // 1. First permission assignment creates v1 with activityTimeline CREATE + SERVER_VERIFIED
    const createRes = await executeUpsertHardwareUserPermissions(
      mgrAuth,
      {
        target_user_id: 'user_target',
        permissions: makePerms(['dashboard.view', 'items.view']),
        reason: 'Assign floor dashboard and items view',
      },
      deps
    );
    assert.equal(createRes.profile.version, 1);
    assert.equal(createRes.log.version_before, 0);
    assert.equal(createRes.log.version_after, 1);

    const actsAfterCreate = db.listRaw('activityTimeline');
    assert.equal(actsAfterCreate.length, 1);
    assert.equal(actsAfterCreate[0].data.action, 'CREATE');
    assert.equal(actsAfterCreate[0].data.verificationStatus, 'SERVER_VERIFIED');
    assert.equal(actsAfterCreate[0].data.source, 'server_trusted');

    const audits = db.listRaw('auditLogs');
    assert.equal(audits.length, 1);
    assert.deepEqual(Object.keys(audits[0].data).sort(), [
      'details',
      'event_type',
      'id',
      'target_resource',
      'timestamp',
      'user_email',
      'user_id',
      'user_role',
    ]);

    // 2. Subsequent permission edit increments version to 2 with activityTimeline UPDATE
    const updateRes = await executeUpsertHardwareUserPermissions(
      mgrAuth,
      {
        target_user_id: 'user_target',
        permissions: makePerms(['dashboard.view', 'items.view', 'jobs.view']),
        reason: 'Enable job cost visibility',
      },
      deps
    );
    assert.equal(updateRes.profile.version, 2);
    const actsAfterUpdate = db.listRaw('activityTimeline');
    assert.equal(actsAfterUpdate.length, 2);
    assert.ok(actsAfterUpdate.some((a) => a.data.action === 'UPDATE'));

    // 3. Rejects self-mutation, permissions.manage delegation, out-of-scope grants, inactive grants, and Super Admin targets
    await assert.rejects(
      () =>
        executeUpsertHardwareUserPermissions(
          mgrAuth,
          {
            target_user_id: 'user_mgr',
            permissions: makePerms(['dashboard.view']),
            reason: 'Self edit attempt',
          },
          deps
        ),
      /SELF_PERMISSION_MUTATION_FORBIDDEN/
    );

    await assert.rejects(
      () =>
        executeUpsertHardwareUserPermissions(
          mgrAuth,
          {
            target_user_id: 'user_target',
            permissions: makePerms(['dashboard.view', 'permissions.manage']),
            reason: 'Escalate permissions.manage',
          },
          deps
        ),
      /DELEGATION_FORBIDDEN/
    );

    await assert.rejects(
      () =>
        executeUpsertHardwareUserPermissions(
          mgrAuth,
          {
            target_user_id: 'user_target',
            permissions: makePerms(['dashboard.view', 'reversals.execute']),
            reason: 'Out of scope grant',
          },
          deps
        ),
      /DELEGATION_SCOPE_EXCEEDED/
    );

    await assert.rejects(
      () =>
        executeUpsertHardwareUserPermissions(
          mgrAuth,
          {
            target_user_id: 'user_inactive',
            permissions: makePerms(['dashboard.view']),
            reason: 'Inactive user grant',
          },
          deps
        ),
      /TARGET_USER_INACTIVE/
    );

    await assert.rejects(
      () =>
        executeUpsertHardwareUserPermissions(
          superAuth,
          {
            target_user_id: 'user_lucee_gmail',
            permissions: makePerms([]),
            reason: 'Modify bootstrap owner',
          },
          deps
        ),
      /SUPER_ADMIN_IMMUTABLE/
    );
  });

  it('flags linked Hardware jobs for manager order edits/deletes without mutating financial or status snapshots', async () => {
    await assert.rejects(
      () =>
        executeFlagLinkedHardwareJobsForOrderEvent(
          { uid: 'uid_carp', token: { email: 'carp@bhises.com', email_verified: true } },
          { orderId: 'ord_100', reason: 'Carp should not flag' },
          deps
        ),
      /manager, admin, or super_admin/
    );

    const res1 = await executeFlagLinkedHardwareJobsForOrderEvent(
      { uid: 'uid_mgr', token: { email: 'yogesh@bhises.com', email_verified: true } },
      { orderId: 'ord_100', reason: 'Order quantity changed from 1 to 2' },
      deps
    );
    assert.deepEqual(res1.flaggedJobIds, ['hwjob_ord_100']);

    const res2 = await executeFlagLinkedHardwareJobsForOrderEvent(
      { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
      { orderId: 'ord_doc_100', reason: 'Order moved to Trash' },
      deps
    );
    assert.deepEqual(res2.flaggedJobIds, ['hwjob_ord_100']);

    const jobAfter = db.getRaw('mrp_hardware_jobs/hwjob_ord_100');
    assert.equal(jobAfter?.review_required, true);
    assert.equal(
      jobAfter?.review_reason,
      'Order quantity changed from 1 to 2 | Order moved to Trash'
    );
    assert.equal(jobAfter?.selling_price, 85000);
    assert.equal(jobAfter?.net_hardware_cost, 800);
    assert.equal(jobAfter?.status, 'Active');
    assert.equal(jobAfter?.updated_by, 'user_lucee_gmail');
  });

  it('elevates legacy Owner (user_lucee_gmail, role=admin) on valid bound UID+Password sessions while rejecting forged/unbound claims, ordinary admins, and preserving Google Super Admin', async () => {
    // Seed an ordinary standard admin (non-owner)
    db.setRaw('users/user_std_admin', {
      id: 'user_std_admin',
      auth_uid: 'uid_std_admin',
      name: 'Standard Admin',
      email: 'stdadmin@bhises.com',
      role: 'admin',
      initials: 'SA',
      status: 'ACTIVE',
      is_active: true,
    });
    db.setRaw('userAuthMap/uid_std_admin', {
      auth_uid: 'uid_std_admin',
      userId: 'user_std_admin',
      email: 'stdadmin@bhises.com',
      role: 'admin',
      status: 'ACTIVE',
    });

    // 1. Valid, identity-bound legacy Owner UID+Password session (email_verified=false, stored role=admin)
    const ownerUidPwdAuth = {
      uid: 'uid_owner',
      token: {
        email: 'luceecode@gmail.com',
        email_verified: false,
        authMethod: 'uid_password',
        bhisezStaff: true,
        staffActive: true,
        staffRole: 'admin',
        staffUserId: 'user_lucee_gmail',
      },
    };
    const ownerPwdProj = await executeGetHardwareDashboardProjection(ownerUidPwdAuth, deps);
    assert.equal(ownerPwdProj.canViewFinancials, true);
    assert.equal(ownerPwdProj.canViewPriceTrends, true);

    const ownerPwdGrant = await executeUpsertHardwareUserPermissions(
      ownerUidPwdAuth,
      {
        target_user_id: 'user_target',
        permissions: makePerms(['dashboard.view', 'permissions.manage']),
        reason: 'Owner UID+Password Super Admin grant',
      },
      deps
    );
    assert.equal(ownerPwdGrant.profile.status, 'ACTIVE');
    assert.equal(
      (ownerPwdGrant.profile.permissions as Record<string, boolean>)['permissions.manage'],
      true
    );

    // 2. Forged / unbound / partial / inactive Owner claims MUST be rejected
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          {
            uid: 'uid_attacker',
            token: {
              email: 'luceecode@gmail.com',
              email_verified: false,
              authMethod: 'uid_password',
              bhisezStaff: true,
              staffActive: true,
              staffRole: 'admin',
              staffUserId: 'user_lucee_gmail',
            },
          },
          deps
        ),
      /not registered in \/userAuthMap/i
    );

    // Missing bhisezStaff=true or wrong staffUserId on actual Owner UID
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          {
            uid: 'uid_owner',
            token: {
              email: 'luceecode@gmail.com',
              email_verified: false,
              authMethod: 'uid_password',
              bhisezStaff: false,
              staffActive: true,
              staffUserId: 'user_lucee_gmail',
            },
          },
          deps
        ),
      /dashboard\.view/i
    );
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          {
            uid: 'uid_owner',
            token: {
              email: 'luceecode@gmail.com',
              email_verified: false,
              authMethod: 'uid_password',
              bhisezStaff: true,
              staffActive: true,
              staffUserId: 'user_other_id',
            },
          },
          deps
        ),
      /dashboard\.view/i
    );

    // Unverified email without uid_password claims
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          {
            uid: 'uid_owner',
            token: {
              email: 'luceecode@gmail.com',
              email_verified: false,
            },
          },
          deps
        ),
      /dashboard\.view/i
    );

    // Revoked / inactive staffActive=false Owner UID+Password session
    await assert.rejects(
      () =>
        executeGetHardwareDashboardProjection(
          {
            uid: 'uid_owner',
            token: {
              email: 'luceecode@gmail.com',
              email_verified: false,
              authMethod: 'uid_password',
              bhisezStaff: true,
              staffActive: false,
              staffUserId: 'user_lucee_gmail',
            },
          },
          deps
        ),
      /inactive/i
    );

    // Unbound users/user_lucee_gmail (missing auth_uid) MUST NOT elevate via uid_password
    const origOwner = db.getRaw('users/user_lucee_gmail')!;
    db.setRaw('users/user_lucee_gmail', { ...origOwner, auth_uid: '' });
    await assert.rejects(
      () => executeGetHardwareDashboardProjection(ownerUidPwdAuth, deps),
      /dashboard\.view/i
    );
    db.setRaw('users/user_lucee_gmail', origOwner);

    // 3. Ordinary Admin (Google & UID+Password) CANNOT access Super Admin-only Hardware operations
    for (const stdAdminAuth of [
      { uid: 'uid_std_admin', token: { email: 'stdadmin@bhises.com', email_verified: true } },
      {
        uid: 'uid_std_admin',
        token: {
          email: 'stdadmin@bhises.com',
          email_verified: false,
          authMethod: 'uid_password',
          bhisezStaff: true,
          staffActive: true,
          staffRole: 'admin',
          staffUserId: 'user_std_admin',
        },
      },
    ]) {
      await assert.rejects(
        () => executeGetHardwareDashboardProjection(stdAdminAuth, deps),
        /dashboard\.view/i
      );
      await assert.rejects(
        () =>
          executeUpsertHardwareUserPermissions(
            stdAdminAuth,
            {
              target_user_id: 'user_target',
              permissions: makePerms(['dashboard.view', 'permissions.manage']),
              reason: 'Ordinary admin privilege escalation attempt',
            },
            deps
          ),
        /permissions\.manage/i
      );
    }

    // 4. Existing verified Google Super Admin / Owner & dedicated super_admin remain functional
    const googleOwnerProj = await executeGetHardwareDashboardProjection(
      { uid: 'uid_owner', token: { email: 'luceecode@gmail.com', email_verified: true } },
      deps
    );
    assert.equal(googleOwnerProj.canViewFinancials, true);
    const googleSuperProj = await executeGetHardwareDashboardProjection(
      { uid: 'uid_super', token: { email: 'super@bhises.com', email_verified: true } },
      deps
    );
    assert.equal(googleSuperProj.canViewFinancials, true);
  });
});
