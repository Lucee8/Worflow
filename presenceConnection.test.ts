import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPresenceController,
  evaluatePresenceForUidBucket,
  isPresenceSessionActive,
  PRESENCE_STALE_TIMEOUT_MS,
  resolveStaffPresenceFromMap,
  type PresenceAdapter,
  type PresenceMapByUid,
  type PresenceSessionsMap,
} from './src/db/presenceService';
import {
  createConnectionMonitor,
  evaluateConnectionSnapshot,
  type ConnectionMonitorAdapter,
  type ConnectionMonitorSnapshot,
} from './src/db/connectionMonitor';
import { resolvePersistedStaffSession } from './src/db/authSessionHelpers';
import { isFirebaseSessionInvalidError, isFirebaseTransientError } from './src/db/firebase';
import { formatLastSeenIST } from './src/utils/lastSeen';
import type { User } from './src/types';

function createInMemoryRtdbEnv(initialNowMs = 1_765_560_000_000) {
  let nowMs = initialNowMs;
  const presence: PresenceMapByUid = {};
  const disconnectHandlers = new Map<string, () => void>();
  const connectedSubscribers = new Map<string, Set<(connected: boolean) => void>>();
  const ownSessionSubscribers = new Map<string, Set<(sessions: PresenceSessionsMap | null) => void>>();
  const sessionConnectedState = new Map<string, boolean>();
  let updateHeartbeatCalls = 0;

  const notifyOwnSessions = (uid: string) => {
    const subs = ownSessionSubscribers.get(uid);
    if (!subs) return;
    const snap = presence[uid]?.sessions ? { ...presence[uid]!.sessions } : null;
    for (const cb of subs) cb(snap);
  };

  const makeAdapterForClient = (clientKey: string): PresenceAdapter => ({
    now: () => nowMs,
    serverTimestampValue: () => nowMs,
    subscribeConnected: (cb) => {
      if (!connectedSubscribers.has(clientKey)) {
        connectedSubscribers.set(clientKey, new Set());
      }
      connectedSubscribers.get(clientKey)!.add(cb);
      return () => {
        connectedSubscribers.get(clientKey)?.delete(cb);
      };
    },
    registerDisconnectRemove: async (uid, sid) => {
      const path = `${uid}/${sid}`;
      disconnectHandlers.set(path, () => {
        if (presence[uid]?.sessions?.[sid]) {
          delete presence[uid]!.sessions![sid];
          notifyOwnSessions(uid);
        }
      });
    },
    cancelDisconnect: async (uid, sid) => {
      disconnectHandlers.delete(`${uid}/${sid}`);
    },
    writeSession: async (uid, sid, payload) => {
      if (!presence[uid]) presence[uid] = { sessions: {} };
      if (!presence[uid]!.sessions) presence[uid]!.sessions = {};
      presence[uid]!.sessions![sid] = payload as any;
      notifyOwnSessions(uid);
    },
    updateHeartbeat: async (uid, sid) => {
      updateHeartbeatCalls += 1;
      const existing = presence[uid]?.sessions?.[sid];
      if (existing) {
        existing.lastHeartbeat = nowMs;
        notifyOwnSessions(uid);
      }
    },
    removeSession: async (uid, sid) => {
      if (presence[uid]?.sessions?.[sid]) {
        delete presence[uid]!.sessions![sid];
        notifyOwnSessions(uid);
      }
    },
    readOwnSessions: (uid, cb) => {
      if (!ownSessionSubscribers.has(uid)) {
        ownSessionSubscribers.set(uid, new Set());
      }
      ownSessionSubscribers.get(uid)!.add(cb);
      cb(presence[uid]?.sessions ? { ...presence[uid]!.sessions } : null);
      return () => {
        ownSessionSubscribers.get(uid)?.delete(cb);
      };
    },
  });

  const emitClientConnected = async (clientKey: string, connected: boolean) => {
    sessionConnectedState.set(clientKey, connected);
    const subs = connectedSubscribers.get(clientKey);
    if (!subs) return;
    for (const cb of subs) {
      await cb(connected);
    }
  };

  const simulateAbruptDisconnect = (uid: string, sid: string) => {
    const handler = disconnectHandlers.get(`${uid}/${sid}`);
    if (handler) {
      disconnectHandlers.delete(`${uid}/${sid}`);
      handler();
    }
  };

  return {
    getNow: () => nowMs,
    advanceTime: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    presence,
    makeAdapterForClient,
    emitClientConnected,
    simulateAbruptDisconnect,
    getConnectedListenerCount: (clientKey: string) => connectedSubscribers.get(clientKey)?.size ?? 0,
    getOwnSessionListenerCount: (uid: string) => ownSessionSubscribers.get(uid)?.size ?? 0,
    getUpdateHeartbeatCalls: () => updateHeartbeatCalls,
  };
}

