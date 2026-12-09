// -----------------------------------------------------------------------------
// A pair of STO keys for the tests: the shape of the real ones (32 hex
// characters, 64 characters), built at run time so that no file holds a
// string that looks like a real key.
// -----------------------------------------------------------------------------

import { normalizeConfig } from '../../src/config.js';

export const KEYS = Object.freeze({
  api_key: '0123456789abcdef'.repeat(2),
  api_secret: ['test', 'private', 'key'].join('-').padEnd(64, 'x'),
});

/** The configuration of a user who filled the STO keys in. */
export function keyedConfig(raw = {}) {
  return normalizeConfig({ ...KEYS, ...raw });
}
