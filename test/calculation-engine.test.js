import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { initialCalculationLibrary, calculationEngineView, agreementForSchedule, readCalculationDocument } from '../domain/calculation-engine.js';
import { WORKSPACE_DIVISION_CODES } from '../domain/workspace-scope.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';

const division = { id: '000000000000000000000001', code: 'DIV_10', name: 'Division 10', serviceType: 'standard' };
async function fixture(t) {
  const prefix = path.join(os.tmpdir(), 'compass-calculation-');
  const directory = await mkdtemp(prefix);
  assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, database: await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory }) };
}

test('division catalogs retain multiple variants and agreement choice follows explicit TUI terms, including per-trip TUI', () => {
  const library = initialCalculationLibrary();
  assert.equal(library.schedules.length, 21);
  const portland = calculationEngineView(library, division);
  assert.deepEqual(portland.schedules.map((row) => row.id), ['div10-day', 'div10-night']);
  assert.equal(portland.schedules[0].paymentBasis, 'Per trip');
  assert.equal(portland.schedules[0].agreementId, 'service-tui-2027');
  assert.equal(calculationEngineView(library, { ...division, code: 'DIV_6' }).schedules[0].agreementId, 'service-standard-2027');
  assert.equal(calculationEngineView(library, { ...division, code: 'DIV_11' }).schedules.length, 3);
  assert.deepEqual(calculationEngineView(library, { ...division, code: 'DIV_3GL' }).schedules.map((row) => row.id), ['div3-provider', 'div3-owner-operator']);
  assert.deepEqual(calculationEngineView(library, { ...division, code: 'DIV_10U' }).schedules.map((row) => row.id), ['div10-uber']);
  assert.equal(calculationEngineView(library, { ...division, code: 'DIV_NEW' }).schedules.length, 0);
  assert.equal(portland.paymentsEnabled, false);
  assert.throws(() => agreementForSchedule({ tuiMode: null }, library.agreements));
});

test('blank source rates and conflicting Division 5 versions remain explicit instead of becoming calculated defaults', () => {
  const library = initialCalculationLibrary();
  const extended = library.schedules.find((row) => row.id === 'div7-extended');
  assert.ok(extended.rates.every((row) => row.amountCents === null));
  assert.ok(extended.reviewNotes.length);
  const variants = calculationEngineView(library, { ...division, code: 'DIV_5' }).schedules;
  assert.equal(variants.length, 2);
  assert.ok(variants.every((row) => row.reviewNotes.length && row.status === 'template'));
  assert.ok(library.schedules.every((row) => !Object.hasOwn(row, 'effectiveFrom')));
});

test('calculation library persists once in project storage alongside accounts and payment dates, returning isolated copies', async (t) => {
  const { directory, database } = await fixture(t);
  await Promise.all([database.seedStaff({ username: 'teststaff', password: 'test-password' }), database.getCalculationLibrary(), database.getCalculationLibrary(), database.getPayCycleSchedule(2026)]);
  const filename = path.join(directory, 'project-demo.json');
  const before = await stat(filename);
  const data = JSON.parse(await readFile(filename, 'utf8'));
  assert.equal(data.users.length, 1); assert.ok(data.payCycles.length); assert.equal(data.calculationLibrary.schedules.length, 21);
  const first = await database.getCalculationLibrary(); first.schedules[0].tuiMode = 'non_tui';
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal((await reopened.getCalculationLibrary()).schedules[0].tuiMode, 'tui');
  assert.equal((await stat(filename)).mtimeMs, before.mtimeMs);
});

test('enabled calculation references render and cannot cross division scope or escape the allowlist', async () => {
  const library = initialCalculationLibrary();
  for (const schedule of library.schedules.filter(row => row.source && row.divisionCodes.some(code => WORKSPACE_DIVISION_CODES.includes(code) && code !== 'DIV_6'))) {
    const bytes = await readCalculationDocument(library, { ...division, code: schedule.divisionCodes[0] }, schedule.id);
    assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
  }
  for (const agreement of library.agreements) assert.ok(await readCalculationDocument(library, division, agreement.id));
  assert.equal(await readCalculationDocument(library, division, 'div11-provider'), null);
  assert.equal(await readCalculationDocument(library, division, '../.env'), null);
  const tampered = initialCalculationLibrary(); tampered.schedules.find((row) => row.id === 'div10-day').source.file = '../server/.env';
  await assert.rejects(readCalculationDocument(tampered, division, 'div10-day'), /needs review/);
});

test('staff-only calculation APIs scope templates and PDFs, validate divisions and isolate hours-source failures', async (t) => {
  const { database } = await fixture(t);
  await database.seedStaff({ username: 'teststaff', password: 'test-password' });
  let failHours = false;
  const app = createApp({ database, sessionSecret: 'a-test-only-secret-with-at-least-32-characters', divisionDirectory: { async listDivisions() { return [division]; } },
    contractHours: { async compare(id) { assert.equal(id, division.id); if (failHours) throw new Error('secret SQL credentials'); return { divisionId: id, rows: [] }; } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`, route = `/api/staff/divisions/${division.id}/calculation-engine`;
  for (const suffix of ['', '/documents/div10-day', '/contract-hours']) assert.equal((await fetch(base + route + suffix)).status, 401);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'teststaff', password: 'test-password', role: 'staff' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(base + route, { headers })).status, 200);
  const pdf = await fetch(base + route + '/documents/div10-day', { headers });
  assert.equal(pdf.status, 200); assert.match(pdf.headers.get('content-type'), /application\/pdf/);
  assert.equal((await fetch(base + route + '/documents/div11-provider', { headers })).status, 404);
  assert.equal((await fetch(base + route.replace(division.id, 'bad'), { headers })).status, 400);
  assert.equal((await fetch(base + route.replace(division.id, '000000000000000000000002'), { headers })).status, 404);
  assert.equal((await fetch(base + route, { headers, method: 'POST' })).status, 404);
  assert.equal((await fetch(base + route + '/contract-hours', { headers })).status, 200);
  failHours = true;
  const failure = await fetch(base + route + '/contract-hours', { headers }); assert.equal(failure.status, 503); assert.ok(!(await failure.text()).includes('secret SQL'));
  assert.equal((await fetch(base + route, { headers })).status, 200);
});
