// -----------------------------------------------------------------------------
// The operator's real-time feeds (GTFS-Realtime), read with the user's key —
// or without one when the operator publishes them in the open.
//
// Two consequences of how they are served shape this module:
//
//   - the predictions come as ONE TripUpdates feed covering the whole network:
//     it is read once per refresh interval, decoded for every watched stop at
//     once, and each stop takes its share from that cache. Watching ten stops
//     costs exactly what watching one does. An operator answering stop by
//     stop instead (the TTC's NextBus, `NETWORK.realtime.stopFeed`) is read
//     once per interval and stop, translated to the same stop time updates;
//   - a bad key, a quota and a rate limit come back as HTTP errors: they are
//     turned into a bilingual message the user can act on
//     (`RealtimeApiError`), rather than a bare "HTTP 403".
//
// The key may travel in the URL (TransLink): no URL is ever logged whole.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  MAX_ERROR_BODY_BYTES,
  pausedFor,
  readBody,
  readBodyJson,
  readBodyText,
  recordBadAnswer,
  recordGoodAnswer,
  request,
  SourcePausedError,
} from './http.js';
import {
  GtfsRealtimeDecodeError,
  decodeTripUpdates,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from './gtfsRealtime.js';
import {
  clockOffset,
  hashTime,
  isRefused,
  observeAnswer,
  quotaPausedFor,
  reserveDownload,
} from './keyGuard.js';
import { stopPlatformId } from '../config.js';
import { NETWORK } from '../network.js';
import { normalizeRoute, routeLabel, stopByCode } from './stops.js';
import { DeparturesUnavailableError, knownStop, tidyHeadsign } from './transitous.js';

const logger = createLogger({ name: 'realtime' });

// A prediction this far in the past is a vehicle that has left: the feed keeps
// a stop time update for a short while after the vehicle served the stop.
const DEPARTED_GRACE_SECONDS = 30;

// A feed whose header is older than this is not real-time any more: the
// operator's side has stalled. It is still served (it is the best information
// there is), but the logs say so once.
export const STALE_FEED_SECONDS = 10 * 60;

// generated every 30 s): the feed is never read again sooner.
// timestamps 30 s apart): the feed is never read again sooner.
export const FEED_REBUILD_MS = 30_000;

// A network without a real-time feed (RTC Québec) never reads one: the label
// only has to exist.
const KEY = NETWORK.realtime?.keyLabel ?? { en: 'API key', fr: 'clé d’API' };

/** Error of the operator's API, with the explanation the user can act on. */
export class RealtimeApiError extends Error {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ status?: number, refused?: boolean, paused?: boolean,
   *   userMessage?: { en: string, fr: string } }} [details]
   *   `paused`: nothing was sent, the file is paused after failures
   */
  constructor(message, { status, refused = false, paused = false, userMessage } = {}) {
    super(message);
    this.name = 'RealtimeApiError';
    this.status = status;
    this.refused = refused;
    this.paused = paused;
    this.userMessage = userMessage;
  }
}

export const MISSING_KEY_MESSAGE = {
  en: `No ${KEY.en}: create one on the ${NETWORK.operator} developer portal and paste it in the configuration.`,
  fr: `Aucune ${KEY.fr} : créez-en une sur le portail développeurs de ${NETWORK.operator} et collez-la dans la configuration.`,
};

/**
 * Turn a refused request into a RealtimeApiError carrying what to do about it.
 * The body is matched loosely and never echoed whole: it is the operator's,
 * not ours.
 *
 * @param {number} status
 * @param {string} body
 * @param {string} feed the feed name, for the logs
 * @param {string} [verdict] what src/api/keyGuard.js made of the answer
 * @returns {RealtimeApiError}
 */
