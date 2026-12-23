import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { buildWarehouseSnapshot, operatorTrips, pickupTiming, reportingPeriod } from '../domain/warehouse-performance.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { createApp } from '../app.js';
import { hashPassword } from '../auth/passwords.js';
import { orionHistory, appendOrionSnapshot } from './fixtures/orion-hours.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const ids = Object.fromEntries(['division', 'other', 'operator', 'operator2', 'provider', 'provider2', 'vehicle', 'duty', 'route', 'submission', 'entry', 'alias'].map((key, index) => [key, (index + 1).toString(16).padStart(24, '0')]));
const period = { from: '2026-11-30', to: '2026-12-13' };

test('overlapping verified page loads share a snapshot, but never adopt an unverified in-flight load', async () => {
  const scope = new AsyncLocalStorage(); let calls = 0, release;
  const warehouse = createWarehouseService({ isFreshRead: () => !!scope.getStore(), source: { async loadSnapshot() {
    calls++; await new Promise(resolve => { release = resolve; }); return rawFixture();
  } } });
  const waitForRead = async count => { while (calls < count) await new Promise(resolve => setImmediate(resolve)); };
  const first = warehouse.directory(ids.division, period); await waitForRead(1);
  const fresh = () => scope.run(true, () => { warehouse.refresh(ids.division); return warehouse.directory(ids.division, period); });
  const second = fresh(), third = fresh(); release();
  await first; await waitForRead(2);
  const fourth = fresh(); assert.equal(calls, 2);
  release(); await Promise.all([second, third, fourth]); assert.equal(calls, 2);
});
const baseComponent = () => ({ sourceRecordKey: 'duty-1', sourceDutyId: 'duty-1', sourceRoute: 'R1', completedTrips: 100, otpOnTimeCount: 99, otpEligibleCount: 100,
  matchedOperator: ids.operator, matchedProvider: ids.provider, matchedVehicle: ids.vehicle, assignment: { operator: ids.operator, provider: ids.provider, runCutDay: ids.duty, lateToFirst: true },
  actualOperations: { runCutDay: ids.duty, submission: ids.submission } });
function rawFixture() {
  return { division: { _id: ids.division, pickupWindowMinutes: 30 },
    operators: [{ _id: ids.operator, division: ids.division, name: 'Operator A', provider: ids.provider, active: true }, { _id: ids.operator2, division: ids.other, name: 'Other operator', provider: ids.provider2 }],
    vehicles: [{ _id: ids.vehicle, division: ids.division, code: 'V1', provider: ids.provider }],
    providers: [{ _id: ids.provider, name: 'Provider A' }, { _id: ids.provider2, name: 'Other provider' }],
    entries: [{ _id: ids.entry, division: ids.division, date: period.from, source: 'pivit', route: ids.route, metrics: { completedTrips: 100 }, components: [baseComponent()], updatedAt: '2026-12-01' }],
    uberDays: [], issues: [], routes: [],
  };
}

test('a prepared statement cycle shares large inputs once and produces identical holiday calculations', async () => {
  const raw = rawFixture(); raw.division = { ...raw.division, type: 'standard', code: 'DIV_13', timezone: 'America/Chicago' };
  const history = orionHistory(40, 'DIV_13', '2026-11-29', ids.provider, ids.division);
  let snapshots = 0, inputs = 0, identities = 0, clock = 0;
  const warehouse = createWarehouseService({ clock: () => clock, cacheMs: 1,
    source: { loadSnapshot: async () => { snapshots++; return raw; }, loadProviderLinks: async () => history.links,
      loadAdjustmentLinks: async () => { identities++; return []; }, loadCalculationInputs: async () => { inputs++; return {}; } },
    financeSource: { load: async () => ({ bonuses: [], deductions: [] }) },
    identitySource: { loadContractHourHistory: async () => ({ snapshots: history.snapshots, eligibilities: history.eligibilities }) },
  });
  const holiday = { id: 'holiday', dates: ['2026-12-01'] };
  const expected = await warehouse.statement(ids.division, ids.provider, period, period, [], null, [], holiday);
  const prepared = await warehouse.prepareStatementCycle(ids.division, period);
  const before = { snapshots, inputs, identities };
  for (let attempt = 0; attempt < 5; attempt++) {
    clock += 10000;
    assert.deepEqual(await warehouse.statement(ids.division, ids.provider, period, period, [], null, [], holiday, prepared), expected);
  }
  assert.equal(snapshots, before.snapshots, 'A slow cycle does not repeatedly rebuild the roster.');
  assert.equal(inputs - before.inputs, 1); assert.equal(identities - before.identities, 1);
  assert.deepEqual(prepared.servicePayeeKeys, [`provider:${ids.provider}`]);
  await assert.rejects(warehouse.statement(ids.other, ids.provider, period, period, [], null, [], holiday, prepared), /does not match/);
});

