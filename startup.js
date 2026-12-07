// Fixed stage labels only: driver errors and environment values can contain secrets.
export async function startupStep(label, action, { logger = console, slowAfterMs = 15000 } = {}) {
  const started = Date.now();
  logger.log(`[startup] ${label}`);
  const timer = setTimeout(() => logger.warn(`[startup] Still waiting: ${label}`), slowAfterMs);
  timer.unref?.();
  try {
    const result = await action();
    logger.log(`[startup] Completed ${label} (${Date.now() - started} ms)`);
    return result;
  } catch (error) {
    logger.error(`[startup] Failed: ${label}`);
    throw error;
  } finally { clearTimeout(timer); }
}

// Called only after the HTTP listener is accepting requests. Optional warehouse
// setup precedes automatic statements, but cannot prevent sign-in or saved VDPs.
export function startBackgroundServices({ initialize, start, logger = console }) {
  let stopped = false, stop = async () => {};
  const ready = (async () => {
    try { await startupStep('division defaults', initialize, { logger }); }
    catch { logger.warn('Reviewed contract/fuel setup is pending source availability. Existing settings are retained.'); }
    if (!stopped) stop = start();
  })();
  return {
    ready,
    async close() { stopped = true; await ready; await stop(); },
  };
}
