import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { operationsCommitment, standbyAssignments } from '../domain/operations-commitment.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { providerStatementData } from '../domain/provider-statements.js';
import { initialCalculationLibrary } from '../domain/calculation-engine.js';
import { compassHistory } from './fixtures/compass-hours.js';

const period = { from: '2026-11-16', to: '2026-11-22' };
const assignment = (patch = {}) => ({ runCutDay: 'duty', runCut: 'cut', operator: 'operator', provider: 'provider',
  startTime: '08:00', endTime: '16:00', status: 'active', scheduledServiceHours: 8, scheduledRevenueHours: 8, ...patch });
const entry = (patch = {}) => ({ _id: 'entry', division: 'division', date: period.from, route: 'route', source: 'pivit',
  deployment: { canonicalRoute: '101', routeType: 'standard', assignments: [assignment()] },
  components: [{ matchedOperator: 'operator', matchedProvider: 'provider', assignment: assignment(), sourceRecordKey: 'record', completedTrips: 2,
    actualOperations: { runCutDay: 'duty', actualServiceHours: 9, actualRevenueHours: 9, serviceHoursBasis: 'pivit_pullout_pullin', revenueHoursBasis: 'source_reported',
      actualStartAt: '2026-11-16T12:30:00Z', actualEndAt: '2026-11-16T21:30:00Z' } }], ...patch });
const raw = entries => ({ division: { _id: 'division', type: 'standard', code: 'DIV_13', timezone: 'America/New_York' },
  providers: [{ _id: 'provider', name: 'Transit' }, { _id: 'group', name: 'BIG STAR-13' }, { _id: 'other', name: 'Other Transit' }],
  operators: [{ _id: 'operator', name: 'Alex', division: 'division', provider: 'provider' }, { _id: 'other-operator', name: 'Sam', division: 'division', provider: 'other' }],
  vehicles: [], uberDays: [], issues: [], routes: [{ _id: 'route', code: '101' }], entries });
const snapshot = entries => buildWarehouseSnapshot(raw(entries), period);
const payee = { type: 'provider', id: 'provider' };
const inputs = days => ({ scheduledDays: days, ...compassHistory(16, { days: ['MON', 'TUE'], start: '08:00', timezone: 'America/New_York' }) });
const scheduled = (patch = {}) => ({ _id: 'unworked', division: 'division', date: new Date('2026-11-17'), route: 'route', runCut: 'cut', operator: 'operator',
  startTime: '08:00', endTime: '16:00', revenueHours: 8, serviceHours: 8, status: 'suspended', disposition: 'closed_suspended', ...patch });
const commitment = (snap, input = inputs([]), owner = payee, ownership = null) => operationsCommitment(snap, input, owner, period.from, period.to, ownership);
const ownership = () => ({ available: true, linksAvailable: true,
  operatorLinks: [{ sourceId: 'source-operator', profiles: [{ entityId: 'operator', divisionId: 'division' }] }],
  providerLinks: [{ orionId: 'source-provider', profiles: [{ entityId: 'provider', division: 'division' }] }],
  operators: [{ id: 'source-operator', divisionID: '13 - ATX', providerId: 'source-provider', request_date: '2026-11-01', ingestion_date: '2026-11-02T01:00:00Z' }] });

test('published dated hours do not require master history; component, route and cross-source copies count once', () => {
  const result = commitment(snapshot([entry(), entry({ _id: 'copy', source: 'spare', components: [] })]),
    { ...inputs([]), revisions: [{ effectiveAt: '2026-12-04T12:00:00Z', assignments: [] }] });
  assert.equal(result.hours, 8);
  assert.equal(result.rows.length, 1);
  assert.equal(result.historical, true);
  assert.equal(result.source, 'operations');
  assert.deepEqual(result.issues, []);
});

test('published schedule changes and driver/vehicle provider warnings do not invalidate resolved assignments', () => {
  const first = entry();
  first.deployment.assignments[0].providerWarning = 'Vehicle belongs to another provider; driver provider is credited.';
  const second = entry({ _id: 'Tuesday', date: '2026-11-17', components: [], deployment: { canonicalRoute: '101', assignments: [assignment({ runCutDay: 'Tuesday-duty', scheduledRevenueHours: 6, endTime: '14:00' })] } });
  const result = commitment(snapshot([first, second]));
  assert.equal(result.hours, 14);
  assert.equal(result.historical, true);
  assert.equal(result.missingAttendance.length, 1);
});

test('published conflicting amounts or owners remain excluded with a dated issue', () => {
  const bad = entry(); bad.components[0].assignment.scheduledRevenueHours = 9;
  const result = commitment(snapshot([bad]));
  assert.equal(result.hours, null);
  assert.equal(result.historical, false);
  assert.match(result.issues[0].reason, /disagree/);
  const moved = entry(); moved.components[0].assignment.provider = 'other';
  assert.equal(commitment(snapshot([moved])).historical, false);
  assert.equal(commitment(snapshot([moved]), inputs([]), { type: 'provider', id: 'other' }).historical, false);
});

