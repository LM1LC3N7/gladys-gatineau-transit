// -----------------------------------------------------------------------------
// Scene triggers (manifest `scene_triggers`, Gladys >= 5.1.0).
//
// A device feature is a state, and Gladys already knows how to start a scene
// on a state. A scene trigger is the other thing: an event, something that
// HAPPENED between two reads — a line just went down, the bus crossed the
// "5 minutes away" mark, the last bike of a station was taken. The core
// matches the event against the filters the scene author configured, and it
// only does equality and membership: every threshold is decided here, and
// travels as a plain value the scene can compare for equality.
//
// Events are computed from two consecutive reads of the same device, in the
// poll path (see `pollDevice` in src/devices/index.js):
//   - nothing fires on the first read after a start: there is no transition
//     without a previous value, and a container restart must not announce
//     that a line "just went back to normal";
//   - a value the feed did not send is not a transition either.
//
// A failed publication only costs the event: the poll has already published
// its states.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { DEVICE_TYPE as STOP_TYPE } from '../devices/stop.js';
import { DEVICE_TYPE as LINES_TYPE } from '../devices/lineStatus.js';
import { DEVICE_TYPE as BIKE_TYPE } from '../devices/bikeStation.js';
import { LINE_STATUS } from '../api/lines.js';

const logger = createLogger({ name: 'scenes' });

/** Keys of the `scene_triggers` declared in the manifest. Never rename one. */
export const SCENE_TRIGGERS = {
  DEPARTURE_APPROACHING: 'departure_approaching',
  LINE_STATUS_CHANGED: 'line_status_changed',
  BIKE_STATION_CHANGED: 'bike_station_changed',
};

/**
 * The "minutes before the departure" marks a scene can wait for. They are the
 * options of the `threshold` select of the manifest: test/manifest.test.js
 * keeps both lists identical.
 */
export const DEPARTURE_THRESHOLDS = [1, 2, 3, 5, 10, 15];

/** Values of the `event` field of the line trigger. */
export const LINE_EVENTS = {
  DISRUPTED: 'disrupted',
  RESTORED: 'restored',
  NOTICE: 'notice',
};

/** Values of the `event` field of the bike station trigger. */
export const BIKE_EVENTS = {
  NO_BIKE: 'no_bike',
  BIKES_BACK: 'bikes_back',
  NO_DOCK: 'no_dock',
  DOCKS_BACK: 'docks_back',
  OUT_OF_SERVICE: 'out_of_service',
  BACK_IN_SERVICE: 'back_in_service',
};

/** @type {Map<string, unknown>} previous reading (a stop: its passages), per blueprint key. */
const previousReadings = new Map();

/**
 * Forget the previous reading of one device: the next one starts afresh
 * (a device in outage, src/devices/outage.js). A stop keeps the thresholds
 * already fired: the same bus is not announced twice.
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  const previous = previousReadings.get(key);
  if (!Array.isArray(previous)) {
    previousReadings.delete(key);
    return;
  }
  for (const { marks } of previous) {
    for (const [threshold, fired] of marks) if (!fired) marks.delete(threshold);
  }
}

/**
 * A read of one device failed: a bus it would have shown then gone is not announced
 * at the next good reads, when it is on the board for a few seconds more.
 * @param {string} key the blueprint key
 */
export function missSceneReading(key) {
  const previous = previousReadings.get(key);
  if (!Array.isArray(previous)) return;
  for (const passage of previous) passage.missed = true;
}

/** Forget the previous reading of every device (configuration change). */
export function forgetSceneReadings() {
  for (const key of [...previousReadings.keys()]) forgetSceneReading(key);
}

/** Forget everything (tests). */
export function clearSceneMemory() {
  previousReadings.clear();
}

/** How many devices are remembered (tests). */
export function sceneMemorySize() {
  return previousReadings.size;
}

const isCount = (value) => Number.isFinite(value);

/**
 * Two times of the same passage are never this far apart, and two runs of the
 * same trip_id (one a day) always are.
 */
const SAME_RUN_SECONDS = 12 * 60 * 60;

/**
 * The feed and the timetable plan the same call at the same time, or nearly so
 * (a prediction without its delay); the two calls of a loop are further apart.
 */
const SAME_CALL_SECONDS = 5 * 60;

/**
 * @typedef {{ feed?: string, timetable?: string, tripId?: string, planned: number,
 *   time: number, marks: Map<number, boolean>, missed?: boolean }} Passage
 *   One call of one run at the stop. `feed`, `timetable`: its name in each source;
 *   `planned`: its planned time, `time`: when it was first said due (POSIX
 *   seconds); `marks`: the thresholds it was seen above, true once fired
 */

/**
 * The passage of a departure, new when never seen. When the timetable takes over
 * from the real time, or the other way round, the same bus comes under another name:
 * it is known by its trip and its planned time, and keeps the marks already fired.
 * @param {Passage[]} passages updated
 * @param {object} departure
 * @returns {Passage}
 */
