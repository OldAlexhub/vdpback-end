import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateStatement, multiplyCents } from '../domain/statement-calculation.js';
import { weeklyCommitment, uberEarnings, tripMileage } from '../domain/statement-inputs.js';
import { initialCalculationLibrary, retainReviewedUberStandards } from '../domain/calculation-engine.js';
import { providerStatementData } from '../domain/provider-statements.js';
import { providerFinancialReport } from '../domain/provider-financials.js';
import { orionHistory, appendOrionSnapshot } from './fixtures/orion-hours.js';
import { compassHistory, appendCompassRevision } from './fixtures/compass-hours.js';

const library = initialCalculationLibrary();
const providerId = 'provider', operatorId = 'operator';
const period = { from: '2026-11-16', to: '2026-11-29' };
const fact = (patch = {}) => ({ id: 'fact', date: period.from, operatorId, providerId, source: 'pivit', dutyId: 'duty', completedTrips: 2, otp: { numerator: 2, denominator: 2 }, revenueHours: 8, serviceHours: 9, hoursBasis: 'source_reported', ...patch });
const term = (id, patch = {}) => ({ from: period.from, through: period.to, schedule: { ...structuredClone(library.schedules.find((row) => row.id === id)), revisionId: 'original', ...patch } });
const dailyCuts = facts => facts.filter(row => row.attendance).map(row => ({ _id: row.dutyId, division: 'division', date: row.date, operator: row.operatorId,
  startTime: row.attendance.scheduledStartTime, endTime: row.attendance.scheduledEndTime, isExtra: row.attendance.isExtra }));
function calculate(facts, terms, inputs = null, type = 'standard', finance = null, code = '') {
  const snapshot = { division: { _id: 'division', type, code, timezone: 'America/Chicago' }, period, providers: [{ id: providerId, name: 'Provider' }], operators: [{ id: operatorId, name: 'Operator', providerId }], facts, events: [] };
  const financial = finance || { status: 'available', operators: [{ operatorId, identityLinked: true, review: {}, rows: [] }] };
  return calculateStatement(providerStatementData(snapshot, providerId, financial), snapshot,
    code === 'DIV_13' ? { scheduledDays: dailyCuts(facts), ...inputs } : inputs, terms);
}

test('no reported service does not create missing-data errors or payable operator rows', () => {
  for (const facts of [[], [fact({ completedTrips: 0, revenueHours: 0, serviceHours: 0, hasTripData: true })]]) {
    const result = calculate(facts, [term('div13-provider')], null, 'standard', null, 'DIV_13');
    assert.equal(result.calculation.status, 'no_activity');
    assert.deepEqual(result.calculation.gaps, []);
    assert.deepEqual(result.calculation.lines, []);
    assert.deepEqual(result.operators, []);
    assert.deepEqual(result.daily, []);
    assert.equal(result.activity.serviceRecords, 0);
  }
  const normal = calculate([fact()], [term('div3-provider')]);
  const withIdle = calculate([fact(), fact({ id: 'idle', date: '2026-11-23', operatorId: 'idle', completedTrips: 0, revenueHours: 0, serviceHours: 0 })], [term('div3-provider')]);
  assert.equal(withIdle.calculation.knownSubtotalCents, normal.calculation.knownSubtotalCents);
  assert.deepEqual(withIdle.calculation.gaps, normal.calculation.gaps);
});

test('actual financial records remain reportable without trips, but unused roster identities do not create financial gaps', () => {
  const empty = { status: 'available', operators: [{ operatorId: 'idle', identityLinked: false, review: {}, rows: [] }] };
  const normal = calculate([fact()], [term('div3-provider')], null, 'standard', empty);
  assert.equal(normal.financial.missingIdentity, 0); assert.equal(normal.financial.sourceReview, 0);
  assert.ok(!normal.calculation.gaps.some(row => row.code === 'financial_review'));
  const financial = { status: 'available', operators: [{ operatorId, identityLinked: true, review: {}, rows: [
    { id: 'bonus-1', source: 'Orion', reference: 'bonus-1', date: period.from, amountCents: 5000, treatment: 'credit', category: 'bonuses' },
  ] }] };
  const result = calculate([], [], null, 'standard', financial, 'DIV_13');
  assert.equal(result.calculation.estimatedCoreCents, 0);
  assert.ok(!result.calculation.gaps.some(row => /contract|schedule|no_activity|tui/.test(row.code)));
  assert.equal(result.calculation.gaps.find(row => row.code === 'financial_ownership').records[0].reference, 'bonus-1');
});

test('dated hourly estimates reconcile operator/day/week and do not assume incentives or final payment', () => {
  const before = term('div3-provider'), after = term('div3-provider');
  before.through = '2026-11-22'; after.from = '2026-11-23'; after.schedule.revisionId = 'new';
  after.schedule.rates.find((row) => row.label === 'Core rate guarantee').amountCents = 3000;
  const result = calculate([fact(), fact({ date: '2026-11-23', revenueHours: 4 }), fact({ revenueHours: 999, providerId: 'other' })], [before, after]);
  assert.equal(result.calculation.estimatedCoreCents, 33760); // 8 x 27.20 + 4 x 30.00
  assert.equal(result.calculation.knownSubtotalCents, 33760);
  assert.equal(result.operators[0].calculation.estimatedCoreCents, 33760);
  assert.deepEqual(result.weekly.map((week) => week.calculation.estimatedCoreCents), [21760, 12000]);
  assert.equal(result.daily.reduce((sum, row) => sum + row.calculation.estimatedCoreCents, 0), 33760);
  assert.deepEqual(result.calculation.lines.map((row) => row.revisionId), ['original', 'new']);
  assert.equal(result.totals.netCents, null);
  assert.equal(result.weekly[0].qualifyingHours, null);
});

test('financial gaps identify the transaction, date, operator and amount without adding unresolved money', () => {
  const finance = { status: 'available', operators: [{ operatorId, identityLinked: true, review: { tolls: 1 },
    reviewRecords: [{ id: 'sunpass:123', reference: '123', type: 'Toll transaction', date: period.from, amountCents: 138, treatment: 'expense', reason: 'Toll outside trip times.' }],
    rows: [{ id: 'recoupment', reference: 'recoupment', source: 'Orion', type: 'Recoupment', date: period.to, amountCents: 25000, treatment: 'deduction' }] }] };
  const result = calculate([fact()], [term('div3-provider')], null, 'standard', finance);
  const ownership = result.calculation.gaps.find(gap => gap.code === 'financial_ownership');
  assert.equal(ownership.records[0].reference, 'recoupment');
  assert.equal(ownership.records[0].date, period.to);
  assert.equal(ownership.records[0].operatorName, 'Operator');
  assert.equal(ownership.records[0].amountCents, 25000);
  assert.equal(result.totals.deductionsCents, 0);
  const toll = result.calculation.gaps.find(gap => gap.code === 'financial_review');
  assert.equal(toll.records[0].reference, '123');
  assert.equal(toll.records[0].reason, 'Toll outside trip times.');
});

