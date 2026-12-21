/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HardwarePermissionChangeEntry,
  HardwarePermissionKey,
  HardwarePermissionPreset,
  HardwarePermissionsMap,
  User,
} from '../types';
import { OWNER_ACCOUNT_EMAIL, isActiveUserRecord, isOwnerEmail } from '../permissions';

export type HardwarePermissionCategory =
  | 'Dashboard & Reporting'
  | 'Inventory & Suppliers'
  | 'Procurement & Ledger'
  | 'Jobs, Issues & Returns'
  | 'Staff & Access Control';

export interface HardwarePermissionDefinition {
  key: HardwarePermissionKey;
  label: string;
  description: string;
  category: HardwarePermissionCategory;
  moduleGroup:
    | 'dashboard'
    | 'items'
    | 'suppliers'
    | 'purchases'
    | 'issues'
    | 'jobs'
    | 'returns'
    | 'adjustments'
    | 'ledger'
    | 'reports'
    | 'reversals'
    | 'staff'
    | 'permissions';
  sensitive?: boolean;
  superAdminOnlyAssign?: boolean;
}

export const HARDWARE_PERMISSION_DEFINITIONS: ReadonlyArray<HardwarePermissionDefinition> = [
  // 1. Hardware Dashboard
  {
    key: 'dashboard.view',
    label: 'View Hardware Dashboard',
    description: 'View operational stock pulse, low-stock counts, and pending job counts.',
    category: 'Dashboard & Reporting',
    moduleGroup: 'dashboard',
  },
  // 2. Hardware Items
  {
    key: 'items.view',
    label: 'View Hardware Items',
    description: 'Browse hardware catalog, stock balances, thresholds, and non-sensitive SKU details.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'items',
  },
  {
    key: 'items.manage',
    label: 'Create & Edit Hardware Items',
    description: 'Create new SKUs, edit item metadata, and manage item code reservations.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'items',
  },
  {
    key: 'items.archive',
    label: 'Archive Hardware Items',
    description: 'Soft-archive obsolete SKUs and release item code reservations.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'items',
    sensitive: true,
  },
  {
    key: 'items.migrate_legacy',
    label: 'Migrate Legacy Opening Stock',
    description: 'Post idempotent opening ledger balances for unmigrated legacy mrp_hardware items.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'items',
    sensitive: true,
  },
  // 3. Suppliers
  {
    key: 'suppliers.view',
    label: 'View Hardware Suppliers',
    description: 'View approved hardware vendor directory and GSTIN contact details.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'suppliers',
  },
  {
    key: 'suppliers.manage',
    label: 'Create & Edit Suppliers',
    description: 'Create or update approved hardware supplier master records.',
    category: 'Inventory & Suppliers',
    moduleGroup: 'suppliers',
  },
  // 4. Purchases
  {
    key: 'purchases.view',
    label: 'View Hardware Purchases',
    description: 'View supplier purchase invoices, GST splits, and purchase-scoped ledger lines.',
    category: 'Procurement & Ledger',
    moduleGroup: 'purchases',
  },
  {
    key: 'purchases.create',
    label: 'Record Purchase Invoices',
    description: 'Post single-line and atomic multi-line supplier purchases (WMA excl. GST).',
    category: 'Procurement & Ledger',
    moduleGroup: 'purchases',
  },
  {
    key: 'purchases.reverse',
    label: 'Reverse Purchase Invoices',
    description: 'Reverse single or batch supplier purchase invoices (also requires Reversals capability).',
    category: 'Procurement & Ledger',
    moduleGroup: 'purchases',
    sensitive: true,
  },
  // 5. Stock Issues
  {
    key: 'issues.view',
    label: 'View Hardware Issues',
    description: 'View shop-floor stock issue entries and issue-scoped ledger history.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'issues',
  },
  {
    key: 'issues.create',
    label: 'Issue Hardware to Jobs',
    description: 'Issue available hardware stock against active Hardware Jobs at locked WMA cost.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'issues',
  },
  {
    key: 'issues.override_negative',
    label: 'Override Negative Stock on Issue',
    description: 'Authorize issuing hardware below zero available stock with an audit reason.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'issues',
    sensitive: true,
  },
  // 6. Hardware Jobs
  {
    key: 'jobs.view',
    label: 'View Hardware Jobs',
    description: 'View per-order-line Hardware Jobs, status, and job-scoped material costing.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'jobs',
  },
  {
    key: 'jobs.manage',
    label: 'Create Hardware Jobs',
    description: 'Create independent Hardware Jobs linked to OrderFlow orders and product lines.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'jobs',
  },
  {
    key: 'jobs.complete',
    label: 'Complete Hardware Jobs',
    description: 'Mark active Hardware Jobs as Completed and lock further issues/returns.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'jobs',
  },
  {
    key: 'jobs.reopen',
    label: 'Reopen Completed Jobs',
    description: 'Reopen Completed Hardware Jobs with an audit reason.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'jobs',
    sensitive: true,
  },
  // 7. Returns
  {
    key: 'returns.view',
    label: 'View Hardware Returns',
    description: 'View returnable issue allocations and return transaction history.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'returns',
  },
  {
    key: 'returns.create',
    label: 'Record Hardware Returns',
    description: 'Return unused issued hardware against original issue allocations at locked cost.',
    category: 'Jobs, Issues & Returns',
    moduleGroup: 'returns',
  },
  // 8. Stock Adjustments
  {
    key: 'adjustments.view',
    label: 'View Stock Adjustments',
    description: 'View manual stock reconciliation and adjustment ledger entries.',
    category: 'Procurement & Ledger',
    moduleGroup: 'adjustments',
  },
  {
    key: 'adjustments.create',
    label: 'Post Stock Adjustments',
    description: 'Record manual stock count adjustments with mandatory audit reason.',
    category: 'Procurement & Ledger',
    moduleGroup: 'adjustments',
    sensitive: true,
  },
  // 9. Stock Ledger
  {
    key: 'ledger.view',
    label: 'View Complete Stock Ledger',
    description: 'Read unrestricted chronological Stock Ledger across all transaction types and reconciliations.',
    category: 'Procurement & Ledger',
    moduleGroup: 'ledger',
    sensitive: true,
  },
  // 10. Reports (Price Trends & Financial Valuation)
  {
    key: 'reports.view',
    label: 'View Financial Valuation & Price Trends',
    description: 'View inventory valuation KPIs, dashboard monetary totals, and Excl.-GST purchase price trends.',
    category: 'Dashboard & Reporting',
    moduleGroup: 'reports',
  },
  {
    key: 'reports.export',
    label: 'Export Hardware Reports',
    description: 'Export authorized hardware reports and purchase trend summaries with telemetry logging.',
    category: 'Dashboard & Reporting',
    moduleGroup: 'reports',
  },
  // 11. Reversals
  {
    key: 'reversals.execute',
    label: 'Execute Ledger Reversals',
    description: 'Post compensating reversal transactions for ledger entries.',
    category: 'Procurement & Ledger',
    moduleGroup: 'reversals',
    sensitive: true,
  },
  // 12. Staff & Permissions
  {
    key: 'staff.view',
    label: 'View Workshop Staff Directory',
    description: 'View workshop hardware staff directory and permission summaries.',
    category: 'Staff & Access Control',
    moduleGroup: 'staff',
  },
  {
    key: 'staff.manage',
    label: 'Manage Workshop Staff Directory',
    description: 'Create or edit mrp_hardware_staff records and linked user assignments.',
    category: 'Staff & Access Control',
    moduleGroup: 'staff',
    sensitive: true,
  },
  {
    key: 'permissions.manage',
    label: 'Manage Hardware Permissions',
    description: 'Assign or revoke delegated Hardware permissions within caller scope. Only Super Admin may grant or revoke this key.',
    category: 'Staff & Access Control',
    moduleGroup: 'permissions',
    sensitive: true,
    superAdminOnlyAssign: true,
  },
];