const flushAsync = () => new Promise((r) => setTimeout(r, 15));

const STAFF_YOGESH: User = {
  id: 'user_yogesh_mgr',
  auth_uid: 'uid_yogesh',
  name: 'Yogesh',
  email: 'yogesh@gmail.com',
  role: 'manager',
  initials: 'YG',
  status: 'ACTIVE',
  is_active: true,
  last_seen: '2026-12-01T12:15:00.000Z',
  created_at: '2026-07-04T02:00:00Z',
};

const STAFF_SWAPNIL: User = {
  id: 'user_swapnil',
  auth_uid: 'uid_swapnil',
  name: 'swapnildesigner',
  email: 'swapnildesigner2121@gmail.com',
  role: 'cnc_workshop',
  initials: 'SD',
  status: 'ACTIVE',
  is_active: true,
  last_seen: '2026-12-10T12:23:00.000Z',
  created_at: '2026-11-01T10:00:00Z',
};

const STAFF_NEVER_SIGNED_IN: User = {
  id: 'user_aryan',
  name: 'Aryan Chauhan',
  email: 'aryanchauhan4545@gmail.com',
  role: 'polish_person',
  initials: 'AC',
  status: 'ACTIVE',
  is_active: true,
  last_seen: 'Never active yet',
  created_at: '2026-11-01T10:00:00Z',
};

test('1. Multiple staff online simultaneously and spoofing protection', async () => {
  const env = createInMemoryRtdbEnv();

  const yogeshCtrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_yogesh_1',
    adapter: env.makeAdapterForClient('yogesh_1'),
  });
  const swapnilCtrl = createPresenceController({
    authUid: 'uid_swapnil',
    staffId: STAFF_SWAPNIL.id,
    sessionId: 'sess_swapnil_1',
    adapter: env.makeAdapterForClient('swapnil_1'),
  });

  yogeshCtrl.start();
  swapnilCtrl.start();
  await env.emitClientConnected('yogesh_1', true);
  await env.emitClientConnected('swapnil_1', true);
  await flushAsync();

  // Attempt to spoof another user's authUid inside a different bucket is rejected by evaluator
  env.presence['uid_attacker'] = {
    sessions: {
      sess_spoof: {
        sessionId: 'sess_spoof',
        authUid: 'uid_yogesh', // Mismatched bucket owner
        staffId: STAFF_NEVER_SIGNED_IN.id,
        state: 'online',
        connectedAt: env.getNow(),
        lastHeartbeat: env.getNow(),
      },
    },
  };

  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, true);
  assert.equal(resolveStaffPresenceFromMap(STAFF_SWAPNIL, env.presence, env.getNow()).isOnline, true);
  assert.equal(resolveStaffPresenceFromMap(STAFF_NEVER_SIGNED_IN, env.presence, env.getNow()).isOnline, false);
  assert.equal(evaluatePresenceForUidBucket(env.presence['uid_attacker'], 'uid_attacker', env.getNow()).isOnline, false);

  await yogeshCtrl.stop();
  await swapnilCtrl.stop();
});

test('2 & 3 & 4. Same staff on multiple devices/tabs stays Online when one tab closes', async () => {
  const env = createInMemoryRtdbEnv();

  const desktopTab1 = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_desktop_tab1',
    deviceLabel: 'Chrome • Windows',
    adapter: env.makeAdapterForClient('desktop_1'),
  });
  const desktopTab2 = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_desktop_tab2',
    deviceLabel: 'Chrome • Windows',
    adapter: env.makeAdapterForClient('desktop_2'),
  });
  const mobileDevice = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_mobile_1',
    deviceLabel: 'Safari • iOS',
    adapter: env.makeAdapterForClient('mobile_1'),
  });

  desktopTab1.start();
  desktopTab2.start();
  mobileDevice.start();
  await env.emitClientConnected('desktop_1', true);
  await env.emitClientConnected('desktop_2', true);
  await env.emitClientConnected('mobile_1', true);
  await flushAsync();

  let summary = resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow());
  assert.equal(summary.isOnline, true);
  assert.equal(summary.activeSessionsCount, 3);
  assert.equal(summary.activeDeviceCount, 2);

  // Close Tab 1 — Tab 2 and Mobile remain active so user stays Online
  await desktopTab1.stop();
  summary = resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow());
  assert.equal(summary.isOnline, true);
  assert.equal(summary.activeSessionsCount, 2);

  // Close Tab 2 — Mobile device still keeps user Online
  await desktopTab2.stop();
  summary = resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow());
  assert.equal(summary.isOnline, true);
  assert.equal(summary.activeSessionsCount, 1);

  // Close last remaining session -> Offline
  await mobileDevice.stop();
  summary = resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow());
  assert.equal(summary.isOnline, false);
  assert.equal(summary.activeSessionsCount, 0);
});

