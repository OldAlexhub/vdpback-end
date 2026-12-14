import test from 'node:test';
import assert from 'node:assert/strict';
import { compassPickupOutcome, compassTripOtp, compassOtpReader, compactPivitOtp, compactSnapshotOtp } from '../domain/compass-otp.js';
import { buildWarehouseSnapshot, publishedOtp, summarizePerformance, pickupTiming } from '../domain/warehouse-performance.js';

const date = '2026-11-16', period = { from: date, to: date };
const division = { _id: 'division', code: 'DIV_13', type: 'standard', pickupWindowMinutes: 30, sparePickupOtpPopulation: 'all_pickups' };
const trip = (patch = {}) => ({ sourceTripId: 'trip', tripStatus: 'performed', pickupTimingBasis: 'pivit_pickup_window',
  requestedPickupAt: `${date}T13:00:31Z`, scheduledPickupAt: `${date}T14:00:00Z`, actualPickupAt: `${date}T13:30:59Z`,
  pickupWindowEndAt: `${date}T14:30:00Z`, ...patch });
const component = (patch = {}) => ({ sourceRecordKey: 'duty', sourceDutyId: 'duty', sourceRoute: '101', completedTrips: 2,
  otpOnTimeCount: 0, otpEligibleCount: 2, matchedOperator: 'operator', matchedProvider: 'provider',
  sourceFields: { tripRecords: [trip(), trip({ sourceTripId: 'late', actualPickupAt: `${date}T13:31:00Z` })] }, ...patch });
const entry = (patch = {}) => ({ _id: 'entry', division: 'division', date, source: 'pivit', route: 'route', updatedAt: `${date}T23:00:00Z`, components: [component()], ...patch });
const raw = (patch = {}) => ({ division, providers: [{ _id: 'provider', name: 'Provider' }], operators: [{ _id: 'operator', name: 'Operator', division: 'division', provider: 'provider' }],
  vehicles: [], routes: [{ _id: 'route', code: '101' }], entries: [entry()], uberDays: [], issues: [], tripActivity: [], ...patch });

test('Compass current Pivit policy replaces stale import OTP using requested pickup and whole-minute boundaries', () => {
  const source = raw(), before = structuredClone(source), snapshot = buildWarehouseSnapshot(source, period);
  const summary = snapshot.providers[0].summary;
  assert.equal(summary.otpPct, .5); assert.equal(summary.otpOnTime, 1); assert.equal(summary.otpEligible, 2);
  assert.equal(summary.completedTrips, 2); assert.equal(summary.otpSource, 'Compass');
  assert.deepEqual(summary.otpBasis, ['pivit_requested_pickup_window']); assert.equal(summary.otpCoverage.complete, true);
  assert.equal(summary.otpDefinitions[0].pickupWindowMinutes, 30);
  source.division = { ...division, pickupWindowMinutes: 31 };
  assert.equal(buildWarehouseSnapshot(source, period).providers[0].summary.otpPct, 1);
  assert.equal(snapshot.providers[0].summary.otpPct, .5); // Existing output stays pinned.
  assert.deepEqual({ ...source, division }, before);
});

test('compact reporting inputs preserve Compass OTP, coverage and confirmed-trip activity without retaining trip arrays', () => {
  const source = raw();
  const before = structuredClone(source);
  source.entries.push(entry({ _id: 'spare-entry', source: 'spare', components: [component({ sourceDutyId: 'spare-duty', sourceFields: {}, completedTrips: 0,
    actualOperations: { submission: 'confirmed', runCutDay: 'day' } })] }));
  source.tripActivity.push({ _id: 'confirmed', division: 'division', status: 'confirmed', source: 'spare', rows: [{ date, route: 'route', sourceRoute: '101',
    sourceDutyId: 'spare-duty', runCutDay: 'day', operator: 'operator', tripRecords: [trip({ tripStatus: 'cancelled', pickupTimingBasis: 'spare_pickup_otp' })] }] });
  const original = structuredClone(source);
  const compact = compactSnapshotOtp({ ...source, entries: compactPivitOtp(source.entries, source.division) }, period);
  assert.ok(compact.entries.every(row => row.components.every(component => !component.sourceFields?.tripRecords)));
  assert.ok(compact.tripActivity.every(row => row.rows.every(duty => !duty.tripRecords)));
  const { refreshedAt: directAt, resolveOperator: directResolve, ...direct } = buildWarehouseSnapshot(source, period);
  const { refreshedAt: compactAt, resolveOperator: compactResolve, ...reduced } = buildWarehouseSnapshot(compact, period);
  assert.deepEqual(reduced, direct);
  assert.deepEqual(source, original);
  assert.equal(source.entries[0].components[0].sourceFields.tripRecords.length, before.entries[0].components[0].sourceFields.tripRecords.length);
  assert.equal(reduced.facts.find(row => row.source === 'spare').hasTripData, true);
});

