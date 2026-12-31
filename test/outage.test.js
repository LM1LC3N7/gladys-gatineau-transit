// -----------------------------------------------------------------------------
// What the devices show when the feeds go wrong: an alerts feed that cannot be
// told from "no alert" (empty, no header, stale) is never "Normal", and a
// source that keeps failing leaves "Unknown" / 999 on screen, not the last
// values (review r1, I1 and I2).
// -----------------------------------------------------------------------------

import { keyedConfig } from './helpers/keys.js';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed, lineAlert } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { PublishError } from '../src/devices/publish.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache, STALE_FEED_SECONDS } from '../src/api/realtime.js';
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearPauses } from '../src/api/http.js';
import { fetchLineStatus, LINE_STATUS } from '../src/api/lines.js';
import { describeStatus } from '../src/status.js';

const TRIPS = 'file=trip';
const ALERTS = 'file=alert';
const LINES_ID = 'transit-lines:network';
const STOP_ID = 'transit-stop:2051';

const config = keyedConfig({ stops: '2051', language: 'fr', max_departures: 2 });

function createdGladys() {
  const gladys = createFakeGladys();
  gladys.devices = [
    { external_id: LINES_ID, name: 'STO – Rapibus', params: [] },
    {
      external_id: STOP_ID,
      name: 'Bus stop',
      params: [
        { name: 'stop_code', value: '2051' },
        { name: 'routes', value: '' },
      ],
    },
  ];
  return gladys;
}

const lineEventsOf = (gladys) => gladys.sceneEvents.map(({ data }) => `${data.line} ${data.event}`);
const lastText = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.text;
const lastState = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.state;

const MINUTE = 60_000;
/** The failures, a minute apart, that make an outage: the last one is 3 minutes after the first. */
const OUTAGE_POLLS = 4;
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);

/** Poll a device a minute later, its interval elapsed. */
async function poll(gladys, externalId, settings = config) {
  polls += 1;
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, settings).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearOutages();
  setOutageListener(null);
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  setOutageListener(null);
});

// --- I1: an alerts feed that says nothing is not "Normal" ---------------------

test('an empty alerts body is refused, never read as "no alert"', async () => {
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  await assert.rejects(fetchLineStatus(config), (err) => {
    assert.ok(err instanceof GtfsRealtimeDecodeError);
    assert.match(err.message, /empty/);
    return true;
  });
});

test('an alerts feed without a header timestamp is refused', async () => {
  stubFetch({ [ALERTS]: encodeFeed({ timestamp: 0 }) });
  await assert.rejects(fetchLineStatus(config), /header timestamp/);
});

test('a header alone (the real empty feed) is "every line normal"', async () => {
  stubFetch({ [ALERTS]: alertsFeed([]) });
  const status = await fetchLineStatus(config);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('an alerts feed older than 10 minutes makes every line unknown, even with alerts', async () => {
  const nowMs = Date.UTC(2026, 11, 8, 12);
  const nowSeconds = nowMs / 1000;
  stubFetch({
    [ALERTS]: alertsFeed([lineAlert('rapibus-100')], nowSeconds - STALE_FEED_SECONDS - 1),
  });
  const stale = await fetchLineStatus(config, { now: nowMs });
  assert.ok(stale.lines.every((line) => line.status === LINE_STATUS.UNKNOWN && !line.message));

  restoreFetch();
  stubFetch({
    [ALERTS]: alertsFeed([lineAlert('rapibus-100')], nowSeconds - STALE_FEED_SECONDS + 30),
  });
  const fresh = await fetchLineStatus(config, { now: nowMs });
  assert.equal(fresh.lines.find((line) => line.id === 'rapibus-100').status, LINE_STATUS.DISRUPTED);
});

test('disrupted, then an empty body: no "Normal" published, no "restored" scene', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_rapibus-100_status`;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('rapibus-100')]) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Perturbé');

  restoreFetch();
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  assert.ok((await poll(gladys, LINES_ID)) instanceof GtfsRealtimeDecodeError);
  assert.equal(lastText(gladys, blue), 'Perturbé');
  assert.deepEqual(gladys.sceneEvents, []);
});

test('disrupted, then a stale feed: "Inconnu" published, "restored" once at the next good read', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_rapibus-100_status`;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('rapibus-100')]) });
  await poll(gladys, LINES_ID);

  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86_400;
  restoreFetch();
  stubFetch({ [ALERTS]: alertsFeed([], twoDaysAgo) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Inconnu');

  // Back to a fresh feed without the alert: the line did come back meanwhile.
  restoreFetch();
  stubFetch({ [ALERTS]: alertsFeed([]) });
  assert.deepEqual(gladys.sceneEvents, []);
  for (let i = 0; i < 3; i += 1) await poll(gladys, LINES_ID);
  assert.equal(lastText(gladys, blue), 'Normal');
  assert.deepEqual(lineEventsOf(gladys), ['rapibus-100 restored']);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const no = { entered: false, inOutage: false, long: false };
  // Every 30 seconds: a hole of a minute and a half, or of three, is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false });
  const later = { entered: false, inOutage: true };
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), { ...later, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { ...later, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.equal(failure('b', LONG_FAILURE_MS + 1).entered, true);

  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);
  assert.equal(recordReadSuccess('c'), true);
});

