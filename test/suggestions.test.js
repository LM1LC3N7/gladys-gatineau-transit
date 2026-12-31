// -----------------------------------------------------------------------------
// "Near my home": the stops and stations suggested from the house location,
// and the connection status that tells the user what to do next.
// -----------------------------------------------------------------------------

import { keyedConfig } from './helpers/keys.js';
import { getTripUpdates, REFUSED_KEYS_MESSAGE } from '../src/api/realtime.js';
import { setKeyGuardClock } from '../src/api/keyGuard.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import {
  clearSuggestions,
  getSuggestions,
  refreshSuggestions,
  suggestedStopLabel,
} from '../src/devices/suggestions.js';
import { buildDiscoveredDevices } from '../src/devices/index.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { describeStatus, inventory } from '../src/status.js';

function routes() {
  return {
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3.5 }, { minutes: 9.5 }]),
  };
}

beforeEach(() => {
  clearSuggestions();
  clearTransitousCache();
});
afterEach(() => restoreFetch());

test('the closest stops are suggested, named the way people know them', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = keyedConfig({ nearby_stops: 3, watch_lines: false });

  const found = await refreshSuggestions(gladys, config);

  assert.equal(found.status, 'ok');
  // The house is at Terminus Freeman: its bays come first, closest first.
  assert.deepEqual(
    found.stops.slice(0, 2).map((stop) => stop.id),
    ['2051', '2053'],
  );
  assert.equal(found.stops.length, 3);
  // No docked bike share in Gatineau.
  assert.deepEqual(found.bikeStations, []);

  // Without typing anything, the Discovery screen offers them.
  const names = buildDiscoveredDevices(gladys, config).map((device) => device.name);
  assert.match(names[0], /^STO – Terminus Freeman/);
  assert.ok(names.every((name) => name.startsWith('STO – ')));
});

test('no located house, no permission, nothing wanted: each has its own status', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = keyedConfig({});

  gladys.houses = [{ id: 'h', name: 'Home', latitude: null, longitude: null }];
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_location');

  gladys.houses = new Error('HTTP 403');
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_house');

  const off = keyedConfig({ nearby_stops: 0, nearby_bike_stations: 0 });
  assert.equal((await refreshSuggestions(gladys, off)).status, 'disabled');
});

test('a house far from the network gets nothing to suggest, without failing', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ id: 'h', name: 'Cottage', latitude: 51.18, longitude: -115.57 }];
  const found = await refreshSuggestions(gladys, keyedConfig({}));
  assert.equal(found.status, 'ok');
  assert.deepEqual(getSuggestions().stops, []);
});

test('a name the user typed is never prefixed', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = keyedConfig({ stops: '2051:My bus, 2573', nearby_stops: 0 });
  await refreshSuggestions(gladys, config);
  assert.deepEqual(
    buildDiscoveredDevices(gladys, config).map((device) => device.name),
    ['STO – Rapibus', 'My bus', 'STO – Station Montcalm #3'],
  );
});

test('a suggested label: the name, then the first routes and their direction', () => {
  assert.equal(suggestedStopLabel({ code: '1', name: 'Main St' }, null), 'Main St');
  assert.equal(suggestedStopLabel({ code: '1', name: '' }, null), '1');
  const busy = {
    name: 'Hub',
    routes: Array.from({ length: 12 }, (_, index) => ({
      route: String(index + 1),
      headsigns: ['Somewhere far away'],
    })),
  };
  const label = suggestedStopLabel({ code: '1', name: 'Hub' }, busy);
  assert.match(label, /^Hub \(1 → Somewhere far away, 2 → Somewhere far away, …\)$/);
});

test('status: nothing found asks to locate the house', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [];
  const nothing = keyedConfig({ watch_lines: false });
  await refreshSuggestions(gladys, nothing);
  const status = describeStatus(gladys, nothing);
  assert.equal(status.connected, false);
  assert.match(status.message.fr, /Paramètres → Maisons/);

  // The line device needs no house: it is offered, and the house still asked for.
  const lines = describeStatus(gladys, keyedConfig({}));
  assert.equal(lines.connected, true);
  assert.match(lines.message.en, /^Ready: the lines to add\..*Settings → Houses/);
});

test('status: devices waiting point to the Discovery tab, no key to ask for', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = keyedConfig({ nearby_stops: 2 });
  await refreshSuggestions(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.equal(
    status.message.fr,
    'Prêt : 2 arrêts et les lignes à ajouter. Ouvrez l’onglet « Découverte » de cette ' +
      'intégration et cliquez sur « Ajouter ».',
  );
});

test('status: once everything is added, what is watched, the requests and the STO statement', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = keyedConfig({ nearby_stops: 1 });
  await refreshSuggestions(gladys, config);
  gladys.devices = buildDiscoveredDevices(gladys, config);

  const status = describeStatus(gladys, config);
  assert.match(
    status.message.en,
    /^Connected\. Watching 1 stop and the lines \(about 2160 STO requests a day\)\. This service incorporates the open data provided by the Société de transport de l'Outaouais \(STO\)\. .* Last update: \d{4}-\d{2}-\d{2}\.$/,
  );
  assert.match(
    status.message.fr,
    /Le présent service intègre .* Dernière mise à jour : \d{4}-\d{2}-\d{2}\.$/,
  );
});

test('status: without keys and without the timetable, the keys are asked for', () => {
  const raw = { stops: '2051', schedule_without_key: false, nearby_stops: 0 };
  const none = describeStatus(createFakeGladys(), normalizeConfig(raw));
  assert.equal(none.connected, false);
  assert.match(none.message.en, /STO public key/);
  const keyed = describeStatus(createFakeGladys(), keyedConfig(raw));
  assert.equal(keyed.connected, true);
});

test('status: keys refused twice say so at once, and a new pair lifts it', async (t) => {
  stubFetch({ ...routes(), 'file=trip': { status: 401, body: 'Unauthorized' } });
  const config = keyedConfig({ stops: '2051', nearby_stops: 0 });
  // Two refusals a minute apart, on the clocks of the key guard too.
  const clock = { mono: 1_000, wall: Date.UTC(2026, 11, 9, 12) };
  setKeyGuardClock({ monotonic: () => clock.mono, now: () => clock.wall });
  t.after(() => setKeyGuardClock());
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(getTripUpdates(config, { fresh: true, mono: clock.mono }));
    clock.mono += 61_000;
    clock.wall += 61_000;
  }
  const status = describeStatus(createFakeGladys(), config);
  assert.equal(status.connected, false);
  assert.equal(status.message, REFUSED_KEYS_MESSAGE);
  const other = keyedConfig({ stops: '2051', nearby_stops: 0, api_key: 'f'.repeat(32) });
  assert.notEqual(describeStatus(createFakeGladys(), other).message, REFUSED_KEYS_MESSAGE);
});

test('inventory', () => {
  assert.deepEqual(inventory({ stops: 3, stations: 0, lines: false }), {
    en: '3 stops',
    fr: '3 arrêts',
  });
  assert.deepEqual(inventory({ stops: 1, stations: 0, lines: true }), {
    en: '1 stop and the lines',
    fr: '1 arrêt et les lignes',
  });
});
