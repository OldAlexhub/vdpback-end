import { scheduledInstant } from './tui-hours.js';
import { plusDays } from './statement-inputs.js';
import { sourceHash, encodeSourceValue } from '../db/source-codec.js';
import { isIndependentGroup } from './payees.js';

export const COMPASS_HOURS_POLICY = 'monday_master_route_windows_after_lunch_v2';
const id = value => value == null ? null : String(value._id || value);
const weekdays = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const round = value => Math.round(value * 1e6) / 1e6;
const effectiveTime = row => row.effectiveAt || row.recordedAt ? +new Date(row.effectiveAt || row.recordedAt) : NaN;

// Compass publishes a change history, including break-only changes. The latest
// effective event at the local cutoff already contains the full weekly total.
export function publishedProviderHours(history, providerId, cutoff) {
  if (!history?.entries || !(Date.parse(history.availableSince) <= cutoff)) return null;
  const events = history.entries.filter(row => row.providerId === providerId && Date.parse(row.effectiveAt) <= cutoff)
    .sort((a, b) => Date.parse(b.effectiveAt) - Date.parse(a.effectiveAt) || Date.parse(b.changedAt) - Date.parse(a.changedAt));
  const latest = events[0];
  if (!latest || !Number.isFinite(latest.weeklyContractedHours) || events.some(row => row.effectiveAt === latest.effectiveAt
    && row.changedAt === latest.changedAt && row.weeklyContractedHours !== latest.weeklyContractedHours)) return null;
  return { ...latest };
}

function routeBreak(changes, routeId, monday, standard) {
  const rows = (changes || []).filter(change => id(change.route) === routeId && change.breakMinutes !== undefined && change.effectiveDate <= monday)
    .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate));
  const latest = rows[0];
  if (!latest) return standard;
  if (rows.some(row => row.effectiveDate === latest.effectiveDate && row.breakMinutes !== latest.breakMinutes)) return null;
  if (latest.breakMinutes === null) return standard;
  return Number.isFinite(latest.breakMinutes) && latest.breakMinutes >= 0
    ? { routeId, effectiveFrom: latest.effectiveDate, minutes: latest.breakMinutes, paidBreakMinutes: latest.paidBreakMinutes ?? null } : null;
}

function mondayBreakRule(thresholds, monday) {
  // Compass threshold history stores effective service dates at UTC midnight.
  const cutoff = Date.parse(monday + 'T00:00:00Z');
  const eligible = (thresholds || []).filter(row => row.effectiveDate)
    .map(row => ({ row, time: +new Date(row.effectiveDate) }))
    .filter(({ time }) => Number.isFinite(time) && time <= cutoff)
    .sort((a, b) => b.time - a.time || (id(a.row._id) || '').localeCompare(id(b.row._id) || ''));
  const selected = eligible[0];
  if (!selected) return { reason: `No dated Compass lunch rule covers the Monday cutoff ${monday}.` };
  const minutes = selected.row.breakMinutes;
  if (!Number.isFinite(minutes) || minutes < 0) return { reason: `The dated Compass lunch duration is invalid for ${monday}.` };
  if (eligible.some(({ row, time }) => time === selected.time && row.breakMinutes !== minutes)) {
    return { reason: `Conflicting Compass lunch rules cover the Monday cutoff ${monday}.` };
  }
  return { id: id(selected.row._id), effectiveFrom: new Date(selected.time).toISOString().slice(0, 10), minutes };
}

