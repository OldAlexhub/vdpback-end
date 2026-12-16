import test from 'node:test';
import { compassHistory } from './fixtures/compass-hours.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { documentTerms } from '../domain/calculation-revisions.js';
import { providerHandoverRevisions } from '../domain/provider-handovers.js';
import { contractStatus } from '../domain/profile-contracts.js';
import { buildStatement, statementTerms } from '../domain/provider-statements.js';
import { combineTransitionStatements } from '../domain/statement-transitions.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { payeeDirectory, statementPayeeTransition, statementRelatedOperator, payeeOwnsFact } from '../domain/payees.js';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { createApp } from '../app.js';
import { statementRecordMetadata } from '../db/project-statement-records.js';
import reviewedHandovers from '../domain/reviewed-div13-handovers.json' with { type: 'json' };

const id = number => number.toString(16).padStart(24, '0');
const division = { id: id(1), code: 'DIV_13', serviceType: 'standard' }, operatorId = id(2), providerId = id(3);
const now = new Date('2026-12-04T17:00:00Z'), library = initialCalculationLibrary();
const schedule = library.schedules.find(row => row.id === 'div13-provider');
const agreement = library.agreements.find(row => row.tuiMode === 'tui' && row.origin !== 'project');
const handover = { providerId, operatorId, operatorName: 'Owner Operator', effectiveFrom: '2026-11-23', sourceProviderIds: [id(4)] };
const revisions = [schedule, agreement].map((document, index) => ({ id: `individual-${index}`, number: 1, divisionId: division.id,
  providerId: null, operatorId, documentId: document.id, kind: index ? 'agreements' : 'schedules', effectiveFrom: '2026-10-01',
  terms: { ...documentTerms(document, index ? 'agreements' : 'schedules'), ...(index ? { notes: ['Entered individual service terms'] } : {
    tui: { enabled: false, method: 'distance_bands', tiers: [{ minPercent: 90, baseCents: 1800, middleCents: 2200, mileCents: 195 }, { minPercent: 98, baseCents: 1950, middleCents: 2400, mileCents: 200 }] },
    contractCore: { weeklyHours: 57.5, timezone: 'America/Chicago', routes: [{ route: '301', days: ['MON', 'TUE'], start: '06:00', end: '17:30' }] },
  }) } }));
const carry = (history = revisions, handovers = [handover]) => providerHandoverRevisions({ library, revisions: history, division, handovers, now });

function rawFixture() {
  const operations = [['2026-11-16', id(4), 2], ['2026-11-22', id(4), 1], ['2026-11-23', providerId, 3], ['2026-11-24', providerId, 4]];
  return { division: { _id: division.id, code: division.code, type: 'standard', timezone: 'America/Chicago' },
    providers: [{ _id: id(4), name: 'Big Star 13' }, { _id: providerId, name: 'New Owner Company' }],
    operators: [{ _id: operatorId, division: division.id, name: 'Owner Operator', provider: providerId }], vehicles: [], routes: [], issues: [], uberDays: [],
    entries: operations.map(([date, provider, trips], index) => ({ _id: `entry-${index}`, division: division.id, date, source: 'pivit',
      components: [{ sourceRecordKey: `duty-${index}`, matchedOperator: operatorId, matchedProvider: provider,
        assignment: { operator: operatorId, provider }, completedTrips: trips }] })) };
}
const candidates = raw => payeeDirectory(buildWarehouseSnapshot(raw, { from: '2026-10-01', to: '2026-12-04' })).providerHandovers;

test('the compact statement queue can show a linked operator without declaring a handover', () => {
  const operator = { id: operatorId, name: 'Owner Operator', hours: 57.5 };
  const week = relatedOperator => ({ commitment: { compassComparison: { relatedOperator } } });
  const provider = { type: 'provider', id: providerId, name: 'New Owner Company' };
  const statement = { id: 'fixture', division, provider, payee: provider, cycle: { id: 'VDP-2026-11-16' }, weekly: [week(operator), week(operator)] };
  const summary = JSON.parse(statementRecordMetadata(statement).summaryJson);
  assert.deepEqual(summary.relatedOperator, { id: operator.id, name: operator.name });
  assert.equal(summary.payeeTransition, undefined);
  statement.weekly.push(week({ ...operator, id: id(8) }));
  assert.equal(statementRelatedOperator(statement), null);
});

