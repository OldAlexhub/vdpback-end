import test from 'node:test';
import assert from 'node:assert/strict';
import { createHolidayCalculation, holidayTarget, holidaysAreCurrent } from '../domain/statement-holidays.js';

const division = { id: 'division', code: 'DIV_13' }, cycle = { id: 'VDP-2026-11-16', startDate: '2026-11-16', endDate: '2026-11-29' };
const actor = { id: 'accounting', displayName: 'Accounting' }, now = new Date('2026-12-15T15:00:00Z');
const terms = [{ from: cycle.startDate, through: cycle.endDate, schedule: { contractCore: { timezone: 'America/Chicago', routes: [
  { route: '301', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '18:00' },
] } } }];

test('holidays reduce the dated weekly target proportionally without assuming all days have equal hours', () => {
  const result = holidayTarget({ dates: ['2026-11-26', '2026-11-27'] }, terms, '2026-11-23', '2026-11-29', 242.5);
  assert.equal(result.originalHours, 242.5); assert.equal(result.excludedHours, 97); assert.equal(result.adjustedHours, 145.5);
  const varied = structuredClone(terms);
  varied[0].schedule.contractCore.routes.push({ route: '302', days: ['FRI'], start: '20:00', end: '06:00' });
  const friday = holidayTarget({ dates: ['2026-11-27'] }, varied, '2026-11-23', '2026-11-29', 60);
  assert.equal(friday.excludedHours, 20); assert.equal(friday.adjustedHours, 40);
  varied[0].schedule.contractCore.routes.push(varied[0].schedule.contractCore.routes[0]);
  assert.equal(holidayTarget({ dates: ['2026-11-27'] }, varied, '2026-11-23', '2026-11-29', 60).adjustedHours, 40);
  assert.equal(holidayTarget({ dates: ['2026-11-29'] }, terms, '2026-11-23', '2026-11-29', 242.5).excludedHours, 0);
  assert.equal(holidayTarget({ dates: ['2026-11-26'] }, terms, '2026-11-16', '2026-11-22', 275), null);
});

test('missing windows and all-excluded weeks never create guessed or infinite TUI', () => {
  assert.equal(holidayTarget({ dates: ['2026-11-16'] }, [], '2026-11-16', '2026-11-22', 50).adjustedHours, null);
  const empty = holidayTarget({ dates: ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'] }, terms, '2026-11-16', '2026-11-22', 50);
  assert.equal(empty.adjustedHours, 0); assert.match(empty.reason, /zero target/);
});

test('holiday revisions are scoped, auditable, removable and protected from stale submissions', () => {
  const input = { cycleId: cycle.id, dates: ['2026-11-26'], expectedId: null };
  const first = createHolidayCalculation([], division, cycle, input, actor, now);
  assert.deepEqual(first.dates, input.dates); assert.equal(first.by.id, actor.id);
  assert.throws(() => createHolidayCalculation([first], division, cycle, input, actor, now), /changed/);
  assert.throws(() => createHolidayCalculation([], division, cycle, { ...input, dates: ['2026-12-25'] }, actor, now), /within/);
  const fixed = { division, cycle, holidayCalculation: first };
  assert.equal(holidaysAreCurrent(fixed, [first]), true);
  const independent = { division, cycle, payee: { type: 'operator', id: 'operator' } };
  assert.equal(holidaysAreCurrent(independent, [first]), false);
  assert.equal(holidaysAreCurrent({ ...independent, holidayCalculation: first }, [first]), true);
  const removed = createHolidayCalculation([first], division, cycle, { ...input, dates: [], expectedId: first.id }, actor, now);
  assert.equal(removed.previousId, first.id); assert.deepEqual(removed.dates, []);
  assert.equal(holidaysAreCurrent(fixed, [first, removed]), false);
  assert.equal(holidaysAreCurrent({ ...independent, holidayCalculation: first }, [first, removed]), false);
  assert.equal(holidaysAreCurrent({ division: { id: 'other' }, cycle }, [first]), true);
});