test('a stop whose feed keeps failing shows 999, no route and "no data", then recovers', async () => {
  const gladys = createdGladys();
  let reports = 0;
  setOutageListener(() => {
    reports += 1;
  });
  const now = Math.floor(Date.now() / 1000);
  const trips = encodeFeed({
    timestamp: now,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '20' },
          stopTimeUpdates: [{ stopId: '2051', departure: { time: now + 125 } }],
        },
      },
    ],
  });
  stubFetch({ [TRIPS]: trips });
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '20');

  restoreFetch();
  const calls = stubFetch({ [TRIPS]: { status: 503, body: 'down' } });
  clearRealtimeCache();
  // Two minutes: the last values stand (one timeout must not blank a board).
  for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // Three: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 3, 'the paused source is not asked each time');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_2`), NO_DEPARTURE_MINUTES);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '');
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  assert.equal(reports, 1);
  const published = gladys.published.length;
  await poll(gladys, STOP_ID);
  assert.equal(gladys.published.length, published, 'the unknown states are published once');

  // The status line names it; every created device down is not "connected".
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true, 'the lines device still reads');
  assert.match(status.message.fr, /prochain essai/);
  assert.match(status.message.fr, /1 appareil/);

  // Back: real values again, and the status line told.
  restoreFetch();
  stubFetch({ [TRIPS]: trips });
  clearPauses();
  // The next cycle: the failure of the last one is not shared any more.
  clearRealtimeCache();
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 2);
  assert.doesNotMatch(describeStatus(gladys, config).message.fr, /prochain essai/);
});

test('every created device in outage: the integration is not "connected"', async () => {
  const gladys = createdGladys();
  stubFetch({ [TRIPS]: { status: 503, body: 'down' }, [ALERTS]: { status: 503, body: 'down' } });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    await poll(gladys, STOP_ID);
    await poll(gladys, LINES_ID);
  }
  assert.equal(lastText(gladys, `${LINES_ID}:line_rapibus-100_status`), 'Inconnu');
  assert.equal(lastText(gladys, `${LINES_ID}:line_rapibus-100_message`), '');
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /Every device shows/);
});

test('a line that changes during an outage is announced once, at the first good read', async () => {
  const disrupted = alertsFeed([lineAlert('rapibus-100')]);
  const normal = alertsFeed([]);
  for (const [before, after, expected] of [
    [normal, disrupted, ['rapibus-100 disrupted']],
    [disrupted, normal, ['rapibus-100 restored']],
    [disrupted, disrupted, []],
    [normal, normal, []],
  ]) {
    for (const failures of [OUTAGE_POLLS, 30]) {
      clearSceneMemory();
      clearOutages();
      clearStateCache();
      const gladys = createdGladys();
      const read = (answer) => {
        clearRealtimeCache();
        clearPauses();
        stubFetch({ [ALERTS]: answer });
        return poll(gladys, LINES_ID);
      };
      await read(before);
      for (let i = 0; i < failures; i += 1) await read({ status: 503, body: 'down' });
      assert.equal(lastText(gladys, `${LINES_ID}:line_rapibus-100_status`), 'Inconnu');
      for (let i = 0; i < 3; i += 1) assert.equal(await read(after), 'ok');
      assert.deepEqual(lineEventsOf(gladys), expected);
    }
  }
});

/** A bus due in so many minutes. */
function busIn(minutes, stopId = '2051') {
  const now = Math.floor(Date.now() / 1000);
  return encodeFeed({
    timestamp: now,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '20' },
          stopTimeUpdates: [{ stopId, departure: { time: now + minutes * 60 + 5 } }],
        },
      },
    ],
  });
}

/** Poll the stop, the server giving that answer. */
function readStop(gladys, answer, id = STOP_ID, settings = config) {
  clearRealtimeCache();
  clearPauses();
  stubFetch({ [TRIPS]: answer });
  return poll(gladys, id, settings);
}

