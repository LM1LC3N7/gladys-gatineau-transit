# Gatineau transit (STO)

The **next STO bus departures** (Société de transport de l'Outaouais,
Gatineau) near your home and the **status of the Rapibus lines**, in Gladys.

Unofficial integration: it is not affiliated with, sponsored nor endorsed by
the Société de transport de l'Outaouais. STO and its logo are trademarks of
the STO; this integration carries no STO logo (the STO terms of use reserve
its marks to a written authorization).

**Never tested with real STO keys**: it was written from the official STO
documentation ("Documentation d'utilisation de l'API GTFS-RT", version 1.1)
and tested against local fake servers that follow it. The stop list comes from
the real STO static GTFS. Tell us on the Gladys forum how it behaves for you.

## Get started in 3 steps

No technical knowledge is needed.

1. **Check the address of your house in Gladys**: _Settings → Houses_. The
   house must have a position on the map. The integration uses it to find the
   stops near you. The position stays in your Gladys.
2. **Install the integration** from the integration catalog, and accept the
   access to the house location. Open its configuration page and press
   **Save**, without filling anything in.
3. Open the **Discover** tab of the integration. The 3 stops closest to your
   home are offered there, e.g. "STO – Terminus Freeman (20 → …)". Press
   **Add** on each one you want.

That's it: you get the **next departures** (timetable) right away, from the
free Transitous service.

### Adding the STO real time (optional, free)

For the official real time and the Rapibus line status, the STO asks each
user for **their own pair of keys** (one per person, not transferable):

1. On the STO site, open **Business → Developer Space – Open data** and
   request a real-time API key ("GTFS-RT API registration").
2. The STO sends you a **public key** (32 characters, 0-9 and A-F) and a
   **private key** (64 characters).
3. Paste them in **STO public key** and **STO private key** in the
   configuration of the integration, save, then press **Test the STO keys**.

Each key is kept by Gladys in its database, never shown again, and used only
to talk to the STO. The public key is sent with each request; the private key
never leaves the integration: it only signs each request (a SHA-256 hash of
the private key and the current UTC minute, as the STO documents).

The message at the top of the configuration page tells you what to do next.

Device names start with **STO –**, so they are easy to find in the device
list of Gladys. You can rename them freely in Gladys.

### Showing the departures on the dashboard

1. Open the dashboard, then press **Edit**.
2. Add a widget and choose **STO departures**.
3. Choose the stop, then save.

The **Rapibus line status** widget is added the same way.

Departures tracked in real time are green. Scheduled times carry a **~** and
are grey: "~12 min" means "scheduled in 12 minutes".

## Where the departures come from

- **Without keys**: Transitous, a free community service, from the STO
  timetable (asked at most every 2 minutes per stop).
- **With the keys**: the STO real-time trip file (GTFS-Realtime, `standard`
  stream), read once a minute for all your stops at once, not more than
  once every 30 seconds while it runs (the STO rebuilds it every 30 seconds).
- **Directions and stop descriptions**: Transitous, about once a day per stop.
- **Rapibus line status**: the STO service alerts (keys needed), read every
  2 minutes.

**The STO quota** is 120 downloads every 10 minutes for all the files of a
key. The integration counts every download before it leaves and keeps below
96 every 10 minutes; the count survives a restart. While its file in /data
cannot be read, it allows itself 20 downloads every 10 minutes. The default
settings use about 15 every 10 minutes. If the STO says the quota of the key
is used up, nothing is sent for 15 minutes, then 30, 60… up to 6 hours.

**Refused keys**: a first refusal of the trip file (HTTP 401 or 403) is told
on the devices and tried once more at the next refresh. A second refusal in a
row, at least a minute later and with another hash (two refreshes, never two
stops of the same refresh nor two clicks of the test button), stops the integration from sending this pair of keys: the status line
says so, and nothing more is sent with them, even by the test button, until
you save a corrected key (public or private). A refusal of the alerts file
alone never stops the keys, nor does a web page (a firewall or proxy page
answered in 401 or 403): that is treated as an error of the server. The
integration compares the clock of the STO
server (its `Date` header) with its own: if they differ by more than 30
seconds, the hash follows the server clock and the refusal is not counted.

The trip file is read once per refresh for every stop: when it fails, every
stop shares that failure until the next refresh. When an STO server answers
with an error (HTTP 429, 5xx, or any other error it does not describe, such as
404 or a redirection), with a page instead of the file, or does not answer,
the integration leaves that file alone for a minute, then 2, 4… up to 6 hours,
or longer if the server asks for it (`Retry-After`, capped at 6 hours). This
pause survives a restart. One failed read changes nothing on the devices;
after about 3 minutes (3 failed reads in a row at least), they show 999 and an
empty route (stops), `Unknown` (Rapibus lines) and “No data right now” in the
summary, and the status line says why, until the next good read. A line
disrupted or restored meanwhile starts its scenes, once, at the first good
read. Beyond 5 minutes, "Departure approaching" does not announce late the
thresholds crossed meanwhile.

## Watching other stops (work, school…)

