import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContractHours, createContractHoursService } from '../domain/contract-hours.js';
import { createOrionContractsSource } from '../db/source-orion-contracts.js';
const day = '2026-12-03';
test('Division 13 comparisons use the published Monday hours without a second deduction', () => {
  const data = raw(), effectiveAt = '2026-11-30T06:00:00Z';
  Object.assign(data.division, { code: 'DIV_13', timezone: 'America/Chicago' });
  data.providerHours = { availableSince: effectiveAt, entries: [
    { providerId: 'p', effectiveAt, changedAt: effectiveAt, weeklyContractedHours: 19.5 },
    { providerId: 'p', effectiveAt: '2026-12-01T06:00:00Z', changedAt: '2026-12-01T06:00:00Z', weeklyContractedHours: 12 },
  ] };
  assert.equal(buildContractHours(data, [], day).rows[0].compassHours, 19.5);
  data.providerHours = null;
  assert.equal(buildContractHours(data, [], day).rows[0].compassHours, null);
});
const raw = () => ({ division: { _id: 'd', code: 'DIV_3', type: 'standard', thresholds: { breakMinutes: 60, revenueRatio: .8 } },
  providers: [{ _id: 'p', name: 'Provider' }, { _id: 'p2', name: 'Second' }], links: [{ orionId: 'orion-p', profiles: [{ entityId: 'p' }] }],
  routes: [{ _id: 'r', active: true, type: 'standard' }], thresholds: [], plans: [],
  runCuts: [{ _id: 'cut', route: 'r', provider: 'p', providerOwnershipEstablished: true, daysOfWeek: ['MON', 'TUE'], startTime: '08:00', endTime: '18:00', status: 'active' }] });
const eligibility = (fields = {}) => ({ providerId: 'orion-p', eligibility_id: 'e', eligibility_title: 'DART', eligibility_description: 'DART', eligibility_division_id: '3 - TX', eligibility_contract_hours: 14.4, ingestion_date: '2026-12-03T13:00:00Z', ...fields });

test('compares provider commitments once using master scheduled revenue hours and selected service eligibility', () => {
  const data = raw();
  const result = buildContractHours(data, [eligibility(), eligibility(), eligibility({ eligibility_id: 'golink', eligibility_title: 'DART Go-Link', eligibility_description: 'DART GL', eligibility_contract_hours: 50 })], day);
  assert.equal(result.rows[0].compassHours, 14.4); assert.equal(result.rows[0].orionHours, 14.4); assert.equal(result.rows[0].status, 'matched');
  assert.equal(result.rows[1].compassHours, null); assert.equal(result.rows[1].status, 'missing');
  assert.equal(result.rows[0].difference, 0);
});

test('weekday ownership and time overrides, overnight shifts, off days, thresholds and standby are respected', () => {
  const data = raw();
  data.runCuts[0].weekdayOverrides = [{ day: 'TUE', fields: ['provider', 'startTime', 'endTime'], provider: 'p2', startTime: '22:00', endTime: '06:00' }];
  data.thresholds = [{ effectiveDate: '2026-12-01', breakMinutes: 0, revenueRatio: 1 }, { effectiveDate: '2027-01-01', breakMinutes: 0, revenueRatio: .1 }];
  data.runCuts.push({ ...data.runCuts[0], _id: 'off', status: 'off', weekdayOverrides: [] });
  const result = buildContractHours(data, [eligibility({ eligibility_contract_hours: 12 })], day);
  assert.equal(result.rows[0].compassHours, 10); assert.equal(result.rows[0].difference, -2);
  assert.equal(result.rows[1].compassHours, 8);
  data.routes[0].type = 'standby'; assert.equal(buildContractHours(data, [], day).rows[0].compassHours, null);
});

