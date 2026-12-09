// -----------------------------------------------------------------------------
// The guard of the STO keys (src/api/keyGuard.js): the hash of the minute, the
// quota window, the refusal kept as fingerprints, the server clock, /data.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOCK_SKEW_MS,
  FALLBACK_BUDGET,
  fingerprint,
  hashTime,
  isKeyRefusal,
  isQuotaAnswer,
  isRefused,
  keyGuardState,
  loadKeyGuard,
  observeAnswer,
  QUOTA_PAUSE_MIN_MS,
  quotaBudget,
  reserveDownload,
  resetKeyGuard,
  setKeyGuardClock,
  setKeyGuardDataDir,
  setKeyGuardReader,
  stopKeyGuard,
} from '../src/api/keyGuard.js';
import { NETWORK, stoHash, stoMinute } from '../src/network.js';
import { KEYS, keyedConfig } from './helpers/keys.js';

const WINDOW = NETWORK.realtime.quota.windowMs;

/** A clock that only moves when told: monotonic and wall apart. */
function manualClock({ mono = 1_000, wall = Date.UTC(2026, 11, 9, 12) } = {}) {
  const clock = {
    mono,
    wall,
    monotonic: () => clock.mono,
    now: () => clock.wall,
    advance(ms) {
      clock.mono += ms;
      clock.wall += ms;
    },
  };
  return clock;
}

/** An answer of the STO, dated by its server clock. */
function answer(status, serverMs) {
  return { status, headers: new Headers({ date: new Date(serverMs).toUTCString() }) };
}

let clock;
const config = keyedConfig();

/** A refusal of the trip file, then another one a minute later (two cycles). */
function refuseTwice(status = 401, pair = config) {
  let sentAt = clock.now();
  const first = observeAnswer(answer(status, sentAt), pair, { primary: true, sentAt });
  clock.advance(61_000);
  sentAt = clock.now();
  const second = observeAnswer(answer(status, sentAt), pair, { primary: true, sentAt });
  return [first, second];
}

beforeEach(async () => {
  await resetKeyGuard();
  clock = manualClock();
  setKeyGuardClock(clock);
});
afterEach(async () => {
  await resetKeyGuard();
});

/** A /data folder of the test's own, removed after it. */
async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sto-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  setKeyGuardDataDir(dir);
  return dir;
}

test('the hash is the upper case SHA-256 of the private key and the UTC minute', () => {
  assert.equal(stoMinute(Date.UTC(2019, 11, 30, 14, 30, 59, 999)), '20191230T1430Z');
  assert.equal(stoMinute(Date.UTC(2026, 0, 1, 0, 0, 0)), '20260101T0000Z');
  // Computed apart (Python hashlib) for the test private key.
  assert.equal(
    stoHash(KEYS.api_secret, Date.UTC(2019, 11, 30, 14, 30, 12)),
    '6D970E0DF6D206015EC4550349857C5543E71D6F7BAE3C91A1CA22A7CC53CB7F',
  );
  const signed = new URL(
    NETWORK.realtime.authorize(
      NETWORK.realtime.tripUpdatesUrl,
      config,
      Date.UTC(2019, 11, 30, 14, 30),
    ).url,
  );
  assert.equal(signed.searchParams.get('file'), 'trip');
  assert.equal(signed.searchParams.get('key'), KEYS.api_key.toUpperCase());
  assert.equal(
    signed.searchParams.get('hash'),
    stoHash(KEYS.api_secret, Date.UTC(2019, 11, 30, 14, 30)),
  );
  assert.ok(!signed.href.includes(KEYS.api_secret));
});

test('the quota: 96 downloads per 10 minutes, counted before they leave', () => {
  assert.equal(quotaBudget(), 96);
  assert.ok(quotaBudget() < NETWORK.realtime.quota.max);
  for (let i = 0; i < quotaBudget(); i += 1) {
    assert.equal(reserveDownload(), 0);
    clock.advance(1_000);
  }
  const wait = reserveDownload();
  assert.ok(wait > 0 && wait <= WINDOW);
  assert.equal(keyGuardState().sent, quotaBudget());
  // The first download leaves the window: one slot frees.
  clock.advance(wait);
  assert.equal(reserveDownload(), 0);
  assert.ok(reserveDownload() > 0);
});

