import test from 'node:test';
import assert from 'node:assert/strict';
import { statementTollEvidence, retainHistoricalTolls } from '../domain/retained-tolls.js';
import { buildOperatorAdjustments } from '../domain/operator-adjustments.js';
import { providerStatementData } from '../domain/provider-statements.js';

const snapshot = { division: { _id: 'division', code: 'DIV_13' }, period: { from: '2026-11-16', to: '2026-11-29' },
  providers: [{ id: 'provider', name: 'Transit' }], operators: [{ id: 'driver', name: 'Driver' }], vehicles: [{ id: 'vehicle', name: '4594' }], events: [],
  facts: [{ date: '2026-11-24', providerId: 'provider', operatorId: 'driver', vehicleId: 'vehicle', completedTrips: 2 }] };
const toll = { id: 'sunpass:one', reference: 'one', date: '2026-11-24', source: 'SunPass', category: 'tolls', treatment: 'expense', amountCents: 207,
  vehicleId: 'vehicle', candidateVehicleIds: ['vehicle'], matchingPolicy: 'div13_vehicle_v1', sourceEvidence: [{ transponder: '001', reportedAmount: '($2.07)' }] };
const old = { id: 'saved', contentHash: 'old-hash', version: 1, createdAt: '2026-12-07', adjustments: [toll] };
const raw = { tolls: [], sunpassTransactions: [], feedAvailability: { legacySunpass: false },
  sunpassCoverage: [{ feed: 'DWH_LH.sunpass.bronze_sunpass_transactions', first_transaction_date: '2026-11-25' }] };

test('known imported vehicle tolls survive incomplete replacement history and recheck dated ownership', () => {
  const input = retainHistoricalTolls(snapshot, raw, statementTollEvidence([old]));
  const financial = { status: 'available', tollCoverage: input.tollCoverage, operators: [buildOperatorAdjustments(snapshot, 'driver', [], input)] };
  const result = providerStatementData(snapshot, 'provider', financial);
  assert.equal(result.totals.tollExpensesCents, 207); assert.equal(result.totals.deductionsCents, 0);
  assert.equal(result.financial.tollCoverage.status, 'partial');
  assert.equal(result.adjustments[0].sourceEvidence[0].retainedFrom.contentHash, 'old-hash');
  const moved = { ...snapshot, facts: [{ ...snapshot.facts[0], providerId: 'another' }] };
  const owned = buildOperatorAdjustments(moved, 'driver', [], input);
  assert.equal(providerStatementData(moved, 'provider', { ...financial, operators: [owned] }).adjustments.length, 0);
});

test('current corrections including out-of-period moves supersede retained transactions; complete history removes fallback', () => {
  const evidence = statementTollEvidence([old]);
  const corrected = retainHistoricalTolls(snapshot, { ...raw, sunpassTransactions: [{ transaction_number: 'one', date: '2026-12-01' }] }, evidence);
  assert.equal(corrected.tolls.length, 0);
  const complete = retainHistoricalTolls(snapshot, { ...raw, sunpassCoverage: [{ ...raw.sunpassCoverage[0], first_transaction_date: '2026-10-01' }] }, evidence);
  assert.equal(complete.tolls.length, 0); assert.equal(complete.tollCoverage.status, 'available');
  const empty = providerStatementData(snapshot, 'provider', { status: 'available', tollCoverage: corrected.tollCoverage, operators: [] });
  assert.equal(empty.totals.tollExpensesCents, null);
});

test('compact retained evidence survives draft replacement without nesting provenance or reviving conflicting amounts', () => {
  const evidence = statementTollEvidence([old]);
  const next = { ...old, version: 2, updatedAt: '2026-12-08', tollEvidence: evidence, adjustments: [], financial: { reviewRecords: [{ ...toll, amountCents: null, reason: 'Conflicting amounts' }] } };
  assert.equal(statementTollEvidence([old, next])[0].amountCents, null);
  const imported = buildOperatorAdjustments(snapshot, 'driver', [], retainHistoricalTolls(snapshot, raw, evidence)).rows;
  const again = statementTollEvidence([{ ...next, adjustments: imported, financial: {} }]);
  const twice = buildOperatorAdjustments(snapshot, 'driver', [], retainHistoricalTolls(snapshot, raw, again)).rows;
  assert.deepEqual(twice[0].sourceEvidence, imported[0].sourceEvidence);
});
