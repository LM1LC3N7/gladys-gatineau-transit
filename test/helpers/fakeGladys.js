// -----------------------------------------------------------------------------
// Minimal in-memory stand-in for the Gladys SDK object, for unit tests.
//
// It reproduces the only surface the device modules rely on:
//   - devices                        -> the devices the user created, as the
//                                       SDK keeps them (read by the internal
//                                       refresh loop)
//   - externalIds(type, platformId) -> { device, feature(key) }
//   - publishState / publishStates   -> record calls so tests can assert them
//   - publishTransports              -> record calls so tests can assert them
//   - setConnectionStatus            -> record calls so tests can assert them
//   - publishSceneEvent              -> record calls so tests can assert them
// This lets us test the pure "wiring" logic (discovery payloads, dispatch)
// without a running Gladys server or a real WebSocket.
// -----------------------------------------------------------------------------

export function createFakeGladys() {
  const published = [];
  const transports = [];
  const connectionStatuses = [];
  const sceneEvents = [];

  return {
    published,
    transports,
    connectionStatuses,
    sceneEvents,
    // What `getHouses` answers: one located house by default (a network
    // landmark, Terminus Freeman, never somebody's home); a test sets `houses` to an Error to
    // play the 403 of a manifest without `location: true`.
    houses: [
      { id: 'h', name: 'Maison', selector: 'maison', latitude: 45.473557, longitude: -75.740963 },
    ],

    async getHouses() {
      if (this.houses instanceof Error) throw this.houses;
      return this.houses;
    },

    // The SDK resynchronizes this list on every connection and keeps it up to
    // date with the device-created/updated/deleted events; tests fill it in
    // with the devices they pretend the user created.
    devices: [],

    externalIds(type, platformId) {
      const device = `${type}:${platformId}`;
      return {
        device,
        feature: (key) => `${device}:${key}`,
      };
    },

    async publishState(featureExternalId, state) {
      published.push({ featureExternalId, state });
    },

    async publishStates(states) {
      for (const s of states) {
        // Text features publish `text` instead of `state`: record both, the
        // tests read whichever the feature under test uses.
        published.push({
          featureExternalId: s.device_feature_external_id,
          state: s.state,
          text: s.text,
        });
      }
    },

    async publishTransports(entries) {
      transports.push(...entries);
    },

    async setConnectionStatus(connected, message) {
      connectionStatuses.push({ connected, message });
    },

    async publishSceneEvent(key, data) {
      sceneEvents.push({ key, data });
    },
  };
}
