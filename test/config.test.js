// -----------------------------------------------------------------------------
// Configuration: defaults, type coercion, watch-list mini-syntax.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  departuresSource,
  linesEnabled,
  estimatedDailyRequests,
  gladysPollFrequency,
  hasApiKey,
  hasRealtime,
  normalizeConfig,
  parseSimpleEntry,
  parseStopEntry,
  stopPlatformId,
} from '../src/config.js';
import { keyedConfig } from './helpers/keys.js';

test('an empty configuration gets the defaults and watches the lines only', () => {
  const config = normalizeConfig();
  assert.equal(config.departures_poll_frequency, DEFAULT_CONFIG.departures_poll_frequency);
  assert.equal(config.language, 'fr');
  // Gatineau has no docked bike share with an open feed.
  assert.deepEqual(config.watched, { stops: [], bikeStations: [], lines: true });
  assert.equal(hasApiKey(config), false);
  // Without the STO keys: the Transitous timetable, no line status.
  assert.equal(hasRealtime(config), false);
  assert.equal(departuresSource(config), 'schedule');
  assert.equal(linesEnabled(config), false);
  assert.equal(config.nearby_stops, 3);
  assert.equal(config.nearby_bike_stations, 0);
});

test('the stop syntax: code, route filter, custom name', () => {
  assert.deepEqual(parseStopEntry('0513'), { id: '0513', routes: [], name: null });
  assert.deepEqual(parseStopEntry(' 2573 @ 0100 | rapibus 100 : Bus to work '), {
    id: '2573',
    // "0100" is the 100: leading zeros are dropped.
    routes: ['100', 'RAPIBUS 100'],
    name: 'Bus to work',
  });
  // The name may hold an '@': the name is cut first.
  assert.deepEqual(parseStopEntry('2573:Me@home'), {
    id: '2573',
    routes: [],
    name: 'Me@home',
  });
  assert.equal(parseStopEntry('@24'), null);
  assert.deepEqual(parseSimpleEntry('42:Home'), { id: '42', name: 'Home' });
  assert.equal(parseSimpleEntry(' :x'), null);
});

test('lists accept commas, semicolons and new lines, and drop duplicates', () => {
  const config = normalizeConfig({
    stops: '2051;2573@100\n2051, 2573@400',
    bike_stations: '1, 2',
  });
  assert.deepEqual(config.watched.stops.map(stopPlatformId), ['2051', '2573@100', '2573@400']);
  // No docked bike share in Gatineau: the field is ignored.
  assert.deepEqual(config.watched.bikeStations, []);
});

test('numbers, booleans and the language are coerced and bounded', () => {
  const config = normalizeConfig({
    departures_poll_frequency: '5',
    lines_poll_frequency: 'abc',
    bike_poll_frequency: 99999,
    max_departures: '9',
    watch_lines: 'false',
    language: 'de',
    api_key: '  key  ',
    api_secret: 'line\nbreak',
  });
  assert.equal(config.departures_poll_frequency, 30);
  assert.equal(config.lines_poll_frequency, DEFAULT_CONFIG.lines_poll_frequency);
  assert.equal(config.bike_poll_frequency, 3600);
  assert.equal(config.max_departures, 5);
  assert.equal(config.watched.lines, false);
  assert.equal(config.language, 'fr');
  assert.equal(config.api_key, 'key');
  // A key holding a line break would end in a URL: dropped.
  assert.equal(config.api_secret, '');
  assert.equal(hasApiKey(config), false);
});

test('poll frequencies map onto the values the Gladys scheduler accepts', () => {
  assert.equal(gladysPollFrequency(30), 30_000);
  assert.equal(gladysPollFrequency(60), 60_000);
  assert.equal(gladysPollFrequency(300), 60_000);
});

test('the daily request estimate counts only what the keys pay for', () => {
  assert.equal(estimatedDailyRequests(normalizeConfig({ stops: '1, 2, 3' })), 0);
  // The public key alone is not enough: the private key signs each request.
  assert.equal(estimatedDailyRequests(normalizeConfig({ api_key: 'k', stops: '1' })), 0);
  // One read of the trip file a minute, one of the alerts every 2 minutes.
  assert.equal(estimatedDailyRequests(keyedConfig({ stops: '1, 2, 3' })), 1440 + 720);
});

test('the departures source: the STO real time with both keys, else Transitous', () => {
  assert.equal(departuresSource(keyedConfig({ schedule_without_key: false })), 'realtime');
  assert.equal(departuresSource(normalizeConfig({ schedule_without_key: false })), 'none');
  assert.equal(departuresSource(normalizeConfig({ api_key: 'k' })), 'schedule');
  assert.equal(linesEnabled(keyedConfig({ watch_lines: false })), false);
  assert.equal(linesEnabled(keyedConfig()), true);
});

test('the suggestion counts are bounded, 0 turning them off', () => {
  const config = normalizeConfig({ nearby_stops: '0', nearby_bike_stations: 99 });
  assert.equal(config.nearby_stops, 0);
  // No bike share: nothing to suggest, whatever the field says.
  assert.equal(config.nearby_bike_stations, 0);
  assert.equal(normalizeConfig({ nearby_stops: 'x' }).nearby_stops, 3);
});
