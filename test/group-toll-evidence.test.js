import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectDatabase } from '../db/project-database.js';
import { retainHistoricalTolls } from '../domain/retained-tolls.js';
import { buildVehicleTolls } from '../domain/operator-adjustments.js';

test('independent operators recover only their observed vehicles from scoped former group toll evidence', async () => {
  const period = { from: '2026-11-16', to: '2026-11-29' }, cycle = { id: 'VDP-2026-11-16', startDate: period.from, endDate: period.to };
  const row = (reference, vehicleId, amountCents) => ({ id: `sunpass:${reference}`, reference, source: 'SunPass', matchingPolicy: 'div13_vehicle_v1', date: '2026-11-24', vehicleId, candidateVehicleIds: [vehicleId], amountCents });
  const old = { id: 'group-draft', division: { id: 'division', code: 'DIV_13' }, provider: { id: 'group', name: 'BIG STAR-13' }, cycle,
    createdAt: '2026-12-05', version: 1, adjustments: [row('one', 'vehicle', 207), row('two', 'other-vehicle', 914), row('conflict', 'vehicle', 100)] };
  const archive = { id: 'division:operator:driver:VDP-2026-11-16', records: [{ ...row('conflict', 'vehicle', null), reason: 'Conflicting amounts' }] };
  const foreign = { ...old, id: 'foreign', division: { id: 'other-division', code: 'DIV_6' }, adjustments: [row('foreign', 'vehicle', 999)] };
  const state = { statements: [old, foreign], statementTollEvidence: [archive] }, reads = [];
  const database = createProjectDatabase({ mode: 'fixture', read: async (keys, scope) => { reads.push(scope); return structuredClone(state); }, update: async () => { throw new Error('Read-only evidence'); } });
  const payee = { id: 'driver', type: 'operator', sourceProviderIds: ['group'] };
  assert.equal((await database.getStatementTollEvidence('division', payee, period)).length, 1, 'group recovery requires observed vehicles');
  const evidence = await database.getStatementTollEvidence('division', payee, period, ['vehicle']);
  assert.deepEqual(evidence.map(row => row.reference).sort(), ['conflict', 'one']);
  assert.equal(evidence.find(row => row.reference === 'conflict').amountCents, null, 'the operator correction wins');
  assert.equal(evidence.find(row => row.reference === 'one').retainedFrom.statementId, 'group-draft');
  assert.deepEqual(reads.at(-1), { any: [
    { divisionId: 'division', cycleId: cycle.id, payeeType: 'operator', payeeId: 'driver' },
    { divisionId: 'division', cycleId: cycle.id, payeeType: 'provider', payeeId: 'group' },
  ] });
  const snapshot = { division: old.division, period, vehicles: [{ id: 'vehicle', name: '4588' }], facts: [
    { date: '2026-11-24', vehicleId: 'vehicle', providerId: 'group', operatorId: 'driver', completedTrips: 5 },
  ] };
  const raw = { tolls: [], sunpassTransactions: [], feedAvailability: { legacySunpass: false }, sunpassCoverage: [{ feed: 'DWH_LH.sunpass.bronze_sunpass_transactions', first_transaction_date: '2026-11-25' }] };
  const ledger = buildVehicleTolls(snapshot, [], retainHistoricalTolls(snapshot, raw, evidence));
  assert.equal(ledger.rows.length, 1); assert.equal(ledger.rows[0].amountCents, 207); assert.equal(ledger.rows[0].operatorId, 'driver');
  assert.equal(ledger.reviewRecords.length, 1);
  const corrected = retainHistoricalTolls(snapshot, { ...raw, sunpassTransactions: [{ transaction_number: 'one', date: '2026-12-01' }] }, evidence);
  assert.equal(buildVehicleTolls(snapshot, [], corrected).rows.length, 0, 'current source corrections still supersede retained group evidence');
  assert.deepEqual(state.statements[0], old);
});
