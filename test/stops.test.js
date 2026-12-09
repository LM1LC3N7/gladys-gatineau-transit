// -----------------------------------------------------------------------------
// The stop table (gtfs/) and the script that generates it.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  fold,
  normalizeRoute,
  routeLabel,
  searchStops,
  stopByCode,
  stopsNear,
} from '../src/api/stops.js';
import {
  buildRoutes,
  buildStops,
  parseCsv,
  routeLabel as gtfsRouteLabel,
  zipEntries,
} from '../scripts/update-stops.mjs';
import { tidyName } from '../src/network.js';

test('a stop code gives its name, its position and its GTFS stop_ids', () => {
  const stop = stopByCode('2051');
  assert.equal(stop.name, 'Terminus Freeman');
  assert.deepEqual(stop.ids, ['2051']);
  assert.deepEqual(stop.query, ['2051']);
  assert.equal(stop.scheduleOnly, false);
  // The STO has no station rows: each platform is a stop of its own.
  assert.equal(stopByCode('2573').name, 'Station Montcalm #3');
  assert.equal(stopByCode('00000'), null);
});

test('route ids become the labels riders use', () => {
  assert.equal(routeLabel('20'), '20');
  // The Rapibus routes are read by their number, as on the STO site.
  assert.equal(routeLabel('100'), '100');
  assert.equal(routeLabel('800'), '800');
  assert.equal(routeLabel('nope'), null);
  assert.equal(normalizeRoute(' 020 '), '20');
  assert.equal(normalizeRoute('0'), '0');
  assert.equal(normalizeRoute('rapibus 100'), 'RAPIBUS 100');
});

test('the stops near a point come closest first, within the radius', () => {
  const near = stopsNear({ lat: 45.473557, lon: -75.740963 }, 150);
  assert.ok(near.length > 0);
  assert.ok(near.every((stop) => stop.distance <= 150));
  assert.deepEqual(
    near.map((stop) => stop.distance),
    [...near.map((stop) => stop.distance)].sort((a, b) => a - b),
  );
  assert.equal(near[0].code, '2051');
});

test('the search matches every word of the query, or the code itself', () => {
  assert.deepEqual(
    // Two stops of a crossing share a name, not a code.
    searchStops('freeman audet')
      .slice(0, 2)
      .map((stop) => stop.code)
      .sort(),
    ['2161', '2162'],
  );
  assert.equal(searchStops('2051')[0].code, '2051');
  assert.deepEqual(searchStops('   '), []);
  assert.equal(fold('Côte-des-Neiges'), 'cote des neiges');
});

test('the feed names read the way riders know them: streets capitalised, particles low', () => {
  assert.equal(tidyName('TERMINUS FREEMAN'), 'Terminus Freeman');
  assert.equal(tidyName('du CHEVAL-BLANC/des FAUVETTES'), 'du Cheval-Blanc/des Fauvettes');
  assert.equal(tidyName('du CHEVAL-BLANC/DE LA GALÉASSE'), 'du Cheval-Blanc/De la Galéasse');
  assert.equal(tidyName("chemin d'AYLMER/VANIER"), "chemin d'Aylmer/Vanier");
  assert.equal(tidyName('TACHÉ-UQO #2'), 'Taché-UQO #2');
  assert.equal(tidyName('JEAN-XXIII/des PINS'), 'Jean-XXIII/des Pins');
  assert.equal(tidyName('TERMINUS Parc-o-bus FREEMAN'), 'Terminus Parc-o-bus Freeman');
  assert.equal(tidyName(''), '');
  assert.equal(stopByCode('1001').name, 'Front/de la Terrasse-Eardley');
  assert.equal(
    gtfsRouteLabel({ route_id: '100', route_short_name: '100', route_long_name: 'RAPIBUS 100' }),
    '100',
  );
});

test('the CSV parser handles quotes, commas in fields and a byte order mark', () => {
  const rows = parseCsv('﻿stop_id,stop_name\r\n1,"Main St, ""North"""\n2,Plain\n');
  assert.deepEqual(rows, [
    { stop_id: '1', stop_name: 'Main St, "North"' },
    { stop_id: '2', stop_name: 'Plain' },
  ]);
});

test('the stop table groups the platforms of a station under its code', () => {
  const rows = parseCsv(
    [
      'stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station',
      'S,3009,RIDEAU,45.4262,-75.6917,1,',
      'A,3009,RIDEAU A,45.4261,-75.6916,0,S',
      'B,3009,RIDEAU B,45.4263,-75.6918,0,S',
      'E,,RIDEAU ENTRANCE,45.4263,-75.6918,2,S',
      'X,0513,WOODROFFE / STRANDHERD,45.27,-75.75,0,',
      'Y,0513,STRANDHERD / WOODROFFE,45.27,-75.75,0,',
      'Z,,NO CODE,45,-75,0,',
    ].join('\n'),
  );
  const stops = buildStops(rows, (row) => row.stop_name);
  assert.deepEqual(stops, [
    ['0513', 'WOODROFFE / STRANDHERD', 45.27, -75.75, ['X', 'Y'], ['X', 'Y']],
    ['3009', 'RIDEAU', 45.4262, -75.6917, ['S', 'A', 'B'], ['S']],
  ]);
  assert.equal(gtfsRouteLabel({ route_id: '1', route_short_name: '099' }), '99');
  // A network versioning its route_ids (ETS): the short name maps too.
  assert.deepEqual(
    buildRoutes([
      { route_id: '201-20786', route_short_name: '201' },
      { route_id: '201-20801', route_short_name: '201' },
      { route_id: '7', route_short_name: '7' },
    ]),
    { 7: '7', 201: '201', '201-20786': '201', '201-20801': '201' },
  );
  assert.equal(
    gtfsRouteLabel({ route_id: '2', route_short_name: '', route_long_name: 'Expo Line' }),
    'Expo Line',
  );
});

test('the ZIP reader finds a deflated file in an archive', () => {
  const name = Buffer.from('stops.txt');
  const content = Buffer.from('stop_id\n1\n');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  const entries = zipEntries(zip);
  assert.equal(entries.get('stops.txt')().toString(), 'stop_id\n1\n');
  assert.throws(() => zipEntries(Buffer.alloc(40)), /Not a ZIP/);
});
