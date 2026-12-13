/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { onValue, ref } from 'firebase/database';
import { rtdb, isRealtimeDatabaseConfigured } from './firebase';

export type ConnectionMonitorState = 'online' | 'offline' | 'connecting';

export interface ConnectionMonitorSnapshot {
  state: ConnectionMonitorState;
  navigatorOnline: boolean;
  firebaseConnected: boolean;
  rtdbConfigured: boolean;
  lastConnectedAt: string | null;
  errorMessage: string | null;
}

export const CONNECTING_GRACE_TIMEOUT_MS = 6_000;

export interface ConnectionMonitorInputs {
  navigatorOnline: boolean;
  rtdbConfigured: boolean;
  rtdbConnected: boolean | null;
  connectingTimedOut: boolean;
  lastError: string | null;
  lastConnectedAt: string | null;
}

/**
 * Pure state machine evaluating actual Firebase Realtime Database connectivity.
 * Never reports 'online' solely from `navigator.onLine`.
 */
export function evaluateConnectionSnapshot(inputs: ConnectionMonitorInputs): ConnectionMonitorSnapshot {
  const {
    navigatorOnline,
    rtdbConfigured,
    rtdbConnected,
    connectingTimedOut,
    lastError,
    lastConnectedAt,
  } = inputs;

  if (!navigatorOnline) {
    return {
      state: 'offline',
      navigatorOnline: false,
      firebaseConnected: false,
      rtdbConfigured,
      lastConnectedAt,
      errorMessage: 'No internet connection detected.',
    };
  }

  if (!rtdbConfigured) {
    return {
      state: 'offline',
      navigatorOnline: true,
      firebaseConnected: false,
      rtdbConfigured: false,
      lastConnectedAt,
      errorMessage: 'Firebase Realtime Database URL is not configured.',
    };
  }

  if (rtdbConnected === true) {
    return {
      state: 'online',
      navigatorOnline: true,
      firebaseConnected: true,
      rtdbConfigured: true,
      lastConnectedAt,
      errorMessage: null,
    };
  }

  if (lastError) {
    return {
      state: 'offline',
      navigatorOnline: true,
      firebaseConnected: false,
      rtdbConfigured: true,
      lastConnectedAt,
      errorMessage: lastError,
    };
  }

  if (connectingTimedOut) {
    return {
      state: 'offline',
      navigatorOnline: true,
      firebaseConnected: false,
      rtdbConfigured: true,
      lastConnectedAt,
      errorMessage: 'Firebase Realtime Database is unreachable. Retrying automatically...',
    };
  }

  return {
    state: 'connecting',
    navigatorOnline: true,
    firebaseConnected: false,
    rtdbConfigured: true,
    lastConnectedAt,
    errorMessage: null,
  };
}

export interface ConnectionMonitorAdapter {
  rtdbConfigured: boolean;
  isNavigatorOnline: () => boolean;
  subscribeNavigatorEvents: (onOnline: () => void, onOffline: () => void) => () => void;
  subscribeRtdbConnected: (
    onConnectedChange: (connected: boolean) => void,
    onError: (message: string) => void
  ) => () => void;
  connectingGraceTimeoutMs?: number;
  nowIso?: () => string;
}

export interface ConnectionMonitorController {
  getSnapshot: () => ConnectionMonitorSnapshot;
  subscribe: (listener: (snapshot: ConnectionMonitorSnapshot) => void) => () => void;
  dispose: () => void;
}

export function createConnectionMonitor(adapter: ConnectionMonitorAdapter): ConnectionMonitorController {
  const graceMs = adapter.connectingGraceTimeoutMs ?? CONNECTING_GRACE_TIMEOUT_MS;
  const nowIso = adapter.nowIso ?? (() => new Date().toISOString());

  let navigatorOnline = adapter.isNavigatorOnline();
  let rtdbConnected: boolean | null = null;
  let connectingTimedOut = false;
  let lastError: string | null = null;
  let lastConnectedAt: string | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const listeners = new Set<(snapshot: ConnectionMonitorSnapshot) => void>();

  const buildSnapshot = () =>
    evaluateConnectionSnapshot({
      navigatorOnline,
      rtdbConfigured: adapter.rtdbConfigured,
      rtdbConnected,
      connectingTimedOut,
      lastError,
      lastConnectedAt,
    });

  let currentSnapshot = buildSnapshot();

  const clearGraceTimer = () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const emitIfChanged = () => {
    if (disposed) return;
    const next = buildSnapshot();
    const changed =
      next.state !== currentSnapshot.state ||
      next.navigatorOnline !== currentSnapshot.navigatorOnline ||
      next.firebaseConnected !== currentSnapshot.firebaseConnected ||
      next.rtdbConfigured !== currentSnapshot.rtdbConfigured ||
      next.lastConnectedAt !== currentSnapshot.lastConnectedAt ||
      next.errorMessage !== currentSnapshot.errorMessage;
    currentSnapshot = next;
    if (changed) {
      for (const listener of listeners) {
        listener(next);
      }
    }
  };

  const armGraceTimer = () => {
    clearGraceTimer();
    if (!adapter.rtdbConfigured || !navigatorOnline || rtdbConnected === true) return;
    connectingTimedOut = false;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!disposed && rtdbConnected !== true) {
        connectingTimedOut = true;
        emitIfChanged();
      }
    }, graceMs);
  };

  const unsubNavigator = adapter.subscribeNavigatorEvents(
    () => {
      navigatorOnline = true;
      lastError = null;
      if (rtdbConnected !== true) {
        armGraceTimer();
      }
      emitIfChanged();
    },
    () => {
      navigatorOnline = false;
      rtdbConnected = false;
      clearGraceTimer();
      emitIfChanged();
    }
  );

  let unsubRtdb = () => {};
  if (adapter.rtdbConfigured) {
    armGraceTimer();
    unsubRtdb = adapter.subscribeRtdbConnected(
      (isConnected) => {
        const wasConnected = rtdbConnected === true;
        rtdbConnected = isConnected;
        if (isConnected) {
          clearGraceTimer();
          connectingTimedOut = false;
          lastError = null;
          lastConnectedAt = nowIso();
        } else if (navigatorOnline) {
          // Only enter/re-arm 'connecting' grace window on live disconnect or if not already timed out offline
          if (wasConnected || !connectingTimedOut) {
            if (graceTimer === null) {
              armGraceTimer();
            }
          }
        }
        emitIfChanged();
      },
      (errMsg) => {
        rtdbConnected = false;
        clearGraceTimer();
        lastError = errMsg || 'Firebase Realtime Database connection error.';
        emitIfChanged();
      }
    );
  }

  return {
    getSnapshot: () => currentSnapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      listener(currentSnapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearGraceTimer();
      unsubNavigator();
      unsubRtdb();
      listeners.clear();
    },
  };
}

export function createBrowserFirebaseConnectionAdapter(): ConnectionMonitorAdapter {
  return {
    rtdbConfigured: isRealtimeDatabaseConfigured(),
    isNavigatorOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
    subscribeNavigatorEvents: (onOnline, onOffline) => {
      if (typeof window === 'undefined') return () => {};
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      return () => {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      };
    },
    subscribeRtdbConnected: (onConnectedChange, onError) => {
      if (!rtdb) return () => {};
      const connectedRef = ref(rtdb, '.info/connected');
      return onValue(
        connectedRef,
        (snap) => {
          onConnectedChange(snap.val() === true);
        },
        (err) => {
          onError(err instanceof Error ? err.message : String(err));
        }
      );
    },
  };
}
