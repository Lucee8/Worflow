/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  onDisconnect,
  onValue,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
  type Database,
} from 'firebase/database';
import type { User } from '../types';
import { auth, rtdb } from './firebase';
import { hasPermission, isActiveUserRecord } from '../permissions';

export const PRESENCE_HEARTBEAT_INTERVAL_MS = 25_000;
export const PRESENCE_STALE_TIMEOUT_MS = 75_000;
export const PRESENCE_FUTURE_SKEW_TOLERANCE_MS = 60_000;

export function canViewStaffPresence(user: User | null | undefined): boolean {
  if (!user) return false;
  return isActiveUserRecord(user) && hasPermission(user.role, 'users');
}

export interface PresenceSessionRecord {
  sessionId: string;
  authUid: string;
  staffId?: string;
  state: 'online';
  connectedAt: number;
  lastHeartbeat: number;
  deviceLabel?: string;
}

export type PresenceSessionsMap = Record<string, PresenceSessionRecord>;

export interface PresenceUidBucket {
  sessions?: PresenceSessionsMap;
}

export type PresenceMapByUid = Record<string, PresenceUidBucket | undefined>;

export interface StaffPresenceSummary {
  isOnline: boolean;
  activeSessionsCount: number;
  activeDeviceCount: number;
  lastHeartbeatMs: number | null;
}

export function createTabSessionId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `sess_${Date.now().toString(36)}_${rand}`;
}

export function detectDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Workshop Client';
  const ua = navigator.userAgent || '';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
      ? 'Chrome'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('Windows')
    ? 'Windows'
    : ua.includes('Mac OS')
      ? 'macOS'
      : ua.includes('Android')
        ? 'Android'
        : ua.includes('iPhone') || ua.includes('iPad')
          ? 'iOS'
          : ua.includes('Linux')
            ? 'Linux'
            : 'Device';
  return `${browser} • ${os}`.slice(0, 80);
}

/**
 * Determines whether a single session node is live (online + non-stale heartbeat).
 */
export function isPresenceSessionActive(
  session: unknown,
  expectedAuthUid: string,
  nowMs: number = Date.now(),
  staleTimeoutMs: number = PRESENCE_STALE_TIMEOUT_MS
): session is PresenceSessionRecord {
  if (!session || typeof session !== 'object') return false;
  const rec = session as Partial<PresenceSessionRecord>;
  if (rec.state !== 'online') return false;
  if (typeof rec.authUid !== 'string' || rec.authUid !== expectedAuthUid) return false;
  if (typeof rec.sessionId !== 'string' || !rec.sessionId) return false;
  if (typeof rec.lastHeartbeat !== 'number' || !Number.isFinite(rec.lastHeartbeat) || rec.lastHeartbeat <= 0) {
    return false;
  }
  const ageMs = nowMs - rec.lastHeartbeat;
  if (ageMs < -PRESENCE_FUTURE_SKEW_TOLERANCE_MS) return false;
  return ageMs <= staleTimeoutMs;
}

/**
 * Determines whether a user's own session is genuinely expired/corrupted and safe to prune.
 * Never deletes a session solely because its timestamp is slightly ahead of local clock skew.
 */
export function isOwnSessionExpiredForCleanup(
  session: unknown,
  expectedAuthUid: string,
  serverNowMs: number,
  staleTimeoutMs: number = PRESENCE_STALE_TIMEOUT_MS
): boolean {
  if (!session || typeof session !== 'object') return true;
  const rec = session as Partial<PresenceSessionRecord>;
  if (rec.state !== 'online') return true;
  if (typeof rec.authUid !== 'string' || rec.authUid !== expectedAuthUid) return true;
  if (typeof rec.sessionId !== 'string' || !rec.sessionId) return true;
  if (typeof rec.lastHeartbeat !== 'number' || !Number.isFinite(rec.lastHeartbeat) || rec.lastHeartbeat <= 0) {
    return true;
  }
  return serverNowMs - rec.lastHeartbeat > staleTimeoutMs;
}

/**
 * Evaluates all sessions inside a single user's `/presence/{authUid}` bucket.
 */
