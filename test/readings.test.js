// -----------------------------------------------------------------------------
// The readings shared between the poll and the widgets age on the monotonic
// clock: a wall clock set back (NTP) must not freeze a departure board.
// -----------------------------------------------------------------------------

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { clearReadings, recordReading, sharedReading } from '../src/devices/readings.js';

beforeEach(() => clearReadings());

const blueprintOf = (reads) => ({
  key: 'stop:5032',
  read: async () => {
    reads.push(1);
    return `fresh${reads.length}`;
  },
});

test('a reading younger than the limit is shared, an older one is read again', async () => {
  const reads = [];
  recordReading('stop:5032', 'old', 1000);
  assert.equal(
    await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 60_000, now: 30_000 }),
    'old',
  );
  assert.equal(reads.length, 0);
  assert.equal(
    await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 60_000, now: 61_000 }),
    'fresh1',
  );
});

test('a time before the recorded one is stale, never fresh', async () => {
  const reads = [];
  recordReading('stop:5032', 'old', 3_600_000);
  const value = await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 60_000, now: 1_000 });
  assert.equal(value, 'fresh1');
  assert.equal(reads.length, 1);
});

test('a wall clock set back an hour does not freeze the reading', async (t) => {
  const reads = [];
  let wall = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => wall);
  recordReading('stop:5032', 'old');
  wall -= 3_600_000;
  // Real monotonic time: the reading is a few ms old, shared as it should.
  assert.equal(await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 60_000 }), 'old');
  // The wall clock far ahead does not age it either.
  wall += 10 * 3_600_000;
  assert.equal(await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 60_000 }), 'old');
  assert.equal(reads.length, 0);
  // And a short limit still ages it, on the monotonic clock.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await sharedReading(blueprintOf(reads), {}, { maxAgeMs: 10 }), 'fresh1');
});
