// -----------------------------------------------------------------------------
// Regenerate gtfs/stops.json and gtfs/routes.json from the operator's static
// GTFS (`npm run update-stops`).
//
// Why a table shipped with the image rather than a lookup at run time: the
// number riders know is the stop CODE written on the sign ("Stop #50040"),
// while every feed — the real-time one, Transitous — speaks GTFS stop_id, an
// internal number. Nothing keyless answers "which stop_id is code 50040", and
// the static GTFS is a 16 to 70 MB archive: too much to download in a 256 MB
// container to read a 2 MB file out of it. The table also makes the stop
// search and the "near my home" suggestions instant and free of any request.
//
// Stop ids and codes are stable across the operator's schedule changes; run
// this script before a release when the operator adds stops (a code missing
// from the table is reported to the user as unknown). The keys of the table in
// place are kept (`keepKeys`): they are in the devices of the users.
// `npm run update-stops -- <file.zip>` reads an archive already downloaded.
//
// No dependency: the archive is read with a minimal ZIP reader (central
// directory + raw inflate, both in node:zlib's reach) and a CSV parser that
// handles the quoted fields of GTFS.
// -----------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { NETWORK } from '../src/network.js';
import { USER_AGENT } from '../src/api/http.js';
import { distanceMeters, fold } from '../src/api/stops.js';

/**
 * The files of a ZIP archive, by name, read on demand.
 * @param {Buffer} zip
 * @returns {Map<string, () => Buffer>}
 */
export function zipEntries(zip) {
  // The End Of Central Directory record closes the archive; a comment (up to
  // 64 KB) may follow it, hence the backward scan.
  let eocd = -1;
  for (let pos = zip.length - 22; pos >= Math.max(0, zip.length - 22 - 65_535); pos -= 1) {
    if (zip.readUInt32LE(pos) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a ZIP archive (no end of central directory)');
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(pos) !== 0x02014b50) throw new Error('Corrupt central directory');
    const method = zip.readUInt16LE(pos + 10);
    const compressedSize = zip.readUInt32LE(pos + 20);
    const nameLength = zip.readUInt16LE(pos + 28);
    const extraLength = zip.readUInt16LE(pos + 30);
    const commentLength = zip.readUInt16LE(pos + 32);
    const localOffset = zip.readUInt32LE(pos + 42);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    entries.set(name, () => {
      const dataStart =
        localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`${name}: unsupported ZIP compression method ${method}`);
    });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Rows of a CSV file as objects keyed by the header. Handles quoted fields,
 * doubled quotes and a UTF-8 byte order mark.
 * @param {string} text
 * @returns {Record<string, string>[]}
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((value) => value !== '')) rows.push(row);
  const [header = [], ...data] = rows;
  const keys = header.map((key) => key.trim());
  return data.map((values) =>
    Object.fromEntries(keys.map((key, index) => [key, (values[index] ?? '').trim()])),
  );
}

/**
 * The route label riders use: the short name without its leading zeros
 * (TransLink publishes "099" for the 99), else the long name ("Canada Line").
 * @param {Record<string, string>} route
 */
export function routeLabel(route) {
  // A network may name some routes its own way (YRT: "Viva Blue").
  const own = NETWORK.gtfs.routeLabel?.(route);
  if (own) return own;
  const short = (route.route_short_name ?? '').replace(/^0+(?=.)/, '');
  return short || route.route_long_name || route.route_id;
}

/**
 * The stop table: one entry per stop code.
 *
 * A code may cover several GTFS stops: the platforms of a station share the
 * station's code at OC Transpo, and a station row (location_type 1) stands
 * for its platforms. `ids` lists every stop_id the real-time feed may use for
 * the code; `query` the ids to ask Transitous (the station when there is
 * one: Transitous answers for a station with the departures of its platforms).
 *
 * A 7th element, 1, marks a code whose every stop_id is in `scheduleOnly`:
 * the real-time feed leaves it out, its departures are the timetable.
 *
 * @param {Record<string, string>[]} rows of stops.txt
 * @param {(row: Record<string, string>) => string} stopName
 * @param {Set<string>} [scheduleOnly] stop_ids the real-time feed leaves out
 * @returns {([string, string, number, number, string[], string[]] |
 *   [string, string, number, number, string[], string[], 1])[]}
 *   [code, name, lat, lon, ids, query, scheduleOnly?]
 */
