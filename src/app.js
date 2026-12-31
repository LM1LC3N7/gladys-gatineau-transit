// -----------------------------------------------------------------------------
// The wiring of the integration: the SDK events to the device catalog.
//
// index.js only builds the SDK object and calls `createApp(...).start()`; the
// wiring lives here so the tests run it against a fake Gladys (the lifecycle:
// `connected` with a failing getConfig(), `disconnected`, the pauses read at
// start and saved at shutdown).
//
// It holds no transit logic: reading the APIs lives in src/api/, and turning a
// reading into features lives in src/devices/.
// -----------------------------------------------------------------------------

import { normalizeConfig } from './config.js';
import { NETWORK } from './network.js';
import { describeStatus } from './status.js';
import { refreshSuggestions } from './devices/suggestions.js';
import { ACTIONS, buildDiscoveredDevices, pollDevice, refreshDeviceNow } from './devices/index.js';
import { clearPollSchedule } from './devices/pollSchedule.js';
import { clearStateCache } from './devices/stateCache.js';
import { clearPublishReports } from './devices/publish.js';
import { clearReadings } from './devices/readings.js';
import { clearOutages, setOutageListener } from './devices/outage.js';
import { startRefreshLoop, stopRefreshLoop } from './devices/refreshLoop.js';
import { clearRealtimeCache } from './api/realtime.js';
import { clearBikeCache } from './api/bikes.js';
import { loadPauses, stopPauses } from './api/http.js';
import { loadKeyGuard, stopKeyGuard } from './api/keyGuard.js';
import { createConfigLoader } from './configLoader.js';
import { forgetSceneReadings } from './scenes/triggers.js';
import { SCENE_ACTIONS } from './scenes/actions.js';
import { WIDGETS } from './widgets/index.js';

/**
 * Register every handler on the SDK object. Nothing is read nor sent before
 * `start()`.
 *
 * @param {{
 *   gladys: object,
 *   logger: { info: Function, warn: Function, error: Function, debug?: Function },
 *   pauses?: { load: () => Promise<void>, stop: () => Promise<void> },
 *   timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout },
 * }} options `pauses` and `timers` are injected by the tests
 */
