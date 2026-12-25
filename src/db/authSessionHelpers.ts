/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { User } from '../types';
import { isActiveUserRecord } from '../permissions';
import { isInternalSyntheticAuthEmail, normalizeLoginId } from './loginIdUtils';

export type AuthLifecycleStatus = 'initializing' | 'authenticated' | 'unauthenticated';

export interface FirebaseAuthSnapshot {
  uid: string;
  email: string | null;
  getIdTokenResult?: () => Promise<unknown>;
}

export interface SessionRestoreOutcome {
  status: 'authenticated' | 'unauthenticated';
  user: User | null;
  reason?: string;
  shouldSignOut?: boolean;
}

const VERIFIED_SESSION_HINT_KEY = 'bhisez_verified_auth_profile_v1';

interface StoredVerifiedSessionHint {
  authUid: string;
  email: string;
  user: User;
  savedAt: string;
}

export const ROUTE_PATH_TO_TAB: Record<string, string> = {
  carpenterreports: 'carpenter-reports',
  carpenterreport: 'carpenter-reports',
  orders: 'orders',
  detailorderform: 'detail_order_form',
  detailorder: 'detail_order_form',
  woodmanagement: 'wood_management',
  wood: 'wood_management',
  mrp: 'mrp',
  hardware: 'hardware',
  hardwaremanagement: 'hardware',
  users: 'users',
  settings: 'settings',
  crm: 'crm',
  customers: 'customers',
  createorder: 'create_order',
  workorder: 'create_order',
  workorders: 'create_order',
  cncworkshop: 'cnc_workshop',
  cnc: 'cnc_workshop',
  calendar: 'calendar',
  dashboard: 'dashboard',
  myorders: 'my_orders',
  profile: 'profile',
};