test('5. Browser closed unexpectedly removes session via onDisconnect() and expires stale sessions', async () => {
  const env = createInMemoryRtdbEnv();

  const tabCtrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_crash',
    heartbeatIntervalMs: 60_000,
    adapter: env.makeAdapterForClient('crash_client'),
  });

  tabCtrl.start();
  await env.emitClientConnected('crash_client', true);
  await flushAsync();
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, true);

  // Server triggers onDisconnect().remove() on abrupt socket closure
  env.simulateAbruptDisconnect('uid_yogesh', 'sess_crash');
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);

  // Also test stale zombie session cleanup when heartbeat stops updating
  env.presence['uid_yogesh'] = {
    sessions: {
      sess_zombie: {
        sessionId: 'sess_zombie',
        authUid: 'uid_yogesh',
        staffId: STAFF_YOGESH.id,
        state: 'online',
        connectedAt: env.getNow(),
        lastHeartbeat: env.getNow(),
      },
    },
  };

  assert.equal(
    isPresenceSessionActive(env.presence['uid_yogesh']!.sessions!.sess_zombie, 'uid_yogesh', env.getNow()),
    true
  );

  // Advance past PRESENCE_STALE_TIMEOUT_MS (75s)
  env.advanceTime(PRESENCE_STALE_TIMEOUT_MS + 1_000);
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);

  // Reconnecting a fresh tab prunes the stale zombie session automatically
  const freshCtrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_fresh',
    adapter: env.makeAdapterForClient('fresh_client'),
  });
  freshCtrl.start();
  await env.emitClientConnected('fresh_client', true);
  await flushAsync();
  assert.equal(env.presence['uid_yogesh']?.sessions?.sess_zombie, undefined);
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, true);

  await tabCtrl.stop();
  await freshCtrl.stop();
});

test('6, 7 & 8. Connection monitor reflects real Firebase RTDB connectivity (Online/Offline/Connecting), not just navigator.onLine', async () => {
  let navOnline = true;
  let onNavOnline: () => void = () => {};
  let onNavOffline: () => void = () => {};
  let onRtdbConn: (c: boolean) => void = () => {};
  let onRtdbErr: (msg: string) => void = () => {};
  let navListeners = 0;
  let rtdbListeners = 0;
  let clockIso = '2026-12-12T13:23:00.000Z';

  // Case A: RTDB not configured (no databaseURL) -> must NEVER show Online even when navigator.onLine is true
  const unconfiguredSnap = evaluateConnectionSnapshot({
    navigatorOnline: true,
    rtdbConfigured: false,
    rtdbConnected: null,
    connectingTimedOut: false,
    lastError: null,
    lastConnectedAt: null,
  });
  assert.equal(unconfiguredSnap.state, 'offline');
  assert.match(unconfiguredSnap.errorMessage || '', /not configured/i);

  // Case B: RTDB configured -> starts in Connecting, flips to Online on .info/connected === true
  const adapter: ConnectionMonitorAdapter = {
    rtdbConfigured: true,
    connectingGraceTimeoutMs: 40,
    nowIso: () => clockIso,
    isNavigatorOnline: () => navOnline,
    subscribeNavigatorEvents: (onlineCb, offlineCb) => {
      navListeners += 1;
      onNavOnline = onlineCb;
      onNavOffline = offlineCb;
      return () => {
        navListeners -= 1;
      };
    },
    subscribeRtdbConnected: (connCb, errCb) => {
      rtdbListeners += 1;
      onRtdbConn = connCb;
      onRtdbErr = errCb;
      return () => {
        rtdbListeners -= 1;
      };
    },
  };

  const history: ConnectionMonitorSnapshot[] = [];
  const monitor = createConnectionMonitor(adapter);
  const unsub = monitor.subscribe((s) => history.push(s));

  assert.equal(monitor.getSnapshot().state, 'connecting');

  // Firebase RTDB connects
  onRtdbConn(true);
  assert.equal(monitor.getSnapshot().state, 'online');
  assert.equal(monitor.getSnapshot().lastConnectedAt, '2026-12-12T13:23:00.000Z');
  // Verify Asia/Kolkata display for last connection time
  assert.equal(
    formatLastSeenIST(monitor.getSnapshot().lastConnectedAt, new Date('2026-12-12T20:00:00+05:30')),
    'Today, 6:53 PM'
  );

  // 6. Internet disconnected
  navOnline = false;
  onNavOffline();
  assert.equal(monitor.getSnapshot().state, 'offline');
  assert.equal(monitor.getSnapshot().navigatorOnline, false);

  // 7. Internet restored -> enters Connecting, then Online once RTDB reconnects
  navOnline = true;
  onNavOnline();
  assert.equal(monitor.getSnapshot().state, 'connecting');
  clockIso = '2026-12-12T13:25:00.000Z';
  onRtdbConn(true);
  assert.equal(monitor.getSnapshot().state, 'online');
  assert.equal(monitor.getSnapshot().lastConnectedAt, '2026-12-12T13:25:00.000Z');

  // 8. Firebase temporarily unavailable while browser has internet -> transitions to Offline
  onRtdbConn(false);
  assert.equal(monitor.getSnapshot().state, 'connecting');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(monitor.getSnapshot().state, 'offline');
  assert.match(monitor.getSnapshot().errorMessage || '', /unreachable/i);

  // Explicit Firebase error
  onRtdbErr('Permission denied on RTDB');
  assert.equal(monitor.getSnapshot().state, 'offline');
  assert.equal(monitor.getSnapshot().errorMessage, 'Permission denied on RTDB');

  // Listener cleanup check
  unsub();
  monitor.dispose();
  assert.equal(navListeners, 0);
  assert.equal(rtdbListeners, 0);
  assert.ok(history.length >= 4);
});

