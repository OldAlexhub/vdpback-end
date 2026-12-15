import { randomUUID } from 'node:crypto';
import { StatementError, addDays } from './provider-statements.js';
import { mergeIntervals, scheduledInstant } from './tui-hours.js';

export const HOLIDAY_POLICY = 'scheduled_share_keep_worked_v1';
export const currentHolidayCalculation = (rows, divisionId, cycleId) => (rows || []).filter(row => row.divisionId === divisionId && row.cycleId === cycleId).at(-1) || null;
export const holidaysAreCurrent = (statement, rows) => (statement.holidayCalculation?.id || null) === (currentHolidayCalculation(rows, statement.division.id, statement.cycle.id)?.id || null)
  && (!statement.recipientSections || statement.recipientSections.every(section => holidaysAreCurrent(section, rows)));

export function createHolidayCalculation(rows, division, cycle, input, actor, now) {
  if (division.code !== 'DIV_13') throw new StatementError('Holiday calculation is available for Division 13.');
  if (!input || Object.keys(input).some(key => !['cycleId', 'dates', 'expectedId'].includes(key)) || !Array.isArray(input.dates) || input.dates.length > 14
    || input.dates.some(date => typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || date < cycle.startDate || date > cycle.endDate)) throw new StatementError('Choose holiday dates within the selected pay cycle.');
  const previous = currentHolidayCalculation(rows, division.id, cycle.id);
  if (input.expectedId !== (previous?.id || null)) throw new StatementError('Holiday dates changed. Reopen Holiday calculation and try again.', 409);
  const dates = [...new Set(input.dates)].sort();
  if (JSON.stringify(previous?.dates || []) === JSON.stringify(dates)) return previous;
  return { id: randomUUID(), divisionId: division.id, cycleId: cycle.id, dates, policy: HOLIDAY_POLICY,
    previousId: previous?.id || null, reason: 'Holiday calculation', at: now.toISOString(), by: { id: actor.id, name: actor.displayName || actor.username } };
}

export function holidayTarget(holiday, terms, from, to, originalHours, masterDays = null) {
  const dates = holiday?.dates.filter(date => date >= from && date <= to) || [];
  if (!dates.length) return null;
  const failure = reason => ({ originalHours, excludedHours: null, adjustedHours: null, dates, reason, policy: HOLIDAY_POLICY, days: [] });
  if (!Number.isFinite(originalHours) || originalHours <= 0) return failure('Holiday calculation needs a known positive weekly contracted-hours target.');
  const days = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (masterDays?.length) {
      const rows = masterDays.filter(row => row.date === date);
      if (rows.length !== 1 || !Number.isFinite(rows[0].scheduledHours) || rows[0].scheduledHours < 0) return failure('Holiday calculation needs complete dated Compass route-window hours for the week.');
      days.push({ date, scheduledHours: rows[0].scheduledHours, excluded: dates.includes(date) });
      continue;
    }
    const term = terms.find(row => row.from <= date && row.through >= date), core = term?.schedule.contractCore;
    if (!core?.routes?.length || !core.timezone) return failure('Holiday calculation needs the dated contracted route windows for the full week.');
    const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date(date + 'T12:00:00Z').getUTCDay()];
    const routes = new Map();
    for (const row of core.routes.filter(row => row.days.includes(weekday))) {
      const start = scheduledInstant(date, row.start, core.timezone), end = scheduledInstant(row.end < row.start ? addDays(date, 1) : date, row.end, core.timezone);
      if (start === null || end === null || end <= start) return failure('Holiday calculation needs valid, unambiguous scheduled route windows.');
      const route = row.route.trim().toUpperCase();
      routes.set(route, [...(routes.get(route) || []), [start, end]]);
    }
    days.push({ date, scheduledHours: [...routes.values()].reduce((sum, intervals) => sum + mergeIntervals(intervals).reduce((total, [a, b]) => total + (b - a) / 3600000, 0), 0), excluded: dates.includes(date) });
  }
  const total = days.reduce((sum, row) => sum + row.scheduledHours, 0), removed = days.filter(row => row.excluded).reduce((sum, row) => sum + row.scheduledHours, 0);
  if (!(total > 0)) return failure('Holiday calculation needs scheduled hours in this week.');
  const excludedHours = Math.round(originalHours * removed / total * 1e6) / 1e6;
  const adjustedHours = Math.round(Math.max(0, originalHours - excludedHours) * 1e6) / 1e6;
  return { originalHours, excludedHours, adjustedHours, dates, policy: HOLIDAY_POLICY, days,
    reason: adjustedHours === 0 ? 'All required hours are excluded this week; a TUI tier cannot be calculated from a zero target.' : null };
}