export function evaluatePresenceForUidBucket(
  bucket: PresenceUidBucket | undefined | null,
  expectedAuthUid: string,
  nowMs: number = Date.now(),
  staleTimeoutMs: number = PRESENCE_STALE_TIMEOUT_MS
): StaffPresenceSummary {
  const sessions = bucket?.sessions;
  if (!sessions || typeof sessions !== 'object' || !expectedAuthUid) {
    return {
      isOnline: false,
      activeSessionsCount: 0,
      activeDeviceCount: 0,
      lastHeartbeatMs: null,
    };
  }

  let activeSessionsCount = 0;
  let lastHeartbeatMs: number | null = null;
  const deviceLabels = new Set<string>();

  for (const [sessionKey, sessionVal] of Object.entries(sessions)) {
    if (!isPresenceSessionActive(sessionVal, expectedAuthUid, nowMs, staleTimeoutMs)) continue;
    if (sessionVal.sessionId !== sessionKey) continue;
    activeSessionsCount += 1;
    if (lastHeartbeatMs === null || sessionVal.lastHeartbeat > lastHeartbeatMs) {
      lastHeartbeatMs = sessionVal.lastHeartbeat;
    }
    deviceLabels.add(sessionVal.deviceLabel || sessionVal.sessionId);
  }

  return {
    isOnline: activeSessionsCount > 0,
    activeSessionsCount,
    activeDeviceCount: deviceLabels.size,
    lastHeartbeatMs,
  };
}

/**
 * Resolves live Online/Offline status for a Staff Directory `User` strictly from RTDB `/presence`
 * using their verified Firebase Auth UID (`user.auth_uid`). Never infers presence from Firestore `last_seen`.
 */
export function resolveStaffPresenceFromMap(
  user: Pick<User, 'id' | 'auth_uid'>,
  presenceMap: PresenceMapByUid,
  nowMs: number = Date.now(),
  staleTimeoutMs: number = PRESENCE_STALE_TIMEOUT_MS
): StaffPresenceSummary {
  const uid = String(user.auth_uid || '').trim();
  if (uid && presenceMap[uid]) {
    return evaluatePresenceForUidBucket(presenceMap[uid], uid, nowMs, staleTimeoutMs);
  }
  // Fallback ONLY if document ID itself is the Firebase Auth UID and contains matching authUid sessions
  const fallbackId = String(user.id || '').trim();
  if (!uid && fallbackId && presenceMap[fallbackId]) {
    return evaluatePresenceForUidBucket(presenceMap[fallbackId], fallbackId, nowMs, staleTimeoutMs);
  }
  return {
    isOnline: false,
    activeSessionsCount: 0,
    activeDeviceCount: 0,
    lastHeartbeatMs: null,
  };
}

export interface PresenceAdapter {
  subscribeConnected: (cb: (connected: boolean) => void) => () => void;
  registerDisconnectRemove: (authUid: string, sessionId: string) => Promise<void>;
  cancelDisconnect: (authUid: string, sessionId: string) => Promise<void>;
  writeSession: (authUid: string, sessionId: string, payload: Record<string, unknown>) => Promise<void>;
  updateHeartbeat: (authUid: string, sessionId: string) => Promise<void>;
  removeSession: (authUid: string, sessionId: string) => Promise<void>;
  readOwnSessions?: (authUid: string, cb: (sessions: PresenceSessionsMap | null) => void) => () => void;
  subscribeServerTimeOffset?: (cb: (offsetMs: number) => void) => () => void;
  now?: () => number;
  serverTimestampValue?: () => unknown;
}

export interface PresenceController {
  readonly sessionId: string;
  readonly authUid: string;
  start: () => void;
  stop: () => Promise<void>;
  isStarted: () => boolean;
}

export interface CreatePresenceControllerOptions {
  authUid: string;
  staffId: string;
  sessionId?: string;
  deviceLabel?: string;
  heartbeatIntervalMs?: number;
  staleTimeoutMs?: number;
  adapter: PresenceAdapter;
  onError?: (err: unknown) => void;
}

/**
 * Testable, leak-free presence controller managing a single tab/device session in RTDB:
 * - Registers `onDisconnect().remove()` before writing online state
 * - Sends periodic heartbeats while connected
 * - Cleans up stale zombie sessions owned by the same user
 * - Prevents duplicate starts / timers / listeners
 * - Removes ONLY this tab's session on `stop()` so other open tabs/devices remain Online
 */
