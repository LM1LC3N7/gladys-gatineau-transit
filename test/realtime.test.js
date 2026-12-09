// -----------------------------------------------------------------------------
// The operator's real-time client: departures, the shared feed cache, the
// stop table mapping, the refusals.
// -----------------------------------------------------------------------------

import { KEYS, keyedConfig } from './helpers/keys.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import {
  clearRealtimeCache,
  departuresFromFeed,
  fetchDepartures,
  getTripUpdates,
  readFeed,
  realtimeErrorFor,
  RealtimeApiError,
  REFUSED_KEYS_MESSAGE,
  redact,
  setPolledStops,
  STALE_FEED_MAX_MS,
  FEED_REBUILD_MS,
} from '../src/api/realtime.js';
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { keyGuardState, quotaBudget, reserveDownload } from '../src/api/keyGuard.js';
import { NETWORK } from '../src/network.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;
const FEED = 'file=trip';

// 2051 is a bay of Terminus Freeman, served by the 20 and the 27; 2053
// another bay, served by the 39. The user filled the STO keys in.
const config = keyedConfig({ stops: '2051, 2051@27, 2053' });

function feed() {
  return encodeFeed({
    timestamp: NOW,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'late', routeId: '20' },
          stopTimeUpdates: [{ stopId: '2051', departure: { time: NOW + 600, delay: 400 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'soon', routeId: '27' },
          stopTimeUpdates: [
            { stopId: '2051', arrival: { time: NOW + 125 } },
            { stopId: '99999', arrival: { time: NOW + 300 } },
          ],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'nine', routeId: '39' },
          stopTimeUpdates: [{ stopId: '2053', arrival: { time: NOW + 60 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'cancelled', routeId: '20', scheduleRelationship: 3 },
          stopTimeUpdates: [{ stopId: '2051', arrival: { time: NOW + 200 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'skips', routeId: '20' },
          stopTimeUpdates: [
            { stopId: '2051', scheduleRelationship: 1, arrival: { time: NOW + 90 } },
          ],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'gone', routeId: '20' },
          stopTimeUpdates: [{ stopId: '2051', arrival: { time: NOW - 120 } }],
        },
      },
    ],
  });
}

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

test('departures are mapped from stop codes, named, sorted and filtered', async () => {
  stubFetch({ [FEED]: feed() });
  const [stop, stopRoute411, other] = config.watched.stops;

  const board = await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route, departure.minutes]),
    [
      ['soon', '27', 2],
      ['late', '20', 10],
    ],
  );
  assert.equal(board[1].delaySeconds, 400);
  assert.equal(board[0].realtime, true);

  // The route filter keeps the 27 and drops the 20 calling at the same stop.
  const filtered = await fetchDepartures(config, stopRoute411, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    filtered.map((departure) => departure.tripId),
    ['soon'],
  );

  // The other bay of the terminus, served by the 39.
  const nine = await fetchDepartures(config, other, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    nine.map((departure) => [departure.route, departure.minutes]),
    [['39', 1]],
  );
});

test('one read of the open feed serves every stop', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  for (const stop of config.watched.stops) {
    await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS });
  }
  await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS + 30_000,
    mono: NOW_MS + 30_000,
  });
  assert.equal(calls.length, 1);
  // The public key in upper case and the hash of the minute in the query.
  const sent = new URL(calls[0].url);
  assert.equal(`${sent.origin}${sent.pathname}`, 'https://gtfs.sto.ca/download.php');
  assert.equal(sent.searchParams.get('file'), 'trip');
  assert.equal(sent.searchParams.get('key'), KEYS.api_key.toUpperCase());
  assert.match(sent.searchParams.get('hash'), /^[0-9A-F]{64}$/);
  assert.doesNotMatch(calls[0].url, new RegExp(KEYS.api_secret));
  assert.match(calls[0].headers['User-Agent'], /^gladys-gatineau-transit\//);

  // A new interval reads again; so does a forced fresh read.
  await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS + 60_000,
    mono: NOW_MS + 60_000,
  });
  // The test button (`fresh`) skips the interval, never the 30 s the STO
  // takes to rebuild the file.
  await getTripUpdates(config, { now: NOW_MS + 61_000, mono: NOW_MS + 61_000, fresh: true });
  assert.equal(calls.length, 2);
  await getTripUpdates(config, { now: NOW_MS + 90_000, mono: NOW_MS + 90_000, fresh: true });
  assert.equal(calls.length, 3);
});