export const ALL_HARDWARE_PERMISSION_KEYS: ReadonlyArray<HardwarePermissionKey> =
  HARDWARE_PERMISSION_DEFINITIONS.map((d) => d.key);

export function createEmptyHardwarePermissions(): HardwarePermissionsMap {
  const map = {} as HardwarePermissionsMap;
  for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
    map[key] = false;
  }
  return map;
}

export function createFullSuperAdminHardwarePermissions(): HardwarePermissionsMap {
  const map = {} as HardwarePermissionsMap;
  for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
    map[key] = true;
  }
  return map;
}

export function normalizeHardwarePermissionsMap(
  raw?: Partial<Record<string, unknown>> | null
): HardwarePermissionsMap {
  const result = createEmptyHardwarePermissions();
  if (!raw || typeof raw !== 'object') return result;
  for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
    result[key] = raw[key] === true;
  }
  return result;
}

export function buildPresetHardwarePermissions(
  preset: Exclude<HardwarePermissionPreset, 'custom'>
): HardwarePermissionsMap {
  const perms = createEmptyHardwarePermissions();
  if (preset === 'none') {
    return perms;
  }

  const viewerKeys: HardwarePermissionKey[] = [
    'dashboard.view',
    'items.view',
    'suppliers.view',
    'purchases.view',
    'issues.view',
    'jobs.view',
    'returns.view',
    'reports.view',
  ];
  for (const k of viewerKeys) perms[k] = true;
  if (preset === 'viewer') return perms;

  const storekeeperKeys: HardwarePermissionKey[] = [
    'items.manage',
    'suppliers.manage',
    'purchases.create',
    'issues.create',
    'returns.create',
    'staff.view',
  ];
  for (const k of storekeeperKeys) perms[k] = true;
  if (preset === 'storekeeper') return perms;

  const managerKeys: HardwarePermissionKey[] = [
    'jobs.manage',
    'jobs.complete',
    'adjustments.view',
    'adjustments.create',
    'ledger.view',
    'reports.export',
  ];
  for (const k of managerKeys) perms[k] = true;
  if (preset === 'hardware_manager') return perms;

  // 'hardware_admin': grants all operational capabilities EXCEPT 'permissions.manage'
  const adminKeys: HardwarePermissionKey[] = [
    'items.archive',
    'items.migrate_legacy',
    'purchases.reverse',
    'issues.override_negative',
    'jobs.reopen',
    'reversals.execute',
    'staff.manage',
  ];
  for (const k of adminKeys) perms[k] = true;
  perms['permissions.manage'] = false;
  return perms;
}

