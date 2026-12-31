// -----------------------------------------------------------------------------
// The status of the rapid transit lines, from the operator's GTFS-Realtime
// service alerts (read with the user's key), or from its own alerts API
// translated to the same shape (`NETWORK.realtime.lineAlerts`).
//
// A service alerts feed lists what is wrong, not what is fine: a line no
// active alert names runs normally. An alert counts for a line when one of its
// informed entities names the line's route WITHOUT a stop — an alert naming a
// stop of the line is about that station (an elevator, an entrance, a bus
// bay), and a line running with one closed entrance is running. Accessibility
// alerts (elevators, escalators) are left out for the same reason.
//
// The status is read from the alert's effect: no service, reduced service and
// significant delays are a disruption; a detour, a modified service or any
// other effect is a notice worth showing, not an alarm.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  FEED_REBUILD_MS,
  linkRealtimeCache,
  readFeed,
  readJson,
  STALE_FEED_SECONDS,
} from './realtime.js';
import {
  ALERT_EFFECT,
  ALERT_SEVERITY,
  decodeAlerts,
  GtfsRealtimeDecodeError,
} from './gtfsRealtime.js';
import { NETWORK } from '../network.js';
import { recordBadAnswer, recordGoodAnswer } from './http.js';

const logger = createLogger({ name: 'lines' });

/** The lines of the device, from src/network.js. Never rename an id. */
export const LINES = NETWORK.lines;

/** What a line can be doing, from the integration's point of view. */
export const LINE_STATUS = {
  NORMAL: 'normal',
  DISRUPTED: 'disrupted',
  NOTICE: 'notice',
  UNKNOWN: 'unknown',
};

const DISRUPTING_EFFECTS = new Set([
  ALERT_EFFECT.NO_SERVICE,
  ALERT_EFFECT.REDUCED_SERVICE,
  ALERT_EFFECT.SIGNIFICANT_DELAYS,
]);

/**
 * The text of a translated field, in the wanted language, else in English,
 * else in any language at all (a feed may leave the language unset).
 *
 * @param {{ language?: string, text?: string }[] | undefined} texts
 * @param {string} language
 * @returns {string}
 */
export function pickText(texts, language) {
  const list = Array.isArray(texts) ? texts : [];
  const byLanguage = (lang) =>
    list.find((entry) => entry?.language?.toLowerCase().startsWith(lang) && entry.text)?.text;
  return String(
    byLanguage(language) ?? byLanguage('en') ?? list.find((entry) => entry?.text)?.text ?? '',
  ).trim();
}

/**
 * Whether an alert applies now. A missing bound is open, and no period at all
 * means "until removed from the feed".
 * @param {{ activePeriods?: { start?: number, end?: number }[] }} alert
 * @param {number} nowSeconds
 */
export function isActive(alert, nowSeconds) {
  const periods = alert?.activePeriods ?? [];
  if (periods.length === 0) return true;
  return periods.some(
    (period) =>
      (!period.start || period.start <= nowSeconds) && (!period.end || period.end >= nowSeconds),
  );
}

/**
 * The status an alert describes.
 * @param {{ effect?: number, severity?: number }} alert
 * @returns {string} a LINE_STATUS value
 */
export function classifyAlert(alert) {
  if (DISRUPTING_EFFECTS.has(alert?.effect) || alert?.severity === ALERT_SEVERITY.SEVERE) {
    return LINE_STATUS.DISRUPTED;
  }
  return LINE_STATUS.NOTICE;
}

// The worst status wins when a line has several alerts.
const SEVERITY = {
  [LINE_STATUS.UNKNOWN]: 0,
  [LINE_STATUS.NORMAL]: 1,
  [LINE_STATUS.NOTICE]: 2,
  [LINE_STATUS.DISRUPTED]: 3,
};

/**
 * The status of every line out of a decoded alerts feed.
 *
 * @param {{ timestamp?: number, alerts: object[] }} feed
 * @param {{ language: string, now?: number }} options
 * @returns {{ timestamp: number | undefined,
 *   lines: { id: string, name: { en: string, fr: string }, status: string, message: string }[] }}
 */
export function parseAlerts(feed, { language, now = Date.now() }) {
  const nowSeconds = Math.floor(now / 1000);
  const lines = new Map(
    LINES.map((line) => [line.id, { ...line, status: LINE_STATUS.NORMAL, messages: [] }]),
  );
  const lineOfRoute = new Map(LINES.flatMap((line) => line.routeIds.map((id) => [id, line.id])));

  for (const alert of feed?.alerts ?? []) {
    if (alert.effect === ALERT_EFFECT.ACCESSIBILITY_ISSUE) continue;
    if (alert.effect === ALERT_EFFECT.NO_EFFECT) continue;
    if (!isActive(alert, nowSeconds)) continue;
    const affected = new Set(
      (alert.informedEntities ?? [])
        .filter((entity) => entity.routeId && !entity.stopId)
        .map((entity) => lineOfRoute.get(entity.routeId))
        .filter(Boolean),
    );
    if (affected.size === 0) continue;
    const status = classifyAlert(alert);
    const message =
      pickText(alert.headerText, language) || pickText(alert.descriptionText, language);
    for (const id of affected) {
      const line = lines.get(id);
      if (SEVERITY[status] > SEVERITY[line.status]) line.status = status;
      if (message && !line.messages.some((entry) => entry.text === message)) {
        line.messages.push({ status, text: message });
      }
    }
  }

  const result = [...lines.values()].map(({ messages, routeIds: _routeIds, ...line }) => ({
    ...line,
    // The message shown is the one of the status retained.
    message: messages
      .filter((entry) => entry.status === line.status)
      .map((entry) => entry.text)
      .join(' '),
  }));
  return { timestamp: feed?.timestamp, lines: result };
}

