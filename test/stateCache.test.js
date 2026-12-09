// -----------------------------------------------------------------------------
// The de-duplication of published states ages on the monotonic clock: a wall
// clock set back (NTP) must not stop the periodic republication.
// -----------------------------------------------------------------------------

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { changedStates, clearStateCache } from '../src/devices/stateCache.js';

beforeEach(() => clearStateCache());

const state = (value) => [{ device_feature_external_id: 'sto-stop:5032:next', state: value }];

test('an unchanged value is held back, then republished after 15 minutes', () => {
  assert.equal(changedStates(state(3), 1000).length, 1);
  assert.equal(changedStates(state(3), 1000 + 60_000).length, 0);
  assert.equal(changedStates(state(4), 1000 + 61_000).length, 1);
  assert.equal(changedStates(state(4), 1000 + 61_000 + 15 * 60_000 - 1).length, 0);
  assert.equal(changedStates(state(4), 1000 + 61_000 + 15 * 60_000).length, 1);
});

test('a time before the recorded one is stale: the value is republished', () => {
  changedStates(state(3), 3_600_000);
  assert.equal(changedStates(state(3), 1_000).length, 1);
});

test('a wall clock set back an hour does not hold a value back', async (t) => {
  let wall = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => wall);
  assert.equal(changedStates(state(3)).length, 1);
  // The wall clock far ahead does not republish either.
  wall += 3_600_000;
  assert.equal(changedStates(state(3)).length, 0);
  wall -= 2 * 3_600_000;
  assert.equal(changedStates(state(3)).length, 0);
});