test('a stop the configuration does not list (a suggestion) is decoded too', async () => {
  stubFetch({ [FEED]: feed() });
  const typedNothing = keyedConfig();
  const suggested = { id: '2051', routes: [], name: null };
  setPolledStops([suggested]);
  const board = await fetchDepartures(typedNothing, suggested, { now: NOW_MS, mono: NOW_MS });
  assert.equal(board.length, 2);
});

test('a departure just past its time stays on the board for a few seconds', () => {
  const board = departuresFromFeed(
    {
      stopTimes: [
        {
          stopId: '2051',
          routeId: '20',
          tripScheduleRelationship: 0,
          scheduleRelationship: 0,
          arrival: { time: NOW - 20 },
        },
      ],
    },
    { id: '2051', routes: [] },
    NOW,
  );
  assert.equal(board[0].minutes, 0);
});

test('a feed served cut short or empty: the last good read stands in a while', async () => {
  const whole = feed();
  let served = whole;
  stubFetch({ [FEED]: () => served });
  const [stop] = config.watched.stops;
  assert.equal((await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS })).length, 2);

  // The portal serves the file cut short, then empty, while rewriting it.
  served = { status: 200, body: whole.subarray(0, 40) };
  assert.equal(
    (await fetchDepartures(config, stop, { now: NOW_MS + 60_000, mono: NOW_MS + 60_000 })).length,
    2,
  );
  served = new Uint8Array(0);
  assert.equal(
    (await fetchDepartures(config, stop, { now: NOW_MS + 120_000, mono: NOW_MS + 120_000 })).length,
    2,
  );

  // Too old to stand in: the failure shows.
  await assert.rejects(
    fetchDepartures(config, stop, {
      now: NOW_MS + STALE_FEED_MAX_MS + 1000,
      mono: NOW_MS + STALE_FEED_MAX_MS + 1000,
    }),
    GtfsRealtimeDecodeError,
  );
  // Without a good read before, it shows at once.
  clearRealtimeCache();
  await assert.rejects(
    fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }),
    GtfsRealtimeDecodeError,
  );
});

test('a trip Transitous has not listed gets the only direction of its route', () => {
  const board = departuresFromFeed(
    {
      stopTimes: [
        {
          stopId: '2053',
          routeId: '001',
          tripId: 'unlisted',
          tripScheduleRelationship: 0,
          scheduleRelationship: 0,
          arrival: { time: NOW + 120 },
        },
      ],
    },
    { id: '2053', routes: [] },
    NOW,
  );
  // Nothing described yet: no direction rather than a wrong one.
  assert.equal(board[0].headsign, '');
});

test('a refusal of the trip file is told once, then the keys stop being sent', async () => {
  const calls = stubFetch({ [FEED]: { status: 403, body: 'Forbidden' } });
  const [stop] = config.watched.stops;
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.refused, false);
    assert.match(err.userMessage.fr, /essaie encore une fois/);
    return true;
  });
  await assert.rejects(
    fetchDepartures(config, stop, { now: NOW_MS + 60_000, mono: NOW_MS + 60_000 }),
    (err) => err.refused === true && err.userMessage === REFUSED_KEYS_MESSAGE,
  );
  // Refused twice: nothing more leaves with this pair, whatever the interval.
  await assert.rejects(
    fetchDepartures(config, stop, { now: NOW_MS + 600_000, mono: NOW_MS + 600_000 }),
    (err) => err.refused === true,
  );
  assert.equal(calls.length, 2);
  // A corrected private key is tried at once.
  const fixed = keyedConfig({ stops: '2051', api_secret: 'y'.repeat(64) });
  await assert.rejects(
    fetchDepartures(fixed, fixed.watched.stops[0], {
      now: NOW_MS + 601_000,
      mono: NOW_MS + 601_000,
    }),
    (err) => err.refused === false,
  );
  assert.equal(calls.length, 3);
  assert.equal(realtimeErrorFor(503, 'Service Unavailable', 'x').userMessage, undefined);
});