test('Division 13 reports matched toll expenses without creating a deduction-treatment issue', () => {
  const financial = { status: 'available', operators: [{ operatorId, identityLinked: true, review: {}, rows: [
    { id:'toll',date:period.from,amountCents:153,treatment:'expense',category:'tolls' },
  ] }] };
  const baseline = calculate([fact()], [term('div13-provider')], null, 'standard', null, 'DIV_13');
  const result = calculate([fact()], [term('div13-provider')], null, 'standard', financial, 'DIV_13');
  assert.equal(result.totals.tollExpensesCents,153);
  assert.equal(result.calculation.knownSubtotalCents,baseline.calculation.knownSubtotalCents);
  assert.ok(!result.calculation.gaps.some(row=>row.code==='toll_treatment'));
});

test('partial hours preserve unknowns; only verified adjustments enter the subtotal', () => {
  const financial = { status: 'available', operators: [{ operatorId, identityLinked: true, review: {}, rows: [
    { id: 'bonus', date: period.from, amountCents: 1000, treatment: 'credit', category: 'bonuses' },
    { id: 'fine', date: period.from, amountCents: 400, treatment: 'deduction', category: 'liquidated_damages' },
    { id: 'expense', date: period.from, amountCents: 900, treatment: 'expense', category: 'tolls' },
  ] }] };
  const result = calculate([fact(), fact({ date: '2026-11-17', revenueHours: null })], [term('div3-provider')], null, 'standard', financial);
  assert.equal(result.calculation.knownSubtotalCents, 22360);
  assert.equal(result.weekly[0].missingHours, 1);
  assert.ok(result.calculation.gaps.some((row) => row.code === 'missing_units'));
  const unknown = calculate([fact({ revenueHours: null })], [term('div3-provider')]);
  assert.equal(unknown.calculation.estimatedCoreCents, null);
  assert.equal(unknown.calculation.status, 'blocked');
  const unavailable = calculate([fact()], [term('div3-provider')], null, 'standard', { status: 'unavailable', operators: [] });
  assert.equal(unavailable.calculation.estimatedCoreCents, 21760);
  assert.equal(unavailable.calculation.knownSubtotalCents, null);
});

function mileageInput(miles) {
  return { pivitDays: [{ serviceDate: period.from, collectedAt: '2026-11-17T08:00:00Z', publishedAt: '2026-11-17T09:00:00Z',
    publishedLedgerRows: [{ operator: operatorId, provider: providerId, runCutDay: 'duty', tripRecords: miles.map((_, index) => ({ sourceTripId: index + 1, tripStatus: 'performed' })) }],
    trips: miles.map((value, index) => ({ tripNumber: index + 1, googleCalculatedMileage: value })) }] };
}
test('Division 13 uses piecewise trip-mile bands and leaves missing mileage at minimum core', () => {
  const result = calculate([fact({ completedTrips: 4 })], [term('div13-provider')], mileageInput([5, 8, 10, null]));
  assert.equal(result.calculation.estimatedCoreCents, 1690 + 2145 + 2525 + 1690);
  assert.equal(result.calculation.lines[0].missingMiles, 1);
  assert.equal(result.calculation.lines[0].mileageCents, 1290);
  assert.equal(result.calculation.gaps.find((row) => row.code === 'trip_mileage').count, 1);
  const refreshed = mileageInput([10, 10]); refreshed.pivitDays[0].collectedAt = '2026-11-18T08:00:00Z';
  assert.deepEqual(tripMileage(refreshed, fact()), []);
  assert.equal(calculate([fact()], [term('div13-provider')], refreshed).calculation.estimatedCoreCents, 3380);
  const conflict = mileageInput([10]); conflict.pivitDays[0].trips.push({ tripNumber: 1, googleCalculatedMileage: 15 });
  assert.equal(tripMileage(conflict, fact())[0].miles, null);
});

test('Division 13 TUI potential uses total mileage tiers; disabling TUI removes it without changing core pay', () => {
  const active = term('div13-provider');
  const result = calculate([fact({ completedTrips: 3 })], [active], mileageInput([5, 8, 10]));
  assert.equal(result.calculation.maximumTopUpCents, 260 + 264 + 284);
  assert.equal(result.calculation.knownSubtotalCents, 1690 + 2145 + 2525);
  const off = term('div13-provider', { tui: { enabled: false, method: 'distance_bands', tiers: [
    { minPercent: 90, baseCents: 1820, middleCents: 2244, mileCents: 195 }, { minPercent: 98, baseCents: 1950, middleCents: 2409, mileCents: 200 },
  ] } });
  const disabled = calculate([fact({ completedTrips: 3 })], [off], mileageInput([5, 8, 10]));
  assert.equal(disabled.calculation.knownSubtotalCents, result.calculation.knownSubtotalCents);
  assert.equal(disabled.calculation.maximumTopUpCents, null);
  assert.equal(disabled.calculation.tui, null);
  assert.ok(!disabled.calculation.gaps.some((row) => row.code.startsWith('tui_') || row.code === 'incentive_eligibility'));
  assert.equal(disabled.weekly[0].tier, 'Not applicable');
  const missing = calculate([fact({ completedTrips: 3 })], [active], mileageInput([5, 8, null]));
  assert.equal(missing.calculation.maximumTopUpCents, null);
  assert.ok(missing.calculation.gaps.some((row) => row.code === 'tui_tier_inputs'));
});

test('TUI activation boundaries use only enabled dates and flag partial-week eligibility', () => {
  const off = term('div3-provider', { tui: { enabled: false, method: 'rate', tiers: [] } }); off.through = '2026-11-17';
  const on = term('div3-provider'); on.from = '2026-11-18';
  const result = calculate([fact(), fact({ id: 'later', date: '2026-11-18' })], [off, on]);
  assert.deepEqual(result.calculation.tui.rows.map((row) => row.date), ['2026-11-18']);
  assert.equal(result.calculation.lines[0].maximumTopUpCents, null);
  assert.ok(result.calculation.gaps.some((row) => row.code === 'tui_period_scope'));
  assert.equal(result.weekly[0].attainment, null);
});

test('trip core and conditional fuel are separate; unsupported contracts identify implementation gaps', () => {
  const result = calculate([fact()], [term('div6-sbp')]);
  assert.equal(result.calculation.estimatedCoreCents, 4400);
  assert.equal(result.calculation.fuelPotentialCents, 250);
  assert.equal(result.calculation.knownSubtotalCents, 4400);
  assert.equal(result.calculation.tui, null);
  const unsupported = calculate([fact()], [term('div12-uber')], null, 'uber');
  assert.equal(unsupported.calculation.estimatedCoreCents, null);
  assert.ok(unsupported.calculation.gaps.some((row) => row.code === 'calculation_model'));
});

