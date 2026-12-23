import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { financialProvider, financialRecordsForOperator, providerStatementData, statementTerms, buildStatement } from '../domain/provider-statements.js';
import { generatePayCycles } from '../domain/pay-cycles.js';
import { initialCalculationLibrary } from '../domain/calculation-engine.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';
import { createWarehouseService } from '../domain/warehouse-service.js';

const division = { id: '000000000000000000000001', code: 'DIV_3', name: 'Test division', serviceType: 'standard' };
const providerId = '000000000000000000000002';
const operatorId = '000000000000000000000003';
const cycle = generatePayCycles(2026).find((row) => row.startDate === '2026-11-16');
const now = new Date('2026-12-03T15:00:00Z');
const actor = { id: 'test-staff', displayName: 'Test Staff' };
const library = initialCalculationLibrary();
const fact = (fields = {}) => ({ operatorId, providerId, date: '2026-11-16', completedTrips: 10, source: 'pivit', otp: { numerator: 9, denominator: 10 }, ...fields });
function sourceData() {
  return { period: { from: cycle.startDate, to: cycle.endDate }, providers: [{ id: providerId, name: 'Test Provider' }],
    operators: [{ id: operatorId, name: 'Test Operator', providerId: 'new-provider', mobile: 'private' }],
    facts: [fact(), fact({ date: '2026-11-17', providerId: 'new-provider', completedTrips: 90 })], events: [] };
}
const row = (fields = {}) => ({ id: 'bonus', date: '2026-11-16', amountCents: 1000, treatment: 'credit', category: 'bonuses', ...fields });
const financial = (rows) => ({ status: 'available', operators: [{ operatorId, rows, identityLinked: true, review: {} }] });
const statement = (data = providerStatementData(sourceData(), providerId, financial([row()]))) => buildStatement({ division, cycle, data, terms: statementTerms(library, [], division, cycle, 'div3-provider') });

test('statement activity and money follow dated provider ownership, never the current roster', () => {
  const data = sourceData();
  const result = providerStatementData(data, providerId, financial([row(), row({ id: 'other-owner', date: '2026-11-17' }), row({ id: 'unknown-date', date: '2026-11-18' }), row({ id: 'cross-provider-period', periodStart: '2026-11-16', periodEnd: '2026-11-17' })]));
  assert.equal(result.summary.completedTrips, 10);
  assert.equal(result.operators[0].summary.completedTrips, 10);
  assert.equal(result.adjustments.length, 1);
  assert.equal(result.financial.ownershipReview, 2);
  assert.equal(result.totals.creditsCents, 1000);
  assert.equal(result.totals.netCents, null);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(financialProvider([fact(), fact({ providerId: null })], operatorId, row()), null);
});

test('unknown amounts, financial outages, refunds and toll expenses retain their meaning', () => {
  const result = providerStatementData(sourceData(), providerId, financial([row(), row(), row({ id: 'refund-reversal', amountCents: -138, category: 'tolls' }), row({ id: 'toll', amountCents: 500, treatment: 'expense', category: 'tolls' }), row({ id: 'unknown', amountCents: null, treatment: 'deduction' })]));
  assert.equal(result.adjustments.length, 4);
  assert.equal(result.totals.creditsCents, 862);
  assert.equal(result.totals.tollExpensesCents, 500);
  assert.equal(result.totals.deductionsCents, null);
  assert.equal(providerStatementData(sourceData(), providerId).totals.creditsCents, null);
  const duplicate = providerStatementData(sourceData(), providerId, financial([row(), row({ amountCents: 999 })]));
  assert.equal(duplicate.adjustments.length, 0);
});

test('independent statements exclude confirmed later-company adjustments while keeping mixed and unknown ownership pending', () => {
  const payee = { type: 'operator', id: operatorId, name: 'Owner', sourceProviderIds: [providerId] };
  const result = providerStatementData(sourceData(), null, financial([row(), row({ id: 'later-company', date: '2026-11-17' }),
    row({ id: 'unknown', date: '2026-11-18' }), row({ id: 'mixed', periodStart: '2026-11-16', periodEnd: '2026-11-17' })]), payee);
  assert.deepEqual(result.adjustments.map(row => row.id), ['bonus']);
  assert.equal(result.financial.ownershipReview, 2);
  assert.deepEqual(result.financial.ownershipRecords.map(row => row.id), ['unknown', 'mixed']);
});

