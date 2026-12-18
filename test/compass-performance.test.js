import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompassPerformanceSource, projectCompassPerformance } from '../db/source-compass-performance.js';
import { buildWarehouseSnapshot, operatorTrips } from '../domain/warehouse-performance.js';
import { createWarehouseSource } from '../db/source-warehouse.js';

const divisionId = '000000000000000000000013', operatorId = '000000000000000000000002', providerId = '000000000000000000000003';
const period = { from: '2026-12-07', to: '2026-12-13' };

test('Provider Assignments reads only the scoped weekly events and rejects cross-division responses', async () => {
  const effectiveAt = '2026-11-23T06:00:00.000Z';
  const event = { id: 'event', providerId, effectiveAt, changedAt: effectiveAt, weeklyContractedHours: 88.25 };
  const division = { _id: divisionId, code: 'DIV_13' };
  const body = { divisions: [{ division, providers: [{ private: true }], hoursHistory: {
    availableSince: effectiveAt, entries: [{ ...event, actor: 'private' }] } }] };
  const source = createCompassPerformanceSource({ env: { compass_api: 'https://compass.fixture/api', compass_key: 'fixture-key' },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://compass.fixture/api/provider-ownership?division=' + divisionId);
      assert.equal(options.redirect, 'error'); assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, 'Bearer fixture-key');
      return new Response(JSON.stringify(body));
    } });
  assert.deepEqual(await source.loadProviderHours(divisionId), { divisionId, availableSince: effectiveAt, entries: [event] });
  division._id = operatorId;
  await assert.rejects(source.loadProviderHours(divisionId), /retained/);
});
const row = { id: '000000000000000000000004', componentKey: 'duty-one', divisionId, date: '2026-12-10', source: 'pivit', operatorId, providerId,
  trips: 20, serviceHours: 8, revenueHours: 7.5, otpOnTimeCount: 12, otpEligibleCount: 15, otpPct: .8,
  otpPopulation: 'compass_population', metrics: { otpBasis: 'compass_pickup_policy' }, updatedAt: '2026-12-14T12:00:00Z',
  assignments: [{ runCutDayId: 'day', operatorId, providerId, startTime: '06:00', endTime: '14:00', scheduledServiceHours: 8, scheduledRevenueHours: 7.5 }],
  sourceComponents: [{ tripRecords: [{ tripStatus: 'performed', passengerName: 'must not persist' }] }] };
const response = records => ({ records, filters: { division: divisionId, ...period } });

test('Compass records retain its counts and hours, ignore trip recalculation and reconcile corrected identities once', () => {
  const changed = { ...row, trips: 25, updatedAt: '2026-12-14T13:00:00Z' };
  const projected = projectCompassPerformance(response([row, changed, changed]), divisionId, period);
  assert.equal(projected.length, 1); assert.equal(projected[0].trips, 25);
  assert.doesNotMatch(JSON.stringify(projected), /passengerName|must not persist|tripRecords/);
  const snapshot = buildWarehouseSnapshot({ division: { _id: divisionId, code: 'DIV_13', pickupWindowMinutes: 999 },
    compassPerformance: projected, entries: [], uberDays: [], issues: [], routes: [], vehicles: [],
    operators: [{ _id: operatorId, division: divisionId, provider: providerId, name: 'Driver' }], providers: [{ _id: providerId, name: 'Provider' }] }, period);
  assert.equal(snapshot.facts.length, 1); assert.equal(snapshot.providers[0].summary.completedTrips, 25);
  assert.equal(snapshot.providers[0].summary.otpPct, .8); assert.equal(snapshot.providers[0].summary.otpOnTime, 12);
  assert.equal(snapshot.providers[0].summary.otpEligible, 15); assert.equal(snapshot.facts[0].revenueHours, 7.5);
  assert.equal(snapshot.scheduledDuties[0].hours, 7.5);
  assert.equal(snapshot.facts[0].otp.source, 'Compass API');
});