const DOWN = { status: 503, body: 'down' };

test('a hole of 5 minutes loses no approach, a longer one announces none late', async () => {
  // A bus due in 12 minutes, then 4 after the hole: 10 and 5 are crossed in it.
  for (const [failures, expected] of [
    [3, ['5', '10', '3']],
    [5, ['5', '10', '3']],
    [6, ['3']],
  ]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    await readStop(gladys, busIn(12));
    for (let i = 0; i < failures; i += 1) await readStop(gladys, DOWN);
    await readStop(gladys, busIn(4));
    await readStop(gladys, busIn(3));
    assert.deepEqual(
      gladys.sceneEvents.map(({ data }) => data.threshold),
      expected,
    );
  }
});

test('Gladys refusing the states is no outage of the operator', async () => {
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  gladys.publishStates = refuse;
  for (let i = 0; i < 2 * OUTAGE_POLLS; i += 1) {
    const err = await readStop(gladys, busIn(9));
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  assert.deepEqual(outageOf([STOP_ID]).keys, []);
  // Refusing the unknown states does not hide why the read failed.
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok(!((await readStop(gladys, DOWN)) instanceof PublishError));
  }
  assert.deepEqual(outageOf([STOP_ID]).keys, [STOP_ID]);
  // Taking them again, it gets them at the next failed read.
  gladys.publishStates = accept;
  await readStop(gladys, DOWN);
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  // The operator answers again: its outage is over, whatever Gladys does.
  gladys.publishStates = refuse;
  assert.ok((await readStop(gladys, busIn(9))) instanceof PublishError);
  assert.deepEqual(outageOf([STOP_ID]).keys, []);
});

test('a removed stop is no outage, however long', async () => {
  const settings = keyedConfig({ stops: '2662', language: 'fr', max_departures: 1 });
  const id = 'transit-stop:2662';
  const gladys = createdGladys();
  for (let i = 0; i < 2 * OUTAGE_POLLS; i += 1) {
    assert.equal(await readStop(gladys, busIn(9), id, settings), 'ok');
  }
  assert.equal(lastText(gladys, `${id}:departures`), 'Arrêt plus desservi');
  assert.deepEqual(outageOf([id]).keys, []);
});

const thresholdsOf = (gladys) => gladys.sceneEvents.map(({ data }) => data.threshold);

test('a bus gone during a failure is not announced when the source is back', async () => {
  for (const failures of [1, 3]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    await readStop(gladys, busIn(3));
    for (let i = 0; i < failures; i += 1) await readStop(gladys, DOWN);
    // Still on the board for two reads after it left.
    assert.equal(await readStop(gladys, busIn(-0.2)), 'ok');
    assert.equal(await readStop(gladys, busIn(-0.3)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), [], `${failures} failures`);
    // A new estimate: it has not left after all.
    await readStop(gladys, busIn(0.5));
    assert.deepEqual(thresholdsOf(gladys), ['1', '2'], `${failures} failures`);
  }
});

test('a bus due now, or seen again since the failure, is still announced', async () => {
  for (const boards of [[0], [3, -0.2]]) {
    clearSceneMemory();
    const gladys = createdGladys();
    await readStop(gladys, busIn(3));
    await readStop(gladys, DOWN);
    for (const minutes of boards) assert.equal(await readStop(gladys, busIn(minutes)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), ['1', '2'], `${boards}`);
  }
});

test('a bus gone while Gladys refused the states is not announced', async () => {
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  await readStop(gladys, busIn(3));
  gladys.publishStates = async () => {
    throw new Error('Gladys is restarting');
  };
  assert.ok((await readStop(gladys, busIn(2))) instanceof PublishError);
  gladys.publishStates = accept;
  assert.equal(await readStop(gladys, busIn(-0.2)), 'ok');
  assert.deepEqual(thresholdsOf(gladys), []);
});

test('a bus gone while its stop was said no longer served is not announced', async () => {
  const settings = keyedConfig({ stops: '2662', language: 'fr', max_departures: 1 });
  const id = 'transit-stop:2662';
  const gladys = createdGladys();
  await readStop(gladys, busIn(3, '2662'), id, settings);
  // The feed without this stop.
  assert.equal(await readStop(gladys, busIn(3), id, settings), 'ok');
  assert.equal(lastText(gladys, `${id}:departures`), 'Arrêt plus desservi');
  assert.equal(await readStop(gladys, busIn(-0.2, '2662'), id, settings), 'ok');
  assert.deepEqual(thresholdsOf(gladys), []);
});
