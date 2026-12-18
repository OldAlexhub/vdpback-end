import test from 'node:test';
import assert from 'node:assert/strict';
import { relatedIndependentHours, weeklyCompassHours } from '../domain/compass-weekly-hours.js';
import { amendedWeeklyHours } from '../domain/contract-hours-amendments.js';
import { division13WeekTarget } from '../domain/division13-contract-hours.js';
import { holidayTarget } from '../domain/statement-holidays.js';
import { ObjectId } from 'bson';

const division = { id: 'division', code: 'DIV_13', type: 'standard', timezone: 'America/Chicago' };
const payee = { type: 'provider', id: 'provider' };
const assignment = (patch = {}) => ({ assignmentId: 'cut', routeId: 'route', routeActive: true, routeType: 'core', providerId: 'provider', operatorId: 'operator',
  providerOwnershipEstablished: true, daysOfWeek: ['MON', 'TUE', 'WED', 'THU', 'FRI'], startTime: '06:00', endTime: '17:30', status: 'active', ...patch });
const revision = (sequence, effectiveAt, assignments) => ({ _id: 'revision-' + sequence, sequence, recordedAt: effectiveAt, effectiveAt, ownershipVersion: 1, assignments });
const inputs = (revisions, changes = [['2026-11-15T06:00:00Z', 57.5]]) => ({ master: {
  providerHours: { availableSince: '2026-11-15T06:00:00Z', entries: changes.map(([effectiveAt, weeklyContractedHours], i) =>
    ({ providerId: payee.id, id: String(i), effectiveAt, changedAt: effectiveAt, weeklyContractedHours })) },
  division: { ...division, thresholds: { breakMinutes: 90, revenueRatio: .5 } },
  thresholds: [{ _id: 'threshold-1', effectiveDate: '2026-10-01', breakMinutes: 0, revenueRatio: .5 }],
  runCuts: [assignment({ endTime: '23:00' })] }, revisions });

test('a reported sole operator can be matched to the independent group’s dated master without transferring group hours', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment({ providerId: 'group' }),
    assignment({ assignmentId: 'another', operatorId: 'other', providerId: 'group' })])]);
  const snapshot = { division, operators: [{ id: 'operator', name: 'Former independent operator' }],
    providers: [{ id: 'provider', name: 'Example LLC' }, { id: 'group', name: 'Big Star - Div 13' }],
    facts: [{ operatorId: 'operator', providerId: 'provider', date: '2026-11-16', completedTrips: 1 }] };
  assert.equal(weeklyCompassHours(data, division, payee, '2026-11-16').hours, null);
  const related = relatedIndependentHours(data, snapshot, payee, '2026-11-16', '2026-11-22');
  assert.equal(related.hours, 57.5);
  assert.deepEqual(related.providers, ['Big Star - Div 13']);
  snapshot.facts.push({ ...snapshot.facts[0], operatorId: 'other' });
  assert.equal(relatedIndependentHours(data, snapshot, payee, '2026-11-16', '2026-11-22'), null);
});

test('Compass targets use each dated master week and weekday ownership without current-master backdating', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment()]), revision(2, '2026-11-23T06:00:00Z', [assignment({ endTime: '16:00',
    weekdayOverrides: [{ day: 'FRI', fields: ['provider'], providerId: 'other' }] }), assignment({ assignmentId: 'off', status: 'off' }), assignment({ assignmentId: 'standby', routeType: 'standby' })])],
    [['2026-11-15T06:00:00Z', 57.5], ['2026-11-23T06:00:00Z', 40]]);
  assert.equal(weeklyCompassHours(data, division, payee, '2026-11-16').hours, 57.5);
  const next = weeklyCompassHours(data, division, payee, '2026-11-23');
  assert.equal(next.hours, 40); assert.equal(next.historical, true); assert.equal(next.masterRevisions[0].sequence, 2);
  assert.equal(weeklyCompassHours(data, division, payee, '2026-11-09').hours, null);
});