export function realtimeErrorFor(status, body, feed, verdict = 'other') {
  const message = `${NETWORK.operator} ${feed} feed answered HTTP ${status}`;
  // An open feed has no key to refuse nor quota to exhaust: a refusal there
  // is the operator's side failing, which the next refresh may not see.
  const keyed = !NETWORK.realtime?.keyless;
  if (keyed && verdict === 'quota') {
    return new RealtimeApiError(`${message} (quota)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} says the quota of your keys is used up: nothing is sent for a while (15 min, longer if it says so again). Raise the refresh intervals.`,
        fr: `La ${NETWORK.operator} indique que le quota de vos clés est épuisé : rien n’est envoyé pendant un moment (15 min, plus s’il se répète). Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  if (status === 429) {
    return new RealtimeApiError(`${message} (rate limited)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} is rate limiting requests right now: the next refresh will try again.`,
        fr: `${NETWORK.operator} limite les requêtes en ce moment : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  if (keyed && verdict === 'refused') {
    return new RealtimeApiError(`${message} (keys refused twice)`, {
      status,
      refused: true,
      userMessage: REFUSED_KEYS_MESSAGE,
    });
  }
  if (keyed && verdict === 'clock') {
    return new RealtimeApiError(`${message} (clock skew)`, {
      status,
      userMessage: {
        en: `The clock of this machine is off from the ${NETWORK.operator} server: the next refresh follows the server clock.`,
        fr: `L’horloge de cette machine diffère de celle du serveur de la ${NETWORK.operator} : le prochain rafraîchissement suit l’horloge du serveur.`,
      },
    });
  }
  if (keyed && verdict === 'refused-once') {
    return new RealtimeApiError(`${message} (keys refused once)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} refused the request: the next refresh tries once more, then stops if the keys are refused again. Check your public and private keys (${NETWORK.realtime?.portal}).`,
        fr: `La ${NETWORK.operator} a refusé la requête : le prochain rafraîchissement essaie encore une fois, puis s’arrête si les clés sont de nouveau refusées. Vérifiez vos clés publique et privée (${NETWORK.realtime?.portal}).`,
      },
    });
  }
  if (keyed && (status === 401 || status === 403)) {
    // A refusal of the alerts alone is not a refusal of the keys: the trip
    // file decides.
    return new RealtimeApiError(`${message} (not read)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} refused the ${feed} file (HTTP ${status}): not read this time.`,
        fr: `La ${NETWORK.operator} a refusé le fichier ${feed} (HTTP ${status}) : non lu cette fois.`,
      },
    });
  }
  return new RealtimeApiError(message, { status });
}

export const MISSING_SECRET_MESSAGE = {
  en: `No ${NETWORK.realtime?.secretLabel?.en ?? 'private key'}: paste the private key the ${NETWORK.operator} sent with your public key in the configuration.`,
  fr: `Aucune ${NETWORK.realtime?.secretLabel?.fr ?? 'clé privée'} : collez dans la configuration la clé privée que la ${NETWORK.operator} a envoyée avec votre clé publique.`,
};

export const REFUSED_KEYS_MESSAGE = {
  en: `${NETWORK.operator} refused your public and private keys twice in a row: nothing more is sent with them. Check both on the ${NETWORK.operator} developer space (${NETWORK.realtime?.portal}) and save the corrected keys.`,
  fr: `La ${NETWORK.operator} a refusé deux fois de suite vos clés publique et privée : plus rien n’est envoyé avec elles. Vérifiez-les dans l’espace développeurs de la ${NETWORK.operator} (${NETWORK.realtime?.portal}) et enregistrez les clés corrigées.`,
};

/**
 * Whether the configuration holds every key the operator asks for.
 * @param {{ api_key: string, api_secret?: string }} config
 */
function missingKey(config) {
  if (NETWORK.realtime.keyless) return null;
  if (!config.api_key) {
    return new RealtimeApiError('No API key configured', { userMessage: MISSING_KEY_MESSAGE });
  }
  if (NETWORK.realtime.secretLabel && !config.api_secret) {
    return new RealtimeApiError('No private key configured', {
      userMessage: MISSING_SECRET_MESSAGE,
    });
  }
  // The STO keys have a fixed shape: a key cut or pasted with another word
  // is told as such, and never sent. The keys themselves are never quoted.
  const shape = NETWORK.realtime.keyShape;
  if (shape && !shape.key.test(config.api_key)) {
    return new RealtimeApiError('Public key of the wrong shape', {
      userMessage: {
        en: `The ${NETWORK.realtime.keyLabel.en} must be ${shape.keyText.en}: check it was pasted whole.`,
        fr: `La ${NETWORK.realtime.keyLabel.fr} doit faire ${shape.keyText.fr} : vérifiez qu’elle est collée en entier.`,
      },
    });
  }
  if (shape && !shape.secret.test(config.api_secret)) {
    return new RealtimeApiError('Private key of the wrong shape', {
      userMessage: {
        en: `The ${NETWORK.realtime.secretLabel.en} must be ${shape.secretText.en}: check it was pasted whole.`,
        fr: `La ${NETWORK.realtime.secretLabel.fr} doit faire ${shape.secretText.fr} : vérifiez qu’elle est collée en entier.`,
      },
    });
  }
  return null;
}

