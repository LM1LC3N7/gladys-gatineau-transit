// -----------------------------------------------------------------------------
// The line status, from the STO GTFS-Realtime service alerts.
// -----------------------------------------------------------------------------

import { keyedConfig } from './helpers/keys.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAlert,
  fetchLineStatus,
  isActive,
  LINE_STATUS,
  parseAlerts,
  pickText,
} from '../src/api/lines.js';
import { clearRealtimeCache, FEED_REBUILD_MS } from '../src/api/realtime.js';
import { decodeAlerts } from '../src/api/gtfsRealtime.js';
import { alertsFeed, lineAlert, routeOf } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { NETWORK } from '../src/network.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;
const ALERTS = 'file=alert';

const statuses = (status) => Object.fromEntries(status.lines.map((line) => [line.id, line.status]));
const read = (alerts, language = 'en') =>
  parseAlerts(decodeAlerts(alertsFeed(alerts)), { language, now: NOW_MS });

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

test('no alert: every line runs normally', () => {
  const status = read([]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL && !line.message));
  assert.deepEqual(
    status.lines.map((line) => line.id),
    ['rapibus-100', 'rapibus-200', 'rapibus-400', 'rapibus-800'],
  );
});

test('a line alert disrupts its line only, with its message', () => {
  const status = read([lineAlert('rapibus-100')], 'fr');
  assert.equal(statuses(status)['rapibus-100'], LINE_STATUS.DISRUPTED);
  assert.equal(statuses(status)['rapibus-200'], LINE_STATUS.NORMAL);
  // No French text: the English one rather than nothing.
  assert.equal(status.lines[0].message, 'Rapibus 100: no train service between two stations.');
});

test('station, accessibility and future alerts leave the line running', () => {
  const status = read([
    // An elevator: an accessibility issue.
    lineAlert('rapibus-200', 'Elevator out of service at Station Montcalm', { effect: 11 }),
    // A platform closed at a station of the line.
    lineAlert('rapibus-800', 'Platform closed', {
      effect: 9,
      informedEntities: [{ routeId: routeOf('rapibus-800'), stopId: '2573' }],
    }),
    // Next weekend's closure, announced today.
    lineAlert('rapibus-100', 'Weekend closure', {
      activePeriods: [{ start: NOW + 86_400 * 5, end: NOW + 86_400 * 6 }],
    }),
  ]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('a detour is a notice, the worst status wins, messages of that status only', () => {
  const status = read([
    lineAlert('rapibus-800', 'Trains run on a modified schedule.', { effect: 6 }),
    lineAlert('rapibus-200', 'Shuttle buses replace trains.', { effect: 4 }),
    lineAlert('rapibus-200', 'No service between Terminus Freeman and Station Montcalm.'),
  ]);
  assert.equal(statuses(status)['rapibus-800'], LINE_STATUS.NOTICE);
  const metro = status.lines.find((line) => line.id === 'rapibus-200');
  assert.equal(metro.status, LINE_STATUS.DISRUPTED);
  assert.equal(metro.message, 'No service between Terminus Freeman and Station Montcalm.');
});

test('helpers: texts, periods, effects', () => {
  const texts = [
    { text: 'Hello', language: 'en-CA' },
    { text: 'Bonjour', language: 'fr' },
  ];
  assert.equal(pickText(texts, 'fr'), 'Bonjour');
  assert.equal(pickText(texts, 'en'), 'Hello');
  assert.equal(pickText([{ text: 'Only' }], 'fr'), 'Only');
  assert.equal(pickText(undefined, 'fr'), '');
  assert.equal(isActive({ activePeriods: [] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ start: NOW - 10 }] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ end: NOW - 10 }] }, NOW), false);
  assert.equal(classifyAlert({ effect: 3 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7, severity: 4 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7 }), LINE_STATUS.NOTICE);
});

test('the status is read from the open alerts feed, without a key', async () => {
  const calls = stubFetch({ [ALERTS]: alertsFeed([lineAlert('rapibus-100')]) });
  const status = await fetchLineStatus(keyedConfig(), { now: NOW_MS });
  assert.equal(statuses(status)['rapibus-100'], LINE_STATUS.DISRUPTED);
  assert.ok(calls[0].url.startsWith(`${NETWORK.realtime.alertsUrl}&hash=`));
  // STO refuses a strict protobuf Accept header (HTTP 406).
  assert.match(calls[0].headers.Accept, /\*\/\*/);
});

test('the alerts are never read again under 30 s, the test button included', async () => {
  const calls = stubFetch({ [ALERTS]: alertsFeed([]) });
  const config = keyedConfig();
  await fetchLineStatus(config, { mono: 1_000 });
  await fetchLineStatus(config, { mono: 1_000 + FEED_REBUILD_MS - 1 });
  assert.equal(calls.length, 1);
  await fetchLineStatus(config, { mono: 1_000 + FEED_REBUILD_MS });
  assert.equal(calls.length, 2);
});