test('Division 13 includes additional schedules while other divisions exclude extra duties', () => {
  const row = entry(); row.components[0].completedTrips = 0;
  row.deployment.assignments.push(assignment({ runCutDay: 'sibling', runCut: 'sibling-cut' }));
  row.deployment.assignments.push(assignment({ runCutDay: 'extra', isExtra: true }), assignment({ runCutDay: 'off', status: 'off' }));
  const standby = entry({ _id: 'standby', components: [], deployment: { canonicalRoute: 'S1', routeType: 'standby', assignments: [assignment({ runCutDay: 'standby' })] } });
  const snap = snapshot([row, standby]);
  const result = commitment(snap);
  assert.equal(result.hours, 24);
  assert.equal(result.rows.length, 3);
  assert.equal(result.missingAttendance.length, 2);
  snap.division.code = 'DIV_6';
  const other = commitment(snap);
  assert.equal(other.hours, 16);
  assert.equal(other.rows.length, 2);
  assert.equal(other.missingAttendance.length, 1);
});

test('independent operators receive only their own dated group duties, never the whole group target', () => {
  const row = entry(); row.deployment.assignments = [assignment({ provider: 'group' }), assignment({ runCutDay: 'other', provider: 'group', operator: 'other-operator' })];
  row.components[0].assignment.provider = 'group'; row.components[0].matchedProvider = 'group';
  const result = commitment(snapshot([row]), inputs([]), { type: 'operator', id: 'operator', sourceProviderIds: ['group'] });
  assert.equal(result.hours, 8);
  assert.equal(result.historical, true);
});

test('confirmed dated cancellations retain their target and exact dated Orion ownership, without current roster allocation', () => {
  const snap = snapshot([entry()]);
  const result = commitment(snap, inputs([scheduled()]), payee, ownership());
  assert.equal(result.hours, 16);
  assert.equal(result.historical, true);
  assert.equal(result.missingAttendance.length, 1);
  assert.equal(result.missingAttendance[0].closed, true);
  assert.equal(result.rows[1].ownershipEvidence.sourceProviderId, 'source-provider');
  const unavailable = commitment(snap, inputs([scheduled()]));
  assert.equal(unavailable.hours, 8);
  assert.equal(unavailable.historical, false);
  assert.match(unavailable.rows[1].reason, /provider assignment is missing/);
  assert.equal(unavailable.issues.length, 0, 'an unworked planned duty is not a VDP error');
});

test('Orion history respects effective report days, newest imports, provider moves, division and identity conflicts', () => {
  const input = ownership(), snap = snapshot([entry()]), days = inputs([scheduled()]);
  input.operators.push({ ...input.operators[0], providerId: 'other-source', request_date: '2026-11-18', ingestion_date: '2026-11-19T01:00:00Z' });
  assert.equal(commitment(snap, days, payee, input).hours, 16);
  input.operators[1].request_date = '2026-11-17';
  assert.equal(commitment(snap, days, payee, input).hours, 8);
  input.operators[1].providerId = 'source-provider';
  input.operators[1].divisionID = '12 - PA';
  assert.equal(commitment(snap, days, payee, input).historical, false);
  input.operators[1].divisionID = '13 - ATX';
  input.operators.push({ ...input.operators[1], providerId: 'conflicting-provider' });
  assert.equal(commitment(snap, days, payee, input).historical, false);
  const ambiguous = ownership(); ambiguous.operatorLinks[0].profiles.push({ entityId: 'other-operator', divisionId: 'division' });
  assert.equal(commitment(snap, days, payee, ambiguous).historical, false);
});

test('unreported schedules retain unknown baseline values without creating VDP errors', () => {
  const snap = snapshot([entry()]);
  const result = commitment(snap, inputs([scheduled({ revenueHours: 20, actualReconciliation: { provider: 'provider', operator: 'operator' } })]));
  assert.equal(result.hours, 8);
  assert.equal(result.historical, false);
  assert.equal(result.rows[1].hours, null);
  assert.equal(result.issues.length, 0);
  assert.equal(commitment(snap, null).issues.length, 0);
});

test('a published master duty matches operations even if only operations retained the dated duty ID', () => {
  const row = entry(); row.deployment.assignments[0].runCutDay = null; row.components[0].assignment.runCutDay = null;
  const result = commitment(snapshot([row]), inputs([scheduled({ _id: 'duty', date: new Date(period.from) })]));
  assert.equal(result.hours, 8);
  assert.equal(result.historical, true);
  assert.equal(result.missingAttendance.length, 0);
});