test('Division 6 forced statement reads share only saved Orlando prices for the prepared cycle', async () => {
  const raw = rawFixture();
  raw.division = { ...raw.division, type:'standard', code:'DIV_6', timezone:'America/New_York' };
  let reads = 0;
  const warehouse = createWarehouseService({
    source: {loadSnapshot:async()=>raw,loadAdjustmentLinks:async()=>[],loadCalculationInputs:async()=>({})},
    sourceSync: {reader:(_name,load)=>load,isFresh:()=>true,track:()=>{}},
    fuelPrices: {orlando:{load:async(from,to)=>{
      reads++;
      assert.deepEqual({from,to},period);
      return {seriesId:'AAA_ORLANDO_REGULAR',status:'available',observations:[{date:from,price:'3.2510'}]};
    }}}
  });
  const prepared = await warehouse.prepareStatementCycle(ids.division,period);
  const schedule = {id:'div6-sbp',rates:[{role:'core',unit:'trip',amountCents:2200},{role:'fuel',unit:'completed trip',amountCents:125}]};
  const terms = [{from:period.from,through:period.to,schedule}];
  for (let i=0;i<2;i++) {
    const report = await warehouse.statement(ids.division,ids.provider,period,period,terms,null,[],null,prepared);
    assert.equal(report.calculation.fuel.rows[0].price,'3.2510');
  }
  assert.equal(reads,1);
});

test('standard provider statements load exact Orion history separately from financial outages; independent and Uber statements do not', async () => {
  const raw = rawFixture(); raw.division = { ...raw.division, type: 'standard', code: 'DIV_6', timezone: 'America/Chicago' };
  const history = orionHistory(40, 'DIV_6', '2026-11-29', ids.provider, ids.division);
  appendOrionSnapshot(history, 50, '2026-12-02', 'DIV_6');
  let calls = 0, failed = false;
  const source = { loadSnapshot: async () => raw, loadProviderLinks: async () => history.links, loadCalculationInputs: async () => ({}) };
  const identitySource = { async loadContractHourHistory(sourceIds) {
    calls++; assert.deepEqual(sourceIds, ['orion-provider']); if (failed) throw new Error('private source failure');
    return { snapshots: history.snapshots, eligibilities: history.eligibilities };
  } };
  const warehouse = createWarehouseService({ source, identitySource });
  const result = await warehouse.statement(ids.division, ids.provider, period);
  assert.equal(calls, 1); assert.deepEqual(result.weekly.map(row => row.contractedHours), [40, 50]);
  assert.equal(result.summary.completedTrips, 100);
  assert.equal(result.weekly[0].commitment.policy, 'orion_following_monday_v1');
  failed = true;
  const unavailable = await warehouse.statement(ids.division, ids.provider, period);
  assert.equal(unavailable.weekly[0].contractedHours, null); assert.equal(unavailable.summary.completedTrips, 100);
  assert.ok(!JSON.stringify(unavailable).includes('private source failure'));
  raw.providers[0].name = 'BIG STAR-6'; calls = 0;
  const independent = await createWarehouseService({ source, identitySource }).statement(ids.division, ids.provider, period, period, [], ids.operator);
  assert.equal(independent.payee.type, 'operator'); assert.equal(calls, 0);
  raw.providers[0].name = 'Provider A'; raw.division.type = 'uber';
  const uber = await createWarehouseService({ source, identitySource }).statement(ids.division, ids.provider, period);
  assert.ok(uber); assert.equal(calls, 0);
});

test('reporting history defaults to Oct 1 for standard divisions and Sep 28 for Uber through today in New York', () => {
  const now = new Date('2026-12-03T15:00:00Z');
  assert.deepEqual(reportingPeriod({}, now), { from: '2026-10-01', to: '2026-12-03' });
  assert.deepEqual(reportingPeriod({}, now, 'uber'), { from: '2026-09-28', to: '2026-12-03' });
  assert.equal(reportingPeriod({}, new Date('2026-12-04T02:00:00Z'), 'uber').to, '2026-12-03');
  for (const query of [{ from: '2026-02-30', to: '2026-03-02' }, { from: period.to, to: period.from }, { from: ['2026-10-01'], to: '2026-12-03' }, { from: '2026-09-30', to: '2026-12-03' }, { from: '2026-10-01', to: '2026-12-04' }, { from: period.from }]) assert.throws(() => reportingPeriod(query, now), RangeError);
  assert.throws(() => reportingPeriod({ from: '2026-09-27', to: '2026-12-03' }, now, 'uber'), RangeError);
  assert.deepEqual(reportingPeriod({ from: '2026-09-28', to: '2026-09-30' }, now, 'uber'), { from: '2026-09-28', to: '2026-09-30' });
});

test('confirmed trip matching indexes submission/source/date without repeatedly scanning unrelated duties', () => {
  const raw = rawFixture(); let submissionLookups = 0;
  raw.entries = Array.from({ length: 500 }, (_, index) => ({ ...raw.entries[0], _id: `entry-${index}`,
    components: [{ ...baseComponent(), completedTrips: 0, sourceRecordKey: `row-${index}`, sourceDutyId: `duty-${index}` }] }));
  raw.tripActivity = [{ _id: { toString() { submissionLookups++; return ids.submission; } }, division: ids.division, source: 'pivit', status: 'confirmed',
    rows: Array.from({ length: 500 }, (_, index) => ({ date: period.from, operator: ids.operator, sourceDutyId: `duty-${index}`, runCutDay: ids.duty, tripRecords: [{ sourceRow: index }] })) }];
  const snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.facts.length, 500);
  assert.ok(snapshot.facts.every(fact => fact.hasTripData));
  assert.equal(submissionLookups, 2); // One index pass for Compass OTP and one for reported activity.
});

test('full history retains its start beyond 93 days and across years', () => {
  const now = new Date('2027-02-01T15:00:00Z');
  for (const [type, start] of [['standard', '2026-10-01'], ['uber', '2026-09-28']]) {
    const history = { from: start, to: '2027-02-01' };
    assert.deepEqual(reportingPeriod({}, now, type), history);
    assert.deepEqual(reportingPeriod(history, now, type), history);
  }
});

