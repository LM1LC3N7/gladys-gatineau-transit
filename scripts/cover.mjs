// -----------------------------------------------------------------------------
// Generates cover.png (800×534, the store size): a dusk-violet gradient, a
// generic bus seen from the side at a stop pole, and a departures board whose
// rows carry a countdown bar. No logo and no STO colours: the STO terms of use
// grant no right to its marks without a written authorization and forbid
// implying sponsorship (an unofficial integration, see TODO.md "Decisions").
// Plain Node (zlib), no dependency. Run: npm run cover
// -----------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const WIDTH = 800;
const HEIGHT = 534;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * Math.min(1, Math.max(0, t))));

const DARK = [26, 20, 48];
const TEAL = [70, 44, 96];
const BUS = [236, 240, 244];
const WINDOW = [40, 64, 92];
const STRIPE = [230, 120, 90];
const WHEEL = [30, 34, 40];
const BOARD = [10, 18, 28];
const AMBER = [255, 186, 64];
const GREEN = [96, 210, 140];
const POLE = [170, 180, 190];

function roundedBox(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.max(Math.abs(x - cx) - halfW + radius, 0);
  const dy = Math.max(Math.abs(y - cy) - halfH + radius, 0);
  return Math.hypot(dx, dy) - radius;
}

function pixel(x, y) {
  let color = mix(DARK, TEAL, (x + y) / (WIDTH + HEIGHT));
  // The road.
  if (y > 420) color = mix(color, [8, 12, 18], 0.6);
  if (y > 446 && y < 452 && x % 60 < 34) color = [200, 200, 180];
  // The bus: body, windows, stripe, door, wheels.
  if (roundedBox(x, y, 250, 330, 210, 85, 26) < 0) {
    color = BUS;
    if (y > 268 && y < 318 && x > 60 && x < 440 && (x - 60) % 64 < 54) color = WINDOW;
    if (x > 430 && x < 456 && y > 262 && y < 318) color = WINDOW;
    if (y > 352 && y < 366) color = STRIPE;
    if (x > 372 && x < 410 && y > 268 && y < 408) color = mix(WINDOW, BUS, 0.25);
  }
  for (const cx of [120, 380]) {
    const d = Math.hypot(x - cx, y - 418);
    if (d < 32) color = WHEEL;
    if (d < 13) color = POLE;
  }
  // The stop pole and its sign.
  if (Math.abs(x - 520) < 4 && y > 170 && y < 440) color = POLE;
  if (roundedBox(x, y, 520, 170, 26, 26, 8) < 0) color = AMBER;
  // A small bus pictogram on the sign.
  if (roundedBox(x, y, 520, 166, 14, 11, 4) < 0) color = BOARD;
  if (roundedBox(x, y, 520, 162, 9, 4, 1) < 0) color = AMBER;
  if (Math.hypot(x - 512, y - 180) < 4 || Math.hypot(x - 528, y - 180) < 4) color = BOARD;
  // The departures board: four rows, a route block and a countdown bar.
  if (roundedBox(x, y, 670, 230, 100, 130, 14) < 0) {
    color = BOARD;
    for (let i = 0; i < 4; i += 1) {
      const cy = 140 + i * 60;
      if (roundedBox(x, y, 610, cy, 22, 16, 5) < 0) color = i === 0 ? GREEN : AMBER;
      const length = [70, 52, 36, 24][i];
      if (roundedBox(x, y, 650 + length / 2, cy, length / 2, 6, 6) < 0) {
        color = mix(i === 0 ? GREEN : AMBER, BOARD, 0.15);
      }
    }
  }
  return color;
}
const raw = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT);
for (let y = 0; y < HEIGHT; y += 1) {
  const row = y * (WIDTH * 3 + 1);
  raw[row] = 0;
  for (let x = 0; x < WIDTH; x += 1) {
    const [r, g, b] = pixel(x, y);
    raw.set([r, g, b], row + 1 + x * 3);
  }
}

const header = Buffer.alloc(13);
header.writeUInt32BE(WIDTH, 0);
header.writeUInt32BE(HEIGHT, 4);
header[8] = 8; // bit depth
header[9] = 2; // RGB
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(new URL('../cover.png', import.meta.url), png);
console.log(`cover.png: ${WIDTH}×${HEIGHT}, ${png.length} bytes`);