test('the dated division lunch rule stays fixed through Sunday and ignores the revenue ratio', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment({ endTime: '18:00' })])]);
  data.master.thresholds = [
    { _id: 'later', effectiveDate: new Date('2026-11-18T00:00:00Z'), breakMinutes: 45, revenueRatio: .25 },
    { _id: 'first', effectiveDate: '2026-10-01', breakMinutes: 30, revenueRatio: .8 },
  ];
  const week = from => weeklyCompassHours(data, division, { type: 'operator', id: 'operator', sourceProviderIds: ['provider'] }, from);
  const first = week('2026-11-16');
  assert.equal(first.hours, 57.5);
  assert.equal(first.days[2].scheduledHours, 12);
  assert.equal(first.days[2].hoursAfterLunch, 11.5);
  assert.deepEqual(first.breakRule, { id: 'first', effectiveFrom: '2026-10-01', minutes: 30 });
  assert.equal(week('2026-11-23').hours, 56.25);
  const otherDivision = { ...division, code: 'DIV_5' };
  const other = inputs(data.revisions);
  other.master.thresholds[0].breakMinutes = 15;
  assert.equal(weeklyCompassHours(other, otherDivision, payee, '2026-11-23').hours, 58.75);
  data.master.thresholds.push({ _id: 'conflict', effectiveDate: '2026-11-18', breakMinutes: 15 });
  assert.match(week('2026-11-23').reason, /Conflicting Compass lunch rules/);
  data.master.thresholds = [];
  assert.equal(week('2026-11-23').hours, null);
  assert.match(week('2026-11-23').reason, /No dated Compass lunch rule/);
});

test('independent operators receive only their own dated master routes; duplicates, overnight windows and conflicts are resolved', () => {
  const own = assignment({ startTime: '22:00', endTime: '06:00', daysOfWeek: ['MON'] });
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [own, own, assignment({ assignmentId: 'other-cut', operatorId: 'other' })])]);
  const result = weeklyCompassHours(data, division, { type: 'operator', id: 'operator', sourceProviderIds: ['provider'] }, '2026-11-16');
  assert.equal(result.hours, 8);
  data.revisions[0].assignments.push({ ...own, endTime: '07:00' });
  assert.equal(weeklyCompassHours(data, division, payee, '2026-11-16').hours, null);
  data.revisions[0].assignments = [assignment({ providerOwnershipEstablished: false })];
  assert.match(weeklyCompassHours(data, division, payee, '2026-11-16').reason, /ownership/);
});

test('a profile entered first waits for assignment and checks Monday hours after lunch without a deadhead reduction', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', []), revision(2, '2026-11-17T14:00:00Z',
    [assignment({ endTime: '18:00' })])], [['2026-11-17T14:00:00Z', 57.5]]);
  data.master.thresholds[0].breakMinutes = 30;
  data.master.thresholds[0].revenueRatio = 0.9;
  const target = (from, weeklyHours) => division13WeekTarget({ compass: weeklyCompassHours(data, division, payee, from),
    signed: { weeklyHours: 55 }, amendment: { weeklyHours } });
  const waiting = target('2026-11-16', 57.5);
  assert.equal(waiting.compassComparison.status, 'awaiting_assignment');
  assert.equal(waiting.compassComparison.differenceHours, null);
  assert.equal(waiting.hours, null);
  const matched = target('2026-11-23', 57.5);
  assert.equal(matched.compassComparison.status, 'matching');
  assert.equal(matched.signedSchedule.weeklyHours, 55);
  assert.equal(matched.compassComparison.signedHours, 57.5);
  assert.equal(matched.hours, 57.5);
  const difference = target('2026-11-23', 60);
  assert.equal(difference.compassComparison.status, 'different');
  assert.equal(difference.compassComparison.differenceHours, 2.5);
  assert.equal(difference.hours, 57.5);
  assert.equal(target('2026-11-09', 55).compassComparison.status, 'unavailable');
});

test('an amendment is compared with Compass before holiday weighting', () => {
  const baseline = weeklyCompassHours(inputs([revision(1, '2026-11-15T06:00:00Z', [assignment()])]), division, payee, '2026-11-23');
  const target = amendedWeeklyHours({ id: 'amendment', weeklyHours: 50, effectiveFrom: '2026-11-23', reason: 'Reviewed contract correction' }, baseline);
  assert.equal(target.hours, 57.5); assert.equal(target.historical, true);
  assert.equal(target.compassComparison.status, 'different'); assert.equal(target.compassComparison.hours, 57.5); assert.equal(target.compassComparison.differenceHours, -7.5);
  assert.equal(target.amendment.reason, 'Reviewed contract correction');
  const holiday = holidayTarget({ dates: ['2026-11-26', '2026-11-27'] }, [], '2026-11-23', '2026-11-29', target.hours, target.days);
  assert.equal(holiday.excludedHours, 23); assert.equal(holiday.adjustedHours, 34.5);
  assert.equal(amendedWeeklyHours({ weeklyHours: 57.5 }, baseline).compassComparison.status, 'matching');
  assert.equal(amendedWeeklyHours({ weeklyHours: 50 }, weeklyCompassHours(null, division, payee, '2026-11-23')).compassComparison.status, 'unavailable');
});

