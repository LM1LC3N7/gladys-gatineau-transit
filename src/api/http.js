// -----------------------------------------------------------------------------
// The one place this integration talks HTTP.
//
// Node 22+ ships `fetch`: no dependency. Every request carries a timeout (a
// stalled socket must not hold a poll forever) and a User-Agent naming the
// integration, which is what an open-data operator looks for in its logs
// before blocking an anonymous client.
//
// Two more guards live here, for every source at once:
//
//   - a source that answers 429, a 5xx, or not at all is left alone for a
//     while (a pause per source, growing from 1 minute to 6 hours, never
//     shorter than its `Retry-After`), so a struggling server never sees a
//     storm of retries; requests in flight together that fail together count
//     as one failure; the pause survives a restart (/data/pauses.json);
//   - a body is read up to a bound (`readBody`): a source serving something
//     huge is cut before it fills the 256 MB container.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createLogger } from '@gladysassistant/integration-sdk';

const logger = createLogger({ name: 'http' });

// The package name is the repository name: one source for the sister
// integrations.
const { name, version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);

export const USER_AGENT = `${name}/${version} (+https://github.com/LM1LC3N7/${name})`;

// One request to the operator or to the bike share answers in well under a
// second; ten seconds is a stalled connection, not a slow server.
export const REQUEST_TIMEOUT_MS = 10_000;

/** The pause after a first failure, then doubled per failure in a row. */
export const PAUSE_MIN_MS = 60_000;
/** The longest pause, `Retry-After` included. */
export const PAUSE_MAX_MS = 6 * 60 * 60_000;

/** The biggest body read: a whole-network TripUpdates feed is ~1 MB. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** The biggest error body read: only a few words of it are ever matched. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** A request not sent: its source is paused after failures. */
export class SourcePausedError extends Error {
  /**
   * @param {string} source
   * @param {number} retryInMs
   */
  constructor(source, retryInMs) {
    super(`${source} paused after failures, next try in ${Math.ceil(retryInMs / 1000)} s`);
    this.name = 'SourcePausedError';
    this.source = source;
    this.retryInMs = retryInMs;
  }
}

/** A body bigger than the bound: not read further. */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes) {
    super(`Response larger than ${maxBytes} bytes: not read`);
    this.name = 'ResponseTooLargeError';
  }
}

// --- Clocks (injected by the tests) ------------------------------------------

/**
 * The monotonic clock decides the pauses (a wall-clock jump neither lifts nor
 * stretches one); the wall clock only dates them in /data, for a restart.
 */
let clock = { monotonic: () => performance.now(), now: () => Date.now() };

/** @param {{ monotonic?: () => number, now?: () => number }} [next] tests only */
export function setHttpClock(next = {}) {
  clock = { monotonic: () => performance.now(), now: () => Date.now(), ...next };
}

// --- Pauses -------------------------------------------------------------------

/**
 * The paused sources, by key (origin + path: the TripUpdates and the alerts of
 * one server pause apart, every Transitous stop shares the Transitous pause).
 * `order` places the pause among the requests sent (`failuresInARow`,
 * `recordSuccess`).
 * @type {Map<string, { until: number, failures: number, order: number }>}
 */
const pauses = new Map();

/** Counts the requests sent and the failures, in the order they happen. */
let events = 0;

/** @param {string} url */
export function sourceKey(url) {
  const parsed = new URL(url);
  // The STO serves every file from one script (`download.php?file=trip`):
  // the file names the source, so the alerts and the trips pause apart. The
  // other query values (the key, the hash) never enter the key.
  const file = parsed.searchParams.get('file');
  return `${parsed.origin}${parsed.pathname}${file ? `?file=${file}` : ''}`;
}

/**
 * The delay a `Retry-After` asks for, in ms, or null. An HTTP date is read
 * against the server's own `Date` header (its clock, not ours); without a
 * readable `Date`, against ours.
 * @param {string | null} value
 * @param {string | null} dateHeader
 * @param {number} wallNow
 */
export function retryAfterMs(value, dateHeader, wallNow) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  // An HTTP date names its month ("Tue, 08 Dec 2026 07:24:30 GMT"): "-5"
  // or "2026" parse as dates in JavaScript, not here.
  if (!/^[A-Za-z]{3},? /.test(text) || text.length > 64) return null;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  const serverNow = Date.parse(String(dateHeader ?? ''));
  return Math.max(0, at - (Number.isFinite(serverNow) ? serverNow : wallNow));
}

