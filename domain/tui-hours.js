// Finance reads the warehouse's published duty actuals and schedule snapshots.
// Trip milestones, total hours, and planned Pivit shifts cannot establish login/logout.
const HOUR = 3600000, DAY = 24 * HOUR;
const round = (value) => Math.round(value * 1e6) / 1e6;
const clock = (value) => /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value || '');
const instant = (value) => {
  if (!(value instanceof Date) && (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value))) return null;
  const number = +new Date(value);
  return Number.isFinite(number) ? number : null;
};
const sourceId = value => value == null ? null : String(value._id || value);
const sourceDate = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);

export function dailyRunCutAttendance(rows, snapshot) {
  const byId = new Map();
  for (const row of rows || []) {
    if (!row._id || sourceId(row.division) !== sourceId(snapshot.division)) continue;
    const key = `${sourceDate(row.date)}:${sourceId(row)}`;
    byId.set(key, byId.has(key) ? null : row);
  }
  const operatorId = value => snapshot.operatorAliases?.[sourceId(value)] || sourceId(value);
  return fact => {
    const row = byId.get(`${fact.date}:${fact.dutyId}`), previous = fact.attendance || {};
    const missing = scheduleIssue => ({ ...previous, scheduledStartTime: null, scheduledEndTime: null, scheduleIssue });
    if (!row) return missing('A matching dated daily run cut is unavailable for this duty.');
    const actual = row.actualReconciliation, baseline = actual ? actual.baseline || {} : row;
    const assigned = operatorId(baseline.operator || actual?.operator || row.operator);
    if (assigned && fact.operatorId !== assigned) return missing('The daily run cut and reported performance identify different operators.');
    return { ...previous, scheduledStartTime: baseline.startTime || actual?.scheduledStartTime || null,
      scheduledEndTime: baseline.endTime || actual?.scheduledEndTime || null, scheduleSource: 'Compass daily run cut', scheduleId: sourceId(row),
      status: baseline.status || previous.status, isExtra: row.isExtra === true || previous.isExtra === true };
  };
}
const localParts = (time, zone) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(time)).map((part) => [part.type, part.value]));

// Convert a local scheduled clock using the division's timezone. Ambiguous or
// nonexistent DST clocks remain unknown, rather than guessing a payable interval.
export function scheduledInstant(date, time, zone) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !clock(time) || !zone) return null;
  const target = Date.parse(`${date}T${time.length === 5 ? time + ':00' : time}Z`);
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== date) return null;
  try {
    const offsets = new Set([-DAY, 0, DAY].map((delta) => {
      const check = target + delta, p = localParts(check, zone);
      return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - check;
    }));
    const matches = [...offsets].map((offset) => target - offset).filter((candidate) => {
      const p = localParts(candidate, zone);
      return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) === target;
    });
    return matches.length === 1 ? matches[0] : null;
  } catch { return null; }
}

