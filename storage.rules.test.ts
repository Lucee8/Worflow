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
import { doc, setDoc } from 'firebase/firestore';
import { deleteObject, getBytes, listAll, ref, uploadBytes } from 'firebase/storage';

const PROJECT_ID = 'demo-orderflow-security';
const STORAGE_RULES_PATH = path.resolve(process.cwd(), 'storage.rules');
const FIRESTORE_RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');

let testEnv: RulesTestEnvironment;

const USERS = {
  owner: {
    uid: 'auth_owner_lucee',
    userId: 'user_lucee_gmail',
    role: 'admin',
    email: 'luceecode@gmail.com',
    status: 'ACTIVE',
    is_active: true,
    emailVerified: true,
  },
  ownerUidPwd: {
    uid: 'auth_owner_uidpwd',
    userId: 'user_lucee_gmail',
    role: 'admin',
    email: 'luceecode@gmail.com',
    status: 'ACTIVE',
    is_active: true,
    claims: {
      authMethod: 'uid_password',
      staffUserId: 'user_lucee_gmail',
      bhisezStaff: true,
      staffActive: true,
    },
  },
  cncManager: {
    uid: 'auth_cnc_mgr',
    userId: 'user_cnc_mgr',
    role: 'cnc_workshop',
    email: 'cncmgr@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  operatorOwn: {
    uid: 'auth_op_1',
    userId: 'user_op_1',
    role: 'cnc_operator',
    email: 'op1@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  operatorOther: {
    uid: 'auth_op_2',
    userId: 'user_op_2',
    role: 'operator',
    email: 'op2@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  inactiveOp: {
    uid: 'auth_op_inactive',
    userId: 'user_op_inactive',
    role: 'cnc_operator',
    email: 'inactive@bhisesworkshop.com',
    status: 'INACTIVE',
    is_active: false,
  },
  deletedOp: {
    uid: 'auth_op_deleted',
    userId: 'user_op_deleted',
    role: 'cnc_operator',
    email: 'deleted@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
    deleted: true,
    is_deleted: true,
  },
  staleClaimOp: {
    uid: 'auth_op_stale',
    userId: 'user_op_stale',
    role: 'cnc_operator',
    email: 'stale@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
    claims: { staffActive: false },
  },
  demotedAdmin: {
    uid: 'auth_demoted_admin',
    userId: 'user_demoted_admin',
    role: 'admin',
    userDocRole: 'carpenter',
    email: 'demoted@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  carpenter: {
    uid: 'auth_carpenter',
    userId: 'user_carpenter',
    role: 'carpenter',
    email: 'carp@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  customCncEditor: {
    uid: 'auth_custom_editor',
    userId: 'user_custom_editor',
    role: 'cnc_custom_editor',
    customRoleId: 'cnc_custom_editor',
    email: 'custom_editor@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  customCncManager: {
    uid: 'auth_custom_mgr',
    userId: 'user_custom_mgr',
    role: 'cnc_custom_mgr',
    customRoleId: 'cnc_custom_mgr',
    email: 'custom_mgr@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
  customInactive: {
    uid: 'auth_custom_inactive',
    userId: 'user_custom_inactive',
    role: 'cnc_custom_inactive',
    customRoleId: 'cnc_custom_inactive',
    email: 'custom_inactive@bhisesworkshop.com',
    status: 'ACTIVE',
    is_active: true,
  },
} as const;

const SMALL_DXF = new Uint8Array(Buffer.from('0\nSECTION\n2\nHEADER\n0\nEOF\n'));
const SMALL_NC = new Uint8Array(Buffer.from('G21 G90\nG0 X0 Y0\nM30\n'));
const SMALL_JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SMALL_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SMALL_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function ctxFor(
  user: {
    uid: string;
    email?: string;
    emailVerified?: boolean;
    claims?: Record<string, unknown>;
  }
) {
  return testEnv.authenticatedContext(user.uid, {
    ...(user.email ? { email: user.email } : {}),
    ...(user.emailVerified ? { email_verified: true } : {}),
    ...(user.claims || {}),
  });
}

async function seedFirestoreAndStorage(): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const storage = context.storage();

    // Seed users & userAuthMap
    for (const u of Object.values(USERS)) {
      if (u.uid === USERS.ownerUidPwd.uid) continue; // shares user_lucee_gmail
      await setDoc(doc(db, 'userAuthMap', u.uid), {
        auth_uid: u.uid,
        userId: u.userId,
        email: u.email,
        role: u.role,
        ...('customRoleId' in u ? { custom_role_id: u.customRoleId } : {}),
        status: u.status,
      });
      await setDoc(doc(db, 'users', u.userId), {
        id: u.userId,
        auth_uid: u.uid,
        name: u.userId,
        email: u.email,
        role: 'userDocRole' in u ? u.userDocRole : u.role,
        ...('customRoleId' in u ? { custom_role_id: u.customRoleId } : {}),
        initials: 'TT',
        status: u.status,
        is_active: u.is_active,
        ...('deleted' in u ? { deleted: u.deleted, is_deleted: u.is_deleted } : {}),
      });
    }

    // Seed custom roles
    await setDoc(doc(db, 'roles', 'cnc_custom_editor'), {
      id: 'cnc_custom_editor',
      name: 'CNC Custom Editor',
      slug: 'cnc_custom_editor',
      isActive: true,
      permissions: { cnc_workshop: ['view', 'edit'] },
    });
    await setDoc(doc(db, 'roles', 'cnc_custom_mgr'), {
      id: 'cnc_custom_mgr',
      name: 'CNC Custom Manager',
      slug: 'cnc_custom_mgr',
      isActive: true,
      permissions: { cnc_workshop: ['view', 'create', 'edit', 'manage'] },
    });
    await setDoc(doc(db, 'roles', 'cnc_custom_inactive'), {
      id: 'cnc_custom_inactive',
      name: 'Inactive CNC Role',
      slug: 'cnc_custom_inactive',
      isActive: false,
      permissions: { cnc_workshop: ['view', 'edit', 'manage'] },
    });

    // Seed CNC jobs
    await setDoc(doc(db, 'cncJobs', 'job_own'), {
      id: 'job_own',
      operator_id: USERS.operatorOwn.userId,
      status: 'In Progress',
      is_deleted: false,
    });
    await setDoc(doc(db, 'cncJobs', 'job_other'), {
      id: 'job_other',
      operator_id: USERS.operatorOther.userId,
      status: 'In Progress',
      is_deleted: false,
    });
    await setDoc(doc(db, 'cncJobs', 'job_deleted'), {
      id: 'job_deleted',
      operator_id: USERS.operatorOwn.userId,
      status: 'Completed',
      is_deleted: true,
    });

    // Seed existing Storage files
    await uploadBytes(ref(storage, 'cnc-programs/job_own/1000_panel.nc'), SMALL_NC, {
      contentType: 'text/plain',
    });
    await uploadBytes(ref(storage, 'cnc-programs/job_own/pf_1/panel_v1.dxf'), SMALL_DXF, {
      contentType: 'application/dxf',
    });
    await uploadBytes(ref(storage, 'cnc-programs/job_other/2000_other.nc'), SMALL_NC, {
      contentType: 'text/plain',
    });
    await uploadBytes(ref(storage, 'cnc-job-images/job_own/img_1_photo.jpg'), SMALL_JPG, {
      contentType: 'image/jpeg',
    });
    await uploadBytes(ref(storage, 'cnc-job-images/job_other/img_2_other.png'), SMALL_PNG, {
      contentType: 'image/png',
    });
    await uploadBytes(ref(storage, 'private/secret.txt'), SMALL_NC, {
      contentType: 'text/plain',
    });
  });
}

