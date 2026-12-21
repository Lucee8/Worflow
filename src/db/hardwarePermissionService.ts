/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  doc,
  Firestore,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  Transaction,
  where,
} from 'firebase/firestore';
import {
  onIdTokenChanged,
  type IdTokenResult,
  type User as FirebaseUser,
} from 'firebase/auth';
import { httpsCallable } from 'firebase/functions';
import { auth, db, functions } from './firebase';
import {
  ActivityActorUser,
  buildRuleBoundActivityWrite,
  generateSafeFirestoreId,
  normalizeFirestoreTimestampToIso,
  recordClientTelemetryActivity,
} from './activityService';
import {
  ALL_HARDWARE_PERMISSION_KEYS,
  AuthMapIdentityDoc,
  createEmptyHardwarePermissions,
  createFullSuperAdminHardwarePermissions,
  FirebaseSessionClaimSnapshot,
  hasAnyHardwareCapability,
  hasHardwareCapability,
  inferPresetFromHardwarePermissions,
  isTargetSuperAdminAccount,
  isVerifiedHardwareSuperAdminBinding,
  normalizeHardwarePermissionsMap,
  validateHardwarePermissionMutation,
} from '../components/hardwarePermissions';
import { isActiveUserRecord } from '../permissions';
import {
  HardwareLinkedUserDirectoryProjection,
  HardwarePermissionKey,
  HardwarePermissionLog,
  HardwarePermissionPreset,
  HardwarePermissionsMap,
  HardwareUserPermissionProfile,
  User,
  UserStatus,
} from '../types';

export const HARDWARE_PERMISSION_COLLECTIONS = {
  permissions: 'mrp_hardware_permissions',
  permissionLogs: 'mrp_hardware_permission_logs',
} as const;

export interface VerifiedHardwareActorContext {
  firestore: Firestore;
  session: FirebaseSessionClaimSnapshot;
  authMap: AuthMapIdentityDoc;
  userDoc: User;
  actor: ActivityActorUser;
  userId: string;
  authUid: string;
  isVerifiedSuperAdmin: boolean;
  permissions: HardwarePermissionsMap;
}

export interface MyHardwarePermissionsSnapshot {
  status: 'ACTIVE' | 'REVOKED' | 'UNMAPPED';
  actorId: string | null;
  authUid: string | null;
  isVerifiedSuperAdmin: boolean;
  preset: HardwarePermissionPreset;
  permissions: HardwarePermissionsMap;
}

// ============================================================================
// TEST-ONLY AUTH SESSION REGISTRY (Strictly rejects production `db`)
// ============================================================================

const TEST_AUTH_SESSION_REGISTRY = new WeakMap<Firestore, FirebaseSessionClaimSnapshot | null>();
let cachedVerifiedSession: FirebaseSessionClaimSnapshot | null = null;
const verifiedSessionListeners = new Set<(session: FirebaseSessionClaimSnapshot | null) => void>();

function notifyVerifiedSessionListeners(session: FirebaseSessionClaimSnapshot | null): void {
  const snapshot = session ? { ...session } : null;
  for (const listener of verifiedSessionListeners) {
    try {
      listener(snapshot);
    } catch {
      // Never allow a listener error to break auth claim synchronization.
    }
  }
}

export function clearHardwareVerifiedTokenClaims(): void {
  cachedVerifiedSession = null;
}

/**
 * Extracts strictly typed identity claims from a verified Firebase ID token result.
 * Explicitly preserves `staffActive: false` so deactivated/revoked tokens fail closed.
 */
export function extractVerifiedHardwareSessionClaims(
  fbUser: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'>,
  tokenResult?: Pick<IdTokenResult, 'claims'> | null
): FirebaseSessionClaimSnapshot {
  const claims = (tokenResult?.claims ?? {}) as Record<string, unknown>;
  const authMethod =
    typeof claims.authMethod === 'string' && claims.authMethod.trim()
      ? claims.authMethod.trim()
      : undefined;
  const bhisezStaff = typeof claims.bhisezStaff === 'boolean' ? claims.bhisezStaff : undefined;
  const staffActive = typeof claims.staffActive === 'boolean' ? claims.staffActive : undefined;
  const staffUserId =
    typeof claims.staffUserId === 'string' && claims.staffUserId.trim()
      ? claims.staffUserId.trim()
      : undefined;

  return {
    uid: fbUser.uid,
    email: fbUser.email ?? null,
    emailVerified: Boolean(fbUser.emailVerified),
    ...(authMethod !== undefined ? { authMethod } : {}),
    ...(bhisezStaff !== undefined ? { bhisezStaff } : {}),
    ...(staffActive !== undefined ? { staffActive } : {}),
    ...(staffUserId !== undefined ? { staffUserId } : {}),
  };
}

function isAuthRevocationError(err: unknown): boolean {
  const code =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code.toLowerCase()
      : '';
  return (
    code === 'auth/user-disabled' ||
    code === 'auth/user-token-expired' ||
    code === 'auth/id-token-revoked' ||
    code === 'auth/invalid-user-token'
  );
}

/**
 * Registers an isolated test Firebase Auth claim snapshot against an in-memory mock Firestore instance.
 * Strictly forbids attaching test auth overrides to the production Firestore `db` instance.
 */
export function setHardwareTestAuthSession(
  firestore: Firestore,
  session: FirebaseSessionClaimSnapshot | null
): void {
  if (!firestore || firestore === db) {
    throw new Error(
      'SECURITY_VIOLATION: Test auth sessions cannot be attached to the production Firestore instance.'
    );
  }
  TEST_AUTH_SESSION_REGISTRY.set(firestore, session ? { ...session } : null);
}

export function clearHardwareTestAuthSession(firestore: Firestore): void {
  if (!firestore || firestore === db) return;
  TEST_AUTH_SESSION_REGISTRY.delete(firestore);
}

