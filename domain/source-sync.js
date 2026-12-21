import { encodeSourceValue, decodeSourceValue, normalizeRosterLinkQuery, sourceHash } from '../db/source-codec.js';
import { packSourceResult, unpackSourceValues, sourceRecordIds } from '../db/source-feed-codec.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createWorkGate } from './work-gate.js';
import { reconciliationSchedule, reconciliationWindow, RECONCILIATION_RETRY_MS } from './reconciliation-schedule.js';

export const SOURCE_SYNC_INTERVAL_MS = 60 * 1000; // Scheduler checks, not source reads.
const consumedHash = Symbol('source-result-hash');
export function createSourceSync({ store, clock = Date.now, onChanged = () => {}, onReconciled = async () => {}, reconcileFilter = null }) {
  const loaders = new Map(), lanes = new Map(), pending = new Map(), refreshing = new Map(), cache = new Map();
  const readers = new Map();
  const derived = new Set(), dependencies = new AsyncLocalStorage(), refreshAllowed = new Map();
  const freshReads = new AsyncLocalStorage();
  const savedReads = new AsyncLocalStorage();
  const savedUnavailable = () => Object.assign(new Error('Stored calculation inputs are incomplete. Run Sync now for this cycle, then retry Holiday calculation. Previous VDPs were retained.'), { code: 'SAVED_SOURCE_UNAVAILABLE' });
  const readWork = createWorkGate({ concurrency: 2, maxQueued: 64 });
  const savedWork = createWorkGate({ concurrency: 2, maxQueued: 64 });
  const sqlWork = createWorkGate({ concurrency: 1, maxQueued: 64 });
  const apiWork = createWorkGate({ concurrency: 1, maxQueued: 64 });
  const workFor = namespace => derived.has(namespace) ? action => action() : lanes.get(namespace) === 'sql' ? sqlWork : lanes.get(namespace) === 'api' ? apiWork : readWork;
  let running = null, stopped = false, timer, epoch = 0, cacheBytes = 0;
  const forget = id => { const old = cache.get(id); if (old) { cacheBytes -= old.bytes; cache.delete(id); } };
  const remember = (id, value, bytes, hash) => {
    forget(id);
    // Large results live in MongoDB. RAM holds only small frequently used reads.
    if (bytes <= 128 * 1024) {
      cache.set(id, { value, bytes, hash }); cacheBytes += bytes;
      while (cacheBytes > 2 * 1024 * 1024 || cache.size > 32) forget(cache.keys().next().value);
    }
    return { result: value, hash };
  };
  const loadSaved = async feed => {
    if (store.readResult) {
      const { result, bytes, hash } = await store.readResult(feed);
      return remember(feed._id, result, bytes, hash || feed.hash);
    }
    const ids = sourceRecordIds(feed.shape), values = new Map(); let bytes = 0;
    const rows = store.iterateRecords ? store.iterateRecords(ids) : await store.getRecords(ids);
    for await (const row of rows) { bytes += Buffer.byteLength(row.json); values.set(row._id, decodeSourceValue(row.json)); }
    const result = unpackSourceValues(feed.shape, id => {
      if (!values.has(id)) throw new Error('The saved source feed is incomplete.');
      return values.get(id);
    });
    return remember(feed._id, result, bytes, feed.hash);
  };
  async function fetchFeed(namespace, query, id, previous) {
    const consumed = new Map();
    const result = await dependencies.run(consumed, () => loaders.get(namespace)(query));
    if (derived.has(namespace) && result?.refreshComplete === false) throw new Error('The report sources could not all be verified. Previous results were retained.');
    if (derived.has(namespace) && freshReads.getStore()?.failures?.size) throw new Error('A source check failed. Previous reports were retained.');
    for (const [dependency, hash] of consumed) if ((await store.getFeed(dependency))?.hash !== hash) throw new Error('Source data changed during calculation. Please retry.');
    const packed = await (store.packResult || packSourceResult)(namespace + (query.collection ? `:${query.collection}` : ''), result);
    const saved = await store.publish({ _id: id, namespace, query: encodeSourceValue(query), checkedAt: new Date(clock()).toISOString(),
      ...(derived.has(namespace) ? { dependencies: Object.fromEntries(consumed) } : {}) }, packed, previous);
    if (saved.conflict) return { ...await loadSaved(await store.getFeed(id)), changed: false, inserted: 0 };
    return { ...saved, ...remember(id, result, packed.jsonBytes ?? packed.records.reduce((sum, row) => sum + Buffer.byteLength(row.json), 0), packed.hash) };
  }
  function refreshFeed(namespace, query, id) {
    // A restricted rebuild can reuse old weeks. Never let an accounting
    // verification join it as if all of its dependencies had been checked.
    const workId = derived.has(namespace) && freshReads.getStore()?.include ? 'scoped:' + id : id;
    if (!refreshing.has(workId)) refreshing.set(workId, (async () => {
      if (pending.has(id)) await pending.get(id);
      return workFor(namespace)(async () => fetchFeed(namespace, query, id, await store.getFeed(id)));
    })().finally(() => refreshing.delete(workId)));
    return refreshing.get(workId);
  }
  async function track(namespace, query, value) {
    const capture = dependencies.getStore();
    if (!capture) return;
    const id = sourceHash(`${namespace}:${encodeSourceValue(query)}`), hash = value?.[consumedHash];
    if (hash) capture.set(id, hash);
    else { const feed = await store.getFeed(id); if (feed) capture.set(id, feed.hash); }
  }
  function reader(namespace, loader, { lane = 'default', materialized = false, shouldRefresh = () => true } = {}) {
    if (loaders.has(namespace)) throw new Error('Duplicate source sync namespace.');
    loaders.set(namespace, loader);
    lanes.set(namespace, lane);
    refreshAllowed.set(namespace, shouldRefresh);
    if (materialized) derived.add(namespace);
    const read = async query => {
      const id = sourceHash(`${namespace}:${encodeSourceValue(query)}`);
      // Local recalculations must never start or wait behind an upstream read.
      // A swallowed optional-source error still prevents publishing a partial draft.
      const savedScope = savedReads.getStore();
      if (savedScope) {
        try {
          if (cache.has(id)) { const entry = cache.get(id); return { result: entry.value, hash: entry.hash }; }
          return await savedWork(async () => {
            const saved = await store.getFeed(id);
            if (saved) return loadSaved(saved);
            const equivalent = await store.readSavedEquivalent?.(namespace, query);
            if (!equivalent) throw savedUnavailable();
            return equivalent;
          });
        } catch { savedScope.failed = true; throw savedUnavailable(); }
      }
      const fresh = freshReads.getStore();
      if (fresh?.failures?.has(id)) throw fresh.failures.get(id);
      if (fresh && !fresh.checked.has(id) && (!fresh.include || fresh.include(namespace, query))) {
        if (!fresh.reads.has(id)) fresh.reads.set(id, (async () => {
          try {
            // Concurrent live views share an actual source check. A saved-data
            // read is never allowed to satisfy an explicit freshness check.
            const next = await refreshFeed(namespace, query, id);
            if (fresh.stats) { fresh.stats.checked++; fresh.stats.changed += Number(next.changed); fresh.stats.newVersions += next.inserted || 0; }
            fresh.changed ||= next.changed; fresh.checked.add(id); return next;
          } catch (error) {
            if (fresh.stats) { fresh.stats.checked++; fresh.stats.failed++; fresh.failures.set(id, error); }
            await store.failure(id); throw error;
          }
          finally { fresh.reads.delete(id); }
        })());
        return fresh.reads.get(id);
      }
      if (cache.has(id)) { const entry = cache.get(id); return { result: entry.value, hash: entry.hash }; }
      if (!pending.has(id)) {
        const activeRefresh = refreshing.get(id);
        pending.set(id, (async () => {
          const saved = await store.getFeed(id);
          if (saved) return savedWork(() => loadSaved(saved));
          // Only join a refresh that started before this pending read. A
          // refresh started later may already be waiting for this read.
          return activeRefresh || workFor(namespace)(async () => fetchFeed(namespace, query, id, null));
        })().finally(() => pending.delete(id)));
      }
      return pending.get(id);
    };
    const resultReader = async input => {
      const query = normalizeRosterLinkQuery(namespace, input);
      const { result, hash } = await read(query), capture = dependencies.getStore();
      if (capture) capture.set(sourceHash(`${namespace}:${encodeSourceValue(query)}`), hash);
      if (materialized && result && typeof result === 'object') Object.defineProperty(result, consumedHash, { value: hash, configurable: true });
      return result;
    };
    readers.set(namespace, resultReader);
    return resultReader;
  }
  function wrap(namespace, source, methods, options) {
    const result = { ...source };
    for (const method of methods) { const read = reader(`${namespace}:${method}`, args => source[method](...args), options); result[method] = (...args) => read(args); }
    return result;
  }
  async function reconcileActive(status) {
    const scope = { reads: new Map(), checked: new Set(), changed: false, failures: new Map(), stats: status };
    await freshReads.run(scope, async () => {
      // Resolve the enabled canonical directory first. Never sweep old orphan
      // feeds: their query may contain only an operator or registration ID.
      const include = await reconcileFilter();
      const feeds = await store.listFeeds(), byId = new Map(feeds.map(feed => [feed._id, feed]));
      const selected = new Map(), visited = new Set();
      const visit = feed => {
        if (!feed || visited.has(feed._id) || !loaders.has(feed.namespace)) return;
        if (!refreshAllowed.get(feed.namespace)(decodeSourceValue(feed.query))) return;
        visited.add(feed._id);
        for (const id of Object.keys(feed.dependencies || {})) visit(byId.get(id));
        selected.set(feed._id, feed);
      };
      for (const feed of feeds) if (include(decodeSourceValue(feed.query))) visit(feed);
      for (const materialized of [false, true]) {
        if (materialized && status.failed) break;
        for (const feed of selected.values()) {
          if (stopped) return;
          if (derived.has(feed.namespace) !== materialized) continue;
          const previousFailures = status.failed;
          try {
            const inputs = Object.entries(feed.dependencies || {});
            let changed = !materialized || !inputs.length;
            for (const [id, hash] of inputs) if ((await store.getFeed(id))?.hash !== hash) { changed = true; break; }
            const read = () => readers.get(feed.namespace)(decodeSourceValue(feed.query));
            if (changed) await read();
            else {
              // Verified unchanged inputs reuse the persisted calculation,
              // including when the current-report callback requests it again.
              await freshReads.run(null, read);
              scope.checked.add(feed._id);
            }
          }
          catch { if (status.failed === previousFailures) { status.failed++; await store.failure(feed._id); } }
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      if (!status.failed && !stopped) await onReconciled();
    });
  }
  async function run() {
    if (running) return running;
    running = (async () => {
      const previous = await store.status();
      const slot = reconciliationWindow(clock()).previous;
      const status = { running: true, ...reconciliationSchedule(clock()), startedAt: new Date(clock()).toISOString(),
        lastSuccessAt: previous?.lastSuccessAt || null, lastReconciledSlot: previous?.lastReconciledSlot || null,
        checked: 0, changed: 0, newVersions: 0, failed: 0 };
      await store.saveStatus(status);
      try {
        if (reconcileFilter) {
          try { await reconcileActive(status); } catch { if (!status.failed) status.failed++; }
        } else {
          const feeds = await store.listFeeds();
          for (const feed of feeds.filter(feed => !derived.has(feed.namespace))) {
            if (stopped) break;
            if (!loaders.has(feed.namespace)) continue;
            if (!refreshAllowed.get(feed.namespace)(decodeSourceValue(feed.query))) continue;
            try {
              const next = await refreshFeed(feed.namespace, decodeSourceValue(feed.query), feed._id);
              status.changed += Number(next.changed); status.newVersions += next.inserted;
            } catch { status.failed++; await store.failure(feed._id); }
            status.checked++;
            // Yield between feeds so interactive requests retain event-loop time.
            await new Promise(resolve => setImmediate(resolve));
          }
          if (status.changed) { epoch++; onChanged(); }
          // Keep the last completed calculations when any source check failed.
          if (!status.failed && !stopped) {
            for (const feed of feeds.filter(feed => derived.has(feed.namespace))) {
              if (stopped) break;
              try {
                const inputs = Object.entries(feed.dependencies || {});
                let changed = !inputs.length;
                for (const [id, hash] of inputs) if ((await store.getFeed(id))?.hash !== hash) { changed = true; break; }
                if (changed) {
                  const next = await refreshFeed(feed.namespace, decodeSourceValue(feed.query), feed._id);
                  status.changed += Number(next.changed); status.newVersions += next.inserted;
                }
              } catch { status.failed++; await store.failure(feed._id); }
            }
            if (!status.failed && !stopped) {
              try { await onReconciled(); } catch { status.failed++; }
            }
          }
        }
        if (!status.failed && !stopped) { status.lastSuccessAt = new Date(clock()).toISOString(); status.lastReconciledSlot = slot; }
      } finally {
        status.running = false; status.completedAt = new Date(clock()).toISOString();
        status.nextSyncAt = reconciliationWindow(clock()).next;
        await store.saveStatus(status);
        if (status.changed) { epoch++; onChanged(); }
      }
      return status;
    })().finally(() => { running = null; });
    return running;
  }
  return {
    reader, wrap, run, track, version: () => epoch, isFresh: () => !!freshReads.getStore(), isSavedOnly: () => !!savedReads.getStore(),
    // Use the timestamps of the exact reads, including unchanged refreshes.
    // An unrelated successful sync cannot verify a contract assignment.
    async withSourceChecks(action) {
      const consumed = new Map(), parent = dependencies.getStore();
      const result = await dependencies.run(consumed, action);
      for (const [id, hash] of consumed) parent?.set(id, hash);
      const checks = await Promise.all([...consumed].map(async ([id, hash]) => {
        const feed = await store.getFeed(id);
        return feed && feed.hash === hash && !feed.lastError ? feed.checkedAt : null;
      }));
      const checkedAt = checks.length && checks.every(time => Number.isFinite(Date.parse(time))) ? checks.sort()[0] : null;
      return { result, checkedAt };
    },
    async savedOnly(action) {
      if (savedReads.getStore()) return action();
      const scope = { failed: false };
      try { return await freshReads.run(null, () => savedReads.run(scope, action)); }
      finally { if (scope.failed) throw savedUnavailable(); }
    },
    // Reuse a synchronized SQL roster only after a live canonical identity read
    // has verified its exact revision/ownership. Other financial reads stay fresh.
    reuse: action => freshReads.run(null, action),
    async fresh(action, { include } = {}) {
      if (freshReads.getStore()) return action();
      const scope = { reads: new Map(), checked: new Set(), changed: false, include };
      try { return await freshReads.run(scope, action); }
      finally { if (scope.changed) { epoch++; onChanged(); } }
    },
    async status() { const status = await store.status(); return { ...status, ...reconciliationSchedule(clock()), running: !!running, storage: 'project_database', ...(store.retention ? { retention: store.retention } : {}) }; },
    async due() {
      if (stopped || running) return running;
      const status = await store.status(), slot = reconciliationWindow(clock()).previous;
      const completed = status?.lastReconciledSlot || status?.lastSuccessAt;
      if (!status?.failed && completed && Date.parse(completed) >= Date.parse(slot)) return;
      if (status?.failed && clock() - Date.parse(status.completedAt) < RECONCILIATION_RETRY_MS) return;
      return run();
    },
    start() {
      if (timer) return;
      stopped = false;
      // First-use feeds populate once; restarts reuse stored records immediately.
      // Only refresh at startup if the previous successful run is due.
      void this.due().catch(() => {});
      timer = setInterval(() => { void this.due().catch(() => {}); }, SOURCE_SYNC_INTERVAL_MS); timer.unref?.();
    },
    async close() { stopped = true; clearInterval(timer); timer = null; await running; },
  };
}