test('provider connections count current and historical operators once without repeated ID conversion', () => {
  const raw = rawFixture(); let providerLookups = 0;
  raw.providers[0]._id = { toString() { providerLookups++; return ids.provider; } };
  raw.operators[0].provider = ids.provider2;
  raw.operators[1].division = ids.division;
  raw.entries[0].components = Array.from({ length: 100 }, (_, index) => ({ ...baseComponent(), sourceRecordKey: `duty-${index}` }));
  raw.entries[0].components.push({ ...baseComponent(), sourceRecordKey: 'unlinked', matchedOperator: 'unknown' });
  const snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.providers.find(row => row.id === ids.provider).operatorCount, 1);
  assert.equal(snapshot.providers.find(row => row.id === ids.provider2).operatorCount, 2);
  assert.equal(snapshot.unassignedRecords, 1);
  assert.ok(providerLookups < 20, 'provider IDs must not be converted per operator/trip pair');
});

test('division membership, published source keys and issue flags prevent cross-division leakage and double counting', () => {
  const raw = rawFixture();
  raw.entries.push({ ...raw.entries[0], _id: 'older-entry', updatedAt: '2026-11-30' });
  raw.entries.push({ ...raw.entries[0], _id: 'foreign-entry', division: ids.other, components: [{ ...baseComponent(), sourceRecordKey: 'foreign' }] });
  raw.issues.push({ _id: 'issue-1', division: ids.division, date: new Date(period.from), operator: ids.operator, runCutDay: ids.duty, route: ids.route, disruptionType: 'Late to First' });
  raw.issues.push({ ...raw.issues[0], _id: 'duplicate-issue' });
  raw.issues.push({ ...raw.issues[0], _id: 'closure', disruptionType: 'Early Route Closure' });
  const snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.operators.length, 1);
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.facts.length, 1);
  assert.equal(snapshot.operators[0].summary.completedTrips, 100);
  assert.equal(snapshot.operators[0].summary.otpPct, .99);
  assert.equal(snapshot.operators[0].summary.lateToFirst, 1);
  assert.equal(snapshot.operators[0].summary.closures, 1);
  assert.equal(snapshot.events.length, 2);
  assert.deepEqual(snapshot.providers[0].summary, snapshot.operators[0].summary);
});

test('OTP is weighted by eligible events, uses the warehouse percentage fallback, and preserves unavailable Uber fields', () => {
  const raw = rawFixture();
  raw.entries[0].components.push({ ...baseComponent(), sourceRecordKey: 'second', completedTrips: 10, otpOnTimeCount: 5, otpEligibleCount: 10 });
  let summary = buildWarehouseSnapshot(raw, period).operators[0].summary;
  assert.equal(summary.otpPct, 104 / 110);
  delete raw.entries[0].components[1].otpOnTimeCount;
  delete raw.entries[0].components[1].otpEligibleCount;
  raw.entries[0].components[1].otpPct = .6;
  summary = buildWarehouseSnapshot(raw, period).operators[0].summary;
  assert.equal(summary.otpPct, 105 / 110);
  assert.equal(summary.otpEstimated, true);
  raw.entries = [];
  raw.uberDays = [{ _id: 'daily', division: ids.division, serviceDate: period.from, operator: ids.operator, provider: ids.provider, metrics: { completedTrips: 0 }, complete: true }];
  summary = buildWarehouseSnapshot(raw, period).operators[0].summary;
  assert.equal(summary.completedTrips, 0);
  assert.equal(summary.otpPct, null);
  assert.equal(summary.lateDeploy, null);
  assert.equal(summary.closures, null);
});

test('published component hours retain missing values and never duplicate aggregate route hours', () => {
  const raw = rawFixture();
  raw.entries[0].metrics.reportedRevenueHours = 99;
  raw.entries[0].components[0].actualOperations = { actualRevenueHours: 4.5, actualServiceHours: 5, revenueHoursBasis: 'source_reported' };
  Object.assign(raw.entries[0].components[0].assignment, { startTime: '08:00', endTime: '16:00' });
  Object.assign(raw.entries[0].components[0].actualOperations, { actualStartAt: '2026-11-30T13:30:00Z', actualEndAt: '2026-11-30T22:30:00Z', serviceHoursBasis: 'source_reported' });
  raw.entries[0].components.push({ ...baseComponent(), sourceRecordKey: 'second', actualOperations: {} });
  let facts = buildWarehouseSnapshot(raw, period).facts;
  assert.deepEqual(facts.map((row) => row.revenueHours), [4.5, null]);
  assert.deepEqual(facts.map((row) => row.serviceHours), [5, null]);
  assert.equal(facts[0].attendance.scheduledStartTime, '08:00');
  assert.equal(facts[0].attendance.actualStartAt, '2026-11-30T13:30:00Z');
  assert.equal(facts[1].attendance.actualStartAt, null);
  raw.entries[0].components[1].reportedRevenueHours = 0;
  facts = buildWarehouseSnapshot(raw, period).facts;
  assert.equal(facts[1].revenueHours, 0);
  assert.equal(facts[1].hoursBasis, 'source_reported');
});

