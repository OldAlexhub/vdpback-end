import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVehicleTolls } from '../domain/operator-adjustments.js';
import { prepareSunpassTolls } from '../domain/sunpass-tolls.js';
import { priorTollVehicles } from '../domain/toll-ownership.js';
import { retainHistoricalTolls, statementTollEvidence } from '../domain/retained-tolls.js';
import { providerStatementData } from '../domain/provider-statements.js';

const period = { from: '2026-11-16', to: '2026-11-29' };
const provider = { type: 'provider', id: 'p', name: 'Transit' };
const individual = { type: 'operator', id: 'o', name: 'Driver', sourceProviderIds: ['group'] };
const vehicle = { id: 'v', name: '4589', plate: 'TX-123' };
const snapshot = { division: { id: 'd', code: 'DIV_13' }, period, payees: [provider, individual], vehicles: [vehicle],
  providers: [provider], operators: [individual], facts: [], events: [] };
const duty = { providerId: 'p', vehicleId: 'v', date: '2026-11-12', operatorId: 'o', dutyId: 'duty', completedTrips: 2 };
const tenant = { id: 'fleet', unitID: '4589', plate: 'TX123', divisionID: 'LL - 11', provider: 'Transit',
  request_date: '2026-11-01', ingestion_date: '2026-11-02', isArchived: false };
const toll = { date: '2026-11-26', debit: '2.07', candidate_vehicle_ids: ['v'], transaction_number: '42', dailySource: true };
const build = (assignments, facts = [duty], data = snapshot) => buildVehicleTolls(data, [],
  { tolls: [toll], tollAssignments: assignments }, { ...data, facts });

test('a provider vehicle idle for the cycle uses dated fleet ownership without a fictitious driver or deduction', () => {
  assert.deepEqual(priorTollVehicles({ facts: [duty] }, provider, period.from), ['v']);
  const ledger = build([tenant, { ...tenant, provider: 'Transit (ATX)', request_date: '2026-11-13' }]);
  assert.equal(ledger.rows[0].ownershipEvidence.fleet.dutyId, duty.dutyId);
  assert.equal(ledger.rows[0].operatorId, null);
  const financial = { status: 'available', operators: [], fleetTolls: ledger.rows };
  const result = providerStatementData(snapshot, 'p', financial, provider);
  assert.equal(result.totals.tollExpensesCents, 207);
  assert.equal(result.totals.deductionsCents, 0);
  assert.equal(providerStatementData(snapshot, null, financial, individual).adjustments.length, 0);
});

test('independent holiday ownership requires a matching individual duty and uninterrupted fleet assignment', () => {
  const op = { ...tenant, provider: 'Driver' }, facts = [{ ...duty, providerId: 'group', date: '2026-11-25' }];
  const ledger = build([op], facts);
  assert.equal(ledger.rows[0].operatorId, individual.id);
  assert.equal(providerStatementData(snapshot, null, { status: 'available', operators: [], fleetTolls: ledger.rows }, individual).totals.tollExpensesCents, 207);
  assert.equal(build([op], facts, { ...snapshot, providerHandovers: [{ operatorId: 'o', effectiveFrom: toll.date }] }).rows.length, 0);
  assert.equal(build([op], [...facts, { ...duty, date: toll.date, vehicleId: 'other' }]).rows.length, 0);
  assert.equal(build([op], []).rows.length, 0);
});

test('ambiguous, stale, changed or future ownership never fills a missing duty or overrides same-day evidence', () => {
  for (const changes of [{ provider: null }, { provider: 'Elsewhere' }, { unitID: '4999' }, { plate: 'ABC' }, { isArchived: true }, { id: 'other' }, { divisionID: '3 - TX' }]) {
    assert.equal(build([tenant, { ...tenant, request_date: '2026-11-23', ...changes }]).rows.length, 0);
  }
  assert.equal(build([{ ...tenant, request_date: '2026-11-27' }]).rows.length, 0);
  const sameDay = { ...duty, date: toll.date, providerId: 'different' };
  assert.equal(build([tenant], [duty, sameDay], { ...snapshot, facts: [sameDay] }).rows[0].providerId, 'different');
  assert.equal(build([tenant], [duty], { ...snapshot, facts: [sameDay, { ...duty, date: toll.date }] }).rows.length, 0);
});

test('Accounting SunPass evidence is scoped, repeatable and superseded by warehouse corrections', () => {
  const file = { divisionId: 'd', ...period, line: 2, sha256: 'a'.repeat(64), unit: vehicle.name, plate: vehicle.plate, vehicleId: vehicle.id, recordedAt: '2026-12-17' };
  const evidence = [{ date: toll.date, reference: '42', sourceEvidence: [{ accountingExport: file,
    transactionDate: toll.date, transactionNumber: '42', reportedAmount: '($2.07)', transponder: '012' }] }];
  const raw = { sunpassTransponders: [{ transponder_number: '012', friendly_name: vehicle.name, associated_plate: vehicle.plate }] };
  const s = { ...snapshot, facts: [{ ...duty, date: toll.date }] };
  const run = (r, saved) => buildVehicleTolls(s, [], prepareSunpassTolls(s, [], retainHistoricalTolls(s, r, saved)));
  const result = run(raw, evidence);
  assert.equal(result.rows[0].amountCents, 207);
  const saved = statementTollEvidence([{ adjustments: result.rows }]);
  assert.deepEqual(run(raw, saved), result);
  const correction = { transaction_number: '42', date: toll.date, amount: '($1.20)', transponder_license_plate: '012' };
  assert.deepEqual(run({ ...raw, sunpassTransactions: [correction] }, saved).rows.map(row => row.amountCents), [120]);
  assert.equal(run({ ...raw, sunpassTransactions: [{ ...correction, date: '2026-12-10' }] }, saved).rows.length, 0);
  assert.equal(run({ sunpassTransponders: [{ ...raw.sunpassTransponders[0], associated_plate: 'ABC' }] }, saved).rows.length, 0);
  file.divisionId = 'other';
  assert.equal(run(raw, evidence).rows.length, 0);
});