export function resolveTabFromLocation(pathname: string, search: string): string | null {
  const cleanSearch = search || '';
  const params = new URLSearchParams(cleanSearch);
  const queryTab = params.get('tab')?.trim();
  if (queryTab) return queryTab;

  const rawPath = (pathname || '')
    .replace(/^\//, '')
    .toLowerCase()
    .replace(/[-_\s]/g, '');
  if (!rawPath) return null;

  return ROUTE_PATH_TO_TAB[rawPath] || null;
}

export function saveVerifiedSessionHint(authUid: string, user: User): void {
  if (typeof window === 'undefined' || !authUid || !user?.id) return;
  try {
    const payload: StoredVerifiedSessionHint = {
      authUid,
      email: (user.email || '').trim().toLowerCase(),
      user: { ...user, auth_uid: authUid },
      savedAt: new Date().toISOString(),
    };
    localStorage.setItem(VERIFIED_SESSION_HINT_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

export function readVerifiedSessionHint(authUid: string, email?: string | null): User | null {
  if (typeof window === 'undefined' || !authUid) return null;
  try {
    const raw = localStorage.getItem(VERIFIED_SESSION_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredVerifiedSessionHint;
    if (!parsed || parsed.authUid !== authUid || !parsed.user?.id) return null;

    const normalizedEmail = (email || '').trim().toLowerCase();
    const storedEmail = (parsed.email || parsed.user.email || '').trim().toLowerCase();
    if (
      normalizedEmail &&
      storedEmail &&
      !isInternalSyntheticAuthEmail(normalizedEmail) &&
      !isInternalSyntheticAuthEmail(storedEmail) &&
      normalizedEmail !== storedEmail
    ) {
      return null;
    }
    if (!isActiveUserRecord(parsed.user)) {
      return null;
    }
    return { ...parsed.user, auth_uid: authUid };
  } catch {
    return null;
  }
}

export function clearVerifiedSessionHint(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(VERIFIED_SESSION_HINT_KEY);
  } catch {
    // Ignore
  }
}

export function findMatchingLocalStaffUser(
  localUsers: User[],
  authUid: string,
  identifier?: string | null
): User | null {
  const idLower = normalizeLoginId(identifier);
  const match = localUsers.find((u) => {
    if (!u || !u.id) return false;
    if (authUid && u.auth_uid && u.auth_uid === authUid) return true;
    if (idLower) {
      const userLoginId = normalizeLoginId(u.login_id_normalized || u.login_id);
      if (userLoginId && userLoginId === idLower) return true;
      if ((u.email || '').trim().toLowerCase() === idLower) return true;
    }
    return false;
  });
  return match || null;
}

export interface ResolveSessionDependencies {
  resolveFromRemote: (uid: string, email?: string | null) => Promise<User | null>;
  isInvalidSessionError: (err: unknown) => boolean;
  isTransientError: (err: unknown) => boolean;
  readCachedHint: (uid: string, email?: string | null) => User | null;
  localUsers?: User[];
  isOnline?: boolean;
}

/**
 * Resolves and validates a persisted Firebase Auth user during startup/refresh.
 * - Rejects revoked/expired/disabled tokens (`shouldSignOut: true`)
 * - Rejects unauthorized or deactivated staff accounts (`shouldSignOut: true`)
 * - Preserves valid cached sessions strictly when offline/transient network errors occur
 */
export async function resolvePersistedStaffSession(
  firebaseUser: FirebaseAuthSnapshot | null,
  deps: ResolveSessionDependencies
): Promise<SessionRestoreOutcome> {
  if (!firebaseUser || !firebaseUser.uid) {
    return {
      status: 'unauthenticated',
      user: null,
      shouldSignOut: false,
    };
  }

  const online = deps.isOnline !== undefined ? deps.isOnline : true;

  // 1. Validate token if online (catches disabled accounts or revoked/expired refresh tokens)
  if (online && typeof firebaseUser.getIdTokenResult === 'function') {
    try {
      const tokenResult = (await firebaseUser.getIdTokenResult()) as
        | { claims?: Record<string, unknown> }
        | undefined;
      const claims = tokenResult?.claims;
      if (claims && claims.bhisezStaff === true && claims.staffActive === false) {
        return {
          status: 'unauthenticated',
          user: null,
          shouldSignOut: true,
          reason: 'Access denied: Your staff session has been deactivated. Contact an Administrator.',
        };
      }
    } catch (tokenErr) {
      if (deps.isInvalidSessionError(tokenErr)) {
        return {
          status: 'unauthenticated',
          user: null,
          shouldSignOut: true,
          reason: 'Your session expired or was revoked. Please sign in again.',
        };
      }
      if (!deps.isTransientError(tokenErr)) {
        return {
          status: 'unauthenticated',
          user: null,
          shouldSignOut: true,
          reason: 'Authentication session could not be verified. Please sign in again.',
        };
      }
    }
  }

  // 2. Resolve staff directory record from Firestore (with offline resilience)
  let resolvedUser: User | null = null;
  let remoteLookupFailedTransiently = false;

  try {
    resolvedUser = await deps.resolveFromRemote(firebaseUser.uid, firebaseUser.email);
  } catch (lookupErr) {
    if (deps.isTransientError(lookupErr)) {
      remoteLookupFailedTransiently = true;
    } else if (deps.isInvalidSessionError(lookupErr)) {
      return {
        status: 'unauthenticated',
        user: null,
        shouldSignOut: true,
        reason: 'Your session is no longer valid. Please sign in again.',
      };
    } else {
      remoteLookupFailedTransiently = true;
    }
  }

  if (!resolvedUser && (!online || remoteLookupFailedTransiently)) {
    resolvedUser =
      deps.readCachedHint(firebaseUser.uid, firebaseUser.email) ||
      findMatchingLocalStaffUser(deps.localUsers || [], firebaseUser.uid, firebaseUser.email);
  }

  if (!resolvedUser) {
    const cleanEmail = (firebaseUser.email || '').trim().toLowerCase();
    const displayIdentifier = isInternalSyntheticAuthEmail(cleanEmail)
      ? cleanEmail.split('@')[0]
      : cleanEmail;
    return {
      status: 'unauthenticated',
      user: null,
      shouldSignOut: true,
      reason: displayIdentifier
        ? `Access denied: "${displayIdentifier}" is not authorized in the workshop directory.`
        : 'Access denied: Authenticated account is not registered in the staff directory.',
    };
  }

  if (!isActiveUserRecord(resolvedUser)) {
    const statusLabel = (resolvedUser.status || (resolvedUser.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
    return {
      status: 'unauthenticated',
      user: null,
      shouldSignOut: true,
      reason: `Access denied: Your account status is currently ${statusLabel}. Contact an Administrator.`,
    };
  }

  return {
    status: 'authenticated',
    user: {
      ...resolvedUser,
      auth_uid: firebaseUser.uid,
    },
    shouldSignOut: false,
  };
}
