// -----------------------------------------------------------------------------
// Reads that keep failing: what the user sees while a source is down.
//
// A failed read publishes nothing (src/devices/index.js `pollDevice`): one
// timeout must not blank a board that will be right again a minute later. But
// a source down for a while (a pause of the operator's server after 429/5xx
// lasts up to 6 hours) must not leave the last countdown ("2 min"), route and
// line status on screen as if they were current. So a device whose reads
// failed OUTAGE_AFTER_FAILURES times in a row, and for OUTAGE_AFTER_MS since
// the first failure, is "in outage": its blueprint publishes its "unknown"
// states (`outageStates`), and the status line of the integration says
// so (`setOutageListener`, read by src/status.js). The next good read lifts
// it and publishes the real values again.
//
// Failures that last LONG_FAILURE_MS are a long outage: a stop then starts its
// approaches afresh, for what it knew is too old to announce a bus on time.
//
// Times are read on the monotonic clock: a wall clock jump neither declares
// nor hides an outage.
// -----------------------------------------------------------------------------

/** Failures in a row that make an outage. */
export const OUTAGE_AFTER_FAILURES = 3;
/**
 * Time since the first failure in a row that makes an outage, with them: three
 * minutes, less the few seconds a tick may be early. Three failures alone are one
 * minute, at the shortest interval.
 */
export const OUTAGE_AFTER_MS = 170_000;
/** Time since the first failure in a row that makes a long outage. */
export const LONG_FAILURE_MS = 5 * 60_000;

/**
 * @type {Map<string, { failures: number, since: number, inOutage: boolean,
 *   userMessage?: { en: string, fr: string } }>} per blueprint key
 */
const failing = new Map();

/** @type {(() => unknown) | null} */
let listener = null;

/**
 * Called when a device enters or leaves an outage (the entry point reports
 * the connection status again). Errors of the listener are its own.
 * @param {(() => unknown) | null} fn
 */
export function setOutageListener(fn) {
  listener = fn;
}

function notify() {
  try {
    const result = listener?.();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // The status line is best effort.
  }
}

/**
 * One more failed read of a device.
 *
 * @param {string} key the blueprint key
 * @param {{ userMessage?: { en: string, fr: string } }} [err]
 * @param {number} [now] monotonic clock, for tests
 * @returns {{ entered: boolean, inOutage: boolean, long: boolean }} `entered`: this
 *   failure started the outage; `long`: the reads have failed for LONG_FAILURE_MS
 */
export function recordReadFailure(key, err, now = performance.now()) {
  const entry = failing.get(key) ?? { failures: 0, since: now, inOutage: false };
  entry.failures += 1;
  if (err?.userMessage) entry.userMessage = err.userMessage;
  failing.set(key, entry);
  const lasted = now - entry.since;
  const entered =
    !entry.inOutage && entry.failures >= OUTAGE_AFTER_FAILURES && lasted >= OUTAGE_AFTER_MS;
  if (entered) {
    entry.inOutage = true;
    notify();
  }
  return { entered, inOutage: entry.inOutage, long: entry.inOutage && lasted >= LONG_FAILURE_MS };
}

/**
 * A good read of a device: its failures are forgotten.
 * @param {string} key the blueprint key
 * @returns {boolean} whether the device was in outage
 */
export function recordReadSuccess(key) {
  const entry = failing.get(key);
  failing.delete(key);
  if (entry?.inOutage) {
    notify();
    return true;
  }
  return false;
}

/**
 * The devices in outage, among the given keys, with the last explanation
 * one of them carried.
 * @param {string[]} keys
 * @returns {{ keys: string[], userMessage?: { en: string, fr: string } }}
 */
export function outageOf(keys) {
  const down = keys.filter((key) => failing.get(key)?.inOutage);
  const userMessage = down.map((key) => failing.get(key).userMessage).find(Boolean);
  return { keys: down, userMessage };
}

/** Forget every failure (configuration change, and tests). */
export function clearOutages() {
  failing.clear();
}
