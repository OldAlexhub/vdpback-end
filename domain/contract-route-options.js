import { createHash } from 'node:crypto';
import { CORE_DAYS } from './contract-core.js';
import { id } from './warehouse-performance.js';

const clock = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || '');
const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const duration = (start, end) => clock(start) && clock(end) && start !== end ? (minutes(end) - minutes(start) + 1440) % 1440 : null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The same open weekday assignments used by Compass Division Needs. Only the
// newest published Master snapshot is consumed; no operating history is loaded.
export function buildContractRouteOptions(raw) {
  if (!raw?.division) return null;
  const { division, revision } = raw;
  let timezone = division.timezone || '';
  try { if (timezone) new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { timezone = ''; }
  const result = { applicable: division.type !== 'uber' && division.code !== 'DIV_6', timezone, revisionId: id(revision) || null,
    recordedAt: revision?.recordedAt || null, routes: [] };
  // LYNX needs the open route count even though its per-trip signing forms
  // do not require a contracted-hours selection.
  if (division.type === 'uber') return { ...result, revisionId: null };
  const grouped = new Map();
  for (const assignment of revision?.assignments || []) {
    if (assignment.routeActive === false || assignment.routeType === 'standby' || assignment.status === 'off'
      || !assignment.assignmentId || !assignment.route) continue;
    for (const day of CORE_DAYS.filter(day => assignment.daysOfWeek?.includes(day))) {
      const override = assignment.weekdayOverrides?.find(row => row.day === day), fields = override?.fields || [];
      const value = key => fields.includes(key) ? override[key] : assignment[key];
      const provider = fields.includes('provider') ? override.providerId : assignment.providerId;
      const operator = fields.includes('operator') ? override.operatorId : assignment.operatorId;
      if (value('status') !== 'unassigned' || provider || operator) continue;
      const times = assignment.weekdayTimes?.find(row => row.day === day);
      const start = fields.includes('startTime') ? override.startTime : times?.startTime || assignment.startTime;
      const end = fields.includes('endTime') ? override.endTime : times?.endTime || assignment.endTime;
      const key = JSON.stringify([assignment.assignmentId, start, end]);
      if (!grouped.has(key)) grouped.set(key, { assignmentId: String(assignment.assignmentId), route: String(assignment.route), days: [], start: start || '', end: end || '' });
      if (!grouped.get(key).days.includes(day)) grouped.get(key).days.push(day);
    }
  }
  result.routes = [...grouped.values()].map(row => {
    const dailyMinutes = duration(row.start, row.end);
    return { ...row, id: hash({ timezone, ...row }), weeklyMinutes: dailyMinutes === null ? null : dailyMinutes * row.days.length,
      weeklyHours: dailyMinutes === null ? null : Math.round(dailyMinutes * row.days.length / 60 * 100) / 100 };
  }).sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }) || a.start.localeCompare(b.start));
  return result;
}

// One route may have several selectable schedules across its open weekdays.
export function openContractRouteCount(options) {
  if (!options?.revisionId || !options.timezone || !Array.isArray(options.routes)) return null;
  return new Set(options.routes.filter(row => row.weeklyMinutes > 0).map(row => row.route)).size;
}

export function selectedContractRoutes(options, selectedIds, fail) {
  if (!options?.applicable || !options.timezone) fail('The division time zone is unavailable. Refresh Division Needs before preparing this contract.');
  if (!Array.isArray(selectedIds) || !selectedIds.length || selectedIds.length > 50 || new Set(selectedIds).size !== selectedIds.length) fail('Select 1 to 50 available route schedules.');
  const selected = selectedIds.map(key => options.routes.find(row => row.id === key));
  if (selected.some(row => !row)) fail('A selected route changed or is no longer open. Refresh Division Needs and select the available schedule.', 409);
  if (selected.some(row => row.weeklyMinutes === null)) fail('A selected route has incomplete start/end times in Division Needs.');
  const intervals = new Map();
  for (const row of selected) for (const day of row.days) {
    const start = CORE_DAYS.indexOf(day) * 1440 + minutes(row.start), end = start + duration(row.start, row.end);
    const previous = intervals.get(row.route) || [];
    if (previous.some(([a, b]) => [-10080, 0, 10080].some(offset => Math.max(start + offset, a) < Math.min(end + offset, b)))) fail(`Selected schedules overlap for route ${row.route}. Select each route window once.`);
    previous.push([start, end]); intervals.set(row.route, previous);
  }
  return { weeklyHours: Math.round(selected.reduce((sum, row) => sum + row.weeklyMinutes, 0) / 60 * 100) / 100,
    timezone: options.timezone, routes: selected.map(({ route, days, start, end }) => ({ route, days: [...days], start, end })) };
}