test('statement attainment uses dated schedule and clipped attendance; cancellations do not disappear from denominator', () => {
  const snap = snapshot([entry()]);
  const performed = scheduled({ _id: 'duty', date: new Date(period.from), status: 'active', disposition: null });
  const terms = [{ from: period.from, through: period.to, schedule: { ...initialCalculationLibrary().schedules.find(row => row.id === 'div13-provider'), revisionId: 'original',
    contractCore: { weeklyHours: 16, timezone: 'America/New_York', routes: [{ route: '101', days: ['MON', 'TUE'], start: '08:00', end: '16:00' }] } } }];
  const data = providerStatementData(snap, payee.id, { status: 'available', operators: [] });
  const result = calculateStatement(data, snap, inputs([performed, scheduled()]), terms, [], ownership());
  assert.equal(result.weekly[0].contractedHours, 16);
  assert.equal(result.weekly[0].qualifyingHours, 8);
  assert.equal(result.weekly[0].attainment, .5);
  assert.equal(result.weekly[0].indicative, false);
  assert.equal(result.calculation.tui.outsideHours, 1);
  assert.ok(!result.calculation.gaps.some(row => ['contract_hours', 'historical_commitment'].includes(row.code)));
  const missing = calculateStatement(data, snap, inputs([performed, scheduled({ disposition: null })]), terms, [], ownership());
  assert.equal(missing.weekly[0].attainment, .5);
  assert.equal(missing.calculation.tui.missingRecords, 0);
  assert.equal(missing.calculation.tui.rows.some(row => row.factId.startsWith('schedule:')), false);
  // Missing clocks on an actual performed duty still block its TUI calculation.
  snap.facts[0].attendance.actualEndAt = null;
  const incomplete = calculateStatement(data, snap, inputs([performed]), terms, [], ownership());
  assert.equal(incomplete.weekly[0].attainment, null);
  assert.equal(incomplete.calculation.tui.missingRecords, 1);
  assert.ok(incomplete.calculation.gaps.some(row => row.code === 'tui_attendance' && row.records[0].dutyId === 'duty'));
});

test('provider TUI uses the Compass Monday target once, independently of Schedule A reference hours and revenue factors', () => {
  const entries = [16, 17, 18, 19, 20].map(day => {
    const date = `2026-11-${day}`, row = entry({ _id: `entry-${day}`, date });
    const shift = assignment({ runCutDay: `duty-${day}`, startTime: '06:00', endTime: '18:00', scheduledRevenueHours: 10.35 });
    row.deployment.assignments = [shift]; row.components[0].assignment = shift;
    row.components[0].actualOperations = { runCutDay: shift.runCutDay, serviceHoursBasis: 'pivit_pullout_pullin',
      actualStartAt: `${date}T11:00:00Z`, actualEndAt: `${date}T21:24:00Z`, actualRevenueHours: 10.35 };
    return row;
  });
  const snap = snapshot(entries);
  const terms = [{ from: period.from, through: period.to, schedule: { ...initialCalculationLibrary().schedules.find(row => row.id === 'div13-provider'),
    contractCore: { weeklyHours: 57.5, timezone: 'America/New_York', routes: [{ route: '101', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '06:00', end: '18:00' }] } } }];
  const dailyCuts = entries.map(row => {
    const duty = row.deployment.assignments[0];
    return scheduled({ _id: duty.runCutDay, date: new Date(row.date), startTime: duty.startTime, endTime: duty.endTime,
      status: 'active', disposition: null, revenueHours: duty.scheduledRevenueHours });
  });
  const input = { ...inputs(dailyCuts), ...compassHistory(57.5, { timezone: 'America/New_York' }) };
  const calculate = () => calculateStatement(providerStatementData(snap, payee.id, { status: 'available', operators: [] }), snap, input, terms);
  const result = calculate();
  assert.equal(result.weekly[0].operationsSchedule.hours, 51.75);
  assert.equal(result.weekly[0].contractedHours, 57.5);
  assert.equal(result.weekly[0].qualifyingHours, 52);
  assert.equal(result.weekly[0].attainment, 52 / 57.5);
  // Revenue factors are independent of attendance completeness and contract hours.
  snap.scheduledDuties[0].hours = null;
  assert.equal(calculate().weekly[0].attainment, 52 / 57.5);
  terms[0].schedule.contractCore.weeklyHours = null;
  assert.equal(calculate().weekly[0].attainment, 52 / 57.5);
  input.revisions = null;
  const unconfigured = calculate();
  assert.equal(unconfigured.weekly[0].attainment, null);
  assert.equal(unconfigured.weekly[0].contractedHours, null);
  assert.equal(unconfigured.weekly[0].qualifyingHours, 52);
  assert.ok(unconfigured.calculation.gaps.some(row => row.code === 'compass_contract_hours'));
});

test('only a dated standby designation supplies weekly guarantee hours, independent of trips and utilization',()=>{
  const duty = (date, id, operator='operator') => entry({date,_id:id,components:[],
    deployment:{canonicalRoute:'S1',routeType:'standby',assignments:[assignment({operator,runCutDay:id,scheduledRevenueHours:5})]}});
  const snap = snapshot([entry(),duty(period.from,'s1'),duty('2026-11-17','s2'),duty('2026-11-18','s3','other-operator')]);
  assert.deepEqual(standbyAssignments(snap,payee,snap.facts,period),
    [{operatorId:'operator',days:[period.from,'2026-11-17'],hours:16,amountCents:null}]);
  assert.deepEqual(standbyAssignments({...snap,scheduledDuties:[]},payee,snap.facts,period),[]);
});