test('missing, conflicting and operator-scoped commitments never become zero or duplicated provider totals', () => {
  const result = buildContractHours(raw(), [eligibility(), eligibility({ eligibility_contract_hours: 20 })], day);
  assert.equal(result.rows[0].status, 'review'); assert.equal(result.rows[0].orionHours, null);
  assert.equal(buildContractHours(raw(), [eligibility({ eligibility_contract_hours: null })], day).rows[0].orionHours, null);
  assert.equal(buildContractHours(raw(), [eligibility({ eligibility_operator_id: 'operator' })], day).rows[0].status, 'review');
  const zero = buildContractHours(raw(), [eligibility({ eligibility_contract_hours: 0 })], day).rows[0];
  assert.equal(zero.orionHours, 0); assert.equal(zero.status, 'different');
  const incomplete = raw(); incomplete.runCuts[0].weekdayTimes = [{ day: 'MON', startTime: 'bad', endTime: '18:00' }];
  assert.equal(buildContractHours(incomplete, [], day).rows[0].compassHours, null);
});

test('latest provider snapshot removes old eligibilities and Uber uses effective master commitments, not operator counts', () => {
  const data = raw(); data.division.type = 'uber'; data.division.code = 'DIV_3U';
  data.plans = [{ provider: 'p', contractedWeeklyHours: 300, active: true, commitmentVersions: [{ effectiveFrom: '2026-10-01', hours: 90, active: true }, { effectiveFrom: '2027-01-01', hours: 300, active: true }] }];
  const result = buildContractHours(data, [eligibility({ eligibility_title: null, eligibility_description: 'UBER D2D', eligibility_contract_hours: 90 }), eligibility({ eligibility_id: 'deleted', eligibility_title: 'UBER', eligibility_description: 'UBER', eligibility_contract_hours: 200, ingestion_date: '2026-11-01' })], day);
  assert.equal(result.rows[0].compassHours, 90); assert.equal(result.rows[0].orionHours, 90); assert.equal(result.rows[0].status, 'matched');
});

test('hours service caches only source reads and retries failed reads without persisting any source data', async () => {
  let calls = 0, fail = true;
  const service = createContractHoursService({ source: { async loadContractHours() { return raw(); } }, orion: { async loadContractHours(ids) { calls++; assert.deepEqual(ids, ['orion-p']); if (fail) throw new Error(); return [eligibility()]; } }, now: () => new Date('2026-12-03T15:00:00Z') });
  await assert.rejects(service.compare('d')); fail = false;
  await Promise.all([service.compare('d'), service.compare('d')]); assert.equal(calls, 2);
});

test('Orion contract reader projects only eligibility fields, parameterizes provider IDs and closes a read-only pool', async () => {
  let query, settings, closed = false, inputs = {};
  const sqlModule = { VarChar: () => 'text', ConnectionPool: class {
    constructor(value) { settings = value; } async connect() { return this; }
    request() { return { input(name, type, value) { inputs[name] = value; }, async query(value) { query = value; return { recordset: [] }; } }; }
    async close() { closed = true; }
  } };
  const env = Object.fromEntries(['tenant_ID', 'Application_client_ID', 'Value_ID', 'SQL_endpoint', 'database'].map((name) => [name, 'fake']));
  const source = createOrionContractsSource({ env, sqlModule, fetchImpl: async () => ({ ok: true, json: async () => ({ access_token: 'fake' }) }) });
  await source.loadContractHours(["provider'--"]);
  assert.equal(settings.options.readOnlyIntent, true); assert.equal(closed, true); assert.equal(inputs.provider0, "provider'--");
  assert.ok(!query.includes("provider'--")); assert.ok(!/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b/i.test(query));
  assert.ok(!query.includes('managerEmail')); assert.ok(!query.includes('SELECT *'));
  await source.loadProviderRegistrations(["provider'--"]);
  assert.ok(query.includes('bronze_orion_providerslists'));
  assert.ok(query.includes('providerNumber'));
  assert.ok(query.includes('PARTITION BY providerId'));
  assert.ok(query.includes('TRY_CONVERT(date,request_date) DESC, ingestion_date DESC'));
  assert.ok(!query.includes("provider'--"));
  assert.ok(!/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b/i.test(query));
  assert.ok(!/SELECT \*|leaseRate|managerEmail/i.test(query));
  assert.equal(settings.options.readOnlyIntent, true);
});
