import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyRunCutAttendance, dutyTui, buildTuiRows, summarizeTui, tuiAttainment, scheduledInstant } from '../domain/tui-hours.js';

const zone = 'America/Chicago';
const fact = (attendance = {}, extra = {}) => ({ id: 'one', operatorId: 'operator', providerId: 'provider', date: '2026-11-16', source: 'spare', completedTrips: 10,
  attendance: { scheduledStartTime: '08:00', scheduledEndTime: '16:00', actualStartAt: '2026-11-16T13:30:00Z', actualEndAt: '2026-11-16T22:30:00Z', serviceHoursBasis: 'source_reported', ...attendance }, ...extra });

test('early login and late logout are excluded, and cannot compensate for late login or early logout', () => {
  const full = dutyTui(fact(), zone);
  assert.equal(full.hours, 8); assert.equal(full.loggedHours, 9); assert.equal(full.outsideHours, 1);
  const late = dutyTui(fact({ actualStartAt: '2026-11-16T15:00:00Z' }), zone);
  assert.equal(late.hours, 7); assert.equal(late.outsideHours, .5);
  const early = dutyTui(fact({ actualEndAt: '2026-11-16T21:00:00Z' }), zone);
  assert.equal(early.hours, 7); assert.equal(early.outsideHours, .5);
  const outside = dutyTui(fact({ actualStartAt: '2026-11-16T12:00:00Z', actualEndAt: '2026-11-16T13:00:00Z' }), zone);
  assert.equal(outside.hours, 0); assert.equal(outside.outsideHours, 1);
});

test('split-shift gaps and repeated or overlapping duty records never add duplicate TUI time', () => {
  const morning = fact({ actualStartAt: '2026-11-16T14:00:00Z', actualEndAt: '2026-11-16T18:00:00Z' });
  const afternoon = fact({ actualStartAt: '2026-11-16T19:00:00Z', actualEndAt: '2026-11-16T22:00:00Z' }, { id: 'two' });
  const rows = buildTuiRows([morning, { ...morning, id: 'copy' }, afternoon], zone);
  const summary = summarizeTui(rows);
  assert.equal(summary.hours, 7); assert.equal(summary.loggedHours, 7); assert.equal(summary.complete, true);
  assert.equal(rows.reduce((sum, row) => sum + row.hours, 0), 7);
  const differentOperator = fact(morning.attendance, { id: 'other', operatorId: 'operator-two' });
  assert.equal(summarizeTui(buildTuiRows([morning, differentOperator], zone)).hours, 8);
});

test('only the portion of reported breaks inside counted attendance is removed once', () => {
  const result = dutyTui(fact({ breaks: [
    { startAt: '2026-11-16T13:30:00Z', endAt: '2026-11-16T14:15:00Z' },
    { startAt: '2026-11-16T18:00:00Z', endAt: '2026-11-16T18:30:00Z' },
    { startAt: '2026-11-16T18:00:00Z', endAt: '2026-11-16T18:30:00Z' },
  ] }), zone);
  assert.equal(result.hours, 7.25); assert.equal(result.breakHours, .75); assert.equal(result.outsideHours, 1);
});

test('overnight windows preserve actual dates and division timezone', () => {
  const result = dutyTui(fact({ scheduledStartTime: '22:00', scheduledEndTime: '06:00', actualStartAt: '2026-11-17T03:30:00Z', actualEndAt: '2026-11-17T13:00:00Z' }), zone);
  assert.equal(result.hours, 8); assert.equal(result.outsideHours, 1.5);
  assert.equal(result.status, 'complete');
});

test('DST changes use real elapsed time; ambiguous or nonexistent local schedule clocks stay unresolved', () => {
  assert.equal(scheduledInstant('2026-11-01', '01:30', zone), null);
  assert.equal(scheduledInstant('2026-03-08', '02:30', zone), null);
  const result = dutyTui(fact({ scheduledStartTime: '00:00', scheduledEndTime: '04:00', actualStartAt: '2026-11-01T05:00:00Z', actualEndAt: '2026-11-01T10:00:00Z' }, { date: '2026-11-01' }), zone);
  assert.equal(result.hours, 5);
});

test('Pivit accepts actual route-summary pullout/pull-in and rejects planned shift fallback or trip milestones', () => {
  const fallback = dutyTui(fact({ serviceHoursBasis: 'pivit_shift_fallback' }, { source: 'pivit' }), zone);
  assert.equal(fallback.hours, null); assert.match(fallback.reason, /planned shift/);
  assert.equal(fallback.issueKind, 'pivit_timing_import');
  const absent = dutyTui(fact({ serviceHoursBasis: null, actualStartAt: null, actualEndAt: null }, { source: 'pivit' }), zone);
  assert.match(absent.reason, /absent from the imported Pivit duty/);
  assert.doesNotMatch(absent.reason, /planned shift/);
  assert.equal(absent.issueKind, 'pivit_timing_import');
  const oneClock = dutyTui(fact({ serviceHoursBasis: 'pivit_pullout_pullin', actualEndAt: null }, { source: 'pivit' }), zone);
  assert.equal(oneClock.issueKind, 'pivit_timing_import');
  assert.match(oneClock.reason, /pull-in time is absent/);
  assert.equal(oneClock.actualStartAt, '2026-11-16T13:30:00Z');
  const actual = dutyTui(fact({ serviceHoursBasis: 'pivit_pullout_pullin' }, { source: 'pivit' }), zone);
  assert.equal(actual.hours, 8);
  const inferred = dutyTui(fact({ serviceHoursBasis: 'vision_inferred_closure' }, { source: 'vision' }), zone);
  assert.equal(inferred.hours, null);
  const lastTrip = dutyTui(fact({ endEvidence: 'Vision Arrived* fallback from last activity' }, { source: 'vision' }), zone);
  assert.equal(lastTrip.hours, null);
});