// The dated assignment and lunch policy stay fixed for the whole service week.
// Only each payee's own windows contribute, including scheduled unworked routes.
export function weeklyCompassHours(inputs, division, payee, from, to = plusDays(from, 6), operatorAliases = {}, standbyOnly = false) {
  const published = payee.type === 'provider' && division.code === 'DIV_13';
  const base = { source: 'compass_master', policy: COMPASS_HOURS_POLICY, hours: null, historical: false,
    basis: 'Compass dated master route-window hours after scheduled lunch', from, to, days: [], masterRevisions: [] };
  if (published) Object.assign(base, { policy: 'compass_provider_assignment_history_v1', basis: 'Compass Provider Assignments at the Monday cutoff' });
  const pending = reason => ({ ...base, reason });
  if (division.type === 'uber' || !['provider', 'operator'].includes(payee.type)) return pending('The Compass route-window target does not apply to this payee.');
  const timezone = inputs?.master?.division?.timezone || division.timezone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); } catch { return pending('The master schedule timezone is invalid.'); }
  if (!timezone || !inputs?.revisions?.length) return pending('Dated Compass master run-cut history is unavailable for this week.');
  if (new Date(from + 'T12:00:00Z').getUTCDay() !== 1) return pending('The Compass contracted-hours target requires a Monday-based service week.');
  const cutoff = scheduledInstant(from, '00:00', timezone);
  if (cutoff === null) return pending('The Monday cutoff cannot be resolved in the division timezone.');
  const candidates = inputs.revisions.filter(row => Number.isFinite(effectiveTime(row)) && effectiveTime(row) <= cutoff)
    .sort((a, b) => effectiveTime(b) - effectiveTime(a) || b.sequence - a.sequence);
  const revision = candidates[0];
  if (!revision || revision.ownershipVersion !== 1 || !Array.isArray(revision.assignments)) return pending(`No complete dated Compass master ownership snapshot covers the Monday cutoff ${from}.`);
  const revisionKey = id(revision._id) || String(revision.sequence), signature = sourceHash(encodeSourceValue(revision.assignments));
  if (candidates.some(row => row !== revision && +new Date(row.effectiveAt || row.recordedAt) === +new Date(revision.effectiveAt || revision.recordedAt)
    && row.sequence === revision.sequence && sourceHash(encodeSourceValue(row.assignments)) !== signature)) return pending(`Conflicting Compass master snapshots cover the Monday cutoff ${from}.`);
  const breakRule = published || standbyOnly ? null : mondayBreakRule(inputs.master?.thresholds, from);
  if (breakRule?.reason) return pending(breakRule.reason);
  const providerHours = published && publishedProviderHours(inputs.master?.providerHours, payee.id, cutoff);
  const days = [], evidence = new Map();
  for (let date = from; date <= to; date = plusDays(date, 1)) {
    evidence.set(revisionKey, { id: revisionKey, sequence: revision.sequence, effectiveAt: revision.effectiveAt || revision.recordedAt,
      recordedAt: revision.recordedAt, assignmentHash: signature });
    const weekday = weekdays[new Date(date + 'T12:00:00Z').getUTCDay()], selected = new Map();
    for (const assignment of revision.assignments) {
      if (!(assignment.daysOfWeek || []).includes(weekday) || assignment.routeActive === false || (assignment.routeType === 'standby') !== standbyOnly) continue;
      const overrides = (assignment.weekdayOverrides || []).filter(row => row.day === weekday);
      const override = overrides[0], value = (field, selected = override) => selected?.fields?.includes(field) || selected?.fields?.includes(field.replace(/Id$/, '')) ? selected[field] : assignment[field];
      const operator = selected => { const sourceId = id(value('operatorId', selected)); return operatorAliases[sourceId] || sourceId; };
      const owned = selected => payee.type === 'provider' ? id(value('providerId', selected)) === payee.id
        : operator(selected) === payee.id && (payee.sourceProviderIds || []).includes(id(value('providerId', selected)));
      if (!(overrides.length ? overrides : [undefined]).some(owned)) continue;
      if (overrides.length > 1) return pending(`Conflicting Compass weekday overrides cover ${date}.`);
      if (['off', 'inactive', 'removed', 'retired'].includes(value('status'))) continue;
      const providerId = id(value('providerId')), operatorId = operator(override);
      if (standbyOnly && !operatorId) return pending('Standby assignment has no canonical operator.');
      if (value('providerOwnershipEstablished') !== true) return pending(`Compass has not confirmed the contracted provider ownership for ${date}.`);
      const times = (assignment.weekdayTimes || []).filter(row => row.day === weekday);
      if (times.length > 1) return pending(`Conflicting Compass route windows cover ${date}.`);
      const clock = field => override?.fields?.includes(field) ? override[field] : times[0]?.[field] || assignment[field];
      const startTime = clock('startTime'), endTime = clock('endTime');
      if (![startTime, endTime].every(value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || '')) || startTime === endTime) return pending(`A Compass contracted route window is missing or invalid on ${date}.`);
      const start = scheduledInstant(date, startTime, timezone), end = scheduledInstant(endTime < startTime ? plusDays(date, 1) : date, endTime, timezone);
      if (start === null || end === null || end <= start) return pending(`The Compass route window is ambiguous on ${date}.`);
      const assignmentId = id(assignment.assignmentId);
      if (!assignmentId) return pending(`A Compass master assignment has no canonical identity on ${date}.`);
      const scheduledHours = (end - start) / 3600000;
      const row = { assignmentId, routeId: id(assignment.routeId), ...(assignment.route ? { route: String(assignment.route) } : {}), providerId, operatorId, startTime, endTime,
        scheduledHours: round(scheduledHours) };
      // Independent operators have no individual provider total in Compass.
      // Use only their dated duties and the deductions on those exact routes.
      if (standbyOnly) row.hoursAfterLunch = row.scheduledHours;
      else if (!published) {
        const rule = routeBreak(inputs.master?.division?.thresholds?.routeBreakChanges, row.routeId, from, breakRule);
        if (!rule) return pending('Compass has conflicting or invalid break settings for this route.');
        if (rule !== breakRule) row.breakRule = rule;
        row.hoursAfterLunch = Math.round(Math.max(0, scheduledHours - rule.minutes / 60) * 100) / 100;
      }
      if (selected.has(assignmentId) && encodeSourceValue(selected.get(assignmentId)) !== encodeSourceValue(row)) return pending(`Conflicting copies of a Compass assignment cover ${date}.`);
      selected.set(assignmentId, row);
    }
    const routes = [...selected.values()];
    // Holiday weighting still uses each day's share of the scheduled windows.
    days.push({ date, scheduledHours: round(routes.reduce((sum, row) => sum + row.scheduledHours, 0)),
      ...(!published ? { hoursAfterLunch: round(routes.reduce((sum, row) => sum + row.hoursAfterLunch, 0)) } : {}), routes, masterRevisionId: revisionKey });
  }
  const hasSchedule = days.some(day => day.routes.length);
  if (published && (!inputs.master?.providerHours || hasSchedule && !providerHours)) {
    return { ...pending('Compass Provider Assignments has no verified weekly total for this Monday.'), providerHoursUnavailable: true };
  }
  if (published && !hasSchedule && providerHours?.weeklyContractedHours > 0) return pending('Compass provider hours and dated route ownership disagree.');
  const hours = !hasSchedule ? null : published ? providerHours.weeklyContractedHours : round(days.reduce((sum, row) => sum + row.hoursAfterLunch, 0));
  return { ...base, hours, historical: hasSchedule, timezone, cutoffAt: new Date(cutoff).toISOString(),
    ...(breakRule ? { breakRule } : {}), ...(providerHours ? { providerHours } : {}), days, masterRevisions: [...evidence.values()],
    ...(!hasSchedule && payee.type === 'provider' ? { awaitingAssignment: true } : {}),
    reason: hasSchedule ? null : 'No dated Compass master route windows establish a target for this payee and week.' };
}

