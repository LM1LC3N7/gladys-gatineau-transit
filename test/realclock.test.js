// -----------------------------------------------------------------------------
// Real clock: the poll schedule lets a read through once per interval, never
// faster, whatever the number of ticks the core sends (measured on the real
// monotonic clock, intervals scaled down, wide margins).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearPollSchedule, dueForRead } from '../src/devices/pollSchedule.js';

test('ticks every 10 ms, an interval of 200 ms: reads 200 ms apart, never closer', async (t) => {
  clearPollSchedule();
  t.after(() => clearPollSchedule());
  // The clock is read on both sides of each decision: a pause of the process between
  // the two (a busy machine) must not pass for an early or a skipped read.
  const reads = [];
  let longestTick = 0;
  let previousTick = performance.now();
  const deadline = performance.now() + 5_000;
  // Bounded: stops at 6 reads or 5 s, whichever comes first.
  while (reads.length < 6 && performance.now() < deadline) {
    const before = performance.now();
    const due = dueForRead('stop:2051', 200);
    const after = performance.now();
    if (due) reads.push({ before, after });
    longestTick = Math.max(longestTick, after - previousTick);
    previousTick = before;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reads.length, 6, `only ${reads.length} reads in 5 s`);
  for (const [i, { before, after }] of reads.slice(1).entries()) {
    const last = reads[i];
    // 0.9 of the interval is the tolerance of the schedule: never earlier, and at
    // the first tick after it.
    assert.ok(after - last.before >= 180, `gap ${Math.round(after - last.before)} ms`);
    assert.ok(
      before - last.after <= 180 + longestTick,
      `gap ${Math.round(before - last.after)} ms`,
    );
  }
});
