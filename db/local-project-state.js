import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export async function openLocalProjectState(dataDirectory) {
  await mkdir(dataDirectory, { recursive: true });
  const filename = path.join(dataDirectory, 'project-demo.json');
  let data;
  try {
    data = JSON.parse(await readFile(filename, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.users)) throw new Error('Unsupported data format.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read the local demo database. Existing data was not changed.');
    data = { version: 1, users: [] };
  }
  let queue = Promise.resolve();
  return {
    mode: 'demo',
    async read() { await queue; return structuredClone(data); },
    update(mutator) {
      const operation = queue.then(async () => {
        const next = await mutator(data);
        if (next === data) return;
        const temporary = `${filename}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, filename); data = next;
      });
      queue = operation.catch(() => {}); return operation;
    },
    async close() { await queue; },
  };
}
