// -----------------------------------------------------------------------------
// Scene triggers (computed between two polls) and scene actions.
// -----------------------------------------------------------------------------

import { keyedConfig } from './helpers/keys.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed, lineAlert, stopTimesPayload } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  bikeStationEvents,
  clearSceneMemory,
  departureCrossings,
  forgetSceneReading,
  forgetSceneReadings,
  lineEvents,
  publishSceneEvents,
  sceneMemorySize,
  SCENE_TRIGGERS,
} from '../src/scenes/triggers.js';
import { scheduledDepartures } from '../src/api/transitous.js';
import { DEVICE_TYPE as BIKE_TYPE } from '../src/devices/bikeStation.js';
import { NETWORK } from '../src/network.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { clearRealtimeCache, departuresFromFeed } from '../src/api/realtime.js';
import { LINE_STATUS } from '../src/api/lines.js';

const TRIP_UPDATES_PATH = 'file=trip';
const ALERTS_PATH = 'file=alert';

const config = keyedConfig({ stops: '2051', language: 'fr' });

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
});
afterEach(() => restoreFetch());

const NOW = Date.UTC(2027, 0, 5, 11) / 1000;
const bus = (passage, minutes) => ({ passage, route: 'R', minutes, time: NOW + minutes * 60 });

/** The thresholds that fire, read after read. */
const crossed = (...boards) => {
  const passages = [];
  return boards.map((board) =>
    departureCrossings(passages, board, NOW).map(({ threshold }) => threshold),
  );
};

test('a bus is followed by its passage: every threshold it crosses fires once', () => {
  assert.deepEqual(crossed([bus('A', 11)], [bus('A', 4)]), [[], [5, 10]]);
  assert.deepEqual(crossed([bus('A', 6)], [bus('A', 5)]), [[], [5]]);
  // The next bus taking the place of the one that left is not a crossing.
  assert.deepEqual(crossed([bus('A', 1)], [bus('B', 9)]), [[], []]);
  // A bus appearing on the board did not approach; put off, then it does.
  assert.deepEqual(crossed([], [bus('A', 2)], [bus('A', 4)], [bus('A', 3)]), [[], [], [], [3]]);
  // Without a trip it cannot be followed.
  assert.deepEqual(crossed([bus(undefined, 11)], [bus(undefined, 4)]), [[], []]);
});

test('an estimate going back and forth, or missing once, is one bus', () => {
  assert.deepEqual(crossed([bus('A', 6)], [bus('A', 5)], [bus('A', 6)], [bus('A', 5)]), [
    [],
    [5],
    [],
    [],
  ]);
  assert.deepEqual(crossed([bus('A', 6)], [], [bus('A', 4)]), [[], [], [5]]);
});

test('the same trip on another day is another bus', () => {
  const at = (minutes, now) => ({ ...bus('A', minutes), time: now + minutes * 60 });
  const passages = [];
  const read = (now, ...minutes) =>
    departureCrossings(
      passages,
      minutes.map((wait) => at(wait, now)),
      now,
    ).map(({ threshold }) => threshold);
  // Today's and tomorrow's, listed together.
  assert.deepEqual(read(NOW, 6, 1446), []);
  assert.deepEqual(read(NOW + 60, 5, 1445), [5]);
  assert.deepEqual(read(NOW + 120, 4, 1444), []);
  assert.equal(passages.length, 2);
  // A day later, tomorrow's is the one that approached.
  assert.deepEqual(read(NOW + 86_400, 6), [10, 15]);
  assert.deepEqual(read(NOW + 86_460, 5), [5]);
  // The one of the day before is forgotten.
  assert.equal(passages.length, 1);
});

test('line events: one per line whose status changed, unknown is a hole', () => {
  const lines = (statuses) =>
    Object.entries(statuses).map(([id, status]) => ({
      id,
      status,
      message: '',
      name: { en: id, fr: id },
    }));
  const { NORMAL, DISRUPTED, NOTICE, UNKNOWN } = LINE_STATUS;
  assert.deepEqual(
    lineEvents(
      { lines: lines({ 1: NORMAL, 2: DISRUPTED, 4: NORMAL, 5: DISRUPTED }) },
      { lines: lines({ 1: DISRUPTED, 2: NORMAL, 4: NOTICE, 5: UNKNOWN }) },
    ).map(({ line, event }) => [line.id, event]),
    [
      ['1', 'disrupted'],
      ['2', 'restored'],
      ['4', 'notice'],
    ],
  );
});