test('unknown metrics stay unknown, conflicting copies and out-of-scope/partial API responses are rejected', () => {
  assert.throws(() => projectCompassPerformance(response([row, { ...row, trips: 99 }]), divisionId, period), /conflicting/);
  assert.throws(() => projectCompassPerformance(response([{ ...row, divisionId: operatorId }]), divisionId, period), /scope/);
  assert.throws(() => projectCompassPerformance({ ...response([row]), truncated: true }, divisionId, period), /incomplete/);
  assert.throws(() => projectCompassPerformance({}, divisionId, period), /incomplete/);
  const [unknown] = projectCompassPerformance(response([{ ...row, trips: null, revenueHours: null, serviceHours: null, otpOnTimeCount: null, otpEligibleCount: null, otpPct: null }]), divisionId, period);
  assert.equal(unknown.trips, null); assert.equal(unknown.revenueHours, null);
});

test('Compass uses only fixed authenticated GETs, bounded weekly queries, and credential-free failures', async () => {
  const calls = [], source = createCompassPerformanceSource({ env: { compass_api: 'https://compass.fixture/api', compass_key: 'fixture-private-key' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options }); const parsed = new URL(url);
      return new Response(JSON.stringify({ records: [], filters: Object.fromEntries(parsed.searchParams) }));
    } });
  assert.deepEqual(await source.load(divisionId, { from: '2026-12-07', to: '2026-12-14' }), []);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.options.method, 'GET'); assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers.Authorization, 'Bearer fixture-private-key');
    assert.doesNotMatch(call.url, /key/); assert.equal(new URL(call.url).pathname, '/api/network-success/performance');
  }
  const failed = createCompassPerformanceSource({ env: { compass_api: 'https://compass.fixture', compass_key: 'secret' }, fetchImpl: async () => { throw new Error('secret'); } });
  await assert.rejects(failed.load(divisionId, period), error => !error.message.includes('secret') && /retained/.test(error.message));
});

test('API performance skips native OTP/trip calculations while retaining same-revision contract timing and on-demand trip links', async () => {
  const projected = projectCompassPerformance(response([row]), divisionId, period), queried = [];
  const entry = { _id: row.id, division: divisionId, date: row.date, source: 'pivit', updatedAt: row.updatedAt,
    components: [{ sourceRecordKey: row.componentKey, actualOperations: { actualStartAt: '2026-12-10T12:00:00Z', actualEndAt: '2026-12-10T20:00:00Z',
      sourceFields: { visionLunch: { intervals: [{ startAt: '2026-12-10T16:00:00Z', endAt: '2026-12-10T16:30:00Z' }] } } } }] };
  const source = createWarehouseSource({ uri: 'fake://source', databaseName: 'fixture', performanceSource: { load: async () => projected },
    createClient: () => ({ db: () => ({ collection: name => ({ find: (filter, { projection }) => {
      queried.push(name);
      if (name === 'networkkpientries') {
        assert.equal(projection['metrics.completedTrips'], undefined); assert.equal(projection['components.sourceFields.tripRecords.sourceTripId'], undefined);
      }
      const values = { divisions: [{ _id: divisionId, code: 'DIV_13', type: 'standard' }], networkkpientries: [entry],
        operators: [{ _id: operatorId, division: divisionId, provider: providerId, name: 'Driver' }], providers: [{ _id: providerId, name: 'Provider' }] };
      return { limit: () => ({ toArray: async () => values[name] || [] }) };
    } }) }), close: async () => {} }) });
  const raw = await source.loadSnapshot(divisionId, period), snapshot = buildWarehouseSnapshot(raw, period);
  assert.ok(!queried.includes('actualoperationssubmissions'));
  assert.equal(snapshot.facts.length, 1); assert.equal(snapshot.facts[0].completedTrips, 20);
  assert.equal(snapshot.facts[0].attendance.breaks.length, 1);
  const trips = operatorTrips(snapshot, operatorId, { pivitEntries: [{ ...entry, components: [{ sourceRecordKey: row.componentKey,
    sourceFields: { tripRecords: [{ sourceTripId: 'trip-one', tripStatus: 'performed' }] } }] }] });
  assert.equal(trips.length, 1); assert.equal(trips[0].reference, 'trip-one');
  await source.close();
});
