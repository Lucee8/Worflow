/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { isActiveUserRecord, isOwnerEmail, isWoodMrpOperator } from '../permissions';
import { User } from '../types';

export const WOOD_PROTECTED_FEED_KEYS = [
  'woodSuppliers',
  'woodLedger',
  'woodAllocations',
  'purchaseRequisitions',
] as const;

export type WoodProtectedFeedKey = (typeof WOOD_PROTECTED_FEED_KEYS)[number];

export interface FirebaseAuthSessionSnapshot {
  uid: string | null;
  email?: string | null;
  emailVerified?: boolean;
}

export interface AuthMapIdentitySnapshot {
  auth_uid?: string;
  userId?: string;
  email?: string;
  role?: string;
  status?: string;
}

export type WoodProtectedFeedGateReason =
  | 'authorized_bootstrap_owner'
  | 'authorized_mapped_wood_operator'
  | 'unauthorized_role'
  | 'missing_firebase_auth'
  | 'awaiting_auth_map'
  | 'invalid_or_stale_auth_map';

export interface WoodProtectedFeedEvaluation {
  canSubscribeWoodProtectedFeeds: boolean;
  shouldObserveAuthMap: boolean;
  reason: WoodProtectedFeedGateReason;
}

const WOOD_OPERATOR_ROLE_SET = new Set(['super_admin', 'admin', 'wood_tab_manager']);
const ACTIVE_STAFF_ROLE_SET = new Set([
  'super_admin',
  'admin',
  'manager',
  'wood_tab_manager',
  'cnc_workshop',
  'cnc_manager',
  'carpenter',
  'polish_person',
  'qc_staff',
]);

