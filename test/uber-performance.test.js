import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUber } from '../domain/uber-performance.js';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { reviewedUberStandards } from '../domain/uber-contract-standards.js';

test('Uber rates use summed counts and the same eligible driver-days, preserving missing inputs and zero', () => {
  const rows = [
    { source: 'uber', uber: { accepts: 90, declinedOffers: 10, cancels: 3, expiredOffers: 10, totalSupplyHours: 10, onTripHours: 4, enrouteHours: 2 } },
    { source: 'uber', uber: { accepts: 1, declinedOffers: 9, cancels: 0, totalSupplyHours: 2, onTripHours: 1, enrouteHours: 1 } },
    { source: 'uber', provisional: true, uber: { accepts: 100, declinedOffers: null, cancels: null, totalSupplyHours: 8, onTripHours: 3, enrouteHours: null } },
  ];
  const summary = summarizeUber(rows);
  assert.equal(summary.totalSupplyHours, 20);
  assert.equal(summary.acceptanceRate, 91 / 110); // Expirations are already in rejected offers.
  assert.equal(summary.cancellationRate, 3 / 91);
  assert.equal(summary.vehicleUtilization, 8 / 12); // Incomplete row contributes to neither side.
  assert.equal(summary.missingInputs.vehicleUtilization, 1);
  assert.equal(summary.incompleteRecords, 1);
  const empty = summarizeUber([{ source: 'uber', uber: { accepts: 0, declinedOffers: 0, cancels: 0, totalSupplyHours: 0 } }]);
  assert.equal(empty.totalSupplyHours, 0); assert.equal(empty.acceptanceRate, null);
  assert.equal(summarizeUber([{ source: 'uber', uber: { accepts: 1, cancels: 3 } }]).cancellationRate, null);
});

test('Uber snapshots exclude paratransit activity and preserve source location in deduplication', () => {
  const raw = { division: { _id: 'division', type: 'uber' }, operators: [{ _id: 'driver', division: 'division', name: 'Driver', provider: 'provider' }], providers: [{ _id: 'provider', name: 'Provider' }], vehicles: [], routes: [],
    entries: [{ _id: 'paratransit', division: 'division', date: '2026-12-01', source: 'spare', components: [{ completedTrips: 999 }] }],
    issues: [{ _id: 'issue', division: 'division', date: '2026-12-01', operator: 'driver', disruptionType: 'Late Deploy' }],
    uberDays: ['first-location', 'second-location'].map((location) => ({ _id: location, location, division: 'division', serviceDate: '2026-12-01', driverUuid: 'driver-uuid', operator: 'driver', provider: 'provider', complete: true, metrics: { completedTrips: 10, totalSupplyHours: 3, accepts: 10, declinedOffers: 0, cancels: 0 } })) };
  raw.uberDays.push({ ...raw.uberDays[0], updatedAt: '2026-12-02T12:00:00Z', metrics: { ...raw.uberDays[0].metrics, completedTrips: 12 } });
  const result = buildWarehouseSnapshot(raw, { from: '2026-12-01', to: '2026-12-03' });
  assert.equal(result.facts.length, 2);
  assert.equal(result.operators[0].summary.completedTrips, 22);
  assert.equal(result.operators[0].summary.uber.totalSupplyHours, 6);
  assert.equal(result.operators[0].summary.uber.acceptanceRate, 1);
  assert.equal(result.events.length, 0);
  assert.equal(result.operators[0].summary.lateDeploy, null);
});

test('Uber contract references retain each supplied division window and can be corrected without changing prior dates', () => {
  const library = initialCalculationLibrary();
  const division = { id: 'division-14', code: 'DIV_14' };
  const original = calculationEngineView(library, division).schedules[0];
  assert.match(original.uberStandards.find((rule) => rule.label === 'Weekly assessment window').requirement, /Monday 06:00 through Friday 20:00/);
  assert.match(reviewedUberStandards('div3-uber').find((rule) => rule.label === 'Core operating window').requirement, /05:00–22:00/);
  assert.match(reviewedUberStandards('div2-uber').find((rule) => rule.label === 'Vehicle supply requirement').requirement, /per contracted vehicle/);
  assert.equal(calculationEngineView(library, { id: 'new', code: 'DIV_15' }).schedules.length, 0);
  const corrected = createCalculationRevision({ library, revisions: [], division, documentId: original.id, actor: { id: 'staff', username: 'staff' }, now: new Date('2026-12-03T18:00:00Z'), input: {
    effectiveFrom: '2026-12-07', expectedRevisionId: null, reason: 'Executed contract correction', terms: { name: original.name, tuiMode: original.tuiMode, notes: '', paymentBasis: original.paymentBasis,
      rates: original.rates.map((row) => ({ label: row.label, unit: row.unit, amount: (row.amountCents / 100).toFixed(2) })),
      uberStandards: original.uberStandards.map((row) => ({ ...row, requirement: row.label === 'Source review' ? 'Executed service area confirmed separately.' : row.requirement })) } } });
  const before = calculationEngineView(library, division, { revisions: [corrected], on: '2026-12-06' }).schedules[0];
  const after = calculationEngineView(library, division, { revisions: [corrected], on: '2026-12-07' }).schedules[0];
  assert.deepEqual(before.uberStandards, original.uberStandards);
  assert.equal(after.uberStandards.at(-1).requirement, 'Executed service area confirmed separately.');
  assert.equal(after.history[0].terms.uberStandards.at(-1).requirement, original.uberStandards.at(-1).requirement);
});
