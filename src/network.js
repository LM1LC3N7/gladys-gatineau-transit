// -----------------------------------------------------------------------------
// The transit network this integration serves: Société de transport de
// l'Outaouais (STO, Gatineau, Québec), with its Rapibus lines.
//
// Everything that names the operator, its feeds or its lines lives here, so
// the rest of the code reads "the network", "the bike share", "the lines" —
// and the sister integrations (TransLink, OC Transpo, RTC Québec, TTC,
// Calgary Transit, ETS Edmonton, YRT) differ from this one by this file, their
// gtfs/ folder and their texts, not by their logic.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';

/** The STO real-time server: one download script, the file named in the query. */
const DOWNLOAD = 'https://gtfs.sto.ca/download.php';

/** Words of the stop names that stay in capitals once tidied. */
const ACRONYMS = new Set(['STO', 'UQO', 'CHSLD', 'CLSC', 'CHVO', 'OC', 'II', 'III', 'IV', 'XXIII']);

/** French particles written in lower case inside a name ("du Plateau"). */
const PARTICLES = new Set(['DE', 'DU', 'DES', 'LA', 'LE', 'LES', 'D', 'L', 'ET', 'AU', 'AUX']);

/**
 * A name of the STO feed, where the street is in capitals and its particle in
 * lower case ("du CHEVAL-BLANC/des FAUVETTES"), as riders read it on the
 * STO site: "du Cheval-Blanc/des Fauvettes". A word already in mixed or
 * lower case ("de", "Parc-o-bus", "Cook") is kept; a particle in capitals is
 * written in lower case unless it starts the name or a part of it after "/".
 * @param {string} text
 */
export function tidyName(text) {
  const value = String(text ?? '').trim();
  let partStart = true;
  let out = '';
  // Words are runs of letters; anything else (/, -, ', space, #, digits) is
  // copied as it is.
  for (const piece of value.split(/(\p{L}+)/u)) {
    if (!/^\p{L}+$/u.test(piece)) {
      out += piece;
      if (piece.includes('/')) partStart = true;
      continue;
    }
    const upper = piece.toUpperCase();
    let word;
    if (piece !== upper) word = piece;
    else if (ACRONYMS.has(upper)) word = upper;
    else if (PARTICLES.has(upper) && !partStart) word = piece.toLowerCase();
    else word = piece.charAt(0) + piece.slice(1).toLowerCase();
    out += word;
    partStart = false;
  }
  return out;
}

/**
 * The basic ISO 8601 UTC minute the STO hash is salted with: 20191230T1430Z
 * (no seconds, no separator but the T, Z for UTC).
 * @param {number} wallMs
 */