export function inferPresetFromHardwarePermissions(
  perms: HardwarePermissionsMap
): HardwarePermissionPreset {
  const candidates: Array<Exclude<HardwarePermissionPreset, 'custom'>> = [
    'none',
    'viewer',
    'storekeeper',
    'hardware_manager',
    'hardware_admin',
  ];
  for (const preset of candidates) {
    const built = buildPresetHardwarePermissions(preset);
    if (ALL_HARDWARE_PERMISSION_KEYS.every((k) => Boolean(perms[k]) === Boolean(built[k]))) {
      return preset;
    }
  }
  return 'custom';
}

export function diffHardwarePermissions(
  before: HardwarePermissionsMap,
  after: HardwarePermissionsMap
): HardwarePermissionChangeEntry[] {
  const changes: HardwarePermissionChangeEntry[] = [];
  for (const key of ALL_HARDWARE_PERMISSION_KEYS) {
    const prevVal = Boolean(before[key]);
    const nextVal = Boolean(after[key]);
    if (prevVal !== nextVal) {
      changes.push({ key, from: prevVal, to: nextVal });
    }
  }
  return changes;
}

export function hasHardwareCapability(
  perms: Partial<HardwarePermissionsMap> | null | undefined,
  key: HardwarePermissionKey
): boolean {
  return Boolean(perms && perms[key] === true);
}

export function hasAllHardwareCapabilities(
  perms: Partial<HardwarePermissionsMap> | null | undefined,
  keys: ReadonlyArray<HardwarePermissionKey>
): boolean {
  return keys.every((k) => hasHardwareCapability(perms, k));
}

export function hasAnyHardwareCapability(
  perms: Partial<HardwarePermissionsMap> | null | undefined,
  keys: ReadonlyArray<HardwarePermissionKey>
): boolean {
  return keys.some((k) => hasHardwareCapability(perms, k));
}