test('manual assignments, merged IDs and historical provider attribution are respected without name matching', async () => {
  const raw = rawFixture();
  raw.operators[0].provider = ids.provider2;
  raw.operators.push({ _id: ids.alias, division: ids.division, name: 'Former record', mergedInto: ids.operator });
  raw.entries[0].components[0].matchedOperator = ids.alias;
  const service = createWarehouseService({ source: { async loadSnapshot() { return raw; }, async loadTrips() { return {}; } } });
  const historicalProvider = await service.provider(ids.division, ids.provider, period);
  assert.equal(historicalProvider.operators.length, 1);
  assert.equal(historicalProvider.operators[0].id, ids.operator);
  assert.equal(historicalProvider.operators[0].currentAssignment, false);
  assert.equal(historicalProvider.operators[0].hasProviderActivity, true);
  assert.equal(historicalProvider.provider.summary.completedTrips, 100);
  const currentProvider = await service.provider(ids.division, ids.provider2, period);
  assert.equal(currentProvider.operators[0].summary.completedTrips, null);
  assert.equal(currentProvider.operators[0].hasProviderActivity, false, 'prior work belongs to the historical provider');
  raw.entries[0].assignmentOverride = { operator: null, provider: ids.provider };
  const snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.facts[0].operatorId, null);
  assert.equal(snapshot.unassignedRecords, 1);
  assert.equal(snapshot.operators[0].summary.completedTrips, null);
});

test('trip ledger excludes excluded, superseded and unrelated submissions and de-duplicates stable trip IDs', () => {
  const raw = rawFixture();
  raw.entries[0].source = 'spare';
  const snapshot = buildWarehouseSnapshot(raw, period);
  const row = { rowKey: 'r1', date: period.from, operator: ids.operator, runCutDay: ids.duty, sourceDutyId: 'duty-1', confirmedAction: 'reconciled', matchStatus: 'matched',
    tripRecords: [{ sourceTripId: 'TRIP-1', tripStatus: 'performed', actualPickupAt: '2026-11-30T16:05:00Z', scheduledPickupAt: '2026-11-30T16:00:00Z', scheduledPickupSource: 'Spare Scheduled Pickup Time' }] };
  const submission = { _id: ids.submission, division: ids.division, source: 'spare', status: 'confirmed', rows: [row, row, { ...row, rowKey: 'excluded', confirmedAction: 'excluded' }, { ...row, rowKey: 'superseded', supersededBy: 'later' }] };
  const trips = operatorTrips(snapshot, ids.operator, { submissions: [submission, { ...submission, _id: 'unlinked' }, { ...submission, division: ids.other }] });
  assert.equal(trips.length, 1);
  assert.equal(trips[0].timing, 'unavailable');
  assert.equal(trips[0].reference, 'TRIP-1');
  assert.deepEqual(operatorTrips(snapshot, ids.operator2, { submissions: [submission] }), []);
  raw.entries[0].assignmentOverride = { operator: ids.operator2, provider: ids.provider2 };
  const reassigned = buildWarehouseSnapshot(raw, period);
  assert.equal(operatorTrips(reassigned, ids.operator2, { submissions: [submission] }).length, 1);
  assert.equal(operatorTrips(reassigned, ids.operator, { submissions: [submission] }).length, 0);
});

test('pickup outcomes preserve Vision flags, Spare source tolerance, Pivit deadlines and unknown timing', () => {
  const trip = { tripStatus: 'performed', scheduledPickupAt: '2026-11-30T16:00:00Z', actualPickupAt: '2026-11-30T16:30:00Z' };
  assert.equal(pickupTiming(trip, { pickupWindowMinutes: 30 }), 'on_time');
  assert.equal(pickupTiming(trip, { pickupWindowMinutes: 15 }), 'late');
  assert.equal(pickupTiming({ ...trip, visionPickupLate: false }, { pickupWindowMinutes: 0 }), 'on_time');
  assert.equal(pickupTiming({ ...trip, pickupTimingBasis: 'spare_pickup_otp', sparePickupLatenessSeconds: 1 }, { pickupWindowMinutes: 30 }), 'late');
  assert.equal(pickupTiming({ ...trip, pickupTimingBasis: 'pivit_pickup_window', pickupWindowEndAt: '2026-11-30T16:20:00Z' }, { pickupWindowMinutes: 30 }), 'late');
  assert.equal(pickupTiming({ ...trip, tripStatus: 'cancelled' }, { pickupWindowMinutes: 30 }), 'unavailable');
  assert.equal(pickupTiming({ ...trip, actualPickupAt: null }, { pickupWindowMinutes: 30 }), 'unavailable');
});

test('Division 13 trip timing follows requested Pivit pickup and Spare window end at whole-minute precision',()=>{
  const division={code:'DIV_13',pickupWindowMinutes:30};
  const trip={tripStatus:'performed',pickupTimingBasis:'pivit_requested_pickup_window',requestedPickupAt:'2026-12-09T13:18:27Z',
    scheduledPickupAt:'2026-12-09T13:40:00Z',pickupWindowEndAt:'2026-12-09T13:30:00Z',actualPickupAt:'2026-12-09T13:48:59.999Z'};
  assert.equal(pickupTiming(trip,division),'on_time');
  assert.equal(pickupTiming({...trip,actualPickupAt:'2026-12-09T13:49:00Z'},division),'late');
  assert.equal(pickupTiming({...trip,requestedPickupAt:null},division),'unavailable');
  assert.equal(pickupTiming({...trip,tripStatus:'picked_up_open'},division),'unavailable');
  const spare={...trip,pickupTimingBasis:'spare_pickup_window_end',pickupWindowEndAt:'2026-12-09T13:48:00Z',sparePickupLatenessSeconds:100};
  assert.equal(pickupTiming(spare,division),'on_time');
  assert.equal(pickupTiming({...spare,pickupWindowEndAt:null},division),'unavailable');
  assert.equal(pickupTiming({...spare,actualPickupAt:'2026-12-09T13:49:00Z'},division),'late');
});