test('a refusal of the alerts alone is not a refusal of the keys', async () => {
  const calls = stubFetch({ 'file=alert': { status: 401, body: '<html>no</html>' } });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(readFeed(config, NETWORK.realtime.alertsUrl, 'Alerts'), (err) => {
      assert.equal(err.refused, false);
      assert.match(err.userMessage.en, /not read this time/);
      return true;
    });
  }
  assert.equal(calls.length, 3);
});

test('keys missing or of the wrong shape are never sent', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  const cases = [
    [{ api_key: '', api_secret: KEYS.api_secret }, /No API key/],
    [{ api_key: KEYS.api_key, api_secret: '' }, /No private key/],
    [{ api_key: KEYS.api_key.slice(1), api_secret: KEYS.api_secret }, /Public key of the wrong/],
    [
      { api_key: KEYS.api_key, api_secret: `${KEYS.api_secret} ` + 'z' },
      /Private key of the wrong/,
    ],
  ];
  for (const [keys, message] of cases) {
    const raw = normalizeConfig({ ...keys, stops: '2051' });
    await assert.rejects(readFeed(raw, NETWORK.realtime.tripUpdatesUrl, 'TripUpdates'), message);
  }
  assert.equal(calls.length, 0);
});

test('a network error is reported, the keys and the hash redacted', async () => {
  globalThis.fetch = async (url, options) => {
    throw new Error(`connect ECONNREFUSED ${url} ${JSON.stringify(options.headers)}`);
  };
  await assert.rejects(
    fetchDepartures(config, config.watched.stops[0], { now: NOW_MS, mono: NOW_MS }),
    (err) => {
      assert.ok(err instanceof RealtimeApiError);
      assert.match(err.message, /unreachable/);
      assert.ok(!err.message.includes(KEYS.api_key.toUpperCase()));
      assert.doesNotMatch(err.message, /hash=|[0-9A-F]{64}/);
      return true;
    },
  );
  const signed = 'https://x.test/d?hash=ABCDEF&key=K3Y';
  assert.equal(redact(`a ${signed} b ABCDEF c abcdef`, {}, signed), 'a *** b *** c ***');
  assert.equal(redact('a k3y b K3Y', { api_key: 'k3y' }), 'a *** b ***');
  assert.equal(redact('text', {}), 'text');
});

test('a trip on a detour, listed twice, is one departure with its route', async () => {
  stubFetch({
    [FEED]: encodeFeed({
      timestamp: NOW,
      entities: [
        {
          // The detour first: named by the trip it modifies, without a route.
          tripUpdate: {
            trip: { affectedTripId: 'T9' },
            stopTimeUpdates: [{ stopId: '2051', arrival: { time: NOW + 300 } }],
          },
        },
        {
          tripUpdate: {
            trip: { tripId: 'T9', routeId: '20' },
            stopTimeUpdates: [{ stopId: '2051', arrival: { time: NOW + 300 } }],
          },
        },
      ],
    }),
  });
  const board = await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS,
    mono: NOW_MS,
  });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route]),
    [['T9', '20']],
  );
});