test('a station leaving and coming back to the feed is one event each way', () => {
  const live = { bikes: 3, docks: 4, installed: true };
  const removed = { bikes: 0, docks: 0, installed: false, absent: true };
  assert.deepEqual(bikeStationEvents(live, removed), ['out_of_service']);
  assert.deepEqual(bikeStationEvents(removed, removed), []);
  assert.deepEqual(bikeStationEvents(removed, live), ['back_in_service']);
  // Already out of service before it was removed: nothing new to announce.
  assert.deepEqual(bikeStationEvents({ ...live, installed: false }, removed), []);
});

test('bike station events', () => {
  assert.deepEqual(bikeStationEvents({ bikes: 2, docks: 0 }, { bikes: 0, docks: 2 }), [
    'no_bike',
    'docks_back',
  ]);
  assert.deepEqual(bikeStationEvents({ installed: true }, { installed: false }), [
    'out_of_service',
  ]);
  assert.deepEqual(bikeStationEvents({}, { bikes: 0 }), []);
});

test('the departure trigger carries the stop device and the threshold as a string', async () => {
  const gladys = createFakeGladys();
  const now = Math.floor(Date.now() / 1000);
  const feedAt = (seconds) =>
    encodeFeed({
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'T1', routeId: '20' },
            stopTimeUpdates: [{ stopId: '2051', departure: { time: now + seconds } }],
          },
        },
      ],
    });
  stubFetch({ [TRIP_UPDATES_PATH]: feedAt(7 * 60 + 30) });
  await pollDevice(gladys, { external_id: 'transit-stop:2051' }, config);
  restoreFetch();
  stubFetch({ [TRIP_UPDATES_PATH]: feedAt(4 * 60 + 30) });
  clearPollSchedule();
  clearRealtimeCache();
  await pollDevice(gladys, { external_id: 'transit-stop:2051' }, config);

  assert.deepEqual(gladys.sceneEvents, [
    {
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: 'transit-stop:2051',
        stop_name: 'STO – Terminus Freeman',
        route: '20',
        threshold: '5',
        minutes: 4,
      },
    },
  ]);
});

test('the timetable: the same trip on several days, or twice in one run', async () => {
  const start = NOW * 1000;
  const once = [15, 10, 5, 3, 2, 1];
  /** `late`: the seconds the bus loses a minute; `edit` changes an entry. */
  const thresholds = async (days, waits, minutes, { late = 0, edit = () => {} } = {}) => {
    const payload = stopTimesPayload(
      start,
      waits.map((wait) => ({ minutes: wait })),
    );
    // One trip_id, as Transitous writes it.
    payload.stopTimes.forEach((entry, index) => {
      entry.tripId = `${days[index]}_06:02_${NETWORK.transitousPrefix}13389030`;
      edit(entry);
    });
    const passages = [];
    const fired = [];
    for (let minute = 0; minute <= minutes; minute += 1) {
      const now = start + minute * 60_000;
      for (const [index, { place }] of payload.stopTimes.entries()) {
        const due = start + waits[index] * 60_000 + minute * late * 1000;
        place.departure = new Date(due).toISOString();
      }
      restoreFetch();
      // A stop known under several ids: the first one answers.
      let asked = 0;
      stubFetch({
        '/v5/stoptimes': () => ((asked += 1) === 1 ? payload : { stopTimes: [] }),
      });
      const departures = await scheduledDepartures({ id: '2051', routes: [] }, { now });
      fired.push(...departureCrossings(passages, departures, now / 1000));
    }
    restoreFetch();
    return fired.map(({ threshold }) => threshold);
  };
  assert.deepEqual(await thresholds(['20270105', '20270106'], [17.5, 1457.5], 20), once);
  assert.deepEqual(await thresholds(['20270105', '20270105'], [17.5, 47.5], 20), once);
  const loop = [['20270105', '20270105'], [17.5, 47.5], 50];
  assert.deepEqual(await thresholds(...loop), [...once, ...once]);
  // Without the scheduled time, the calls are told apart as well.
  const edit = ({ place }) => delete place.scheduledDeparture;
  assert.deepEqual(await thresholds(...loop, { edit }), [...once, ...once]);
  // A bus getting later and later keeps its passage.
  assert.deepEqual(await thresholds(['20270105'], [7.5], 12, { late: 20 }), [5, 3, 2, 1]);
  // Without a trip a bus cannot be followed.
  const noTrip = (entry) => delete entry.tripId;
  assert.deepEqual(await thresholds(...loop, { edit: noTrip }), []);
});