test('the warehouse transition connects the two names while keeping earlier and later service in their typed streams', async () => {
  const raw = rawFixture(), period = { from: '2026-11-16', to: '2026-11-29' };
  const directory = payeeDirectory(buildWarehouseSnapshot(raw, period));
  const independent = directory.payees.find(row => row.type === 'operator'), provider = directory.payees.find(row => row.type === 'provider');
  const transition = statementPayeeTransition(directory, independent);
  assert.equal(transition.providerName, 'New Owner Company'); assert.equal(transition.effectiveFrom, '2026-11-23');
  assert.deepEqual(statementPayeeTransition(directory, provider), transition);
  assert.equal(statementPayeeTransition({ ...directory, providerHandovers: [...directory.providerHandovers, ...directory.providerHandovers] }, independent), null);
  assert.deepEqual(JSON.parse(statementRecordMetadata({ id: 'fixture', division, provider, payee: independent,
    cycle: { id: 'VDP-2026-11-16' }, payeeTransition: transition }).summaryJson).payeeTransition, transition);
  assert.equal(directory.facts.filter(row => payeeOwnsFact(independent, row)).reduce((sum, row) => sum + row.completedTrips, 0), 3);
  assert.equal(directory.facts.filter(row => payeeOwnsFact(provider, row)).reduce((sum, row) => sum + row.completedTrips, 0), 7);
  const warehouse = createWarehouseService({ source: { loadSnapshot: async () => raw } });
  const both = await warehouse.prepareStatementCycle(division.id, period);
  assert.deepEqual(new Set(both.servicePayeeKeys), new Set([`operator:${operatorId}`, `provider:${providerId}`]));
  const later = await warehouse.prepareStatementCycle(division.id, { from: '2026-11-23', to: '2026-11-29' }, period);
  assert.deepEqual(later.servicePayeeKeys, [`provider:${providerId}`], 'Current provider work cannot also become independent-operator work.');
});

test('full-history detection distinguishes a new sole-operator company from existing providers, other identities and overlapping assignments', async () => {
  assert.deepEqual(candidates(rawFixture()), [{ ...handover, lastIndependentDate: '2026-11-22' }]);
  for (const change of [
    raw => raw.operators.push({ _id: id(8), division: division.id, name: 'Another Operator', provider: providerId }),
    raw => { raw.entries[0].components[0].matchedProvider = providerId; },
    raw => { raw.entries[0].components[0].matchedOperator = id(8); raw.entries[1].components[0].matchedOperator = id(8); },
    raw => { raw.providers[0].name = 'An Existing Provider'; },
    raw => { raw.entries[1].date = '2026-11-23'; },
    raw => { raw.entries[3].components[0].matchedProvider = id(4); },
    raw => { raw.entries[3].components[0].matchedOperator = null; },
    raw => { raw.operators[0].provider = id(4); },
  ]) { const raw = rawFixture(); change(raw); assert.deepEqual(candidates(raw), []); }
  const service = createWarehouseService({ source: { loadSnapshot: async () => rawFixture() } });
  const directory = await service.directory(division.id, { from: '2026-11-24', to: '2026-11-24' }, { from: '2026-10-01', to: '2026-12-04' });
  assert.equal(directory.providerHandovers[0].effectiveFrom, '2026-11-23');
  assert.equal(directory.providers.find(row => row.id === providerId).summary.completedTrips, 4);
});

