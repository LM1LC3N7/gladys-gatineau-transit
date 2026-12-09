// -----------------------------------------------------------------------------
// Reading the configuration on `connected`, tried again until it comes.
//
// A Gladys that answers the connection but not yet `getConfig()` (busy at
// start, a hiccup) must not leave the integration idle until the next
// reconnection: the read is tried again, spaced (5 s, doubled up to 5 min),
// without end, with a status line saying so. A new connection or a
// disconnection cancels the pending try: only the latest connection reads.
// -----------------------------------------------------------------------------

export const CONFIG_RETRY_FIRST_MS = 5_000;
export const CONFIG_RETRY_MAX_MS = 5 * 60_000;

/**
 * @param {{
 *   getConfig: () => Promise<object>,
 *   onConfig: (raw: object) => Promise<void>,
 *   setStatus: (message: { en: string, fr: string }) => Promise<void>,
 *   logger?: { warn: (message: string) => void },
 *   timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout },
 * }} options
 */
export function createConfigLoader({
  getConfig,
  onConfig,
  setStatus,
  logger = console,
  timers = globalThis,
}) {
  let generation = 0;
  let timer = null;
  let delayMs = CONFIG_RETRY_FIRST_MS;

  function cancel() {
    generation += 1;
    if (timer) timers.clearTimeout(timer);
    timer = null;
  }

  async function attempt(current) {
    timer = null;
    let raw;
    try {
      raw = await getConfig();
    } catch (err) {
      if (current !== generation) return;
      const seconds = Math.round(delayMs / 1000);
      logger.warn(`Configuration not read (${err?.message}): next try in ${seconds} s`);
      await setStatus({
        en: `Waiting for the configuration from Gladys: next try in ${seconds} s.`,
        fr: `En attente de la configuration de Gladys : prochain essai dans ${seconds} s.`,
      }).catch(() => {});
      if (current !== generation) return;
      timer = timers.setTimeout(() => attempt(current), delayMs);
      delayMs = Math.min(delayMs * 2, CONFIG_RETRY_MAX_MS);
      return;
    }
    if (current !== generation) return;
    delayMs = CONFIG_RETRY_FIRST_MS;
    await onConfig(raw);
  }

  return {
    /** A new connection: read the configuration (any pending try dropped). */
    connected() {
      cancel();
      delayMs = CONFIG_RETRY_FIRST_MS;
      return attempt(generation);
    },
    /** Disconnected or stopping: no more tries. */
    stop: cancel,
  };
}