test('real time: one event per threshold for a wavering estimate, and per call of a loop', async (t) => {
  const gladys = createFakeGladys();
  /** Reads the stop every minute; `reads`: the [stop_sequence, minutes away] listed. */
  const poll = async (reads, ...trip) => {
    const tripId = trip.length > 0 ? trip[0] : 'T1';
    gladys.sceneEvents.length = 0;
    clearSceneMemory();
    for (const [minute, calls] of reads.entries()) {
      const now = NOW + minute * 60;
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
      stubFetch({
        [TRIP_UPDATES_PATH]: encodeFeed({
          timestamp: now,
          entities: [
            {
              tripUpdate: {
                trip: { tripId, routeId: '20' },
                stopTimeUpdates: calls.map(([stopSequence, minutes]) => ({
                  stopSequence,
                  stopId: '2051',
                  departure: { time: now + minutes * 60 },
                })),
              },
            },
          ],
        }),
      });
      clearPollSchedule();
      clearRealtimeCache();
      await pollDevice(gladys, { external_id: 'transit-stop:2051' }, config);
      restoreFetch();
    }
    return gladys.sceneEvents.map(({ data }) => `${data.threshold}:${data.minutes}`);
  };
  // The bus stands at a light: 6, 5, 6, 5, 4 minutes.
  assert.deepEqual(await poll([[[3, 6.5]], [[3, 5.5]], [[3, 6.1]], [[3, 5.2]], [[3, 4.5]]]), [
    '5:5',
  ]);
  // The loop comes back three minutes later: that call is announced as well, once on the
  // board (which shows a trip once).
  const loop = [0, 1, 2, 3, 4, 5].map((minute) =>
    [
      [3, 3.5 - minute],
      [20, 6.5 - minute],
    ].filter(([, minutes]) => minutes > 0),
  );
  assert.deepEqual(await poll(loop), ['2:2', '1:1', '1:1']);
  // Without a trip_id a bus cannot be followed.
  assert.deepEqual(await poll([[[3, 6.5]], [[3, 4.5]]], undefined), []);
});

/**
 * The board of a stop at `minute`, from the feed or from the timetable; `calls`:
 * [stop_sequence, planned minute, delay in minutes] of trip T0.
 */
const boardFrom = async (source, minute, calls, { delay = true } = {}) => {
  const now = NOW + minute * 60;
  const left = ([, planned, late]) => planned + late > minute;
  if (source === 'feed') {
    const stopTimes = calls.filter(left).map(([stopSequence, planned, late]) => ({
      stopId: '2051',
      routeId: '20',
      tripId: 'T0',
      stopSequence,
      departure: {
        time: NOW + (planned + late) * 60,
        delay: delay ? late * 60 : undefined,
      },
    }));
    return departuresFromFeed({ stopTimes }, { id: '2051', routes: [] }, now);
  }
  const payload = stopTimesPayload(
    NOW * 1000,
    calls.map(([, planned]) => ({ minutes: planned })),
  );
  for (const entry of payload.stopTimes) entry.tripId = payload.stopTimes[0].tripId;
  restoreFetch();
  let asked = 0;
  stubFetch({ '/v5/stoptimes': () => ((asked += 1) === 1 ? payload : { stopTimes: [] }) });
  return scheduledDepartures({ id: '2051', routes: [] }, { now: now * 1000 });
};

/** The thresholds fired, the source of each minute given by `sources`. */
const relayed = async (sources, calls, options) => {
  const passages = [];
  const fired = [];
  for (const [minute, source] of sources.entries()) {
    const board = await boardFrom(source, minute, calls, options);
    fired.push(...departureCrossings(passages, board, NOW + minute * 60));
  }
  return fired.map(({ threshold }) => threshold);
};