test('the published provider total is final even for a break-only change, with no local deduction or fallback', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment()])],
    [['2026-11-15T06:00:00Z', 50], ['2026-11-23T06:00:00Z', 54.25], ['2026-11-23T06:01:00Z', 58]]);
  data.master.thresholds = [];
  data.master.providerHours.entries.push({ ...data.master.providerHours.entries[1], providerId: 'other', weeklyContractedHours: 22 });
  const week = date => weeklyCompassHours(data, division, payee, date);
  assert.equal(week('2026-11-16').hours, 50);
  const target = week('2026-11-23');
  assert.equal(target.hours, 54.25);
  assert.equal(target.providerHours.id, '1');
  assert.equal(target.days[0].scheduledHours, 11.5);
  assert.equal(target.days[0].hoursAfterLunch, undefined);
  assert.equal(week('2026-11-30').hours, 58);
  data.master.providerHours.entries.push({ ...data.master.providerHours.entries[1], weeklyContractedHours: 40 });
  assert.equal(week('2026-11-23').hours, null);
  data.master.providerHours = null;
  assert.equal(week('2026-11-30').hours, null);
});

test('changes after Monday midnight wait until the following Monday, using the division timezone', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment()]),
    revision(2, '2026-11-16T18:00:00Z', [assignment({ endTime: '16:00' })]),
    revision(3, '2026-11-20T18:00:00Z', [assignment({ endTime: '15:00' })])],
    [['2026-11-15T06:00:00Z', 57.5], ['2026-11-16T18:00:00Z', 50], ['2026-11-20T18:00:00Z', 45]]);
  const first = weeklyCompassHours(data, division, payee, '2026-11-16');
  assert.equal(first.hours, 57.5); assert.equal(first.cutoffAt, '2026-11-16T06:00:00.000Z');
  assert.equal(weeklyCompassHours(data, division, payee, '2026-11-23').hours, 45);
});

test('warehouse operator aliases resolve dated targets and another provider conflict does not blank them', () => {
  const data = inputs([revision(1, '2026-11-15T06:00:00Z', [assignment({ operatorId: 'merged-operator' }),
    assignment({ assignmentId: 'unrelated', providerId: 'other', weekdayOverrides: [{ day: 'MON', fields: [] }, { day: 'MON', fields: [] }] })])]);
  const own = { type: 'operator', id: 'operator', sourceProviderIds: ['provider'] };
  const result = weeklyCompassHours(data, division, own, '2026-11-16', '2026-11-22', { 'merged-operator': 'operator' });
  assert.equal(result.hours, 57.5);
  assert.equal(result.days[0].routes[0].operatorId, 'operator');
  data.revisions[0].assignments[0].weekdayOverrides = [{ day: 'MON', fields: ['provider'], providerId: 'other' }, { day: 'MON', fields: ['provider'], providerId: 'provider' }];
  assert.match(weeklyCompassHours(data, division, payee, '2026-11-16').reason, /Conflicting Compass weekday/);
});

test('BSON master identities match canonical payees and remain valid evidence after cache decoding', () => {
  const providerId = new ObjectId('000000000000000000000001'), operatorId = new ObjectId('000000000000000000000002');
  const revisionId = new ObjectId('000000000000000000000003'), assignmentId = new ObjectId('000000000000000000000004');
  const data = inputs([{ ...revision(1, '2026-11-15T06:00:00Z', [assignment({ providerId, operatorId, assignmentId })]), _id: revisionId }]);
  data.master.providerHours.entries[0].providerId = String(providerId);
  const result = weeklyCompassHours(data, division, { type: 'provider', id: String(providerId) }, '2026-11-16');
  assert.equal(result.hours, 57.5); assert.equal(result.masterRevisions[0].id, String(revisionId));
  assert.equal(result.days[0].routes[0].assignmentId, String(assignmentId));
});
