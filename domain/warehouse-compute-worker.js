import { parentPort } from 'node:worker_threads';
import { workerMessage, readWorkerMessage } from './worker-message.js';
import { buildWarehouseSnapshot } from './warehouse-performance.js';
import { payeeDirectory } from './payees.js';
import { calculateStatement } from './statement-calculation.js';

parentPort.on('message', ({ id, kind, bytes }) => {
  try {
    const input = readWorkerMessage(bytes);
    const result = kind === 'snapshot' ? payeeDirectory(buildWarehouseSnapshot(input.raw, input.period))
      : kind === 'statement' ? calculateStatement(...input) : (() => { throw new Error('Unknown calculation.'); })();
    const output = workerMessage(result);
    parentPort.postMessage({ id, bytes: output }, [output.buffer]);
  } catch { parentPort.postMessage({ id, error: 'Warehouse calculation failed. Previously saved statements are retained.' }); }
});