test('the timetable standing in for the real time, and back: each threshold fires once', async () => {
  const once = [15, 10, 5, 3, 2, 1];
  const alternate = (first, second, every) =>
    Array.from({ length: 60 }, (_, minute) => (minute % every === 0 ? second : first));
  for (const [first, second] of [
    ['feed', 'timetable'],
    ['timetable', 'feed'],
  ]) {
    for (const every of [2, 3, 7]) {
      const sources = alternate(first, second, every);
      const what = `${second} every ${every} min in ${first}`;
      assert.deepEqual(await relayed(sources, [[7, 17.5, 0]]), once, what);
      // Late, known by its planned time; or without its delay, by one close to it.
      const late = (await relayed(sources, [[7, 17.5, 25]])).sort((a, b) => b - a);
      assert.deepEqual(late, once, `${what}, late`);
      const close = await relayed(sources, [[7, 17.5, 1]], { delay: false });
      assert.deepEqual(
        close.sort((a, b) => b - a),
        once,
        `${what}, no delay`,
      );
    }
  }
});

test('the timetable standing in: the second call of a loop keeps its own thresholds', async () => {
  const once = [15, 10, 5, 3, 2, 1];
  // The feed shows the first call until it has left; the timetable takes over then.
  const sources = Array.from({ length: 60 }, (_, minute) => (minute < 18 ? 'feed' : 'timetable'));
  // The second call is seen from then on: 22 minutes ahead, or 8 (above 5 at least).
  for (const [second, thresholds] of [
    [40.5, once],
    [26.5, [5, 3, 2, 1]],
  ]) {
    const loop = [
      [1, 17.2, 0],
      [32, second, 0],
    ];
    assert.deepEqual(await relayed(sources, loop), [...once, ...thresholds]);
  }
  // Each call finds its own, the closest one, when both are known.
  const close = [
    [1, 17.5, 0],
    [9, 23.5, 0],
  ];
  const back = Array.from({ length: 60 }, (_, minute) => (minute < 2 ? 'timetable' : 'feed'));
  const fired = (await relayed(back, close)).sort((a, b) => b - a);
  assert.deepEqual(
    fired,
    [...once, ...once].sort((a, b) => b - a),
  );
});

test('a bus coming from the other source is the closest call of its own trip', () => {
  /** A departure of `tripId`, planned and due in `minutes`. */
  const from = (source, tripId, minutes) => ({
    ...bus(`${tripId}|${source}${minutes}`, minutes),
    tripId,
    planned: NOW + minutes * 60,
    timetable: source === 'timetable',
  });
  const thresholds = (first, second, third) => {
    const passages = [];
    departureCrossings(passages, first, NOW);
    departureCrossings(passages, second, NOW);
    return departureCrossings(passages, third, NOW).map(({ threshold }) => threshold);
  };
  // The first call has fired its 5; the second one, two minutes later, has not.
  const both = [from('timetable', 'A', 6), from('timetable', 'A', 8)];
  const [first] = both;
  const crossed = [{ ...first, minutes: 5 }];
  for (const [bus, fired] of [
    [from('feed', 'A', 8), [5]],
    [from('feed', 'A', 6), []],
    // Another trip at the same time was never seen above 5.
    [from('feed', 'B', 8), []],
  ]) {
    assert.deepEqual(thresholds(both, crossed, [{ ...bus, minutes: 5 }]), fired, bus.passage);
  }
});

test('the memory of a stop not read any more goes after its last passage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 });
  const gladys = createFakeGladys();
  const read = (key) =>
    publishSceneEvents(gladys, { key, type: 'transit-stop', deviceExternalId: () => key }, key, [
      { ...bus('A', 6), time: Math.floor(Date.now() / 1000) + 360 },
    ]);
  await read('removed');
  await read('kept');
  assert.equal(sceneMemorySize(), 2);
  t.mock.timers.setTime((NOW + 11 * 3600) * 1000);
  await read('kept');
  assert.equal(sceneMemorySize(), 2);
  t.mock.timers.setTime((NOW + 13 * 3600) * 1000);
  await read('kept');
  assert.equal(sceneMemorySize(), 1);
});

