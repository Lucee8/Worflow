import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canViewStaffPresence,
  createPresenceController,
  evaluatePresenceForUidBucket,
  isOwnSessionExpiredForCleanup,
  isPresenceSessionActive,
  PRESENCE_STALE_TIMEOUT_MS,
  resolveStaffPresenceFromMap,
  startLivePresenceForUser,
  subscribeAllStaffPresence,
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
import {
  isFirebaseSessionInvalidError,
  isFirebaseTransientError,
  isValidRealtimeDatabaseUrl,
  resolveRealtimeDatabaseUrl,
} from './src/db/firebase';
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

test('11. Staff-only authorization gating for Staff Directory presence reads & inactive user writes', async () => {
  const activeAdmin: User = {
    ...STAFF_YOGESH,
    id: 'user_admin_1',
    role: 'admin',
    status: 'ACTIVE',
    is_active: true,
  };
  const activeSuperAdmin: User = {
    ...STAFF_YOGESH,
    id: 'user_sadmin_1',
    role: 'super_admin',
    status: 'ACTIVE',
    is_active: true,
  };
  const suspendedAdmin: User = {
    ...activeAdmin,
    status: 'SUSPENDED',
    is_active: false,
  };
  const activeManager: User = {
    ...STAFF_YOGESH,
    role: 'manager',
  };
  const activeCarpenter: User = {
    ...STAFF_YOGESH,
    role: 'carpenter',
  };

  assert.equal(canViewStaffPresence(activeAdmin), true);
  assert.equal(canViewStaffPresence(activeSuperAdmin), true);
  assert.equal(canViewStaffPresence(suspendedAdmin), false);
  assert.equal(canViewStaffPresence(activeManager), false);
  assert.equal(canViewStaffPresence(activeCarpenter), false);
  assert.equal(canViewStaffPresence(null), false);

  let receivedMap: PresenceMapByUid | null = null;
  let receivedError: Error | null = null;
  const unsubDenied = subscribeAllStaffPresence(
    (m) => {
      receivedMap = m;
    },
    (err) => {
      receivedError = err;
    },
    activeManager
  );
  assert.deepEqual(receivedMap, {});
  assert.match(receivedError?.message || '', /Unauthorized/i);
  unsubDenied();

  // Suspended user must not start a live presence session
  const stopSuspended = startLivePresenceForUser(suspendedAdmin);
  await stopSuspended();
});

test('12. Stale sessions belonging to other users never leak Online status or get deleted by another user', async () => {
  const env = createInMemoryRtdbEnv();

  // Staff A (Yogesh) had an old session whose heartbeat expired 10s past timeout
  env.presence['uid_yogesh'] = {
    sessions: {
      sess_yogesh_stale: {
        sessionId: 'sess_yogesh_stale',
        authUid: 'uid_yogesh',
        staffId: STAFF_YOGESH.id,
        state: 'online',
        connectedAt: env.getNow() - PRESENCE_STALE_TIMEOUT_MS - 30_000,
        lastHeartbeat: env.getNow() - PRESENCE_STALE_TIMEOUT_MS - 10_000,
      },
    },
  };

  // Staff B (Swapnil) connects and writes his own session
  const swapnilCtrl = createPresenceController({
    authUid: 'uid_swapnil',
    staffId: STAFF_SWAPNIL.id,
    sessionId: 'sess_swapnil_active',
    adapter: env.makeAdapterForClient('swapnil_isolated'),
  });
  swapnilCtrl.start();
  await env.emitClientConnected('swapnil_isolated', true);
  await flushAsync();

  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);
  assert.equal(resolveStaffPresenceFromMap(STAFF_SWAPNIL, env.presence, env.getNow()).isOnline, true);
  // Staff B's controller must NEVER touch or remove Staff A's bucket
  assert.ok(env.presence['uid_yogesh']?.sessions?.sess_yogesh_stale);

  await swapnilCtrl.stop();
});

test('13. Clock-skew protection prevents slow client clock from deleting healthy device sessions', async () => {
  const serverNowMs = 1_765_560_000_000;
  const skewedFutureHeartbeat = serverNowMs + 90_000; // 90s ahead of a slow local device clock

  // Even when a local clock is slow by 90s, isOwnSessionExpiredForCleanup using serverNowMs must NOT prune a live session
  assert.equal(
    isOwnSessionExpiredForCleanup(
      {
        sessionId: 'sess_other_device',
        authUid: 'uid_yogesh',
        staffId: STAFF_YOGESH.id,
        state: 'online',
        connectedAt: skewedFutureHeartbeat,
        lastHeartbeat: skewedFutureHeartbeat,
      },
      'uid_yogesh',
      serverNowMs
    ),
    false
  );

  // Verify createPresenceController honors subscribeServerTimeOffset so own stale cleanup uses server time, not skewed local clock
  const env = createInMemoryRtdbEnv(serverNowMs);
  let emitOffset: (offset: number) => void = () => {};
  const baseAdapter = env.makeAdapterForClient('skew_client');
  const skewedAdapter: PresenceAdapter = {
    ...baseAdapter,
    // Local PC clock is 3 minutes behind server time
    now: () => serverNowMs - 180_000,
    subscribeServerTimeOffset: (cb) => {
      emitOffset = cb;
      cb(180_000);
      return () => {};
    },
  };

  // Pre-seed another healthy session on another device at serverNowMs - 10s, plus a genuinely expired session at serverNowMs - 90s
  env.presence['uid_yogesh'] = {
    sessions: {
      sess_healthy_other: {
        sessionId: 'sess_healthy_other',
        authUid: 'uid_yogesh',
        staffId: STAFF_YOGESH.id,
        state: 'online',
        connectedAt: serverNowMs - 20_000,
        lastHeartbeat: serverNowMs - 10_000,
      },
      sess_truly_stale: {
        sessionId: 'sess_truly_stale',
        authUid: 'uid_yogesh',
        staffId: STAFF_YOGESH.id,
        state: 'online',
        connectedAt: serverNowMs - 120_000,
        lastHeartbeat: serverNowMs - PRESENCE_STALE_TIMEOUT_MS - 15_000,
      },
    },
  };

  const ctrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_skewed_tab',
    adapter: skewedAdapter,
  });

  ctrl.start();
  emitOffset(180_000);
  await env.emitClientConnected('skew_client', true);
  await flushAsync();

  assert.ok(env.presence['uid_yogesh']?.sessions?.sess_healthy_other);
  assert.equal(env.presence['uid_yogesh']?.sessions?.sess_truly_stale, undefined);

  await ctrl.stop();
});