export const HARDWARE_SCREEN_REQUIRED_CAPABILITIES = {
  dashboard: ['dashboard.view'],
  items: ['items.view'],
  purchases: ['purchases.view'],
  'price-trends': ['reports.view'],
  jobs: ['jobs.view'],
  issues: ['issues.view'],
  returns: ['returns.view'],
  ledger: ['ledger.view'],
  suppliers: ['suppliers.view'],
  staff: ['staff.view', 'permissions.manage'],
} as const satisfies Record<string, ReadonlyArray<HardwarePermissionKey>>;

export type HardwareNavigableScreen = keyof typeof HARDWARE_SCREEN_REQUIRED_CAPABILITIES;

export const HARDWARE_VIEW_ENTRY_KEYS: ReadonlyArray<HardwarePermissionKey> = [
  'dashboard.view',
  'items.view',
  'purchases.view',
  'reports.view',
  'jobs.view',
  'issues.view',
  'returns.view',
  'ledger.view',
  'suppliers.view',
  'staff.view',
  'permissions.manage',
];

export function hasAnyHardwareViewCapability(
  perms: Partial<HardwarePermissionsMap> | null | undefined
): boolean {
  return hasAnyHardwareCapability(perms, HARDWARE_VIEW_ENTRY_KEYS);
}

export function canAccessHardwareScreen(
  perms: Partial<HardwarePermissionsMap> | null | undefined,
  screen: HardwareNavigableScreen
): boolean {
  const required = HARDWARE_SCREEN_REQUIRED_CAPABILITIES[screen];
  return hasAnyHardwareCapability(perms, required);
}

export function getFirstAccessibleHardwareScreen(
  perms: Partial<HardwarePermissionsMap> | null | undefined
): HardwareNavigableScreen | null {
  const ordered: HardwareNavigableScreen[] = [
    'dashboard',
    'items',
    'purchases',
    'price-trends',
    'jobs',
    'issues',
    'returns',
    'ledger',
    'suppliers',
    'staff',
  ];
  for (const s of ordered) {
    if (canAccessHardwareScreen(perms, s)) return s;
  }
  return null;
}

export function formatHardwareCapabilitiesSummary(
  perms: Partial<HardwarePermissionsMap> | null | undefined,
  isSuperAdmin = false
): string[] {
  if (isSuperAdmin) {
    return ['Verified Super Admin (Full Hardware Control)'];
  }
  if (!perms) return ['No Hardware Access (Default Deny)'];

  const labels: string[] = [];
  if (perms['dashboard.view']) labels.push('Dashboard');
  if (perms['items.manage'] || perms['items.archive']) labels.push('Manage Items');
  else if (perms['items.view']) labels.push('View Items');
  if (perms['purchases.create'] || perms['purchases.reverse']) labels.push('Purchases');
  else if (perms['purchases.view']) labels.push('View Purchases');
  if (perms['issues.override_negative']) labels.push('Issues + Override');
  else if (perms['issues.create']) labels.push('Issue Stock');
  else if (perms['issues.view']) labels.push('View Issues');
  if (perms['jobs.manage'] || perms['jobs.complete'] || perms['jobs.reopen']) labels.push('Manage Jobs');
  else if (perms['jobs.view']) labels.push('View Jobs');
  if (perms['returns.create']) labels.push('Returns');
  else if (perms['returns.view']) labels.push('View Returns');
  if (perms['adjustments.create']) labels.push('Adjustments');
  else if (perms['adjustments.view']) labels.push('View Adjustments');
  if (perms['ledger.view']) labels.push('Full Ledger');
  if (perms['reversals.execute']) labels.push('Reversals');
  if (perms['reports.view']) labels.push('Price Trends & Valuation');
  if (perms['suppliers.manage']) labels.push('Manage Suppliers');
  else if (perms['suppliers.view']) labels.push('View Suppliers');
  if (perms['staff.manage']) labels.push('Manage Staff');
  else if (perms['staff.view']) labels.push('View Staff');
  if (perms['permissions.manage']) labels.push('Delegated Permissions');

  return labels.length > 0 ? labels : ['No Hardware Access (Default Deny)'];
}