test('a bus is not announced again after an outage or a configuration change', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 });
  const gladys = createFakeGladys();
  const blueprint = { key: 'stop', type: 'transit-stop', deviceExternalId: () => 'stop' };
  const read = (minutes) => publishSceneEvents(gladys, blueprint, 'Stop', [bus('A', minutes)]);
  const thresholds = () => gladys.sceneEvents.map(({ data }) => data.threshold);
  await read(6);
  await read(4);
  assert.deepEqual(thresholds(), ['5']);
  for (const forget of [() => forgetSceneReading('stop'), forgetSceneReadings]) {
    forget();
    // Nothing to compare the first reading with.
    await read(2);
    await read(6);
    await read(4);
    assert.deepEqual(thresholds(), ['5']);
  }
  // The thresholds not fired yet still do.
  await read(2);
  assert.deepEqual(thresholds(), ['5', '2', '3']);
});

test('a bike station fires from its second read on', async () => {
  const gladys = createFakeGladys();
  const blueprint = { type: BIKE_TYPE, key: 'bikes:1', deviceExternalId: () => 'bikes:1' };
  const read = (reading) => publishSceneEvents(gladys, blueprint, 'Station', reading, 'en');
  await read({ absent: true });
  assert.deepEqual(gladys.sceneEvents, []);
  await read({ bikes: 1, installed: true });
  await read({ bikes: 0, installed: true });
  assert.deepEqual(
    gladys.sceneEvents.map(({ data }) => data.event),
    ['back_in_service', 'no_bike'],
  );
  // After an outage the first read has nothing to be compared with.
  forgetSceneReading('bikes:1');
  await read({ bikes: 3, installed: true });
  assert.equal(gladys.sceneEvents.length, 2);
});

test('scene action get_next_departures reads now and filters by route', async () => {
  const now = Math.floor(Date.now() / 1000);
  stubFetch({
    [TRIP_UPDATES_PATH]: encodeFeed({
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'A', routeId: '7' },
            stopTimeUpdates: [{ stopId: '2051', departure: { time: now + 90 } }],
          },
        },
        {
          tripUpdate: {
            trip: { tripId: 'B', routeId: '20' },
            stopTimeUpdates: [{ stopId: '2051', departure: { time: now + 400 } }],
          },
        },
      ],
    }),
  });
  const outputs = await SCENE_ACTIONS.get_next_departures(createFakeGladys(), {
    // "020" reads as the 20.
    fields: { stop: 'transit-stop:2051', route: '020' },
    config,
  });
  assert.deepEqual(outputs, {
    route: '20',
    minutes: 6,
    following_minutes: null,
    summary: '20 6 min',
    count: 1,
  });
});

test('the line trigger fires on the second poll, never on the first', async () => {
  const gladys = createFakeGladys();
  stubFetch({ [ALERTS_PATH]: alertsFeed([]) });
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);
  assert.deepEqual(gladys.sceneEvents, []);

  restoreFetch();
  stubFetch({ [ALERTS_PATH]: alertsFeed([lineAlert('rapibus-200', 'No service downtown.')]) });
  clearPollSchedule();
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);
  assert.equal(gladys.sceneEvents.length, 1);
  assert.equal(gladys.sceneEvents[0].key, SCENE_TRIGGERS.LINE_STATUS_CHANGED);
  assert.deepEqual(gladys.sceneEvents[0].data, {
    line: 'rapibus-200',
    line_name: 'Rapibus 200',
    event: 'disrupted',
    message: 'No service downtown.',
  });
});

test('scene action get_line_status', async () => {
  stubFetch({ [ALERTS_PATH]: alertsFeed([lineAlert('rapibus-100')]) });
  const outputs = await SCENE_ACTIONS.get_line_status(createFakeGladys(), {
    fields: { line: 'rapibus-100' },
    config,
  });
  assert.equal(outputs.line_name, 'Rapibus 100');
  assert.equal(outputs.status, 'disrupted');
  assert.equal(outputs.status_label, 'Perturbé');
  assert.equal(outputs.normal, false);

  await assert.rejects(
    SCENE_ACTIONS.get_line_status(createFakeGladys(), {
      fields: { line: 'rapibus-100' },
      config: keyedConfig({ watch_lines: false }),
    }),
    /lines are not watched/,
  );
});
