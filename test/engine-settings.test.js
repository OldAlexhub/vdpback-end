import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { initialCalculationLibrary, calculationEngineView, createEngine, readCalculationDocument } from '../domain/calculation-engine.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { statementTerms, providerStatementData, buildStatement } from '../domain/provider-statements.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';

const now = new Date('2026-12-03T15:00:00Z');
const division = { id: '000000000000000000000001', code: 'DIV_3', name: 'Division 3', serviceType: 'standard' };
const actor = { id: 'staff', displayName: 'Test Staff' };
const providerA = '00000000000000000000000a', providerB = '00000000000000000000000b';
const library = initialCalculationLibrary();
const payload = (providerId = null, effectiveFrom = '2026-12-03', expectedRevisionId = null, amount = '30.00') => ({ providerId, effectiveFrom, expectedRevisionId, reason: 'Provider rate settings', terms: {
  name: 'Custom hourly engine', paymentBasis: 'hour', tuiMode: 'non_tui', notes: '', contractReference: 'Contract reference for later verification',
  rules: { model: 'hour', baseMiles: 5, flatMiles: 8 }, rates: [{ label: 'Any descriptive rate name', role: 'core', unit: 'hour', amount }],
} });
const make = (revisions, input, documentId = 'div3-provider', selectedLibrary = library) => createCalculationRevision({ library: selectedLibrary, division, documentId, revisions, input, actor, now });
const view = (revisions, providerId = null, on = '2026-12-03', selectedLibrary = library) => calculationEngineView(selectedLibrary, division, { revisions, providerId, on, today: '2026-12-03' });
const engine = (result, id = 'div3-provider') => result.schedules.find((row) => row.id === id);
const cycle = { id: 'test-cycle', startDate: '2026-12-03', endDate: '2026-12-16' };
function calculated(terms, facts = [{ id: 'work', date: '2026-12-03', providerId: providerA, operatorId: 'operator', completedTrips: 2, revenueHours: 8, serviceHours: 8, otp: { numerator: 2, denominator: 2 } }], inputs = null) {
  const snapshot = { division: { type: 'standard' }, period: { from: cycle.startDate, to: cycle.endDate }, providers: [{ id: providerA, name: 'Provider A' }], operators: [{ id: 'operator', name: 'Operator' }], facts, events: [] };
  const data = providerStatementData(snapshot, providerA, { status: 'available', operators: [{ operatorId: 'operator', identityLinked: true, rows: [], review: {} }] });
  return calculateStatement(data, snapshot, inputs, terms);
}

test('a new engine has no document dependency, calculates with renamed rate labels, and starts on its creation date', async () => {
  const created = createEngine({ library, division, actor, now, input: { name: 'Independent engine', model: 'hour', tuiMode: 'non_tui', effectiveFrom: '2026-12-03' } });
  const customLibrary = { ...library, schedules: [...library.schedules, created] };
  assert.equal(created.source, null);
  assert.equal(created.rates[0].amountCents, null);
  assert.equal(engine(view([], null, '2026-12-02', customLibrary), created.id), undefined);
  const filled = make([], payload(), created.id, customLibrary);
  assert.equal(engine(view([filled], null, '2026-12-03', customLibrary), created.id).selectedRevision.id, filled.id);
  const terms = statementTerms(customLibrary, [filled], division, cycle, created.id, providerA);
  const result = calculated(terms);
  assert.equal(result.calculation.estimatedCoreCents, 24000);
  assert.equal(terms[0].schedule.source, null);
  assert.equal(await readCalculationDocument(customLibrary, division, created.id), null);
  const future = createEngine({ library, division, actor, now, input: { name: 'Future', model: 'trip', tuiMode: 'non_tui', effectiveFrom: '2026-12-10' } });
  assert.throws(() => make([], payload(), future.id, { ...library, schedules: [...library.schedules, future] }), /initial start date/);
});

