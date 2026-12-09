// -----------------------------------------------------------------------------
// The guard of the user's STO keys: what may be sent with them, and when.
//
// Three rules of the STO terms and of this integration meet here:
//
//   - the quota: 120 downloads every 10 minutes for all the files of a key.
//     Every download is counted BEFORE it leaves, on the monotonic clock, in a
//     sliding window kept below the quota (`QUOTA_SHARE`); the window is saved
//     in /data/sto-key.json, so a container restarting in a loop does not
//     start from zero. While that file cannot be read, a small fallback
//     budget applies (an unreadable file is not an empty one);
//   - a refused pair of keys is never sent again on its own: two refusals in
//     a row of the trip file (401/403 that are not an HTML page, at least a
//     minute apart on the monotonic clock and signed with two different UTC
//     minutes, server clock agreeing with ours) mark the pair refused, in memory and in /data as two 8-bit
//     fingerprints with different labels and a random salt. Only a changed
//     pair lifts it: in this run the refused pair is compared whole (in
//     memory only), so a new pair is always tried even when its fingerprints
//     collide; after a restart, both fingerprints must match (1 in 65,536);
//   - the hash is salted with the current UTC minute: a container whose
//     clock is off would be refused with good keys. The server `Date` header
//     of every answer is read: past 30 s of skew, the minute is taken on the
//     server's clock, and a refusal seen while the clocks disagreed is not a
//     refusal of the keys.
//
// Nothing secret is kept: neither key, nor the hash, only 8-bit fingerprints.
// -----------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createLogger } from '@gladysassistant/integration-sdk';
import { NETWORK } from '../network.js';

const logger = createLogger({ name: 'key-guard' });

/** The share of the published quota this integration allows itself. */
export const QUOTA_SHARE = 0.8;
/** Downloads allowed per window while /data/sto-key.json cannot be read. */
export const FALLBACK_BUDGET = 20;
/** Skew past which the server clock salts the hash. */
export const CLOCK_SKEW_MS = 30_000;
/** Refusals of the trip file in a row that mark a pair of keys refused. */
export const REFUSALS_TO_STOP = 2;
/**
 * The least time between two refusals that count: the hash changes with the
 * UTC minute, so a second refusal within the same minute (a second stop, a
 * second click of the test button) proves nothing more than the first.
 */
export const REFUSAL_SPACING_MS = 60_000;
/** The longest file read: a window of timestamps and two fingerprints. */
const MAX_FILE_BYTES = 64 * 1024;

const quota = NETWORK.realtime?.quota ?? { max: 120, windowMs: 10 * 60_000 };

/** The downloads allowed in one window once /data has been read. */
export function quotaBudget() {
  return Math.floor(quota.max * QUOTA_SHARE);
}

// --- Clocks (injected by the tests) ------------------------------------------

let clock = { monotonic: () => performance.now(), now: () => Date.now() };

/** @param {{ monotonic?: () => number, now?: () => number }} [next] tests only */
export function setKeyGuardClock(next = {}) {
  clock = { monotonic: () => performance.now(), now: () => Date.now(), ...next };
}

// --- State --------------------------------------------------------------------

/** Downloads sent, on the monotonic clock. */
let sent = [];
/** 'idle' (never loaded: tests), 'loaded', or 'unreadable' (fallback budget). */
let storeState = 'idle';
let salt = randomBytes(16).toString('hex');
/** @type {{ a: number, b: number } | null} fingerprints of the refused pair */
let refusedPrints = null;
/** @type {string | null} the refused pair itself, in memory only */
let refusedValue = null;
/**
 * Refusals in a row: the pair, how many counted, and when the last counted
 * one was seen (monotonic) and signed (UTC minute of the hash).
 * @type {{ value: string, count: number, mono: number, minute: number } | null}
 */
let streak = null;
/** Server clock minus ours, when they disagree by more than CLOCK_SKEW_MS. */
let clockOffsetMs = 0;
/**
 * The STO said its quota (or the daily limit of the key, whose size it does
 * not publish) is reached: nothing is sent before `until` (monotonic), a
 * pause of 15 minutes doubling to 6 hours with the answers of that kind in a
 * row.
 * @type {{ until: number, count: number } | null}
 */
let quotaPause = null;
export const QUOTA_PAUSE_MIN_MS = 15 * 60_000;
export const QUOTA_PAUSE_MAX_MS = 6 * 60 * 60_000;