export function createPresenceController(options: CreatePresenceControllerOptions): PresenceController {
  const {
    authUid,
    staffId,
    sessionId = createTabSessionId(),
    deviceLabel = detectDeviceLabel(),
    heartbeatIntervalMs = PRESENCE_HEARTBEAT_INTERVAL_MS,
    staleTimeoutMs = PRESENCE_STALE_TIMEOUT_MS,
    adapter,
    onError,
  } = options;

  let started = false;
  let stopped = false;
  let connected = false;
  let serverTimeOffsetMs = 0;
  let unsubConnected: (() => void) | null = null;
  let unsubOwnSessions: (() => void) | null = null;
  let unsubServerOffset: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastHeartbeatSentMs = 0;

  const getNow = () => (adapter.now ? adapter.now() : Date.now());
  const getServerNow = () => getNow() + serverTimeOffsetMs;
  const getServerTs = () => (adapter.serverTimestampValue ? adapter.serverTimestampValue() : getNow());

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const sendHeartbeat = async () => {
    if (stopped || !connected) return;
    try {
      await adapter.updateHeartbeat(authUid, sessionId);
      lastHeartbeatSentMs = getNow();
    } catch (err) {
      onError?.(err);
    }
  };

  const cleanupStaleOwnSessions = (sessions: PresenceSessionsMap | null) => {
    if (stopped || !connected || !sessions || typeof sessions !== 'object') return;
    const serverNowMs = getServerNow();
    for (const [sid, rec] of Object.entries(sessions)) {
      if (sid === sessionId) continue;
      if (isOwnSessionExpiredForCleanup(rec, authUid, serverNowMs, staleTimeoutMs)) {
        adapter.removeSession(authUid, sid).catch(() => {});
      }
    }
  };

  const handleVisibilityChange = () => {
    if (stopped || !connected) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (getNow() - lastHeartbeatSentMs >= Math.floor(heartbeatIntervalMs / 2)) {
        void sendHeartbeat();
      }
    }
  };

  const handlePageUnload = () => {
    if (stopped) return;
    // Best-effort immediate removal; onDisconnect().remove() guarantees server cleanup if aborted mid-flight
    void adapter.removeSession(authUid, sessionId).catch(() => {});
  };

  const start = () => {
    if (started || stopped || !authUid) return;
    started = true;

    unsubConnected = adapter.subscribeConnected(async (isConnected) => {
      if (stopped) return;
      connected = isConnected;

      if (!isConnected) {
        clearHeartbeatTimer();
        return;
      }

      try {
        await adapter.registerDisconnectRemove(authUid, sessionId);
        if (stopped) return;

        const ts = getServerTs();
        await adapter.writeSession(authUid, sessionId, {
          sessionId,
          authUid,
          staffId,
          state: 'online',
          connectedAt: ts,
          lastHeartbeat: ts,
          deviceLabel,
        });
        if (stopped) {
          await adapter.removeSession(authUid, sessionId).catch(() => {});
          return;
        }
        lastHeartbeatSentMs = getNow();

        clearHeartbeatTimer();
        heartbeatTimer = setInterval(() => {
          void sendHeartbeat();
        }, heartbeatIntervalMs);
      } catch (err) {
        onError?.(err);
      }
    });

    if (adapter.subscribeServerTimeOffset) {
      unsubServerOffset = adapter.subscribeServerTimeOffset((offsetMs) => {
        if (Number.isFinite(offsetMs)) {
          serverTimeOffsetMs = offsetMs;
        }
      });
    }

    if (adapter.readOwnSessions) {
      unsubOwnSessions = adapter.readOwnSessions(authUid, cleanupStaleOwnSessions);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageUnload);
      window.addEventListener('beforeunload', handlePageUnload);
    }
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    connected = false;
    clearHeartbeatTimer();

    if (unsubConnected) {
      unsubConnected();
      unsubConnected = null;
    }
    if (unsubOwnSessions) {
      unsubOwnSessions();
      unsubOwnSessions = null;
    }
    if (unsubServerOffset) {
      unsubServerOffset();
      unsubServerOffset = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageUnload);
      window.removeEventListener('beforeunload', handlePageUnload);
    }

    try {
      await adapter.cancelDisconnect(authUid, sessionId).catch(() => {});
      await adapter.removeSession(authUid, sessionId);
    } catch {
      // Ignore network errors during teardown; onDisconnect() handles server cleanup
    }
  };

  return {
    sessionId,
    authUid,
    start,
    stop,
    isStarted: () => started && !stopped,
  };
}