test('invoice detail outages do not hide published trips, OTP or available reports',async()=>{
  const raw=rawFixture();raw.division.code='DIV_13';
  const service=createWarehouseService({source:{loadSnapshot:async()=>raw,loadInvoiceInputs:async()=>{throw new Error('fixture outage');},
    loadInvoiceReports:async()=>({incidents:[],feedbackSettings:[{customerServiceTicketStartMonth:'2026-10'}],feedbackTickets:[]})}});
  const result=await service.invoicing(ids.division,period);
  assert.equal(result.metrics.fulfilled,100);assert.equal(result.performance.otp.value,.99);assert.equal(result.performance.otp.complete,true);
  assert.equal(result.metrics.accidents,0);assert.equal(result.metrics.complaints,0);assert.equal(result.metrics.revenueMiles,undefined);
  assert.ok(result.issues.some(issue=>issue.field==='Pivit trip detail and fares'));
});

test('service caches one snapshot, keeps provider and operator totals consistent and never returns foreign profile IDs', async () => {
  let reads = 0, time = 1000;
  const service = createWarehouseService({ clock: () => time, source: { async loadSnapshot() { reads++; return rawFixture(); }, async loadTrips() { return {}; } } });
  const [directory, provider, operator] = await Promise.all([service.directory(ids.division, period), service.provider(ids.division, ids.provider, period), service.operator(ids.division, ids.operator, period)]);
  assert.equal(reads, 1);
  assert.deepEqual(provider.operators[0].summary, operator.operator.summary);
  assert.equal(directory.providers[0].summary.completedTrips, 100);
  assert.equal(await service.operator(ids.division, ids.operator2, period), null);
  assert.equal(await service.provider(ids.division, ids.provider2, period), null);
  assert.ok(!Object.hasOwn(provider, 'trips'));
  time += 31000;
  await service.directory(ids.division, period);
  assert.equal(reads, 2);
});

test('asset activity uses full division trip history, independent of selected dates and source roster status', async () => {
  const raw = rawFixture();
  raw.operators[0].active = false;
  raw.providers[0].active = false;
  raw.operators[1].division = ids.division;
  raw.vehicles.push({ _id: ids.alias, division: ids.division, provider: ids.provider2, code: 'Unused vehicle' });
  let reads = 0;
  const source = { async loadSnapshot(division, range) { reads++; assert.deepEqual(range, history); return raw; }, async loadTrips() { return {}; } };
  const service = createWarehouseService({ source });
  const history = { from: '2026-10-01', to: '2026-12-03' };
  const narrow = { from: '2026-12-02', to: '2026-12-03' };
  const all = await service.directory(ids.division, history, history);
  const filtered = await service.directory(ids.division, narrow, history);
  assert.equal(reads, 1);
  for (const [kind, activeId, inactiveId] of [['providers', ids.provider, ids.provider2], ['operators', ids.operator, ids.operator2], ['vehicles', ids.vehicle, ids.alias]]) {
    assert.equal(all[kind].find((record) => record.id === activeId).hasTripData, true);
    assert.equal(filtered[kind].find((record) => record.id === activeId).hasTripData, true);
    assert.equal(filtered[kind].find((record) => record.id === inactiveId).hasTripData, false);
  }
  assert.equal(filtered.operators.find((record) => record.id === ids.operator).summary.completedTrips, null);
  const profile = await service.operator(ids.division, ids.operator, narrow, 1, history);
  assert.equal(profile.operator.hasTripData, true);
  assert.equal(profile.daily.length, 0);
});

test('provider operator activity uses full scoped history and keeps linked warehouse status separate', async () => {
  const raw = rawFixture();
  Object.assign(raw.operators[1], { division: ids.division, provider: ids.provider });
  const roster = { kind: 'operator', division: ids.division, entityId: ids.operator2, reconciliation: 'linked', status: 'DOT SCREENING' };
  raw.rosterStates = [roster, { ...roster, division: ids.other, status: 'ARCHIVED' },
    { ...roster, reconciliation: 'unlinked', status: 'IN-SERVICE' }];
  const narrow = { from: period.to, to: period.to };
  const service = createWarehouseService({ source: { loadSnapshot: async () => raw } });
  const report = () => service.provider(ids.division, ids.provider, narrow, period);
  const initial = await report();
  const active = initial.operators.find(row => row.id === ids.operator);
  const pending = initial.operators.find(row => row.id === ids.operator2);
  assert.equal(active.summary.completedTrips, null);
  assert.equal(active.hasProviderActivity, true);
  assert.equal(pending.hasProviderActivity, false);
  assert.equal(pending.roster.status, 'DOT SCREENING');
  raw.compassPerformance = [{ id: 'first', operatorId: ids.operator2, providerId: ids.provider, source: 'pivit', date: period.from, trips: null, hasTripData: true }];
  service.refresh(ids.division);
  assert.equal((await report()).operators.find(row => row.id === ids.operator2).hasProviderActivity, true, 'confirmed trip with an incomplete count');
  Object.assign(raw.compassPerformance[0], { hasTripData: false, serviceHours: 3 });
  service.refresh(ids.division);
  assert.equal((await report()).operators.find(row => row.id === ids.operator2).hasProviderActivity, true, 'retain partial service');
});

