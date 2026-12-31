// -----------------------------------------------------------------------------
// The waits people read: minutes, then hours, then days. The values of the
// device and the numbers of the scenes stay in minutes.
// -----------------------------------------------------------------------------

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { formatSummary, formatWait, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { departuresContent } from '../src/widgets/index.js';

const DEVICE = 'transit-stop:2051';

afterEach(() => restoreFetch());

test('a wait reads in minutes up to 2 h, in hours up to 48 h, then in days', () => {
  for (const [minutes, en, fr] of [
    [0, '0 min', '0 min'],
    [120, '120 min', '120 min'],
    [121, '2 h', '2 h'],
    [179, '2 h', '2 h'],
    [180, '3 h', '3 h'],
    [2879, '47 h', '47 h'],
    [2880, '2 d', '2 j'],
    [5200, '3 d', '3 j'],
  ]) {
    assert.deepEqual([formatWait(minutes, 'en'), formatWait(minutes, 'fr')], [en, fr]);
  }
  const departures = [
    { route: '7', minutes: 125, realtime: true },
    { route: '8', minutes: 5200, realtime: false },
  ];
  assert.equal(formatSummary(departures, 'fr'), '7 2 h · 8 ~3 j');
  assert.equal(formatSummary(departures, 'en'), '7 2 h · 8 ~3 d');
});

test('the card of a stop: the tile and the lines', () => {
  const card = (...waits) => {
    const departures = waits.map((minutes, index) => ({
      route: '7',
      minutes,
      realtime: index === 0,
    }));
    const content = departuresContent('Stop', departures);
    assert.deepEqual(validateWidgetContent(content), []);
    const [tile] = content.components.filter(({ type }) => type === 'value');
    const [list] = content.components.filter(({ type }) => type === 'status');
    return [tile.value, tile.unit, ...list.items.map(({ value }) => value)];
  };
  const min = { en: 'min', fr: 'min' };
  const now = { en: 'Now', fr: 'À l’arrêt' };
  assert.deepEqual(card(0, 0), [0, min, now, { en: '~ Now', fr: '~ À l’arrêt' }]);
  assert.deepEqual(card(35, 430), [35, min, '35 min', '~7 h']);
  assert.deepEqual(card(5200, 5200), [
    3,
    { en: 'd', fr: 'j' },
    { en: '3 d', fr: '3 j' },
    { en: '~3 d', fr: '~3 j' },
  ]);
});

test('without a key, a bus in 7 h then in 3 days: texts in hours and days, numbers in minutes', async () => {
  // Half a minute more than the whole one: the test may take a while.
  const payload = stopTimesPayload(Date.now(), [{ minutes: 430.5 }, { minutes: 5200.5 }]);
  stubFetch({ '/v5/stoptimes': payload });
  const config = normalizeConfig({ stops: '2051', max_departures: 2, language: 'fr' });
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: DEVICE }, config);
  const published = Object.fromEntries(
    gladys.published.map(({ featureExternalId, state, text }) => [
      featureExternalId.slice(DEVICE.length + 1),
      state ?? text,
    ]),
  );
  assert.match(published.departures, /^\S+ ~7 h · \S+ ~3 j$/);
  assert.equal(published.departure_1, 430);
  assert.equal(published.departure_2, NO_DEPARTURE_MINUTES);

  const action = await SCENE_ACTIONS.get_next_departures(gladys, {
    fields: { stop: DEVICE },
    config: { ...config, language: 'en' },
  });
  assert.match(action.summary, /^\S+ ~7 h · \S+ ~3 d$/);
  assert.deepEqual([action.minutes, action.following_minutes, action.count], [430, 5200, 2]);
});