/**
 * The pause of a source after one more failure in a row.
 * @param {number} failures the failures in a row, this one included
 * @param {number | null} asked the `Retry-After` delay, in ms
 */
export function pauseFor(failures, asked) {
  const growing = PAUSE_MIN_MS * 2 ** Math.min(Math.max(0, failures - 1), 16);
  return Math.min(PAUSE_MAX_MS, Math.max(growing, asked ?? 0));
}

/**
 * The failures in a row of a source, one more included. Requests in flight
 * together that fail together are one failure: ten requests refused at once
 * must not pause the source for hours. Only a request sent after the last
 * failure adds to the count.
 * @param {{ failures: number, order: number } | undefined} last
 * @param {number} sentAt the place of the request in `events`
 */
function failuresInARow(last, sentAt) {
  return (last?.failures ?? 0) + (last?.order > sentAt ? 0 : 1);
}

function recordFailure(key, sentAt, asked, { atLeast = 1, turn } = {}) {
  const last = pauses.get(key);
  const failures = Math.max(failuresInARow(last, sentAt), atLeast);
  const ms = pauseFor(failures, asked);
  // A second failure already on its way never shortens the pause asked before.
  const until = Math.max(last?.until ?? 0, clock.monotonic() + ms);
  pauses.set(key, { until, failures, order: ++events });
  if (turn) {
    const { refused = new Map(), waiting = new Map() } = turns.get(key) ?? {};
    refused.set(turn, (refused.get(turn) ?? 0) + 1);
    turns.set(key, { refused, waiting, until });
  }
  logger.warn(`${key}: failure #${failures}, paused for ${Math.round(ms / 1000)} s`);
  schedulePausesSave();
}

/**
 * A good answer lifts a pause, unless its request had left before the pause:
 * an answer already on its way says nothing of the 429 another one just got.
 * @param {string} key
 * @param {number} sentAt the place of the request in `events`
 */
function recordSuccess(key, sentAt) {
  const pause = pauses.get(key);
  if (!pause) return;
  if (pause.order < sentAt) pauses.delete(key);
  // The pause stays, but the source does answer: its count goes back to one.
  else if (pause.failures > 1) pause.failures = 1;
  else return;
  schedulePausesSave();
}

/**
 * The sources read one stop per request (`takesTurns`), per source key: the
 * failures in a row of each URL, the end of the last pause, and the URLs not
 * sent because of it, with the time they last asked.
 * @type {Map<string, { refused: Map<string, number>, until: number,
 *   waiting: Map<string, number> }>}
 */
const turns = new Map();

/** How long after a pause a stop that failed lets the others go first. */
const YIELD_WINDOW_MS = 2 * PAUSE_MIN_MS;

/**
 * How long a stop that asked during a pause is waited for: it asks again every
 * minute (src/devices/pollSchedule.js), one removed since never does.
 */
const WAITING_MS = 5 * PAUSE_MIN_MS;

/**
 * Whether a stop leaves the end of a pause to another one: the one that failed
 * the least goes first. Asked first after each pause, the stops always in error,
 * however many, would make it grow to 6 hours for all of them, the others never
 * being asked.
 * @param {string} key
 * @param {string} url
 */
function mustYield(key, url) {
  const turn = turns.get(key);
  const now = clock.monotonic();
  if (!turn || now - turn.until >= YIELD_WINDOW_MS) return false;
  const failures = turn.refused.get(url) ?? 0;
  return [...turn.waiting].some(
    ([other, askedAt]) => now - askedAt < WAITING_MS && (turn.refused.get(other) ?? 0) < failures,
  );
}

/** A stop that answered is not one in error any more. */
function stopAnswered(key, turn) {
  turns.get(key)?.refused.delete(turn);
}

/**
 * The bodies that broke off in a row, per source key: a server that answers
 * its headers then stalls (cut by the timeout) or resets the body counts as
 * not answering, and its pause grows like one, although its headers lifted
 * the previous pause.
 * @type {Map<string, { failures: number, order: number }>}
 */
const bodyFailures = new Map();
/**
 * Where each response `request` returned, and each body read from one, comes
 * from: its source key and the place of its request in `events`.
 */
const responseOrigins = new WeakMap();

/**
 * The answers a source got wrong in a row, per source key: an unknown 4xx
 * (404, 418, a firewall's 403 page) or a 2xx body that cannot be read (HTML,
 * empty). `request` lifts the pause on any such answer, so their count is
 * kept here and the pause grows like the one of a 5xx.
 * @type {Map<string, { failures: number, order: number }>}
 */