function passageOf(passages, departure) {
  const source = departure.timetable ? 'timetable' : 'feed';
  const apart = ({ planned }) => Math.abs(planned - departure.planned);
  let passage = passages.find(
    (known) =>
      known[source] === departure.passage &&
      Math.abs(known.time - departure.time) < SAME_RUN_SECONDS,
  );
  if (!passage) {
    [passage] = passages
      .filter(
        (known) =>
          !known[source] && known.tripId === departure.tripId && apart(known) < SAME_CALL_SECONDS,
      )
      .sort((a, b) => apart(a) - apart(b));
  }
  if (!passage) {
    const { tripId, planned, time } = departure;
    passage = { tripId, planned, time, marks: new Map() };
    passages.push(passage);
  }
  passage[source] = departure.passage;
  return passage;
}

/**
 * Drop the stops without any recent passage: one removed from Gladys is not read
 * any more, which is what empties the memory of the others.
 * @param {number} nowSeconds POSIX time
 */
function forgetOldStops(nowSeconds) {
  for (const [key, passages] of previousReadings) {
    if (!Array.isArray(passages)) continue;
    if (!passages.some(({ time }) => time > nowSeconds - SAME_RUN_SECONDS)) {
      previousReadings.delete(key);
    }
  }
}

/**
 * The thresholds the buses of a stop just crossed.
 *
 * A bus is followed by its passage (`passage` of a departure: its trip and its
 * call at the stop), so the next bus of the same route taking the place of the
 * one that just left is never mistaken for a crossing, nor is the same trip of
 * the next day. Every mark crossed fires, not only the closest one: a stop read
 * every five minutes can go from 11 to 4 in one step, and a scene waiting for
 * "10" is as entitled to run as one waiting for "5". A bus never seen above a
 * mark does not fire it: it appeared, it did not approach.
 *
 * A mark fires once per passage: an estimate that goes 6, 5, 6, 5 is one bus.
 * One missing from a read is still followed at the next one.
 *
 * @param {Passage[]} passages what is known of the passages, updated
 * @param {{ passage?: string, tripId?: string, planned?: number, timetable?: boolean, route: string,
 *   time: number, minutes: number }[]} departures
 * @param {number} nowSeconds POSIX time
 * @returns {{ departure: object, threshold: number }[]}
 */
export function departureCrossings(passages, departures, nowSeconds) {
  const kept = passages.filter(({ time }) => time > nowSeconds - SAME_RUN_SECONDS);
  passages.splice(0, passages.length, ...kept);
  const crossings = [];
  for (const departure of departures) {
    if (!departure.passage) continue;
    const passage = passageOf(passages, departure);
    // It left while the reads were failing: too late for any mark, unless a later
    // estimate says that it is still to come.
    if (passage.missed && departure.time < nowSeconds) continue;
    passage.missed = false;
    for (const threshold of DEPARTURE_THRESHOLDS) {
      const fired = passage.marks.get(threshold);
      if (departure.minutes > threshold) {
        passage.marks.set(threshold, fired ?? false);
      } else if (fired === false) {
        passage.marks.set(threshold, true);
        crossings.push({ departure, threshold });
      }
    }
  }
  return crossings;
}

/**
 * The line events between two reads: one per line whose status changed.
 *
 * "Unknown" is a hole in the feed, not a status: a line going from disrupted
 * to unknown has not been restored, and one never known before is not news. Across
 * the hole, a line is compared with its last known status (`lastKnownLines`).
 *
 * @param {{ lines: { id: string, status: string }[] }} previous
 * @param {{ lines: { id: string, status: string, message: string }[] }} current
 * @returns {{ line: object, event: string }[]}
 */
export function lineEvents(previous, current) {
  const before = new Map((previous?.lines ?? []).map((line) => [line.id, line.status]));
  const events = [];
  for (const line of current?.lines ?? []) {
    const was = before.get(line.id);
    if (!was || was === LINE_STATUS.UNKNOWN || line.status === LINE_STATUS.UNKNOWN) continue;
    if (was === line.status) continue;
    if (line.status === LINE_STATUS.DISRUPTED) {
      events.push({ line, event: LINE_EVENTS.DISRUPTED });
    } else if (line.status === LINE_STATUS.NORMAL) {
      events.push({ line, event: LINE_EVENTS.RESTORED });
    } else if (line.status === LINE_STATUS.NOTICE && was === LINE_STATUS.NORMAL) {
      // A notice after a disruption is the service resuming: the RESTORED
      // event follows once the line is back to normal.
      events.push({ line, event: LINE_EVENTS.NOTICE });
    }
  }
  return events;
}

/**
 * The bike station events between two reads of one station.
 *
 * @param {{ bikes?: number, docks?: number, installed?: boolean }} previous
 * @param {{ bikes?: number, docks?: number, installed?: boolean }} current
 * @returns {string[]} values of BIKE_EVENTS
 */