/** @param {{ api_key: string, api_secret: string }} config */
function credentialOf(config) {
  return `${String(config.api_key).toUpperCase()}\u0000${config.api_secret}`;
}

/**
 * An 8-bit fingerprint of a pair of keys.
 * @param {string} label
 * @param {string} value
 * @param {string} [withSalt]
 */
export function fingerprint(label, value, withSalt = salt) {
  return createHash('sha256').update(`${label}\u0000${withSalt}\u0000${value}`).digest()[0];
}

/** Whether the pair of keys of the configuration is the refused one. */
export function isRefused(config) {
  const value = credentialOf(config);
  if (refusedValue !== null) return refusedValue === value;
  if (!refusedPrints) return false;
  const match =
    refusedPrints.a === fingerprint('a', value) && refusedPrints.b === fingerprint('b', value);
  // From now on the pair is compared whole: a new one is always tried.
  if (match) refusedValue = value;
  return match;
}

/** The downloads allowed in the current window. */
function budget() {
  return storeState === 'unreadable' ? FALLBACK_BUDGET : quotaBudget();
}

/** Drop the downloads out of the window. */
function trim(monoNow) {
  sent = sent.filter((at) => monoNow - at < quota.windowMs && at <= monoNow);
}

/**
 * Count one download before it leaves. Returns 0 when it may leave, or the
 * time in ms before the window frees a slot (nothing counted then).
 */
export function reserveDownload() {
  const monoNow = clock.monotonic();
  if (quotaPause && quotaPause.until > monoNow) return quotaPause.until - monoNow;
  trim(monoNow);
  if (sent.length >= budget()) {
    return Math.max(1_000, quota.windowMs - (monoNow - sent[0]));
  }
  sent.push(monoNow);
  scheduleSave();
  return 0;
}

/**
 * The time left, in ms, of the pause the STO asked for by saying its quota is
 * reached (0: none): what the user is told, rather than the local window.
 */
export function quotaPausedFor() {
  const monoNow = clock.monotonic();
  return quotaPause && quotaPause.until > monoNow ? quotaPause.until - monoNow : 0;
}

/** The wall time the hash is salted with: the server's when they disagree. */
export function hashTime() {
  return clock.now() + clockOffsetMs;
}

/** The server clock correction in use, in ms (status and tests). */
export function clockOffset() {
  return clockOffsetMs;
}

/**
 * Read the answer of a download: the server clock, then a refusal.
 *
 * @param {{ status: number, headers: Headers }} response
 * @param {{ api_key: string, api_secret: string }} config
 * @param {{ primary: boolean, sentAt: number, body?: string, contentType?: string,
 *   hashAt?: number }} options
 *   `primary`: the trip file (a refusal of the alerts alone is never a
 *   refusal of the keys); `sentAt`: the wall time the request left; `body`:
 *   the error body, bounded; `contentType`: its type; `hashAt`: the wall time
 *   the hash was salted with (server clock when they disagree)
 * @returns {'ok' | 'clock' | 'quota' | 'refused-once' | 'refused' | 'other'}
 */
