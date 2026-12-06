import { Worker } from 'node:worker_threads';
import { workerMessage, readWorkerMessage } from './worker-message.js';
import { id as sourceId } from './warehouse-performance.js';
import { createWorkGate } from './work-gate.js';

export function createWarehouseCompute({ idleMs = 5000, jobsPerWorker = 20 } = {}) {
  let worker, sequence = 0, closed = false, idleTimer, jobs = 0, active;
  const work = createWorkGate({ maxQueued: 8 });
  async function retire() {
    const previous = worker; worker = null; jobs = 0;
    if (previous) await previous.terminate();
  }
  function start() {
    // Node CLI heap flags also apply to workers; keep this budget aligned
    // with npm start instead of claiming a lower limit that Node overrides.
    const instance = new Worker(new URL('./warehouse-compute-worker.js', import.meta.url), {
      execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    });
    worker = instance;
    instance.on('message', ({ id, bytes, error }) => {
      if (!active || active.id !== id || worker !== instance) return;
      const request = active; active = null;
      if (error) return request.reject(new Error(error));
      try {
        const result = readWorkerMessage(bytes);
        if (request.kind === 'snapshot') result.resolveOperator = value => {
          const key = sourceId(value); return Object.hasOwn(result.operatorAliases, key) ? result.operatorAliases[key] : key;
        };
        request.resolve(result);
      } catch { request.reject(new Error('Warehouse calculation unavailable.')); }
    });
    const failed = () => {
      if (worker !== instance) return;
      worker = null; jobs = 0;
      active?.reject(new Error('Warehouse calculation unavailable. Previously saved statements are retained.')); active = null;
    };
    instance.on('error', failed); instance.on('exit', failed);
  }
  return {
    compute: (kind, input) => work(async () => {
      if (closed) throw new Error('Warehouse calculation service is closed.');
      clearTimeout(idleTimer);
      if (jobs >= jobsPerWorker) await retire();
      if (!worker) start();
      const bytes = workerMessage(input); input = null;
      try {
        return await new Promise((resolve, reject) => {
          active = { id: ++sequence, kind, resolve, reject };
          try { worker.postMessage({ id: active.id, kind, bytes }, [bytes.buffer]); }
          catch (error) { active = null; reject(error); }
        });
      } finally {
        jobs++;
        idleTimer = setTimeout(() => { void retire(); }, idleMs); idleTimer.unref?.();
      }
    }),
    async close() {
      closed = true; clearTimeout(idleTimer);
      active?.reject(new Error('Warehouse calculation service is closed.')); active = null;
      await retire();
    },
  };
}
