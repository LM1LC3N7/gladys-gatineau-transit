# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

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

[Unreleased]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-gatineau-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-gatineau-transit/releases/tag/v0.1.1