export function resolveHardwareAuthSession(firestore: Firestore): FirebaseSessionClaimSnapshot | null {
  if (firestore !== db && TEST_AUTH_SESSION_REGISTRY.has(firestore)) {
    const testSession = TEST_AUTH_SESSION_REGISTRY.get(firestore) ?? null;
    return testSession ? { ...testSession } : null;
  }
  const current = auth.currentUser;
  if (!current || !current.uid) {
    cachedVerifiedSession = null;
    return null;
  }
  if (cachedVerifiedSession && cachedVerifiedSession.uid === current.uid) {
    return {
      ...cachedVerifiedSession,
      uid: current.uid,
      email: current.email ?? cachedVerifiedSession.email ?? null,
      emailVerified: Boolean(current.emailVerified),
    };
  }
  cachedVerifiedSession = null;
  return {
    uid: current.uid,
    email: current.email ?? null,
    emailVerified: Boolean(current.emailVerified),
  };
}

/**
 * Fetches verified Firebase ID token claims (`authMethod`, `bhisezStaff`, `staffActive`, `staffUserId`)
 * for the active authenticated user, discarding stale results if the UID changed mid-flight.
 */
export async function resolveVerifiedHardwareAuthSession(
  firestore: Firestore = db,
  options?: { forceRefresh?: boolean; notifyListeners?: boolean }
): Promise<FirebaseSessionClaimSnapshot | null> {
  if (firestore !== db && TEST_AUTH_SESSION_REGISTRY.has(firestore)) {
    const testSession = TEST_AUTH_SESSION_REGISTRY.get(firestore) ?? null;
    return testSession ? { ...testSession } : null;
  }

  const current = auth.currentUser;
  if (!current || !current.uid) {
    cachedVerifiedSession = null;
    if (options?.notifyListeners) {
      notifyVerifiedSessionListeners(null);
    }
    return null;
  }

  const expectedUid = current.uid;
  const forceRefresh = Boolean(options?.forceRefresh);

  try {
    const tokenResult = await current.getIdTokenResult(forceRefresh);
    if (!auth.currentUser || auth.currentUser.uid !== expectedUid) {
      return null;
    }
    const verifiedSession = extractVerifiedHardwareSessionClaims(auth.currentUser, tokenResult);
    cachedVerifiedSession = verifiedSession;
    if (options?.notifyListeners) {
      notifyVerifiedSessionListeners(verifiedSession);
    }
    return { ...verifiedSession };
  } catch (err) {
    if (isAuthRevocationError(err) || forceRefresh) {
      if (cachedVerifiedSession?.uid === expectedUid) {
        cachedVerifiedSession = null;
      }
      if (options?.notifyListeners) {
        notifyVerifiedSessionListeners(null);
      }
      if (isAuthRevocationError(err)) {
        return null;
      }
      throw err;
    }
    // Fail closed without elevated custom claims if token claims cannot be read.
    return {
      uid: expectedUid,
      email: current.email ?? null,
      emailVerified: Boolean(current.emailVerified),
    };
  }
}

/**
 * Forces a fresh ID token pull after account lifecycle or credential updates so
 * custom claims (`authMethod`, `bhisezStaff`, `staffActive`, `staffUserId`) propagate immediately.
 */
export async function refreshHardwareAuthTokenClaims(): Promise<FirebaseSessionClaimSnapshot | null> {
  return resolveVerifiedHardwareAuthSession(db, {
    forceRefresh: true,
    notifyListeners: true,
  });
}

