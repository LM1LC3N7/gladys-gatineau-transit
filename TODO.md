# TODO

## Decisions

- **Version 0.1.0** set by hand in package.json, the lock, the manifest and
  `docker_image` (first release; the Release workflow takes over after). No
  version is written in `src/` or the tests (the User-Agent reads
  package.json).
- **Base**: gladys-york-region-transit (lot 29, reviewed APPROVED), not the
  neighbour named by the lot (gladys-sherbrooke-transit): the STO, like YRT,
  publishes standard GTFS-Realtime trip updates and alerts for the whole
  network, which is the YRT code path (`src/app.js` tested apart,
  `src/devices/outage.js`, alerts never "Normal" when empty, without header
  or stale, pause per source, bounded bodies, monotonic clock, category
  `transport`). Sherbrooke has no real time. Only `src/network.js`, `gtfs/`,
  the texts and the STO key guard differ.
- **Terms checked 2026-12-09** ("Terms of use – STO's open data and API key",
  undated, © 2026): free, personal or commercial use, one key per user, not
  transferable, no request for another developer's key. The integration asks
  each user for their own pair (never a shared one). Mandatory statement with
  "Last update: YYYY-MM-DD": in the docs, the README, the notices and at the
  end of the "Connected" status line (date of the last real-time file read,
  else of the stop table). Not on the widget cards (the size budget of a
  card): the status line is where the data source is told.
- **No logo, no STO colours on the cover**: the terms grant no right to the
  STO marks (logo included) without a prior written authorization and forbid
  implying sponsorship. Cover: a generic bus and board, violet. Name in the
  store "Gatineau transit (STO)" (22 characters): descriptive, with the
  "unofficial, not affiliated, sponsored nor endorsed; not an official STO
  platform" mention everywhere.
- **Keys** (documentation v1.1): `key` = public key (32 hex, sent upper
  case), `hash` = upper case SHA-256 of private key + UTC minute
  (`20191230T1430Z`), `file` = `trip`/`alert`. `stream` left out (the
  `standard` stream is the default; the `custom` one is out of the standard).
  Keys of the wrong shape (public not 32 hex, private not 64 printable
  characters), a missing key, a control character: nothing sent, a message.
- **Quota** (120 downloads / 10 min, all files of a key): counted before each
  download, 96 per sliding 10 minutes (80 %), saved in `/data/sto-key.json`
  (wall dates; a future date or one out of the window dropped); 20 per 10 min
  while that file cannot be read (EACCES, EIO, EISDIR, truncated, too large),
  and nothing written over it. A paused source does not take a slot. The
  defaults cost about 15 downloads / 10 min (trip every 60 s, alerts every
  120 s); the minimum intervals (30 s) cost 40.
- **Quota answer** (a 400, 403 or 509 whose short, non-HTML body says
  "quota" or "limit"; never a 404, a 5xx or a page): the user is told
  "the STO said the quota was used up" (not the local window), and every
  download is stopped 15 min, doubling to 6 h, saved in /data, lifted by
  a good answer. A 429 stays the pause per file of `src/api/http.js`
  (`Retry-After` kept). The STO also has an unpublished daily limit per key:
  this is how it would show.
- **Refused keys**: a 401/403 (or a 400 naming the key or the hash, not
  "Missing arguments") of the **trip** file counts, never a web page (HTML
  body or type: a firewall, a proxy); two in a row with the same pair stop
  it, the second only when it comes at least 60 s (monotonic) after the
  first and with another UTC minute in the hash (the hash changes every
  minute, a first refusal may be a minute boundary; two stops of a cycle or
  two clicks of the test button are one refusal). The alerts file alone never stops the keys (a secondary
  file): "not read this time". Kept as two 8-bit fingerprints with labels
  `a`/`b` and a random salt in /data; in this run the refused pair is
  compared whole in memory, so a new pair is always tried even when both
  fingerprints collide (test with a bounded search of such a pair). Lifted
  only by a changed key (or an answered download, which can only come from
  another pair). The test button never sends a refused pair.
- **Clock**: the server `Date` of every answer is compared with the time the
  request left; past 30 s of skew the hash is salted with the server time,
  and a refusal seen while the skew changed is "clock", not counted.
