# CLAUDE.md

Guidance for Claude Code (and any other contributor) working in this repository.

## What this project is

An **external Gladys Assistant integration** for the Société de transport de
l'Outaouais (STO, Gatineau, Québec: buses and the Rapibus). It runs as a
Docker container next to a Gladys instance, talks to Gladys through the
official SDK (`@gladysassistant/integration-sdk`, v0.16), and publishes
**read-only** devices: one per watched stop, one for the line status (Rapibus
100, 200, 400, 800).

Unofficial: not affiliated with, sponsored nor endorsed by the STO. Data: the
STO static GTFS (open, shipped as a stop table in `gtfs/`), the STO
GTFS-Realtime trip file and service alerts (each user's own pair of keys),
under the STO terms of use, and Transitous (timetable without keys,
directions, stop descriptions). **No STO logo** (the terms reserve the marks
to a written authorization; see TODO.md "Decisions"). The attribution
statement the terms impose ends the "Connected" status line, with the date of
the data (`src/status.js`, `attribution()`).

**The STO keys** (`src/network.js`, `src/api/keyGuard.js`): a public key (32
hex characters, sent upper case as `key`) and a private key (64 characters,
never sent: `hash` is the upper case SHA-256 of the private key followed by
the UTC minute `YYYYMMDDTHHmmZ`). The guard counts every download before it
leaves (96 per sliding 10 minutes, the STO allows 120 for all the files of a
key; 20 while `/data/sto-key.json` cannot be read), stops a pair refused twice
in a row by the trip file (two salted 8-bit fingerprints in /data, the pair
compared whole in memory, so a new pair is always tried), pauses every
download after a quota answer (15 min doubling to 6 h) and follows the server
`Date` past 30 s of skew. Never sent: a refused pair, a key of the wrong
shape, a missing key.

**Inactive shared code.** Gatineau has no docked bike share with an open feed
(`NETWORK.bike` is null): `src/api/bikes.js` and `src/devices/bikeStation.js`
stay, unused, to keep the code identical to the sister repositories, and so
do the `stopFeed` and `lineAlerts` paths of the TTC, the `tidyAlerts` hook of
Calgary and the `scheduleOnly` timetable path.

**Design goal: usable by somebody who is not technical.** Nothing to type to
start: the house location (`location: true`) gives the suggested stops, the
timetable needs no key, and the connection status line (`src/status.js`) says
what to do next. Keep it that way: every new setting needs a default that
works, and every failure a message that says what to do.

**Sister integrations.** `gladys-stm` (Montréal, the origin),
`gladys-translink`, `gladys-octranspo`, `gladys-rtc-quebec`, `gladys-ttc`,
`gladys-calgary-transit`, `gladys-edmonton-transit` and
`gladys-york-region-transit` (the base of this one) share this code base.
Everything that names the network lives in `src/network.js`, its data in
`gtfs/`, its texts in the manifest and the docs. This repository added the
key guard, the `file` query in the pause key (`src/api/http.js`), the 30 s
floor of the line status and of the test button.

## Commands

```bash
npm ci
npm test               # node --test --test-timeout=60000, no network access
npm run lint           # eslint
npm run format         # prettier --write .
npm run format:check   # what CI checks
npm run update-stops   # regenerate gtfs/ from the STO static GTFS (network)
node scripts/mutants.mjs   # mutants of scripts/mutants.json: each must fail the suite
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `npm test`, `npm run lint` and `npm run format:check` before every commit:
CI (`.github/workflows/ci.yml`) runs the three. The CI minutes are counted:
batch the pushes (one push a day at most, unless asked otherwise).

## Layout

```
index.js                      builds the SDK object, starts src/app.js
src/app.js                    SDK wiring: handlers, lifecycle, status (tested on a fake Gladys)
src/network.js                the network: operator, feeds, keys and hash, lines, attribution
src/config.js                 defaults, type coercion, watch-list mini-syntax, request estimate
src/configLoader.js           getConfig() on `connected`, tried again until it answers
src/api/http.js               fetch with timeout, User-Agent, pause per source (/data), bounded bodies
src/api/keyGuard.js           STO quota window, refused keys, server clock (/data/sto-key.json)
src/api/stops.js              the stop table (gtfs/): code → stop_ids, search, nearby, route labels
src/api/gtfsRealtime.js       minimal GTFS-Realtime decoder (watched stops only; alerts)
src/api/realtime.js           operator feeds (key or open): departures, feed caches, errors
src/api/lines.js              line status from the service alerts (GTFS-RT or translated JSON)
src/api/bikes.js              bike share GBFS client, per-cycle cache, station search
src/api/transitous.js         Transitous: departures of a stop code, descriptions
src/status.js                 the connection status line: what the user must do next
src/devices/index.js          device registry (typed + suggested + created) + manifest actions
src/devices/suggestions.js    the stops and bike stations closest to the house
src/devices/stop.js           one device per watched stop
src/devices/lineStatus.js     the line status device
src/devices/bikeStation.js    one device per watched bike station
src/devices/pollSchedule.js   drops the poll ticks inside the configured interval
src/devices/stateCache.js     drops the states that did not move since the last read
src/devices/publish.js        publishes only to the features the created device has
src/devices/readings.js       last reading per device, shared with the widgets
src/devices/refreshLoop.js    the container's own ticker over the created devices
src/devices/outage.js         reads failing in a row, for 3 min: unknown states, status line
src/scenes/triggers.js        scene events, computed between two polls of a device
src/scenes/actions.js         scene actions: a fresh read handed to the scene
src/widgets/index.js          dashboard widgets
scripts/update-stops.mjs      generates gtfs/ from the static GTFS (ZIP + CSV, no dependency)
gtfs/                         the stop table, shipped with the image
test/                         node:test suites; helpers: fake SDK, fetch stub, GTFS-RT encoder, fixtures
docs/en.md, docs/fr.md        user documentation (re-hosted by Gladys)
gladys-assistant-integration.json   the store manifest
```

Keep the separation: `index.js` holds no transit logic, `src/api/` only reads
the sources, `src/devices/` only turns a reading into features, `src/scenes/`
and `src/widgets/` only turn a blueprint's `read` into events, outputs and
cards.

## Data sources: what is known and how

- **Static GTFS**: `https://contenu.sto.ca/GTFS/GTFS.zip`, open, rebuilt
  every 24 h by the STO. Checked 2026-12-09: 1,865 stops, `stop_code` equals
  `stop_id`, no station row (each bay of a terminus or Rapibus station has its
  own code: Terminus Freeman 2051/2053, Station Montcalm #3 2573), 101
  routes whose short name is the number riders read (Rapibus: 100, 200, 400,
  800). Names put the street in capitals and its particle in lower case
  ("du CHEVAL-BLANC/des FAUVETTES"): `tidyName` (src/network.js).
- **Stops gone from the GTFS**: `update-stops` keeps every key in place. One whose
  stop_ids the GTFS has no more goes in `retired` of `gtfs/stops.json`: never
  proposed, still read, "Stop no longer served" once neither the real time nor Transitous has it
  (2026-12-31: 1,868 codes, 1 of them retired). Merely suspended stops, still in the GTFS, are not retired.
  `npm run update-stops -- <file.zip>` reads a local archive.
- **Real time**: `https://gtfs.sto.ca/download.php?file=trip|alert|vehicule`
  with `key` and `hash` ("Documentation d'utilisation de l'API GTFS-RT" v1.1,
  `m.sto.ca/site/assets/files/1533/documentation_dev_gtfsrt.pdf`). Without
  arguments it answers 400 "Missing arguments". The `stream=custom` trip file
  is out of the GTFS-RT standard (its own profile document): not used, the
  default `standard` stream is. **Never read with real keys**: the error
  codes of a bad key or hash are not documented (401/403 assumed, a 400 naming
  the key or the hash too; a quota answer is told by "quota"/"limit" in its
  body). Check them on the first report from a user.
- **Line status**: `file=alert`, standard GTFS-RT alerts, route_ids of the
  static GTFS assumed (100, 200, 400, 800).
- **The decoder** (`src/api/gtfsRealtime.js`) is the sisters' one,
  cross-checked against `gtfs-realtime-bindings` 2.2.0.
- **Transitous**: ids are `ca-qc-STO_<stop_id>`. Usage policy: open-source
  non-commercial, User-Agent with a contact, stay light — keep the caches.
- **Politeness** (`src/api/http.js`): every request names the integration;
  a 429, a 5xx or no answer pauses that file (origin + path + `file`) for 1
  minute doubling to 6 hours, never shorter than `Retry-After` (capped at
  6 h); pauses on the monotonic clock, saved in `/data/pauses.json`; bodies
  read up to 8 MB (errors 64 KB).
- Requests in flight together that fail together are one failure
  (`failuresInARow`: only a request sent after the last failure adds to the
  count); a good answer already on its way keeps the pause and puts the count back
  to one. A stop read without a key that failed lets the ones refused
  meanwhile go first (`takesTurns`, `mustYield`).
- "Departure approaching" fires once per passage (`passage` of a departure: its
  trip and its call at the stop) and threshold; the thresholds fired survive
  an outage and a configuration change (`forgetSceneReading`), not a restart.
- A hole in the reads (`src/devices/outage.js`): an outage is 3 failures and 170 s; the thresholds
  not fired yet are forgotten after 5 min only. A line now unknown keeps its last known status
  (`lastKnownLines`), so its change is announced at the first good read. Gladys refusing the
  states (`PublishError`) is not an outage.

## Conventions

- ES modules, Node >= 22, no runtime dependency besides the SDK. Do not add
  one without a strong reason (the 256 MB sandbox is why the GTFS-RT decoder is
  hand-written).
- Prettier decides formatting; ESLint decides the rest.
- Comments explain **why**, in full sentences, in English.
- Every user-visible string in the manifest, actions and widgets is bilingual
  (`{ en, fr }`); text features follow the `language` setting.
- **External ids, feature keys, manifest keys are forever**: Gladys keys the
  devices, their history, the scenes and the dashboards on them. The line ids
  of `src/network.js` (`rapibus-100`, `rapibus-200`, `rapibus-400`,
  `rapibus-800`) are feature keys.
- **Features follow the core model.** Every feature has a numeric `min` and
  `max` (0/0 for text, `src/devices/featureRange.js`), `read_only` and
  `has_feedback`: Gladys answers HTTP 422 otherwise
  (`test/helpers/coreFeature.js` checks every device kind). Every device
  carries `poll_frequency` and `should_poll: true`: Gladys 5.3 polls them,
  and `src/devices/refreshLoop.js` covers the devices created before.
- **Created devices** are rebuilt from their params (`stop_code`, `routes`,
  `station_id`): never rename those params.
- **Versions belong to the Release workflow**: never edit `version` in
  `package.json` / the manifest, nor the `docker_image` tag, by hand.
- **Changelog**: every user-visible change adds a line under
  `## [Unreleased]` in `CHANGELOG.md`.
- **Never commit a personal stop**: use network landmarks in examples and
  tests (Terminus Freeman 2051 with the 20 and 27, 2053 with the 39; Station
  Montcalm #3 2573 with the Rapibus 100 and 400; Terminus Freeman as the
  house). **Never a real-looking key in a test**: `test/helpers/keys.js`
  builds the pair at run time.
- Tests never touch the network: `test/helpers/stubFetch.js` routes `fetch`.
  They do read the real `gtfs/` table: a regeneration that drops a landmark
  shows there.

## Roadmap ideas

- Vehicle positions (`file=vehicule`), if a "where is my bus" feature is
  wanted (counts against the same quota).
- Check the error answers of the STO with real keys (bad key, bad hash,
  quota) and adjust `isKeyRefusal` / `isQuotaAnswer`.
- Port the key guard to the keyed sisters (OC Transpo, TransLink, STM).
- Screenshots in the user documentation.