function buildUserInitials(name: string): string {
  const parts = String(name || 'U')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function buildCanonicalActorFromBinding(params: {
  session: FirebaseSessionClaimSnapshot;
  authMap: AuthMapIdentityDoc;
  userDoc: User;
  isVerifiedSuperAdmin: boolean;
}): {
  userDoc: User;
  actor: ActivityActorUser;
} {
  const { session, userDoc, isVerifiedSuperAdmin } = params;
  const canonicalRole = isVerifiedSuperAdmin ? 'super_admin' : userDoc.role;
  const canonicalUser: User = {
    ...userDoc,
    auth_uid: session.uid,
    role: canonicalRole,
  };
  const actor: ActivityActorUser = {
    id: canonicalUser.id,
    name: canonicalUser.name,
    email: canonicalUser.email,
    role: canonicalRole,
    status: canonicalUser.status,
    is_active: canonicalUser.is_active,
    auth_uid: session.uid,
  };
  return { userDoc: canonicalUser, actor };
}

function validateIdentityBindingOrThrow(params: {
  session: FirebaseSessionClaimSnapshot | null;
  authMapExists: boolean;
  authMap: AuthMapIdentityDoc | null;
  userExists: boolean;
  userDoc: User | null;
  optionalActorHint?: ActivityActorUser | null;
}): {
  session: FirebaseSessionClaimSnapshot;
  authMap: AuthMapIdentityDoc;
  userDoc: User;
  isVerifiedSuperAdmin: boolean;
} {
  const { session, authMapExists, authMap, userExists, userDoc, optionalActorHint } = params;

  if (!session || !session.uid) {
    throw new Error(
      'AUTH_REQUIRED: Active Firebase Authentication session is required for Hardware Management.'
    );
  }
  if (session.bhisezStaff === true && session.staffActive === false) {
    throw new Error(
      'ACCOUNT_INACTIVE: Authenticated token claim marks this staff account inactive or revoked.'
    );
  }
  if (!authMapExists || !authMap) {
    throw new Error(
      'AUTH_MAPPING_REQUIRED: No active /userAuthMap identity binding exists for this Firebase account.'
    );
  }
  if (String(authMap.status || '').toUpperCase() !== 'ACTIVE') {
    throw new Error(
      'AUTH_MAPPING_INACTIVE: Your /userAuthMap binding is inactive or disabled. Contact the administrator.'
    );
  }
  if (authMap.auth_uid !== session.uid || !authMap.userId) {
    throw new Error(
      'AUTH_MAPPING_MISMATCH: Firebase session UID does not match the /userAuthMap identity binding.'
    );
  }
  if (!userExists || !userDoc || !userDoc.id) {
    throw new Error(
      'USER_PROFILE_MISSING: Linked OrderFlow staff record was not found for this authenticated account.'
    );
  }
  if (userDoc.id !== authMap.userId) {
    throw new Error('ACTOR_MISMATCH: Linked user ID does not match the active identity binding.');
  }
  if (!isActiveUserRecord(userDoc)) {
    throw new Error(
      'ACCOUNT_INACTIVE: Inactive or suspended accounts cannot access or mutate Hardware Management.'
    );
  }
  if (userDoc.auth_uid && userDoc.auth_uid !== session.uid) {
    throw new Error(
      'ACTOR_MISMATCH: User profile auth_uid does not match the current Firebase Authentication session.'
    );
  }

  const sessionEmail = (session.email || '').trim().toLowerCase();
  const userEmail = (userDoc.email || '').trim().toLowerCase();
  const mapEmail = (authMap.email || '').trim().toLowerCase();

  if (sessionEmail && userEmail && sessionEmail !== userEmail) {
    throw new Error(
      'EMAIL_BINDING_MISMATCH: Authenticated email does not match the linked OrderFlow user profile.'
    );
  }
  if (sessionEmail && mapEmail && sessionEmail !== mapEmail) {
    throw new Error(
      'EMAIL_BINDING_MISMATCH: Authenticated email does not match /userAuthMap identity metadata.'
    );
  }

  if (optionalActorHint?.id && optionalActorHint.id !== userDoc.id) {
    throw new Error(
      `ACTOR_MISMATCH: Caller actor hint "${optionalActorHint.id}" does not match verified identity "${userDoc.id}".`
    );
  }

  const isVerifiedSuperAdmin = isVerifiedHardwareSuperAdminBinding({
    session,
    authMap,
    userDoc,
  });

  return {
    session,
    authMap,
    userDoc,
    isVerifiedSuperAdmin,
  };
}

function resolveEffectivePermissionsFromDoc(params: {
  isVerifiedSuperAdmin: boolean;
  permExists: boolean;
  permData: Partial<HardwareUserPermissionProfile> | null;
}): HardwarePermissionsMap {
  if (params.isVerifiedSuperAdmin) {
    return createFullSuperAdminHardwarePermissions();
  }
  if (!params.permExists || !params.permData) {
    return createEmptyHardwarePermissions();
  }
  if (String(params.permData.status || '').toUpperCase() !== 'ACTIVE') {
    return createEmptyHardwarePermissions();
  }
  return normalizeHardwarePermissionsMap(params.permData.permissions);
}

/**
 * Resolves the trusted Firebase Auth session -> ACTIVE /userAuthMap/{authUid} -> ACTIVE /users/{userId}
 * -> /mrp_hardware_permissions/{userId}. Never trusts caller-supplied roles, emails, or permissions arrays.
 */
export async function resolveVerifiedHardwareActorContext(
  firestore: Firestore = db,
  optionalActorHint?: ActivityActorUser | null
): Promise<VerifiedHardwareActorContext> {
  const session = await resolveVerifiedHardwareAuthSession(firestore);
  if (!session || !session.uid) {
    throw new Error(
      'AUTH_REQUIRED: Active Firebase Authentication session is required for Hardware Management.'
    );
  }

  const authMapSnap = await getDoc(doc(firestore, 'userAuthMap', session.uid));
  const authMap = authMapSnap.exists()
    ? (authMapSnap.data() as AuthMapIdentityDoc)
    : null;

  if (!authMapSnap.exists() || !authMap || !authMap.userId) {
    validateIdentityBindingOrThrow({
      session,
      authMapExists: authMapSnap.exists(),
      authMap,
      userExists: false,
      userDoc: null,
      optionalActorHint,
    });
  }

  const targetUserId = String(authMap!.userId);
  const [userSnap, permSnap] = await Promise.all([
    getDoc(doc(firestore, 'users', targetUserId)),
    getDoc(doc(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions, targetUserId)),
  ]);

  const userDocRaw = userSnap.exists()
    ? ({ id: userSnap.id, ...(userSnap.data() as Omit<User, 'id'>) } as User)
    : null;

  const validated = validateIdentityBindingOrThrow({
    session,
    authMapExists: authMapSnap.exists(),
    authMap,
    userExists: userSnap.exists(),
    userDoc: userDocRaw,
    optionalActorHint,
  });

  const permissions = resolveEffectivePermissionsFromDoc({
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
    permExists: permSnap.exists(),
    permData: permSnap.exists() ? (permSnap.data() as Partial<HardwareUserPermissionProfile>) : null,
  });

  const canonical = buildCanonicalActorFromBinding({
    session: validated.session,
    authMap: validated.authMap,
    userDoc: validated.userDoc,
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
  });

  return {
    firestore,
    session: validated.session,
    authMap: validated.authMap,
    userDoc: canonical.userDoc,
    actor: canonical.actor,
    userId: canonical.userDoc.id,
    authUid: validated.session.uid,
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
    permissions,
  };
}

/**
 * Transactional Phase-1 identity & permission reader.
 * Strictly executes all tx.get calls BEFORE any transaction writes may occur.
 */
export async function resolveVerifiedHardwareActorInTransaction(
  tx: Transaction,
  firestore: Firestore = db,
  optionalActorHint?: ActivityActorUser | null
): Promise<VerifiedHardwareActorContext> {
  const session = await resolveVerifiedHardwareAuthSession(firestore);
  if (!session || !session.uid) {
    throw new Error(
      'AUTH_REQUIRED: Active Firebase Authentication session is required for Hardware Management.'
    );
  }

  const authMapSnap = await tx.get(doc(firestore, 'userAuthMap', session.uid));
  const authMap = authMapSnap.exists()
    ? (authMapSnap.data() as AuthMapIdentityDoc)
    : null;

  if (!authMapSnap.exists() || !authMap || !authMap.userId) {
    validateIdentityBindingOrThrow({
      session,
      authMapExists: authMapSnap.exists(),
      authMap,
      userExists: false,
      userDoc: null,
      optionalActorHint,
    });
  }

  const targetUserId = String(authMap!.userId);
  const [userSnap, permSnap] = await Promise.all([
    tx.get(doc(firestore, 'users', targetUserId)),
    tx.get(doc(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions, targetUserId)),
  ]);

  const userDocRaw = userSnap.exists()
    ? ({ id: userSnap.id, ...(userSnap.data() as Omit<User, 'id'>) } as User)
    : null;

  const validated = validateIdentityBindingOrThrow({
    session,
    authMapExists: authMapSnap.exists(),
    authMap,
    userExists: userSnap.exists(),
    userDoc: userDocRaw,
    optionalActorHint,
  });

  const permissions = resolveEffectivePermissionsFromDoc({
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
    permExists: permSnap.exists(),
    permData: permSnap.exists() ? (permSnap.data() as Partial<HardwareUserPermissionProfile>) : null,
  });

  const canonical = buildCanonicalActorFromBinding({
    session: validated.session,
    authMap: validated.authMap,
    userDoc: validated.userDoc,
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
  });

  return {
    firestore,
    session: validated.session,
    authMap: validated.authMap,
    userDoc: canonical.userDoc,
    actor: canonical.actor,
    userId: canonical.userDoc.id,
    authUid: validated.session.uid,
    isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
    permissions,
  };
}

function recordCapabilityDenialTelemetry(
  ctx: VerifiedHardwareActorContext,
  capability: string,
  operationLabel: string
): void {
  void recordClientTelemetryActivity({
    actor: ctx.actor,
    module: 'auth',
    action: 'ACCESS_DENIED',
    entityType: 'hardware_capability',
    entityId: capability,
    entityLabel: operationLabel,
    summary: `Denied Hardware capability "${capability}" while attempting to ${operationLabel}`,
    metadata: {
      deniedModule: 'mrp_hardware',
      capability,
    },
    firestore: ctx.firestore,
    authOverride: ctx.session,
  }).catch(() => {});
}

export function assertHardwareCapability(
  ctx: VerifiedHardwareActorContext,
  key: HardwarePermissionKey,
  operationLabel: string
): void {
  if (ctx.isVerifiedSuperAdmin) return;
  if (hasHardwareCapability(ctx.permissions, key)) return;
  recordCapabilityDenialTelemetry(ctx, key, operationLabel);
  throw new Error(
    `PERMISSION_DENIED: Hardware capability "${key}" is required to ${operationLabel}.`
  );
}

export function assertAllHardwareCapabilities(
  ctx: VerifiedHardwareActorContext,
  keys: ReadonlyArray<HardwarePermissionKey>,
  operationLabel: string
): void {
  if (ctx.isVerifiedSuperAdmin) return;
  for (const key of keys) {
    if (!hasHardwareCapability(ctx.permissions, key)) {
      recordCapabilityDenialTelemetry(ctx, key, operationLabel);
      throw new Error(
        `PERMISSION_DENIED: Hardware capability "${key}" is required to ${operationLabel}.`
      );
    }
  }
}

export function assertAnyHardwareCapability(
  ctx: VerifiedHardwareActorContext,
  keys: ReadonlyArray<HardwarePermissionKey>,
  operationLabel: string
): void {
  if (ctx.isVerifiedSuperAdmin) return;
  if (hasAnyHardwareCapability(ctx.permissions, keys)) return;
  const keyList = keys.join(' | ');
  recordCapabilityDenialTelemetry(ctx, keyList, operationLabel);
  throw new Error(
    `PERMISSION_DENIED: One of [${keyList}] is required to ${operationLabel}.`
  );
}

// ============================================================================
// SELF PERMISSIONS READER & SUBSCRIPTION (FAIL CLOSED)
// ============================================================================

export async function fetchMyHardwarePermissions(
  firestore: Firestore = db
): Promise<MyHardwarePermissionsSnapshot> {
  try {
    const ctx = await resolveVerifiedHardwareActorContext(firestore);
    const hasAnyGranted = ALL_HARDWARE_PERMISSION_KEYS.some((k) => ctx.permissions[k]);
    return {
      status: ctx.isVerifiedSuperAdmin || hasAnyGranted ? 'ACTIVE' : 'REVOKED',
      actorId: ctx.userId,
      authUid: ctx.authUid,
      isVerifiedSuperAdmin: ctx.isVerifiedSuperAdmin,
      preset: ctx.isVerifiedSuperAdmin
        ? 'hardware_admin'
        : inferPresetFromHardwarePermissions(ctx.permissions),
      permissions: ctx.permissions,
    };
  } catch {
    return {
      status: 'UNMAPPED',
      actorId: null,
      authUid: null,
      isVerifiedSuperAdmin: false,
      preset: 'none',
      permissions: createEmptyHardwarePermissions(),
    };
  }
}

export function subscribeMyHardwarePermissions(
  onChange: (snapshot: MyHardwarePermissionsSnapshot) => void,
  onError?: (error: Error) => void,
  firestore: Firestore = db
): () => void {
  let active = true;
  let unsubMap: (() => void) | null = null;
  let unsubUser: (() => void) | null = null;
  let unsubPerm: (() => void) | null = null;

  const emitFailClosed = (authUid: string | null = null) => {
    if (!active) return;
    onChange({
      status: 'UNMAPPED',
      actorId: null,
      authUid,
      isVerifiedSuperAdmin: false,
      preset: 'none',
      permissions: createEmptyHardwarePermissions(),
    });
  };

  const cleanupBindings = () => {
    unsubMap?.();
    unsubUser?.();
    unsubPerm?.();
    unsubMap = null;
    unsubUser = null;
    unsubPerm = null;
  };

  let activeSession: FirebaseSessionClaimSnapshot | null = null;
  let currentMap: AuthMapIdentityDoc | null = null;
  let currentUser: User | null = null;
  let currentPermDoc: Partial<HardwareUserPermissionProfile> | null = null;
  let boundUserId: string | null = null;
  let authEpoch = 0;
  let lastDriftRefreshSignature: string | null = null;

  const maybeRefreshClaimsOnLifecycleDrift = (session: FirebaseSessionClaimSnapshot) => {
    if (!active || firestore !== db) return;
    if (!currentMap || !currentUser) return;

    const liveActive =
      String(currentMap.status || '').toUpperCase() === 'ACTIVE' &&
      isActiveUserRecord(currentUser);
    const hasStaffClaimMismatch =
      session.bhisezStaff === true &&
      ((session.staffActive === false && liveActive) ||
        (session.staffActive === true && !liveActive));
    const hasStaffUserIdMismatch =
      session.authMethod === 'uid_password' &&
      Boolean(currentUser.id) &&
      session.staffUserId !== currentUser.id;

    if (!hasStaffClaimMismatch && !hasStaffUserIdMismatch) {
      return;
    }

    const driftSignature = `${session.uid}:${liveActive}:${String(session.staffActive)}:${String(session.staffUserId)}:${currentUser.id}`;
    if (lastDriftRefreshSignature === driftSignature) {
      return;
    }
    lastDriftRefreshSignature = driftSignature;
    const refreshEpoch = authEpoch;

    void resolveVerifiedHardwareAuthSession(firestore, { forceRefresh: true })
      .then((refreshed) => {
        if (!active || refreshEpoch !== authEpoch) return;
        if (!refreshed || refreshed.uid !== session.uid) {
          emitFailClosed(session.uid);
          return;
        }
        activeSession = refreshed;
        recomputeAndEmit(refreshed);
      })
      .catch(() => {
        if (!active || refreshEpoch !== authEpoch) return;
        emitFailClosed(session.uid);
      });
  };

  const recomputeAndEmit = (session: FirebaseSessionClaimSnapshot | null) => {
    if (!active) return;
    if (!session || !session.uid) {
      emitFailClosed(null);
      return;
    }
    maybeRefreshClaimsOnLifecycleDrift(session);
    try {
      const validated = validateIdentityBindingOrThrow({
        session,
        authMapExists: Boolean(currentMap),
        authMap: currentMap,
        userExists: Boolean(currentUser),
        userDoc: currentUser,
      });
      const permissions = resolveEffectivePermissionsFromDoc({
        isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
        permExists: Boolean(currentPermDoc),
        permData: currentPermDoc,
      });
      const hasAny = ALL_HARDWARE_PERMISSION_KEYS.some((k) => permissions[k]);
      onChange({
        status: validated.isVerifiedSuperAdmin || hasAny ? 'ACTIVE' : 'REVOKED',
        actorId: validated.userDoc.id,
        authUid: session.uid,
        isVerifiedSuperAdmin: validated.isVerifiedSuperAdmin,
        preset: validated.isVerifiedSuperAdmin
          ? 'hardware_admin'
          : inferPresetFromHardwarePermissions(permissions),
        permissions,
      });
    } catch {
      emitFailClosed(session.uid);
    }
  };

  const bindToSession = (session: FirebaseSessionClaimSnapshot | null) => {
    const sameUid = Boolean(session?.uid && activeSession?.uid === session.uid);
    activeSession = session ? { ...session } : null;

    if (!session || !session.uid) {
      cleanupBindings();
      currentMap = null;
      currentUser = null;
      currentPermDoc = null;
      boundUserId = null;
      lastDriftRefreshSignature = null;
      emitFailClosed(null);
      return;
    }

    // If only the ID token claims refreshed for the same UID, re-evaluate existing snapshots immediately.
    if (sameUid && unsubMap) {
      recomputeAndEmit(activeSession);
      return;
    }

    cleanupBindings();
    currentMap = null;
    currentUser = null;
    currentPermDoc = null;
    boundUserId = null;
    lastDriftRefreshSignature = null;

    const boundUid = session.uid;
    unsubMap = onSnapshot(
      doc(firestore, 'userAuthMap', boundUid),
      (mapSnap) => {
        if (!active || activeSession?.uid !== boundUid) return;
        currentMap = mapSnap.exists() ? (mapSnap.data() as AuthMapIdentityDoc) : null;
        const nextUserId =
          currentMap && String(currentMap.status || '').toUpperCase() === 'ACTIVE' && currentMap.userId
            ? String(currentMap.userId)
            : null;

        if (nextUserId !== boundUserId) {
          unsubUser?.();
          unsubPerm?.();
          unsubUser = null;
          unsubPerm = null;
          currentUser = null;
          currentPermDoc = null;
          boundUserId = nextUserId;

          if (nextUserId) {
            unsubUser = onSnapshot(
              doc(firestore, 'users', nextUserId),
              (uSnap) => {
                if (!active || activeSession?.uid !== boundUid) return;
                currentUser = uSnap.exists()
                  ? ({ id: uSnap.id, ...(uSnap.data() as Omit<User, 'id'>) } as User)
                  : null;
                recomputeAndEmit(activeSession);
              },
              (err) => {
                if (!active || activeSession?.uid !== boundUid) return;
                currentUser = null;
                emitFailClosed(boundUid);
                onError?.(err as Error);
              }
            );

            unsubPerm = onSnapshot(
              doc(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions, nextUserId),
              (pSnap) => {
                if (!active || activeSession?.uid !== boundUid) return;
                currentPermDoc = pSnap.exists()
                  ? (pSnap.data() as Partial<HardwareUserPermissionProfile>)
                  : null;
                recomputeAndEmit(activeSession);
              },
              (err) => {
                if (!active || activeSession?.uid !== boundUid) return;
                currentPermDoc = null;
                recomputeAndEmit(activeSession);
                onError?.(err as Error);
              }
            );
          } else {
            recomputeAndEmit(activeSession);
          }
        } else {
          recomputeAndEmit(activeSession);
        }
      },
      (err) => {
        if (!active || activeSession?.uid !== boundUid) return;
        currentMap = null;
        emitFailClosed(boundUid);
        onError?.(err as Error);
      }
    );
  };

  let unsubAuth: () => void = () => {};
  const onManualClaimRefresh = (nextSession: FirebaseSessionClaimSnapshot | null) => {
    if (!active) return;
    authEpoch += 1;
    bindToSession(nextSession);
  };

  if (firestore === db) {
    verifiedSessionListeners.add(onManualClaimRefresh);
    unsubAuth = onIdTokenChanged(auth, (fbUser) => {
      if (!active) return;
      const epoch = ++authEpoch;
      if (!fbUser || !fbUser.uid) {
        clearHardwareVerifiedTokenClaims();
        bindToSession(null);
        return;
      }

      const expectedUid = fbUser.uid;
      void resolveVerifiedHardwareAuthSession(firestore, { forceRefresh: false })
        .then((verifiedSession) => {
          if (!active || epoch !== authEpoch) return;
          if (!verifiedSession || verifiedSession.uid !== expectedUid) {
            bindToSession(null);
            return;
          }
          bindToSession(verifiedSession);
        })
        .catch((err) => {
          if (!active || epoch !== authEpoch) return;
          emitFailClosed(expectedUid);
          onError?.(err as Error);
        });
    });
  } else {
    bindToSession(resolveHardwareAuthSession(firestore));
  }

  return () => {
    active = false;
    authEpoch += 1;
    verifiedSessionListeners.delete(onManualClaimRefresh);
    unsubAuth();
    cleanupBindings();
  };
}

// ============================================================================
// PERMISSION PROFILES, LINKED USER PROJECTION & AUDIT LOG READERS
// ============================================================================

function mapPermissionProfileDoc(id: string, raw: Record<string, unknown>): HardwareUserPermissionProfile {
  const normalized = normalizeHardwarePermissionsMap(
    (raw.permissions as Partial<Record<string, unknown>>) || undefined
  );
  return {
    id,
    user_id: String(raw.user_id || id),
    status: String(raw.status || 'ACTIVE').toUpperCase() === 'REVOKED' ? 'REVOKED' : 'ACTIVE',
    preset: (raw.preset as HardwarePermissionPreset) || inferPresetFromHardwarePermissions(normalized),
    permissions: normalized,
    version: Number(raw.version || 1),
    updated_at: normalizeFirestoreTimestampToIso(raw.updated_at, ''),
    updated_by: String(raw.updated_by || ''),
    updated_by_auth_uid: String(raw.updated_by_auth_uid || ''),
    updated_by_name: String(raw.updated_by_name || ''),
    reason: String(raw.reason || ''),
  };
}

function mapPermissionLogDoc(id: string, raw: Record<string, unknown>): HardwarePermissionLog {
  return {
    id,
    target_user_id: String(raw.target_user_id || ''),
    target_user_name: String(raw.target_user_name || ''),
    target_user_email: String(raw.target_user_email || ''),
    actor_user_id: String(raw.actor_user_id || ''),
    actor_auth_uid: String(raw.actor_auth_uid || ''),
    actor_name: String(raw.actor_name || ''),
    preset_before: (raw.preset_before as HardwarePermissionPreset) || 'none',
    preset_after: (raw.preset_after as HardwarePermissionPreset) || 'none',
    permissions_before: normalizeHardwarePermissionsMap(
      raw.permissions_before as Partial<Record<string, unknown>>
    ),
    permissions_after: normalizeHardwarePermissionsMap(
      raw.permissions_after as Partial<Record<string, unknown>>
    ),
    changed_keys: Array.isArray(raw.changed_keys)
      ? (raw.changed_keys as HardwarePermissionLog['changed_keys'])
      : [],
    version_before: Number(raw.version_before || 0),
    version_after: Number(raw.version_after || 1),
    reason: String(raw.reason || ''),
    created_at: normalizeFirestoreTimestampToIso(raw.created_at, ''),
  };
}

export async function listHardwarePermissionProfiles(
  firestore: Firestore = db
): Promise<HardwareUserPermissionProfile[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestore);
  assertHardwareCapability(ctx, 'permissions.manage', 'list Hardware user permission profiles');

  const snap = await getDocs(collection(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions));
  return snap.docs.map((d) => mapPermissionProfileDoc(d.id, d.data() as Record<string, unknown>));
}

