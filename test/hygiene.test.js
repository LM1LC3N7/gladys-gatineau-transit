// -----------------------------------------------------------------------------
// The texts of the repository and the versions: what the store and the users
// read must be clean UTF-8, never claim an encryption, and the four version
// fields must agree without being written into a test or the code.
// -----------------------------------------------------------------------------

import { keyedConfig } from './helpers/keys.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { buildDiscoveredDevices } from '../src/devices/index.js';
import { USER_AGENT } from '../src/api/http.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', 'gtfs']);
const TEXT = /\.(js|mjs|json|md|yml|yaml)$|^(Dockerfile|LICENSE|\.\w+ignore)$/;

function textFiles(dir = ROOT) {
  const files = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...textFiles(path));
    else if (TEXT.test(name)) files.push(path);
  }
  return files;
}

// Built from strings: the characters stay out of the source, and out of the
// lint rules about them.
const MOJIBAKE = new RegExp('\u00c3[\u0080-\u00bf]|\u00e2\u20ac|\u00c2[\u00a0-\u00bf]|\ufffd');
const CONTROL_CODES = [...Array(32).keys(), 127].filter((code) => ![9, 10, 13].includes(code));
const hasControl = (text) => [...text].some((char) => CONTROL_CODES.includes(char.charCodeAt(0)));

const manifest = JSON.parse(readFileSync(join(ROOT, 'gladys-assistant-integration.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));

test('every text file is UTF-8 without BOM, mojibake nor control bytes', () => {
  const files = textFiles();
  assert.ok(files.length > 20);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const file of files) {
    const name = relative(ROOT, file);
    const bytes = readFileSync(file);
    const text = decoder.decode(bytes);
    assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), `${name}: BOM`);
    assert.doesNotMatch(text, MOJIBAKE, `${name}: mojibake`);
    assert.ok(!hasControl(text), `${name}: control byte`);
  }
});

test('no text claims an encryption the integration does not do', () => {
  const pattern = /\bchiffr|\bencrypt|\bcrypté/i;
  for (const file of textFiles()) {
    const name = relative(ROOT, file);
    if (name === 'LICENSE' || name.startsWith('test/')) continue;
    assert.doesNotMatch(readFileSync(file, 'utf8'), pattern, name);
  }
});

test('the four versions agree, as semver, and are read rather than written', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(manifest.docker_image, `ghcr.io/lm1lc3n7/${pkg.name}:${pkg.version}`);
  // The User-Agent follows package.json, never a version written in src/.
  assert.equal(USER_AGENT, `${pkg.name}/${pkg.version} (+https://github.com/LM1LC3N7/${pkg.name})`);
  for (const file of textFiles(join(ROOT, 'src'))) {
    assert.ok(!readFileSync(file, 'utf8').includes(`'${pkg.version}'`), relative(ROOT, file));
  }
});

test('the manifest: name of 30 characters at most, no secret default, no gladys_ key', () => {
  assert.ok(manifest.name.length <= 30, manifest.name);
  assert.match(manifest.gladys_version, /^>=5\.3\.\d+$/);
  for (const field of manifest.config_schema) {
    assert.ok(!field.key.startsWith('gladys_'), field.key);
    if (field.secret || field.type === 'password' || field.type === 'secret') {
      assert.equal(field.default, undefined, `${field.key} has a default`);
    }
  }
});

test('every published supported_options follows the core rules', () => {
  const require = createRequire(import.meta.url);
  let normalize = null;
  try {
    normalize = require(
      join(process.env.HOME ?? '', 'code/Gladys/server/utils/normalizeSupportedOptions.js'),
    );
  } catch {
    // The core clone is not there (CI): the rules below stand alone.
  }
  const gladys = createFakeGladys();
  const config = keyedConfig({ stops: '2051, 2573@100', language: 'en' });
  for (const device of buildDiscoveredDevices(gladys, config)) {
    for (const feature of device.features) {
      const options = feature.supported_options;
      if (options === undefined) continue;
      assert.ok(Array.isArray(options), feature.external_id);
      const values = new Set();
      for (const option of options) {
        assert.deepEqual(Object.keys(option).sort(), ['label', 'value']);
        assert.equal(typeof option.label, 'string');
        assert.equal(option.label, option.label.trim());
        assert.ok(option.label.length > 0);
        assert.ok(Number.isInteger(option.value) || typeof option.value === 'string');
        assert.ok(!values.has(String(option.value)));
        values.add(String(option.value));
      }
      if (typeof normalize?.normalizeSupportedOptions === 'function') {
        normalize.normalizeSupportedOptions(options, feature);
      }
    }
  }
});
