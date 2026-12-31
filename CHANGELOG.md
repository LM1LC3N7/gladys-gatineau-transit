# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.6] - 2026-12-31

### Fixed

- A stop the STO no longer serves said "No upcoming departure". The device, the dashboard card and the
  scene action now say "Stop no longer served" (« Arrêt plus desservi »), and the stop search and the
  nearby stops leave it out. Your device and its number stay, and it works again by itself if the stop is
  served again. The stop concerned: 2662.
- When Transitous does not know a stop, the departures are said to be unavailable, not the whole service.
- A bus several hours or days away read in minutes ("~5200 min"). In the summary, on the dashboard card
  and in the text of the scene action, a wait of more than 120 minutes now reads in hours ("~7 h"), and
  from 48 hours in days ("~3 d", « ~3 j » in French). The minutes of the devices and of the scenes stay
  in minutes.
- A short failure of the STO no longer empties the devices nor loses events. They show 999 or "Unknown"
  after about 3 minutes, three failed reads in a row at least; it was after three failed reads, one minute
  when the refresh interval is 30 seconds. "Departure approaching" forgets the thresholds crossed
  meanwhile only after 5 minutes without a good read.
- "Line status changed" starts, once, for a line that went down or came back while the STO was not
  answering, or while its alerts were too old, at the first good read. Such an event was lost.
- Gladys refusing the values for a moment (a restart) is no longer said to be a failure of the STO.
- A vehicle that left while the STO was not answering is no longer announced when it answers again.

### Changed

- The stop list is up to date (timetable of 2026-12-31): 3 more stops. Every stop keeps its number: your
  devices stay as they are.

## [0.1.5] - 2026-12-31

### Fixed

- Without an STO key, a quiet stop next to a busy one could say "no departure" (999), or miss departures:
  Transitous also answered for the stops around it, whose buses filled the list. Only the stop
  itself is asked now, for instance 1136 (Vanier/de Francfort) and 2039 (Cegep Gabrielle-Roy). The
  routes shown with a suggested stop no longer miss some for the same reason. The number of requests does not
  change.

## [0.1.4] - 2026-12-31

### Fixed

- Requests that fail together count as one failure (stops read without a key, configuration saves during an outage):
  each one doubled the pause of the source, up to 6 hours without data after a
  short outage. The answers without a body are counted together too. A good answer already
  on its way does not lift the pause any more; it puts the count of failures back to one.
- Stops always in error, however many, no longer hold back the others read without a key: after a
  pause, those that failed the least are read first (the ones in error wait two minutes at most).
- "Departure approaching" trigger: it fires once per departure and threshold. It could start a scene several
  times for one bus when the estimate went back and forth around the threshold (6, 5, 6, 5 minutes), or, with the
  timetable, when the list also holds the same trip of the next days.
  An outage or a changed configuration, an API key added included, does not announce the same bus again.
- The same trigger: a bus missing from one refresh, just when it crosses the threshold, now fires at
  the next one.

### Security

- `ws` 8.23.4 in the lock (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525);
  the development tools updated there too (`npm audit`: 0).

## [0.1.3] - 2026-12-30

### Fixed

- Memory growth: the date formatters are now created once and reused. A new one at every call kept native memory that
  was freed too late for a container limited to 256 MB.

## [0.1.2] - 2026-12-10

### Fixed

- Line status widget: the title showed "[object Object]".

## [0.1.1] - 2026-12-09

### Added

- First version, derived from gladys-york-region-transit (the code base shared
  with gladys-stm, gladys-octranspo and the other Canadian networks).
- Next departures of every STO stop: the timetable without any key
  (Transitous), the official STO real time with the user's own public and
  private keys (GTFS-Realtime, SHA-256 hash of the private key and the UTC
  minute, as the STO documents).
- Status of the Rapibus 100, 200, 400 and 800 lines, from the STO service
  alerts.
- The STO quota (120 downloads / 10 minutes) kept below: every download
  counted before it leaves, at most 96 per 10 minutes, saved in `/data`; a
  quota answer pauses every download (15 minutes doubling to 6 hours).
- A pair of keys refused twice in a row is not sent again until a key
  changes (two salted 8-bit fingerprints in `/data`, never a key); a server
  clock off by more than 30 s salts the hash instead of counting a refusal.
- The STO attribution statement with the date of the data in the status line.
- The closest stops suggested from the house location; stop search by name
  or number, in the stop list shipped with the image.
- Dashboard widgets, scene triggers and scene actions.

[Unreleased]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.6...HEAD
[0.1.6]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-gatineau-transit/releases/tag/v0.1.1