test('a refusal is a 401, a 403, or a 400 naming the key; a quota answer is not', () => {
  assert.equal(isKeyRefusal(401, ''), true);
  // A web page (a firewall, a proxy) never refuses the keys.
  assert.equal(isKeyRefusal(403, '<html>Forbidden</html>'), false);
  assert.equal(isKeyRefusal(403, '  <!DOCTYPE html><title>Blocked</title>'), false);
  assert.equal(isKeyRefusal(401, 'Access denied', 'text/html; charset=utf-8'), false);
  assert.equal(isKeyRefusal(403, 'Forbidden', 'text/plain'), true);
  assert.equal(isKeyRefusal(400, 'Invalid key'), true);
  assert.equal(isKeyRefusal(400, 'Bad hash'), true);
  assert.equal(isKeyRefusal(400, 'Missing arguments'), false);
  assert.equal(isKeyRefusal(400, 'Missing arguments: key'), false);
  assert.equal(isKeyRefusal(403, 'Daily limit reached'), false);
  assert.equal(isKeyRefusal(500, 'key'), false);
  assert.equal(isQuotaAnswer(403, 'Quota exceeded'), true);
  assert.equal(isQuotaAnswer(400, 'Daily limit reached'), true);
  assert.equal(isQuotaAnswer(509, 'Bandwidth limit'), true);
  // A 404 or a 5xx page saying "limit" is not the quota of the keys.
  assert.equal(isQuotaAnswer(404, 'limit'), false);
  assert.equal(isQuotaAnswer(503, 'Rate limit of the proxy'), false);
  assert.equal(isQuotaAnswer(403, '<html><body>Quota exceeded</body></html>'), false);
  assert.equal(isQuotaAnswer(403, 'quota', 'text/html'), false);
  assert.equal(isQuotaAnswer(403, `quota ${'x'.repeat(3000)}`), false);
  assert.equal(isQuotaAnswer(429, 'quota'), false);
  assert.equal(isQuotaAnswer(200, 'quota'), false);
});

test('two refusals of the trip file in a row stop the pair; the alerts never do', () => {
  const sentAt = clock.now();
  const primary = { primary: true, sentAt };
  assert.equal(observeAnswer(answer(403, sentAt), config, { primary: false, sentAt }), 'other');
  assert.equal(observeAnswer(answer(403, sentAt), config, { primary: false, sentAt }), 'other');
  assert.equal(isRefused(config), false);
  assert.equal(observeAnswer(answer(403, sentAt), config, primary), 'refused-once');
  assert.equal(isRefused(config), false);
  // A good answer in between starts the count again.
  assert.equal(observeAnswer(answer(200, sentAt), config, primary), 'ok');
  assert.deepEqual(refuseTwice(401), ['refused-once', 'refused']);
  assert.equal(isRefused(config), true);
  // Either key changed: a new pair, tried.
  assert.equal(isRefused(keyedConfig({ api_key: 'a'.repeat(32) })), false);
  assert.equal(isRefused(keyedConfig({ api_secret: 'b'.repeat(64) })), false);
  // The public key in another case is the same key.
  assert.equal(isRefused(keyedConfig({ api_key: KEYS.api_key.toUpperCase() })), true);
});

test('a new pair whose fingerprints collide is still tried in the same run', () => {
  refuseTwice();
  const { refused } = keyGuardState();
  // Bounded search of a pair with the same two 8-bit fingerprints.
  let other = null;
  for (let i = 0; i < 2_000_000 && !other; i += 1) {
    const candidate = keyedConfig({ api_secret: `${i}`.padStart(64, 'c') });
    const value = `${candidate.api_key.toUpperCase()}\u0000${candidate.api_secret}`;
    if (fingerprint('a', value) === refused.a && fingerprint('b', value) === refused.b) {
      other = candidate;
    }
  }
  assert.ok(other, 'no colliding pair found within the bound');
  assert.equal(isRefused(other), false);
});

test('a refusal survives a restart as fingerprints only; a new pair is tried', async (t) => {
  const dir = await dataDir(t);
  await loadKeyGuard();
  refuseTwice();
  await stopKeyGuard();
  const text = await readFile(join(dir, 'sto-key.json'), 'utf8');
  assert.ok(!text.includes(KEYS.api_key) && !text.includes(KEYS.api_key.toUpperCase()));
  assert.ok(!text.includes(KEYS.api_secret));
  const saved = JSON.parse(text);
  assert.ok(Number.isInteger(saved.refused.a) && saved.refused.a <= 255);

  // A restart: the same pair stays refused, another is tried.
  await resetKeyGuard();
  setKeyGuardClock(clock);
  setKeyGuardDataDir(dir);
  await loadKeyGuard();
  assert.equal(isRefused(keyedConfig({ api_secret: 'd'.repeat(64) })), false);
  assert.equal(isRefused(config), true);
  // An answered download (with another pair) ends the refusal.
  observeAnswer(answer(200, clock.now()), config, { primary: true, sentAt: clock.now() });
  assert.equal(isRefused(config), false);
});