function normalizeRole(role?: string | null): string {
  return String(role || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function hasCustomWoodMrpPermission(user?: User | null): boolean {
  if (!user || !Array.isArray(user.permissions)) return false;
  return user.permissions.some((perm) => {
    const clean = String(perm || '').trim().toLowerCase();
    return clean === 'mrp' || clean === '*';
  });
}

/**
 * Mirrors Firestore `isBootstrapAdmin()` rule:
 * verified Firebase Auth session with canonical owner email (`luceecode@gmail.com`).
 */
export function isBootstrapOwnerFirebaseSession(
  session: FirebaseAuthSessionSnapshot | null | undefined
): boolean {
  return Boolean(
    session &&
      session.uid &&
      session.emailVerified === true &&
      isOwnerEmail(session.email)
  );
}

/**
 * Validates that a `/userAuthMap/{uid}` document satisfies Firestore `isWoodOperator()`
 * requirements for non-owner Wood MRP operators (`wood_tab_manager`, `manager` with `mrp`,
 * or non-bootstrap `admin` / `super_admin`).
 */
export function doesAuthMapSatisfyWoodOperatorRules(params: {
  firebaseAuthUid: string | null | undefined;
  firebaseAuthEmail?: string | null;
  currentUser: User | null | undefined;
  authMap: AuthMapIdentitySnapshot | null | undefined;
}): boolean {
  const { firebaseAuthUid, firebaseAuthEmail, currentUser, authMap } = params;
  if (!firebaseAuthUid || !currentUser || !isWoodMrpOperator(currentUser)) {
    return false;
  }
  if (!authMap) {
    return false;
  }
  // Firestore rules check `authMap().status == 'ACTIVE'` and `authMap().auth_uid == request.auth.uid`
  if (authMap.status !== 'ACTIVE') {
    return false;
  }
  if (authMap.auth_uid !== firebaseAuthUid || !authMap.userId) {
    return false;
  }
  if (currentUser.id && authMap.userId !== currentUser.id) {
    return false;
  }

  const sessionEmail = String(firebaseAuthEmail || '').trim().toLowerCase();
  const mapEmail = String(authMap.email || '').trim().toLowerCase();
  if (sessionEmail && mapEmail && sessionEmail !== mapEmail) {
    return false;
  }

  const mapRole = normalizeRole(authMap.role);
  const userRole = normalizeRole(currentUser.role);
  if (!mapRole || !ACTIVE_STAFF_ROLE_SET.has(mapRole)) {
    return false;
  }

  // `isAdmin()` or `wood_tab_manager` match in `isWoodOperator()`
  if (WOOD_OPERATOR_ROLE_SET.has(mapRole) && WOOD_OPERATOR_ROLE_SET.has(userRole)) {
    return true;
  }

  // `hasCustomWoodMrpPermission()` in `isWoodOperator()` allows custom-MRP users (e.g. manager + 'mrp')
  if (hasCustomWoodMrpPermission(currentUser) && (!userRole || mapRole === userRole)) {
    return true;
  }

  return false;
}

/**
 * Determines whether an active, signed-in, email-matched user has a missing or out-of-sync
 * `/userAuthMap/{uid}` record that can be safely reconciled without altering suspended mappings.
 */
export function shouldAttemptAuthMapSyncForOperator(params: {
  firebaseAuthUid: string | null | undefined;
  firebaseAuthEmail?: string | null;
  currentUser: User | null | undefined;
  authMapLoaded: boolean;
  authMap: AuthMapIdentitySnapshot | null | undefined;
}): boolean {
  const { firebaseAuthUid, firebaseAuthEmail, currentUser, authMapLoaded, authMap } = params;
  if (!firebaseAuthUid || !authMapLoaded || !currentUser?.id || !isActiveUserRecord(currentUser)) {
    return false;
  }

  const sessionEmail = String(firebaseAuthEmail || '').trim().toLowerCase();
  const userEmail = String(currentUser.email || '').trim().toLowerCase();
  const userLoginNorm = String(currentUser.login_id_normalized || currentUser.login_id || '')
    .trim()
    .toLowerCase();
  const isInternalLoginEmail = sessionEmail.endsWith('@staff.bhisesworkshop.local');
  if (isInternalLoginEmail) {
    const loginLocal = sessionEmail.slice(0, -'@staff.bhisesworkshop.local'.length);
    if (userLoginNorm && loginLocal !== userLoginNorm) {
      return false;
    }
  } else if (sessionEmail && userEmail && sessionEmail !== userEmail) {
    return false;
  }

  if (!authMap) {
    return true;
  }

  // Never auto-reactivate an inactive/suspended/locked mapping
  if (String(authMap.status || '').toUpperCase() !== 'ACTIVE') {
    return false;
  }

  const mapRole = normalizeRole(authMap.role);
  const userRole = normalizeRole(currentUser.role);
  return (
    authMap.auth_uid !== firebaseAuthUid ||
    authMap.userId !== currentUser.id ||
    (Boolean(userRole) && mapRole !== userRole)
  );
}

/**
 * Evaluates whether `MaterialRequirementPlanning` may start Firestore realtime listeners
 * for the 4 Wood-operator-protected collections:
 * - `mrp_wood_suppliers` (`woodSuppliers`)
 * - `mrp_wood_ledger` (`woodLedger`)
 * - `mrp_wood_allocations` (`woodAllocations`)
 * - `mrp_purchase_requisitions` (`purchaseRequisitions`)
 */
export function evaluateWoodProtectedFeedSubscription(params: {
  isWoodOperatorUser: boolean;
  hasFirebaseCurrentUser: boolean;
  firebaseSession: FirebaseAuthSessionSnapshot | null | undefined;
  currentUser: User | null | undefined;
  authMapLoaded: boolean;
  authMap: AuthMapIdentitySnapshot | null | undefined;
}): WoodProtectedFeedEvaluation {
  const {
    isWoodOperatorUser,
    hasFirebaseCurrentUser,
    firebaseSession,
    currentUser,
    authMapLoaded,
    authMap,
  } = params;

  if (!isWoodOperatorUser) {
    return {
      canSubscribeWoodProtectedFeeds: false,
      shouldObserveAuthMap: false,
      reason: 'unauthorized_role',
    };
  }

  if (!hasFirebaseCurrentUser || !firebaseSession?.uid) {
    return {
      canSubscribeWoodProtectedFeeds: false,
      shouldObserveAuthMap: false,
      reason: 'missing_firebase_auth',
    };
  }

  if (isBootstrapOwnerFirebaseSession(firebaseSession)) {
    return {
      canSubscribeWoodProtectedFeeds: true,
      shouldObserveAuthMap: false,
      reason: 'authorized_bootstrap_owner',
    };
  }

  if (!authMapLoaded) {
    return {
      canSubscribeWoodProtectedFeeds: false,
      shouldObserveAuthMap: true,
      reason: 'awaiting_auth_map',
    };
  }

  if (
    doesAuthMapSatisfyWoodOperatorRules({
      firebaseAuthUid: firebaseSession.uid,
      firebaseAuthEmail: firebaseSession.email,
      currentUser,
      authMap,
    })
  ) {
    return {
      canSubscribeWoodProtectedFeeds: true,
      shouldObserveAuthMap: true,
      reason: 'authorized_mapped_wood_operator',
    };
  }

  return {
    canSubscribeWoodProtectedFeeds: false,
    shouldObserveAuthMap: true,
    reason: 'invalid_or_stale_auth_map',
  };
}

/**
 * Removes stale permission/listener errors for Wood-operator-protected collections
 * while preserving unrelated error keys.
 */
export function pruneWoodProtectedCollectionErrors(
  prev: Record<string, string>,
  keys: ReadonlyArray<string> = WOOD_PROTECTED_FEED_KEYS
): Record<string, string> {
  let changed = false;
  for (const k of keys) {
    if (k in prev) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;
  const next = { ...prev };
  for (const k of keys) {
    delete next[k];
  }
  return next;
}