// ==========================================
// TRUSTED IDENTITY & DELEGATION POLICY VALIDATORS (PURE)
// ==========================================

export interface AuthMapIdentityDoc {
  auth_uid?: string;
  userId?: string;
  email?: string;
  name?: string;
  role?: string;
  status?: string;
}

export interface FirebaseSessionClaimSnapshot {
  uid: string;
  email?: string | null;
  emailVerified?: boolean;
  authMethod?: string | null;
  bhisezStaff?: boolean;
  staffActive?: boolean;
  staffUserId?: string | null;
}

/**
 * Strictly verifies Super Admin authority using:
 * 1. Verified Firebase Auth session (`uid`)
 * 2. Existing ACTIVE `/userAuthMap/{authUid}` bound to `userId` and `auth_uid === authUid`
 * 3. Existing ACTIVE `/users/{userId}` document with matching `id`, `auth_uid`, and (if present) `email`
 * 4. EITHER verified canonical owner email (`luceecode@gmail.com` + `emailVerified === true`)
 *    OR bound canonical Owner UID+Password session (`authMethod === 'uid_password'`, `bhisezStaff === true`,
 *       `staffActive === true`, `staffUserId === 'user_lucee_gmail'`, matching `user_lucee_gmail` + owner email)
 *    OR explicit `super_admin` binding in BOTH `userAuthMap` & `users` (supports UID+Password accounts)
 * Never falls back to unmapped email-only checks or caller-supplied actor properties.
 */
export function isVerifiedHardwareSuperAdminBinding(params: {
  session: FirebaseSessionClaimSnapshot | null | undefined;
  authMap: AuthMapIdentityDoc | null | undefined;
  userDoc: Partial<User> | null | undefined;
}): boolean {
  const { session, authMap, userDoc } = params;
  if (!session || !session.uid) return false;
  if (session.bhisezStaff === true && session.staffActive === false) return false;
  if (!authMap || String(authMap.status || '').toUpperCase() !== 'ACTIVE') return false;
  if (authMap.auth_uid !== session.uid || !authMap.userId) return false;
  if (!userDoc || !userDoc.id || userDoc.id !== authMap.userId) return false;
  if (!isActiveUserRecord(userDoc)) return false;
  if (userDoc.auth_uid && userDoc.auth_uid !== session.uid) return false;

  const sessionEmail = (session.email || '').trim().toLowerCase();
  const userEmail = (userDoc.email || '').trim().toLowerCase();
  const mapEmail = (authMap.email || '').trim().toLowerCase();

  if (sessionEmail && userEmail && sessionEmail !== userEmail) return false;
  if (sessionEmail && mapEmail && sessionEmail !== mapEmail) return false;

  const isCanonicalOwnerIdentity =
    isOwnerEmail(sessionEmail) || isOwnerEmail(userEmail) || isOwnerEmail(mapEmail);

  const isVerifiedCanonicalOwner =
    session.emailVerified === true &&
    isOwnerEmail(sessionEmail) &&
    isOwnerEmail(userEmail) &&
    (!mapEmail || isOwnerEmail(mapEmail));

  const isVerifiedOwnerUidPassword =
    session.authMethod === 'uid_password' &&
    session.bhisezStaff === true &&
    session.staffActive === true &&
    session.staffUserId === 'user_lucee_gmail' &&
    authMap.userId === 'user_lucee_gmail' &&
    userDoc.id === 'user_lucee_gmail' &&
    userDoc.auth_uid === session.uid &&
    isOwnerEmail(userEmail) &&
    (!mapEmail || isOwnerEmail(mapEmail));

  const isExplicitSuperAdmin =
    String(authMap.role || '').trim().toLowerCase() === 'super_admin' &&
    String(userDoc.role || '').trim().toLowerCase() === 'super_admin' &&
    (!isCanonicalOwnerIdentity || session.emailVerified === true || session.authMethod === 'uid_password');

  return isVerifiedCanonicalOwner || isVerifiedOwnerUidPassword || isExplicitSuperAdmin;
}

/**
 * Protects Super Admin targets from ANY permission modification or override,
 * checking `/users/{userId}` AND all matching `/userAuthMap` bindings for `userId`.
 */