test('provider rates are isolated, inherit defaults until assigned, and remain pinned across later default changes', () => {
  const defaults = make([], payload(null, '2026-12-03', null, '31'));
  const assigned = make([defaults], payload(providerA, '2026-12-05', null, '40'));
  const second = make([defaults, assigned], payload(providerB, '2026-12-05', null, '45'));
  const nextDefault = make([defaults, assigned, second], payload(null, '2026-12-06', defaults.id, '33'));
  const rows = [defaults, assigned, second, nextDefault], original = structuredClone(rows);
  assert.equal(engine(view(rows, providerA, '2026-12-04')).rates[0].amountCents, 3100);
  assert.equal(engine(view(rows, providerA, '2026-12-04')).inherited, true);
  assert.equal(engine(view(rows, providerA, '2026-12-06')).rates[0].amountCents, 4000);
  assert.equal(engine(view(rows, providerB, '2026-12-06')).rates[0].amountCents, 4500);
  assert.equal(engine(view(rows, null, '2026-12-06')).rates[0].amountCents, 3300);
  assert.deepEqual(rows, original);
});

test('provider engine switches and agreement versions resolve by date, including same-day corrections and stale tokens', () => {
  const first = make([], payload(providerA));
  const second = make([first], payload(providerA, '2026-12-10', first.id, '40'), 'div3-owner-operator');
  assert.throws(() => make([first, second], payload(providerA, '2026-12-10', first.id, '45')), (error) => error.status === 409);
  const correction = make([first, second], payload(providerA, '2026-12-10', second.id, '45'));
  const agreement = make([first, second, correction], { providerId: providerA, effectiveFrom: '2026-12-08', expectedRevisionId: null, reason: 'Provider service terms', terms: { name: 'Provider terms', tuiMode: 'non_tui', notes: 'Provider-specific service terms' } }, 'service-standard-2027');
  const rows = [first, second, correction, agreement];
  assert.equal(view(rows, providerA, '2026-12-09').activeEngineId, 'div3-provider');
  assert.equal(view([first, second], providerA, '2026-12-10').activeEngineId, 'div3-owner-operator');
  assert.equal(view(rows, providerA, '2026-12-10').activeEngineId, 'div3-provider');
  const terms = statementTerms(library, rows, division, cycle, 'div3-owner-operator', providerA);
  assert.deepEqual(terms.map((row) => [row.from, row.through]), [['2026-12-03', '2026-12-07'], ['2026-12-08', '2026-12-09'], ['2026-12-10', '2026-12-16']]);
  assert.equal(terms[0].schedule.revisionId, first.id);
  assert.equal(terms[1].agreement.revisionId, agreement.id);
  assert.equal(terms[2].schedule.revisionId, correction.id);
  assert.equal(terms[2].schedule.scope, 'provider');
  assert.equal(statementTerms(library, rows, division, cycle, '', providerB).length, 0);
  const pinned = buildStatement({ division, cycle, data: calculated(terms), terms });
  const before = structuredClone(pinned);
  rows.push(make(rows, payload(providerA, '2026-12-10', correction.id, '50')));
  statementTerms(library, rows, division, cycle, '', providerA);
  assert.deepEqual(pinned, before);
});

test('a future additional engine does not remove automatic selection of the sole historical engine', () => {
  const selectedDivision = { ...division, code: 'DIV_8' };
  const created = createEngine({ library, division: selectedDivision, actor, now, input: { name: 'Future', model: 'trip', tuiMode: 'non_tui', effectiveFrom: '2026-12-10' } });
  const terms = statementTerms({ ...library, schedules: [...library.schedules, created] }, [], selectedDivision, cycle, '', providerA);
  assert.equal(terms[0].schedule.id, 'div8-provider');
  assert.equal(terms[0].through, '2026-12-09');
});