test('a reviewed handover keeps operations and comparable Monday hours when publication relabels the earlier duties', async () => {
  const reviewed = reviewedHandovers[0], { operatorId, sourceProviderId, providerId, runCutId, routeId } = reviewed;
  const division = { id: reviewed.divisionId, code: 'DIV_13', serviceType: 'standard', timezone: 'America/Chicago' };
  const period = { from: '2026-11-30', to: '2026-12-13' };
  const cycle = { id: 'VDP-2026-11-30', startDate: period.from, endDate: period.to };
  const raw = { division: { ...division, _id: division.id, type: 'standard' },
    providers: [{ _id: sourceProviderId, name: 'Big Star 13' }, { _id: providerId, name: 'Company' }],
    operators: [{ _id: operatorId, division: division.id, name: 'Owner', provider: providerId }],
    entries: [], issues: [], routes: [{ _id: routeId, code: '311' }], vehicles: [], uberDays: [],
    compassPerformance: [[reviewed.lastIndependentDate, reviewed.lastIndependentDutyId, 16], [reviewed.effectiveFrom, reviewed.firstProviderDutyId, 18]]
      .map(([date, runCutDayId, trips]) => ({ id: runCutDayId, date, source: 'pivit', operatorId, providerId, runCutId, runCutDayId,
        routeId, route: '311', serviceHours: 10, revenueHours: 9, trips, hasTripData: true, otpOnTimeCount: trips, otpEligibleCount: trips })),
  };
  const master = compassHistory(60, { providerId: sourceProviderId, operatorId, breakMinutes: 30 });
  Object.assign(master.revisions[0].assignments[0], { assignmentId: runCutId, routeId });
  const service = createWarehouseService({ source: { loadSnapshot: async () => raw, loadCalculationInputs: async () => master } });
  const prepared = await service.prepareStatementCycle(division.id, period);
  const provider = prepared.data.payees.find(row => row.id === providerId), transition = statementPayeeTransition(prepared.data, provider);
  assert.equal(transition.effectiveFrom, reviewed.effectiveFrom);
  assert.equal(prepared.data.facts[0].publishedProviderId, providerId);
  assert.equal(raw.compassPerformance[0].providerId, providerId);
  const part = async (providerId, operatorId) => {
    const terms = statementTerms(library, [], division, cycle, '', providerId, operatorId);
    const data = await service.statement(division.id, providerId, period, period, terms, operatorId, [], null, prepared);
    return buildStatement({ division, cycle, data, terms });
  };
  const independent = await part(null, operatorId), company = await part(providerId, null);
  const combined = combineTransitionStatements(independent, company, transition);
  assert.deepEqual(combined.recipientSections.map(row => row.summary.completedTrips), [16, 18]);
  assert.deepEqual(combined.weekly.map(row => [row.from, row.commitment.signedSchedule.weeklyHours, row.commitment.compassComparison.hours, row.contractedHours]),
    [['2026-11-30', 57.5, 57.5, 57.5], ['2026-12-07', 57.5, 57.5, 57.5]]);
  assert.equal(combined.weekly[1].commitment.compassComparison.breakRule.minutes, 30);
  assert.equal(combined.weekly[1].commitment.compassComparison.linkedAssignment.assignmentId, runCutId);
  assert.equal(combined.weekly[1].commitment.signedSchedule.hash, reviewed.providerScheduleHash);
  assert.equal(combined.weekly[0].commitment.signedSchedule.hash, reviewed.independentScheduleHash);
  assert.equal(combined.calculation.gaps.find(row => row.code === 'compass_hours_discrepancy').severity, 'warning');
  assert.ok(!combined.calculation.gaps.some(row => row.code === 'compass_contract_hours'));

  const corrected = structuredClone(raw);
  corrected.compassPerformance[0].hasAssignmentOverride = true;
  const conflict = payeeDirectory(buildWarehouseSnapshot(corrected, period));
  assert.equal(conflict.facts[0].providerId, providerId);
  assert.deepEqual(conflict.providerHandovers, []);
});

