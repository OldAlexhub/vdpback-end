import { setTimeout as delay } from 'node:timers/promises';

// Commands go to Compass's existing importer, never to the source database or
// directly to Pivit. Keep the credential exclusively on the Finance server.
export function createPivitRecollection({ env = process.env, fetchImpl = fetch, wait = delay, timeoutMs = 240000 } = {}) {
  const key = env.FINANCE_PIVIT_SYNC_KEY;
  // Without the optional import bridge, Sync now rereads published Compass data.
  if (!key) return null;
  let origin;
  try {
    // The existing read-only connection can supply the origin, never its token.
    const url = new URL(env.COMPASS_API_URL || env.compass_api || env.COMPASS_API);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && ['/', '/api', '/api/', '/api/network-success/performance'].includes(url.pathname)) origin = url.origin;
  } catch { /* Optional until the existing Compass importer is connected. */ }
  async function post(path, body, signal) {
    let response;
    try {
      response = await fetchImpl(`${origin}/api/integrations/finance/pivit-sync${path}`, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Finance-Sync-Key': key }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
    } catch { throw new Error('Compass could not be reached for a new Pivit import. Refreshing already published data will still be attempted.'); }
    if (response.status === 401 || response.status === 403) throw new Error('Compass rejected the Pivit refresh credential. The dedicated refresh key must match on both backends. Refreshing already published data will still be attempted.');
    if (response.status === 404) throw new Error('The Pivit refresh connection is unavailable on Compass. Refreshing already published data will still be attempted.');
    if (!response.ok) throw new Error('Compass could not complete the Pivit refresh request. Refreshing already published data will still be attempted.');
    try { return await response.json(); }
    catch { throw new Error('Compass returned an invalid Pivit refresh response. Refreshing already published data will still be attempted.'); }
  }
  return Object.freeze({
    async refresh(division, cycle, onProgress = () => {}) {
      if (division.code !== 'DIV_13') return;
      if (!origin) throw new Error('A new Pivit import could not be requested: the Compass refresh address is missing or invalid. Refreshing already published data will still be attempted.');
      if (typeof key !== 'string' || key.length < 32) throw new Error('The configured Pivit refresh key must be at least 32 characters. Refreshing already published data will still be attempted.');
      const dates = [];
      for (let time = Date.parse(cycle.startDate); time <= Date.parse(cycle.endDate); time += 86400000) dates.push(new Date(time).toISOString().slice(0, 10));
      if (!dates.length || dates.length > 14) throw new Error('Choose a valid Pivit reporting cycle.');
      onProgress('pivit');
      const signal = AbortSignal.timeout(timeoutMs);
      const { ticket } = await post('', { divisionId: division.id, dates }, signal);
      if (typeof ticket !== 'string' || !ticket) throw new Error('Compass did not accept the Pivit sync. Try again.');
      for (let elapsed = 0; elapsed < timeoutMs; elapsed += 3000) {
        const result = await post('/status', { ticket }, signal);
        if (result.status === 'complete') return;
        if (result.status === 'failed') {
          const blocked = (result.days || []).filter(day => ['blocked', 'failed'].includes(day.status)).map(day => day.date);
          throw new Error(`Pivit could not publish the refresh${blocked.length ? ` for ${blocked.join(', ')}` : ''}. Previously published data is retained.`);
        }
        if (result.status !== 'pending') throw new Error('Compass returned an unavailable Pivit sync status. Try again.');
        try { await wait(3000, undefined, { signal }); } catch { break; }
      }
      throw new Error('Pivit collection is still pending in Compass. Sync again after collection finishes.');
    },
  });
}