export function createApp({
  gladys,
  logger,
  pauses = {
    load: () => Promise.all([loadPauses(), loadKeyGuard()]),
    stop: () => Promise.all([stopPauses(), stopKeyGuard()]),
  },
  timers = globalThis,
}) {
  // Current configuration (hot-reloaded via onConfigUpdated).
  let config = normalizeConfig();
  // Nothing is read with the default configuration: until Gladys has given
  // the user's one, a tick would read at the default interval, in the default
  // language, for the default number of departures.
  let configReady = false;

  // --- Discovery: Gladys asks for the list of devices ------------------------
  // A scan is the user asking "what is there?": look around the house again
  // before answering.
  gladys.onScanRequest(async () => {
    logger.info('onScanRequest -> looking around the house, then publishing the devices');
    await refreshSuggestions(gladys, config);
    await publishDevices();
    await reportConnectionStatus();
  });

  // --- Polling: Gladys asks to refresh a device ------------------------------
  // The core scheduler ticks at the `poll_frequency` the device was published
  // with (one minute at the slowest); `pollDevice` routes the tick to the
  // right blueprint and drops the ones inside the configured refresh
  // interval. The container also ticks on its own (src/devices/refreshLoop.js);
  // both paths go through the same gate, so each source is read once per
  // interval.
  gladys.onPoll(async (device) => {
    if (!configReady) {
      logger.debug?.(`onPoll ignored for ${device?.external_id}: configuration not read yet`);
      return;
    }
    await pollDevice(gladys, device, config);
  });

  // --- A device was just created, or updated from the Discovery screen ------
  // A created device is read now rather than after whatever remains of the
  // refresh interval; an updated one (a rename) is published whole by its
  // next due read, never read out of its interval.
  const refreshChangedDevice = (event) => async (device) => {
    if (!configReady) return;
    try {
      await refreshDeviceNow(gladys, device, config, { readNow: event === 'created' });
    } catch (err) {
      logger.warn(`Reading ${device?.external_id} after it was ${event} failed: ${err.message}`);
    }
  };
  // The status line counts the devices still waiting in the Discovery screen:
  // it changes with every device the user adds.
  const afterDeviceChange = (event) => async (device) => {
    await refreshChangedDevice(event)(device);
    await reportConnectionStatus().catch((err) =>
      logger.warn(`Connection status not updated: ${err.message}`),
    );
  };
  gladys.onDeviceCreated(afterDeviceChange('created'));
  gladys.onDeviceUpdated(afterDeviceChange('updated'));

  // --- Manifest actions: buttons in the Configuration screen -----------------
  for (const [actionKey, handler] of Object.entries(ACTIONS)) {
    gladys.onAction(actionKey, (fields) => handler(gladys, { fields: fields ?? {}, config }));
  }

  // --- Scene actions (Gladys >= 5.1) -----------------------------------------
  // The scene TRIGGERS need no handler: they are fired from the poll path (see
  // src/scenes/triggers.js).
  for (const [actionKey, handler] of Object.entries(SCENE_ACTIONS)) {
    gladys.onSceneAction(actionKey, (fields) => handler(gladys, { fields: fields ?? {}, config }));
  }

  // --- Dashboard widgets (Gladys >= 5.1) -------------------------------------
  for (const [widgetKey, handler] of Object.entries(WIDGETS)) {
    gladys.onWidgetGet(widgetKey, ({ settings } = {}) =>
      handler(gladys, { settings: settings ?? {}, config }),
    );
  }

  // --- Configuration updated by the user -------------------------------------
  gladys.onConfigUpdated(async (newConfig) => {
    logger.info('onConfigUpdated -> new configuration received');
    const next = normalizeConfig(newConfig);
    const changed = !configReady || JSON.stringify(next) !== JSON.stringify(config);
    config = next;
    configReady = true;
    if (changed) {
      // The key or the watch lists may have changed: anything cached or
      // remembered under the previous configuration is now suspect.
      clearRealtimeCache();
      clearBikeCache();
      clearPollSchedule();
      clearReadings();
      clearStateCache();
      clearPublishReports();
      forgetSceneReadings();
      clearOutages();
    }
    // Saved again unchanged: no cache is dropped (no read out of its
    // interval), but the house is looked up again — saving again is what the
    // status line tells the user to do after placing the house.
    await refreshSuggestions(gladys, config);
    await publishDevices();
    await reportConnectionStatus();
    startRefreshLoop(gladys, () => config);
  });

  // --- Connection lifecycle --------------------------------------------------
  // A failed getConfig() on `connected` is tried again, spaced and without
  // end (src/configLoader.js).
  const configLoader = createConfigLoader({
    getConfig: () => gladys.getConfig(),
    onConfig: (raw) => onConfig(raw),
    setStatus: (message) => gladys.setConnectionStatus(false, message),
    logger,
    timers,
  });

  gladys.on('connected', () => configLoader.connected());

  async function onConfig(raw) {
    try {
      // 1) The config filled in by the user.
      config = normalizeConfig(raw);
      configReady = true;

      // A (re)connection may be another Gladys: publish everything once, then
      // only the changes (see src/devices/stateCache.js).
      clearStateCache();
      clearPublishReports();

      // 2) Refresh the devices the user already created, now and at every
      // tick. It comes before the publication on purpose: a publication that
      // fails must not leave the existing devices without anything
      // refreshing them.
      startRefreshLoop(gladys, () => config);

      // 3) Look the stops near the house up, and (re)publish every device:
      // typed, suggested, and already created.
      await refreshSuggestions(gladys, config);
      await publishDevices();

      // 4) Report the application-level status, shown in the Configuration
      // screen.
      await reportConnectionStatus();
    } catch (err) {
      logger.error('Post-connection initialization failed', err);
      await gladys
        .setConnectionStatus(false, {
          en: 'Initialization failed, check the integration logs.',
          fr: "L'initialisation a échoué, consultez les logs de l'intégration.",
        })
        .catch(() => {});
    }
  }

  // Reading the APIs while Gladys is unreachable would only throw the result
  // away — and spend the operator's API for nothing.
  gladys.on('disconnected', () => {
    configLoader.stop();
    stopRefreshLoop();
  });

  // A device entering or leaving an outage changes what the status line says.
  setOutageListener(() =>
    reportConnectionStatus().catch((err) =>
      logger.warn(`Connection status not updated: ${err.message}`),
    ),
  );

  /** Publish the devices described by the current configuration, by name. */
  async function publishDevices() {
    const devices = buildDiscoveredDevices(gladys, config);
    logger.info(
      devices.length === 0
        ? 'No device to publish: nothing is watched in the configuration'
        : `Publishing ${devices.length} device(s): ${devices.map((device) => device.name).join(', ')}`,
    );
    await gladys.publishDiscoveredDevices(devices);
  }

  /**
   * Tell Gladys what the integration is doing and, above all, what the user
   * has to do next (see src/status.js): for a non-technical user, this line
   * is the user interface.
   */
  async function reportConnectionStatus() {
    const { connected, message } = describeStatus(gladys, config);
    await gladys.setConnectionStatus(connected, message);
  }

  // --- Graceful shutdown -----------------------------------------------------
  gladys.handleShutdown((signal) => {
    logger.info(`Received ${signal} -> graceful shutdown`);
    configLoader.stop();
    stopRefreshLoop();
    setOutageListener(null);
    return pauses.stop();
  });

  return {
    /** Read the pauses of the previous run, then connect. */
    start() {
      logger.info(`Starting the ${NETWORK.operator} integration...`);
      // The pauses of the previous run (src/api/http.js): read in the
      // background, never holding the start.
      pauses.load();
      return gladys.connect();
    },
  };
}