test('carryover copies the dated individual terms once, including inactive TUI tiers, core windows and agreement', () => {
  const original = structuredClone(revisions);
  const future = { ...structuredClone(revisions[0]), id: 'future-individual', effectiveFrom: '2026-12-01' };
  future.terms.rates[0].amountCents = 9999;
  const added = carry([...revisions, future]);
  assert.equal(added.length, 2);
  for (const [index, revision] of added.entries()) {
    assert.equal(revision.providerId, providerId); assert.equal(revision.operatorId, undefined);
    assert.equal(revision.effectiveFrom, handover.effectiveFrom);
    assert.equal(revision.handover.sourceRevisionId, revisions[index].id);
    assert.deepEqual(revision.terms, revisions[index].terms);
  }
  assert.deepEqual(revisions, original);
  const history = [...revisions, future, ...added];
  assert.deepEqual(carry(history), []);
  assert.equal(contractStatus(library, history, division, { type: 'provider', id: providerId, hasOperations: true }, '2026-12-04').code, 'configured');
  const terms = statementTerms(library, history, division, { startDate: '2026-11-16', endDate: '2026-11-29' }, schedule.id, providerId);
  assert.equal(terms.find(row => row.from === handover.effectiveFrom).schedule.revisionId, added[0].id);
  assert.equal(terms.find(row => row.from === handover.effectiveFrom).agreement.revisionId, added[1].id);
  assert.equal(terms.find(row => row.from === handover.effectiveFrom).schedule.handover.sourceRevisionId, revisions[0].id);
  assert.equal(calculationEngineView(library, division, { revisions: history, providerId, on: '2026-12-04' }).schedules[0].rates[0].amountCents, original[0].terms.rates[0].amountCents);
});