test('9. Authentication session expiration stops presence without altering Last Seen', async () => {
  const env = createInMemoryRtdbEnv();
  const ctrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_auth_check',
    adapter: env.makeAdapterForClient('auth_client'),
  });

  ctrl.start();
  await env.emitClientConnected('auth_client', true);
  await flushAsync();
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, true);

  // Simulated Firebase Auth token revocation / expiration
  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'uid_yogesh',
      email: STAFF_YOGESH.email,
      getIdTokenResult: async () => {
        const err = new Error('Token expired') as Error & { code: string };
        err.code = 'auth/user-token-expired';
        throw err;
      },
    },
    {
      resolveFromRemote: async () => STAFF_YOGESH,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => STAFF_YOGESH,
      localUsers: [STAFF_YOGESH],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'unauthenticated');
  assert.equal(outcome.shouldSignOut, true);

  // App effect tears down presence controller when authStatus leaves 'authenticated'
  await ctrl.stop();
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);
  // Last Seen remains untouched historical login timestamp
  assert.equal(STAFF_YOGESH.last_seen, '2026-12-01T12:15:00.000Z');
});

test('10. Listener cleanup and duplicate connection prevention', async () => {
  const env = createInMemoryRtdbEnv();
  const ctrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_dedupe',
    heartbeatIntervalMs: 30,
    adapter: env.makeAdapterForClient('dedupe_client'),
  });

  // Calling start() multiple times must not create duplicate listeners or duplicate sessions
  ctrl.start();
  ctrl.start();
  ctrl.start();
  assert.equal(env.getConnectedListenerCount('dedupe_client'), 1);
  assert.equal(env.getOwnSessionListenerCount('uid_yogesh'), 1);

  await env.emitClientConnected('dedupe_client', true);
  await new Promise((r) => setTimeout(r, 85));
  assert.ok(env.getUpdateHeartbeatCalls() >= 1);

  // Disconnect pauses heartbeat timer
  const callsAtDisconnect = env.getUpdateHeartbeatCalls();
  await env.emitClientConnected('dedupe_client', false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(env.getUpdateHeartbeatCalls(), callsAtDisconnect);

  // Stop cleans up all listeners and removes session
  await ctrl.stop();
  await ctrl.stop(); // Idempotent stop
  assert.equal(env.getConnectedListenerCount('dedupe_client'), 0);
  assert.equal(env.getOwnSessionListenerCount('uid_yogesh'), 0);
  assert.equal(ctrl.isStarted(), false);
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);
});