/**
 * GET one feed with the user's keys (none for an open feed).
 *
 * Before anything leaves: a refused pair of keys is not sent again, and the
 * download is counted against the quota (src/api/keyGuard.js). After: the
 * server clock and a refusal are read.
 *
 * @param {{ api_key: string, api_secret: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @param {string} accept the media type asked for
 * @returns {Promise<Response>} an OK response
 */
async function get(config, url, feed, accept) {
  const missing = missingKey(config);
  if (missing) throw missing;
  if (isRefused(config)) {
    throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: keys refused before, not sent`, {
      userMessage: REFUSED_KEYS_MESSAGE,
      refused: true,
    });
  }
  // A paused source sends nothing: it must not take a slot of the quota.
  const paused = pausedFor(url);
  if (paused > 0) throw pausedError(feed, new SourcePausedError(new URL(url).host, paused));
  const stoPauseMs = quotaPausedFor();
  if (stoPauseMs > 0) {
    // The STO said its quota was reached: that is the cause, not our window.
    const minutes = Math.max(1, Math.ceil(stoPauseMs / 60_000));
    throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: quota pause`, {
      userMessage: {
        en: `${NETWORK.operator} said the quota of your keys was used up: nothing is sent for now, next try in ${minutes} min. Raise the refresh intervals.`,
        fr: `La ${NETWORK.operator} a indiqué que le quota de vos clés était épuisé : rien n’est envoyé pour l’instant, prochain essai dans ${minutes} min. Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  const waitMs = reserveDownload();
  if (waitMs > 0) {
    const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
    // The window of 10 minutes is ours, a longer wait is the STO's answer.
    throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: local quota reached`, {
      userMessage: {
        en: `The ${NETWORK.operator} allows ${NETWORK.realtime.quota.max} downloads every 10 minutes: this integration keeps below, next try in ${minutes} min. Raise the refresh intervals.`,
        fr: `La ${NETWORK.operator} permet ${NETWORK.realtime.quota.max} téléchargements toutes les 10 minutes : l’intégration reste en dessous, prochain essai dans ${minutes} min. Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  const sentAt = hashTime();
  const authorized = NETWORK.realtime.authorize(url, config, sentAt);
  let response;
  try {
    response = await request(authorized.url, {
      headers: { ...authorized.headers, Accept: accept },
      // A redirection followed would be a second download, never counted.
      redirect: 'manual',
    });
  } catch (err) {
    if (err instanceof SourcePausedError) throw pausedError(feed, err);
    // A network error message may quote the URL, and the URL holds the
    // public key and the hash.
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed unreachable: ${redact(err.message, config, authorized.url)}`,
    );
  }
  // The body of an error is read whatever its Content-Type (the server may
  // answer in HTML), bounded, and only matched: never echoed.
  const body = response.ok
    ? ''
    : await readBodyText(response, MAX_ERROR_BODY_BYTES).catch(() => '');
  const verdict = observeAnswer(response, config, {
    primary: url === NETWORK.realtime.tripUpdatesUrl,
    sentAt: sentAt - clockOffset(),
    body,
    contentType: response.headers.get('content-type') ?? '',
    hashAt: sentAt,
  });
  // An answer nobody describes (404, 418, a 3xx, a firewall's page) pauses
  // the file, growing: the next refresh must not send it again at once. A
  // 429 and a 5xx are paused by `request` already, a quota by the key guard;
  // a refusal of the keys is tried again at the next refresh, once.
  if (!response.ok && verdict === 'other' && response.status !== 429 && response.status < 500) {
    recordBadAnswer(url, response);
  }
  if (!response.ok) {
    const err = realtimeErrorFor(response.status, body, feed, verdict);
    err.verdict = verdict;
    throw err;
  }
  return response;
}

/** @param {string} feed @param {SourcePausedError} err */
function pausedError(feed, err) {
  const minutes = Math.max(1, Math.ceil(err.retryInMs / 60_000));
  return new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message}`, {
    paused: true,
    userMessage: {
      en: `${NETWORK.operator} did not answer well lately: next try in ${minutes} min.`,
      fr: `La ${NETWORK.operator} a mal répondu ces derniers temps : prochain essai dans ${minutes} min.`,
    },
  });
}

/**
 * GET one GTFS-Realtime feed, as bytes.
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<Uint8Array>}
 */
export async function readFeed(config, url, feed) {
  // ETS answers 406 to a strict application/x-protobuf: its feeds are served
  // as application/protocol-buffer.
  const response = await get(
    config,
    url,
    feed,
    'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8',
  );
  return readBody(response);
}

/**
 * GET one text feed of the operator (the NextBus XML).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<string>}
 */
export async function readText(config, url, feed) {
  const response = await get(config, url, feed, 'text/xml');
  return readBodyText(response);
}

/**
 * GET one JSON feed of the operator (the TTC live alerts).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<any>}
 */
export async function readJson(config, url, feed) {
  const response = await get(config, url, feed, 'application/json');
  try {
    return await readBodyJson(response);
  } catch {
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed answered something else than JSON`,
    );
  }
}

