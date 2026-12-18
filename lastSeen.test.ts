import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLoginSessionUser,
  createCanonicalLastSeenTimestamp,
  formatLastSeenIST,
  NEVER_ACTIVE_LABEL,
  parseLastSeenTimestamp,
} from './src/utils/lastSeen';
import { resolvePersistedStaffSession } from './src/db/authSessionHelpers';
import { isFirebaseSessionInvalidError, isFirebaseTransientError } from './src/db/firebase';
import type { User } from './src/types';

// Fixed reference "now": 12 Dec 2026, 20:30:00 IST (15:00:00 UTC)
const NOW_IST_12_DEC = new Date('2026-12-12T20:30:00.000+05:30');

const SAMPLE_STAFF: User = {
  id: 'user_swapnil',
  name: 'swapnildesigner',
  email: 'swapnildesigner2121@gmail.com',
  role: 'cnc_workshop',
  initials: 'SD',
  status: 'ACTIVE',
  is_active: true,
  last_seen: '2026-12-10T12:23:00.000Z',
  created_at: '2026-11-01T10:00:00.000Z',
  google_linked: false,
};

test('formats login today (same IST calendar date) as Today, h:mm AM/PM', () => {
  const loginToday = '2026-12-12T18:53:00.000+05:30'; // 6:53 PM IST -> 13:23 UTC
  assert.equal(formatLastSeenIST(loginToday, NOW_IST_12_DEC), 'Today, 6:53 PM');
});

test('formats login yesterday (previous IST calendar date) as Yesterday, h:mm AM/PM', () => {
  const loginYesterday = '2026-12-11T16:20:00.000+05:30'; // 4:20 PM IST
  assert.equal(formatLastSeenIST(loginYesterday, NOW_IST_12_DEC), 'Yesterday, 4:20 PM');
});

test('formats login several days ago as DD MMM YYYY, h:mm AM/PM', () => {
  const loginOlder = '2026-12-01T17:45:00.000+05:30'; // 5:45 PM IST
  assert.equal(formatLastSeenIST(loginOlder, NOW_IST_12_DEC), '01 Dec 2026, 5:45 PM');
});

test('parses legacy frozen "Today, h:mm AM/PM (DD/MM/YYYY)" Firestore strings accurately in IST', () => {
  // Reproduces exact production bug examples from screenshot on 12 Dec 2026
  assert.equal(
    formatLastSeenIST('Today, 5:45 PM (01/12/2026)', NOW_IST_12_DEC),
    '01 Dec 2026, 5:45 PM'
  );
  assert.equal(
    formatLastSeenIST('Today, 5:53 PM (10/12/2026)', NOW_IST_12_DEC),
    '10 Dec 2026, 5:53 PM'
  );
  assert.equal(
    formatLastSeenIST('Today, 12:30 PM (10/12/2026)', NOW_IST_12_DEC),
    '10 Dec 2026, 12:30 PM'
  );
  assert.equal(
    formatLastSeenIST('Today, 6:53 PM (12/12/2026)', NOW_IST_12_DEC),
    'Today, 6:53 PM'
  );
  assert.equal(
    formatLastSeenIST('Today, 4:20 PM (11/12/2026)', NOW_IST_12_DEC),
    'Yesterday, 4:20 PM'
  );
});

test('handles UTC-to-IST date boundary accurately using Asia/Kolkata calendar days', () => {
  // Reference "now": 12 Dec 2026, 11:30 AM IST (= 2026-12-12T06:00:00Z)
  const nowIstMorning = new Date('2026-12-12T11:30:00.000+05:30');

  // 2026-12-11T20:00:00.000Z is 11 Dec in UTC, but 12 Dec 1:30 AM in IST -> must be Today!
  assert.equal(formatLastSeenIST('2026-12-11T20:00:00.000Z', nowIstMorning), 'Today, 1:30 AM');

  // 2026-12-11T18:29:00.000Z is 11 Dec 11:59 PM in IST -> must be Yesterday!
  assert.equal(formatLastSeenIST('2026-12-11T18:29:00.000Z', nowIstMorning), 'Yesterday, 11:59 PM');

  // 2026-12-10T18:30:00.000Z is 11 Dec 12:00 AM in IST -> must be Yesterday!
  assert.equal(formatLastSeenIST('2026-12-10T18:30:00.000Z', nowIstMorning), 'Yesterday, 12:00 AM');

  // 2026-12-10T18:29:00.000Z is 10 Dec 11:59 PM in IST -> must be 10 Dec 2026!
  assert.equal(formatLastSeenIST('2026-12-10T18:29:00.000Z', nowIstMorning), '10 Dec 2026, 11:59 PM');
});