test('the window survives a restart, dated on the wall clock', async (t) => {
  const dir = await dataDir(t);
  await loadKeyGuard();
  for (let i = 0; i < 90; i += 1) reserveDownload();
  await stopKeyGuard();
  await resetKeyGuard();
  // Restarted a minute later, on another monotonic origin.
  clock.wall += 60_000;
  clock.mono = 5;
  setKeyGuardClock(clock);
  setKeyGuardDataDir(dir);
  await loadKeyGuard();
  assert.equal(keyGuardState().sent, 90);
  for (let i = 0; i < quotaBudget() - 90; i += 1) assert.equal(reserveDownload(), 0);
  assert.ok(reserveDownload() > 0);
});

test('downloads dated in the future or out of the window are dropped', async (t) => {
  const dir = await dataDir(t);
  const now = clock.now();
  await writeFile(
    join(dir, 'sto-key.json'),
    JSON.stringify({
      version: 1,
      salt: 'abc',
      refused: { a: 300, b: 1 },
      downloads: [now + 60_000, now - WINDOW - 1, now - 1_000, 'x'],
    }),
  );
  await loadKeyGuard();
  assert.equal(keyGuardState().sent, 1);
  // A fingerprint that is not a byte is no refusal.
  assert.equal(keyGuardState().refused, null);
});

test('an unreadable /data is not an empty one: fallback budget, nothing written', async (t) => {
  const dir = await dataDir(t);
  const cases = [
    ['EACCES', () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))],
    ['EIO', () => Promise.reject(Object.assign(new Error('io'), { code: 'EIO' }))],
    ['truncated', () => Promise.resolve('{"version":1,"salt":"a","downl')],
    ['too large', () => Promise.resolve(`{"salt":"${'a'.repeat(1_100_000)}"}`)],
  ];
  for (const [name, reader] of cases) {
    await resetKeyGuard();
    setKeyGuardClock(clock);
    setKeyGuardDataDir(dir);
    setKeyGuardReader(reader);
    await loadKeyGuard();
    assert.equal(keyGuardState().storeState, 'unreadable', name);
    for (let i = 0; i < FALLBACK_BUDGET; i += 1) assert.equal(reserveDownload(), 0, name);
    assert.ok(reserveDownload() > 0, name);
    await stopKeyGuard(50);
  }
  // Nothing was written over the file that could not be read.
  await assert.rejects(readFile(join(dir, 'sto-key.json')), { code: 'ENOENT' });
});

test('a directory in place of the file is unreadable too, and read again later', async (t) => {
  const dir = await dataDir(t);
  await mkdir(join(dir, 'sto-key.json'));
  await loadKeyGuard();
  assert.equal(keyGuardState().storeState, 'unreadable');
  await rm(join(dir, 'sto-key.json'), { recursive: true });
  // The next read (the 10 s timer, called here at once) finds nothing: a
  // fresh start, written from now on.
  await loadKeyGuard();
  assert.equal(keyGuardState().storeState, 'loaded');
  await stopKeyGuard();
  assert.ok(JSON.parse(await readFile(join(dir, 'sto-key.json'), 'utf8')).salt);
});

test('a clock off by minutes: the refusal is the clock, the hash follows the server', () => {
  const sentAt = clock.now();
  const server = sentAt + 5 * 60_000;
  assert.equal(observeAnswer(answer(403, server), config, { primary: true, sentAt }), 'clock');
  assert.equal(isRefused(config), false);
  assert.ok(Math.abs(hashTime() - server) < 1_000);
  // Steady skew: a refusal now counts.
  const next = hashTime();
  assert.equal(
    observeAnswer(answer(403, next), config, { primary: true, sentAt: next - 5 * 60_000 }),
    'refused-once',
  );
  // A skew under the bound is ours: no correction.
  assert.equal(
    observeAnswer(answer(200, sentAt + CLOCK_SKEW_MS - 1_000), config, { primary: true, sentAt }),
    'ok',
  );
  assert.equal(hashTime(), clock.now());
});

