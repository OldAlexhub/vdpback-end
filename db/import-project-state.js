import { isDeepStrictEqual } from 'node:util';
import { encodeProjectState } from './mongo-project-state.js';

export function importSummary(data) {
  encodeProjectState(data);
  return Object.fromEntries(Object.entries(data).filter(([, value]) => Array.isArray(value)).map(([key, value]) => [key, value.length]));
}
export async function importProjectState(storage, source) {
  importSummary(source);
  await storage.update(current => {
    if (isDeepStrictEqual(current, source)) return current;
    if (!isDeepStrictEqual(current, { version: 1, users: [] })) throw new Error('The cloud project already contains data. Import stopped without overwriting it.');
    return structuredClone(source);
  });
  if (!isDeepStrictEqual(await storage.read(), source)) throw new Error('Project import verification failed. Do not remove the local file.');
  return importSummary(source);
}