/**
 * A text with the keys and the signed URL masked: what may reach the logs.
 * @param {string} text
 * @param {{ api_key?: string, api_secret?: string }} config
 * @param {string} [signedUrl] the URL sent, which holds the hash
 */
export function redact(text, config, signedUrl) {
  let value = String(text ?? '');
  if (signedUrl) {
    value = value.split(signedUrl).join('***');
    const hash = new URL(signedUrl).searchParams.get('hash');
    if (hash) value = value.split(hash).join('***').split(hash.toLowerCase()).join('***');
  }
  for (const secret of [config?.api_key, config?.api_secret]) {
    if (!secret) continue;
    value = value
      .split(secret)
      .join('***')
      .split(secret.toUpperCase())
      .join('***')
      .split(secret.toLowerCase())
      .join('***');
  }
  return value;
}

// --- Departures --------------------------------------------------------------

/**
 * The decoded feed, shared by every stop for one refresh interval.
 * @type {{ at: number, key: string, stopTimes: object[], timestamp?: number } | null}
 */
let feedCache = null;
/** @type {{ key: string, promise: Promise<object> } | null} */
let feedInFlight = null;
/**
 * The last failed read of the feed, given to every stop until the next
 * refresh: a feed failing must cost one download per refresh interval, never
 * one per stop. Keyed by the keys only: the file is the same whatever the
 * stops decoded.
 * @type {{ key: string, mono: number, err: Error, standIn: object | null } | null}
 */
let feedFailure = null;
/** The verdicts of the key guard a failure keeps its own message for. */
const KEY_VERDICTS = new Set(['refused-once', 'refused', 'clock', 'quota']);
let staleFeedReported = false;
let missingRouteReported = false;

/**
 * Every stop the integration polls: the typed ones, but also the suggested
 * ones and the devices created from a suggestion, which the configuration
 * does not list. The decoder keeps the stop time updates of these stops only,
 * so the device registry hands them over (src/devices/index.js).
 * @type {{ id: string }[]}
 */
let polledStops = [];

/** @param {{ id: string }[]} stops every stop the devices poll */
export function setPolledStops(stops) {
  polledStops = stops;
}

// Created once: a new formatter at every call keeps native memory. en-CA writes
// dates as YYYY-MM-DD.
const FEED_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * The day of the last real-time file read (its header timestamp), in the
 * network's time zone, YYYY-MM-DD; null before the first read.
 * @returns {string | null}
 */
export function lastFeedDate() {
  const seconds = feedCache?.timestamp;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return FEED_DATE.format(new Date(seconds * 1000));
}

/** Caches of other modules forgotten with this one (the line status). */
const linkedCaches = new Set();

/** @param {() => void} clear called by clearRealtimeCache */
export function linkRealtimeCache(clear) {
  linkedCaches.add(clear);
}