export function buildStops(rows, stopName, scheduleOnly = new Set()) {
  const byCode = new Map();
  const children = new Map();
  for (const row of rows) {
    // A station stands for its platforms (location_type 0), not for its
    // entrances (2): only a platform has departures.
    if (row.parent_station && ['', '0'].includes(row.location_type ?? '')) {
      const list = children.get(row.parent_station) ?? [];
      list.push(row.stop_id);
      children.set(row.parent_station, list);
    }
    // Entrances, generic nodes and boarding areas have no departures.
    if (!row.stop_code || !['', '0', '1'].includes(row.location_type ?? '')) continue;
    const list = byCode.get(row.stop_code) ?? [];
    list.push(row);
    byCode.set(row.stop_code, list);
  }
  const stops = [];
  for (const [code, group] of byCode) {
    const station = group.find((row) => row.location_type === '1');
    const main = station ?? group[0];
    const ids = new Set(group.map((row) => row.stop_id));
    if (station) {
      for (const child of children.get(station.stop_id) ?? []) ids.add(child);
    }
    const parents = new Set(group.map((row) => row.parent_station || row.stop_id));
    const query = station
      ? [station.stop_id]
      : parents.size === 1 && group.length > 1
        ? [...parents]
        : group.map((row) => row.stop_id);
    const entry = [
      code,
      stopName(main),
      Number(Number(main.stop_lat).toFixed(6)),
      Number(Number(main.stop_lon).toFixed(6)),
      [...ids],
      query,
    ];
    if ([...ids].every((id) => scheduleOnly.has(id))) entry.push(1);
    stops.push(entry);
  }
  return stops.sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
}

/**
 * The route table: route_id → label, plus the short name → label when no
 * route_id takes it. Calgary Transit versions its route_ids ("201-20786",
 * "201-20801" are the Red Line of two service periods) while its real-time
 * feeds name the route by its short name ("201").
 * A route of the table that the GTFS has no more keeps its label: the real time may
 * run ahead of the GTFS, or behind it.
 * @param {Record<string, string>[]} rows routes.txt
 * @param {Record<string, string>} [known] the table in place
 * @returns {Record<string, string>}
 */
export function buildRoutes(rows, known = {}) {
  const routes = new Map(rows.map((route) => [route.route_id, routeLabel(route)]));
  for (const route of rows) {
    const short = route.route_short_name ?? '';
    if (short && !routes.has(short)) routes.set(short, routeLabel(route));
  }
  for (const [id, label] of Object.entries(known)) if (!routes.has(id)) routes.set(id, label);
  return Object.fromEntries(
    [...routes].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })),
  );
}

/**
 * The stop_ids served by the trips of some routes. stop_times.txt is the big
 * file of a GTFS (200 MB at the TTC): it is scanned line by line rather than
 * parsed into objects, which would take gigabytes. Its fields are never
 * quoted in practice; a quoted line would only be missed, not misread.
 *
 * @param {string} trips the text of trips.txt
 * @param {string} stopTimes the text of stop_times.txt
 * @param {string[]} routeIds
 * @returns {Set<string>}
 */
export function stopsServedOnlyBy(trips, stopTimes, routeIds) {
  const routes = new Set(routeIds);
  const tripRoute = new Map(parseCsv(trips).map((trip) => [trip.trip_id, trip.route_id]));
  const lines = stopTimes.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = lines[0].split(',').map((key) => key.trim());
  const tripColumn = header.indexOf('trip_id');
  const stopColumn = header.indexOf('stop_id');
  const inside = new Set();
  const outside = new Set();
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const fields = lines[i].split(',');
    const stop = fields[stopColumn];
    (routes.has(tripRoute.get(fields[tripColumn])) ? inside : outside).add(stop);
  }
  return new Set([...inside].filter((stop) => !outside.has(stop)));
}

/**
 * The stop_ids of stop_times.txt: the stops with at least one call. The file is the
 * big one of a GTFS (300 MB at Translink SEQ): read byte by byte, never as one text.
 * @param {Buffer} stopTimes
 * @returns {Set<string>}
 */
export function servedStopIds(stopTimes) {
  const NEW_LINE = 10;
  const QUOTE = 34;
  const COMMA = 44;
  const unquote = (text) =>
    text
      .replace(/^\uFEFF/, '')
      .trim()
      .replace(/^"|"$/g, '');
  const headerEnd = stopTimes.indexOf(NEW_LINE);
  const header = stopTimes.toString('utf8', 0, headerEnd).split(',').map(unquote);
  const column = header.indexOf('stop_id');
  if (column === -1) throw new Error('stop_times.txt has no stop_id');
  const served = new Set();
  let field = 0;
  let start = headerEnd + 1;
  let quoted = false;
  for (let i = start; i <= stopTimes.length; i += 1) {
    const byte = i < stopTimes.length ? stopTimes[i] : NEW_LINE;
    if (byte === QUOTE) quoted = !quoted;
    else if (!quoted && (byte === COMMA || byte === NEW_LINE)) {
      if (field === column) served.add(unquote(stopTimes.toString('utf8', start, i)));
      field = byte === COMMA ? field + 1 : 0;
      start = i + 1;
    }
  }
  return served;
}

/** A stop moved by less than this is the same stop, with its stop_id or its name. */
const SAME_PLACE_METERS = 100;
/** With both, it may have crossed a junction. */
const SAME_STOP_METERS = 500;

/** Whether two entries of one stop code are the same stop: stop_id, name and position. */
function sameStop(old, stop) {
  const sameId = stop[4].some((id) => old[4].includes(id));
  const sameName = fold(old[1]) === fold(stop[1]);
  if (!sameId && !sameName) return false;
  const [from, to] = [old, stop].map(([, , lat, lon]) => ({ lat, lon }));
  return distanceMeters(from, to) <= (sameId && sameName ? SAME_STOP_METERS : SAME_PLACE_METERS);
}

