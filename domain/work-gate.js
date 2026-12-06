import { AsyncResource } from 'node:async_hooks';

// Bound concurrent allocations, not just the number of cached results.
export function createWorkGate({ concurrency = 1, maxQueued = 16 } = {}) {
  const queue = [];
  let active = 0;
  function drain() {
    while (active < concurrency && queue.length) {
      const job = queue.shift(); active++;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => { active--; drain(); });
    }
  }
  return action => new Promise((resolve, reject) => {
    if (queue.length >= maxQueued) return reject(new Error('Reporting is busy. Please try again shortly.'));
    queue.push({ run: AsyncResource.bind(action), resolve, reject }); drain();
  });
}