test('provider analytics use published Compass totals and restrict trip detail to the dated owner', async () => {
  const raw = rawFixture();
  Object.assign(raw.division, { code: 'DIV_13', lateDeployGraceMinutes: 7, pickupWindowMinutes: 18 });
  raw.compassPerformance = [ids.provider, ids.provider2].map((providerId, index) => ({
    id: ids.entry, componentKey: 'record' + index, date: period.from, routeId: index ? ids.other : ids.route, providerId, operatorId: ids.operator, source: 'pivit',
    trips: 3, hasTripData: true, otpOnTimeCount: 2, otpEligibleCount: 3, revenueHours: 2,
  }));
  const entries = [{ _id: ids.entry, division: ids.division, date: period.from, source: 'pivit',
    components: [0, 1].map(i => ({ sourceRecordKey: 'record' + i, sourceFields: { tripRecords: [{ sourceTripId: 'trip-' + i, tripStatus: 'performed' }] } })) }];
  const service = createWarehouseService({ source: { loadSnapshot: async () => raw,
    loadRouteExceptions: async () => [ids.route,ids.other].map((route,index)=>({route,effectiveDate:period.from,breakMinutes:index?90:20})),
    loadTrips: async scoped => {
    assert.deepEqual(scoped.facts.map(fact => fact.providerId), [ids.provider]);
    return { pivitEntries: entries };
  } } });
  const report = await service.provider(ids.division, ids.provider, period, period, { analytics: true });
  assert.equal(report.daily[0].otpPct, 2 / 3);
  assert.equal(report.daily[0].completedTrips, 3);
  assert.equal(report.standards.pickupWindowMinutes, 18);
  assert.equal(report.standards.lateDeployGraceMinutes, 7);
  assert.deepEqual(report.standards.exceptions.map(row => row.value), [20]);
  const trips = await service.providerTrips(ids.division, ids.provider, ids.operator, period, period);
  assert.deepEqual(trips.map(row => row.reference), ['trip-0']);
  assert.equal(trips[0].timing, undefined);
  assert.equal(await service.providerTrips(ids.division, ids.provider, ids.operator2, period, period), null);
});

test('zero-trip duties and issue logs alone do not activate assets; confirmed trip evidence does', () => {
  const raw = rawFixture();
  raw.entries[0].components[0].completedTrips = 0;
  raw.issues = [{ _id: 'issue', division: ids.division, date: new Date(period.from), operator: ids.operator, runCutDay: ids.duty, disruptionType: 'Late Deploy' }];
  let snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.providers[0].hasTripData, false);
  assert.equal(snapshot.operators[0].hasTripData, false);
  assert.equal(snapshot.vehicles[0].hasTripData, false);
  const row = { date: period.from, sourceDutyId: 'duty-1', operator: ids.operator, tripRecords: [{ sourceRow: 1 }], confirmedAction: 'reconciled' };
  raw.tripActivity = [{ _id: ids.submission, division: ids.division, source: 'pivit', status: 'confirmed', rows: [{ ...row, supersededBy: 'later' }] }];
  assert.equal(buildWarehouseSnapshot(raw, period).operators[0].hasTripData, false);
  raw.tripActivity[0].rows = [row];
  snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.operators[0].hasTripData, true);
  assert.equal(snapshot.providers[0].hasTripData, true);
  assert.equal(snapshot.vehicles[0].hasTripData, true);
});

test('Uber vehicle trip evidence matches unique source identities without assigning driver totals to every vehicle', () => {
  const raw = rawFixture();
  raw.entries = [];
  raw.vehicles[0].uberVehicleUuid = 'vehicle-uuid';
  raw.vehicles.push({ _id: ids.alias, division: ids.division, provider: ids.provider, code: 'Unused vehicle', plate: 'UNUSED' });
  raw.uberDays = [{ _id: 'uber-day', division: ids.division, serviceDate: period.from, operator: ids.operator, provider: ids.provider, driverUuid: 'driver',
    metrics: { completedTrips: 15 }, evidence: { vehicles: [{ vehicleUuid: 'VEHICLE-UUID', licensePlate: 'old-plate' }] } }];
  const snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.vehicles.find((vehicle) => vehicle.id === ids.vehicle).hasTripData, true);
  assert.equal(snapshot.vehicles.find((vehicle) => vehicle.id === ids.alias).hasTripData, false);
  assert.equal(snapshot.providers[0].summary.completedTrips, 15);
  assert.equal(snapshot.facts.length, 1);
});