test('non-working-day Orion adjustments use dated provider history and retain its provenance', () => {
  const data = { ...sourceData(), division: { _id: division.id, code: 'DIV_13' } };
  const input = { available: true, linksAvailable: true,
    operatorLinks: [{ sourceId: 'source-operator', profiles: [{ entityId: operatorId, divisionId: division.id }] }],
    providerLinks: [{ orionId: 'source-provider', profiles: [{ entityId: providerId, division: division.id }] }],
    operators: [{ id: 'source-operator', providerId: 'old-provider', divisionID: '13 - ATX', request_date: '2026-10-20', ingestion_date: '2026-12-01' },
      { id: 'source-operator', providerId: 'source-provider', divisionID: '13 - ATX', request_date: '2026-10-26', ingestion_date: '2026-11-30' }] };
  const rows = ['2026-11-01', '2026-11-15', '2026-11-29'].map(date => row({ id: date, date, amountCents: 25000, treatment: 'deduction', source: 'Orion' }));
  const result = providerStatementData(data, providerId, financial(rows), null, input);
  assert.equal(result.totals.deductionsCents, 75000);
  assert.equal(result.adjustments.length, 3);
  assert.equal(result.financial.ownershipReview, 0);
  assert.equal(result.adjustments[0].ownershipEvidence.sourceProviderId, 'source-provider');
  assert.match(result.adjustments[0].ownershipEvidence.reports[0], /^2026-10-26/);
  assert.equal(data.operators[0].providerId, 'new-provider', 'current roster must not assign money');

  const future = structuredClone(input); future.operators = [{ ...input.operators[1], request_date: '2026-12-01' }];
  const ambiguous = structuredClone(input); ambiguous.operators.push({ ...input.operators[1], providerId: 'conflicting-provider' });
  const wrongDivision = structuredClone(input); wrongDivision.operators = [{ ...input.operators[1], divisionID: '6 - FL' }];
  const ambiguousLink = structuredClone(input); ambiguousLink.operatorLinks[0].profiles.push({ entityId: 'another-operator', divisionId: division.id });
  for (const unsafe of [null, future, ambiguous, wrongDivision, ambiguousLink, { ...input, available: false }]) {
    const excluded = providerStatementData(data, providerId, financial(rows), null, unsafe);
    assert.equal(excluded.adjustments.length, 0);
    assert.equal(excluded.financial.ownershipRecords.length, 3);
    assert.equal(excluded.financial.ownershipRecords[0].amountCents, 25000);
  }
  const conflicting = { ...data, facts: [fact({ date: '2026-11-29' }), fact({ date: '2026-11-29', providerId: null })] };
  assert.equal(providerStatementData(conflicting, providerId, financial([rows[2]]), null, input).adjustments.length, 0);
  assert.equal(providerStatementData(data, providerId, financial([{ ...rows[2], periodStart: rows[2].date, periodEnd: rows[2].date }]), null, input).adjustments.length, 0);
  assert.equal(providerStatementData(data, providerId, financial([{ ...rows[2], source: 'SunPass' }]), null, input).adjustments.length, 0);
});

test('provider financial review counts a shared unmatched transaction once and preserves its exact reason', () => {
  const item = { id: 'sunpass:123', reference: '123', date: '2026-11-16', amountCents: 138, reason: 'Toll outside trip times.' };
  const data = sourceData();
  const result = providerStatementData(data, providerId, { status: 'available', operators: [operatorId, 'other'].map(operatorId => ({ operatorId, rows: [], review: { tolls: 1 }, reviewRecords: [item] })) });
  assert.equal(result.financial.sourceReview, 1);
  assert.equal(result.financial.reviewRecords.length, 1);
  assert.equal(result.financial.reviewRecords[0].reason, item.reason);
});

test('batch financial reads preserve whole source groups without counting other operators as review failures', () => {
  const identities = [{ kind: 'operator', sourceId: 'operator-source', profiles: [{ entityId: operatorId }] }];
  const data = sourceData(); data.facts[0].uberDriverUuid = 'driver';
  const raw = { orion: [{ id: 'corrected', operatorId: 'operator-source' }, { id: 'corrected', operatorId: 'other-source' }, { id: 'unrelated', operatorId: 'other-source' }],
    uberTolls: [{ driver_uuid: 'driver', amount: 1 }, { driver_uuid: 'unrelated', amount: 2 }] };
  const scoped = financialRecordsForOperator(raw, data, data, identities, operatorId);
  assert.equal(scoped.orion.length, 2);
  assert.equal(scoped.uberTolls.length, 1);
});