export function observeAnswer(
  response,
  config,
  { primary, sentAt, body = '', contentType = '', hashAt = sentAt + clockOffsetMs },
) {
  const serverNow = Date.parse(response.headers.get('date') ?? '');
  let skewed = false;
  if (Number.isFinite(serverNow)) {
    // The header has a one second resolution and the answer took some time:
    // the skew is measured against the time the request left.
    const skew = serverNow - sentAt;
    const wasOffset = clockOffsetMs;
    clockOffsetMs = Math.abs(skew) > CLOCK_SKEW_MS ? skew : 0;
    skewed = Math.abs(clockOffsetMs - wasOffset) > CLOCK_SKEW_MS;
    if (skewed) {
      logger.warn(
        `The STO server clock is ${Math.round(skew / 1000)} s from ours: the hash follows the server.`,
      );
    }
  }
  const status = response.status;
  if (status >= 200 && status < 300) {
    if (primary) streak = null;
    if (quotaPause) {
      quotaPause = null;
      scheduleSave();
    }
    if (refusedPrints || refusedValue !== null) {
      // An answered download was sent with another pair: the refusal is over.
      refusedPrints = null;
      refusedValue = null;
      scheduleSave();
    }
    return 'ok';
  }
  if (isQuotaAnswer(status, body, contentType)) {
    const count = (quotaPause?.count ?? 0) + 1;
    const ms = Math.min(QUOTA_PAUSE_MAX_MS, QUOTA_PAUSE_MIN_MS * 2 ** Math.min(count - 1, 10));
    quotaPause = { until: clock.monotonic() + ms, count };
    scheduleSave();
    logger.warn(
      `The STO says the quota of the key is reached: nothing sent for ${ms / 60_000} min.`,
    );
    return 'quota';
  }
  if (!isKeyRefusal(status, body, contentType)) return 'other';
  if (skewed) return 'clock';
  if (!primary) return 'other';
  const value = credentialOf(config);
  const monoNow = clock.monotonic();
  const minute = Math.floor(hashAt / 60_000);
  if (streak?.value !== value) {
    streak = { value, count: 1, mono: monoNow, minute };
    return 'refused-once';
  }
  // A refusal too close to the last counted one (same minute, same hash, or
  // under a minute on the monotonic clock) does not count.
  const age = monoNow - streak.mono;
  if (!(age >= REFUSAL_SPACING_MS) || minute === streak.minute) return 'refused-once';
  streak = { value, count: streak.count + 1, mono: monoNow, minute };
  if (streak.count < REFUSALS_TO_STOP) return 'refused-once';
  refusedValue = value;
  refusedPrints = { a: fingerprint('a', value), b: fingerprint('b', value) };
  streak = null;
  scheduleSave();
  logger.warn('The STO refused this pair of keys twice in a row: nothing more is sent with it.');
  return 'refused';
}

/**
 * Whether an error body is a web page rather than an answer of the API.
 * @param {string} body
 * @param {string} [contentType]
 */
export function isHtmlAnswer(body, contentType = '') {
  if (/\bhtml\b/i.test(String(contentType))) return true;
  return /^\s*<(?:!doctype|html|head|body|title|div|h1|p)\b/i.test(String(body ?? ''));
}

/** The longest error body read as a word of the API (a page is longer). */
const MAX_QUOTA_BODY = 2_048;

/**
 * Whether an answer says the quota of the key is reached: a 400, 403 or 509
 * with a short body of the API (not a page) naming a quota or a limit. A 429
 * is paused per file by src/api/http.js already; a 404 or a 5xx page that
 * happens to say "limit" is not the quota of the keys.
 * @param {number} status
 * @param {string} body
 * @param {string} [contentType]
 */
export function isQuotaAnswer(status, body, contentType = '') {
  if (![400, 403, 509].includes(status)) return false;
  if (String(body ?? '').length > MAX_QUOTA_BODY || isHtmlAnswer(body, contentType)) return false;
  const text = String(body ?? '').toLowerCase();
  return text.includes('quota') || /\blimit/.test(text);
}

/**
 * Whether an answer refuses the keys: 401 or 403, or a 400 naming the key or
 * the hash (the STO documents no error code; its 400 "Missing arguments" is
 * a malformed request, not a refusal). An answer about a quota or a limit is
 * never a refusal of the keys, nor is a web page (a firewall, a proxy, an IP
 * block: not the STO judging the keys).
 * @param {number} status
 * @param {string} body
 * @param {string} [contentType]
 */
export function isKeyRefusal(status, body, contentType = '') {
  if (isHtmlAnswer(body, contentType)) return false;
  const text = String(body ?? '').toLowerCase();
  if (text.includes('quota') || /\blimit/.test(text)) return false;
  if (status === 401 || status === 403) return true;
  return status === 400 && !text.includes('missing') && /\b(key|hash|cl[eé])\b/.test(text);
}

// --- /data ---------------------------------------------------------------------

let dataDir = '/data';
let saveQueue = Promise.resolve();
let saveWanted = false;
let loadTimer = null;
let loading = false;
let stopped = false;

/** @param {string} dir tests only */
export function setKeyGuardDataDir(dir) {
  dataDir = dir;
}

/** The file reader (tests inject EACCES, EIO). */
let fileReader = readFile;

/** @param {typeof readFile} [reader] tests only */
export function setKeyGuardReader(reader = readFile) {
  fileReader = reader;
}

function serialize() {
  const monoNow = clock.monotonic();
  const wallNow = clock.now();
  trim(monoNow);
  return `${JSON.stringify({
    version: 1,
    salt,
    refused: refusedPrints,
    quotaPause:
      quotaPause && quotaPause.until > monoNow
        ? { until: Math.round(wallNow + (quotaPause.until - monoNow)), count: quotaPause.count }
        : null,
    downloads: sent.map((at) => Math.round(wallNow - (monoNow - at))),
  })}\n`;
}