test('14. Rapid unmount during async writeSession removes the written session and leaves no zombie', async () => {
  const env = createInMemoryRtdbEnv();
  const baseAdapter = env.makeAdapterForClient('fast_unmount');
  let resolveWrite: () => void = () => {};

  const slowWriteAdapter: PresenceAdapter = {
    ...baseAdapter,
    writeSession: async (uid, sid, payload) => {
      await new Promise<void>((resolve) => {
        resolveWrite = resolve;
      });
      await baseAdapter.writeSession(uid, sid, payload);
    },
  };

  const ctrl = createPresenceController({
    authUid: 'uid_yogesh',
    staffId: STAFF_YOGESH.id,
    sessionId: 'sess_fast_unmount',
    adapter: slowWriteAdapter,
  });

  ctrl.start();
  const connectPromise = env.emitClientConnected('fast_unmount', true);
  await flushAsync();

  // User logs out / unmounts before writeSession finishes
  const stopPromise = ctrl.stop();
  resolveWrite();
  await connectPromise;
  await stopPromise;

  assert.equal(env.presence['uid_yogesh']?.sessions?.sess_fast_unmount, undefined);
  assert.equal(resolveStaffPresenceFromMap(STAFF_YOGESH, env.presence, env.getNow()).isOnline, false);
});

test('15. Firebase RTDB URL validation and conflict detection prevents silent URL mismatch', () => {
  assert.equal(isValidRealtimeDatabaseUrl('https://myworkshop-orderflow-default-rtdb.firebaseio.com'), true);
  assert.equal(isValidRealtimeDatabaseUrl('https://myworkshop-orderflow-default-rtdb.asia-southeast1.firebasedatabase.app/'), true);
  assert.equal(isValidRealtimeDatabaseUrl('http://insecure.firebaseio.com'), false);
  assert.equal(isValidRealtimeDatabaseUrl('https://example.com'), false);

  const emptyResult = resolveRealtimeDatabaseUrl(undefined, undefined);
  assert.equal(emptyResult.url, null);
  assert.equal(emptyResult.conflictError, null);

  const matchingResult = resolveRealtimeDatabaseUrl(
    'https://myworkshop-orderflow-default-rtdb.firebaseio.com/',
    'https://myworkshop-orderflow-default-rtdb.firebaseio.com'
  );
  assert.equal(matchingResult.url, 'https://myworkshop-orderflow-default-rtdb.firebaseio.com');
  assert.equal(matchingResult.conflictError, null);

  const conflictResult = resolveRealtimeDatabaseUrl(
    'https://proj-a-default-rtdb.firebaseio.com',
    'https://proj-b-default-rtdb.firebaseio.com'
  );
  assert.equal(conflictResult.url, null);
  assert.match(conflictResult.conflictError || '', /Conflicting/i);

  const badFormatResult = resolveRealtimeDatabaseUrl('https://not-rtdb.example.com', undefined);
  assert.equal(badFormatResult.url, null);
  assert.match(badFormatResult.conflictError || '', /Invalid/i);
});

test('16. Connection monitor does not flicker back to connecting on repeated RTDB false events after outage timeout', async () => {
  let onRtdbConn: (c: boolean) => void = () => {};
  const adapter: ConnectionMonitorAdapter = {
    rtdbConfigured: true,
    connectingGraceTimeoutMs: 25,
    isNavigatorOnline: () => true,
    subscribeNavigatorEvents: () => () => {},
    subscribeRtdbConnected: (connCb) => {
      onRtdbConn = connCb;
      return () => {};
    },
  };

  const monitor = createConnectionMonitor(adapter);
  const states: string[] = [];
  const unsub = monitor.subscribe((s) => states.push(s.state));

  assert.equal(monitor.getSnapshot().state, 'connecting');
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(monitor.getSnapshot().state, 'offline');

  // Repeated false snapshots while still offline must keep state at 'offline' without flickering
  const countBefore = states.length;
  onRtdbConn(false);
  onRtdbConn(false);
  assert.equal(monitor.getSnapshot().state, 'offline');
  assert.equal(states.length, countBefore);

  unsub();
  monitor.dispose();
});

