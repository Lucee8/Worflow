/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { initializeApp, deleteApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { FieldValue, getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { OWNER_ACCOUNT_EMAIL, type CallableAuthContext } from './softDeleteCRMQuotation.js';
import { verifyPasswordScrypt } from './passwordCredentials.js';
import {
  executeCreateStaffAccount,
  executeDeactivateStaffAccount,
  executeDeleteStaffAccount,
  executeReactivateStaffAccount,
  executeRevokeStaffSessions,
  executeUpdateStaffAccount,
  type StaffAccountLifecycleExtendedDeps,
} from './staffAccountOps.js';
import {
  OWNER_USER_ID,
  ServerStaffAccountError,
  type StaffAccountAuthAdminLike,
  type StaffAccountFirestoreLike,
} from './staffAccountTypes.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-orderflow-phase2';

function assertEmulatorEnv(): void {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error(
      'SAFETY GUARD: staffAccountOps.test.ts must run against the Firebase Emulator Suite only. ' +
        'Set FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST (via `firebase emulators:exec --only firestore,auth`).'
    );
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

let app: App;
let db: Firestore;
let auth: Auth;

function makeDeps(overrides?: {
  auth?: Partial<StaffAccountAuthAdminLike>;
  nowMs?: () => number;
}): StaffAccountLifecycleExtendedDeps {
  const baseAuth = auth as unknown as StaffAccountAuthAdminLike;
  const wrappedAuth: StaffAccountAuthAdminLike = overrides?.auth
    ? {
        getUserByEmail: (email) =>
          overrides.auth?.getUserByEmail
            ? overrides.auth.getUserByEmail(email)
            : baseAuth.getUserByEmail(email),
        getUser: (uid) =>
          overrides.auth?.getUser ? overrides.auth.getUser(uid) : baseAuth.getUser(uid),
        updateUser: (uid, props) =>
          overrides.auth?.updateUser
            ? overrides.auth.updateUser(uid, props)
            : baseAuth.updateUser(uid, props),
        createUser: (props) =>
          overrides.auth?.createUser ? overrides.auth.createUser(props) : baseAuth.createUser(props),
        setCustomUserClaims: (uid, claims) =>
          overrides.auth?.setCustomUserClaims
            ? overrides.auth.setCustomUserClaims(uid, claims)
            : baseAuth.setCustomUserClaims
            ? baseAuth.setCustomUserClaims(uid, claims)
            : Promise.resolve(),
        revokeRefreshTokens: (uid) =>
          overrides.auth?.revokeRefreshTokens
            ? overrides.auth.revokeRefreshTokens(uid)
            : baseAuth.revokeRefreshTokens
            ? baseAuth.revokeRefreshTokens(uid)
            : Promise.resolve(),
        deleteUser: (uid) =>
          overrides.auth?.deleteUser
            ? overrides.auth.deleteUser(uid)
            : baseAuth.deleteUser
            ? baseAuth.deleteUser(uid)
            : Promise.resolve(),
      }
    : baseAuth;

  return {
    db: db as unknown as StaffAccountFirestoreLike,
    auth: wrappedAuth,
    serverTimestamp: () => FieldValue.serverTimestamp(),
    fromMillis: (ms: number) => Timestamp.fromMillis(ms),
    deleteField: () => FieldValue.delete(),
    ...(overrides?.nowMs ? { nowMs: overrides.nowMs } : {}),
  };
}

async function clearEmulatorData(): Promise<void> {
  const fsHost = process.env.FIRESTORE_EMULATOR_HOST!;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!;

  const fsRes = await fetch(
    `http://${fsHost}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  assert.ok(fsRes.ok, `Failed clearing Firestore emulator: ${fsRes.status}`);

  const authRes = await fetch(
    `http://${authHost}/emulator/v1/projects/${PROJECT_ID}/accounts`,
    { method: 'DELETE' }
  );
  assert.ok(authRes.ok, `Failed clearing Auth emulator: ${authRes.status}`);
}

interface SeededActor {
  userId: string;
  uid: string;
  email: string;
  role: string;
  ctx: CallableAuthContext;
}

async function seedActor(params: {
  userId: string;
  email: string;
  name: string;
  role: string;
  initials: string;
  loginId?: string;
  status?: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'LOCKED';
  emailVerified?: boolean;
}): Promise<SeededActor> {
  const status = params.status ?? 'ACTIVE';
  const authRecord = await auth.createUser({
    email: params.email,
    emailVerified: params.emailVerified ?? true,
    displayName: params.name,
    disabled: status !== 'ACTIVE',
  });
  await auth.setCustomUserClaims(authRecord.uid, {
    bhisezStaff: true,
    staffActive: status === 'ACTIVE',
    staffRole: params.role,
    staffUserId: params.userId,
    authMethod: 'uid_password',
  });

  const nowIso = new Date().toISOString();
  await db.doc(`users/${params.userId}`).set({
    id: params.userId,
    auth_uid: authRecord.uid,
    name: params.name,
    email: params.email.toLowerCase(),
    ...(params.loginId
      ? { login_id: params.loginId, login_id_normalized: params.loginId.toLowerCase() }
      : {}),
    role: params.role,
    initials: params.initials,
    status,
    is_active: status === 'ACTIVE',
    password_configured: true,
    activation_status: 'ACTIVE',
    google_linked: false,
    created_at: nowIso,
  });

  await db.doc(`userAuthMap/${authRecord.uid}`).set({
    auth_uid: authRecord.uid,
    userId: params.userId,
    email: params.email.toLowerCase(),
    ...(params.loginId ? { login_id: params.loginId.toLowerCase() } : {}),
    name: params.name,
    role: params.role,
    status,
    updated_at: nowIso,
  });

  if (params.loginId) {
    const hash = sha256(params.loginId.toLowerCase());
    await db.doc(`userLoginIds/${hash}`).set({
      login_id_hash: hash,
      login_id_normalized: params.loginId.toLowerCase(),
      userId: params.userId,
      auth_uid: authRecord.uid,
      updated_at: nowIso,
    });
  }

  return {
    userId: params.userId,
    uid: authRecord.uid,
    email: params.email.toLowerCase(),
    role: params.role,
    ctx: {
      uid: authRecord.uid,
      token: {
        email: params.email.toLowerCase(),
        email_verified: params.emailVerified ?? true,
        bhisezStaff: true,
        staffActive: status === 'ACTIVE',
        staffRole: params.role,
        staffUserId: params.userId,
      },
    },
  };
}

let superAdmin: SeededActor;
let standardAdmin: SeededActor;
let ownerActor: SeededActor;
let carpenterActor: SeededActor;

before(async () => {
  assertEmulatorEnv();
  app = initializeApp({ projectId: PROJECT_ID }, `staff-lifecycle-test-${Date.now()}`);
  db = getFirestore(app);
  auth = getAuth(app);
});

after(async () => {
  if (app) {
    await deleteApp(app);
  }
});

beforeEach(async () => {
  await clearEmulatorData();
  ownerActor = await seedActor({
    userId: OWNER_USER_ID,
    email: OWNER_ACCOUNT_EMAIL,
    name: 'Workshop Owner',
    role: 'admin', // Legacy stored role elevated by verified owner email
    initials: 'OW',
    loginId: 'owner.main',
  });
  superAdmin = await seedActor({
    userId: 'user_super_1',
    email: 'super1@workshop.test',
    name: 'Super Admin One',
    role: 'super_admin',
    initials: 'SA',
    loginId: 'super.one',
  });
  standardAdmin = await seedActor({
    userId: 'user_admin_1',
    email: 'admin1@workshop.test',
    name: 'Admin One',
    role: 'admin',
    initials: 'AD',
    loginId: 'admin.one',
  });
  carpenterActor = await seedActor({
    userId: 'user_carp_1',
    email: 'carp1@workshop.test',
    name: 'Carpenter One',
    role: 'carpenter',
    initials: 'CO',
    loginId: 'carp.one',
  });
});

// ---------------------------------------------------------------------------
// 1. Authorization & Self-Protection
// ---------------------------------------------------------------------------

test('rejects unauthenticated, non-admin, and inactive callers', async () => {
  const deps = makeDeps();

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        null,
        { name: 'Test Staff', loginId: 'test.staff', role: 'carpenter', initials: 'TS' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'unauthenticated'
  );

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        carpenterActor.ctx,
        { name: 'Test Staff', loginId: 'test.staff', role: 'carpenter', initials: 'TS' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );

  const inactiveAdmin = await seedActor({
    userId: 'user_admin_inactive',
    email: 'inactive.admin@workshop.test',
    name: 'Inactive Admin',
    role: 'admin',
    initials: 'IA',
    status: 'INACTIVE',
  });

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        inactiveAdmin.ctx,
        { name: 'Test Staff', loginId: 'test.staff', role: 'carpenter', initials: 'TS' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
});

test('prevents Admin from managing Super Admin or Owner accounts and assigning super_admin', async () => {
  const deps = makeDeps();

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        standardAdmin.ctx,
        { name: 'Illegal Super', loginId: 'illegal.super', role: 'super_admin', initials: 'IS' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );

  for (const targetId of [superAdmin.userId, ownerActor.userId]) {
    await assert.rejects(
      () => executeUpdateStaffAccount(standardAdmin.ctx, { userId: targetId, name: 'Hijacked' }, deps),
      (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () => executeDeactivateStaffAccount(standardAdmin.ctx, { userId: targetId }, deps),
      (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () => executeReactivateStaffAccount(standardAdmin.ctx, { userId: targetId }, deps),
      (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () => executeRevokeStaffSessions(standardAdmin.ctx, { userId: targetId }, deps),
      (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
    );
    await assert.rejects(
      () => executeDeleteStaffAccount(standardAdmin.ctx, { userId: targetId }, deps),
      (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
    );
  }
});

test('prevents self-deactivation, self-deletion, self-demotion, and protects Owner even from Super Admin', async () => {
  const deps = makeDeps();

  await assert.rejects(
    () => executeDeactivateStaffAccount(standardAdmin.ctx, { userId: standardAdmin.userId }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
  await assert.rejects(
    () => executeDeleteStaffAccount(standardAdmin.ctx, { userId: standardAdmin.userId }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
  await assert.rejects(
    () => executeUpdateStaffAccount(standardAdmin.ctx, { userId: standardAdmin.userId, role: 'carpenter' }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );

  await assert.rejects(
    () => executeDeactivateStaffAccount(superAdmin.ctx, { userId: superAdmin.userId }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
  await assert.rejects(
    () => executeDeleteStaffAccount(superAdmin.ctx, { userId: ownerActor.userId }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
  await assert.rejects(
    () => executeDeactivateStaffAccount(superAdmin.ctx, { userId: ownerActor.userId }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
  await assert.rejects(
    () => executeUpdateStaffAccount(superAdmin.ctx, { userId: ownerActor.userId, role: 'manager' }, deps),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'permission-denied'
  );
});

// ---------------------------------------------------------------------------
// 2. Account Creation, Duplicates & Idempotency
// ---------------------------------------------------------------------------

test('creates staff account without password (reserves login ID, no fabricated Auth UID)', async () => {
  const deps = makeDeps();

  const res = await executeCreateStaffAccount(
    standardAdmin.ctx,
    {
      name: 'Ramesh Carpenter',
      loginId: 'Ramesh.Carp',
      role: 'carpenter',
      initials: 'rc',
      phone: '9876543210',
      email: 'ramesh@workshop.test',
      permissions: ['mrp'],
    },
    deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.loginId, 'ramesh.carp');
  assert.equal(res.passwordConfigured, false);
  assert.equal(res.activationStatus, 'PENDING_ACTIVATION');
  assert.equal(res.authAccountCreated, false);
  assert.equal(res.authUid, undefined);

  const userSnap = await db.doc(`users/${res.userId}`).get();
  assert.equal(userSnap.exists, true);
  assert.equal(userSnap.data()?.login_id_normalized, 'ramesh.carp');
  assert.equal(userSnap.data()?.auth_uid, undefined);
  assert.deepEqual(userSnap.data()?.permissions, ['mrp']);

  const idxSnap = await db.doc(`userLoginIds/${sha256('ramesh.carp')}`).get();
  assert.equal(idxSnap.exists, true);
  assert.equal(idxSnap.data()?.userId, res.userId);

  const inviteSnap = await db.doc(`operatorInvites/${sha256('ramesh@workshop.test')}`).get();
  assert.equal(inviteSnap.exists, true);
  assert.equal(inviteSnap.data()?.userId, res.userId);

  const credSnap = await db.doc(`userCredentials/${res.userId}`).get();
  assert.equal(credSnap.exists, false);
});

test('creates staff account with initial password via setStaffLoginPassword coordination and supports idempotent replay', async () => {
  const deps = makeDeps();
  const payload = {
    name: 'Suresh Operator',
    loginId: 'suresh.cnc',
    role: 'cnc_operator',
    initials: 'SO',
    initialPassword: 'TempPassword123',
    idempotencyKey: 'create-suresh-001',
  };

  const first = await executeCreateStaffAccount(superAdmin.ctx, payload, deps);
  assert.equal(first.ok, true);
  assert.equal(first.authAccountCreated, true);
  assert.equal(first.passwordConfigured, true);
  assert.equal(first.mustChangePassword, true);
  assert.equal(first.activationStatus, 'ACTIVE');
  assert.ok(first.authUid);
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.partialFailure, false);

  // Verify Auth Emulator user and custom claims
  const authRecord = await auth.getUser(first.authUid!);
  assert.equal(authRecord.disabled, false);
  assert.equal(authRecord.email, 'suresh.cnc@staff.bhisesworkshop.local');
  assert.equal(authRecord.customClaims?.bhisezStaff, true);
  assert.equal(authRecord.customClaims?.staffActive, true);
  assert.equal(authRecord.customClaims?.staffRole, 'cnc_operator');
  assert.equal(authRecord.customClaims?.staffUserId, first.userId);

  // Verify server-only scrypt credential (no plaintext password stored anywhere)
  const credSnap = await db.doc(`userCredentials/${first.userId}`).get();
  assert.equal(credSnap.exists, true);
  const credData = credSnap.data()!;
  assert.equal(await verifyPasswordScrypt('TempPassword123', credData), true);
  assert.equal(await verifyPasswordScrypt('WrongPassword1', credData), false);

  const userSnap = await db.doc(`users/${first.userId}`).get();
  assert.equal(JSON.stringify(userSnap.data()).includes('TempPassword123'), false);

  const mapSnap = await db.doc(`userAuthMap/${first.authUid}`).get();
  assert.equal(mapSnap.exists, true);
  assert.equal(mapSnap.data()?.userId, first.userId);
  assert.equal(mapSnap.data()?.login_id, 'suresh.cnc');
  assert.equal(mapSnap.data()?.status, 'ACTIVE');

  // Idempotent replay returns same userId & authUid without duplicating Auth account
  const replay = await executeCreateStaffAccount(superAdmin.ctx, payload, deps);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.userId, first.userId);
  assert.equal(replay.authUid, first.authUid);

  // Reusing same idempotency key with a different payload must fail
  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        superAdmin.ctx,
        { ...payload, name: 'Different Name' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'failed-precondition'
  );
});

test('rejects duplicate loginId, contact email, and explicit userId', async () => {
  const deps = makeDeps();

  await executeCreateStaffAccount(
    standardAdmin.ctx,
    {
      userId: 'user_dup_seed',
      name: 'Seed User',
      loginId: 'unique.one',
      email: 'unique.one@workshop.test',
      role: 'carpenter',
      initials: 'SU',
    },
    deps
  );

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        standardAdmin.ctx,
        { name: 'Dup Login', loginId: 'UNIQUE.ONE', role: 'carpenter', initials: 'DL' },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'already-exists'
  );

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        standardAdmin.ctx,
        {
          name: 'Dup Email',
          loginId: 'unique.two',
          email: 'unique.one@workshop.test',
          role: 'carpenter',
          initials: 'DE',
        },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'already-exists'
  );

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        standardAdmin.ctx,
        {
          userId: 'user_dup_seed',
          name: 'Dup ID',
          loginId: 'unique.three',
          role: 'carpenter',
          initials: 'DI',
        },
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'already-exists'
  );
});

// ---------------------------------------------------------------------------
// 3. Compensating Rollback & Partial Failure Reporting
// ---------------------------------------------------------------------------

test('rolls back Firestore draft and newly created Auth user when credential provisioning fails', async () => {
  const targetEmail = 'rollback.test@staff.bhisesworkshop.local';
  const baseDeps = makeDeps();
  let txCount = 0;
  const failingDb: StaffAccountFirestoreLike = {
    collection: (path) => baseDeps.db.collection(path),
    doc: (path) => baseDeps.db.doc(path),
    runTransaction: async (fn) => {
      txCount += 1;
      // tx #1: draft reservation; tx #2: credential commit (after Auth createUser); tx #3: compensating rollback
      if (txCount === 2) {
        throw new Error('Simulated credential store outage before commit');
      }
      return baseDeps.db.runTransaction(fn);
    },
  };
  const deps: StaffAccountLifecycleExtendedDeps = {
    ...baseDeps,
    db: failingDb,
  };

  await assert.rejects(
    () =>
      executeCreateStaffAccount(
        superAdmin.ctx,
        {
          userId: 'user_rollback_1',
          name: 'Rollback Target',
          loginId: 'rollback.test',
          role: 'carpenter',
          initials: 'RT',
          initialPassword: 'ValidPassword1',
          idempotencyKey: 'rollback-key-001',
        },
        deps
      ),
    (err: unknown) =>
      err instanceof ServerStaffAccountError &&
      err.details?.rolledBack === true
  );
  assert.equal(txCount, 3);

  // Draft Firestore documents must all be cleaned up
  assert.equal((await db.doc('users/user_rollback_1').get()).exists, false);
  assert.equal((await db.doc(`userLoginIds/${sha256('rollback.test')}`).get()).exists, false);
  assert.equal((await db.doc('userCredentials/user_rollback_1').get()).exists, false);
  const orphanAuthMaps = await db
    .collection('userAuthMap')
    .where('userId', '==', 'user_rollback_1')
    .get();
  assert.equal(orphanAuthMaps.empty, true);

  // Newly created Auth Emulator user must be deleted by compensating rollback
  await assert.rejects(
    () => auth.getUserByEmail(targetEmail),
    (err: unknown) => (err as { code?: string })?.code === 'auth/user-not-found'
  );
});

test('reports explicit recoverable partial failure when post-commit claims sync fails during create', async () => {
  const deps = makeDeps({
    auth: {
      setCustomUserClaims: async () => {
        throw new Error('Simulated claims service outage');
      },
    },
  });

  const created = await executeCreateStaffAccount(
    superAdmin.ctx,
    {
      userId: 'user_claims_pf_1',
      name: 'Claims Partial Target',
      loginId: 'claims.partial',
      role: 'carpenter',
      initials: 'CP',
      initialPassword: 'ValidPassword1',
      idempotencyKey: 'claims-pf-key-001',
    },
    deps
  );

  assert.equal(created.ok, true);
  assert.equal(created.syncStatus.claimsSynced, false);
  assert.ok(
    (created.partialFailures || []).some(
      (pf) => pf.step === 'claims_sync' && pf.recoverable === true
    )
  );
});

test('reports explicit partial failure when post-commit Auth update/claims/revocation fail', async () => {
  const baseDeps = makeDeps();
  const created = await executeCreateStaffAccount(
    superAdmin.ctx,
    {
      name: 'Partial Fail User',
      loginId: 'partial.user',
      role: 'carpenter',
      initials: 'PF',
      initialPassword: 'ValidPassword1',
    },
    baseDeps
  );

  const failingDeps = makeDeps({
    auth: {
      updateUser: async () => {
        throw new Error('Simulated Auth updateUser timeout');
      },
      setCustomUserClaims: async () => {
        throw new Error('Simulated Auth claims failure');
      },
      revokeRefreshTokens: async () => {
        throw new Error('Simulated token revoke failure');
      },
    },
  });

  const res = await executeDeactivateStaffAccount(
    superAdmin.ctx,
    { userId: created.userId, status: 'SUSPENDED', reason: 'Security review' },
    failingDeps
  );

  assert.equal(res.ok, true);
  assert.equal(res.partialFailure, true);
  assert.equal(res.syncStatus.authUpdated, false);
  assert.equal(res.syncStatus.claimsSynced, false);
  assert.equal(res.syncStatus.sessionsRevoked, false);
  assert.equal(res.partialFailures.length, 3);
  assert.deepEqual(
    res.partialFailures.map((f) => f.step).sort(),
    ['auth_update', 'claims_sync', 'session_revocation']
  );

  // Firestore state still reflects SUSPENDED consistently
  assert.equal((await db.doc(`users/${created.userId}`).get()).data()?.status, 'SUSPENDED');
  assert.equal((await db.doc(`userAuthMap/${created.authUid}`).get()).data()?.status, 'SUSPENDED');
});

// ---------------------------------------------------------------------------
// 4. Update, Deactivate, Reactivate & Session Revocation
// ---------------------------------------------------------------------------

test('updates profile, renames loginId without recreating Auth UID, syncs claims and revokes tokens on role change', async () => {
  const deps = makeDeps();
  const created = await executeCreateStaffAccount(
    superAdmin.ctx,
    {
      name: 'Mahesh Staff',
      loginId: 'mahesh.old',
      role: 'carpenter',
      initials: 'MS',
      phone: '9999911111',
      initialPassword: 'ValidPassword1',
    },
    deps
  );

  const beforeAuth = await auth.getUser(created.authUid!);
  const beforeValidAfter = beforeAuth.tokensValidAfterTime || '';

  // Wait briefly so tokensValidAfterTime changes on real Auth Emulator
  await new Promise((r) => setTimeout(r, 1100));

  const updated = await executeUpdateStaffAccount(
    superAdmin.ctx,
    {
      userId: created.userId,
      name: 'Mahesh Manager',
      loginId: 'mahesh.new',
      role: 'manager',
      phone: null,
    },
    deps
  );

  assert.equal(updated.ok, true);
  assert.equal(updated.changed, true);
  assert.equal(updated.roleChanged, true);
  assert.equal(updated.loginIdChanged, true);
  assert.equal(updated.authUid, created.authUid);
  assert.equal(updated.syncStatus.claimsSynced, true);
  assert.equal(updated.syncStatus.sessionsRevoked, true);
  assert.equal(updated.partialFailure, false);

  // Old login index removed, new index points to same userId & auth_uid
  assert.equal((await db.doc(`userLoginIds/${sha256('mahesh.old')}`).get()).exists, false);
  const newIdx = await db.doc(`userLoginIds/${sha256('mahesh.new')}`).get();
  assert.equal(newIdx.exists, true);
  assert.equal(newIdx.data()?.userId, created.userId);
  assert.equal(newIdx.data()?.auth_uid, created.authUid);

  // Cleared optional phone field removed cleanly via FieldValue.delete()
  const userDoc = (await db.doc(`users/${created.userId}`).get()).data()!;
  assert.equal(userDoc.auth_uid, created.authUid);
  assert.equal('phone' in userDoc, false);

  // userAuthMap stayed in sync
  const mapDoc = (await db.doc(`userAuthMap/${created.authUid}`).get()).data()!;
  assert.equal(mapDoc.role, 'manager');
  assert.equal(mapDoc.login_id, 'mahesh.new');
  assert.equal(mapDoc.name, 'Mahesh Manager');

  // Auth custom claims updated & tokens revoked
  const afterAuth = await auth.getUser(created.authUid!);
  assert.equal(afterAuth.customClaims?.staffRole, 'manager');
  assert.notEqual(afterAuth.tokensValidAfterTime || '', beforeValidAfter);

  // Forbidden fields rejected
  await assert.rejects(
    () =>
      executeUpdateStaffAccount(
        superAdmin.ctx,
        { userId: created.userId, auth_uid: 'fake_uid' } as Record<string, unknown>,
        deps
      ),
    (err: unknown) => err instanceof ServerStaffAccountError && err.code === 'invalid-argument'
  );
});

test('deactivates, reactivates, and revokes sessions cleanly while preserving UID and credentials', async () => {
  const deps = makeDeps();
  const created = await executeCreateStaffAccount(
    superAdmin.ctx,
    {
      name: 'Lifecycle Staff',
      loginId: 'lifecycle.one',
      role: 'wood_tab_manager',
      initials: 'LS',
      initialPassword: 'ValidPassword1',
    },
    deps
  );

  // Deactivate
  const deact = await executeDeactivateStaffAccount(
    standardAdmin.ctx,
    { userId: created.userId, status: 'LOCKED', reason: 'Temporary leave' },
    deps
  );
  assert.equal(deact.status, 'LOCKED');
  assert.equal(deact.alreadyDeactivated, false);
  assert.equal(deact.syncStatus.authUpdated, true);
  assert.equal(deact.syncStatus.claimsSynced, true);
  assert.equal(deact.syncStatus.sessionsRevoked, true);

  let authUser = await auth.getUser(created.authUid!);
  assert.equal(authUser.disabled, true);
  assert.equal(authUser.customClaims?.staffActive, false);
  assert.equal((await db.doc(`userAuthMap/${created.authUid}`).get()).data()?.status, 'LOCKED');

  // Idempotent repeat deactivation
  const deactAgain = await executeDeactivateStaffAccount(
    standardAdmin.ctx,
    { userId: created.userId, status: 'LOCKED' },
    deps
  );
  assert.equal(deactAgain.alreadyDeactivated, true);

  // Reactivate preserves UID and password credential
  const react = await executeReactivateStaffAccount(
    standardAdmin.ctx,
    { userId: created.userId, reason: 'Returned to work' },
    deps
  );
  assert.equal(react.status, 'ACTIVE');
  assert.equal(react.alreadyActive, false);
  assert.equal(react.syncStatus.authUpdated, true);
  assert.equal(react.syncStatus.claimsSynced, true);

  authUser = await auth.getUser(created.authUid!);
  assert.equal(authUser.disabled, false);
  assert.equal(authUser.customClaims?.staffActive, true);
  assert.equal((await db.doc(`userCredentials/${created.userId}`).get()).exists, true);
  assert.equal((await db.doc(`users/${created.userId}`).get()).data()?.auth_uid, created.authUid);

  // Explicit session revocation
  const prevValidAfter = authUser.tokensValidAfterTime || '';
  await new Promise((r) => setTimeout(r, 1100));
  const rev = await executeRevokeStaffSessions(
    standardAdmin.ctx,
    { userId: created.userId, reason: 'Lost device' },
    deps
  );
  assert.equal(rev.sessionsRevoked, true);
  assert.equal(rev.claimsSynced, true);
  const afterRevAuth = await auth.getUser(created.authUid!);
  assert.notEqual(afterRevAuth.tokensValidAfterTime || '', prevValidAfter);

  // Revoke sessions for user with no Auth UID reports cleanly
  const noUidUser = await executeCreateStaffAccount(
    standardAdmin.ctx,
    { name: 'No UID User', loginId: 'nouid.user', role: 'qc_staff', initials: 'NU' },
    deps
  );
  const noUidRev = await executeRevokeStaffSessions(
    standardAdmin.ctx,
    { userId: noUidUser.userId },
    deps
  );
  assert.equal(noUidRev.sessionsRevoked, false);
  assert.equal(noUidRev.reason, 'no_auth_uid');
});

// ---------------------------------------------------------------------------
// 5. Soft Delete (Trash Compatibility & Credential Purge)
// ---------------------------------------------------------------------------

test('deletes staff account into Trash without leaking credentials, disables Auth, and supports idempotent replay', async () => {
  const deps = makeDeps();
  const created = await executeCreateStaffAccount(
    superAdmin.ctx,
    {
      name: 'Delete Target',
      loginId: 'delete.target',
      email: 'delete.target@workshop.test',
      role: 'polish_person',
      initials: 'DT',
      initialPassword: 'SecretPassword99',
    },
    deps
  );

  const deleted = await executeDeleteStaffAccount(
    standardAdmin.ctx,
    {
      userId: created.userId,
      reason: 'Offboarded',
      idempotencyKey: 'delete-target-001',
    },
    deps
  );

  assert.equal(deleted.ok, true);
  assert.equal(deleted.status, 'IN_TRASH');
  assert.equal(deleted.authUid, created.authUid);
  assert.equal(deleted.relatedCount, 3); // user_login_id, operator_invite, user_auth_map
  assert.equal(deleted.syncStatus.credentialsDeleted, true);
  assert.equal(deleted.syncStatus.authUpdated, true);
  assert.equal(deleted.syncStatus.claimsSynced, true);
  assert.equal(deleted.syncStatus.sessionsRevoked, true);
  assert.equal(deleted.partialFailure, false);

  // Live records removed
  assert.equal((await db.doc(`users/${created.userId}`).get()).exists, false);
  assert.equal((await db.doc(`userCredentials/${created.userId}`).get()).exists, false);
  assert.equal((await db.doc(`userLoginIds/${sha256('delete.target')}`).get()).exists, false);
  assert.equal((await db.doc(`operatorInvites/${sha256('delete.target@workshop.test')}`).get()).exists, false);
  assert.equal((await db.doc(`userAuthMap/${created.authUid}`).get()).exists, false);

  // Trash envelope matches existing Trash architecture and leaks NO password hashes/salts
  const trashSnap = await db.doc(`recentlyDeleted/${deleted.trashId}`).get();
  assert.equal(trashSnap.exists, true);
  const trashData = trashSnap.data()!;
  assert.equal(trashData.module, 'users');
  assert.equal(trashData.entityType, 'user');
  assert.equal(trashData.originalCollection, 'users');
  assert.equal(trashData.originalId, created.userId);
  assert.equal(trashData.status, 'IN_TRASH');
  const archivedPayload = trashData.payload as Record<string, unknown>;
  assert.equal(archivedPayload.auth_uid, created.authUid);
  assert.equal(archivedPayload.status, 'INACTIVE');
  assert.equal(archivedPayload.is_active, false);
  assert.equal(archivedPayload.password_configured, false);
  assert.equal(JSON.stringify(trashData).includes('scrypt'), false);
  assert.equal(JSON.stringify(trashData).includes('SecretPassword99'), false);

  // Related subcollection has user_login_id, operator_invite, user_auth_map (with map status INACTIVE)
  const relSnap = await db.collection(`recentlyDeleted/${deleted.trashId}/related`).get();
  assert.equal(relSnap.size, 3);
  const relTypes = relSnap.docs.map((d) => d.data().entityType).sort();
  assert.deepEqual(relTypes, ['operator_invite', 'user_auth_map', 'user_login_id']);
  const relAuthMap = relSnap.docs.find((d) => d.data().entityType === 'user_auth_map')?.data();
  assert.equal((relAuthMap?.payload as Record<string, unknown>)?.status, 'INACTIVE');

  // Server-verified activity event created
  const actSnap = await db.doc(`activityTimeline/${deleted.activityId}`).get();
  assert.equal(actSnap.exists, true);
  assert.equal(actSnap.data()?.verificationStatus, 'SERVER_VERIFIED');
  assert.equal(actSnap.data()?.action, 'DELETE');

  // Firebase Auth account disabled (NOT deleted so UID stays recoverable) and claims deactivated
  const authAfterDelete = await auth.getUser(created.authUid!);
  assert.equal(authAfterDelete.disabled, true);
  assert.equal(authAfterDelete.customClaims?.staffActive, false);

  // Idempotent retry succeeds cleanly
  const replay = await executeDeleteStaffAccount(
    standardAdmin.ctx,
    {
      userId: created.userId,
      reason: 'Offboarded',
      idempotencyKey: 'delete-target-001',
    },
    deps
  );
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.trashId, deleted.trashId);
});