/** One write at a time, the last state wins; only after a good read. */
function scheduleSave() {
  if (stopped || storeState !== 'loaded') return;
  saveWanted = true;
  saveQueue = saveQueue.then(async () => {
    if (!saveWanted) return;
    saveWanted = false;
    const file = `${dataDir}/sto-key.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, serialize());
      await rename(`${file}.tmp`, file);
    } catch (err) {
      logger.warn(`Key guard not saved to /data: ${err.code ?? err.message}`);
    }
  });
}

/** A byte, or null. */
function byte(value) {
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

/**
 * Restore the window and the refusal of the previous run. A file that does
 * not exist starts afresh; one that cannot be read now is read again 10 s
 * later, one read at a time, and meanwhile the fallback budget applies and
 * nothing is written over it.
 */
export async function loadKeyGuard() {
  if (loading || stopped) return;
  loading = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  try {
    let text;
    try {
      text = await fileReader(`${dataDir}/sto-key.json`, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      text = null;
    }
    if (text !== null) {
      if (text.length > MAX_FILE_BYTES) throw new Error('sto-key.json too large');
      const saved = JSON.parse(text);
      if (!saved || typeof saved !== 'object' || typeof saved.salt !== 'string') {
        throw new Error('sto-key.json unreadable');
      }
      salt = saved.salt;
      // A pair refused before the read keeps its refusal, printed with the
      // salt of the file.
      if (refusedValue !== null) {
        refusedPrints = { a: fingerprint('a', refusedValue), b: fingerprint('b', refusedValue) };
      }
      const a = byte(saved.refused?.a);
      const b = byte(saved.refused?.b);
      // A refusal of this run wins over the saved one.
      if (refusedValue === null && !refusedPrints && a !== null && b !== null) {
        refusedPrints = { a, b };
      }
      const wallNow = clock.now();
      const monoNow = clock.monotonic();
      const past = (Array.isArray(saved.downloads) ? saved.downloads : [])
        .map(Number)
        // A date in the future (a clock set back, a file edited) is invalid.
        .filter((at) => Number.isFinite(at) && at <= wallNow && wallNow - at < quota.windowMs)
        .map((at) => monoNow - (wallNow - at));
      sent = [...past, ...sent].sort((x, y) => x - y);
      const left = Number(saved.quotaPause?.until) - wallNow;
      const count = Number(saved.quotaPause?.count);
      // A pause past its longest possible end (clock set back) is dropped.
      if (
        !quotaPause &&
        Number.isFinite(left) &&
        left > 0 &&
        left <= QUOTA_PAUSE_MAX_MS &&
        Number.isInteger(count) &&
        count >= 1 &&
        count <= 64
      ) {
        quotaPause = { until: monoNow + left, count };
      }
    }
    storeState = 'loaded';
    scheduleSave();
  } catch (err) {
    if (stopped) return;
    storeState = 'unreadable';
    logger.warn(`Key guard not read from /data (${err.code ?? err.message}): next try in 10 s`);
    loadTimer = setTimeout(() => loadKeyGuard(), 10_000);
    loadTimer.unref?.();
  } finally {
    loading = false;
  }
}

/** Stop the timers; the last save gets at most `maxWaitMs`. */
export async function stopKeyGuard(maxWaitMs = 2_000) {
  stopped = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  let timer;
  await Promise.race([
    saveQueue,
    new Promise((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  clearTimeout(timer);
}

/** Forget the downloads, the refusal and the clock (tests). */
export function clearKeyGuard() {
  sent = [];
  refusedPrints = null;
  refusedValue = null;
  streak = null;
  clockOffsetMs = 0;
  quotaPause = null;
}

/** Back to a fresh start (tests). */
export async function resetKeyGuard() {
  await saveQueue;
  stopped = false;
  saveWanted = false;
  clearTimeout(loadTimer);
  loadTimer = null;
  sent = [];
  storeState = 'idle';
  salt = randomBytes(16).toString('hex');
  refusedPrints = null;
  refusedValue = null;
  streak = null;
  clockOffsetMs = 0;
  quotaPause = null;
  dataDir = '/data';
  fileReader = readFile;
  clock = { monotonic: () => performance.now(), now: () => Date.now() };
}

/** Tests: the salt in use, and the downloads counted. */
export function keyGuardState() {
  return { salt, storeState, sent: sent.length, refused: refusedPrints };
}