test('Spare uses the Compass-selected arrive-by population without substituting all completed trips', () => {
  const settings = { ...division, sparePickupOtpPopulation: 'arrive_by_pickups' };
  const spare = patch => trip({ pickupTimingBasis: 'spare_pickup_otp', pickupWindowEndAt: `${date}T13:30:00Z`, sparePickupLatenessSeconds: 900, ...patch });
  const records = [spare({ spareArriveBy: true }), spare({ spareArriveBy: true, actualPickupAt: `${date}T13:31:00Z` }), spare({ spareArriveBy: false })];
  const result = compassTripOtp(records, settings, { expectedCompletedTrips: 3 });
  assert.equal(result.otp.numerator, 1); assert.equal(result.otp.denominator, 2); assert.equal(result.otp.complete, true);
  assert.equal(result.otpPopulation, 'spare_arrive_by_pickup_otp'); assert.equal(result.otp.excludedTrips, 1);
  const aggregate = publishedOtp([{ ...result, completedTrips: 3 }]);
  assert.equal(aggregate.value, .5); assert.equal(aggregate.complete, true); assert.equal(aggregate.expectedEligibleTrips, 2);
  delete records[2].spareArriveBy;
  const incomplete = compassTripOtp(records, settings, { expectedCompletedTrips: 3 });
  assert.equal(incomplete.otp.denominator, 2); assert.equal(incomplete.otp.complete, false); assert.equal(incomplete.otpRepairPendingTrips, 1);
});

test('partial timing preserves known totals and coverage while cancellation and open Pivit trips cannot earn OTP', () => {
  const source = raw();
  source.entries[0].components[0].sourceFields.tripRecords[1].actualPickupAt = null;
  const summary = buildWarehouseSnapshot(source, period).providers[0].summary;
  assert.equal(summary.completedTrips, 2); assert.equal(summary.otpPct, 1); assert.equal(summary.otpEligible, 1);
  assert.equal(summary.otpMissingRecords, 1); assert.equal(summary.otpCoverage.complete, false);
  const result = compassTripOtp([trip({ tripStatus: 'cancelled' }), trip({ tripStatus: 'open' })], division);
  assert.equal(result.otp.denominator, 0); assert.equal(result.otp.numerator, 0);
  const noRequested = trip({ requestedPickupAt: null }); assert.equal(pickupTiming(noRequested, division), 'unavailable');
  // A complete-looking partial manifest cannot claim full duty coverage.
  const partial = compassTripOtp([trip()], division, { expectedCompletedTrips: 10 });
  assert.equal(partial.otp.denominator, 1); assert.equal(partial.otp.missingTrips, 9); assert.equal(partial.otp.complete, false);
});

test('counts aggregate across provider and operator duties rather than averaging percentages', () => {
  const source = raw();
  source.entries.push(entry({ _id: 'second', components: [component({ sourceRecordKey: 'second', sourceDutyId: 'second', completedTrips: 8,
    sourceFields: { tripRecords: Array.from({ length: 8 }, (_, index) => trip({ sourceTripId: `second-${index}` })) } })] }));
  const snapshot = buildWarehouseSnapshot(source, period);
  assert.equal(snapshot.providers[0].summary.otpPct, .9); assert.equal(snapshot.operators[0].summary.otpPct, .9);
  assert.equal(summarizePerformance(snapshot.facts, []).otpEligible, 10);
});