test('TUI attainment and hourly top-up illustration use clipped attendance, never reported revenue hours', () => {
  const inputs = masterInput();
  inputs.orionCommitments = orionHistory(32, 'DIV_3');
  const attendance = { scheduledStartTime: '08:00', scheduledEndTime: '16:00', actualStartAt: '2026-11-16T13:30:00Z', actualEndAt: '2026-11-16T22:30:00Z', serviceHoursBasis: 'source_reported' };
  const contracted = term('div3-provider', { contractCore: { weeklyHours: 32, timezone: 'America/Chicago', routes: [{ route: '101', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '16:00' }] } });
  const worked = fact({ source: 'spare', route: '101', revenueHours: 10, attendance });
  const result = calculate([worked], [contracted], inputs, 'standard', null, 'DIV_3');
  assert.equal(result.weekly[0].reportedHours, 10);
  assert.equal(result.weekly[0].qualifyingHours, 8);
  assert.equal(result.weekly[0].attainment, .25); // 8 counted hours / 32 dated contracted hours
  assert.equal(result.calculation.maximumTopUpCents, 5440); // 8 hours x $6.80, not 10 hours
  assert.equal(result.calculation.tui.outsideHours, 1);
  assert.equal(result.operators[0].tui.hours, 8);
  assert.equal(result.daily[0].tui.hours, 8);
  assert.equal(result.totals.netCents, null);
  const partial = calculate([worked, fact({ id: 'missing', date: '2026-11-17', route: '101' })], [contracted], inputs, 'standard', null, 'DIV_3');
  assert.equal(partial.weekly[0].qualifyingHours, 8);
  assert.equal(partial.weekly[0].availableTuiAttainment, .25);
  assert.equal(partial.weekly[0].attainment, null);
  assert.ok(partial.calculation.gaps.some((row) => row.code === 'tui_attendance'));
  const oldPivit = calculate([fact({ attendance: { ...attendance, serviceHoursBasis: 'pivit_shift_fallback' } })], [term('div13-provider')], inputs);
  assert.equal(oldPivit.weekly[0].qualifyingHours, null);
  assert.equal(oldPivit.weekly[0].attainment, null);
});

function masterInput() {
  return { master: { division: { type: 'standard', timezone: 'America/New_York', thresholds: { breakMinutes: 60, revenueRatio: 1 } },
    thresholds: [{ effectiveDate: '2026-10-01', breakMinutes: 60, revenueRatio: 1 }], routes: [], runCuts: [], providers: [], links: [], plans: [] },
    revisions: [{ sequence: 1, effectiveAt: '2026-11-15T05:00:00Z', assignments: [{ assignmentId: 'cut', routeId: 'route', routeType: 'standard', routeActive: true, providerId, providerOwnershipEstablished: true,
      daysOfWeek: ['MON', 'TUE', 'WED', 'THU', 'FRI'], startTime: '08:00', endTime: '17:00', status: 'active', weekdayOverrides: [{ day: 'TUE', fields: ['provider'], providerId: 'other' }] }] }] };
}