- **30 s floor**: the trip file is never read twice in 30 s (the STO
  generates it every 30 s), the test button included (it skips the refresh
  interval, not the floor). The alerts are shared 25 s (poll and button), so
  the line poll at 30 s, due after 27 s, reads every time.
- **Failures shared**: a failed read of the trip file (any error, a page in 200) is given to every stop until the next refresh (monotonic age, keyed by
  the keys only); same for the alerts within 25 s. One download per refresh,
  never one per stop. An undescribed error (404, 418, a 3xx never followed:
  `redirect: 'manual'`, a 401/403 page) or an undecodable 2xx pauses the file
  1 min doubling to 6 h (`Retry-After` kept), like a 5xx.
- **Clocks**: the ages of the readings shared with the widgets, of the stop
  descriptions and of the published states (republication) are monotonic; a
  negative age is stale.
- **Alerts in the future**: a header more than 5 min ahead: every line
  unknown. The trip file's header is only logged when stale (its times are
  absolute).
- **Outage status**: while the stops show "no data", the status line does not
  carry the STO attribution nor "Last update" (no STO data is shown then).
- **Pause key**: origin + path + `file` (one script serves every file: the
  alerts and the trips pause apart; the key and the hash never enter it).
- **Lines device** "STO – Rapibus": ids `rapibus-100`, `rapibus-200`,
  `rapibus-400`, `rapibus-800` (forever), the Rapibus routes of the GTFS of
  2026-12-09. Default language French (`NETWORK.defaultLanguage`).
- **Stop names**: the street in capitals and its particle in lower case in
  the feed: `tidyName` capitalises the words in capitals, keeps the words in
  mixed or lower case, writes a capitalised particle in lower case after the
  first word of a part ("De la Galéasse" stays "De la" at the start of a
  part after "/"), keeps UQO, CHSLD, Roman numerals.
- **Dockerfile**: copies `gtfs/`, `LICENSE` and `THIRD_PARTY_NOTICES.md`.
  The template workflows are unchanged.
- **No `keywords`** in the manifest; `countries: ["CA"]`, `gladys_version
">=5.3.0"`, category `transport`.
- **No real key**: everything was tested on stubs written from the STO
  documentation; the docs say "never tested with real STO keys".
- **Stops always in error** (review pause r1, I1): the pause of Transitous is shared by
  every stop, so after it the one that failed the least in a row goes first, for two
  minutes at most (`mustYield`, src/api/http.js); a stop that has not asked for five
  minutes (removed) is not waited for.
- **One bus, two sources** (review pause r1, I2): the feed names a call by its trip and
  stop_sequence, the timetable by its trip and planned time. When the API key is added or removed, a call
  not known under its new name takes the memory of the call of the same trip planned
  within 5 minutes (`passageOf`, src/scenes/triggers.js). The planned time of the feed
  is `time - delay`; that the trip ids and the planned times are those of Transitous is assumed
  (no STO key to check it).
  Kept in memory only: a restart forgets it.

## Not verified

- The error answers of the STO (status and body of a bad key, a bad hash, a
  quota) are not documented: guessed (401/403, 400 naming the key or the
  hash, "quota"/"limit"). To check on the first user report.
- The route_ids the STO alerts name for the Rapibus (100, 200, 400, 800
  assumed, as in the static GTFS).
- Whether the STO accepts the minute before or after (a request sent at
  hh:mm:59): a first refusal is only told, the second stops the keys.

## Next

- Vehicle positions (`file=vehicule`), same quota.
- Port the key guard to the keyed sisters (OC Transpo, TransLink, STM).

## Next patch

Review r2 minors: test that recordGoodAnswer resets badAnswers, test the negative-age guard of the shared failure.

Next patch: at the start, a healthy stop placed after K stops in error waits 2^K - 1 minutes once (src/api/http.js), the CHANGELOG says however many; check with an STO key that trip ids and scheduled times are those of Transitous and that delay is present (src/api/realtime.js:669)

Next patch: the next bus several days away reads « ~5200 min » (summary, widget, scene action): see _lots/hors-lot/review-voisins-r1.md; a stop removed by the network must say so and leave the search (_lots/hors-lot/tables-perimees.md)