export function bikeStationEvents(previous, current) {
  // A station leaving the feed (removed for the winter) is one event, not
  // three: it reads as 0 bikes and 0 docks too, and "no bike left" plus "no
  // free dock" on top of "out of service" would run three scenes for one
  // fact. Its return is likewise one "back in service".
  if (current.absent && !previous.absent) {
    return previous.installed === false ? [] : [BIKE_EVENTS.OUT_OF_SERVICE];
  }
  if (previous.absent && !current.absent) {
    return current.installed === false ? [] : [BIKE_EVENTS.BACK_IN_SERVICE];
  }
  if (current.absent) {
    return [];
  }
  const events = [];
  if (isCount(previous.bikes) && isCount(current.bikes)) {
    if (previous.bikes > 0 && current.bikes === 0) events.push(BIKE_EVENTS.NO_BIKE);
    if (previous.bikes === 0 && current.bikes > 0) events.push(BIKE_EVENTS.BIKES_BACK);
  }
  if (isCount(previous.docks) && isCount(current.docks)) {
    if (previous.docks > 0 && current.docks === 0) events.push(BIKE_EVENTS.NO_DOCK);
    if (previous.docks === 0 && current.docks > 0) events.push(BIKE_EVENTS.DOCKS_BACK);
  }
  if (previous.installed === true && current.installed === false) {
    events.push(BIKE_EVENTS.OUT_OF_SERVICE);
  }
  if (previous.installed === false && current.installed === true) {
    events.push(BIKE_EVENTS.BACK_IN_SERVICE);
  }
  return events;
}

/**
 * The scene events a read produced, as `{ key, data }` ready for
 * `publishSceneEvent`.
 *
 * The device fields (`stop`, `station`) are `source: "devices"` selects: the
 * core compares the external_id sent here with the device the author picked.
 * The line trigger has no device field — there is one line status device —
 * but a `line` select instead.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} previous the reading before this one (a stop: its passages)
 * @param {unknown} current the reading that was just made
 * @param {string} language
 * @returns {{ key: string, data: Record<string, string | number | boolean | null> }[]}
 */
export function sceneEventsBetween(
  blueprint,
  deviceExternalId,
  name,
  previous,
  current,
  language = 'fr',
) {
  switch (blueprint.type) {
    case STOP_TYPE:
      return departureCrossings(previous, current, Math.floor(Date.now() / 1000)).map(
        ({ departure, threshold }) => ({
          key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
          data: {
            stop: deviceExternalId,
            stop_name: name,
            route: departure.route,
            threshold: String(threshold),
            minutes: departure.minutes,
          },
        }),
      );
    case LINES_TYPE:
      return lineEvents(previous, current).map(({ line, event }) => ({
        key: SCENE_TRIGGERS.LINE_STATUS_CHANGED,
        data: {
          line: line.id,
          line_name: line.name[language],
          event,
          message: line.message,
        },
      }));
    case BIKE_TYPE:
      return bikeStationEvents(previous, current).map((event) => ({
        key: SCENE_TRIGGERS.BIKE_STATION_CHANGED,
        data: {
          station: deviceExternalId,
          station_name: name,
          event,
          bikes: current.bikes ?? null,
          electric_bikes: current.electricBikes ?? null,
          docks: current.docks ?? null,
        },
      }));
    default:
      return [];
  }
}

/**
 * The line status to compare the next one with: a line now unknown (the alerts are
 * too old) keeps the status it had, which it may have left meanwhile.
 * @param {{ lines: { id: string, status: string }[] } | undefined} previous
 * @param {{ lines: { id: string, status: string }[] }} current
 */
function lastKnownLines(previous, current) {
  const before = new Map((previous?.lines ?? []).map((line) => [line.id, line]));
  return {
    lines: current.lines.map((line) =>
      line.status === LINE_STATUS.UNKNOWN ? (before.get(line.id) ?? line) : line,
    ),
  };
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} reading what `blueprint.onPoll` returned
 * @param {string} [language]
 */
export async function publishSceneEvents(gladys, blueprint, name, reading, language) {
  if (reading === undefined || reading === null) {
    return;
  }
  forgetOldStops(Math.floor(Date.now() / 1000));
  // A stop remembers its passages, not its last board (`departureCrossings`).
  const isStop = blueprint.type === STOP_TYPE;
  const previous = previousReadings.get(blueprint.key) ?? (isStop ? [] : undefined);
  const lines = blueprint.type === LINES_TYPE;
  previousReadings.set(
    blueprint.key,
    isStop ? previous : lines ? lastKnownLines(previous, reading) : reading,
  );
  if (previous === undefined) {
    return;
  }

  const events = sceneEventsBetween(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    previous,
    reading,
    language,
  );
  for (const { key, data } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