test('source facade exposes only projected reads; all performance queries are division-scoped and related roster reads use scoped IDs', async () => {
  const calls = [], raw = rawFixture();
  let options;
  const client = { db(name) { assert.equal(name, 'source-fixture'); return { collection(collection) { return {
    find(filter, settings) {
      calls.push({ collection, filter, settings });
      let records = [];
      if (collection === 'divisions') records = [raw.division];
      if (collection === 'operators') records = filter.division ? [raw.operators[0]] : [];
      if (collection === 'vehicles') records = raw.vehicles;
      if (collection === 'providers') records = [raw.providers[0]];
      if (collection === 'networkkpientries') records = raw.entries;
      return { limit(value) { assert.ok(value > 0); return { async toArray() { return records; } }; } };
    },
  }; } }; }, async close() {} };
  const source = createWarehouseSource({ uri: 'fake://never-connect', databaseName: 'source-fixture', createClient(uri, settings) { options = settings; return client; } });
  const snapshot = buildWarehouseSnapshot(await source.loadSnapshot(ids.division, period), period);
  await source.loadTrips(snapshot, ids.operator);
  await source.loadAdjustmentLinks(snapshot, ids.operator);
  await source.loadContractHours(ids.division);
  await source.loadDivisionHourSettings(ids.division);
  await source.loadRouteExceptions(ids.division);
  const exceptions = calls.at(-1);
  assert.equal(String(exceptions.filter._id), ids.division);
  assert.deepEqual(Object.keys(exceptions.settings.projection).sort(), ['_id',
    ...['breakMinutes','effectiveDate','paidBreakMinutes','revenueRatio','route'].map(field => 'thresholds.routeBreakChanges.'+field)]);
  await source.loadCalculationInputs(ids.division, period);
  await source.loadProviderLinks(ids.provider);
  await source.loadInvoiceInputs(ids.division, period);
  const scheduleProjection = calls.find(call => call.collection === 'networkkpientries').settings.projection;
  for (const path of ['deployment.scheduledRevenueHours', 'deployment.assignments.scheduledRevenueHours', 'components.assignment.scheduledRevenueHours']) assert.equal(scheduleProjection[path], 1);
  for (const path of ['components.otpBasis','components.otpPopulation']) assert.equal(scheduleProjection[path],1);
  for (const path of ['components.sourceFields.tripRecords.requestedPickupAt', 'components.sourceFields.tripRecords.spareArriveBy']) assert.equal(scheduleProjection[path], 1);
  assert.equal(calls.find(call => call.collection === 'divisions').settings.projection.sparePickupOtpPopulation, 1);
  assert.equal(calls.find(call => call.collection === 'actualoperationssubmissions').settings.projection['rows.tripRecords.pickupWindowEndAt'], 1);
  assert.equal(calls.find(call=>call.collection==='networkkpientries'&&call.filter.source==='pivit').settings.projection['components.sourceFields.tripRecords.requestedPickupAt'],1);
  const dated = calls.find(call => call.collection === 'runcutdays');
  assert.equal(String(dated.filter.division), ids.division);
  assert.equal(dated.filter.date.$gte.toISOString().slice(0, 10), period.from);
  assert.equal(dated.settings.projection['actualReconciliation.baseline.revenueHours'], 1);
  assert.equal(options.retryWrites, false);
  assert.deepEqual(Object.keys(source).sort(), ['close', 'loadAdjustmentLinks', 'loadCalculationInputs', 'loadContractHours', 'loadContractRoutes', 'loadDartProviderRoster', 'loadDivisionHourSettings', 'loadInvoiceInputs', 'loadInvoiceReports', 'loadMasterHistory', 'loadProviderLinks', 'loadPublishedActivity', 'loadRouteExceptions', 'loadSnapshot', 'loadTrips']);
  const live = createWarehouseSource({ uri: 'fake://never-connect', databaseName: 'source-fixture', createClient: () => client,
    performanceSource: { load: async (divisionId, range) => {
      assert.equal(divisionId, ids.division); assert.deepEqual(range, period); return [];
    } } });
  await live.loadPublishedActivity(ids.division, period);
  const [days, duties] = calls.slice(-2);
  assert.equal(days.collection, 'pivitdays');
  assert.deepEqual(days.filter.serviceDate, { $gte: period.from, $lte: period.to });
  assert.deepEqual(days.filter.publishedAt, { $ne: null });
  assert.deepEqual(Object.keys(days.settings.projection).sort(), ['_id', 'publishedAt', 'serviceDate', 'submission']);
  assert.equal(duties.collection, 'runcutdays');
  assert.equal(String(duties.filter.division), ids.division);
  assert.equal(duties.filter.date.$gte.toISOString().slice(0, 10), period.from);
  assert.ok(!duties.settings.projection.actualReconciliation);
  await live.close();
  assert.ok(calls.some((call) => call.collection === 'rostersourcelinks' && call.filter.kind === 'provider' && String(call.filter['profiles.entityId']) === ids.provider));
  for (const call of calls) {
    assert.ok(call.settings.projection);
    assert.ok(call.settings.maxTimeMS > 0);
    assert.ok(!Object.keys(call.settings.projection).some((field) => field !== 'evidence.tripRecords' && /passengerName|address|notes|sourceFields$|tripRecords$/.test(field)));
    if (['networkkpientries', 'uberdriverdays', 'dailyissuelogs', 'actualoperationssubmissions', 'routes', 'runcuts', 'weeklysupplyplans', 'divisionthresholdchanges', 'masterruncutrevisions', 'weeklysupplyupdates', 'pivitdays', 'uberdailybatches'].includes(call.collection)) assert.equal(String(call.filter.division), ids.division);
    if (call.collection === 'uberdailybatches') assert.ok(!Object.keys(call.settings.projection).some((field) => /source|bank|payout|description/.test(field)));
    if (['operators', 'vehicles'].includes(call.collection) && !call.filter.division) assert.ok(call.filter._id.$in.length);
  }
  await source.close();
});