test('the first Contracting, report, profile, engine, statement or holiday calculation applies carryover consistently', async t => {
  const endpoints = ['/contracting', '/directory', `/profiles/providers/${providerId}/contracts`,
    `/calculation-engine?providerId=${providerId}`, '/statement-options', `/statements/preview?providerId=${providerId}&cycleId=VDP-2026-11-16`, '/statement-holidays'];
  for (const endpoint of endpoints) await t.test(endpoint, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'compass-handover-api-'));
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
    await database.seedStaff({ username: 'tester', password: 'test-password' });
    await database.updateContracting(state => { state.revisions.push(...structuredClone(revisions)); });
    const warehouse = createWarehouseService({ source: { loadSnapshot: async () => rawFixture(), loadCalculationInputs: async () => compassHistory(40, { providerId, operatorId }), loadProviderLinks: async () => [] },
      identitySource: { loadContractHourHistory: async () => ({ snapshots: [], eligibilities: [] }) } });
    const server = createApp({ database, sessionSecret: 'provider-handover-test-secret-32-chars', warehouse,
      divisionDirectory: { listDivisions: async () => [division] }, now: () => now }).listen(0, '127.0.0.1');
    await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`, prefix = `/api/staff/divisions/${division.id}`;
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: 'test-password', role: 'staff' }) });
    const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
    const holiday = endpoint === '/statement-holidays';
    const response = await fetch(base + prefix + endpoint, holiday ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cycleId: 'VDP-2026-11-16', dates: ['2026-11-26'], expectedId: null }) } : { headers });
    assert.equal(response.status, holiday ? 202 : 200);
    const value = await response.json();
    if (holiday) {
      let queue;
      for (let attempt = 0; attempt < 50; attempt++) {
        queue = await (await fetch(base + prefix + '/statement-queue?cycleId=VDP-2026-11-16', { headers })).json();
        if (!queue.run.running) break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(queue.run.running, false); assert.deepEqual(queue.run.errors, []);
      assert.deepEqual(new Set(queue.rows.map(row => row.payee.type)), new Set(['provider']));
      assert.equal(queue.rows.length, 1);
      const combined = await database.getStatement(division.id, queue.rows[0].id);
      assert.deepEqual(combined.recipientSections.map(row => row.summary.completedTrips), [3, 7]);
      assert.ok(queue.rows.every(row => row.payeeTransition?.providerName === 'New Owner Company'));
    }
    const history = await database.getCalculationRevisions(); assert.equal(history.length, 4);
    if (endpoint.includes('/preview?')) {
      assert.deepEqual(value.recipientSections.map(row => row.summary.completedTrips), [3, 7]);
      assert.equal(value.payeeTransition.providerName, 'New Owner Company');
      assert.equal(value.payeeTransition.effectiveFrom, '2026-11-23');
      assert.ok(value.recipientSections[1].calculation.lines.every(row => row.revisionId === history[2].id));
      assert.ok(value.recipientSections[0].calculation.lines.every(row => row.revisionId === revisions[0].id));
    }
    const profile = await (await fetch(base + prefix + `/profiles/providers/${providerId}/contracts`, { headers })).json();
    assert.equal(profile.status.code, 'configured');
    assert.equal(profile.view.activeEngineId, schedule.id);
    assert.equal(profile.view.schedules[0].selectedRevision.handover.sourceRevisionId, revisions[0].id);
    const individual = await (await fetch(base + prefix + `/profiles/operators/${operatorId}/contracts`, { headers })).json();
    assert.equal(individual.owner.type, 'provider');
    assert.equal(individual.owner.id, providerId);
    assert.ok(individual.owners.some(row => row.type === 'operator' && row.id === operatorId));
    assert.equal((await database.getCalculationRevisions()).length, 4);
  });
});

test('existing provider terms win; missing or ambiguous individual terms never become invented contracts', () => {
  const existing = { ...revisions[0], id: 'existing-provider', providerId, operatorId: null, effectiveFrom: '2026-12-10' };
  assert.deepEqual(carry([...revisions, existing]), []);
  assert.deepEqual(carry([]), []);
  assert.deepEqual(carry(revisions, [handover, { ...handover, operatorId: id(9) }]), []);
  assert.deepEqual(carry(revisions, [{ ...handover, effectiveFrom: '2027-01-01' }]), []);
  const partial = carry([revisions[0]]);
  assert.equal(partial.length, 1);
  assert.equal(contractStatus(library, [revisions[0], ...partial], division, { type: 'provider', id: providerId, hasOperations: true }, '2026-12-04').code, 'agreement_needed');
  assert.deepEqual(carry(revisions.map(row => ({ ...row, divisionId: id(9) }))), []);
});

test('simultaneous handovers append one copy, survive reload and retain existing saved statements', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'compass-handover-'));
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await database.updateContracting(state => { state.revisions.push(...structuredClone(revisions)); });
  const saved = await database.saveStatement({ division, provider: { id: operatorId, name: 'Owner Operator' }, payee: { type: 'operator', id: operatorId },
    cycle: { id: 'VDP-2026-11-16' }, contentHash: 'saved-before-handover', totals: { coreCents: 12345 } }, { id: 'staff', username: 'Test Staff' }, now);
  await Promise.all(Array.from({ length: 3 }, () => database.applyProviderHandovers({ division, handovers: [handover], now })));
  const history = await database.getCalculationRevisions();
  assert.equal(history.length, 4);
  assert.deepEqual(history.slice(0, 2), revisions);
  assert.deepEqual(await database.getStatement(division.id, saved.id), saved);
  const copied = history[2];
  await database.saveCalculationRevision({ division, documentId: copied.documentId, now, actor: { id: 'staff', username: 'Test Staff' },
    input: { providerId, expectedRevisionId: copied.id, effectiveFrom: '2026-12-04', reason: 'Provider rate change', terms: {
      ...copied.terms, profileContract: true, notes: copied.terms.notes.join('\n'),
      rates: copied.terms.rates.map((rate, index) => ({ ...rate, amount: ((index ? rate.amountCents : 1750) / 100).toFixed(2) })),
    } } });
  await database.applyProviderHandovers({ division, handovers: [handover], now });
  const amended = await database.getCalculationRevisions();
  assert.equal(amended.length, 5);
  assert.deepEqual(amended.slice(0, 4), history);
  assert.equal(calculationEngineView(library, division, { revisions: amended, providerId, on: '2026-12-04' }).schedules[0].rates[0].amountCents, 1750);
  assert.equal(calculationEngineView(library, division, { revisions: amended, operatorId, on: '2026-12-04' }).schedules[0].rates[0].amountCents, revisions[0].terms.rates[0].amountCents);
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.deepEqual(await reopened.getCalculationRevisions(), amended);
  assert.deepEqual(await reopened.getStatement(division.id, saved.id), saved);
});
