// -----------------------------------------------------------------------------
// src/configLoader.js: getConfig() failing on `connected` is tried again,
// spaced and without end, and resumes once it answers.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG_RETRY_FIRST_MS,
  CONFIG_RETRY_MAX_MS,
  createConfigLoader,
} from '../src/configLoader.js';

/** Timers fired by hand, with the delay they were set for. */
function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    async fireAll() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, { fn }] of due) await fn();
    },
    delays: () => [...pending.values()].map((timer) => timer.ms),
  };
}

const quiet = { warn() {} };

test('a getConfig failure on connected is tried again, spaced, and resumes', async () => {
  const timers = manualTimers();
  const statuses = [];
  const configs = [];
  let failures = 3;
  const loader = createConfigLoader({
    getConfig: async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('timeout');
      }
      return { stops: '2051' };
    },
    onConfig: async (raw) => configs.push(raw),
    setStatus: async (message) => statuses.push(message),
    logger: quiet,
    timers,
  });
  await loader.connected();
  assert.deepEqual(timers.delays(), [CONFIG_RETRY_FIRST_MS]);
  assert.match(statuses[0].en, /next try in 5 s/);
  assert.match(statuses[0].fr, /prochain essai dans 5 s/);
  await timers.fireAll();
  assert.deepEqual(timers.delays(), [2 * CONFIG_RETRY_FIRST_MS]);
  await timers.fireAll();
  assert.deepEqual(timers.delays(), [4 * CONFIG_RETRY_FIRST_MS]);
  await timers.fireAll();
  assert.deepEqual(configs, [{ stops: '2051' }]);
  assert.equal(timers.pending.size, 0);
});

test('the spacing stops growing at 5 minutes, and a status failure does not stop the tries', async () => {
  const timers = manualTimers();
  const loader = createConfigLoader({
    getConfig: async () => {
      throw new Error('down');
    },
    onConfig: async () => assert.fail('no configuration'),
    setStatus: async () => {
      throw new Error('socket closed');
    },
    logger: quiet,
    timers,
  });
  await loader.connected();
  for (let i = 0; i < 12; i += 1) await timers.fireAll();
  assert.deepEqual(timers.delays(), [CONFIG_RETRY_MAX_MS]);
  loader.stop();
  assert.equal(timers.pending.size, 0);
});

test('a new connection or a disconnection drops the pending try', async () => {
  const timers = manualTimers();
  const configs = [];
  let fail = true;
  let release;
  const loader = createConfigLoader({
    getConfig: async () => {
      if (fail) throw new Error('busy');
      // The answer of an old connection comes after a new one started.
      await new Promise((resolve) => {
        release = resolve;
      });
      return { from: 'old' };
    },
    onConfig: async (raw) => configs.push(raw),
    setStatus: async () => {},
    logger: quiet,
    timers,
  });
  await loader.connected();
  assert.equal(timers.pending.size, 1);
  loader.stop();
  assert.equal(timers.pending.size, 0);

  fail = false;
  const old = loader.connected();
  loader.stop();
  release();
  await old;
  assert.deepEqual(configs, []);
});