test('missing, invalid or unanchored actuals remain gaps, including Uber daily total hours', () => {
  for (const patch of [{ actualEndAt: null }, { scheduledEndTime: null }, { actualStartAt: '2026-11-16T07:30:00' }, { actualEndAt: '2026-11-15T23:00:00Z' }]) {
    const result = dutyTui(fact(patch), zone);
    assert.equal(result.hours, null); assert.equal(result.status, 'missing');
  }
  assert.equal(dutyTui(fact({}, { source: 'uber', uber: { totalSupplyHours: 9 } }), zone).hours, null);
  assert.equal(dutyTui(fact(), 'invalid-zone').hours, null);
  const summary = summarizeTui(buildTuiRows([fact(), fact({ actualEndAt: null }, { id: 'missing' })], zone));
  assert.equal(summary.hours, 8); assert.equal(summary.missingRecords, 1); assert.equal(summary.complete, false);
});

test('confirmed unworked cancellations are zero and extra or off duties do not earn TUI', () => {
  const cancelled = dutyTui(fact({ serviceHoursBasis: 'cancelled', actualStartAt: null, actualEndAt: null }, { completedTrips: 0 }), zone);
  assert.equal(cancelled.hours, 0); assert.equal(cancelled.status, 'complete');
  for (const patch of [{ isExtra: true }, { status: 'off' }]) {
    assert.equal(dutyTui(fact(patch), zone).hours, 0);
    assert.equal(dutyTui(fact(patch), zone).status, 'excluded');
  }
  assert.equal(dutyTui(fact({}, { assignmentOverridden: true }), zone).status, 'missing');
});


test('additional route overlaps count once and core service keeps priority', () => {
  const contractCore = { weeklyHours: 10, timezone: zone, routes: [{ route: '101', days: ['MON'], start: '08:00', end: '16:00' }] };
  const core = fact({}, { id: 'z-core', route: '101', contractCore, includeAdditionalService: true });
  const extra = fact({ isExtra: true, scheduledStartTime: '12:00', scheduledEndTime: '18:00', actualStartAt: '2026-11-16T18:00:00Z', actualEndAt: '2026-11-17T00:00:00Z' }, { id: 'a-extra', route: '999', contractCore, includeAdditionalService: true });
  const result = summarizeTui(buildTuiRows([extra, core, { ...extra, id: 'duplicate' }], zone));
  assert.equal(result.hours, 8); assert.equal(result.coreHours, 8); assert.equal(result.additionalHours, 2);
  assert.equal(dutyTui({ ...extra, attendance: { ...extra.attendance, status: 'off' } }, zone).hours, 0);
  assert.equal(dutyTui({ ...extra, routeType: 'standby' }, zone).hours, 0);
  const missing = dutyTui({ ...extra, attendance: { ...extra.attendance, actualEndAt: null } }, zone);
  assert.equal(missing.hours, 0);
  assert.equal(missing.additionalHours, null);
  assert.equal(summarizeTui([missing]).incompleteAdditional, 1);
  assert.equal(dutyTui({ ...core, attendance: { ...core.attendance, isExtra: true } }, zone).hours, 0);
  assert.equal(dutyTui({ ...core, route: '999' }, zone).hours, 0);
});
test('daily run cut clocks cap the reported actuals without replacing them', () => {
  const actual = fact({}, { dutyId: 'day' });
  const snapshot = { division: { _id: 'division' }, operatorAliases: { alias: 'operator' } };
  const row = { _id: 'day', division: 'division', date: new Date(actual.date), operator: 'alias',
    startTime: '07:00', endTime: '17:00', actualReconciliation: { actualStartAt: '2026-11-16T12:00:00Z', baseline: { startTime: '09:00', endTime: '15:00' } } };
  const attendance = dailyRunCutAttendance([row], snapshot)(actual);
  assert.equal(attendance.actualStartAt, actual.attendance.actualStartAt);
  assert.equal(attendance.scheduleSource, 'Compass daily run cut');
  assert.equal(dutyTui({ ...actual, attendance }, zone).hours, 6);
  const wrong = dailyRunCutAttendance([{ ...row, operator: 'unrelated' }], snapshot)(actual);
  assert.match(dutyTui({ ...actual, attendance: wrong }, zone).reason, /different operators/);
});

test('fractional targets reach the exact Schedule A thresholds without rounding up a shortfall',()=>{
  assert.equal(tuiAttainment(4.05,4.5),.9);
  assert.equal(tuiAttainment(10.29,10.5),.98);
  assert.ok(tuiAttainment(4.049999,4.5)<.9);
  assert.ok(tuiAttainment(10.289999,10.5)<.98);
  assert.equal(tuiAttainment(8,0),null);
});