test('daily toll review follows dated vehicle activity when an operator changes providers', () => {
  const data=sourceData();data.facts=data.facts.map(row=>({...row,vehicleId:'vehicle'}));
  const item={id:'sunpass:524',date:'2026-11-17',category:'tolls',amountCents:153,unconfirmedOperator:true,candidateVehicleIds:['vehicle']};
  const source={status:'available',operators:[{operatorId,rows:[],identityLinked:true,review:{tolls:1},reviewRecords:[item]}]};
  const oldProvider=providerStatementData(data,providerId,source);
  assert.equal(oldProvider.financial.reviewRecords.length,0);assert.equal(oldProvider.financial.sourceReview,0);
  const newProvider=providerStatementData({...data,providers:[...data.providers,{id:'new-provider',name:'New Provider'}]},'new-provider',source);
  assert.equal(newProvider.financial.reviewRecords.length,1);assert.equal(newProvider.totals.tollExpensesCents,0);
});

test('statement references split at both rate and agreement boundaries and preserve original hashes', () => {
  const revision = createCalculationRevision({ library, revisions: [], division, documentId: 'div3-provider', actor,
    now: new Date('2026-11-16T15:00:00Z'), input: { effectiveFrom: '2026-11-20', expectedRevisionId: null, reason: 'New rate',
      terms: { name: 'Updated rate', tuiMode: 'tui', paymentBasis: 'hourly', notes: '', rates: [{ label: 'Core', amount: '36.50', unit: 'hour' }] } } });
  const agreementId = library.agreements.find((record) => record.tuiMode === 'tui').id;
  const agreement = createCalculationRevision({ library, revisions: [revision], division, documentId: agreementId, actor,
    now: new Date('2026-11-16T15:00:00Z'), input: { effectiveFrom: '2026-11-23', expectedRevisionId: null, reason: 'Terms amendment', terms: { name: 'Updated agreement', tuiMode: 'tui', notes: 'New notice terms' } } });
  const segments = statementTerms(library, [revision, agreement], division, cycle, 'div3-provider');
  assert.deepEqual(segments.map((segment) => [segment.from, segment.through]), [['2026-11-16', '2026-11-19'], ['2026-11-20', '2026-11-22'], ['2026-11-23', '2026-11-29']]);
  assert.equal(segments[1].schedule.revisionId, revision.id);
  assert.equal(segments[2].agreement.revisionId, agreement.id);
  assert.match(segments[0].schedule.source.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => statementTerms(library, [], division, cycle, 'div14-uber'), /this division/);
});

async function databaseFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'compass-statements-'));
  t.after(async () => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('compass-statements-')); await rm(directory, { recursive: true, force: true }); });
  return { directory, database: await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory }) };
}

test('concurrent saves are idempotent and one updating draft survives reopen', async (t) => {
  const { database, directory } = await databaseFixture(t);
  const first = statement();
  const saves = await Promise.all([database.saveStatement(first, actor, now), database.saveStatement(first, actor, now)]);
  assert.equal(saves[0].id, saves[1].id);
  const changed = statement(providerStatementData(sourceData(), providerId, financial([row({ amountCents: 2000 })])));
  const second = await database.saveStatement(changed, actor, now);
  assert.equal(second.version, 2);
  assert.equal(second.id, saves[0].id);
  first.terms[0].schedule.rates[0].amountCents = 1;
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal((await reopened.getStatement(division.id, saves[0].id)).totals.creditsCents, 2000);
  assert.notEqual((await reopened.getStatement(division.id, saves[0].id)).terms[0].schedule.rates[0].amountCents, 1);
  assert.equal(await reopened.getStatement('other-division', saves[0].id), null);
  assert.equal((await reopened.listStatements(division.id)).length, 1);
});