const badAnswers = new Map();

/**
 * Pause a source after an answer that is not usable, growing with the
 * answers of that kind in a row, never shorter than its `Retry-After`.
 * @param {string} url
 * @param {Response | Uint8Array} answer the response, or the body `readBody` gave
 */
export function recordBadAnswer(url, answer) {
  const key = sourceKey(url);
  const sentAt = responseOrigins.get(answer)?.sentAt ?? events;
  const failures = failuresInARow(badAnswers.get(key), sentAt);
  badAnswers.set(key, { failures, order: ++events });
  const asked = answer?.headers
    ? retryAfterMs(answer.headers.get('retry-after'), answer.headers.get('date'), clock.now())
    : null;
  recordFailure(key, sentAt, asked, { atLeast: failures });
}

/** A usable answer of a source: its bad answers in a row are over. @param {string} url */
export function recordGoodAnswer(url) {
  badAnswers.delete(sourceKey(url));
}

/**
 * The time left before a source may be read again, in ms (0: now).
 * @param {string} url
 */
export function pausedFor(url) {
  const pause = pauses.get(sourceKey(url));
  if (!pause) return 0;
  return Math.max(0, pause.until - clock.monotonic());
}

/** Forget every pause (tests). */
export function clearPauses() {
  pauses.clear();
  bodyFailures.clear();
  turns.clear();
  badAnswers.clear();
}

// --- Pauses in /data ----------------------------------------------------------

let dataDir = '/data';
let saveQueue = Promise.resolve();
let saveWanted = false;
let loadTimer = null;
let loading = false;
let stopped = false;
// Nothing is written before `loadPauses` ran: a test, or a run that never
// started, leaves /data alone.
let persist = false;

/** Where the pauses are kept (tests). @param {string} dir */
export function setDataDir(dir) {
  dataDir = dir;
}

/** The pauses, dated on the wall clock for a restart. */
function serializePauses() {
  const monoNow = clock.monotonic();
  const wallNow = clock.now();
  const entries = {};
  for (const [key, pause] of pauses) {
    const left = pause.until - monoNow;
    if (left > 0) entries[key] = { until: wallNow + left, failures: pause.failures };
  }
  return `${JSON.stringify({ version: 1, pauses: entries })}\n`;
}

