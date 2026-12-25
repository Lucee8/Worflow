/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import {
  CallableAuthContext,
  OWNER_ACCOUNT_EMAIL,
  ServerSoftDeleteError,
} from './softDeleteCRMQuotation.js';

export const HARDWARE_PERMISSION_KEYS = [
  'dashboard.view',
  'items.view',
  'items.manage',
  'items.archive',
  'items.migrate_legacy',
  'suppliers.view',
  'suppliers.manage',
  'purchases.view',
  'purchases.create',
  'purchases.reverse',
  'issues.view',
  'issues.create',
  'issues.override_negative',
  'jobs.view',
  'jobs.manage',
  'jobs.complete',
  'jobs.reopen',
  'returns.view',
  'returns.create',
  'adjustments.view',
  'adjustments.create',
  'ledger.view',
  'reports.view',
  'reports.export',
  'reversals.execute',
  'staff.view',
  'staff.manage',
  'permissions.manage',
] as const;

export type HardwareServerPermissionKey = (typeof HARDWARE_PERMISSION_KEYS)[number];
export type HardwareServerPermissionsMap = Record<HardwareServerPermissionKey, boolean>;
export type HardwareServerPermissionPreset =
  | 'none'
  | 'viewer'
  | 'storekeeper'
  | 'hardware_manager'
  | 'hardware_admin'
  | 'custom';

export interface HardwareDocSnapshot {
  id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface HardwareQuerySnapshot {
  docs: HardwareDocSnapshot[];
}

export interface HardwareDocRef {
  id: string;
  path: string;
  get(): Promise<HardwareDocSnapshot>;
}

export interface HardwareQueryRef {
  where(fieldPath: string, opStr: '==' | '!=', value: unknown): HardwareQueryRef;
  orderBy(fieldPath: string, directionStr?: 'asc' | 'desc'): HardwareQueryRef;
  limit(limitCount: number): HardwareQueryRef;
  get(): Promise<HardwareQuerySnapshot>;
}

export interface HardwareCollectionRef extends HardwareQueryRef {
  doc(id: string): HardwareDocRef;
}

export interface HardwareServerTransaction {
  get(ref: HardwareDocRef): Promise<HardwareDocSnapshot>;
  set(ref: HardwareDocRef, data: Record<string, unknown>): unknown;
}

export interface HardwareServerFirestoreLike {
  collection(path: string): HardwareCollectionRef;
  doc(path: string): HardwareDocRef;
  runTransaction<T>(fn: (tx: HardwareServerTransaction) => Promise<T>): Promise<T>;
}

export interface HardwareServerDeps {
  db: HardwareServerFirestoreLike;
  serverTimestamp: () => unknown;
  nowMs?: () => number;
}

export interface HardwareLinkedUserDirectoryProjection {
  id: string;
  name: string;
  initials: string;
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'LOCKED';
  is_active: boolean;
  is_super_admin_protected: boolean;
}

export interface HardwareDashboardProjectionResult {
  canViewFinancials: boolean;
  canViewPriceTrends: boolean;
  totalActiveItems: number;
  archivedItemsCount: number;
  totalStockUnits: number;
  distinctCategoriesCount: number;
  reorderCount: number;
  outOfStockCount: number;
  totalInventoryValue: number | null;
  todayDate: string;
  todayPurchasesCount: number;
  todayPurchasesTaxable: number | null;
  todayPurchasesGst: number | null;
  todayIssuesCount: number;
  todayIssuesJobsCount: number;
  todayIssuesCost: number | null;
  pendingJobsCount: number;
  pendingJobsWithZeroStockItemRisk: number;
  pendingJobsDistinctOrdersCount: number;
  recentMovements: Array<{
    id: string;
    ledger_sequence: number;
    item_id: string;
    item_name: string;
    item_unit?: string;
    tx_type: string;
    quantity: number;
    signed_quantity: number;
    transaction_date: string;
    created_at: string;
    negative_stock_override?: boolean;
    unit_cost?: number | null;
    total_cost_excl_gst?: number | null;
  }>;
  pendingJobs: Array<{
    id: string;
    job_number: string;
    article_no: string;
    product_name: string;
    status: string;
    issued_qty_total: number;
    review_required?: boolean;
    net_hardware_cost?: number | null;
  }>;
  priceTrendHighlights: Array<{
    item_id: string;
    item_name: string;
    item_code?: string;
    unit: string;
    latest_unit_cost: number;
    first_purchase_rate: number | null;
    previous_purchase_rate: number | null;
    pct_change_vs_previous: number | null;
    purchase_count: number;
  }>;
}

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function generateSafeId(prefix: string): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = randomBytes(6).toString('hex');
  return `${safePrefix}_${Date.now()}_${suffix}`;
}

function normalizeTimestampToIso(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    const maybeToDate = value as { toDate?: () => Date };
    if (typeof maybeToDate.toDate === 'function') {
      try {
        return maybeToDate.toDate().toISOString();
      } catch {
        return '';
      }
    }
  }
  return '';
}