test('warehouse HTTP reads enforce staff authentication, validate dates/IDs, scope profiles and sanitize failures', async (t) => {
  const user = { id: 'staff', username: 'teststaff', role: 'staff', passwordHash: await hashPassword('test-password') };
  const database = { mode: 'demo', async findUser(username, role) { return username === user.username && role === user.role ? user : null; } };
  const calls = [];
  let fail = false;
  const warehouse = { async directory(division, dates) { calls.push([division, dates]); if (fail) throw new Error('private connection info'); return { divisionId: division, period: dates }; }, async operator() { return null; }, async provider() { return null; },
    async adjustments(division, operator, dates, history) { if (fail) throw new Error('private SQL connection info'); return operator === ids.operator ? { divisionId: division, operatorId: operator, period: dates, history } : null; } };
  const divisionDirectory = { async listDivisions() { return [{ id: ids.division, serviceType: 'standard' }, { id: ids.other, serviceType: 'uber' }]; } };
  const server = createApp({ database, sessionSecret: 'test-session-secret-with-more-than-32-characters', divisionDirectory, warehouse, now: () => new Date('2026-12-03T15:00:00Z') }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = `/api/staff/divisions/${ids.division}/directory`;
  const adjustments = `/api/staff/divisions/${ids.division}/operators/${ids.operator}/adjustments`;
  assert.equal((await fetch(base + route)).status, 401);
  assert.equal((await fetch(base + adjustments)).status, 401);
  assert.equal(calls.length, 0);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'teststaff', role: 'staff', password: 'test-password' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(base + route, { headers })).status, 200);
  assert.deepEqual(calls[0], [ids.division, { from: '2026-10-01', to: '2026-12-03' }]);
  const uberRoute = `/api/staff/divisions/${ids.other}/directory`;
  const uberResponse = await fetch(base + uberRoute, { headers });
  assert.equal(uberResponse.status, 200);
  assert.deepEqual(calls[1], [ids.other, { from: '2026-09-28', to: '2026-12-03' }]);
  assert.equal((await uberResponse.json()).historyStartDate, '2026-09-28');
  assert.equal((await fetch(base + route + '?from=2026-09-28&to=2026-10-01&serviceType=uber', { headers })).status, 400);
  assert.equal((await fetch(base + uberRoute + '?from=2026-09-28&to=2026-10-01', { headers })).status, 200);
  for (const query of ['?from=2026-02-30&to=2026-03-01', '?from=2026-01-01&to=2026-12-31', '?page=0', '?page=1&page=2']) assert.equal((await fetch(base + route + query, { headers })).status, 400);
  assert.equal((await fetch(base + '/api/staff/divisions/bad/directory', { headers })).status, 400);
  assert.equal((await fetch(base + `/api/staff/divisions/${ids.division}/operators/${ids.operator2}`, { headers })).status, 404);
  assert.equal((await fetch(base + route, { headers, method: 'POST' })).status, 404);
  const financial = await fetch(base + adjustments + '?from=2026-11-01&to=2026-11-15', { headers });
  assert.equal(financial.status, 200);
  const financialBody = await financial.json();
  assert.deepEqual(financialBody.period, { from: '2026-11-01', to: '2026-11-15' });
  assert.deepEqual(financialBody.history, { from: '2026-10-01', to: '2026-12-03' });
  assert.equal((await fetch(base + adjustments + '?from=2026-09-28&to=2026-10-01', { headers })).status, 400);
  assert.equal((await fetch(base + adjustments.replace(ids.operator, ids.operator2), { headers })).status, 404);
  assert.equal((await fetch(base + adjustments, { headers, method: 'POST' })).status, 404);
  fail = true;
  const financialFailure = await fetch(base + adjustments, { headers });
  assert.equal(financialFailure.status, 503);
  assert.ok(!(await financialFailure.text()).includes('private SQL'));
  const failure = await fetch(base + route, { headers });
  assert.equal(failure.status, 503);
  assert.ok(!(await failure.text()).includes('private connection'));
});


test('published dated assignment fills absent driver links without using the current provider or overriding a conflict', () => {
  const raw = rawFixture(), component = raw.entries[0].components[0];
  delete component.matchedOperator; delete component.matchedProvider;
  raw.operators[0].provider = ids.provider2;
  const linked = buildWarehouseSnapshot(raw, period).facts[0];
  assert.equal(linked.operatorId, ids.operator); assert.equal(linked.providerId, ids.provider);
  component.matchedOperator = ids.operator2;
  const conflicting = buildWarehouseSnapshot(raw, period).facts[0];
  assert.equal(conflicting.operatorId, ids.operator2); assert.equal(conflicting.providerId, null);
});

test('exact trip links open the containing page only inside the selected operator and period', async () => {
  const raw = rawFixture();
  const records = Array.from({ length: 60 }, (_, index) => ({ sourceTripId: `trip-${String(index).padStart(3, '0')}`, tripStatus: 'performed', googleCalculatedMileage: index }));
  const detailEntry = { ...raw.entries[0], components: [{ ...baseComponent(), sourceFields: { tripRecords: records } }] };
  const service = createWarehouseService({ source: { async loadSnapshot() { return raw; }, async loadTrips() { return { pivitEntries: [detailEntry] }; } } });
  const result = await service.operator(ids.division, ids.operator, period, 1, period, 'trip-059');
  assert.equal(result.trips.page, 2); assert.equal(result.trips.focusedReference, 'trip-059');
  assert.equal(result.trips.rows.find(trip => trip.reference === 'trip-059').miles, 59);
  const foreign = await service.operator(ids.division, ids.other, period, 1, period, 'trip-059');
  assert.equal(foreign, null);
});