test('rate purposes, units, mileage boundaries and division hours methods are validated', () => {
  const invalid = (change) => { const input = payload(); change(input.terms); assert.throws(() => make([], input)); };
  invalid((terms) => terms.rates.push({ ...terms.rates[0], label: 'Duplicate core' }));
  invalid((terms) => terms.rates[0].unit = 'trip');
  invalid((terms) => delete terms.rates[0].role);
  invalid((terms) => terms.rules.model = 'distance');
  invalid((terms) => { terms.rules.model = 'online hour'; terms.rates[0].unit = 'online hour'; });
  invalid((terms) => { terms.rules.baseMiles = 10; terms.rules.flatMiles = 5; });
  const input = payload(); input.terms.rules = { model: 'distance', baseMiles: 3, flatMiles: 6 };
  input.terms.rates = [{ label: 'Base', role: 'core', unit: 'trip', amount: '10' }, { label: 'Middle', role: 'middle_band', unit: 'trip', amount: '15' }, { label: 'Extra', role: 'excess_mile', unit: 'mile', amount: '2' }];
  const revised = make([], input);
  const terms = statementTerms(library, [revised], division, cycle, 'div3-provider');
  const facts = [{ id: 'work', date: cycle.startDate, providerId: providerA, operatorId: 'operator', source: 'pivit', dutyId: 'duty', completedTrips: 3, revenueHours: 1, otp: { numerator: 3, denominator: 3 } }];
  const inputs = { pivitDays: [{ serviceDate: cycle.startDate, collectedAt: '2026-12-04T01:00:00Z', publishedAt: '2026-12-04T02:00:00Z', publishedLedgerRows: [{ provider: providerA, operator: 'operator', runCutDay: 'duty', tripRecords: [1, 2, 3].map((id) => ({ sourceTripId: id, tripStatus: 'performed' })) }], trips: [3, 6, 7].map((miles, index) => ({ tripNumber: index + 1, googleCalculatedMileage: miles })) }] };
  assert.equal(calculated(terms, facts, inputs).calculation.estimatedCoreCents, 4200);
});

test('API creates document-free engines and validates provider division scope; persisted versions survive reopening', async (t) => {
  const prefix = path.join(os.tmpdir(), 'compass-engine-settings-');
  const directory = await mkdtemp(prefix);
  assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await database.seedStaff({ username: 'staff', password: 'test-password' });
  const warehouse = { async directory(id) { assert.equal(id, division.id); return { providers: [{ id: providerA, name: 'Provider A' }] }; } };
  const server = createApp({ database, warehouse, sessionSecret: 'test-only-secret-with-more-than-32-characters', divisionDirectory: { async listDivisions() { return [division]; } }, now: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`, route = `${base}/api/staff/divisions/${division.id}/calculation-engine`;
  const headers = { 'Content-Type': 'application/json' };
  const post = (url, body, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await post(route + '/engines', {})).status, 401);
  const login = await post(base + '/api/auth/login', { username: 'staff', password: 'test-password', role: 'staff' });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  const newEngine = { name: 'Independent', model: 'hour', tuiMode: 'non_tui', effectiveFrom: '2026-12-03' };
  assert.equal((await post(route + '/engines', newEngine, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const response = await post(route + '/engines', newEngine); assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal((await fetch(route + '/documents/' + created.id, { headers })).status, 404);
  const choices = await (await fetch(route + '/providers', { headers })).json();
  assert.deepEqual(choices.providers, [{ id: providerA, name: 'Provider A' }]);
  const endpoint = route + '/engines/' + created.id + '/versions';
  assert.equal((await post(endpoint, payload(providerB))).status, 404);
  assert.equal((await fetch(route + '?providerId=' + providerB, { headers })).status, 404);
  assert.equal((await post(endpoint, payload(providerA))).status, 201);
  assert.equal((await post(endpoint, payload(providerA))).status, 409);
  const providerView = await (await fetch(route + '?providerId=' + providerA, { headers })).json();
  assert.equal(providerView.activeEngineId, created.id);
  assert.equal(engine(providerView, created.id).rates[0].amountCents, 3000);
  const defaultView = await (await fetch(route, { headers })).json();
  assert.equal(engine(defaultView, created.id).rates[0].amountCents, null);
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal((await reopened.getCalculationLibrary()).schedules.find((row) => row.id === created.id).source, null);
  assert.equal((await reopened.getCalculationRevisions())[0].providerId, providerA);
});