/** One write at a time, the last state wins; a failed write is only logged. */
function schedulePausesSave() {
  if (stopped || !persist) return;
  saveWanted = true;
  saveQueue = saveQueue.then(async () => {
    if (!saveWanted) return;
    saveWanted = false;
    const file = `${dataDir}/pauses.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, serializePauses());
      await rename(`${file}.tmp`, file);
    } catch (err) {
      logger.warn(`Pauses not saved to /data: ${err.code ?? err.message}`);
    }
  });
}

/**
 * Restore the pauses of the previous run. A pause dated past its longest
 * possible end (a clock set back, a file edited) is dropped; a file that
 * cannot be read now (not one that does not exist) is read again 10 s later,
 * one read at a time, and never holds a request.
 * @returns {Promise<void>}
 */
export async function loadPauses() {
  if (loading || stopped) return;
  loading = true;
  persist = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  try {
    const text = await readFile(`${dataDir}/pauses.json`, 'utf8');
    if (text.length > 64 * 1024) throw new Error('pauses.json too large');
    const saved = JSON.parse(text)?.pauses ?? {};
    const wallNow = clock.now();
    const monoNow = clock.monotonic();
    for (const [key, entry] of Object.entries(saved)) {
      const left = Number(entry?.until) - wallNow;
      const failures = Number(entry?.failures);
      if (!Number.isFinite(left) || left <= 0 || left > PAUSE_MAX_MS) continue;
      if (!Number.isInteger(failures) || failures < 1 || failures > 64) continue;
      // A pause taken in this run since the start wins over the saved one.
      if (!pauses.has(key)) pauses.set(key, { until: monoNow + left, failures, order: 0 });
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && !stopped) {
      logger.warn(`Pauses not read from /data (${err.code ?? err.message}): next try in 10 s`);
      loadTimer = setTimeout(() => loadPauses(), 10_000);
      loadTimer.unref?.();
    }
  } finally {
    loading = false;
  }
}

/**
 * Stop the /data timers; the last save gets at most `maxWaitMs`.
 * @param {number} [maxWaitMs]
 */
export async function stopPauses(maxWaitMs = 2_000) {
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

/** Back to a fresh start (tests). */
export async function resetPauseStore() {
  await saveQueue;
  stopped = false;
  persist = false;
  saveWanted = false;
  clearTimeout(loadTimer);
  loadTimer = null;
  pauses.clear();
  bodyFailures.clear();
  turns.clear();
  badAnswers.clear();
}

// --- Requests -----------------------------------------------------------------

/**
 * Throw `SourcePausedError` when the request must not be sent: its source is
 * paused, or it lets the others go first (`mustYield`).
 * @param {string} key
 * @param {string} url
 * @param {boolean} takesTurns
 */
function refuseIfPaused(key, url, takesTurns) {
  const left = pausedFor(url) || (takesTurns && mustYield(key, url) ? PAUSE_MIN_MS : 0);
  if (left === 0) return;
  if (takesTurns) turns.get(key)?.waiting.set(url, clock.monotonic());
  throw new SourcePausedError(new URL(url).host, left);
}

/**
 * `fetch` with the integration's timeout and User-Agent, unless the source is
 * paused (`SourcePausedError`, nothing sent). A 429, a 5xx or no answer
 * pauses the source; any other answer lifts its pause.
 *
 * @param {string} url
 * @param {{ headers?: Record<string, string>, redirect?: RequestRedirect,
 *   takesTurns?: boolean }} [options]
 *   `redirect: 'manual'`: a 3xx is returned as it is, never followed (a
 *   counted download must not turn into two); `takesTurns`: one stop among
 *   others of the same source (`mustYield`)
 * @returns {Promise<Response>}
 */
export async function request(url, { headers = {}, redirect = 'follow', takesTurns = false } = {}) {
  const key = sourceKey(url);
  refuseIfPaused(key, url, takesTurns);
  const sentAt = ++events;
  turns.get(key)?.waiting.delete(url);
  const turn = takesTurns ? url : undefined;
  let response;
  try {
    response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, ...headers },
      redirect,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    recordFailure(key, sentAt, null, { turn });
    throw err;
  }
  if (response.status === 429 || response.status >= 500) {
    recordFailure(
      key,
      sentAt,
      retryAfterMs(response.headers.get('retry-after'), response.headers.get('date'), clock.now()),
      { turn },
    );
  } else {
    recordSuccess(key, sentAt);
    // A good one is known once its body is read (`readBody`).
    if (!response.ok) stopAnswered(key, turn);
  }
  responseOrigins.set(response, { key, sentAt, turn });
  return response;
}

/**
 * The body of a response, read up to `maxBytes`: a bigger one (announced or
 * streamed) is cancelled and refused.
 *
 * @param {Response} response
 * @param {number} [maxBytes]
 * @returns {Promise<Uint8Array>}
 */
export async function readBody(response, maxBytes = MAX_BODY_BYTES) {
  const announced = Number(response.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(maxBytes);
  }
  const origin = responseOrigins.get(response);
  const { key, sentAt, turn } = origin ?? {};
  const chunks = [];
  let size = 0;
  try {
    // No body (a 204): an empty one, whose origin is kept too.
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      // Throwing out of the loop cancels the stream: nothing more is read.
      if (size > maxBytes) throw new ResponseTooLargeError(maxBytes);
      chunks.push(chunk);
    }
  } catch (err) {
    // A body cut by the timeout or reset: the source did not answer.
    if (key && !(err instanceof ResponseTooLargeError)) {
      const failures = failuresInARow(bodyFailures.get(key), sentAt);
      bodyFailures.set(key, { failures, order: ++events });
      recordFailure(key, sentAt, null, { atLeast: failures, turn });
    }
    throw err;
  }
  if (key) {
    bodyFailures.delete(key);
    stopAnswered(key, turn);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (origin) responseOrigins.set(body, origin);
  return body;
}

/**
 * The body as text, bounded.
 * @param {Response} response
 * @param {number} [maxBytes]
 */
export async function readBodyText(response, maxBytes = MAX_BODY_BYTES) {
  return new TextDecoder().decode(await readBody(response, maxBytes));
}

/**
 * The body as JSON, bounded.
 * @param {Response} response
 * @param {number} [maxBytes]
 */
export async function readBodyJson(response, maxBytes = MAX_BODY_BYTES) {
  return JSON.parse(await readBodyText(response, maxBytes));
}