export function createFirebaseRtdbPresenceAdapter(database: Database): PresenceAdapter {
  const sessionPath = (uid: string, sid: string) => `presence/${uid}/sessions/${sid}`;

  return {
    subscribeConnected: (cb) => {
      const connectedRef = ref(database, '.info/connected');
      return onValue(
        connectedRef,
        (snap) => {
          cb(snap.val() === true);
        },
        () => {
          cb(false);
        }
      );
    },
    registerDisconnectRemove: async (uid, sid) => {
      await onDisconnect(ref(database, sessionPath(uid, sid))).remove();
    },
    cancelDisconnect: async (uid, sid) => {
      await onDisconnect(ref(database, sessionPath(uid, sid))).cancel();
    },
    writeSession: async (uid, sid, payload) => {
      await set(ref(database, sessionPath(uid, sid)), payload);
    },
    updateHeartbeat: async (uid, sid) => {
      await update(ref(database, sessionPath(uid, sid)), {
        lastHeartbeat: serverTimestamp(),
      });
    },
    removeSession: async (uid, sid) => {
      await remove(ref(database, sessionPath(uid, sid)));
    },
    readOwnSessions: (uid, cb) => {
      const ownRef = ref(database, `presence/${uid}/sessions`);
      return onValue(
        ownRef,
        (snap) => {
          cb((snap.val() as PresenceSessionsMap | null) ?? null);
        },
        () => {
          // Ignore transient read errors on teardown
        }
      );
    },
    subscribeServerTimeOffset: (cb) => {
      const offsetRef = ref(database, '.info/serverTimeOffset');
      return onValue(
        offsetRef,
        (snap) => {
          const val = snap.val();
          cb(typeof val === 'number' && Number.isFinite(val) ? val : 0);
        },
        () => {
          cb(0);
        }
      );
    },
    serverTimestampValue: () => serverTimestamp(),
  };
}

let activeGlobalPresenceController: PresenceController | null = null;

/**
 * Starts (or preserves) a single live presence session for the authenticated active staff user on this browser tab.
 * Prevents duplicate presence sessions when React effects re-run for the same authUid.
 */
export function startLivePresenceForUser(
  user: User | null | undefined,
  onError?: (err: unknown) => void
): () => Promise<void> {
  if (!rtdb || !user?.auth_uid || !isActiveUserRecord(user)) {
    return async () => {};
  }

  const authUid = user.auth_uid.trim();
  if (!authUid) return async () => {};
  if (auth.currentUser && auth.currentUser.uid !== authUid) {
    return async () => {};
  }

  if (
    activeGlobalPresenceController &&
    activeGlobalPresenceController.isStarted() &&
    activeGlobalPresenceController.authUid === authUid
  ) {
    const existing = activeGlobalPresenceController;
    return async () => {
      if (activeGlobalPresenceController === existing) {
        activeGlobalPresenceController = null;
      }
      await existing.stop();
    };
  }

  const previous = activeGlobalPresenceController;
  if (previous) {
    activeGlobalPresenceController = null;
    void previous.stop();
  }

  const controller = createPresenceController({
    authUid,
    staffId: user.id,
    adapter: createFirebaseRtdbPresenceAdapter(rtdb),
    onError,
  });

  activeGlobalPresenceController = controller;
  controller.start();

  return async () => {
    if (activeGlobalPresenceController === controller) {
      activeGlobalPresenceController = null;
    }
    await controller.stop();
  };
}

export async function stopActiveLivePresence(): Promise<void> {
  if (!activeGlobalPresenceController) return;
  const controller = activeGlobalPresenceController;
  activeGlobalPresenceController = null;
  await controller.stop();
}

export function subscribeRealtimeServerTimeOffset(
  onOffsetMs: (offsetMs: number) => void
): () => void {
  if (!rtdb) {
    onOffsetMs(0);
    return () => {};
  }
  const offsetRef = ref(rtdb, '.info/serverTimeOffset');
  return onValue(
    offsetRef,
    (snap) => {
      const val = snap.val();
      onOffsetMs(typeof val === 'number' && Number.isFinite(val) ? val : 0);
    },
    () => {
      onOffsetMs(0);
    }
  );
}

/**
 * Subscribes to `/presence` in Firebase Realtime Database for live Staff Directory updates.
 * Enforces Staff Directory authorization before opening a listener and cleans up on unmount.
 */
export function subscribeAllStaffPresence(
  onUpdate: (presenceMap: PresenceMapByUid) => void,
  onError?: (err: Error) => void,
  authorizedUser?: User | null
): () => void {
  if (authorizedUser !== undefined && !canViewStaffPresence(authorizedUser)) {
    onUpdate({});
    onError?.(new Error('Unauthorized: Only active authorized Admin staff can read Staff Directory presence.'));
    return () => {};
  }

  if (!rtdb) {
    onUpdate({});
    return () => {};
  }

  const presenceRootRef = ref(rtdb, 'presence');
  return onValue(
    presenceRootRef,
    (snap) => {
      const val = snap.val();
      onUpdate(val && typeof val === 'object' ? (val as PresenceMapByUid) : {});
    },
    (err) => {
      onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  );
}