test('a wall clock set back an hour neither keeps the feed fresh nor reads it early', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  const stop = config.watched.stops[0];
  await fetchDepartures(config, stop, { now: NOW_MS, mono: 1_000 });
  // An hour back on the wall clock, a minute later on the monotonic one: read.
  await fetchDepartures(config, stop, { now: NOW_MS - 3_600_000, mono: 61_000 });
  assert.equal(calls.length, 2);
  // An hour forward on the wall clock, 10 s later: not read again.
  await fetchDepartures(config, stop, { now: NOW_MS + 3_600_000, mono: 71_000 });
  assert.equal(calls.length, 2);
});

test('the feed is never read again under 30 s, the minimum interval included', async () => {
  const fast = keyedConfig({ stops: '2051', departures_poll_frequency: 30 });
  const calls = stubFetch({ [FEED]: feed() });
  await getTripUpdates(fast, { now: NOW_MS, mono: 0 });
  // 28 s later: within the tick tolerance of a 30 s interval, but the operator
  // has not rebuilt its feed yet.
  await getTripUpdates(fast, { now: NOW_MS + 28_000, mono: 28_000 });
  assert.equal(calls.length, 1);
  assert.equal(FEED_REBUILD_MS, 30_000);
  await getTripUpdates(fast, { now: NOW_MS + 30_000, mono: 30_000 });
  assert.equal(calls.length, 2);
});

test('neither key nor hash reaches the logs, the errors or the messages', async () => {
  const written = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  const keep = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  process.stdout.write = keep;
  process.stderr.write = keep;
  const seen = [];
  try {
    stubFetch({ [FEED]: { status: 403, body: `denied ${KEYS.api_key}` } });
    for (let i = 0; i < 3; i += 1) {
      await fetchDepartures(config, config.watched.stops[0], {
        now: NOW_MS + i * 60_000,
        mono: NOW_MS + i * 60_000,
      }).catch((e) => seen.push(e.message, JSON.stringify(e.userMessage ?? '')));
    }
    globalThis.fetch = async (url) => {
      throw new Error(`getaddrinfo ENOTFOUND ${url}`);
    };
    const other = keyedConfig({ stops: '2051', api_secret: 'q'.repeat(64) });
    await fetchDepartures(other, other.watched.stops[0], {
      now: NOW_MS + 600_000,
      mono: NOW_MS + 600_000,
    }).catch((e) => seen.push(e.message));
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  const text = [...written, ...seen].join('\n');
  assert.ok(seen.length >= 4);
  for (const secret of [
    KEYS.api_key,
    KEYS.api_key.toUpperCase(),
    KEYS.api_secret,
    'q'.repeat(64),
  ]) {
    assert.ok(!text.includes(secret), 'a key reached the logs or the errors');
  }
  assert.doesNotMatch(text, /hash=|[0-9A-F]{64}/);
});

test('every download is counted before it leaves; past the budget nothing is sent', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  for (let i = 1; i < quotaBudget(); i += 1) assert.equal(reserveDownload(), 0);
  await getTripUpdates(config, { now: NOW_MS, mono: NOW_MS });
  assert.equal(calls.length, 1);
  assert.equal(keyGuardState().sent, quotaBudget());
  await assert.rejects(
    getTripUpdates(config, { now: NOW_MS + 60_000, mono: NOW_MS + 60_000 }),
    (err) => /local quota/.test(err.message) && /120/.test(err.userMessage.en),
  );
  assert.equal(calls.length, 1);
});

test('a paused source sends nothing and takes no slot of the quota', async () => {
  const calls = stubFetch({ [FEED]: { status: 503, body: 'down' } });
  await assert.rejects(getTripUpdates(config, { now: NOW_MS, mono: NOW_MS }));
  await assert.rejects(
    getTripUpdates(config, { now: NOW_MS + 60_000, mono: NOW_MS + 60_000 }),
    (err) => /next try in/.test(err.userMessage.en),
  );
  assert.equal(calls.length, 1);
  assert.equal(keyGuardState().sent, 1);
});