test('only exact referenced confirmed duties supply Compass report OTP; removed and conflicting duties cannot replace counts', () => {
  const source = raw(); source.entries = [entry({ source: 'spare', components: [component({ sourceFields: {}, sourceFormat: 'spare_kpi_otp_ap',
    actualOperations: { submission: 'confirmed', runCutDay: 'day' }, assignment: { runCutDay: 'day' } })] })];
  const row = { date, route: 'route', sourceRoute: '101', sourceDutyId: 'duty', runCutDay: 'day', tripRecords: [trip({ pickupTimingBasis: 'spare_pickup_otp', pickupWindowEndAt: `${date}T13:30:00Z` })] };
  source.tripActivity = [{ _id: 'confirmed', division: 'division', source: 'spare', status: 'confirmed', rows: [row,
    { ...row, confirmedAction: 'excluded' }, { ...row, supersededBy: 'new' }, { ...row, matchStatus: 'duplicate' }, { ...row, route: 'other', runCutDay: 'other', sourceDutyId: 'other' }] },
  { _id: 'unlinked', division: 'division', source: 'spare', status: 'confirmed', rows: [{ ...row, tripRecords: [trip({ actualPickupAt: `${date}T23:00:00Z` })] }] }];
  assert.equal(buildWarehouseSnapshot(source, period).providers[0].summary.otpPct, 1);
  source.tripActivity[0].status = 'draft';
  assert.equal(buildWarehouseSnapshot(source, period).providers[0].summary.otpPct, 0); // Source summary only.
  source.tripActivity[0].status = 'confirmed'; source.tripActivity[0].rows.push(structuredClone(row));
  assert.equal(buildWarehouseSnapshot(source, period).providers[0].summary.otpPct, 0); // Ambiguous match retains published summary.
});

test('summary-only data stays reported, while excluded Compass Pivit drivers and unrelated Vision summaries do not inflate OTP', () => {
  const source = raw(); source.entries[0].components[0].sourceFields.tripRecords = [];
  const summaryOnly = buildWarehouseSnapshot(source, period).providers[0].summary;
  assert.equal(summaryOnly.otpPct, 0); assert.equal(summaryOnly.completedTrips, 2);
  source.entries[0].components[0].sourceFields.pivitDriverId = '56453';
  assert.equal(buildWarehouseSnapshot(source, period).providers[0].summary.otpPct, null);
  const vision = raw({ tripActivity: [{ _id: 'confirmed', division: 'division', status: 'confirmed', source: 'vision', rows: [{ date, tripRecords: [trip()] }] }] });
  const result = compassOtpReader(vision, period)(entry({ source: 'vision' }), component({ sourceFields: {} }));
  assert.equal(result.otp.denominator, 0); assert.equal(result.otp.evidence.summaryExcluded, true);
});

test('other Compass pickup rules retain source flags, clock-only manifests, overnight times and zero-minute windows', () => {
  const settings = { code: 'DIV_6', pickupWindowMinutes: 0 };
  const clockTrip = { tripStatus: 'performed', scheduledPickupTime: '23:55', actualPickupTime: '00:05' };
  assert.equal(compassPickupOutcome(clockTrip, settings).status, 'late');
  assert.equal(compassPickupOutcome(clockTrip, { ...settings, pickupWindowMinutes: 10 }).status, 'on_time');
  assert.equal(compassPickupOutcome({ ...clockTrip, visionPickupLate: false }, settings).status, 'on_time');
  assert.equal(compassPickupOutcome(trip({ pickupTimingBasis: 'spare_pickup_otp', sparePickupLatenessSeconds: 1 }), settings).status, 'late');
  assert.equal(compassPickupOutcome(trip({ pickupTimingBasis: 'spare_pickup_otp', sparePickupLatenessSeconds: 0 }), settings).status, 'on_time');
  assert.equal(compassPickupOutcome(trip({ requestedPickupAt: null, pickupWindowEndAt: `${date}T13:30:00Z` }), settings).status, 'late');
});