export function subscribeHardwarePermissionProfiles(
  onChange: (profiles: HardwareUserPermissionProfile[]) => void,
  onError?: (error: Error) => void,
  firestore: Firestore = db
): () => void {
  let active = true;
  let unsub: (() => void) | null = null;

  void resolveVerifiedHardwareActorContext(firestore)
    .then((ctx) => {
      if (!active) return;
      assertHardwareCapability(ctx, 'permissions.manage', 'subscribe to Hardware user permission profiles');
      unsub = onSnapshot(
        collection(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions),
        (snap) => {
          if (!active) return;
          onChange(
            snap.docs.map((d) => mapPermissionProfileDoc(d.id, d.data() as Record<string, unknown>))
          );
        },
        (err) => {
          onError?.(err as Error);
        }
      );
    })
    .catch((err) => {
      if (active) {
        onChange([]);
        onError?.(err as Error);
      }
    });

  return () => {
    active = false;
    unsub?.();
  };
}

export interface HardwareLinkedUsersDirectoryOptions {
  bypassCallable?: boolean;
  callableInvoker?: (
    name: string,
    data?: unknown
  ) => Promise<{ users: HardwareLinkedUserDirectoryProjection[] }>;
}

/**
 * Least-privilege directory projection for Hardware Staff linking & Permission Assignment.
 * On live Firestore (`db`), invokes authorized server-side Cloud Function `getHardwareLinkedUsersDirectory`
 * so `/userAuthMap` remains strictly Admin-only and PII (`email`, `phone`, `auth_uid`, `hourly_rate`,
 * `notes`, `password_configured`) is never returned to clients.
 */