/** Every line unknown, without a message. */
export function unknownLines() {
  return LINES.map(({ routeIds: _routeIds, ...line }) => ({
    ...line,
    status: LINE_STATUS.UNKNOWN,
    message: '',
  }));
}

/**
 * Decode a GTFS-Realtime alerts feed, refusing one that cannot be told from
 * "no alert": an empty body, or no header timestamp (the real feed without
 * any alert still carries its header, 15 bytes). Publishing those as
 * "Normal" would fire a false "restored" scene event.
 * @param {Uint8Array} buffer
 */
export function readAlertsFeed(buffer) {
  if (!buffer || buffer.length === 0) throw new GtfsRealtimeDecodeError('empty alerts feed');
  const feed = decodeAlerts(buffer);
  if (!Number.isInteger(feed.timestamp) || feed.timestamp <= 0) {
    throw new GtfsRealtimeDecodeError('alerts feed without a header timestamp');
  }
  return feed;
}

/**
 * How long a read of the alerts (or its failure) answers for: the operator
 * rebuilds the file every 30 s, and the line poll set to 30 s comes back
 * after 27 s at the soonest (`dueForRead`, a tenth of tolerance) and a few
 * hundred ms late at the latest. Under 30 s, so that poll reads every time
 * rather than every other time; well above half, so the test button and the
 * poll share a read.
 */
export const LINE_READ_SHARED_MS = FEED_REBUILD_MS - 5_000;

/** A header this far ahead of our clock is not a time of the feed. */
export const FUTURE_FEED_SECONDS = 5 * 60;

/**
 * The alerts file decoded; one that cannot be (a page in 200, nothing) pauses
 * the file like an error answer, growing.
 * @param {Uint8Array} buffer
 */
function readAlerts(buffer) {
  const url = NETWORK.realtime.alertsUrl;
  try {
    const feed = readAlertsFeed(buffer);
    recordGoodAnswer(url);
    return feed;
  } catch (err) {
    recordBadAnswer(url, buffer);
    throw err;
  }
}

/**
 * The last status read, or the last failure, shared for LINE_READ_SHARED_MS
 * (monotonic) by the line poll and the test button.
 * @type {{ key: string, mono: number, status?: object, err?: Error } | null}
 */
let lastRead = null;

/** Forget the last status read (configuration change, tests). */
export function clearLineStatusCache() {
  lastRead = null;
}
linkRealtimeCache(clearLineStatusCache);

/**
 * Read the current status of the lines.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ now?: number, mono?: number }} [options] `now` dates the alerts
 *   (wall clock), `mono` ages the last read
 */
export async function fetchLineStatus(config, { now = Date.now(), mono = performance.now() } = {}) {
  const key = `${config.api_key}\u0000${config.api_secret}\u0000${config.language}`;
  const age = lastRead ? mono - lastRead.mono : NaN;
  if (lastRead && lastRead.key === key && age >= 0 && age < LINE_READ_SHARED_MS) {
    if (lastRead.err) throw lastRead.err;
    return lastRead.status;
  }
  try {
    const status = await readLineStatus(config, now);
    lastRead = { key, mono, status };
    return status;
  } catch (err) {
    lastRead = { key, mono, err };
    throw err;
  }
}

/**
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {number} now
 */
async function readLineStatus(config, now) {
  // An operator whose GTFS-Realtime alerts cannot tell the lines apart (the
  // TTC) has its own alerts read and translated by src/network.js.
  const { lineAlerts } = NETWORK.realtime;
  const feed = lineAlerts
    ? lineAlerts.parse(await readJson(config, lineAlerts.url, 'Alerts'))
    : readAlerts(await readFeed(config, NETWORK.realtime.alertsUrl, 'Alerts'));
  // A feed whose header is old says nothing about now: an alert removed
  // since, or one added, would not show. Every line is unknown, never normal.
  const nowSeconds = Math.floor(now / 1000);
  if (!lineAlerts && feed.timestamp - nowSeconds > FUTURE_FEED_SECONDS) {
    logger.warn(
      `The ${NETWORK.operator} alerts feed is dated in the future: the line status is unknown.`,
    );
    return { timestamp: feed.timestamp, lines: unknownLines() };
  }
  if (!lineAlerts && nowSeconds - feed.timestamp > STALE_FEED_SECONDS) {
    logger.warn(
      `The ${NETWORK.operator} alerts feed is ${Math.round((nowSeconds - feed.timestamp) / 60)} ` +
        'minutes old: the line status is unknown.',
    );
    return { timestamp: feed.timestamp, lines: unknownLines() };
  }
  // Calgary Transit writes the effect and the title of its alerts in HTML.
  const { tidyAlerts } = NETWORK.realtime;
  const status = parseAlerts(tidyAlerts ? tidyAlerts(feed) : feed, {
    language: config.language,
    now,
  });
  logger.debug(`Lines: ${status.lines.map((line) => `${line.id}=${line.status}`).join(', ')}`);
  return status;
}