export function mergeIntervals(intervals) {
  const merged = [];
  for (const [start, end] of intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
const duration = (intervals) => mergeIntervals(intervals).reduce((total, [a, b]) => total + b - a, 0);
const subtract = (intervals, breaks) => mergeIntervals(breaks).reduce((result, [a, b]) => result.flatMap(([start, end]) => {
  if (b <= start || a >= end) return [[start, end]];
  return [...(a > start ? [[start, a]] : []), ...(b < end ? [[b, end]] : [])];
}), mergeIntervals(intervals));

function contractWindows(fact, start, end) {
  const core = fact.contractCore;
  if (core === undefined) return { intervals: [[start, end]] }; // Attendance-only consumers.
  const sourceTarget = ['orion', 'compass_master'].includes(core.targetSource);
  if ((!sourceTarget && !(core.weeklyHours > 0)) || !core.routes?.length || !core.timezone) return {
    error: sourceTarget ? 'The dated Schedule A needs route incentive windows and their timezone.' : 'The dated Schedule A needs contracted core hours and route incentive windows.' };
  const normalize = value => String(value || '').trim().toUpperCase();
  const route = normalize(fact.contractRoute || fact.route);
  if (!route || route === 'UNREPORTED ROUTE' || route.includes(',')) return { error: 'The dated route identity is missing or ambiguous; its contracted incentive window cannot be matched.' };
  const rules = core.routes.filter(row => normalize(row.route) === route);
  const intervals = [];
  for (const delta of [-1, 0, 1]) {
    const date = new Date(Date.parse(fact.date + 'T00:00:00Z') + delta * DAY).toISOString().slice(0, 10);
    const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date(date + 'T12:00:00Z').getUTCDay()];
    for (const rule of rules.filter(row => row.days.includes(weekday))) {
      const through = rule.end < rule.start ? new Date(Date.parse(date + 'T00:00:00Z') + DAY).toISOString().slice(0, 10) : date;
      const a = scheduledInstant(date, rule.start, core.timezone), b = scheduledInstant(through, rule.end, core.timezone);
      if (a === null || b === null || b <= a) return { error: 'A contracted route window has invalid or ambiguous local times.' };
      if (Math.min(end, b) > Math.max(start, a)) intervals.push([Math.max(start, a), Math.min(end, b)]);
    }
  }
  const additionalService = fact.includeAdditionalService === true && (!intervals.length || fact.attendance?.isExtra === true);
  return { intervals: additionalService ? [[start, end]] : mergeIntervals(intervals), additionalService };
}

export function dutyTui(fact, zone) {
  return evaluateDuty(fact, zone, false);
}

// Analytics only. Use the matched window and reported breaks, leaving
// actual attendance untouched. The statement path always requires actuals.
export function potentialDutyTui(fact, zone, actual = []) {
  const row = evaluateDuty(fact, zone, true);
  if (row.status !== 'complete' || row.additionalService) return row;
  // Time already spent covering another route cannot be recovered by
  // keeping this one open, even when the other duty earns no TUI.
  const occupied = actual.filter(other => other.operatorId === row.operatorId && other.factId !== row.factId)
    .flatMap(other => other.loggedIntervals);
  const intervals = subtract(row.intervals, occupied);
  return { ...row, intervals, hours: round(duration(intervals) / HOUR) };
}

function evaluateDuty(fact, zone, fullWindow) {
  const attendance = fact.attendance || {};
  const base = { factId: fact.id, operatorId: fact.operatorId, providerId: fact.providerId, date: fact.date,
    route: fact.route, dutyId: fact.dutyId, scheduledStartTime: attendance.scheduledStartTime || null, scheduledEndTime: attendance.scheduledEndTime || null,
    actualStartAt: attendance.actualStartAt || null, actualEndAt: attendance.actualEndAt || null,
    source: fact.source, sourceBasis: attendance.serviceHoursBasis || null, timezone: zone || null,
    ...(attendance.scheduleSource ? { scheduleSource: attendance.scheduleSource, scheduleId: attendance.scheduleId } : {}),
    intervals: [], loggedIntervals: [], outsideIntervals: [], breakIntervals: [], hours: null, loggedHours: null, outsideHours: null, breakHours: null };
  const missing = (reason, issueKind) => base.additionalService
    ? { ...base, status: 'excluded', hours: 0, additionalHours: null, reason: 'Outside Schedule A incentive hours. ' + reason }
    : { ...base, status: 'missing', reason, ...(issueKind ? { issueKind } : {}) };
  if (fact.source === 'uber') return missing('Uber daily hour totals do not contain login/logout intervals matched to scheduled shifts.');
  if (!fact.operatorId) return missing('The dated operator identity is missing.');
  if (fact.assignmentOverridden) return missing('The corrected operator/provider assignment has unresolved login/logout attribution.');
  if (attendance.isExtra && !fact.includeAdditionalService || ['off', 'removed', 'retired'].includes(attendance.status) || fact.routeType === 'standby') return { ...base, status: 'excluded', reason: 'This duty is outside the scheduled core assignment.', hours: 0 };
  if (attendance.isExtra && fact.includeAdditionalService) base.additionalService = true;
  if (attendance.scheduleIssue) return missing(attendance.scheduleIssue);
  const start = scheduledInstant(fact.date, attendance.scheduledStartTime, zone);
  const endDate = clock(attendance.scheduledEndTime) && clock(attendance.scheduledStartTime) && attendance.scheduledEndTime < attendance.scheduledStartTime
    ? new Date(Date.parse(fact.date + 'T00:00:00Z') + DAY).toISOString().slice(0, 10) : fact.date;
  const end = scheduledInstant(endDate, attendance.scheduledEndTime, zone);
  if (start === null || end === null || end <= start) return missing('A valid dated scheduled window or timezone is missing.');
  const contractual = contractWindows(fact, start, end);
  base.additionalService = base.additionalService || contractual.additionalService === true;
  if (contractual.error) return missing(contractual.error);
  if (!contractual.intervals.length) return { ...base, status: 'excluded', reason: 'This route, day or time is outside the contracted incentive windows.', hours: 0 };
  if (fullWindow) {
    // An early closure cannot recover time missed before deployment.
    const from = Math.max(start, instant(attendance.actualStartAt) ?? start);
    if (from >= end) return missing('The reported start falls after the scheduled window.');
    return countedDuty(base, attendance, contractual, from, end, false);
  }
  if (attendance.serviceHoursBasis === 'cancelled' && !attendance.actualStartAt && !attendance.actualEndAt && fact.completedTrips === 0) {
    return { ...base, status: 'complete', reason: 'Confirmed unworked cancellation.', hours: 0, loggedHours: 0, outsideHours: 0, breakHours: 0 };
  }
  if (fact.source === 'pivit' && attendance.serviceHoursBasis !== 'pivit_pullout_pullin') return missing(
    attendance.serviceHoursBasis === 'pivit_shift_fallback'
      ? 'Only planned shift times were imported. Refresh this duty’s actual Pivit pullout/pull-in times.'
      : 'Actual pullout/pull-in times are absent from the imported Pivit duty. Check Pivit and refresh this duty’s import.',
    'pivit_timing_import');
  if (!['source_reported', 'derived_actual_start_end', 'pivit_pullout_pullin'].includes(attendance.serviceHoursBasis)
    || /fallback|inferred|last seen in service area/i.test(`${attendance.startEvidence || ''} ${attendance.endEvidence || ''}`)) return missing('The reported timing does not establish an actual login and logout.');
  const login = instant(attendance.actualStartAt), logout = instant(attendance.actualEndAt);
  if (fact.source === 'pivit' && (!attendance.actualStartAt || !attendance.actualEndAt)) return missing(
    `${[!attendance.actualStartAt ? 'Pullout' : null, !attendance.actualEndAt ? 'pull-in' : null].filter(Boolean).join(' and ')} time is absent from the imported Pivit duty. Check Pivit and refresh this duty’s import.`,
    'pivit_timing_import');
  if (login === null || logout === null) return missing(`${[login === null ? 'Actual login time' : null, logout === null ? 'actual logout time' : null].filter(Boolean).join(' and ')} missing or invalid.`);
  if (logout <= login || logout - login > 2 * DAY) return missing('Actual logout is not after login or the service interval exceeds two days.');
  return countedDuty(base, attendance, contractual, login, logout, true);
}

function countedDuty(base, attendance, contractual, login, logout, actual) {
  const missing = reason => base.additionalService
    ? { ...base, status: 'excluded', hours: 0, additionalHours: null, reason }
    : { ...base, status: 'missing', reason };
  if (attendance.breakIntervalsUnavailable) return missing('Reported break times are unavailable for the current performance revision.');
  const breaks = (attendance.breaks || []).map((row) => [instant(row.startAt), instant(row.endAt)]);
  if (breaks.some(([a, b]) => a === null || b === null || b <= a)) return missing('A reported break interval is invalid.');
  const overlap = contractual.intervals.flatMap(([a, b]) => Math.min(b, logout) > Math.max(a, login) ? [[Math.max(a, login), Math.min(b, logout)]] : []);
  const counted = subtract(overlap, breaks);
  const outside = subtract([[login, logout]], contractual.intervals);
  const clippedBreaks = subtract(overlap, counted);
  return { ...base, status: 'complete',
    reason: base.additionalService ? 'Additional service outside Schedule A incentive hours.' : null, intervals: counted, loggedIntervals: actual ? [[login, logout]] : [], outsideIntervals: outside, breakIntervals: clippedBreaks,
    ...creditedHours(base, counted), loggedHours: actual ? round((logout - login) / HOUR) : null, outsideHours: round(duration(outside) / HOUR), breakHours: round(duration(clippedBreaks) / HOUR) };
}

// Schedule A III limits attainment to the elected incentive periods. Keep
// nonqualifying service measurable without using it to fill a shortfall.
function creditedHours(row, intervals) {
  const hours = round(duration(intervals) / HOUR);
  return row.additionalService ? { hours: 0, additionalHours: hours } : { hours };
}

// Both the attendance total and the holiday target are stored to six
// decimals. Divide their integer units so 4.05 / 4.5 reaches exactly 90%.
export function tuiAttainment(hours, target) {
  if (!Number.isFinite(hours) || hours < 0 || !Number.isFinite(target) || !(target > 0)) return null;
  const denominator = Math.round(target * 1e6);
  return Math.min(1, denominator && round(target) === target && round(hours) === hours
    ? Math.round(hours * 1e6) / denominator : hours / target);
}

export function summarizeTui(rows) {
  // Union per operator prevents duplicate duties or overlapping source rows
  // from giving the same operator multiple hours for one clock interval.
  const groups = new Map();
  for (const row of rows.filter((row) => row.status === 'complete')) groups.set(row.operatorId, [...(groups.get(row.operatorId) || []), row]);
  let core = 0, additional = 0, logged = 0, outside = 0, breaks = 0;
  for (const group of groups.values()) {
    const counted = mergeIntervals(group.flatMap((row) => row.intervals));
    const coreIntervals = mergeIntervals(group.filter(row => !row.additionalService).flatMap(row => row.intervals));
    core += duration(coreIntervals);
    additional += duration(subtract(group.filter(row => row.additionalService).flatMap(row => row.intervals), coreIntervals));
    logged += duration(group.flatMap((row) => row.loggedIntervals));
    outside += duration(subtract(group.flatMap((row) => row.outsideIntervals), counted));
    breaks += duration(subtract(group.flatMap((row) => row.breakIntervals), counted));
  }
  const missing = rows.filter((row) => row.status === 'missing').length;
  const available = rows.some((row) => row.status !== 'missing');
  const incompleteAdditional = rows.filter(row => row.additionalService && row.additionalHours === null).length;
  return { hours: available ? round(core / HOUR) : null, loggedHours: available ? round(logged / HOUR) : null,
    coreHours: available ? round(core / HOUR) : null, additionalHours: available ? round(additional / HOUR) : null,
    outsideHours: available ? round(outside / HOUR) : null, breakHours: available ? round(breaks / HOUR) : null,
    ...(incompleteAdditional ? { incompleteAdditional } : {}),
    records: rows.length, missingRecords: missing, excludedRecords: rows.filter((row) => row.status === 'excluded').length,
    complete: rows.length > 0 && missing === 0,
    basis: 'Only verified attendance within both the scheduled duty and the applicable incentive window counts. Reported breaks and extra duties are excluded.' };
}

export function buildTuiRows(facts, zone) {
  const credited = new Map();
  // Credit overlapping core work first; an additional duty cannot consume the
  // same interval and incorrectly inflate the additional-service balance.
  return facts.map(fact => dutyTui(fact, zone)).sort((a, b) => Number(!!a.additionalService) - Number(!!b.additionalService) || a.date.localeCompare(b.date) || String(a.factId).localeCompare(String(b.factId))).map((row) => {
    if (row.status !== 'complete') return row;
    const prior = credited.get(row.operatorId) || [];
    const intervals = subtract(row.intervals, prior);
    credited.set(row.operatorId, mergeIntervals([...prior, ...row.intervals]));
    return { ...row, intervals, ...creditedHours(row, intervals), overlappingHoursRemoved: round((duration(row.intervals) - duration(intervals)) / HOUR) };
  });
}