function getISTDateString(nowMs?: number): string {
  const date = typeof nowMs === 'number' ? new Date(nowMs) : new Date();
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function roundQty(val: number): number {
  return Math.round((Number(val) || 0) * 1000) / 1000;
}

function roundCurrency(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function roundRate(val: number): number {
  return Math.round((Number(val) || 0) * 10000) / 10000;
}

function createEmptyPermissions(): HardwareServerPermissionsMap {
  const map = {} as HardwareServerPermissionsMap;
  for (const key of HARDWARE_PERMISSION_KEYS) {
    map[key] = false;
  }
  return map;
}

function createFullPermissions(): HardwareServerPermissionsMap {
  const map = {} as HardwareServerPermissionsMap;
  for (const key of HARDWARE_PERMISSION_KEYS) {
    map[key] = true;
  }
  return map;
}

function normalizePermissionsMap(
  raw: Record<string, unknown> | null | undefined
): HardwareServerPermissionsMap {
  const out = createEmptyPermissions();
  if (!raw || typeof raw !== 'object') return out;
  for (const key of HARDWARE_PERMISSION_KEYS) {
    out[key] = raw[key] === true;
  }
  return out;
}

function buildPresetPermissions(
  preset: Exclude<HardwareServerPermissionPreset, 'custom'>
): HardwareServerPermissionsMap {
  const perms = createEmptyPermissions();
  if (preset === 'none') return perms;

  const viewerKeys: HardwareServerPermissionKey[] = [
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

  const storekeeperKeys: HardwareServerPermissionKey[] = [
    'items.manage',
    'suppliers.manage',
    'purchases.create',
    'issues.create',
    'returns.create',
    'staff.view',
  ];
  for (const k of storekeeperKeys) perms[k] = true;
  if (preset === 'storekeeper') return perms;

  const managerKeys: HardwareServerPermissionKey[] = [
    'jobs.manage',
    'jobs.complete',
    'adjustments.view',
    'adjustments.create',
    'ledger.view',
    'reports.export',
  ];
  for (const k of managerKeys) perms[k] = true;
  if (preset === 'hardware_manager') return perms;

  const adminKeys: HardwareServerPermissionKey[] = [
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

function inferPresetFromPermissions(
  perms: HardwareServerPermissionsMap
): HardwareServerPermissionPreset {
  const candidates: Array<Exclude<HardwareServerPermissionPreset, 'custom'>> = [
    'none',
    'viewer',
    'storekeeper',
    'hardware_manager',
    'hardware_admin',
  ];
  for (const preset of candidates) {
    const built = buildPresetPermissions(preset);
    if (HARDWARE_PERMISSION_KEYS.every((k) => Boolean(perms[k]) === Boolean(built[k]))) {
      return preset;
    }
  }
  return 'custom';
}

function diffPermissions(
  before: HardwareServerPermissionsMap,
  after: HardwareServerPermissionsMap
): Array<{ key: HardwareServerPermissionKey; from: boolean; to: boolean }> {
  const changes: Array<{ key: HardwareServerPermissionKey; from: boolean; to: boolean }> = [];
  for (const key of HARDWARE_PERMISSION_KEYS) {
    const prevVal = Boolean(before[key]);
    const nextVal = Boolean(after[key]);
    if (prevVal !== nextVal) {
      changes.push({ key, from: prevVal, to: nextVal });
    }
  }
  return changes;
}

function isActiveUserData(userData: Record<string, unknown> | undefined): boolean {
  if (!userData) return false;
  if (userData.deleted === true || userData.is_deleted === true) return false;
  const status = String(userData.status || (userData.is_active === false ? 'INACTIVE' : 'ACTIVE'))
    .trim()
    .toUpperCase();
  if (status !== 'ACTIVE') return false;
  if (userData.is_active === false) return false;
  return true;
}

function isTargetSuperAdminAccountServer(
  targetUserId: string,
  targetUser: Record<string, unknown>,
  targetAuthMaps: ReadonlyArray<Record<string, unknown>> = []
): boolean {
  const email = typeof targetUser.email === 'string' ? targetUser.email.trim().toLowerCase() : '';
  const role = typeof targetUser.role === 'string' ? targetUser.role.trim().toLowerCase() : '';
  if (email === OWNER_ACCOUNT_EMAIL) return true;
  if (role === 'super_admin') return true;
  if (targetUserId === 'user_lucee_gmail') return true;

  for (const am of targetAuthMaps) {
    const amUserId = typeof am.userId === 'string' ? am.userId.trim() : '';
    if (amUserId && amUserId !== targetUserId) continue;
    const amEmail = typeof am.email === 'string' ? am.email.trim().toLowerCase() : '';
    const amRole = typeof am.role === 'string' ? am.role.trim().toLowerCase() : '';
    if (amEmail === OWNER_ACCOUNT_EMAIL || amRole === 'super_admin') return true;
  }
  return false;
}

function buildInitials(name: string): string {
  const parts = String(name || 'U')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

interface VerifiedServerActor {
  authUid: string;
  userId: string;
  name: string;
  email: string;
  role: string;
  isVerifiedSuperAdmin: boolean;
  permissions: HardwareServerPermissionsMap;
}

const OWNER_USER_ID = 'user_lucee_gmail';

interface VerifiedAuthContext {
  uid: string;
  email: string;
  emailVerified: boolean;
  authMethod: string;
  bhisezStaff: boolean;
  staffActive: boolean;
  staffUserId: string;
}

function assertVerifiedAuthContext(
  auth: CallableAuthContext | null | undefined
): VerifiedAuthContext {
  if (!auth || !auth.uid || !VALID_DOC_ID_RE.test(auth.uid)) {
    throw new ServerSoftDeleteError('unauthenticated', 'Authentication is required.');
  }
  if (auth.token?.bhisezStaff === true && auth.token?.staffActive === false) {
    throw new ServerSoftDeleteError('permission-denied', 'Staff account session is inactive.');
  }
  const tokenEmail = typeof auth.token?.email === 'string' ? auth.token.email.trim().toLowerCase() : '';
  const emailVerified = auth.token?.email_verified === true;
  const authMethod = typeof auth.token?.authMethod === 'string' ? auth.token.authMethod : '';
  const bhisezStaff = auth.token?.bhisezStaff === true;
  const staffActive = auth.token?.staffActive === true;
  const staffUserId = typeof auth.token?.staffUserId === 'string' ? auth.token.staffUserId.trim() : '';
  return { uid: auth.uid, email: tokenEmail, emailVerified, authMethod, bhisezStaff, staffActive, staffUserId };
}

function validateActorSnapshots(params: {
  uid: string;
  tokenEmail: string;
  emailVerified: boolean;
  authMethod?: string;
  bhisezStaff?: boolean;
  staffActive?: boolean;
  staffUserId?: string;
  authMapSnap: HardwareDocSnapshot;
  userSnap: HardwareDocSnapshot | null;
  permSnap: HardwareDocSnapshot | null;
  assignmentSnap?: HardwareDocSnapshot | null;
}): VerifiedServerActor {
  const {
    uid,
    tokenEmail,
    emailVerified,
    authMethod = '',
    bhisezStaff = false,
    staffActive = false,
    staffUserId = '',
    authMapSnap,
    userSnap,
    permSnap,
    assignmentSnap = null,
  } = params;
  const isVerifiedOwner = tokenEmail === OWNER_ACCOUNT_EMAIL && emailVerified;

  if (!authMapSnap.exists) {
    if (isVerifiedOwner) {
      return {
        authUid: uid,
        userId: 'user_lucee_gmail',
        name: 'Lucee Code Administrator',
        email: OWNER_ACCOUNT_EMAIL,
        role: 'super_admin',
        isVerifiedSuperAdmin: true,
        permissions: createFullPermissions(),
      };
    }
    throw new ServerSoftDeleteError(
      'permission-denied',
      'User is not registered in /userAuthMap.'
    );
  }

  const mapData = authMapSnap.data() || {};
  if (String(mapData.status || '').toUpperCase() !== 'ACTIVE') {
    throw new ServerSoftDeleteError('permission-denied', 'User auth mapping is not ACTIVE.');
  }
  const mapAuthUid = typeof mapData.auth_uid === 'string' ? mapData.auth_uid.trim() : '';
  if (mapAuthUid !== uid) {
    throw new ServerSoftDeleteError('permission-denied', 'Auth UID does not match /userAuthMap.');
  }
  const mapUserId = typeof mapData.userId === 'string' ? mapData.userId.trim() : '';
  if (!mapUserId || !VALID_DOC_ID_RE.test(mapUserId)) {
    throw new ServerSoftDeleteError('permission-denied', 'Invalid userId in /userAuthMap.');
  }
  const mapEmail = typeof mapData.email === 'string' ? mapData.email.trim().toLowerCase() : '';
  if (mapEmail && tokenEmail && mapEmail !== tokenEmail) {
    throw new ServerSoftDeleteError('permission-denied', 'Authenticated email mismatch in /userAuthMap.');
  }
  const mapRole = typeof mapData.role === 'string' ? mapData.role.trim().toLowerCase() : '';

  if (!userSnap || !userSnap.exists) {
    throw new ServerSoftDeleteError('permission-denied', 'Staff profile record does not exist.');
  }
  const userData = userSnap.data() || {};
  if (!isActiveUserData(userData)) {
    throw new ServerSoftDeleteError('permission-denied', 'Staff account is inactive or suspended.');
  }
  const userAuthUid = typeof userData.auth_uid === 'string' ? userData.auth_uid.trim() : '';
  if (userAuthUid && userAuthUid !== uid) {
    throw new ServerSoftDeleteError('permission-denied', 'Staff auth_uid does not match session.');
  }
  const userEmail = typeof userData.email === 'string' ? userData.email.trim().toLowerCase() : '';
  if (userEmail && tokenEmail && userEmail !== tokenEmail) {
    throw new ServerSoftDeleteError('permission-denied', 'Authenticated email mismatch in /users.');
  }
  const userRole = typeof userData.role === 'string' ? userData.role.trim().toLowerCase() : mapRole;
  if (
    mapRole &&
    userRole &&
    mapRole !== userRole &&
    !(isVerifiedOwner && ['admin', 'super_admin'].includes(userRole))
  ) {
    throw new ServerSoftDeleteError('permission-denied', 'Role mismatch between /userAuthMap and /users.');
  }

  const userDocId = typeof userData.id === 'string' ? userData.id.trim() : '';
  const isVerifiedUidPasswordStaffClaims =
    authMethod === 'uid_password' &&
    bhisezStaff === true &&
    staffActive === true &&
    staffUserId === mapUserId;
  const isVerifiedOwnerUidPassword =
    isVerifiedUidPasswordStaffClaims &&
    mapUserId === OWNER_USER_ID &&
    (!userDocId || userDocId === OWNER_USER_ID) &&
    userAuthUid === uid &&
    userEmail === OWNER_ACCOUNT_EMAIL &&
    (!mapEmail || mapEmail === OWNER_ACCOUNT_EMAIL);
  const isCanonicalOwnerIdentity =
    tokenEmail === OWNER_ACCOUNT_EMAIL ||
    mapEmail === OWNER_ACCOUNT_EMAIL ||
    userEmail === OWNER_ACCOUNT_EMAIL ||
    mapUserId === OWNER_USER_ID;
  const assignmentRole =
    assignmentSnap?.exists && typeof assignmentSnap.data()?.roleId === 'string'
      ? String(assignmentSnap.data()?.roleId).trim().toLowerCase()
      : '';
  const isVerifiedSuperAdmin =
    isVerifiedOwner ||
    isVerifiedOwnerUidPassword ||
    (mapRole === 'super_admin' &&
      userRole === 'super_admin' &&
      (!assignmentRole || assignmentRole === 'super_admin') &&
      (!isCanonicalOwnerIdentity || emailVerified || isVerifiedUidPasswordStaffClaims));

  let permissions = createEmptyPermissions();
  if (isVerifiedSuperAdmin) {
    permissions = createFullPermissions();
  } else if (permSnap && permSnap.exists) {
    const permData = permSnap.data() || {};
    if (String(permData.status || '').toUpperCase() === 'ACTIVE') {
      permissions = normalizePermissionsMap(
        (permData.permissions as Record<string, unknown>) || undefined
      );
    }
  }

  const resolvedName =
    (typeof userData.name === 'string' && userData.name.trim()) ||
    (typeof mapData.name === 'string' && mapData.name.trim()) ||
    tokenEmail ||
    mapUserId;

  return {
    authUid: uid,
    userId: mapUserId,
    name: resolvedName,
    email: userEmail || mapEmail || tokenEmail,
    role: isVerifiedSuperAdmin ? 'super_admin' : userRole || mapRole || 'staff',
    isVerifiedSuperAdmin,
    permissions,
  };
}

async function resolveVerifiedActor(
  auth: CallableAuthContext | null | undefined,
  db: HardwareServerFirestoreLike
): Promise<VerifiedServerActor> {
  const { uid, email, emailVerified, authMethod, bhisezStaff, staffActive, staffUserId } =
    assertVerifiedAuthContext(auth);
  const authMapSnap = await db.doc(`userAuthMap/${uid}`).get();
  if (!authMapSnap.exists) {
    return validateActorSnapshots({
      uid,
      tokenEmail: email,
      emailVerified,
      authMethod,
      bhisezStaff,
      staffActive,
      staffUserId,
      authMapSnap,
      userSnap: null,
      permSnap: null,
    });
  }
  const mapUserId = String(authMapSnap.data()?.userId || '').trim();
  if (!mapUserId || !VALID_DOC_ID_RE.test(mapUserId)) {
    throw new ServerSoftDeleteError('permission-denied', 'Invalid userId in /userAuthMap.');
  }
  const [userSnap, permSnap, assignmentSnap] = await Promise.all([
    db.doc(`users/${mapUserId}`).get(),
    db.doc(`mrp_hardware_permissions/${mapUserId}`).get(),
    db.doc(`userRoleAssignments/${mapUserId}`).get(),
  ]);
  return validateActorSnapshots({
    uid,
    tokenEmail: email,
    emailVerified,
    authMethod,
    bhisezStaff,
    staffActive,
    staffUserId,
    authMapSnap,
    userSnap,
    permSnap,
    assignmentSnap,
  });
}

async function resolveVerifiedActorInTx(
  tx: HardwareServerTransaction,
  auth: CallableAuthContext | null | undefined,
  db: HardwareServerFirestoreLike
): Promise<VerifiedServerActor> {
  const { uid, email, emailVerified, authMethod, bhisezStaff, staffActive, staffUserId } =
    assertVerifiedAuthContext(auth);
  const authMapSnap = await tx.get(db.doc(`userAuthMap/${uid}`));
  if (!authMapSnap.exists) {
    return validateActorSnapshots({
      uid,
      tokenEmail: email,
      emailVerified,
      authMethod,
      bhisezStaff,
      staffActive,
      staffUserId,
      authMapSnap,
      userSnap: null,
      permSnap: null,
    });
  }
  const mapUserId = String(authMapSnap.data()?.userId || '').trim();
  if (!mapUserId || !VALID_DOC_ID_RE.test(mapUserId)) {
    throw new ServerSoftDeleteError('permission-denied', 'Invalid userId in /userAuthMap.');
  }
  const [userSnap, permSnap, assignmentSnap] = await Promise.all([
    tx.get(db.doc(`users/${mapUserId}`)),
    tx.get(db.doc(`mrp_hardware_permissions/${mapUserId}`)),
    tx.get(db.doc(`userRoleAssignments/${mapUserId}`)),
  ]);
  return validateActorSnapshots({
    uid,
    tokenEmail: email,
    emailVerified,
    authMethod,
    bhisezStaff,
    staffActive,
    staffUserId,
    authMapSnap,
    userSnap,
    permSnap,
    assignmentSnap,
  });
}

/**
 * 1. Sanitized Server-Side Dashboard Projection
 * Never exposes unrestricted `mrp_hardware`, `mrp_hardware_ledger`, or `mrp_hardware_jobs`
 * documents or financial values to `dashboard.view`-only users.
 */
export async function executeGetHardwareDashboardProjection(
  auth: CallableAuthContext | null | undefined,
  deps: HardwareServerDeps
): Promise<HardwareDashboardProjectionResult> {
  const actor = await resolveVerifiedActor(auth, deps.db);
  if (!actor.isVerifiedSuperAdmin && !actor.permissions['dashboard.view']) {
    throw new ServerSoftDeleteError(
      'permission-denied',
      'Hardware capability "dashboard.view" is required to read Hardware Dashboard projection.'
    );
  }

  const canViewFinancials =
    actor.isVerifiedSuperAdmin ||
    actor.permissions['reports.view'] ||
    actor.permissions['purchases.view'] ||
    actor.permissions['ledger.view'];
  const canViewPriceTrends = actor.isVerifiedSuperAdmin || actor.permissions['reports.view'];
  const canViewJobCosts = canViewFinancials || actor.permissions['jobs.view'];

  const todayDate = getISTDateString(deps.nowMs ? deps.nowMs() : undefined);

  const [itemsSnap, jobsSnap, recentLedgerSnap, todayLedgerSnap] = await Promise.all([
    deps.db.collection('mrp_hardware').get(),
    deps.db.collection('mrp_hardware_jobs').get(),
    deps.db
      .collection('mrp_hardware_ledger')
      .orderBy('created_at', 'desc')
      .limit(20)
      .get(),
    deps.db
      .collection('mrp_hardware_ledger')
      .where('transaction_date', '==', todayDate)
      .limit(200)
      .get(),
  ]);

  const itemUnitById = new Map<string, string>();
  const items: Array<Record<string, unknown>> = itemsSnap.docs.map((d) => {
    const data = d.data() || {};
    itemUnitById.set(d.id, String(data.unit || 'pcs'));
    return { id: d.id, ...data };
  });

  const activeItems = items.filter((it) => it.is_archived !== true);
  const archivedItemsCount = items.length - activeItems.length;

  let totalStockUnits = 0;
  let reorderCount = 0;
  let outOfStockCount = 0;
  let totalInventoryValue = 0;
  const categories = new Set<string>();

  for (const it of activeItems as Array<Record<string, unknown>>) {
    const stock = roundQty(Number(it.available_stock) || 0);
    const threshold = roundQty(Number(it.low_threshold) || 0);
    totalStockUnits = roundQty(totalStockUnits + Math.max(0, stock));
    if (typeof it.category === 'string' && it.category) {
      categories.add(it.category);
    }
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

  const jobs = jobsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<
    Record<string, unknown>
  >;
  const pendingJobsRaw = jobs.filter((j) => j.status === 'Active');
  const pendingOrders = new Set(
    pendingJobsRaw
      .map((j) => (typeof j.order_id === 'string' ? j.order_id : ''))
      .filter(Boolean)
  );
  const pendingJobs = pendingJobsRaw.slice(0, 12).map((j) => ({
    id: String(j.id),
    job_number: String(j.job_number || ''),
    article_no: String(j.article_no || ''),
    product_name: String(j.product_name || ''),
    status: String(j.status || 'Active'),
    issued_qty_total: roundQty(Number(j.issued_qty_total) || 0),
    review_required: Boolean(j.review_required),
    net_hardware_cost: canViewJobCosts ? roundCurrency(Number(j.net_hardware_cost) || 0) : null,
  }));

  const todayTxs = todayLedgerSnap.docs.map((d) => ({
    id: d.id,
    ...(d.data() || {}),
  })) as Array<Record<string, unknown>>;
  const reversedTodayIds = new Set(
    todayTxs
      .filter((t) => t.tx_type === 'REVERSAL' && typeof t.reversed_tx_id === 'string' && t.reversed_tx_id)
      .map((t) => String(t.reversed_tx_id))
  );
  const todayPurchases = todayTxs.filter(
    (t) => t.tx_type === 'PURCHASE' && !reversedTodayIds.has(String(t.id))
  );
  const todayIssues = todayTxs.filter(
    (t) => t.tx_type === 'ISSUE' && !reversedTodayIds.has(String(t.id))
  );

  const recentMovements = recentLedgerSnap.docs.map((d) => {
    const t = (d.data() || {}) as Record<string, unknown>;
    const itemId = String(t.item_id || '');
    return {
      id: d.id,
      ledger_sequence: Number(t.ledger_sequence) || 0,
      item_id: itemId,
      item_name: String(t.item_name || ''),
      item_unit: itemUnitById.get(itemId) || 'pcs',
      tx_type: String(t.tx_type || ''),
      quantity: roundQty(Number(t.quantity) || 0),
      signed_quantity: roundQty(Number(t.signed_quantity) || 0),
      transaction_date: String(t.transaction_date || ''),
      created_at: String(t.created_at || ''),
      negative_stock_override: Boolean(t.negative_stock_override),
      unit_cost: canViewFinancials ? roundRate(Number(t.unit_cost) || 0) : null,
      total_cost_excl_gst: canViewFinancials
        ? roundCurrency(Number(t.total_cost_excl_gst) || 0)
        : null,
    };
  });

  const priceTrendHighlights = canViewPriceTrends
    ? (activeItems as Array<Record<string, unknown>>)
        .filter((it) => (Number(it.purchase_count) || 0) > 0)
        .slice(0, 6)
        .map((it) => {
          const latest = roundRate(Number(it.latest_unit_cost ?? it.avg_unit_cost) || 0);
          const prev =
            typeof it.previous_purchase_rate === 'number'
              ? roundRate(it.previous_purchase_rate)
              : null;
          const pct = prev && prev > 0 ? Math.round(((latest - prev) / prev) * 1000) / 10 : null;
          return {
            item_id: String(it.id),
            item_name: String(it.name || ''),
            item_code:
              typeof it.item_code_normalized === 'string'
                ? it.item_code_normalized
                : typeof it.item_code === 'string'
                ? it.item_code
                : undefined,
            unit: String(it.unit || 'pcs'),
            latest_unit_cost: latest,
            first_purchase_rate:
              typeof it.first_purchase_rate === 'number'
                ? roundRate(it.first_purchase_rate)
                : null,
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
      ? roundCurrency(
          todayPurchases.reduce((s, t) => s + (Number(t.total_cost_excl_gst) || 0), 0)
        )
      : null,
    todayPurchasesGst: canViewFinancials
      ? roundCurrency(todayPurchases.reduce((s, t) => s + (Number(t.gst_amount) || 0), 0))
      : null,
    todayIssuesCount: todayIssues.length,
    todayIssuesJobsCount: new Set(
      todayIssues.map((t) => (typeof t.job_id === 'string' ? t.job_id : '')).filter(Boolean)
    ).size,
    todayIssuesCost: canViewFinancials
      ? roundCurrency(todayIssues.reduce((s, t) => s + (Number(t.total_cost_excl_gst) || 0), 0))
      : null,
    pendingJobsCount: pendingJobsRaw.length,
    pendingJobsWithZeroStockItemRisk:
      outOfStockCount > 0 ? Math.min(pendingJobsRaw.length, outOfStockCount) : 0,
    pendingJobsDistinctOrdersCount: pendingOrders.size,
    recentMovements,
    pendingJobs,
    priceTrendHighlights,
  };
}

/**
 * 2. Sanitized Server-Side Linked Users Directory
 * Preserves Admin-only restriction on /userAuthMap while enabling delegated
 * `permissions.manage` / `staff.manage` lookups without returning PII.
 */
export async function executeGetHardwareLinkedUsersDirectory(
  auth: CallableAuthContext | null | undefined,
  deps: HardwareServerDeps
): Promise<{ users: HardwareLinkedUserDirectoryProjection[] }> {
  const actor = await resolveVerifiedActor(auth, deps.db);
  if (
    !actor.isVerifiedSuperAdmin &&
    !actor.permissions['permissions.manage'] &&
    !actor.permissions['staff.manage']
  ) {
    throw new ServerSoftDeleteError(
      'permission-denied',
      'Hardware capability "permissions.manage" or "staff.manage" is required to list linked staff.'
    );
  }

  const [usersSnap, authMapsSnap] = await Promise.all([
    deps.db.collection('users').get(),
    deps.db.collection('userAuthMap').get(),
  ]);

  const authMapsByUserId = new Map<string, Array<Record<string, unknown>>>();
  for (const d of authMapsSnap.docs) {
    const am = d.data() || {};
    const userId = typeof am.userId === 'string' ? am.userId.trim() : '';
    if (!userId) continue;
    const list = authMapsByUserId.get(userId) || [];
    list.push(am);
    authMapsByUserId.set(userId, list);
  }

  const users: HardwareLinkedUserDirectoryProjection[] = usersSnap.docs
    .map((d) => {
      const raw = d.data() || {};
      const activeFlag = isActiveUserData(raw);
      const rawStatus = String(raw.status || (activeFlag ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
      const normalizedStatus: HardwareLinkedUserDirectoryProjection['status'] =
        rawStatus === 'SUSPENDED' || rawStatus === 'LOCKED' || rawStatus === 'INACTIVE'
          ? rawStatus
          : activeFlag
          ? 'ACTIVE'
          : 'INACTIVE';
      const name = String(raw.name || 'Unnamed Staff');
      const initials = String(raw.initials || buildInitials(name));
      const matchingMaps = authMapsByUserId.get(d.id) || [];
      return {
        id: d.id,
        name,
        initials,
        status: normalizedStatus,
        is_active: activeFlag,
        is_super_admin_protected: isTargetSuperAdminAccountServer(d.id, raw, matchingMaps),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return { users };
}

/**
 * 3. Server-Side Authorized Permission Assignment & Revocation
 * Replaces client-side `/userAuthMap` query for delegated managers and writes
 * `SERVER_VERIFIED` Activity Timeline proof + immutable `mrp_hardware_permission_logs` + `auditLogs`.
 */
export async function executeUpsertHardwareUserPermissions(
  auth: CallableAuthContext | null | undefined,
  rawData: {
    target_user_id?: unknown;
    permissions?: unknown;
    reason?: unknown;
  } | null | undefined,
  deps: HardwareServerDeps
): Promise<{
  profile: Record<string, unknown>;
  log: Record<string, unknown>;
}> {
  assertVerifiedAuthContext(auth);

  const targetUserId =
    typeof rawData?.target_user_id === 'string' ? rawData.target_user_id.trim() : '';
  if (!targetUserId || !VALID_DOC_ID_RE.test(targetUserId)) {
    throw new ServerSoftDeleteError(
      'invalid-argument',
      'TARGET_USER_REQUIRED: A valid target_user_id is required.'
    );
  }

  const cleanReason = typeof rawData?.reason === 'string' ? rawData.reason.trim() : '';
  if (cleanReason.length < 3) {
    throw new ServerSoftDeleteError(
      'invalid-argument',
      'REASON_REQUIRED: Permission assignments and revocations require a reason (at least 3 characters).'
    );
  }

  if (!rawData?.permissions || typeof rawData.permissions !== 'object' || Array.isArray(rawData.permissions)) {
    throw new ServerSoftDeleteError(
      'invalid-argument',
      'INVALID_PERMISSIONS: permissions object is required.'
    );
  }

  const normalizedAfter = normalizePermissionsMap(rawData.permissions as Record<string, unknown>);
  const resolvedPreset = inferPresetFromPermissions(normalizedAfter);

  // Pre-query /userAuthMap docs linked to targetUserId so they are re-read cleanly inside Phase-1 tx
  const targetAuthMapQuerySnap = await deps.db
    .collection('userAuthMap')
    .where('userId', '==', targetUserId)
    .get();
  const candidateAuthMapIds = Array.from(
    new Set(targetAuthMapQuerySnap.docs.map((d) => d.id).filter(Boolean))
  );

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();

  return deps.db.runTransaction(async (tx) => {
    // PHASE 1: ALL READS BEFORE ANY WRITES
    const caller = await resolveVerifiedActorInTx(tx, auth, deps.db);
    if (!caller.isVerifiedSuperAdmin && !caller.permissions['permissions.manage']) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        'PERMISSION_DENIED: Managing Hardware permissions requires permissions.manage capability.'
      );
    }

    const targetUserRef = deps.db.doc(`users/${targetUserId}`);
    const targetPermRef = deps.db.doc(`mrp_hardware_permissions/${targetUserId}`);
    const [targetUserSnap, targetPermSnap, ...targetAuthMapSnaps] = await Promise.all([
      tx.get(targetUserRef),
      tx.get(targetPermRef),
      ...candidateAuthMapIds.map((id) => tx.get(deps.db.doc(`userAuthMap/${id}`))),
    ]);

    if (!targetUserSnap.exists) {
      throw new ServerSoftDeleteError(
        'not-found',
        'TARGET_USER_NOT_FOUND: Linked OrderFlow staff user does not exist.'
      );
    }
    const targetUserData = targetUserSnap.data() || {};

    const targetAuthMaps: Array<Record<string, unknown>> = targetAuthMapSnaps
      .filter((s) => s.exists)
      .map((s) => s.data() || {});

    const targetAuthUid =
      typeof targetUserData.auth_uid === 'string' ? targetUserData.auth_uid.trim() : '';
    if (targetAuthUid && VALID_DOC_ID_RE.test(targetAuthUid) && !candidateAuthMapIds.includes(targetAuthUid)) {
      const extraSnap = await tx.get(deps.db.doc(`userAuthMap/${targetAuthUid}`));
      if (extraSnap.exists) {
        targetAuthMaps.push(extraSnap.data() || {});
      }
    }

    if (isTargetSuperAdminAccountServer(targetUserId, targetUserData, targetAuthMaps)) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        'SUPER_ADMIN_IMMUTABLE: Super Admin hardware authority is identity-bound and cannot be modified or overridden.'
      );
    }

    if (!caller.isVerifiedSuperAdmin && targetUserId === caller.userId) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        'SELF_PERMISSION_MUTATION_FORBIDDEN: Delegated permission managers cannot modify or revoke their own permissions.'
      );
    }

    const beforeExists = targetPermSnap.exists;
    const beforeRaw = beforeExists ? targetPermSnap.data() || {} : null;
    const beforeIsActive =
      Boolean(beforeRaw) && String(beforeRaw?.status || 'ACTIVE').toUpperCase() === 'ACTIVE';
    const beforePermissions = beforeIsActive
      ? normalizePermissionsMap((beforeRaw?.permissions as Record<string, unknown>) || undefined)
      : createEmptyPermissions();
    const presetBefore: HardwareServerPermissionPreset = beforeIsActive
      ? ((beforeRaw?.preset as HardwareServerPermissionPreset) ||
        inferPresetFromPermissions(beforePermissions))
      : 'none';
    const versionBefore = beforeRaw ? Number(beforeRaw.version || 0) : 0;
    const versionAfter = versionBefore + 1;

    const changedKeys = diffPermissions(beforePermissions, normalizedAfter);
    if (changedKeys.length === 0) {
      throw new ServerSoftDeleteError(
        'invalid-argument',
        'NO_PERMISSION_CHANGES: Select at least one permission change to save.'
      );
    }

    const grantingAny = changedKeys.some((c) => c.to === true);
    if (grantingAny && !isActiveUserData(targetUserData)) {
      throw new ServerSoftDeleteError(
        'permission-denied',
        `TARGET_USER_INACTIVE: Cannot grant Hardware permissions to inactive user "${String(
          targetUserData.name || targetUserId
        )}".`
      );
    }

    if (!caller.isVerifiedSuperAdmin) {
      for (const change of changedKeys) {
        if (change.key === 'permissions.manage') {
          throw new ServerSoftDeleteError(
            'permission-denied',
            'DELEGATION_FORBIDDEN: Only a verified Super Admin may grant or revoke permissions.manage.'
          );
        }
        if (!caller.permissions[change.key]) {
          throw new ServerSoftDeleteError(
            'permission-denied',
            `DELEGATION_SCOPE_EXCEEDED: Cannot ${change.to ? 'grant' : 'revoke'} "${change.key}" because it is outside your assigned Hardware permission scope.`
          );
        }
      }
    }

    const anyEnabledAfter = HARDWARE_PERMISSION_KEYS.some((k) => normalizedAfter[k] === true);
    const nextStatus = anyEnabledAfter ? 'ACTIVE' : 'REVOKED';

    const logId = generateSafeId('hwperm_log');
    const auditId = generateSafeId('audit_hwperm');
    const activityId = generateSafeId('act');
    const targetName = String(targetUserData.name || targetUserId);
    const targetEmail = String(targetUserData.email || '');

    const profileDoc: Record<string, unknown> = {
      id: targetUserId,
      user_id: targetUserId,
      status: nextStatus,
      preset: resolvedPreset,
      permissions: normalizedAfter,
      version: versionAfter,
      updated_at: nowIso,
      updated_by: caller.userId,
      updated_by_auth_uid: caller.authUid,
      updated_by_name: caller.name,
      reason: cleanReason,
    };

    const logDoc: Record<string, unknown> = {
      id: logId,
      target_user_id: targetUserId,
      target_user_name: targetName,
      target_user_email: targetEmail,
      actor_user_id: caller.userId,
      actor_auth_uid: caller.authUid,
      actor_name: caller.name,
      preset_before: presetBefore,
      preset_after: resolvedPreset,
      permissions_before: beforePermissions,
      permissions_after: normalizedAfter,
      changed_keys: changedKeys,
      version_before: versionBefore,
      version_after: versionAfter,
      reason: cleanReason,
      created_at: nowIso,
    };

    const activityDoc: Record<string, unknown> = {
      id: activityId,
      module: 'mrp',
      action: beforeExists ? 'UPDATE' : 'CREATE',
      entityType: 'mrp_hardware_permissions',
      entityId: targetUserId,
      entityLabel: targetName.slice(0, 240),
      actorAuthUid: caller.authUid,
      actorUserId: caller.userId,
      actorName: caller.name.slice(0, 120),
      actorEmail: caller.email.slice(0, 180),
      actorRole: caller.role.slice(0, 40),
      summary: `Updated Hardware permissions for ${targetName} (${changedKeys.length} capability change${changedKeys.length === 1 ? '' : 's'}): ${cleanReason}`.slice(0, 500),
      proof: {
        collection: 'mrp_hardware_permissions',
        documentId: targetUserId,
      },
      changes: changedKeys.slice(0, 20).map((c) => ({
        field: `permissions.${c.key}`,
        from: c.from,
        to: c.to,
      })),
      metadata: {
        presetBefore,
        presetAfter: resolvedPreset,
        versionAfter,
        targetUserId,
      },
      verificationStatus: 'SERVER_VERIFIED',
      source: 'server_trusted',
      createdAt: deps.serverTimestamp(),
    };

    const auditDoc: Record<string, unknown> = {
      id: auditId,
      event_type: 'PERMISSION_CHANGED',
      user_id: caller.userId,
      user_email: caller.email.slice(0, 180),
      user_role: caller.role.slice(0, 40),
      target_resource: `mrp_hardware_permissions/${targetUserId}`,
      details: `Changed ${changedKeys.length} Hardware capability key(s) for ${targetName} (${presetBefore} -> ${resolvedPreset}). Reason: ${cleanReason}`.slice(0, 1000),
      timestamp: deps.serverTimestamp(),
    };

    // PHASE 2: ATOMIC WRITES
    tx.set(targetPermRef, {
      ...profileDoc,
      updated_at_server: deps.serverTimestamp(),
    });
    tx.set(deps.db.doc(`mrp_hardware_permission_logs/${logId}`), {
      ...logDoc,
      created_at_server: deps.serverTimestamp(),
    });
    tx.set(deps.db.doc(`auditLogs/${auditId}`), auditDoc);
    tx.set(deps.db.doc(`activityTimeline/${activityId}`), activityDoc);

    return {
      profile: profileDoc,
      log: logDoc,
    };
  });
}

/**
 * 4. Server-Side Manager/Admin Order Review Flagging on Linked Hardware Jobs
 * Allows verified `manager`, `admin`, and `super_admin` to set ONLY review flag metadata
 * when linked OrderFlow orders are modified/deleted/trashed without granting general read access
 * to `mrp_hardware_jobs`.
 */
export async function executeFlagLinkedHardwareJobsForOrderEvent(
  auth: CallableAuthContext | null | undefined,
  rawData: {
    orderId?: unknown;
    reason?: unknown;
  } | null | undefined,
  deps: HardwareServerDeps
): Promise<{ flaggedJobIds: string[] }> {
  const actor = await resolveVerifiedActor(auth, deps.db);
  if (
    !actor.isVerifiedSuperAdmin &&
    !['super_admin', 'admin', 'manager'].includes(actor.role)
  ) {
    throw new ServerSoftDeleteError(
      'permission-denied',
      'Only verified manager, admin, or super_admin may flag linked Hardware jobs for review.'
    );
  }

  const cleanOrderId =
    typeof rawData?.orderId === 'string' ? rawData.orderId.trim() : '';
  const cleanReason =
    typeof rawData?.reason === 'string' ? rawData.reason.trim() : '';
  if (!cleanOrderId || !VALID_DOC_ID_RE.test(cleanOrderId) || !cleanReason) {
    throw new ServerSoftDeleteError(
      'invalid-argument',
      'A valid orderId and reason are required to flag linked Hardware jobs.'
    );
  }

  const [byOrderSnap, byDocSnap] = await Promise.all([
    deps.db.collection('mrp_hardware_jobs').where('order_id', '==', cleanOrderId).get(),
    deps.db.collection('mrp_hardware_jobs').where('order_doc_id', '==', cleanOrderId).get(),
  ]);

  const jobIds = Array.from(
    new Set([...byOrderSnap.docs.map((d) => d.id), ...byDocSnap.docs.map((d) => d.id)])
  );
  if (jobIds.length === 0) {
    return { flaggedJobIds: [] };
  }

  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();

  const flaggedJobIds = await deps.db.runTransaction(async (tx) => {
    const refs = jobIds.map((id) => deps.db.doc(`mrp_hardware_jobs/${id}`));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const updatedIds: string[] = [];

    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i];
      if (!snap.exists) continue;
      const current = snap.data() || {};
      const existingReason =
        typeof current.review_reason === 'string' ? current.review_reason : '';
      const combinedReason =
        current.review_required === true && existingReason && !existingReason.includes(cleanReason)
          ? `${existingReason} | ${cleanReason}`.slice(0, 400)
          : cleanReason.slice(0, 400);

      tx.set(refs[i], {
        ...current,
        review_required: true,
        review_reason: combinedReason,
        updated_at: nowIso,
        updated_by: actor.userId,
      });
      updatedIds.push(snap.id);
    }
    return updatedIds;
  });

  return { flaggedJobIds };
}
