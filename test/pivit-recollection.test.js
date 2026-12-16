import test from 'node:test';
import assert from 'node:assert/strict';
import { createPivitRecollection } from '../domain/pivit-recollection.js';
const division = { id: '000000000000000000000013', code: 'DIV_13' };
const cycle = { startDate: '2026-11-16', endDate: '2026-11-29' };
const env = { COMPASS_API_URL: 'https://compass.example/api', FINANCE_PIVIT_SYNC_KEY: 'fixture-shared-key-at-least-32-characters' };

test('recollection uses the existing Compass importer for the selected cycle, waits for publication and never calls Pivit directly', async () => {
  const calls = [], phases = [], waits = [];
  const source = createPivitRecollection({ env, wait: async value => waits.push(value), fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => calls.length === 1 ? { ticket: 'fixture' } : { status: calls.length === 2 ? 'pending' : 'complete' } };
  } });
  await source.refresh(division, cycle, phase => phases.push(phase));
  assert.equal(calls.length, 3); assert.deepEqual(waits, [3000]); assert.deepEqual(phases, ['pivit']);
  assert.equal(calls[0].url, 'https://compass.example/api/integrations/finance/pivit-sync');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.divisionId, division.id); assert.equal(body.dates.length, 14);
  assert.equal(body.dates[0], cycle.startDate); assert.equal(body.dates.at(-1), cycle.endDate);
  assert.equal(calls[0].options.redirect, 'error'); assert.ok(calls[0].options.signal);
  await source.refresh({ ...division, code: 'DIV_5' }, cycle); assert.equal(calls.length, 3);
});

test('invalid bridge configuration, incomplete publication, outages and long collection stay explicit without leaking credentials', async () => {
  await assert.rejects(createPivitRecollection({ env: { FINANCE_PIVIT_SYNC_KEY: env.FINANCE_PIVIT_SYNC_KEY } }).refresh(division, cycle), /address is missing or invalid/);
  await assert.rejects(createPivitRecollection({ env: { ...env, FINANCE_PIVIT_SYNC_KEY: 'short' } }).refresh(division, cycle), /must be at least 32 characters/);
  let count = 0;
  const source = createPivitRecollection({ env, timeoutMs: 6000, wait: async () => {}, fetchImpl: async () => ({ ok: true,
    json: async () => ++count === 1 ? { ticket: 'fixture' } : { status: 'pending' } }) });
  await assert.rejects(source.refresh(division, cycle), /still pending/);
  const failed = createPivitRecollection({ env, fetchImpl: async () => { throw new Error(env.FINANCE_PIVIT_SYNC_KEY); } });
  await assert.rejects(failed.refresh(division, cycle), error => !error.message.includes(env.FINANCE_PIVIT_SYNC_KEY) && /could not be reached/.test(error.message));
  const blocked = createPivitRecollection({ env, fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('/status')
    ? { status: 'failed', days: [{ date: '2026-11-18', status: 'blocked' }] } : { ticket: 'fixture' } }) });
  await assert.rejects(blocked.refresh(division, cycle), /could not publish.*2026-11-18/);
});

test('a Compass performance connection alone leaves the optional import bridge disabled', async () => {
  for (const name of ['compass_api', 'COMPASS_API']) {
    const calls = [];
    const config = { [name]: 'https://compass.example/api/network-success/performance', compass_key: 'read-only-token', FINANCE_PIVIT_SYNC_KEY: env.FINANCE_PIVIT_SYNC_KEY };
    await createPivitRecollection({ env: config, fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => calls.length === 1 ? { ticket: 'fixture' } : { status: 'complete' } };
    } }).refresh(division, cycle);
    assert.equal(calls[0].url, 'https://compass.example/api/integrations/finance/pivit-sync');
    assert.equal(calls[0].options.headers['X-Finance-Sync-Key'], env.FINANCE_PIVIT_SYNC_KEY);
    assert.equal(JSON.stringify(calls).includes('read-only-token'), false);
    delete config.FINANCE_PIVIT_SYNC_KEY;
    assert.equal(createPivitRecollection({ env: config }), null);
    assert.equal(createPivitRecollection({ env: { ...config, FINANCE_PIVIT_SYNC_KEY: '' } }), null);
  }
});

test('invalid explicit origins fail closed and refresh failures never expose upstream bodies', async () => {
  for (const origin of ['http://compass.example', 'https://user:password@compass.example', 'https://compass.example/?key=secret', 'https://compass.example/unknown']) {
    await assert.rejects(createPivitRecollection({ env: { ...env, COMPASS_API_URL: origin, compass_api: 'https://valid.example' }, fetchImpl: () => assert.fail('No request to invalid origin') }).refresh(division, cycle), /address is missing or invalid/);
  }
  for (const [status, message] of [[401, /key must match/], [403, /key must match/], [404, /unavailable on Compass/], [503, /could not complete/]]) {
    await assert.rejects(createPivitRecollection({ env, fetchImpl: async () => ({ ok: false, status, json: () => assert.fail('Never read upstream error content') }) }).refresh(division, cycle), message);
  }
});
