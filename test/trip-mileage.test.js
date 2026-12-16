import test from 'node:test';
import assert from 'node:assert/strict';
import { createMileageReader } from '../domain/trip-mileage.js';

const fact = { source: 'pivit', date: '2026-11-16', dutyId: 'duty', sourceDutyId: 'duty', operatorId: 'operator', providerId: 'provider' };
const input = () => ({ pivitDays: [{ _id: 'batch', serviceDate: fact.date, publishedAt: '2026-11-17T10:00:00Z', collectedAt: '2026-11-17T09:00:00Z',
  publishedLedgerRows: [{ runCutDay: 'duty', sourceDutyId: 'duty', operator: 'operator', provider: 'provider', tripRecords: [{ sourceTripId: 'trip-1', tripStatus: 'performed' }] }],
  trips: [{ tripNumber: 'trip-1', googleCalculatedMileage: 10 }] }] });

test('published trip mileage remains pinned when a newer raw collection changes distance', () => {
  const inputs = input(), batch = inputs.pivitDays[0];
  batch.publishedLedgerRows[0].tripRecords[0].googleCalculatedMileage = 8;
  batch.trips[0].googleCalculatedMileage = 99; batch.collectedAt = '2026-11-18T10:00:00Z';
  assert.equal(createMileageReader(inputs)(fact).trips[0].miles, 8);
  delete batch.publishedLedgerRows[0].tripRecords[0].googleCalculatedMileage;
  assert.equal(createMileageReader(inputs)(fact).trips[0].miles, null);
  assert.match(createMileageReader(inputs)(fact).trips[0].reason, /not been reconciled/);
});
test('canonical merged identities and exact source-duty IDs connect without using current provider ownership', () => {
  const inputs = input(); inputs.pivitDays[0].publishedLedgerRows[0].operator = 'merged-operator';
  const read = createMileageReader(inputs, { operatorAliases: { 'merged-operator': 'operator' } });
  assert.equal(read({ ...fact, dutyId: null }).trips[0].miles, 10);
  assert.equal(read({ ...fact, providerId: 'new-current-provider' }).trips.length, 0);
});

test('reviewed dated ownership keeps Pivit mileage tied to the exact published duty and recipient evidence', () => {
  const read = createMileageReader(input());
  const reconciled = { ...fact, providerId: 'independent-group', publishedProviderId: 'provider',
    reviewedOwnership: { operatorId: fact.operatorId, sourceProviderId: 'independent-group', providerId: 'provider' } };
  const [trip] = read(reconciled).trips;
  assert.equal(trip.miles, 10);
  assert.equal(trip.evidence.publishedProviderId, 'provider');
  assert.equal(trip.evidence.bookedProviderId, 'independent-group');
  assert.deepEqual(read({ ...reconciled, dutyId: null }).trips, []);
  assert.deepEqual(read({ ...reconciled, publishedProviderId: 'other-provider' }).trips, []);
});
test('conflicting ownership, mileage and zero values retain exact trip-level findings', () => {
  const inputs = input(), batch = inputs.pivitDays[0];
  batch.trips[0].googleCalculatedMileage = '0';
  assert.equal(createMileageReader(inputs)(fact).trips[0].miles, 0);
  batch.trips.push({ ...batch.trips[0], googleCalculatedMileage: 7 });
  assert.match(createMileageReader(inputs)(fact).trips[0].reason, /different mileage/);
  batch.trips.pop();
  batch.publishedLedgerRows.push({ ...batch.publishedLedgerRows[0], provider: 'other-provider' });
  const result = createMileageReader(inputs)(fact).trips[0];
  assert.equal(result.id, 'trip-1'); assert.equal(result.miles, null); assert.match(result.reason, /conflicting dated/);
});
test('missing mileage never substitutes calculated mileage or invents a zero', () => {
  const inputs = input(); inputs.pivitDays[0].trips = [{ tripNumber: 'trip-1', calculatedTripMileage: 12 }];
  const result = createMileageReader(inputs)(fact).trips[0];
  assert.equal(result.miles, null); assert.match(result.reason, /not supplied/);
});
