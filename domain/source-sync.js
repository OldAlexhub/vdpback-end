import { encodeSourceValue, decodeSourceValue, sourceHash, packSourceResult, unpackSourceResult, sourceRecordIds } from '../db/source-sync-store.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createWorkGate } from './work-gate.js';

export const SOURCE_SYNC_INTERVAL_MS = 60 * 60 * 1000;
export function createSourceSync({ store, clock = Date.now, onChanged = () => {} }) {
  const loaders = new Map(), pending = new Map(), refreshing = new Map(), cache = new Map();
  const freshReads = new AsyncLocalStorage();
  const readWork = createWorkGate({ concurrency: 2, maxQueued: 64 });
  let running = null, stopped = false, timer, epoch = 0, cacheBytes = 0;
  const forget = id => { const old = cache.get(id); if (old) { cacheBytes -= old.bytes; cache.delete(id); } };
  const remember = (id, value, bytes) => {
    forget(id);
    // Large results live in MongoDB. RAM holds only small frequently used reads.
    if (bytes <= 128 * 1024) {
      cache.set(id, { value, bytes }); cacheBytes += bytes;
      while (cacheBytes > 2 * 1024 * 1024 || cache.size > 32) forget(cache.keys().next().value);
    }
    return value;
  };
  const loadSaved = async feed => {
    const records = await store.getRecords(sourceRecordIds(feed.shape));
    return remember(feed._id, unpackSourceResult(feed.shape, records), records.reduce((sum, row) => sum + Buffer.byteLength(row.json), 0));
  };
  async function fetchFeed(namespace, query, id, previous) {
    const result = await loaders.get(namespace)(query);
    const packed = packSourceResult(namespace + (query.collection ? `:${query.collection}` : ''), result);
    const saved = await store.publish({ _id: id, namespace, query: encodeSourceValue(query), checkedAt: new Date(clock()).toISOString() }, packed, previous);
    if (saved.conflict) return { result: await loadSaved(await store.getFeed(id)), changed: false, inserted: 0 };
    remember(id, result, packed.records.reduce((sum, row) => sum + Buffer.byteLength(row.json), 0)); return { ...saved, result };
  }
  function reader(namespace, loader) {
    if (loaders.has(namespace)) throw new Error('Duplicate source sync namespace.');
    loaders.set(namespace, loader);
    return async query => {
      const id = sourceHash(`${namespace}:${encodeSourceValue(query)}`);
      const fresh = freshReads.getStore();
      if (fresh && !fresh.checked.has(id)) {
        if (!fresh.reads.has(id)) fresh.reads.set(id, (async () => {
          try {
            // Concurrent live views share an actual source check. A saved-data
            // read is never allowed to satisfy an explicit freshness check.
            if (!refreshing.has(id)) refreshing.set(id, (async () => {
              if (pending.has(id)) await pending.get(id);
              return readWork(async () => fetchFeed(namespace, query, id, await store.getFeed(id)));
            })().finally(() => refreshing.delete(id)));
            const next = await refreshing.get(id);
            fresh.changed ||= next.changed; fresh.checked.add(id); return next.result;
          } catch (error) { await store.failure(id); throw error; }
          finally { fresh.reads.delete(id); }
        })());
        return fresh.reads.get(id);
      }
      if (cache.has(id)) return cache.get(id).value;
      if (!pending.has(id)) pending.set(id, readWork(async () => {
        const saved = await store.getFeed(id);
        return saved ? loadSaved(saved) : (await fetchFeed(namespace, query, id, null)).result;
      }).finally(() => pending.delete(id)));
      return pending.get(id);
    };
  }
  function wrap(namespace, source, methods) {
    const result = { ...source };
    for (const method of methods) { const read = reader(`${namespace}:${method}`, args => source[method](...args)); result[method] = (...args) => read(args); }
    return result;
  }
  async function run() {
    if (running) return running;
    running = (async () => {
      const previous = await store.status();
      const status = { running: true, intervalMinutes: 60, startedAt: new Date(clock()).toISOString(), lastSuccessAt: previous?.lastSuccessAt || null, checked: 0, changed: 0, newVersions: 0, failed: 0 };
      await store.saveStatus(status);
      try {
        const feeds = await store.listFeeds();
        for (const feed of feeds) {
          if (stopped) break;
          if (!loaders.has(feed.namespace)) continue;
          try {
            if (pending.has(feed._id)) await pending.get(feed._id);
            const next = await readWork(async () => fetchFeed(feed.namespace, decodeSourceValue(feed.query), feed._id, await store.getFeed(feed._id)));
            status.changed += Number(next.changed); status.newVersions += next.inserted;
          } catch { status.failed++; await store.failure(feed._id); }
          status.checked++;
          // Yield between feeds so interactive requests retain event-loop time.
          await new Promise(resolve => setImmediate(resolve));
        }
        if (!status.failed && !stopped) status.lastSuccessAt = new Date(clock()).toISOString();
      } finally {
        status.running = false; status.completedAt = new Date(clock()).toISOString();
        status.nextSyncAt = new Date(clock() + SOURCE_SYNC_INTERVAL_MS).toISOString();
        await store.saveStatus(status);
        if (status.changed) { epoch++; onChanged(); }
      }
      return status;
    })().finally(() => { running = null; });
    return running;
  }
  return {
    reader, wrap, run, version: () => epoch,
    async fresh(action) {
      if (freshReads.getStore()) return action();
      const scope = { reads: new Map(), checked: new Set(), changed: false };
      try { return await freshReads.run(scope, action); }
      finally { if (scope.changed) { epoch++; onChanged(); } }
    },
    async status() { const status = await store.status(); return { ...status, running: !!running, intervalMinutes: 60, storage: 'project_database' }; },
    start() {
      stopped = false;
      // First-use feeds populate once; restarts reuse stored records immediately.
      // Only refresh at startup if the previous successful run is due.
      void store.status().then(status => { if (!status?.lastSuccessAt || clock() - Date.parse(status.lastSuccessAt) >= SOURCE_SYNC_INTERVAL_MS) return run(); }).catch(() => {});
      timer = setInterval(() => { void run().catch(() => {}); }, SOURCE_SYNC_INTERVAL_MS); timer.unref?.();
    },
    async close() { stopped = true; clearInterval(timer); await running; },
  };
}
