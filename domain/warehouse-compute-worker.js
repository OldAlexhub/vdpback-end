import { parentPort } from 'node:worker_threads';
import { decodeSourceValue, encodeSourceValue } from '../db/source-sync-store.js';
import { buildWarehouseSnapshot } from './warehouse-performance.js';
import { payeeDirectory } from './payees.js';
import { calculateStatement } from './statement-calculation.js';

parentPort.on('message', ({ id, kind, json }) => {
  try {
    const input = decodeSourceValue(json);
    const result = kind === 'snapshot' ? payeeDirectory(buildWarehouseSnapshot(input.raw, input.period))
      : kind === 'statement' ? calculateStatement(...input) : (() => { throw new Error('Unknown calculation.'); })();
    parentPort.postMessage({ id, json: encodeSourceValue(result) });
  } catch { parentPort.postMessage({ id, error: 'Warehouse calculation failed. Previously saved statements are retained.' }); }
});