export function isTargetSuperAdminAccount(
  targetUser: Partial<User> | null | undefined,
  targetAuthMaps: ReadonlyArray<AuthMapIdentityDoc> = []
): boolean {
  if (!targetUser) return false;
  if (isOwnerEmail(targetUser.email)) return true;
  if (String(targetUser.role || '').trim().toLowerCase() === 'super_admin') return true;
  if (isOwnerEmail(OWNER_ACCOUNT_EMAIL) && targetUser.id === 'user_lucee_gmail') return true;

  for (const am of targetAuthMaps) {
    if (am.userId && targetUser.id && am.userId !== targetUser.id) continue;
    if (isOwnerEmail(am.email)) return true;
    if (String(am.role || '').trim().toLowerCase() === 'super_admin') return true;
  }
  return false;
}

export interface ValidateHardwarePermissionMutationParams {
  callerUserId: string;
  callerIsVerifiedSuperAdmin: boolean;
  callerPermissions: HardwarePermissionsMap;
  targetUser: Partial<User> | null | undefined;
  targetAuthMaps?: ReadonlyArray<AuthMapIdentityDoc>;
  beforePermissions: HardwarePermissionsMap;
  afterPermissions: HardwarePermissionsMap;
  reason: string;
}

/**
 * Validates all delegation, revocation, immutability, and audit rules cleanly
 * so UI forms and Firestore transactions share the exact same authorization math.
 */
export function validateHardwarePermissionMutation(
  params: ValidateHardwarePermissionMutationParams
): {
  changedKeys: HardwarePermissionChangeEntry[];
  grantingAny: boolean;
} {
  const {
    callerUserId,
    callerIsVerifiedSuperAdmin,
    callerPermissions,
    targetUser,
    targetAuthMaps = [],
    beforePermissions,
    afterPermissions,
    reason,
  } = params;

  if (!callerIsVerifiedSuperAdmin && !callerPermissions['permissions.manage']) {
    throw new Error(
      'PERMISSION_DENIED: Managing Hardware permissions requires permissions.manage capability.'
    );
  }

  if (!targetUser || !targetUser.id) {
    throw new Error('TARGET_USER_NOT_FOUND: Linked OrderFlow staff user does not exist.');
  }

  if (isTargetSuperAdminAccount(targetUser, targetAuthMaps)) {
    throw new Error(
      'SUPER_ADMIN_IMMUTABLE: Super Admin hardware authority is identity-bound and cannot be modified or overridden.'
    );
  }

  if (!callerIsVerifiedSuperAdmin && targetUser.id === callerUserId) {
    throw new Error(
      'SELF_PERMISSION_MUTATION_FORBIDDEN: Delegated permission managers cannot modify or revoke their own permissions.'
    );
  }

  const cleanReason = (reason || '').trim();
  if (cleanReason.length < 3) {
    throw new Error(
      'REASON_REQUIRED: Permission assignments and revocations require an audit reason (at least 3 characters).'
    );
  }

  const changedKeys = diffHardwarePermissions(beforePermissions, afterPermissions);
  if (changedKeys.length === 0) {
    throw new Error('NO_PERMISSION_CHANGES: Select at least one permission change to save.');
  }

  const grantingAny = changedKeys.some((c) => c.to === true);
  if (grantingAny && !isActiveUserRecord(targetUser)) {
    throw new Error(
      `TARGET_USER_INACTIVE: Cannot grant Hardware permissions to inactive user "${targetUser.name || targetUser.id}".`
    );
  }

  if (!callerIsVerifiedSuperAdmin) {
    for (const change of changedKeys) {
      if (change.key === 'permissions.manage') {
        throw new Error(
          'DELEGATION_FORBIDDEN: Only a verified Super Admin may grant or revoke permissions.manage.'
        );
      }
      if (!callerPermissions[change.key]) {
        throw new Error(
          `DELEGATION_SCOPE_EXCEEDED: Cannot ${change.to ? 'grant' : 'revoke'} "${change.key}" because it is outside your assigned Hardware permission scope.`
        );
      }
    }
  }

  return { changedKeys, grantingAny };
}