export function stoMinute(wallMs) {
  const iso = new Date(wallMs).toISOString(); // 2019-12-30T14:30:59.123Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

/**
 * The `hash` query value: SHA-256 of the private key followed by the UTC
 * minute, upper case hexadecimal (STO "Documentation d'utilisation de l'API
 * GTFS-RT", version 1.1).
 * @param {string} privateKey
 * @param {number} wallMs
 */
export function stoHash(privateKey, wallMs) {
  return createHash('sha256')
    .update(`${privateKey}${stoMinute(wallMs)}`, 'utf8')
    .digest('hex')
    .toUpperCase();
}

export const NETWORK = {
  /** The operator, as riders call it. */
  operator: 'STO',
  /** The device names start with it: "STO – Terminus Freeman". */
  stopPrefix: 'STO – ',
  /** The language of the texts when the user did not choose one. */
  defaultLanguage: 'fr',

  /**
   * The static GTFS the stop table (gtfs/stops.json, gtfs/routes.json) is
   * generated from, by `npm run update-stops`. Open, without key, rebuilt
   * every 24 hours by the STO (Developer Space – Open data).
   */
  gtfs: {
    url: 'https://contenu.sto.ca/GTFS/GTFS.zip',
    stopName: (row) => tidyName(row.stop_name),
    // Every stop of the feed is an STO stop (stop_code equals stop_id).
    keepStop: () => true,
    // Every route is in the TripUpdates.
    scheduleOnlyRoutes: [],
    // The short name is the number riders read ("100" for the Rapibus 100).
    routeLabel: () => null,
  },

  /** Transitous ids are the GTFS ids behind this prefix: `ca-qc-STO_2051`. */
  transitousPrefix: 'ca-qc-STO_',

  /**
   * The STO real time: GTFS-Realtime files behind a public key (32 hex
   * characters) and a private key (64), both the user's own. Each download
   * carries `key` (the public key), `file` (`trip`, `alert`, `vehicule`) and
   * `hash`, the SHA-256 of the private key salted with the current UTC
   * minute: the private key itself never leaves the container. The
   * `standard` stream (the default) is plain GTFS-Realtime; the `custom`
   * one, out of the standard, is not used.
   *
   * Terms of use: 120 downloads every 10 minutes for all the files of a key,
   * files rebuilt every 30 seconds (src/api/keyGuard.js keeps below that).
   */
  realtime: {
    keyless: false,
    keyLabel: { en: 'STO public key', fr: 'clé publique STO' },
    secretLabel: { en: 'STO private key', fr: 'clé privée STO' },
    portal: 'https://www.sto.ca/en/business/developer-space-open-data',
    tripUpdatesUrl: `${DOWNLOAD}?file=trip`,
    alertsUrl: `${DOWNLOAD}?file=alert`,
    /**
     * The shape of the keys (documentation of the API key): 32 hexadecimal
     * characters for the public key, 64 characters for the private one.
     */
    keyShape: {
      key: /^[0-9A-Fa-f]{32}$/,
      keyText: { en: '32 hexadecimal characters', fr: '32 caractères hexadécimaux' },
      secret: /^[\x21-\x7e]{64}$/,
      secretText: { en: '64 characters without spaces', fr: '64 caractères sans espace' },
    },
    /** Downloads allowed by the terms, every file of a key together. */
    quota: { max: 120, windowMs: 10 * 60_000 },
    /**
     * The request of one file: the public key and the hash of the minute in
     * the query. The upper case the documentation asks for is applied here.
     * @param {string} url
     * @param {{ api_key: string, api_secret: string }} config
     * @param {number} wallMs the minute to salt with (server clock when known)
     */
    authorize: (url, config, wallMs) => {
      const parsed = new URL(url);
      parsed.searchParams.set('hash', stoHash(config.api_secret, wallMs));
      parsed.searchParams.set('key', config.api_key.toUpperCase());
      return { url: parsed.toString(), headers: {} };
    },
  },

  /**
   * The Rapibus lines whose alerts make the "lines" device. `routeIds` are
   * the GTFS route_id values. The `id` keys are forever: Gladys keys the
   * features, the history and the scenes on them.
   */
  lines: [
    { id: 'rapibus-100', routeIds: ['100'], name: { en: 'Rapibus 100', fr: 'Rapibus 100' } },
    { id: 'rapibus-200', routeIds: ['200'], name: { en: 'Rapibus 200', fr: 'Rapibus 200' } },
    { id: 'rapibus-400', routeIds: ['400'], name: { en: 'Rapibus 400', fr: 'Rapibus 400' } },
    { id: 'rapibus-800', routeIds: ['800'], name: { en: 'Rapibus 800', fr: 'Rapibus 800' } },
  ],
  /** "Rapibus" in the device and widget names. */
  linesName: { en: 'Rapibus', fr: 'Rapibus' },

  /** Gatineau has no docked bike share with an open feed. */
  bike: null,

  /**
   * The attribution the STO terms of use impose wherever its data is shown,
   * followed by the date of the last update used ("Last update: YYYY-MM-DD").
   */
  attribution: {
    en: "This service incorporates the open data provided by the Société de transport de l'Outaouais (STO). The STO is not responsible for the accuracy of the information generated by this app.",
    fr: "Le présent service intègre les données ouvertes fournies par la Société de transport de l'Outaouais (STO). La STO n'est pas responsable de l'exactitude de l'information générée par cette application.",
  },

  /** The search example of the "Find a stop" answers: a network landmark. */
  examples: { search: 'Freeman' },
};