test('statement API enforces authentication, division, shared cycles and unchanged server-generated previews', async (t) => {
  const { database } = await databaseFixture(t);
  await database.seedStaff({ username: 'staff', password: 'fixture-password' });
  let credits = 1000;
  let failWarehouse = false;
  let failDirectory = false;
  let requestedTerms;
  const other = { ...division, id: '000000000000000000000099', code: 'DIV_14' };
  const warehouse = { directory: async () => ({ providers: [{ id: providerId, name: 'Test Provider', hasTripData: true }] }),
    statement: async (divisionId, provider, dates, history, terms) => {
      requestedTerms = terms;
      if (failWarehouse) throw new Error('private connection secret');
      return provider === providerId && [division.id, other.id].includes(divisionId) ? providerStatementData(sourceData(), providerId, financial([row({ amountCents: credits })])) : null;
    } };
  const staff = await database.findUser('staff', 'staff');
  const appDatabase = { ...database, findUser: async (username, role) => role === 'provider' ? { ...staff, role: 'provider' } : database.findUser(username, role) };
  const server = createApp({ database: appDatabase, sessionSecret: 'statement-test-secret-at-least-thirty-two-characters', divisionDirectory: { listDivisions: async () => { if (failDirectory) throw new Error('source offline'); return [division, other]; } }, warehouse, now: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = `/api/staff/divisions/${division.id}`;
  assert.equal((await fetch(origin + base + '/statements')).status, 401);
  const providerLogin = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'staff', password: 'fixture-password', role: 'provider' }) });
  const providerHeaders = { Cookie: providerLogin.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(origin + base + '/statements', { headers: providerHeaders })).status, 403);
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'staff', password: 'fixture-password', role: 'staff' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const get = (url) => fetch(origin + url, { headers });
  const input = { providerId, cycleId: cycle.id, scheduleId: 'div3-provider' };
  const previewUrl = base + '/statements/preview?' + new URLSearchParams(input);
  const preview = await (await get(previewUrl)).json();
  assert.equal(preview.totals.creditsCents, 1000);
  assert.deepEqual(requestedTerms, [], 'a reference cannot assign rates to a recipient');
  const automatic = await get(`/api/staff/divisions/${other.id}/statements/preview?` + new URLSearchParams({ providerId, cycleId: cycle.id }));
  assert.equal(automatic.status, 200);
  assert.equal(requestedTerms[0].schedule.id, 'div14-uber');
  const post = (body, extra = {}) => fetch(origin + base + '/statements', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await post({ ...input, previewToken: preview.contentHash, totals: { netCents: 999999 } })).status, 201);
  const list = await (await get(base + '/statements')).json();
  const id = list.statements[0].id;
  assert.equal((await (await get(base + '/statements/' + id)).json()).totals.netCents, null);
  assert.equal((await get(`/api/staff/divisions/${other.id}/statements/${id}`)).status, 404);
  assert.equal((await get(base + '/statements/preview?' + new URLSearchParams({ ...input, cycleId: 'VDP-2026-11-09' }))).status, 400);
  assert.equal((await get(base + '/statements/preview?' + new URLSearchParams({ ...input, cycleId: 'VDP-2026-11-30' }))).status, 400);
  assert.equal((await get(base + '/statements/preview?' + new URLSearchParams({ ...input, providerId: other.id }))).status, 404);
  assert.equal((await post({ ...input, previewToken: preview.contentHash }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  credits = 2000;
  assert.equal((await post({ ...input, previewToken: preview.contentHash })).status, 409);
  failWarehouse = true;
  failDirectory = true;
  assert.equal((await get(base + '/statements/' + id)).status, 200);
  assert.equal((await get(base + '/statements')).status, 200);
  failDirectory = false;
  const compact = await get(base + '/statement-options?view=queue&year=2026');
  assert.equal(compact.status, 200);
  assert.deepEqual(Object.keys(await compact.json()).sort(), ['asOf', 'cycles']);
  const scoped = await (await get(base + '/statements?' + new URLSearchParams({ cycleId: cycle.id, payeeId: providerId, payeeType: 'provider' }))).json();
  assert.deepEqual(scoped.statements.map(row => row.id), [id]);
  assert.equal((await get(base + '/statements?payeeType=all')).status, 400);
  const failed = await get(previewUrl);
  assert.equal(failed.status, 503);
  assert.ok(!(await failed.text()).includes('secret'));
});

test('warehouse statements keep activity when financial reads fail and never use current ownership for money', async () => {
  const source = { loadSnapshot: async () => ({ division: { _id: division.id, type: 'uber', code: 'DIV_3U' }, operators: [{ _id: operatorId, division: division.id, provider: providerId, name: 'Driver' }], providers: [{ _id: providerId, name: 'Provider' }], vehicles: [], entries: [], issues: [], routes: [],
    uberDays: [{ _id: 'day', division: division.id, serviceDate: cycle.startDate, operator: operatorId, provider: providerId, driverUuid: 'driver', complete: true, metrics: { completedTrips: 5, totalSupplyHours: 3 } }] }), loadAdjustmentLinks: async () => [] };
  const warehouse = createWarehouseService({ source, financeSource: { load: async () => { throw new Error('offline'); } } });
  const result = await warehouse.statement(division.id, providerId, { from: cycle.startDate, to: cycle.endDate });
  assert.equal(result.financial.status, 'unavailable');
  assert.equal(result.summary.completedTrips, 5);
  assert.equal(result.summary.uber.totalSupplyHours, 3);
  assert.equal(result.totals.creditsCents, null);
});