/**
 * The new table with every key of the one in place: the key is in the external_id of
 * the devices, one that changes or goes away is a device lost.
 *
 * A stop the GTFS has no more keeps its entry and is `retired`: still read (it may come
 * back), never proposed. When it is known to have a new number (`renumbered`), the entry
 * reads that one too, and the new number has its own entry, the one proposed.
 * A code the GTFS gives to another stop, or whose stop has another code, keeps its old
 * entry, and is listed for a human. A new stop enters the table once a trip calls there,
 * unless it is one of the table under another code: it would be proposed twice.
 *
 * @template {[string, string, number, number, string[], string[], ...unknown[]]} Stop
 * @param {Stop[]} stops what `buildStops` made of the new GTFS
 * @param {Stop[]} known the table in place
 * @param {{ inGtfs: Set<string>, served: Set<string>, renumbered?: Record<string, string> }} gtfs
 *   `inGtfs`: every stop_id of stops.txt; `served`: those of stop_times.txt;
 *   `renumbered`: old code → new code
 * @returns {{ stops: Stop[], retired: string[], unmatched: string[] }}
 */
export function keepKeys(stops, known, { inGtfs, served, renumbered = {} }) {
  const keys = new Set(known.map(([key]) => key));
  const knownIds = new Set(known.flatMap(([, , , , ids]) => ids));
  const isNew = (id) => served.has(id) && !knownIds.has(id);
  const table = new Map(
    stops
      .filter(([key, , , , ids]) => keys.has(key) || ids.some(isNew))
      .map((stop) => [stop[0], stop]),
  );
  const fresh = new Map(table);
  const retired = [];
  const unmatched = [];
  for (const old of known) {
    const [key, , , , ids] = old;
    const stop = fresh.get(key);
    if (stop && sameStop(old, stop)) continue;
    table.set(key, old);
    const next = fresh.get(renumbered[key]);
    const own = ids.filter((id) => !next?.[4].includes(id));
    if (stop || own.some((id) => inGtfs.has(id))) {
      unmatched.push(key);
      continue;
    }
    retired.push(key);
    if (next) table.set(key, old.with(4, [...own, ...next[4]]).with(5, next[5]));
  }
  return {
    stops: [...table.values()].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })),
    retired,
    unmatched,
  };
}

/** What a file of gtfs/ holds now, under one key. */
const inPlace = (name, key) =>
  existsSync(`gtfs/${name}.json`)
    ? JSON.parse(readFileSync(`gtfs/${name}.json`, 'utf8'))[key]
    : undefined;

/** The archive: a file already downloaded (first argument), else the operator's. */
async function readArchive(url) {
  const file = process.argv[2];
  if (file) return readFileSync(file);
  console.log(`Downloading ${url}…`);
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main() {
  const { url, stopName, renumbered } = NETWORK.gtfs;
  const entries = zipEntries(await readArchive(url));
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`${name} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };

  const generated = new Date().toISOString().slice(0, 10);
  const scheduleOnly = NETWORK.gtfs.scheduleOnlyRoutes
    ? stopsServedOnlyBy(
        entries.get('trips.txt')().toString('utf8'),
        entries.get('stop_times.txt')().toString('utf8'),
        NETWORK.gtfs.scheduleOnlyRoutes,
      )
    : new Set();
  // A regional feed (ETS) also lists the stops of its neighbours: only the
  // operator's own are kept.
  const keepStop = NETWORK.gtfs.keepStop ?? (() => true);
  const rows = read('stops.txt');
  const { stops, retired, unmatched } = keepKeys(
    buildStops(rows.filter(keepStop), stopName, scheduleOnly),
    inPlace('stops', 'stops') ?? [],
    {
      inGtfs: new Set(rows.map((row) => row.stop_id)),
      served: servedStopIds(entries.get('stop_times.txt')()),
      renumbered,
    },
  );
  const routes = buildRoutes(read('routes.txt'), inPlace('routes', 'routes'));

  mkdirSync('gtfs', { recursive: true });
  // One stop per line: the diff of a regeneration then reads stop by stop.
  writeFileSync(
    'gtfs/stops.json',
    `{"generated":"${generated}","source":${JSON.stringify(url)},"stops":[\n` +
      stops.map((stop) => JSON.stringify(stop)).join(',\n') +
      `\n],"retired":${JSON.stringify(retired)}}\n`,
  );
  writeFileSync(
    'gtfs/routes.json',
    `${JSON.stringify({ generated, source: url, routes }, null, 1)}\n`,
  );
  console.log(
    `${stops.length} stop codes (${stops.filter((stop) => stop[6]).length} timetable only), ` +
      `${Object.keys(routes).length} routes written to gtfs/`,
  );
  console.log(`Kept, though not in this GTFS any more: ${retired.join(', ') || 'none'}`);
  if (unmatched.length > 0) {
    console.log(`Kept as they were, their code or their stop changed: ${unmatched.join(', ')}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
