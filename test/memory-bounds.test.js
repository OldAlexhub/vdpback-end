import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EJSON, ObjectId, Decimal128, Binary, Long } from 'bson';
import { createWorkGate } from '../domain/work-gate.js';
import { encodeSourceValue } from '../db/source-codec.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { createWarehouseCompute } from '../domain/warehouse-compute.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('lower-allocation source encoding preserves existing hashes and BSON values', () => {
  const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  const clean = value => Array.isArray(value) ? value.map(clean) : value && Object.getPrototypeOf(value) === Object.prototype
    ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && typeof item !== 'function').map(([key, item]) => [key, clean(item)])) : value;
  const fixture = { z: new Date('2026-12-06'), a: new ObjectId('000000000000000000000001'), query: { $in: [1, 1.25, -2, null, false], $gte: new Date('2026-10-01') },
    omitted: undefined, unused: () => {}, array: [undefined, new Date('2026-12-01')], decimal: Decimal128.fromString('1.20'), long: Long.fromString('9223372036854775800'), binary: new Binary(Buffer.from([1,2])), regex: /div/i, '': 'empty key' };
  assert.equal(encodeSourceValue(fixture), JSON.stringify(sorted(EJSON.serialize(clean(fixture), { relaxed: false }))));
});

test('work gate limits concurrent allocations, rejects excess backlog, preserves request context and recovers after failure', async () => {
  const gate = createWorkGate({ maxQueued: 2 }), context = new AsyncLocalStorage();
  let release, active = 0, peak = 0;
  const run = value => context.run(value, () => gate(async () => {
    active++; peak = Math.max(peak, active);
    try { assert.equal(context.getStore(), value); if (value === 1) await new Promise(resolve => { release = resolve; }); if (value === 2) throw new Error('fixture'); return value; }
    finally { active--; }
  }));
  const first = run(1), failed = run(2), third = run(3);
  const rejected = assert.rejects(failed, /fixture/);
  await assert.rejects(run(4), /busy/);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release(); assert.deepEqual(await Promise.all([first, third]), [1, 3]); await rejected;
  assert.equal(peak, 1); assert.equal(await run(5), 5);
});

const raw = (division, padding = '') => ({ division: { _id: division, code: 'DIV_13', type: 'standard' }, operators: [], vehicles: [], providers: [], entries: [], uberDays: [], issues: [], routes: [{ _id: 'route', code: padding }] });
test('division cache evicts by size and count without truncating returned reporting data', async () => {
  const calls = [], period = { from: '2026-10-01', to: '2026-12-06' };
  const warehouse = createWarehouseService({ source: { async loadSnapshot(id) { calls.push(id); return raw(id, id === 'large' ? 'x'.repeat(9 * 1024 * 1024) : id === 'normal' ? 'x'.repeat(5 * 1024 * 1024) : ''); } } });
  for (const id of ['a', 'b', 'c', 'd', 'a']) await warehouse.directory(id, period);
  assert.equal(calls.filter(id => id === 'a').length, 2);
  await warehouse.directory('large', period); await warehouse.directory('large', period);
  assert.equal(calls.filter(id => id === 'large').length, 2);
  await warehouse.directory('a', period);
  assert.equal(calls.filter(id => id === 'a').length, 2, 'oversized reports must retain useful small histories');
  await warehouse.directory('normal', period); await warehouse.directory('normal', period);
  assert.equal(calls.filter(id => id === 'normal').length, 1, 'normal division histories should fit without repeated reloads');
});

test('workers recycle after their job budget and close without leaving queued calculations unresolved', async () => {
  const compute = createWarehouseCompute({ jobsPerWorker: 1 });
  const period = { from: '2026-10-01', to: '2026-12-06' };
  for (const id of ['a', 'b', 'c']) assert.equal((await compute.compute('snapshot', { raw: raw(id), period })).division._id, id);
  const waiting = compute.compute('snapshot', { raw: raw('d'), period });
  const rejection = assert.rejects(waiting, /closed/);
  await compute.close(); await rejection;
  await assert.rejects(compute.compute('snapshot', {}), /closed/);
});

test('the production module graph handles repeated multi-division calculations within the memory budget', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=128', '--max-semi-space-size=4', 'scripts/memory-smoke.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 60000,
  });
  const result = JSON.parse(stdout.trim());
  assert.equal(result.histories, 36); assert.equal(result.rowsProcessed, 43200);
  assert.ok(result.peakRssMiB < 400);
});
