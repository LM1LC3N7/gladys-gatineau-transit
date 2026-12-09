// -----------------------------------------------------------------------------
// Entry point of the Gladys transit integration (the network: src/network.js).
//
// It builds the SDK object and starts the app; the wiring of the SDK events
// to the device catalog lives in src/app.js, where the tests run it against a
// fake Gladys.
//
// Environment variables provided by the Gladys supervisor to the container:
//   - GLADYS_HOST_API_URL         (host API URL)
//   - GLADYS_INTEGRATION_TOKEN    (integration-scoped JWT)
//   - GLADYS_INTEGRATION_SELECTOR (integration identifier)
// The SDK reads them automatically: `new GladysIntegration()` is enough.
// -----------------------------------------------------------------------------

import { GladysIntegration, logger } from '@gladysassistant/integration-sdk';
import { createApp } from './src/app.js';

// --- Safety net for a forgotten promise --------------------------------------
// A promise that slips through one day would, by Node's default, kill the
// container — and every device with it. Log it and keep running: the next tick
// reads again. An uncaught EXCEPTION is left alone on purpose: the process
// state is then unknown, and restarting is the right call.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', reason);
});

createApp({ gladys: new GladysIntegration(), logger })
  .start()
  .catch((err) => {
    logger.error('Initial connection failed', err);
    process.exit(1);
  });
