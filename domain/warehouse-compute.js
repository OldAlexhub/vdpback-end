import { Worker } from 'node:worker_threads';
import { encodeSourceValue, decodeSourceValue } from '../db/source-sync-store.js';
import { id as sourceId } from './warehouse-performance.js';

// CPU-heavy reporting runs off the HTTP event loop. One worker bounds memory
// and CPU competition; account requests never wait behind calculation loops.
export function createWarehouseCompute() {
  let worker, sequence = 0, closed = false;
  const pending = new Map();
  const rejectAll = () => { for (const request of pending.values()) request.reject(new Error('Warehouse calculation unavailable.')); pending.clear(); worker = null; };
  function start() {
    worker = new Worker(new URL('./warehouse-compute-worker.js', import.meta.url), { execArgv: [] });
    const active = worker;
    active.on('message', ({ id, json, error }) => {
      const request = pending.get(id); if (!request) return;
      pending.delete(id);
      if (error) request.reject(new Error(error));
      else try {
        const result = decodeSourceValue(json);
        if (request.kind === 'snapshot') result.resolveOperator = value => {
          const key = sourceId(value); return Object.hasOwn(result.operatorAliases, key) ? result.operatorAliases[key] : key;
        };
        request.resolve(result);
      } catch { request.reject(new Error('Warehouse calculation unavailable.')); }
    });
    const failed = () => { if (worker === active) rejectAll(); };
    active.on('error', failed); active.on('exit', failed);
  }
  return {
    compute(kind, input) {
      if (closed) return Promise.reject(new Error('Warehouse calculation service is closed.'));
      if (!worker) start();
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, kind });
        try { worker.postMessage({ id, kind, json: encodeSourceValue(input) }); }
        catch (error) { pending.delete(id); reject(error); }
      });
    },
    async close() { closed = true; if (worker) await worker.terminate(); rejectAll(); },
  };
}
