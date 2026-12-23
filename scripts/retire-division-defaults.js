// Explicit offline maintenance only. Never called on startup or a workspace read.
import dotenv from 'dotenv';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { open, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { openMongoFinanceModels } from '../db/mongo-finance-models.js';
import { validateCalculationLibrary } from '../domain/calculation-engine.js';
import { isRetiredDivision } from '../domain/workspace-scope.js';

// Whole original template bodies, not just PDF hashes. Never drop an edited rate.
const defaults = new Map([
  ['div8-provider', '627e89ebf66f600602dd806f8742d84afd215d288f963bfedf0c20e6571dd3c3'],
  ['div11-io', '1d84e39ad84ca54f1234fca5c2d2f3cc5824b7117c7bfc10044d597994b5ead0'],
  ['div11-provider', 'fec237c203b83d19f9ee949735d469d95950af469e83b8888752ce7d2b1965f9'],
  ['div11-fleet', '1fc62d3358805859b88fe1821eb2ace815cb6bba1d6ee263654da9554d3a5aed'],
]);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keys = ['calculationLibrary', 'calculationRevisions', 'contractTemplates'];
function plan({ calculationLibrary: library, calculationRevisions = [], contractTemplates = [] }) {
  validateCalculationLibrary(library);
  const removed = library.schedules.filter(row => defaults.has(row.id));
  if (removed.some(row => !row.divisionCodes.every(isRetiredDivision) || digest(row) !== defaults.get(row.id)) ||
      calculationRevisions.some(row => defaults.has(row.documentId)) || contractTemplates.some(row => defaults.has(row.financeId))) {
    throw new Error('Modified or referenced defaults require separate review.');
  }
  const next = { ...library, schedules: library.schedules.filter(row => !defaults.has(row.id)) };
  validateCalculationLibrary(next);
  return { next, preview: { ids: removed.map(row => row.id), bytes: Buffer.byteLength(JSON.stringify(library)) - Buffer.byteLength(JSON.stringify(next)), fingerprint: digest(library) } };
}

export async function retireDefaults(store, { apply, importsStopped, reviewed, backup } = {}) {
  const before = await store.read(keys);
  const { next, preview } = plan(before);
  if (!apply || !preview.ids.length) return preview;
  if (!importsStopped || reviewed !== preview.fingerprint || !backup) throw new Error('Offline maintenance and a reviewed preview are required.');
  const file = await open(backup, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(before.calculationLibrary)); await file.sync(); }
  finally { await file.close(); }
  if (!isDeepStrictEqual(JSON.parse(await readFile(backup, 'utf8')), before.calculationLibrary)) throw new Error('Backup verification failed.');
  await store.update(current => {
    if (plan(current).preview.fingerprint !== reviewed) throw new Error('Library changed during maintenance.');
    return { ...current, calculationLibrary: next };
  }, keys);
  if (!isDeepStrictEqual((await store.read(keys)).calculationLibrary, next)) throw new Error('Verification failed. Keep Finance stopped.');
  return { ...preview, verified: true };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
  const [, , action, stopped, reviewed, backup] = process.argv;
  const apply = action === '--apply';
  let store;
  try {
    if (action && (!apply || stopped !== '--imports-stopped' || !backup || !/^[a-f0-9]{64}$/.test(reviewed))) throw new Error('Invalid arguments.');
    const env = process.env;
    store = await openMongoFinanceModels({ uri: env.MONGO_URL_PROJECT_DATABASE, databaseName: env.MONGO_PROJECT_DATABASE,
      sourceUri: env.MONGO_URL_READ_ONLY, sourceDatabaseName: env.MONGO_READ_ONLY_DATABASE }, { initialize: apply, requireExisting: true });
    console.log(JSON.stringify(await retireDefaults(store, { apply, importsStopped: stopped === '--imports-stopped', reviewed, backup })));
  } catch {
    console.error('Schedule cleanup stopped. Verify the reviewed preview, backup, and current Finance library before continuing.');
    process.exitCode = 1;
  } finally { await store?.close(); }
}
