import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';

const now = new Date('2026-12-04T02:00:00Z'); // Still December 3 in New York.
const division = { id: '000000000000000000000001', code: 'DIV_3', name: 'Dallas ADA' };
const actor = { id: 'staff-id', displayName: 'Test Staff', username: 'teststaff' };
const documentId = 'div3-provider';
const library = initialCalculationLibrary();
const payload = (effectiveFrom = '2026-12-10', expectedRevisionId = null, amount = '35.25') => ({ effectiveFrom, expectedRevisionId, reason: 'Annual rate update',
  terms: { name: 'Provider', tuiMode: 'tui', paymentBasis: 'Hourly', notes: 'Updated contract terms', rates: [{ label: 'Core rate', unit: 'hour', amount }] } });
const make = (revisions, input, extra = {}) => createCalculationRevision({ library, division, documentId, revisions, input, actor, now, ...extra });
const view = (revisions, on, selectedDivision = division) => calculationEngineView(library, selectedDivision, { revisions, on, today: '2026-12-03' });
const schedule = (revisions, on, selectedDivision) => view(revisions, on, selectedDivision).schedules.find((row) => row.id === documentId);
async function databaseFixture(t) {
  const prefix = path.join(os.tmpdir(), 'compass-revisions-');
  const directory = await mkdtemp(prefix);
  assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, database: await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory }) };
}

test('effective dates preserve earlier rates, scheduled boundaries, and independent division terms', () => {
  const original = structuredClone(library);
  const first = make([], payload());
  const later = make([first], payload('2027-01-01', first.id, '38.50'));
  const rows = [first, later];
  assert.equal(schedule(rows, '2026-12-09').selectedRevision.id, 'original');
  assert.deepEqual(schedule(rows, '2026-10-01').rates, schedule([], '2026-10-01').rates);
  assert.equal(schedule(rows, '2026-12-10').rates[0].amountCents, 3525);
  assert.equal(schedule(rows, '2026-12-31').selectedRevision.effectiveThrough, '2026-12-31');
  assert.equal(schedule(rows, '2027-01-01').rates[0].amountCents, 3850);
  assert.equal(schedule(rows, '2026-12-10', { ...division, id: '000000000000000000000002', code: 'DIV_3GL' }).selectedRevision.id, 'original');
  assert.deepEqual(library, original);
});

test('same-date corrections append an audited copy without changing the original or later scheduled versions', () => {
  const first = make([], payload());
  const later = make([first], payload('2027-01-01', first.id, '38.50'));
  const before = structuredClone([first, later]);
  const corrected = make([first, later], payload('2026-12-10', later.id, '36.10'));
  const result = schedule([first, later, corrected], '2026-12-10');
  assert.equal(result.rates[0].amountCents, 3610);
  assert.equal(corrected.correctionOf, first.id);
  assert.equal(result.history.find((row) => row.id === first.id).superseded, true);
  assert.equal(result.history.find((row) => row.id === first.id).terms.rates[0].amountCents, 3525);
  assert.equal(schedule([first, later, corrected], '2027-01-01').selectedRevision.id, later.id);
  assert.deepEqual([first, later], before);
  assert.deepEqual(corrected.createdBy, { id: actor.id, name: actor.displayName });
});

test('dates, amounts, conflict tokens and scopes are validated; blank and zero remain distinct', () => {
  for (const date of ['2026-12-02', '2026-02-30', '2027-02-29', '2026-13-01', 'today', '2101-01-01']) assert.throws(() => make([], payload(date)));
  assert.equal(make([], payload('2026-12-03')).effectiveFrom, '2026-12-03');
  for (const amount of ['-1', '1.001', '1e3', 'NaN', 25, null, '1000000']) assert.throws(() => make([], payload('2026-12-10', null, amount)));
  assert.equal(make([], payload('2026-12-10', null, '')).terms.rates[0].amountCents, null);
  assert.equal(make([], payload('2026-12-10', null, '0')).terms.rates[0].amountCents, 0);
  assert.throws(() => make([], payload(), { documentId: 'div11-provider' }), (error) => error.status === 404);
  const first = make([], payload());
  assert.throws(() => make([first], payload()), (error) => error.status === 409);
});

test('agreement amendments and TUI matching are resolved for the same effective date', () => {
  const update = payload(); update.terms.tuiMode = 'non_tui';
  const rateVersion = make([], update);
  const amendment = make([rateVersion], { effectiveFrom: '2026-12-10', expectedRevisionId: null, reason: 'Update agreement terms', terms: { name: 'Standard agreement', tuiMode: 'non_tui', notes: 'Amended notice period: 30 days' } }, { documentId: 'service-standard-2027' });
  const result = view([rateVersion, amendment], '2026-12-10');
  assert.equal(result.schedules[0].agreementId, 'service-standard-2027');
  assert.deepEqual(result.agreements.find((row) => row.id === 'service-standard-2027').notes, ['Amended notice period: 30 days']);
  assert.equal(view([rateVersion, amendment], '2026-12-09').schedules[0].agreementId, 'service-tui-2027');
  assert.equal(view([rateVersion, amendment], '2026-12-09').agreements.find((row) => row.id === 'service-standard-2027').selectedRevision.id, 'original');
});

test('serialized saves prevent lost updates and retain immutable snapshots across database reopen', async (t) => {
  const { database, directory } = await databaseFixture(t);
  const save = () => database.saveCalculationRevision({ division, documentId, input: payload(), actor, now });
  const results = await Promise.allSettled([save(), save()]);
  assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1);
  assert.equal(results.find((row) => row.status === 'rejected').reason.status, 409);
  await database.getPayCycleSchedule(2026);
  const saved = await database.getCalculationRevisions(); saved[0].terms.rates[0].amountCents = 1;
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal((await reopened.getCalculationRevisions())[0].terms.rates[0].amountCents, 3525);
  assert.deepEqual(await reopened.getCalculationLibrary(), library);
});

test('revision API requires staff, scopes writes, resolves dated reads and rejects stale or backdated saves', async (t) => {
  const { database } = await databaseFixture(t);
  await database.seedStaff({ username: 'teststaff', password: 'test-password' });
  const server = createApp({ database, sessionSecret: 'test-only-session-secret-at-least-32-characters', divisionDirectory: { async listDivisions() { return [division]; } }, now: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = `${base}/api/staff/divisions/${division.id}/calculation-engine`;
  const endpoint = `${route}/documents/${documentId}/revisions`;
  const headers = { 'Content-Type': 'application/json' };
  const post = (body, url = endpoint, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await post(payload())).status, 401);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'teststaff', password: 'test-password', role: 'staff' }) });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(payload(), endpoint, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(payload('2026-12-02'))).status, 400);
  assert.equal((await post(payload(), endpoint.replace(documentId, 'div11-provider'))).status, 404);
  const saved = await post(payload()); assert.equal(saved.status, 201);
  assert.ok((await saved.json()).revisionId);
  assert.equal((await post(payload())).status, 409);
  const current = await (await fetch(route + '?on=2026-12-09', { headers })).json();
  const updated = await (await fetch(route + '?on=2026-12-10', { headers })).json();
  assert.equal(current.schedules[0].selectedRevision.id, 'original');
  assert.equal(updated.schedules[0].rates[0].amountCents, 3525);
  assert.equal((await fetch(route + '?on=2026-02-30', { headers })).status, 400);
  assert.equal((await database.getCalculationRevisions()).length, 1);
});