1. At the bottom of the configuration page, press **Find a stop**. Type a
   street, a terminus or the stop number, e.g. "Freeman" or "Montcalm".
2. The answer lists the stops with their number and the direction of their
   routes, e.g. `2051 — Terminus Freeman (20 → …)`.
3. Copy the number (`2051`) in **Stops**, save, then add the stop in the
   **Discover** tab.

The number is the one written on the STO stop sign. Each bay of a terminus or
a Rapibus station has its own number (Station Montcalm #3 is `2573`).

### Going further

The **Stops** field accepts several numbers separated by commas, a route
filter after `@` and a name after `:`.

| Entry                  | Meaning                                 |
| ---------------------- | --------------------------------------- |
| `2051`                 | every route calling at stop 2051        |
| `2051@20`              | route 20 only                           |
| `2051@20\|27`          | routes 20 and 27                        |
| `2573@100:Bus to work` | Rapibus 100, displayed as "Bus to work" |

## What each device holds

**Stop:**

- **Next departure**, **Departure 2**…: the minutes to wait. 999 means no
  departure is coming, or no data right now (see the summary).
- **Next departure route**…: the route ("20", "100").
- **Next departures**: a summary, e.g. `20 3 min · 100 11 min`.
  A wait of more than 2 hours reads in hours ("~7 h"), from 48 hours in days
  ("~3 d").

**Rapibus:** for each line (100, 200, 400, 800), a **status** (`Normal`,
`Disrupted`, `Notice` or `Unknown`) and the **message** of the STO alert. No
service, reduced service or major delays are a disruption; a detour or any
other announcement is a notice. Alerts about a single stop do not change the
status of a line. `Unknown`: the alerts file is more than 10 minutes old, or
has not been read for a while.

## Scenes

**Triggers:**

- **Departure approaching**: a departure gets under 1, 2, 3, 5, 10 or 15
  minutes. Example: "when the 20 is 5 minutes away, turn the hall light on".
- **Line status changed**: a line is disrupted, gets back to normal, or
  receives a notice. Example: "if the Rapibus 100 is disrupted, send me a
  message".

**Actions:**

- **Read the next departures**: e.g. a message every morning "Your bus comes
  in {{minutes}} minutes". When the stop is no longer served, or the timetable
  service does not know it, the action still succeeds: the **Departure board**
  (`summary`) reads "Stop no longer served" or "Timetable unavailable", and
  the numbers (`minutes`, `following_minutes`, `count`) are **empty**. `count`
  is 0 only when no departure is coming. When the STO does not answer, the
  action fails and gives no value. In both cases the condition "`count` = 0"
  is false.
- **Read a line status**: returns the status, the STO message and `normal`
  (true or false).

## Troubleshooting

| Message or symptom                                     | What to do                                                                                                                                               |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "set the address of your house"                        | _Settings → Houses_: place the house on the map, then save the configuration again.                                                                      |
| "Gladys did not share the location of your house"      | Reinstall the integration and accept the location access, or type stop numbers.                                                                          |
| "The STO public key must be 32 hexadecimal characters" | Paste the key again, whole, without space.                                                                                                               |
| "STO refused your public and private keys twice"       | Check both keys on the STO developer space, then save the corrected keys: they are tried at once.                                                        |
| "The STO allows 120 downloads every 10 minutes"        | Raise the refresh intervals (Advanced section).                                                                                                          |
| "Stop … is not in the STO stop list"                   | Check the number on the sign. A brand new stop comes with the next version of the integration.                                                           |
| A stop stays at 999                                    | No departure coming (at night), or a route filter matching no route of the stop.                                                                         |
| "Stop no longer served"                                | The operator removed, moved or suspended this stop. Choose another one with "Find a stop"; the device works again by itself if the stop is served again. |

## Privacy, data and licences

- The house location is only used to look the nearby stops up, in the stop
  list shipped with the integration: it is sent nowhere.
- The STO keys are sent nowhere but to the STO (the public key; the private
  key is never sent). Neither key is written in the logs, the status nor
  /data: after two refusals, /data keeps two 8-bit fingerprints of the pair,
  with a random salt, so that the same pair is not sent again after a restart.
- **STO statement** (required by the STO terms of use, also shown in the
  status line of the integration with the date of the data):
  "This service incorporates the open data provided by the Société de
  transport de l'Outaouais (STO). The STO is not responsible for the accuracy
  of the information generated by this app. Last update: YYYY-MM-DD."
  ([STO terms of use](https://www.sto.ca/en/business/terms-of-use-stos-open-data-and-api-key)).
- The stop list comes from the STO static GTFS (`contenu.sto.ca/GTFS/GTFS.zip`),
  updated with every version of the integration.
- Directions and stop descriptions: [Transitous](https://transitous.org/sources/),
  a free community service, from the STO data.
- STO, Rapibus and the STO logo are marks of the Société de transport de
  l'Outaouais; this integration is unofficial, not affiliated with, sponsored
  nor endorsed by the STO, and is not an official STO platform.
- Integration code: Apache 2.0 licence.
