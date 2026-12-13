/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { initializeApp, getApp, getApps } from 'firebase/app';
import {
  getAuth,
  initializeAuth,
  browserLocalPersistence,
  browserPopupRedirectResolver,
} from 'firebase/auth';
import { 
  initializeFirestore, 
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager 
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import { getFunctions } from 'firebase/functions';
import { getDatabase, type Database } from 'firebase/database';
import firebaseConfig from '../firebase-applet-config.json';

// Initialize Firebase (Singleton pattern to prevent re-initialization errors)
export const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

export function isValidRealtimeDatabaseUrl(url: string): boolean {
  return /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:firebaseio\.com|firebasedatabase\.app)\/?$/i.test(
    url.trim()
  );
}

export function resolveRealtimeDatabaseUrl(
  configDatabaseUrl?: string | null,
  envDatabaseUrl?: string | null
): { url: string | null; conflictError: string | null } {
  const fromConfig = String(configDatabaseUrl || '').trim();
  const fromEnv = String(envDatabaseUrl || '').trim();

  if (fromConfig && fromEnv && fromConfig.replace(/\/+$/, '') !== fromEnv.replace(/\/+$/, '')) {
    return {
      url: null,
      conflictError:
        'Conflicting Firebase Realtime Database URLs configured between firebase-applet-config.json and VITE_FIREBASE_DATABASE_URL.',
    };
  }

  const candidate = fromConfig || fromEnv;
  if (!candidate) {
    return { url: null, conflictError: null };
  }

  if (!isValidRealtimeDatabaseUrl(candidate)) {
    return {
      url: null,
      conflictError: `Invalid Firebase Realtime Database URL format: "${candidate}".`,
    };
  }

  return { url: candidate.replace(/\/+$/, ''), conflictError: null };
}

export function getConfiguredRealtimeDatabaseUrl(): string | null {
  const fromConfig = (firebaseConfig as { databaseURL?: string }).databaseURL;
  const fromEnv =
    typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string | undefined> }).env
      ? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_FIREBASE_DATABASE_URL
      : undefined;
  const { url, conflictError } = resolveRealtimeDatabaseUrl(fromConfig, fromEnv);
  if (conflictError) {
    console.error(conflictError);
    return null;
  }
  return url;
}

export const rtdb: Database | null = (() => {
  const databaseUrl = getConfiguredRealtimeDatabaseUrl();
  if (!databaseUrl) return null;
  try {
    return getDatabase(app, databaseUrl);
  } catch (err) {
    console.warn('Firebase Realtime Database initialization notice:', err);
    return null;
  }
})();

export function isRealtimeDatabaseConfigured(): boolean {
  return rtdb !== null;
}

// Resolve Firestore database ID properly (respects named databases including ai-studio-* instances)
const rawDbId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;
const databaseId = rawDbId && rawDbId !== '(default)' ? rawDbId : undefined;

function getOrInitFirestore() {
  let cacheConfig: Record<string, unknown> = {};
  try {
    cacheConfig = {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    };
  } catch (err) {
    console.warn('Local cache initialization notice, falling back:', err);
  }

  const settings = {
    experimentalForceLongPolling: true,
    ...cacheConfig,
  };

  try {
    return databaseId
      ? initializeFirestore(app, settings, databaseId)
      : initializeFirestore(app, settings);
  } catch {
    try {
      const minimalSettings = { experimentalForceLongPolling: true };
      return databaseId
        ? initializeFirestore(app, minimalSettings, databaseId)
        : initializeFirestore(app, minimalSettings);
    } catch {
      return databaseId ? getFirestore(app, databaseId) : getFirestore(app);
    }
  }
}

export const db = getOrInitFirestore();

// Initialize Firebase Authentication with persistent local browser storage across refreshes & PWA restarts
export const auth = (() => {
  if (typeof window !== 'undefined') {
    try {
      return initializeAuth(app, {
        persistence: browserLocalPersistence,
        popupRedirectResolver: browserPopupRedirectResolver,
      });
    } catch {
      return getAuth(app);
    }
  }
  return getAuth(app);
})();

// Explicitly reinforce browserLocalPersistence (with safe fallback in storage-restricted or test contexts)
export const authPersistenceReady: Promise<void> =
  typeof window !== 'undefined'
    ? import('firebase/auth')
        .then((mod) => {
          if (typeof mod.setPersistence === 'function') {
            return mod.setPersistence(auth, browserLocalPersistence);
          }
          return undefined;
        })
        .catch((err) => {
          console.warn('Firebase Auth browserLocalPersistence notice:', err);
        })
    : Promise.resolve();

export function isFirebaseSessionInvalidError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    code === 'auth/user-disabled' ||
    code === 'auth/user-token-expired' ||
    code === 'auth/invalid-user-token' ||
    code === 'auth/id-token-revoked' ||
    code === 'auth/user-not-found' ||
    msg.includes('user-disabled') ||
    msg.includes('user-token-expired') ||
    msg.includes('id-token-revoked')
  );
}

export function isFirebaseTransientError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  return (
    code === 'auth/network-request-failed' ||
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'failed-precondition' ||
    msg.includes('network-request-failed') ||
    msg.includes('client is offline') ||
    msg.includes('unavailable') ||
    msg.includes('failed to get document because the client is offline')
  );
}

// Initialize Firebase Storage & Cloud Functions
export const storage = getStorage(app);
export const functions = getFunctions(app, 'us-central1');
try {
  // Prevent uploads from hanging indefinitely when network drops or bucket is unreachable
  storage.maxUploadRetryTime = 12000; // 12 seconds instead of default 10 minutes (600,000ms)
  storage.maxOperationRetryTime = 12000;
} catch (err) {
  console.warn('Could not set custom storage retry times:', err);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errMessage = error instanceof Error ? error.message : String(error);
  const errInfo: FirestoreErrorInfo = {
    error: errMessage,
    authInfo: {
      userId: auth.currentUser?.uid || 'offline-simulated-user',
      email: auth.currentUser?.email || 'admin@bhisesworkshop.com',
      emailVerified: auth.currentUser?.emailVerified || true,
      isAnonymous: auth.currentUser?.isAnonymous || false,
      tenantId: auth.currentUser?.tenantId || null,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.warn(`[Firestore ${operationType} ${path || ''}] Warning/Error:`, errMessage);
  return errInfo;
}