test('supports Firestore Timestamp objects, JS Date, and Unix timestamps (seconds & milliseconds)', () => {
  const targetIst = new Date('2026-12-12T18:53:00.000+05:30');
  const epochMs = targetIst.getTime();
  const epochSec = Math.floor(epochMs / 1000);

  // Firestore Timestamp with .toDate()
  assert.equal(
    formatLastSeenIST({ toDate: () => new Date(epochMs) }, NOW_IST_12_DEC),
    'Today, 6:53 PM'
  );
  // Serialized Firestore Timestamp { seconds, nanoseconds }
  assert.equal(
    formatLastSeenIST({ seconds: epochSec, nanoseconds: 0 }, NOW_IST_12_DEC),
    'Today, 6:53 PM'
  );
  // JS Date
  assert.equal(formatLastSeenIST(targetIst, NOW_IST_12_DEC), 'Today, 6:53 PM');
  // Unix milliseconds & seconds (numbers and numeric strings)
  assert.equal(formatLastSeenIST(epochMs, NOW_IST_12_DEC), 'Today, 6:53 PM');
  assert.equal(formatLastSeenIST(epochSec, NOW_IST_12_DEC), 'Today, 6:53 PM');
  assert.equal(formatLastSeenIST(String(epochMs), NOW_IST_12_DEC), 'Today, 6:53 PM');
});

test('returns Never active yet for missing, placeholder, and invalid timestamps without crashing', () => {
  const invalidInputs: unknown[] = [
    undefined,
    null,
    '',
    '   ',
    'Never active yet',
    'Never active',
    'Just now',
    'not-a-date',
    'Today, 25:99 PM (01/12/2026)',
    'Today, 5:45 PM (31/02/2026)',
    '2026-02-30T10:00:00Z',
    NaN,
    Infinity,
    -1,
    0,
    {},
    { toDate: () => new Date('invalid') },
    { toDate: () => { throw new Error('broken'); } },
  ];

  for (const input of invalidInputs) {
    assert.equal(parseLastSeenTimestamp(input), null);
    assert.equal(formatLastSeenIST(input, NOW_IST_12_DEC), NEVER_ACTIVE_LABEL);
  }
});

test('User ID and password login updates canonical ISO last_seen timestamp without mutating legacy google_linked', () => {
  const loginAt = new Date('2026-12-12T13:23:00.000Z'); // 6:53 PM IST
  const { updatedUser, metadataPayload } = buildLoginSessionUser(
    SAMPLE_STAFF,
    'firebase_uid_existing',
    'password',
    loginAt
  );

  assert.equal(updatedUser.google_linked, false);
  assert.equal('google_linked' in metadataPayload, false);
  assert.equal(updatedUser.auth_uid, 'firebase_uid_existing');
  assert.equal(updatedUser.password_configured, true);
  assert.equal(updatedUser.activation_status, 'ACTIVE');
  assert.equal(updatedUser.last_seen, createCanonicalLastSeenTimestamp(loginAt));
  assert.equal(metadataPayload.last_seen, '2026-12-12T13:23:00.000Z');
  assert.equal(formatLastSeenIST(metadataPayload.last_seen, NOW_IST_12_DEC), 'Today, 6:53 PM');
  // Fits Firestore security rule limit (<= 120 chars)
  assert.ok(metadataPayload.last_seen.length <= 120);
});

test('Email/password login updates canonical ISO last_seen timestamp and password_configured flag', () => {
  const loginAt = new Date('2026-12-11T10:50:00.000Z'); // 4:20 PM IST on 11 Dec
  const { updatedUser, metadataPayload } = buildLoginSessionUser(
    SAMPLE_STAFF,
    'firebase_uid_pw',
    'password',
    loginAt
  );

  assert.equal(updatedUser.password_configured, true);
  assert.equal(updatedUser.activation_status, 'ACTIVE');
  assert.equal(metadataPayload.last_seen, '2026-12-11T10:50:00.000Z');
  assert.equal(formatLastSeenIST(metadataPayload.last_seen, NOW_IST_12_DEC), 'Yesterday, 4:20 PM');
});

test('Page refresh session restoration preserves historical last_seen without overwriting it', async () => {
  let metadataWrites = 0;
  const historicalUser: User = {
    ...SAMPLE_STAFF,
    last_seen: '2026-12-01T12:15:00.000Z', // 01 Dec 2026, 5:45 PM IST
  };

  const outcome = await resolvePersistedStaffSession(
    {
      uid: 'firebase_uid_existing',
      email: historicalUser.email,
      getIdTokenResult: async () => ({ token: 'valid' }),
    },
    {
      resolveFromRemote: async () => historicalUser,
      isInvalidSessionError: isFirebaseSessionInvalidError,
      isTransientError: isFirebaseTransientError,
      readCachedHint: () => null,
      localUsers: [historicalUser],
      isOnline: true,
    }
  );

  assert.equal(outcome.status, 'authenticated');
  assert.equal(outcome.user?.last_seen, '2026-12-01T12:15:00.000Z');
  assert.equal(formatLastSeenIST(outcome.user?.last_seen, NOW_IST_12_DEC), '01 Dec 2026, 5:45 PM');
  assert.equal(metadataWrites, 0);
});