export async function listHardwareLinkedUsersDirectory(
  firestore: Firestore = db,
  options?: HardwareLinkedUsersDirectoryOptions
): Promise<HardwareLinkedUserDirectoryProjection[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestore);
  assertAnyHardwareCapability(
    ctx,
    ['permissions.manage', 'staff.manage'],
    'list linked OrderFlow staff directory'
  );

  if ((firestore === db && !options?.bypassCallable) || options?.callableInvoker) {
    const invoke =
      options?.callableInvoker ??
      (async (fnName: string, payload?: unknown) => {
        const fn = httpsCallable<unknown, { users: HardwareLinkedUserDirectoryProjection[] }>(
          functions,
          fnName
        );
        const res = await fn(payload);
        return res.data;
      });
    const res = await invoke('getHardwareLinkedUsersDirectory', {});
    return Array.isArray(res?.users)
      ? [...res.users].sort((a, b) => a.name.localeCompare(b.name))
      : [];
  }

  const [usersSnap, authMapsSnap] = await Promise.all([
    getDocs(collection(firestore, 'users')),
    getDocs(collection(firestore, 'userAuthMap')),
  ]);

  const authMapsByUserId = new Map<string, AuthMapIdentityDoc[]>();
  for (const d of authMapsSnap.docs) {
    const am = d.data() as AuthMapIdentityDoc;
    if (!am.userId) continue;
    const list = authMapsByUserId.get(am.userId) || [];
    list.push(am);
    authMapsByUserId.set(am.userId, list);
  }

  return usersSnap.docs
    .map((d) => {
      const raw = { id: d.id, ...(d.data() as Omit<User, 'id'>) } as User;
      const matchingMaps = authMapsByUserId.get(raw.id) || [];
      const activeFlag = isActiveUserRecord(raw);
      return {
        id: raw.id,
        name: String(raw.name || 'Unnamed Staff'),
        initials: String(raw.initials || buildUserInitials(raw.name)),
        status: (raw.status || (activeFlag ? 'ACTIVE' : 'INACTIVE')) as UserStatus,
        is_active: activeFlag,
        is_super_admin_protected: isTargetSuperAdminAccount(raw, matchingMaps),
      } satisfies HardwareLinkedUserDirectoryProjection;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchHardwarePermissionLogs(
  targetUserId?: string,
  limitCount = 50,
  firestore: Firestore = db
): Promise<HardwarePermissionLog[]> {
  const ctx = await resolveVerifiedHardwareActorContext(firestore);
  assertHardwareCapability(ctx, 'permissions.manage', 'view Hardware permission change logs');

  const safeLimit = Math.min(Math.max(1, Math.floor(limitCount)), 200);
  const colRef = collection(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissionLogs);
  const q = targetUserId
    ? query(
        colRef,
        where('target_user_id', '==', targetUserId.trim()),
        orderBy('created_at', 'desc'),
        limit(safeLimit)
      )
    : query(colRef, orderBy('created_at', 'desc'), limit(safeLimit));

  const snap = await getDocs(q);
  return snap.docs.map((d) => mapPermissionLogDoc(d.id, d.data() as Record<string, unknown>));
}

export function subscribeHardwarePermissionLogs(
  onChange: (logs: HardwarePermissionLog[]) => void,
  targetUserId?: string,
  limitCount = 50,
  onError?: (error: Error) => void,
  firestore: Firestore = db
): () => void {
  let active = true;
  let unsub: (() => void) | null = null;

  void resolveVerifiedHardwareActorContext(firestore)
    .then((ctx) => {
      if (!active) return;
      assertHardwareCapability(ctx, 'permissions.manage', 'subscribe to Hardware permission change logs');
      const safeLimit = Math.min(Math.max(1, Math.floor(limitCount)), 200);
      const colRef = collection(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissionLogs);
      const q = targetUserId
        ? query(
            colRef,
            where('target_user_id', '==', targetUserId.trim()),
            orderBy('created_at', 'desc'),
            limit(safeLimit)
          )
        : query(colRef, orderBy('created_at', 'desc'), limit(safeLimit));

      unsub = onSnapshot(
        q,
        (snap) => {
          if (!active) return;
          onChange(
            snap.docs.map((d) => mapPermissionLogDoc(d.id, d.data() as Record<string, unknown>))
          );
        },
        (err) => {
          onError?.(err as Error);
        }
      );
    })
    .catch((err) => {
      if (active) {
        onChange([]);
        onError?.(err as Error);
      }
    });

  return () => {
    active = false;
    unsub?.();
  };
}

// ============================================================================
// ATOMIC TRANSACTIONAL PERMISSION ASSIGNMENT & REVOCATION
// ============================================================================

export interface UpsertHardwareUserPermissionsInput {
  target_user_id: string;
  permissions: HardwarePermissionsMap;
  preset?: HardwarePermissionPreset;
  reason: string;
  firestore?: Firestore;
  actor?: ActivityActorUser | null;
  useCallable?: boolean;
  callableInvoker?: (
    name: string,
    data?: unknown
  ) => Promise<{
    profile: HardwareUserPermissionProfile;
    log: HardwarePermissionLog;
  }>;
}

export async function upsertHardwareUserPermissionsTransaction(
  input: UpsertHardwareUserPermissionsInput
): Promise<{
  profile: HardwareUserPermissionProfile;
  log: HardwarePermissionLog;
}> {
  const firestore = input.firestore ?? db;
  const targetUserId = (input.target_user_id || '').trim();
  if (!targetUserId) {
    throw new Error('TARGET_USER_REQUIRED: Target OrderFlow user ID is required.');
  }

  // Verify caller permissions BEFORE any directory queries or callable invocation
  const preCtx = await resolveVerifiedHardwareActorContext(firestore, input.actor);
  assertHardwareCapability(preCtx, 'permissions.manage', 'assign or revoke Hardware permissions');

  const normalizedAfter = normalizeHardwarePermissionsMap(input.permissions);
  const resolvedPreset = inferPresetFromHardwarePermissions(normalizedAfter);
  const cleanReason = (input.reason || '').trim();

  if ((firestore === db && input.useCallable !== false) || input.callableInvoker) {
    const invoke =
      input.callableInvoker ??
      (async (fnName: string, payload?: unknown) => {
        const fn = httpsCallable<
          unknown,
          { profile: HardwareUserPermissionProfile; log: HardwarePermissionLog }
        >(functions, fnName);
        const res = await fn(payload);
        return res.data;
      });
    const res = await invoke('upsertHardwareUserPermissions', {
      target_user_id: targetUserId,
      permissions: normalizedAfter,
      reason: cleanReason,
    });
    return {
      profile: mapPermissionProfileDoc(
        targetUserId,
        (res.profile || {}) as unknown as Record<string, unknown>
      ),
      log: mapPermissionLogDoc(
        String(res.log?.id || ''),
        (res.log || {}) as unknown as Record<string, unknown>
      ),
    };
  }

  // Pre-fetch /userAuthMap docs linked to target userId so they can be verified inside Phase-1 tx.get
  const targetAuthMapQuerySnap = await getDocs(
    query(collection(firestore, 'userAuthMap'), where('userId', '==', targetUserId))
  );
  const candidateAuthMapIds = Array.from(
    new Set(targetAuthMapQuerySnap.docs.map((d) => d.id).filter(Boolean))
  );

  const nowIso = new Date().toISOString();

  return runTransaction(firestore, async (tx) => {
    // PHASE 1: ALL READS STRICTLY BEFORE ANY WRITES
    const callerCtx = await resolveVerifiedHardwareActorInTransaction(tx, firestore, input.actor);
    assertHardwareCapability(callerCtx, 'permissions.manage', 'assign or revoke Hardware permissions');

    const targetUserRef = doc(firestore, 'users', targetUserId);
    const targetPermRef = doc(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissions, targetUserId);

    const authMapDocRefs = candidateAuthMapIds.map((id) => doc(firestore, 'userAuthMap', id));
    const [targetUserSnap, targetPermSnap, ...targetAuthMapSnaps] = await Promise.all([
      tx.get(targetUserRef),
      tx.get(targetPermRef),
      ...authMapDocRefs.map((ref) => tx.get(ref)),
    ]);

    const targetUserRaw = targetUserSnap.exists()
      ? ({ id: targetUserSnap.id, ...(targetUserSnap.data() as Omit<User, 'id'>) } as User)
      : null;

    // If targetUser has an auth_uid not covered by pre-query, read it still within Phase 1
    const targetAuthMaps: AuthMapIdentityDoc[] = targetAuthMapSnaps
      .filter((s) => s.exists())
      .map((s) => s.data() as AuthMapIdentityDoc);

    if (
      targetUserRaw?.auth_uid &&
      !candidateAuthMapIds.includes(targetUserRaw.auth_uid)
    ) {
      const extraMapSnap = await tx.get(doc(firestore, 'userAuthMap', targetUserRaw.auth_uid));
      if (extraMapSnap.exists()) {
        targetAuthMaps.push(extraMapSnap.data() as AuthMapIdentityDoc);
      }
    }

    const beforeProfile = targetPermSnap.exists()
      ? mapPermissionProfileDoc(targetPermSnap.id, targetPermSnap.data() as Record<string, unknown>)
      : null;

    const beforePermissions =
      beforeProfile && beforeProfile.status === 'ACTIVE'
        ? beforeProfile.permissions
        : createEmptyHardwarePermissions();
    const presetBefore: HardwarePermissionPreset =
      beforeProfile && beforeProfile.status === 'ACTIVE' ? beforeProfile.preset : 'none';
    const versionBefore = beforeProfile?.version ?? 0;
    const versionAfter = versionBefore + 1;

    const { changedKeys } = validateHardwarePermissionMutation({
      callerUserId: callerCtx.userId,
      callerIsVerifiedSuperAdmin: callerCtx.isVerifiedSuperAdmin,
      callerPermissions: callerCtx.permissions,
      targetUser: targetUserRaw,
      targetAuthMaps,
      beforePermissions,
      afterPermissions: normalizedAfter,
      reason: cleanReason,
    });

    const anyEnabledAfter = ALL_HARDWARE_PERMISSION_KEYS.some((k) => normalizedAfter[k] === true);
    const nextStatus: 'ACTIVE' | 'REVOKED' = anyEnabledAfter ? 'ACTIVE' : 'REVOKED';

    const logId = generateSafeFirestoreId('hwperm_log');
    const auditId = generateSafeFirestoreId('audit_hwperm');

    const profileDoc: HardwareUserPermissionProfile = {
      id: targetUserId,
      user_id: targetUserId,
      status: nextStatus,
      preset: resolvedPreset,
      permissions: normalizedAfter,
      version: versionAfter,
      updated_at: nowIso,
      updated_by: callerCtx.userId,
      updated_by_auth_uid: callerCtx.authUid,
      updated_by_name: callerCtx.userDoc.name || callerCtx.actor.name || callerCtx.userId,
      reason: cleanReason,
    };

    const logDoc: HardwarePermissionLog = {
      id: logId,
      target_user_id: targetUserId,
      target_user_name: targetUserRaw!.name || targetUserId,
      target_user_email: targetUserRaw!.email || '',
      actor_user_id: callerCtx.userId,
      actor_auth_uid: callerCtx.authUid,
      actor_name: callerCtx.userDoc.name || callerCtx.actor.name || callerCtx.userId,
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

    const activityWrite = buildRuleBoundActivityWrite({
      actor: callerCtx.actor,
      module: 'mrp',
      action: beforeProfile ? 'UPDATE' : 'CREATE',
      entityType: 'mrp_hardware_permissions',
      entityId: targetUserId,
      entityLabel: targetUserRaw!.name || targetUserId,
      summary: `Updated Hardware permissions for ${targetUserRaw!.name || targetUserId} (${changedKeys.length} capability change${changedKeys.length === 1 ? '' : 's'}): ${cleanReason}`,
      proof: {
        collection: HARDWARE_PERMISSION_COLLECTIONS.permissions,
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
      firestore,
      authOverride: callerCtx.session,
    });

    // PHASE 2: ATOMIC WRITES ONLY
    tx.set(targetPermRef, {
      ...profileDoc,
      updated_at_server: serverTimestamp(),
    });

    tx.set(doc(firestore, HARDWARE_PERMISSION_COLLECTIONS.permissionLogs, logId), {
      ...logDoc,
      created_at_server: serverTimestamp(),
    });

    // Respect strict firestore.rules `auditLogs` schema (`hasOnly` 8 fields — NO `ip_metadata`)
    tx.set(doc(firestore, 'auditLogs', auditId), {
      id: auditId,
      event_type: 'PERMISSION_CHANGED',
      user_id: callerCtx.userId,
      user_email: callerCtx.userDoc.email || callerCtx.session.email || '',
      user_role: String(callerCtx.actor.role || callerCtx.userDoc.role || 'staff'),
      target_resource: `mrp_hardware_permissions/${targetUserId}`,
      details: `Changed ${changedKeys.length} Hardware capability key(s) for ${targetUserRaw!.name || targetUserId} (${presetBefore} -> ${resolvedPreset}). Reason: ${cleanReason}`,
      timestamp: serverTimestamp(),
    });

    tx.set(activityWrite.ref, activityWrite.data);

    return {
      profile: profileDoc,
      log: logDoc,
    };
  });
}