// Performance and master ownership can disagree during an independent-to-
// company change. Compare the exact operator's assignments as evidence only.
export function relatedIndependentHours(inputs, snapshot, payee, from, to) {
  if (snapshot.division.code !== 'DIV_13' || payee.type !== 'provider') return null;
  const aliases = snapshot.operatorAliases || {};
  const observed = new Set(snapshot.facts.filter(row => row.providerId === payee.id && row.date >= from && row.date <= to
    && (row.completedTrips > 0 || row.revenueHours > 0 || row.serviceHours > 0)).map(row => aliases[row.operatorId] || row.operatorId));
  if (observed.size !== 1 || observed.has(null) || observed.has(undefined)) return null;
  const operator = snapshot.operators.find(row => observed.has(row.id));
  if (!operator) return null;
  const groups = new Map(snapshot.providers.filter(row => isIndependentGroup(row.name, snapshot.division.code)).map(row => [row.id, row.name]));
  if (!groups.size) return null;
  const assignment = weeklyCompassHours(inputs, snapshot.division, { id: operator.id, type: 'operator', sourceProviderIds: snapshot.providers.map(row => row.id) }, from, to, aliases);
  const owners = [...new Set(assignment.days.flatMap(day => day.routes.map(route => route.providerId)))];
  if (!Number.isFinite(assignment.hours) || !owners.length || owners.some(id => !groups.has(id))) return null;
  return { id: operator.id, name: operator.name, hours: assignment.hours, providers: owners.map(id => groups.get(id)),
    revisions: assignment.masterRevisions, breakRule: assignment.breakRule, days: assignment.days };
}