/** Forget the cached feed (configuration change, tests). */
export function clearRealtimeCache() {
  servedAgain.clear();
  for (const clear of linkedCaches) clear();
  stopFeeds.clear();
  feedCache = null;
  feedInFlight = null;
  feedFailure = null;
  staleFeedReported = false;
  missingRouteReported = false;
  polledStops = [];
}

/** The GTFS stop_ids of the watched stop codes: what the decoder keeps. */
function watchedStopIds(stops) {
  const ids = new Set();
  for (const stop of stops) {
    for (const id of stopByCode(stop.id)?.ids ?? []) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * How long the last good read of the feed stands in for a feed served cut
 * short or empty. The Calgary open data portal publishes such a file for 30 s
 * to a minute or more, now and then (2026-10), while it rewrites it; the times
 * of the feed are absolute, so a reading of a few minutes still gives the
 * right waits.
 */
export const STALE_FEED_MAX_MS = 5 * 60_000;

/**
 * Read and decode the network feed for every watched stop.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string }[]} stops
 */
async function readTripUpdates(config, stops) {
  const stopIds = watchedStopIds(stops);
  const url = NETWORK.realtime.tripUpdatesUrl;
  const buffer = await readFeed(config, url, 'TripUpdates');
  let decoded;
  try {
    // An empty body decodes as a feed without any trip: every board would go
    // blank.
    if (buffer.length === 0) throw new GtfsRealtimeDecodeError('empty feed');
    decoded = decodeTripUpdates(buffer, stopIds);
  } catch (err) {
    // A 2xx that is not the feed (an HTML maintenance page, nothing) pauses
    // the file like an error answer.
    recordBadAnswer(url, buffer);
    throw err;
  }
  recordGoodAnswer(url);
  logger.debug(
    `TripUpdates: ${buffer.length} bytes, ${decoded.stopTimes.length} stop time(s) ` +
      `for ${stopIds.length} watched stop id(s)`,
  );
  return decoded;
}

/**
 * The decoded feed, read at most once per refresh interval whatever the
 * number of stops asking, and once for concurrent askers.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ now?: number, fresh?: boolean, stops?: { id: string }[] }} [options]
 *   `fresh` skips the cache (the connection test must reach the API, not the
 *   last poll); `stops` the stops to decode (every polled one)
 */
export async function getTripUpdates(
  config,
  {
    now = Date.now(),
    mono = performance.now(),
    fresh = false,
    stops = [...config.watched.stops, ...polledStops],
  } = {},
) {
  const key = `${config.api_key}\u0000${config.api_secret}\u0000${watchedStopIds(stops).join(',')}`;
  // A tenth of the interval of tolerance, like the poll schedule: the poll of
  // the last stop of a cycle must not trigger a second read of the feed. But
  // never under FEED_REBUILD_MS: at the 30 s minimum, the tolerance would
  // read every 27 s a feed the operator rebuilds every 30 s.
  const maxAgeMs = Math.max(config.departures_poll_frequency * 1000 * 0.9, FEED_REBUILD_MS);
  // The age of the cache is read on the monotonic clock (`mono`): a wall
  // clock set back must not keep an old feed "fresh" until it catches up.
  // The test button (`fresh`) skips the refresh interval, never the
  // rebuild period of the file: a read under 30 s old is the answer.
  const cacheAgeMs = fresh ? FEED_REBUILD_MS : maxAgeMs;
  if (feedCache && feedCache.key === key && mono - feedCache.mono < cacheAgeMs) {
    return feedCache;
  }
  const failureKey = `${config.api_key}\u0000${config.api_secret}`;
  // A read that failed within the same interval is the answer for every
  // stop (and for the test button, under the rebuild period): the age is
  // monotonic, a negative one is stale.
  if (
    feedFailure &&
    feedFailure.key === failureKey &&
    mono - feedFailure.mono >= 0 &&
    mono - feedFailure.mono < cacheAgeMs
  ) {
    const standIn = feedFailure.standIn;
    if (standIn && standIn.key === key && mono - standIn.mono < STALE_FEED_MAX_MS) return standIn;
    // The file paused since: when the next try is says more than the
    // failure itself, unless the keys or the quota are the cause.
    const pausedMs = pausedFor(NETWORK.realtime.tripUpdatesUrl);
    if (pausedMs > 0 && !KEY_VERDICTS.has(feedFailure.err.verdict)) {
      throw pausedError(
        'TripUpdates',
        new SourcePausedError(new URL(NETWORK.realtime.tripUpdatesUrl).host, pausedMs),
      );
    }
    throw feedFailure.err;
  }
  // One download at a time: a stop, a widget or the test button asking while
  // the file is on its way share it.
  if (feedInFlight && feedInFlight.key === key) {
    return feedInFlight.promise;
  }
  const promise = readTripUpdates(config, stops)
    .then((decoded) => {
      feedCache = { at: now, mono, key, ...decoded };
      if (feedFailure?.key === failureKey) feedFailure = null;
      return feedCache;
    })
    .catch((err) => {
      const lastGood = feedCache?.key === key ? feedCache : null;
      // The file paused after one served cut short is still being rewritten.
      const rewriting =
        err instanceof GtfsRealtimeDecodeError ||
        (err instanceof RealtimeApiError && err.paused && Boolean(feedFailure?.standIn));
      if (rewriting && lastGood && mono - lastGood.mono < STALE_FEED_MAX_MS) {
        // The cache keeps its age: the next poll reads the feed again.
        logger.debug(`TripUpdates: ${err.message}, the last good read stands in`);
        feedFailure = { key: failureKey, mono, err, standIn: lastGood };
        return lastGood;
      }
      feedFailure = { key: failureKey, mono, err, standIn: null };
      throw err;
    })
    .finally(() => {
      if (feedInFlight?.promise === promise) {
        feedInFlight = null;
      }
    });
  feedInFlight = { key, promise };
  return promise;
}

/**
 * The upcoming departures of one watched stop, soonest first, route filter
 * applied.
 *
 * A departure is a stop time update of the feed for one of the stop's
 * stop_ids, from a trip that is not cancelled, which the vehicle does not
 * skip, and which carries a time. The route comes from the trip's route_id
 * (the stop table names it); a feed that omits it is completed from the trips
 * Transitous saw at the stop, which also give the direction when the feed
 * does not.
 *
 * @param {{ stopTimes: object[] }} feed
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds POSIX time
 * @returns {{ route: string, headsign: string, tripId: string | undefined,
 *   passage: string | undefined, planned: number,
 *   directionId: number | undefined, time: number, minutes: number,
 *   delaySeconds: number | undefined, realtime: boolean }[]}
 */
export function departuresFromFeed(feed, stop, nowSeconds) {
  const ids = new Set(stopByCode(stop.id)?.ids ?? []);
  const known = knownStop(stop.id);
  const trips = known?.trips;
  // A trip Transitous has not listed (later than the departures it gave)
  // still has its direction when its route goes one way only at the stop.
  const onlyHeadsign = (route) => {
    const headsigns = known?.routes?.find((entry) => entry.route === route)?.headsigns ?? [];
    return headsigns.length === 1 ? headsigns[0] : '';
  };
  const departures = [];
  for (const stopTime of feed.stopTimes) {
    if (!ids.has(stopTime.stopId)) continue;
    if (stopTime.tripScheduleRelationship === TRIP_SCHEDULE_RELATIONSHIP.CANCELED) continue;
    if (stopTime.scheduleRelationship === STOP_SCHEDULE_RELATIONSHIP.SKIPPED) continue;
    const event = stopTime.departure?.time ? stopTime.departure : stopTime.arrival;
    if (!event?.time) continue;
    if (event.time < nowSeconds - DEPARTED_GRACE_SECONDS) continue;
    const seen = trips?.get(stopTime.tripId);
    const route = routeLabel(stopTime.routeId) ?? seen?.route ?? '';
    if (!route && !missingRouteReported) {
      missingRouteReported = true;
      logger.warn('The real-time feed names no route for some trips: they show without a route.');
    }
    if (stop.routes.length > 0 && !stop.routes.includes(normalizeRoute(route))) continue;
    // A trip on a detour may come twice (ETS): as itself, and as the trip
    // modified, without a route. One departure, the one naming its route.
    const twin = departures.find(
      (departure) => stopTime.tripId && departure.tripId === stopTime.tripId,
    );
    if (twin) {
      if (!twin.route && route) twin.route = route;
      continue;
    }
    departures.push({
      route,
      // A feed naming the direction (NextBus) is the freshest word on it.
      headsign: stopTime.headsign
        ? tidyHeadsign(stopTime.headsign, route)
        : seen?.headsign || onlyHeadsign(route),
      tripId: stopTime.tripId,
      // A loop calls twice at the stop in one trip: the rank of the stop tells which.
      passage: stopTime.tripId && `${stopTime.tripId}|${stopTime.stopSequence ?? ''}`,
      // What the timetable, when it takes over, knows this call by.
      planned: event.time - (event.delay ?? 0),
      directionId: stopTime.directionId,
      time: event.time,
      minutes: Math.max(0, Math.floor((event.time - nowSeconds) / 60)),
      delaySeconds: event.delay,
      realtime: true,
    });
  }
  return departures.sort((a, b) => a.time - b.time);
}

/**
 * The predictions of one stop, for an operator read stop by stop
 * (`NETWORK.realtime.stopFeed`, the TTC's NextBus): at most once per refresh
 * interval and stop, and once for concurrent askers (the poll and a widget).
 * @type {Map<string, { at: number, feed?: object, promise?: Promise<object> }>}
 */
const stopFeeds = new Map();

/**
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string }} stop
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ stopTimes: object[] }>}
 */
export async function getStopFeed(config, stop, { now = Date.now() } = {}) {
  const { stopFeed } = NETWORK.realtime;
  const maxAgeMs = config.departures_poll_frequency * 1000 * 0.9;
  const cached = stopFeeds.get(stop.id);
  if (cached?.feed && now - cached.at < maxAgeMs) return cached.feed;
  if (cached?.promise) return cached.promise;
  const promise = readText(config, stopFeed.url(stop.id), 'Predictions')
    .then((text) => {
      const feed = stopFeed.parse(text, stop.id);
      stopFeeds.set(stop.id, { at: now, feed });
      return feed;
    })
    .catch((err) => {
      stopFeeds.delete(stop.id);
      throw err;
    });
  stopFeeds.set(stop.id, { at: now, promise });
  return promise;
}

/**
 * The retired stops the feed has named since the start: the operator serves them again,
 * an empty board there is "no departure" like anywhere else.
 * @type {Set<string>}
 */
const servedAgain = new Set();

/**
 * Throws for a stop the operator has removed (`retired`) while the feed has nothing for
 * it, whatever the route filter: an empty board would read "no upcoming departure".
 * @param {{ stopTimes: object[] }} feed
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds
 */
function assertServed(feed, stop, nowSeconds) {
  if (!stopByCode(stop.id)?.retired || servedAgain.has(stop.id)) return;
  if (departuresFromFeed(feed, { ...stop, routes: [] }, nowSeconds).length === 0) {
    throw new DeparturesUnavailableError(stop.id);
  }
  servedAgain.add(stop.id);
}

/**
 * The upcoming departures of one watched stop (see `departuresFromFeed`).
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number, mono?: number, stops?: { id: string }[] }} [options]
 *   `now` dates the countdowns (wall clock), `mono` ages the cache
 */
export async function fetchDepartures(
  config,
  stop,
  { now = Date.now(), mono = performance.now(), stops } = {},
) {
  const feed = NETWORK.realtime.stopFeed
    ? await getStopFeed(config, stop, { now })
    : await getTripUpdates(config, {
        now,
        mono,
        stops: stops ?? [...config.watched.stops, ...polledStops, stop],
      });
  const nowSeconds = Math.floor(now / 1000);
  if (feed.timestamp && nowSeconds - feed.timestamp > STALE_FEED_SECONDS && !staleFeedReported) {
    staleFeedReported = true;
    logger.warn(
      `The ${NETWORK.operator} feed is ${Math.round((nowSeconds - feed.timestamp) / 60)} minutes ` +
        'old: the predictions may be out of date.',
    );
  }
  assertServed(feed, stop, nowSeconds);
  const departures = departuresFromFeed(feed, stop, nowSeconds);
  logger.debug(`Stop ${stopPlatformId(stop)}: ${departures.length} departure(s)`);
  return departures;
}