test('a quota answer stops every download 15 minutes, doubling', () => {
  const sentAt = clock.now();
  const quota = { status: 403, headers: new Headers() };
  assert.equal(
    observeAnswer(quota, config, { primary: false, sentAt, body: 'Quota exceeded' }),
    'quota',
  );
  assert.equal(reserveDownload(), QUOTA_PAUSE_MIN_MS);
  clock.advance(QUOTA_PAUSE_MIN_MS);
  assert.equal(reserveDownload(), 0);
  observeAnswer(quota, config, { primary: true, sentAt, body: 'daily limit' });
  assert.equal(reserveDownload(), 2 * QUOTA_PAUSE_MIN_MS);
  // Never a refusal of the keys.
  assert.equal(isRefused(config), false);
});

test('after a restart, one matching fingerprint is not a refusal: both must match', async (t) => {
  const dir = await dataDir(t);
  const value = `${KEYS.api_key.toUpperCase()}\u0000${KEYS.api_secret}`;
  const salt = 'fixed-salt';
  const a = fingerprint('a', value, salt);
  const b = fingerprint('b', value, salt);
  await writeFile(
    join(dir, 'sto-key.json'),
    JSON.stringify({ version: 1, salt, refused: { a, b: (b + 1) % 256 }, downloads: [] }),
  );
  await loadKeyGuard();
  assert.equal(isRefused(config), false);
  await stopKeyGuard();
  await resetKeyGuard();
  setKeyGuardClock(clock);
  setKeyGuardDataDir(dir);
  await writeFile(
    join(dir, 'sto-key.json'),
    JSON.stringify({ version: 1, salt, refused: { a, b }, downloads: [] }),
  );
  await loadKeyGuard();
  assert.equal(isRefused(config), true);
});

test('two refusals in the same minute, or under a minute apart, are one refusal', () => {
  const at = (ms) => ({ primary: true, sentAt: ms });
  clock.wall = Date.UTC(2026, 11, 9, 12, 0, 30);
  // Two stops of one cycle, or two clicks of the test button: same second.
  let sentAt = clock.now();
  assert.equal(observeAnswer(answer(401, sentAt), config, at(sentAt)), 'refused-once');
  clock.advance(300);
  sentAt = clock.now();
  assert.equal(observeAnswer(answer(401, sentAt), config, at(sentAt)), 'refused-once');
  assert.equal(observeAnswer(answer(403, sentAt), config, at(sentAt)), 'refused-once');
  assert.equal(isRefused(config), false);
  // 59 s later, in the next UTC minute (12:01:29): still too close.
  clock.advance(59_000);
  sentAt = clock.now();
  assert.equal(observeAnswer(answer(401, sentAt), config, at(sentAt)), 'refused-once');
  assert.equal(isRefused(config), false);
  // A minute after the first counted one: the pair is refused.
  clock.advance(1_000);
  sentAt = clock.now();
  assert.equal(observeAnswer(answer(401, sentAt), config, at(sentAt)), 'refused');
  assert.equal(isRefused(config), true);
});

test('a second refusal signed with the same UTC minute does not count', () => {
  // The monotonic clock runs ahead (a suspended VM), the hash minute did not change.
  let sentAt = clock.now();
  const opts = { primary: true, sentAt, hashAt: Date.UTC(2026, 11, 9, 12, 0, 5) };
  assert.equal(observeAnswer(answer(401, sentAt), config, opts), 'refused-once');
  clock.mono += 120_000;
  sentAt = clock.now();
  assert.equal(observeAnswer(answer(401, sentAt), config, { ...opts, sentAt }), 'refused-once');
  assert.equal(isRefused(config), false);
});

test('a firewall page in 403 is never a refusal of the keys', () => {
  for (let i = 0; i < 4; i += 1) {
    const sentAt = clock.now();
    const verdict = observeAnswer(
      { status: 403, headers: new Headers({ date: new Date(sentAt).toUTCString() }) },
      config,
      { primary: true, sentAt, body: '<html><h1>Access denied</h1></html>' },
    );
    assert.equal(verdict, 'other');
    assert.equal(
      observeAnswer(answer(403, sentAt), config, {
        primary: true,
        sentAt,
        body: 'denied',
        contentType: 'text/html',
      }),
      'other',
    );
    clock.advance(61_000);
  }
  assert.equal(isRefused(config), false);
});

test('/data unreadable: 20 downloads per 10 minutes at most', async (t) => {
  await dataDir(t);
  setKeyGuardReader(async () => {
    throw Object.assign(new Error('io'), { code: 'EIO' });
  });
  await loadKeyGuard();
  let sent = 0;
  while (reserveDownload() === 0 && sent < 200) sent += 1;
  assert.equal(sent, 20);
  await stopKeyGuard();
});