test('holiday targets keep all worked hours and trip core while recalculating the earned tier', () => {
  const contracted = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 20, timezone: 'America/Chicago', routes: [{ route: '101', days: ['MON', 'TUE'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...compassHistory(20, { days: ['MON', 'TUE'], start: '08:00' }), ...mileageInput([5, 8, 10]) };
  const worked = fact({ route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00', actualStartAt: '2026-11-16T14:00:00Z', actualEndAt: '2026-11-16T23:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  const before = calculate([worked], [contracted], inputs, 'standard', null, 'DIV_13');
  // Even when work occurred on the selected holiday, its hours remain credited.
  const after = calculate([worked], [contracted], { ...inputs, holidayCalculation: { id: 'holiday', dates: ['2026-11-16'] } }, 'standard', null, 'DIV_13');
  assert.equal(before.weekly[0].tui.hours, 9); assert.equal(after.weekly[0].tui.hours, 9);
  assert.equal(before.weekly[0].contractedHours, 20); assert.equal(after.weekly[0].contractedHours, 10);
  assert.equal(after.weekly[0].attainment, .9); assert.equal(before.weekly[0].attainment, .45);
  assert.equal(after.calculation.estimatedCoreCents, before.calculation.estimatedCoreCents);
  assert.equal(after.summary.completedTrips, before.summary.completedTrips);
  assert.equal(after.calculation.earnedIncentiveCents, 338);
  assert.equal(after.calculation.tripDetails.reduce((sum, trip) => sum + trip.incentiveCents, 0), 338);
});

test('provider TUI chart uses Compass Monday hours for holidays, including before service and after removal', () => {
  const contracted = term('div13-provider', { scope: 'provider', providerId, signedSchedule: { weeklyHours: 30 }, contractCore: {
    weeklyHours: 30, timezone: 'America/Chicago', routes: [{ route: '101', days: ['MON', 'TUE'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...compassHistory(20, { days: ['MON', 'TUE'], start: '08:00' }), ...mileageInput([5, 8, 10]) };
  const worked = fact({ route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00',
    actualStartAt: '2026-11-16T14:00:00Z', actualEndAt: '2026-11-16T23:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  function chart(dates, facts = [worked]) {
    const result = calculate(facts, [contracted], { ...inputs, holidayCalculation: { id: 'holiday', dates } }, 'standard', null, 'DIV_13');
    const report = { ...result, payee: { type: 'provider', id: providerId }, terms: [contracted] };
    return providerFinancialReport(report, null, providerId, period.to).weekly;
  }
  const normal = chart([]);
  assert.equal(normal[0].target, 20);
  assert.equal(normal[0].targetSource, 'compass_master');
  const [adjusted, unchanged] = chart([period.from]);
  assert.deepEqual(adjusted.holiday, { dates: [period.from], originalHours: 20, excludedHours: 10 });
  assert.equal(adjusted.hours, 9);
  assert.equal(adjusted.target, 10);
  assert.equal(adjusted.attainment, .9);
  assert.deepEqual(adjusted.milestones, [
    { minPercent: 90, requiredHours: 9, reached: true, remainingMinutes: 0 },
    { minPercent: 98, requiredHours: 9.8, reached: false, remainingMinutes: 48 },
  ]);
  assert.deepEqual(unchanged, normal[1]);
  const noClocks = { ...worked, id: 'next', dutyId: 'next-duty', date: '2026-11-17',
    attendance: { ...worked.attendance, actualStartAt: null, actualEndAt: null } };
  const [partial] = chart([period.from], [worked, noClocks]);
  assert.deepEqual(partial.clockCoverage, { missing: 1, dates: ['2026-11-17'] });
  assert.equal(partial.attainment, null);
  assert.equal(partial.recordedAttainment, .9);
  assert.ok(partial.milestones.every(row => row.reached === null));
  const [idle] = chart([period.from], []);
  assert.equal(idle.target, 10);
  assert.equal(idle.attainment, null);
  assert.ok(idle.milestones.every(row => row.reached === null && row.remainingMinutes === null));
  const [excluded] = chart([period.from, '2026-11-17']);
  assert.equal(excluded.hours, 9);
  assert.equal(excluded.target, 0);
  assert.equal(excluded.attainment, null);
  assert.deepEqual(excluded.milestones, []);
  const [restored] = chart([]);
  assert.equal(restored.target, 20);
  assert.equal(restored.attainment, .45);
  assert.equal(restored.milestones[0].remainingMinutes, 540);
  assert.equal(restored.holiday, undefined);
});

test('entered mileage TUI tiers calculate per week from clipped contract attainment and add each earned increment once', () => {
  const contracted = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 10, timezone: 'America/Chicago', routes: [{ route: '101', days: ['MON'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...compassHistory(10, { days: ['MON'], start: '08:00' }), ...mileageInput([5, 8, 10]) };
  inputs.pivitDays.push({ ...structuredClone(inputs.pivitDays[0]), serviceDate: '2026-11-23', collectedAt: '2026-11-24T08:00:00Z', publishedAt: '2026-11-24T09:00:00Z' });
  const worked = (date, countedHours) => fact({ id: date, date, route: '101', completedTrips: 3,
    attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00', actualStartAt: `${date}T13:00:00Z`,
      actualEndAt: new Date(Date.parse(`${date}T14:00:00Z`) + countedHours * 3600000).toISOString(), serviceHoursBasis: 'pivit_pullout_pullin' } });
  for (const [hours, increment, tier] of [[8.9, 0, 'Core rate'], [9, 338, '90% TUI tier'], [9.8, 808, '98% TUI tier'], [10, 808, '98% TUI tier']]) {
    const result = calculate([worked(period.from, hours), worked('2026-11-23', hours)], [contracted], inputs, 'standard', null, 'DIV_13');
    assert.equal(result.calculation.earnedIncentiveCents, increment * 2);
    assert.equal(result.calculation.knownSubtotalCents, (1690 + 2145 + 2525 + increment) * 2);
    assert.deepEqual(result.weekly.map(row => row.tier), [tier, tier]);
    assert.equal(result.operators[0].calculation.earnedIncentiveCents, increment * 2);
    assert.equal(result.daily.reduce((sum, row) => sum + row.calculation.earnedIncentiveCents, 0), increment * 2);
    assert.ok(!result.calculation.gaps.some(row => ['contract_assignment', 'incentive_eligibility', 'tui_earned_inputs'].includes(row.code)));
  }
  const lateLogout = worked(period.from, 12);
  const capped = calculate([lateLogout, worked('2026-11-23', 10)], [contracted], inputs, 'standard', null, 'DIV_13');
  assert.equal(capped.weekly[0].tui.hours, 10);
  assert.equal(capped.calculation.earnedIncentiveCents, 1616);
  const unavailable = worked(period.from, 10); delete unavailable.attendance.actualEndAt;
  const partial = calculate([unavailable, worked('2026-11-23', 10)], [contracted], inputs, 'standard', null, 'DIV_13');
  assert.equal(partial.calculation.earnedIncentiveCents, 808);
  assert.ok(partial.calculation.gaps.some(row => row.code === 'tui_attendance'));
});

test('Division 13 statements pin Monday hours after lunch, defer daily changes, and keep worked hours through holidays', () => {
  const contract = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 999, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON', 'TUE'], start: '08:00', end: '18:00' }] } });
  contract.agreement = { scope: 'provider', revisionId: 'agreement' };
  const inputs = { ...compassHistory(10, { days: ['MON'], start: '08:00', breakMinutes: 30 }), ...mileageInput([5, 8, 10]) };
  appendCompassRevision(inputs, 20, '2026-11-18T18:00:00Z', { days: ['MON', 'TUE'], start: '08:00' });
  appendCompassRevision(inputs, 30, '2026-11-23T18:00:00Z', { days: ['MON', 'TUE', 'WED'], start: '08:00' });
  inputs.pivitDays.push({ ...structuredClone(inputs.pivitDays[0]), serviceDate: '2026-11-23', collectedAt: '2026-11-24T08:00:00Z', publishedAt: '2026-11-24T09:00:00Z' });
  const worked = date => fact({ id: date, date, route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00',
    actualStartAt: `${date}T14:00:00Z`, actualEndAt: `${date}T23:00:00Z`, serviceHoursBasis: 'pivit_pullout_pullin' } });
  const run = () => calculate([worked(period.from), worked('2026-11-23')], [contract], inputs, 'standard', null, 'DIV_13');
  const before = run();
  assert.deepEqual(before.weekly.map(row => row.contractedHours), [9.5, 19]);
  assert.deepEqual(before.weekly.map(row => row.commitment.masterRevisions[0].sequence), [1, 2]);
  assert.deepEqual(before.weekly.map(row => row.attainment), [9 / 9.5, 9 / 19]);
  inputs.holidayCalculation = { id: 'holiday', dates: ['2026-11-24'] };
  const after = run();
  assert.deepEqual(after.weekly.map(row => row.contractedHours), [9.5, 9.5]);
  assert.deepEqual(after.weekly.map(row => row.qualifyingHours), [9, 9]);
  assert.equal(after.summary.completedTrips, before.summary.completedTrips);
  assert.equal(after.calculation.estimatedCoreCents, before.calculation.estimatedCoreCents);
  assert.equal(after.calculation.earnedIncentiveCents, 676);
});

test('Orion target changes affect only the following week and pin source evidence in each new calculation', () => {
  const contracted = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 999, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...masterInput(), ...mileageInput([5, 8, 10]), orionCommitments: appendOrionSnapshot(orionHistory(10, 'DIV_6'), 20, '2026-11-18', 'DIV_6') };
  inputs.pivitDays.push({ ...structuredClone(inputs.pivitDays[0]), serviceDate: '2026-11-23', collectedAt: '2026-11-24T08:00:00Z', publishedAt: '2026-11-24T09:00:00Z' });
  const worked = date => fact({ id: date, date, route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00',
    actualStartAt: `${date}T14:00:00Z`, actualEndAt: `${date}T23:00:00Z`, serviceHoursBasis: 'pivit_pullout_pullin' } });
  const run = () => calculate([worked(period.from), worked('2026-11-23')], [contracted], inputs, 'standard', null, 'DIV_6');
  const original = run(), saved = structuredClone(original);
  assert.deepEqual(original.weekly.map(row => row.contractedHours), [10, 20]);
  assert.deepEqual(original.weekly.map(row => row.attainment), [.9, .45]);
  assert.deepEqual(original.weekly.map(row => row.tier), ['90% TUI tier', 'Core rate']);
  assert.equal(original.calculation.earnedIncentiveCents, 338);
  assert.equal(original.weekly[1].commitment.sourceSnapshots[0].reportedOn, '2026-11-18');
  assert.equal(original.weekly[0].commitment.versions[0].revisionId, 'original');
  appendOrionSnapshot(inputs.orionCommitments, 10, '2026-11-20', 'DIV_6');
  assert.deepEqual(run().weekly.map(row => row.contractedHours), [10, 10]);
  assert.deepEqual(original, saved);
  inputs.orionCommitments.available = false;
  const unknown = run();
  assert.deepEqual(unknown.weekly.map(row => row.qualifyingHours), [9, 9]);
  assert.deepEqual(unknown.weekly.map(row => row.contractedHours), [null, null]);
  assert.equal(unknown.calculation.earnedIncentiveCents, null);
  assert.equal(unknown.calculation.estimatedCoreCents, saved.calculation.estimatedCoreCents);
  assert.equal(unknown.calculation.gaps.find(row => row.code === 'orion_contract_hours').records.length, 2);
  assert.equal(unknown.sourceChecks.orionContractHours, false);
  inputs.orionCommitments.available = true; inputs.orionCommitments.snapshots.at(-1).eligibility_count = 2;
  assert.equal(run().sourceChecks.orionContractHours, false);
  inputs.orionCommitments.snapshots.at(-1).eligibility_count = 0;
  assert.equal(run().sourceChecks.orionContractHours, true); // A confirmed removal is a data gap, not a failed check.
});

test('independent operators retain their dated personal target without receiving the group provider Orion hours', () => {
  const payee = { type: 'operator', id: operatorId, sourceProviderIds: [providerId] };
  const worked = fact({ route: '101', attendance: { scheduledStartTime: '08:00', scheduledEndTime: '16:00',
    actualStartAt: '2026-11-16T14:00:00Z', actualEndAt: '2026-11-16T22:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  const snapshot = { division: { _id: 'division', type: 'standard', code: 'DIV_13', timezone: 'America/Chicago' }, period,
    providers: [{ id: providerId, name: 'BIG STAR-13' }], operators: [{ id: operatorId, name: 'Operator' }], facts: [worked], events: [] };
  const data = providerStatementData(snapshot, providerId, { status: 'available', operators: [] }, payee);
  const contract = term('div13-provider', { scope: 'operator', contractCore: { weeklyHours: 16, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON'], start: '08:00', end: '16:00' }] } });
  const result = calculateStatement(data, snapshot, { ...compassHistory(16, { days: ['MON', 'TUE'], start: '08:00' }), orionCommitments: orionHistory(800), scheduledDays: dailyCuts([worked]) }, [contract]);
  assert.equal(result.weekly[0].contractedHours, 16); assert.equal(result.weekly[0].commitment.source, 'compass_master');
  assert.equal(result.weekly[0].availableTuiAttainment, .5);
  assert.ok(!result.calculation.gaps.some(row => row.code === 'orion_contract_hours'));
});

test('independent holiday hours reduce only the operator target and removing holidays restores it', () => {
  const payee = { type: 'operator', id: operatorId, sourceProviderIds: [providerId] };
  const dates = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];
  const facts = dates.map((date, index) => fact({ id: date, date, route: '301', completedTrips: 1, attendance: {
    scheduledStartTime: '05:30', scheduledEndTime: '17:00', actualStartAt: `${date}T11:30:00Z`,
    actualEndAt: `${date}T${index === 3 ? '12:54' : '23:00'}:00Z`, serviceHoursBasis: 'pivit_pullout_pullin' } }));
  const snapshot = { division: { _id: 'division', type: 'standard', code: 'DIV_13', timezone: 'America/Chicago' }, period,
    providers: [{ id: providerId, name: 'BIG STAR-13' }], operators: [{ id: operatorId, name: 'Operator' }], facts, events: [], scheduledDuties: [] };
  const data = providerStatementData(snapshot, providerId, { status: 'available', operators: [] }, payee);
  const contract = term('div13-provider', { scope: 'operator', contractCore: { weeklyHours: 57.5, timezone: 'America/Chicago',
    routes: [{ route: '301', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '05:30', end: '17:00' }] } });
  const inputs = { ...compassHistory(57.5, { start: '05:30' }), orionCommitments: orionHistory(800), scheduledDays: dailyCuts(facts) };
  const before = calculateStatement(data, snapshot, inputs, [contract]);
  const holidayCalculation = { id: 'holiday', dates: ['2026-11-26', '2026-11-27'] };
  const after = calculateStatement(data, snapshot, { ...inputs, holidayCalculation }, [contract]);
  const week = after.weekly.find(row => row.from === '2026-11-23');
  assert.equal(week.holiday.originalHours, 57.5); assert.equal(week.holiday.excludedHours, 23);
  assert.equal(week.contractedHours, 34.5); assert.equal(week.tui.hours, 35.9); assert.equal(week.attainment, 1);
  assert.equal(week.commitment.source, 'compass_master'); assert.deepEqual(after.holidayCalculation, holidayCalculation);
  assert.equal(after.summary.completedTrips, before.summary.completedTrips);
  assert.equal(after.calculation.estimatedCoreCents, before.calculation.estimatedCoreCents);
  const removed = calculateStatement(data, snapshot, { ...inputs, holidayCalculation: { id: 'removed', dates: [] } }, [contract]);
  assert.equal(removed.weekly[1].contractedHours, 57.5); assert.equal(removed.weekly[1].tui.hours, 35.9);
  assert.equal(removed.weekly[1].holiday, undefined);
});

test('a recorded hours amendment is compared from its exact Monday without changing Compass TUI targets', () => {
  const contracted = term('div13-provider', { scope: 'provider', signedSchedule: { weeklyHours: 999 }, contractCore: { weeklyHours: 999, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...compassHistory(275), ...mileageInput([5, 8, 10]), hoursAmendments: [] };
  inputs.pivitDays.push({ ...structuredClone(inputs.pivitDays[0]), serviceDate: '2026-11-23', collectedAt: '2026-11-24T08:00:00Z', publishedAt: '2026-11-24T09:00:00Z' });
  const worked = date => fact({ id: date, date, route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00', actualStartAt: `${date}T14:00:00Z`, actualEndAt: `${date}T23:00:00Z`, serviceHoursBasis: 'pivit_pullout_pullin' } });
  const run = () => calculate([worked(period.from), worked('2026-11-23')], [contracted], inputs, 'standard', null, 'DIV_13');
  const original = run(), originalCopy = structuredClone(original);
  const amendment = { id: 'hours-1', kind: 'contract_hours', divisionId: 'division', providerId, effectiveFrom: '2026-11-23', weeklyHours: 242.5, reason: 'Run-cut change', createdAt: '2026-12-13T17:00:00Z', createdBy: { id: 'staff' } };
  inputs.hoursAmendments.push(amendment);
  const amended = run();
  assert.deepEqual(amended.weekly.map(row => row.contractedHours), [275, 275]);
  assert.deepEqual(amended.weekly.map(row => row.attainment), [9 / 275, 9 / 275]);
  assert.equal(amended.weekly[1].commitment.compassComparison.differenceHours, -32.5);
  assert.deepEqual(amended.weekly.map(row => row.commitment.compassComparison.signedHours), [999, 242.5]);
  assert.equal(amended.weekly[1].commitment.amendment.id, 'hours-1');
  const changed = structuredClone(contracted);
  changed.from = '2026-11-23';
  changed.schedule.routeAmendmentId = 'route-window';
  changed.schedule.contractCore.routes[0].end = '15:00';
  const windowed = calculate([worked(period.from), worked('2026-11-23')], [{ ...contracted, through: '2026-11-22' }, changed], inputs, 'standard', null, 'DIV_13');
  assert.deepEqual(windowed.weekly.map(row => row.tui.hours), [9, 7]);
  assert.equal(windowed.weekly[1].commitment.routeAmendmentId, 'route-window');
  assert.equal(windowed.weekly[1].commitment.routes[0].end, '15:00');
  assert.equal(windowed.calculation.tui.rows[1].scheduledEndTime, '18:00');
  assert.deepEqual(windowed.weekly.map(row => row.reportedHours), amended.weekly.map(row => row.reportedHours));
  assert.equal(amended.weekly[1].commitment.compassComparison.status, 'different');
  assert.equal(amended.calculation.estimatedCoreCents, original.calculation.estimatedCoreCents);
  inputs.hoursAmendments.push({ ...amendment, id: 'hours-2', weeklyHours: 10 });
  const tierChange = run();
  assert.deepEqual(tierChange.weekly.map(row => row.tier), ['Core rate', 'Core rate']);
  assert.equal(tierChange.calculation.earnedIncentiveCents, 0);
  inputs.master = null; inputs.revisions = null;
  assert.deepEqual(run().weekly.map(row => row.contractedHours), [null, null]);
  assert.equal(run().sourceChecks.compassContractHours, false);
  inputs.hoursAmendments.push({ ...amendment, id: 'earlier-hours', effectiveFrom: '2026-11-16', weeklyHours: 275 });
  assert.equal(run().sourceChecks.compassContractHours, false);
  assert.deepEqual(original, originalCopy);
});

test('Compass Monday sets the target, signed hours are comparison only and a draft correction preserves actuals', () => {
  const signedSchedule = { weeklyHours: 57.5, effectiveFrom: '2026-10-01', hash: 'reviewed-document' };
  const contracted = term('div13-provider', { scope: 'provider', signedSchedule, contractCore: { weeklyHours: 57.5, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON'], start: '08:00', end: '18:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'agreement' };
  const day = fact({ route: '101', attendance: { scheduledStartTime: '08:00', scheduledEndTime: '18:00', actualStartAt: '2026-11-16T14:00:00Z',
    actualEndAt: '2026-11-16T23:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  const inputs = compassHistory(60);
  const original = calculate([day], [contracted], inputs, 'standard', null, 'DIV_13');
  assert.equal(original.weekly[0].contractedHours, 60);
  assert.equal(original.weekly[0].attainment, 9 / 60);
  assert.equal(original.weekly[0].commitment.source, 'compass_master');
  assert.equal(original.weekly[0].commitment.compassComparison.differenceBasis, 'signed');
  assert.equal(original.weekly[0].commitment.compassComparison.hours, 60);
  const reported = original.calculation.gaps.find(row => row.code === 'compass_hours_discrepancy');
  assert.deepEqual([reported.severity, reported.records[0].signedHours, reported.records[0].differenceHours], ['warning', 57.5, -2.5]);
  assert.equal(reported.records[0].contractedHours, 60);
  const missing = calculate([day], [contracted], { ...inputs, revisions: [] }, 'standard', null, 'DIV_13');
  assert.equal(missing.weekly[0].contractedHours, null);
  assert.equal(missing.weekly[0].attainment, null);
  assert.ok(missing.calculation.gaps.some(row => row.code === 'compass_contract_hours'));
  const correction = { id: 'adjusted', weekFrom: period.from, hours: 55, reason: 'Verified correction' };
  const adjusted = calculate([day], [contracted], { ...inputs, statementHoursCorrections: [correction] }, 'standard', null, 'DIV_13');
  assert.equal(adjusted.weekly[0].contractedHours, 55);
  assert.equal(adjusted.weekly[0].commitment.signedSchedule.weeklyHours, 57.5);
  assert.equal(adjusted.weekly[0].commitment.compassComparison.hours, 60);
  assert.equal(adjusted.weekly[0].commitment.compassComparison.differenceBasis, 'signed');
  assert.equal(adjusted.weekly[0].commitment.compassComparison.signedHours, 55);
  assert.equal(adjusted.weekly[0].commitment.compassComparison.differenceHours, -5);
  const cleared = calculate([day], [contracted], { ...inputs, statementHoursCorrections: [{ ...correction, id: 'restored', hours: null }] }, 'standard', null, 'DIV_13');
  assert.equal(cleared.weekly[0].contractedHours, 60);
  assert.equal(cleared.weekly[0].commitment.source, 'compass_master');
  assert.equal(cleared.weekly[0].commitment.compassComparison.signedHours, 57.5);
  assert.equal(adjusted.weekly[0].tui.hours, original.weekly[0].tui.hours);
  assert.equal(adjusted.summary.completedTrips, original.summary.completedTrips);
});
test('Division 13 lists one missing imported duty without cascading TUI notices on complete duties', () => {
  const contracted = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 16, timezone: 'America/Chicago',
    routes: [{ route: '101', days: ['MON', 'TUE'], start: '08:00', end: '16:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'entered-agreement' };
  const inputs = { ...compassHistory(16, { days: ['MON', 'TUE'], start: '08:00' }), ...mileageInput([5, 8, 10]) };
  inputs.pivitDays.push({ ...structuredClone(inputs.pivitDays[0]), serviceDate: '2026-11-17', collectedAt: '2026-11-18T08:00:00Z', publishedAt: '2026-11-18T09:00:00Z' });
  const worked = date => fact({ id: date, date, route: '101', completedTrips: 3, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '16:00',
    actualStartAt: `${date}T14:00:00Z`, actualEndAt: `${date}T22:00:00Z`, serviceHoursBasis: 'pivit_pullout_pullin' } });
  const missing = worked('2026-11-17');
  missing.attendance.actualStartAt = null; missing.attendance.actualEndAt = null; missing.attendance.serviceHoursBasis = null;
  const run = facts => calculate(facts, [contracted], inputs, 'standard', null, 'DIV_13');
  const partial = run([worked(period.from), missing]);
  assert.deepEqual(partial.calculation.gaps.map(row => row.code), ['tui_attendance', 'lease_source']);
  const [gap] = partial.calculation.gaps;
  assert.equal(gap.count, 1); assert.equal(gap.records.length, 1);
  assert.equal(gap.records[0].date, '2026-11-17');
  assert.equal(gap.records[0].issueKind, 'pivit_timing_import');
  assert.equal(partial.weekly[0].tui.hours, 8);
  assert.equal(partial.weekly[0].availableTuiAttainment, .5);
  assert.equal(partial.weekly[0].attainment, null);
  assert.equal(partial.calculation.earnedIncentiveCents, null);
  assert.equal(partial.calculation.estimatedCoreCents, 12720);
  const refreshed = run([worked(period.from), worked('2026-11-17')]);
  assert.deepEqual(refreshed.calculation.gaps.map(row => row.code), ['lease_source']);
  assert.equal(refreshed.calculation.earnedIncentiveCents, 1616);
  assert.equal(refreshed.calculation.estimatedCoreCents, partial.calculation.estimatedCoreCents);
  assert.equal(refreshed.weekly[0].attainment, 1);
  inputs.pivitDays[0].trips[0].googleCalculatedMileage = null;
  const missingMiles = run([worked(period.from), worked('2026-11-17')]);
  assert.deepEqual(missingMiles.calculation.gaps.map(row => row.code), ['trip_mileage', 'lease_source']);
  assert.equal(missingMiles.calculation.gaps[0].records[0].tripId, '1');
});

test('historical commitments apply dated weekday ownership and threshold changes, without backdating the current master', () => {
  const inputs = masterInput();
  inputs.master.thresholds.push({ effectiveDate: '2026-11-19', breakMinutes: 120, revenueRatio: 1 });
  assert.equal(weeklyCommitment(inputs, providerId, period.from).hours, 30); // Mon/Wed 8 + Thu/Fri 7
  assert.equal(weeklyCommitment(inputs, providerId, period.from).historical, true);
  inputs.master.thresholds = [];
  assert.equal(weeklyCommitment(inputs, providerId, period.from).historical, false);
  inputs.revisions[0].effectiveAt = '2026-11-16T17:00:00Z';
  assert.equal(weeklyCommitment(inputs, providerId, period.from).historical, false);
  inputs.revisions[0].effectiveAt = '2026-12-01T05:00:00Z';
  assert.equal(weeklyCommitment(inputs, providerId, period.from).hours, null);
});

test('Uber weekly commitments use one provider target, dated overrides and explicit within-week changes', () => {
  const inputs = { master: { division: { type: 'uber' }, plans: [{ provider: providerId, contractedWeeklyHours: 999, commitmentVersions: [{ effectiveFrom: '2026-11-16', hours: 100 }] }] }, updates: [] };
  assert.equal(weeklyCommitment(inputs, providerId, period.from).hours, 100);
  inputs.master.plans[0].commitmentVersions.push({ effectiveFrom: '2026-11-18', hours: 200 });
  assert.equal(weeklyCommitment(inputs, providerId, period.from).historical, false);
  inputs.updates.push({ provider: providerId, weekStart: new Date('2026-11-16'), weeklyHours: 150, active: true });
  assert.equal(weeklyCommitment(inputs, providerId, period.from).hours, 150);
  assert.equal(weeklyCommitment(inputs, providerId, period.from).historical, true);
});

test('Uber earnings deduplicate components and exclude conflicting identity; unreported currency never enters USD subtotal', () => {
  const facts = [fact({ uberLocationId: 'location', uberDriverUuid: 'driver', uber: { totalSupplyHours: 10 } })];
  const fare = { driverUuid: 'driver', transactionId: 'tx', component: 'fare', kind: 'fare', amount: 20, currency: null };
  const batch = { location: 'location', serviceDate: period.from, collectedAt: '2026-11-17', revision: 1, complete: true, paymentRecords: [fare, fare, { ...fare, component: 'tip', kind: 'tip', amount: 2 }] };
  const inputs = { uberBatches: [batch] };
  const earnings = uberEarnings(inputs, facts, providerId);
  assert.deepEqual(earnings.totals.map(({ currency, fareCents, tipCents, records }) => ({ currency, fareCents, tipCents, records })), [{ currency: 'Unreported', fareCents: 2000, tipCents: 200, records: 2 }]);
  const result = calculate(facts, [term('div3-uber')], inputs, 'uber');
  assert.equal(result.calculation.estimatedCoreCents, 22800);
  assert.equal(result.calculation.knownSubtotalCents, 22800);
  assert.ok(result.calculation.gaps.some((row) => row.code === 'uber_currency'));
  const provisional = calculate(facts, [term('div3-uber')], { uberBatches: [{ ...batch, complete: false }] }, 'uber');
  assert.ok(provisional.calculation.gaps.some((row) => row.code === 'uber_earnings_provisional'));
  const otherDate = { ...batch, serviceDate: '2026-11-17' };
  const otherOwner = { ...facts[0], date: '2026-11-17', providerId: 'other' };
  assert.equal(uberEarnings({ uberBatches: [batch, otherDate] }, [...facts, otherOwner], providerId).totals.length, 0);
  const corrected = { ...batch, collectedAt: '2026-11-18', paymentRecords: [{ ...fare, amount: 30 }] };
  assert.equal(uberEarnings({ uberBatches: [batch, corrected] }, facts, providerId).totals[0].fareCents, 3000);
});

test('monetary multiplication rounds in cents, preserves zero and rejects unsafe inputs', () => {
  assert.equal(multiplyCents(2720, 1.125), 3060);
  assert.equal(multiplyCents(125, .5), 63);
  assert.equal(multiplyCents(0, 10), 0);
  assert.equal(multiplyCents(2720, null), null);
  assert.equal(multiplyCents(-1, 10), null);
  assert.equal(multiplyCents(Number.MAX_SAFE_INTEGER, 10), null);
});

test('new statement snapshots record weekly lease frequency without assuming historical deductions or changing old data', () => {
  const snapshot = { division: { type: 'standard' }, period, providers: [{ id: providerId, name: 'Provider' }], operators: [{ id: operatorId, name: 'Operator' }], facts: [fact()], events: [] };
  const data = { ...providerStatementData(snapshot, providerId, { status: 'available', operators: [] }), leaseReferences: [
    { vehicleId: 'priced', amountCents: 26000, frequency: null }, { vehicleId: 'unknown', amountCents: null }, { vehicleId: 'no-charge', amountCents: 0 },
  ] };
  const before = structuredClone(data);
  const result = calculateStatement(data, snapshot, null, [term('div3-provider')]);
  assert.equal(result.leaseFrequency, 'weekly');
  assert.deepEqual(result.leaseReferences.map((row) => row.frequency), ['weekly', 'weekly', 'weekly']);
  assert.deepEqual(result.leaseReferences.map((row) => row.amountCents), [26000, null, 0]);
  assert.equal(result.leaseReferences[0].frequencyBasis, 'project_rule');
  assert.equal(result.totals.leaseCents, null);
  assert.equal(result.calculation.knownSubtotalCents, 21760);
  assert.match(result.calculation.gaps.find((row) => row.code === 'lease_source').message, /lease feed/);
  assert.ok(!result.calculation.gaps.some((row) => row.code === 'lease_terms'));
  assert.deepEqual(data, before);
});

test('reviewed Division 13 mileage-band enrichment is idempotent and preserves customized rates', () => {
  const schedule = library.schedules.find((row) => row.id === 'div13-provider');
  assert.equal(schedule.rates.find((row) => row.label === 'Core trip fare over 5 through 8 miles').amountCents, 2145);
  assert.deepEqual(retainReviewedUberStandards(library), library);
  const custom = structuredClone(library);
  custom.schedules.find((row) => row.id === schedule.id).rates[0].amountCents = 1;
  assert.deepEqual(retainReviewedUberStandards(custom), custom);
});


test('Division 13 extra service keeps trip revenue but cannot earn a higher weekly tier', () => {
  const contracted = term('div13-provider', { scope: 'provider', contractCore: { weeklyHours: 10, timezone: 'America/Chicago', routes: [{ route: '101', days: ['MON'], start: '08:00', end: '16:00' }] } });
  contracted.agreement = { scope: 'provider', revisionId: 'agreement' };
  const core = fact({ id: 'core', route: '101', completedTrips: 2, attendance: { scheduledStartTime: '08:00', scheduledEndTime: '16:00', actualStartAt: '2026-11-16T13:00:00Z', actualEndAt: '2026-11-16T23:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  const extra = fact({ id: 'extra', date: '2026-11-17', route: '999', dutyId: 'extra-duty', completedTrips: 2, attendance: { isExtra: true, scheduledStartTime: '10:00', scheduledEndTime: '14:00', actualStartAt: '2026-11-17T15:00:00Z', actualEndAt: '2026-11-17T21:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin' } });
  const inputs = { ...compassHistory(10, { days: ['MON'], start: '08:00' }), ...mileageInput([5, 10]) };
  const extraBatch = structuredClone(inputs.pivitDays[0]); extraBatch.serviceDate = extra.date;
  extraBatch.collectedAt = '2026-11-18T08:00:00Z'; extraBatch.publishedAt = '2026-11-18T09:00:00Z';
  extraBatch.publishedLedgerRows[0].runCutDay = extra.dutyId; inputs.pivitDays.push(extraBatch);
  const result = calculate([core, extra], [contracted], inputs, 'standard', null, 'DIV_13');
  assert.equal(result.weekly[0].coreRouteHours, 8);
  assert.equal(result.weekly[0].additionalRouteHours, 4);
  assert.equal(result.weekly[0].additionalHoursToCore, 0);
  assert.equal(result.weekly[0].additionalRevenueHours, 4);
  assert.equal(result.weekly[0].contractedHours, 10);
  assert.equal(result.weekly[0].attainment, .8);
  assert.equal(result.calculation.earnedIncentiveCents, 0);
  assert.equal(result.calculation.knownSubtotalCents, (1690 + 2525) * 2);
  assert.equal(result.calculation.additionalServicePolicy, 'div13_incentive_windows_v2');
  assert.equal(result.daily[1].tui.hours,0);
  assert.equal(result.operators[0].tui.hours,8);
  assert.equal(result.calculation.tui.hours,8);
  assert.equal(result.calculation.tui.rows[1].hours,0);
  assert.equal(result.calculation.tui.rows[1].additionalHours,4);
  assert.equal(result.calculation.gaps.some(gap => gap.code === 'standby_guarantee'),false);
  const offDay = { ...extra, route:'101', attendance:{...extra.attendance,isExtra:false} };
  const off = calculate([core, offDay], [contracted], inputs, 'standard', null, 'DIV_13');
  assert.equal(off.weekly[0].attainment,.8);
  assert.equal(off.calculation.earnedIncentiveCents,0);
  const tier = calculate([core, offDay], [contracted], { ...inputs, ...compassHistory(8, {days:['MON'], start:'08:00'}) }, 'standard', null, 'DIV_13');
  assert.equal(tier.weekly[0].attainment,1);
  assert.equal(tier.calculation.knownSubtotalCents,(1950+2809)*2);
  const standby = calculate([{...core,routeType:'standby'}],[contracted],inputs,'standard',null,'DIV_13');
  assert.ok(standby.calculation.gaps.some(gap => gap.code === 'standby_guarantee'));
  assert.equal(standby.calculation.earnedIncentiveCents,null);
  const unchanged = calculate([core, extra], [contracted], { ...inputs, ...masterInput(), orionCommitments: orionHistory(10, 'DIV_6') }, 'standard', null, 'DIV_6');
  assert.equal(unchanged.weekly[0].tui.hours, 8);
  assert.equal(unchanged.calculation.earnedIncentiveCents, 0);
});

test('partial mileage and service hours identify the exact records while retaining usable metrics', () => {
  const inputs = mileageInput([10]);
  const result = calculate([fact({ completedTrips: 2, route: '301' })], [term('div13-provider')], inputs);
  assert.equal(result.calculation.estimatedCoreCents, 2525 + 1690);
  const missing = result.calculation.gaps.find(gap => gap.code === 'trip_mileage');
  assert.equal(missing.count, 1); assert.equal(missing.records[0].operatorName, 'Operator');
  assert.equal(missing.records[0].expectedTrips, 2); assert.equal(missing.records[0].matchedTrips, 1);
  const absent = calculate([fact()], [term('div13-provider')], mileageInput([10, null]));
  assert.equal(absent.calculation.gaps.find(gap => gap.code === 'trip_mileage').records[0].tripId, '2');
});