describe('OrderFlow Pro — Hardened Firebase Storage Security Rules', () => {
  before(async () => {
    if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
      throw new Error(
        'SAFETY GUARD: storage.rules.test.ts must run against Firebase Emulators only. ' +
          'Run via: firebase emulators:exec --only firestore,storage "npx tsx --test storage.rules.test.ts"'
      );
    }

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: fs.readFileSync(FIRESTORE_RULES_PATH, 'utf8'),
      },
      storage: {
        rules: fs.readFileSync(STORAGE_RULES_PATH, 'utf8'),
      },
    });
  });

  after(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.clearStorage();
    await seedFirestoreAndStorage();
  });

  it('rejects unauthenticated access across all paths', async () => {
    const anonStorage = testEnv.unauthenticatedContext().storage();
    await assertFails(getBytes(ref(anonStorage, 'cnc-programs/job_own/1000_panel.nc')));
    await assertFails(listAll(ref(anonStorage, 'cnc-job-images/job_own')));
    await assertFails(
      uploadBytes(ref(anonStorage, 'cnc-programs/job_own/999_evil.nc'), SMALL_NC, {
        contentType: 'text/plain',
      })
    );
    await assertFails(
      uploadBytes(ref(anonStorage, 'cnc-job-images/job_own/img_9_x.jpg'), SMALL_JPG, {
        contentType: 'image/jpeg',
      })
    );
    await assertFails(deleteObject(ref(anonStorage, 'cnc-job-images/job_own/img_1_photo.jpg')));
    await assertFails(getBytes(ref(anonStorage, 'private/secret.txt')));
  });

  it('rejects inactive, soft-deleted, stale-claim, and demoted accounts', async () => {
    for (const user of [
      USERS.inactiveOp,
      USERS.deletedOp,
      USERS.staleClaimOp,
      USERS.demotedAdmin,
    ]) {
      const storage = ctxFor(user).storage();
      await assertFails(getBytes(ref(storage, 'cnc-programs/job_own/1000_panel.nc')));
      await assertFails(getBytes(ref(storage, 'cnc-job-images/job_own/img_1_photo.jpg')));
      await assertFails(
        uploadBytes(ref(storage, 'cnc-programs/job_own/new_1.nc'), SMALL_NC, {
          contentType: 'text/plain',
        })
      );
      await assertFails(deleteObject(ref(storage, 'cnc-job-images/job_own/img_1_photo.jpg')));
    }
  });

  it('rejects unauthorized active workshop roles (e.g., carpenter)', async () => {
    const storage = ctxFor(USERS.carpenter).storage();
    await assertFails(getBytes(ref(storage, 'cnc-programs/job_own/1000_panel.nc')));
    await assertFails(getBytes(ref(storage, 'cnc-job-images/job_own/img_1_photo.jpg')));
    await assertFails(listAll(ref(storage, 'cnc-job-images/job_own')));
    await assertFails(
      uploadBytes(ref(storage, 'cnc-programs/job_own/unauth.nc'), SMALL_NC, {
        contentType: 'text/plain',
      })
    );
    await assertFails(
      uploadBytes(ref(storage, 'cnc-job-images/job_own/img_unauth.jpg'), SMALL_JPG, {
        contentType: 'image/jpeg',
      })
    );
    await assertFails(deleteObject(ref(storage, 'cnc-programs/job_own/1000_panel.nc')));
    await assertFails(deleteObject(ref(storage, 'cnc-job-images/job_own/img_1_photo.jpg')));
  });

  it('allows authorized CNC operators only on assigned jobs and blocks cross-job/program-delete/overwrite', async () => {
    const opStorage = ctxFor(USERS.operatorOwn).storage();

    // Own job legitimate read/list/upload/image-delete
    await assertSucceeds(getBytes(ref(opStorage, 'cnc-programs/job_own/1000_panel.nc')));
    await assertSucceeds(getBytes(ref(opStorage, 'cnc-programs/job_own/pf_1/panel_v1.dxf')));
    await assertSucceeds(listAll(ref(opStorage, 'cnc-job-images/job_own')));
    await assertSucceeds(getBytes(ref(opStorage, 'cnc-job-images/job_own/img_1_photo.jpg')));
    await assertSucceeds(
      uploadBytes(ref(opStorage, 'cnc-programs/job_own/pf_2/panel_v2.nc'), SMALL_NC, {
        contentType: 'text/plain',
        customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
      })
    );
    await assertSucceeds(
      uploadBytes(ref(opStorage, 'cnc-job-images/job_own/img_new_ok.jpg'), SMALL_JPG, {
        contentType: 'image/jpeg',
        customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
      })
    );
    await assertSucceeds(deleteObject(ref(opStorage, 'cnc-job-images/job_own/img_1_photo.jpg')));

    // Unsaved new job workflow tagged with operator UID succeeds; other operator cannot read it
    await assertSucceeds(
      uploadBytes(ref(opStorage, 'cnc-job-images/job_unsaved_1/img_tmp.jpg'), SMALL_JPG, {
        contentType: 'image/jpeg',
        customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
      })
    );
    await assertSucceeds(getBytes(ref(opStorage, 'cnc-job-images/job_unsaved_1/img_tmp.jpg')));
    const otherOpStorage = ctxFor(USERS.operatorOther).storage();
    await assertFails(getBytes(ref(otherOpStorage, 'cnc-job-images/job_unsaved_1/img_tmp.jpg')));

    // Cross-job access, soft-deleted job, overwrite, and hard-delete of CNC programs are denied
    await assertFails(getBytes(ref(opStorage, 'cnc-programs/job_other/2000_other.nc')));
    await assertFails(getBytes(ref(opStorage, 'cnc-job-images/job_other/img_2_other.png')));
    await assertFails(listAll(ref(opStorage, 'cnc-job-images/job_other')));
    await assertFails(
      uploadBytes(ref(opStorage, 'cnc-programs/job_other/hack.nc'), SMALL_NC, {
        contentType: 'text/plain',
        customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
      })
    );
    await assertFails(
      uploadBytes(ref(opStorage, 'cnc-programs/job_deleted/after_del.nc'), SMALL_NC, {
        contentType: 'text/plain',
        customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
      })
    );
    await assertFails(deleteObject(ref(opStorage, 'cnc-job-images/job_other/img_2_other.png')));
    await assertFails(deleteObject(ref(opStorage, 'cnc-programs/job_own/1000_panel.nc')));
    await assertFails(
      uploadBytes(ref(opStorage, 'cnc-programs/job_own/1000_panel.nc'), SMALL_NC, {
        contentType: 'text/plain',
      })
    );
  });

  it('allows authorized CNC managers and owner full legitimate access while blocking overwrites', async () => {
    for (const mgr of [USERS.cncManager, USERS.owner]) {
      const storage = ctxFor(mgr).storage();
      await assertSucceeds(getBytes(ref(storage, 'cnc-programs/job_other/2000_other.nc')));
      await assertSucceeds(getBytes(ref(storage, 'cnc-job-images/job_other/img_2_other.png')));
      await assertSucceeds(listAll(ref(storage, 'cnc-job-images/job_other')));
      await assertSucceeds(
        uploadBytes(
          ref(storage, `cnc-programs/job_other/pf_${mgr.userId}/new.dxf`),
          SMALL_DXF,
          { contentType: 'application/dxf' }
        )
      );
      // Overwriting existing versioned file is still blocked
      await assertFails(
        uploadBytes(ref(storage, 'cnc-programs/job_other/2000_other.nc'), SMALL_NC, {
          contentType: 'text/plain',
        })
      );
    }

    const mgrStorage = ctxFor(USERS.cncManager).storage();
    await assertSucceeds(deleteObject(ref(mgrStorage, 'cnc-programs/job_other/2000_other.nc')));
    await assertSucceeds(deleteObject(ref(mgrStorage, 'cnc-job-images/job_other/img_2_other.png')));
  });

  it('enforces custom role cnc_workshop permissions and fails closed on inactive custom roles', async () => {
    const customMgrStorage = ctxFor(USERS.customCncManager).storage();
    await assertSucceeds(getBytes(ref(customMgrStorage, 'cnc-programs/job_other/2000_other.nc')));
    await assertSucceeds(deleteObject(ref(customMgrStorage, 'cnc-job-images/job_other/img_2_other.png')));

    const customEditorStorage = ctxFor(USERS.customCncEditor).storage();
    await assertFails(getBytes(ref(customEditorStorage, 'cnc-programs/job_other/2000_other.nc')));
    await assertSucceeds(
      uploadBytes(ref(customEditorStorage, 'cnc-programs/job_new_custom/c1.nc'), SMALL_NC, {
        contentType: 'text/plain',
        customMetadata: { uploadedByUid: USERS.customCncEditor.uid },
      })
    );

    const inactiveCustomStorage = ctxFor(USERS.customInactive).storage();
    await assertFails(getBytes(ref(inactiveCustomStorage, 'cnc-programs/job_own/1000_panel.nc')));
  });

  it('accepts valid JPG, JPEG, PNG, and WEBP CNC job images for authorized users', async () => {
    const opStorage = ctxFor(USERS.operatorOwn).storage();
    const samples: Array<{ path: string; bytes: Uint8Array; contentType: string }> = [
      {
        path: 'cnc-job-images/job_own/img_fmt_1.jpg',
        bytes: SMALL_JPG,
        contentType: 'image/jpg',
      },
      {
        path: 'cnc-job-images/job_own/img_fmt_2.jpeg',
        bytes: SMALL_JPG,
        contentType: 'image/jpeg',
      },
      {
        path: 'cnc-job-images/job_own/img_fmt_3.png',
        bytes: SMALL_PNG,
        contentType: 'image/png',
      },
      {
        path: 'cnc-job-images/job_own/img_fmt_4.webp',
        bytes: SMALL_WEBP,
        contentType: 'image/webp',
      },
    ];

    for (const sample of samples) {
      await assertSucceeds(
        uploadBytes(ref(opStorage, sample.path), sample.bytes, {
          contentType: sample.contentType,
          customMetadata: { uploadedByUid: USERS.operatorOwn.uid },
        })
      );
      await assertSucceeds(getBytes(ref(opStorage, sample.path)));
    }
  });

  it('rejects invalid file types, oversized files, empty files, and disallowed paths', async () => {
    const mgrStorage = ctxFor(USERS.cncManager).storage();

    // Invalid extensions / MIME mismatches
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-programs/job_own/malware.exe'), SMALL_NC, {
        contentType: 'application/octet-stream',
      })
    );
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-programs/job_own/xss.dxf'), SMALL_DXF, {
        contentType: 'text/html',
      })
    );
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-job-images/job_own/vector.svg'), SMALL_PNG, {
        contentType: 'image/svg+xml',
      })
    );
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-job-images/job_own/fake.png'), SMALL_PNG, {
        contentType: 'text/html',
      })
    );

    // Empty files
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-programs/job_own/empty.nc'), new Uint8Array(0), {
        contentType: 'text/plain',
      })
    );
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-job-images/job_own/empty.jpg'), new Uint8Array(0), {
        contentType: 'image/jpeg',
      })
    );

    // Oversized files (15MB+ image, 50MB+ program)
    await assertFails(
      uploadBytes(
        ref(mgrStorage, 'cnc-job-images/job_own/huge.jpg'),
        new Uint8Array(15 * 1024 * 1024 + 1),
        { contentType: 'image/jpeg' }
      )
    );
    await assertFails(
      uploadBytes(
        ref(mgrStorage, 'cnc-programs/job_own/huge.nc'),
        new Uint8Array(50 * 1024 * 1024 + 1),
        { contentType: 'text/plain' }
      )
    );

    // Unexpected depths and default-deny paths
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-programs/job_own/sub/deep/extra.nc'), SMALL_NC, {
        contentType: 'text/plain',
      })
    );
    await assertFails(
      uploadBytes(ref(mgrStorage, 'cnc-job-images/job_own/nested/img.jpg'), SMALL_JPG, {
        contentType: 'image/jpeg',
      })
    );
    await assertFails(getBytes(ref(mgrStorage, 'private/secret.txt')));
    await assertFails(
      uploadBytes(ref(mgrStorage, 'other/file.txt'), SMALL_NC, {
        contentType: 'text/plain',
      })
    );
  });
});
