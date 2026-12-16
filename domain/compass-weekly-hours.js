import { scheduledInstant } from './tui-hours.js';
import { plusDays } from './statement-inputs.js';
import { sourceHash, encodeSourceValue } from '../db/source-codec.js';
import { isIndependentGroup } from './payees.js';

export const COMPASS_HOURS_POLICY = 'monday_master_route_windows_v1';
const id = value => value == null ? null : String(value._id || value);
const weekdays = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const round = value => Math.round(value * 1e6) / 1e6;
const effectiveTime = row => row.effectiveAt || row.recordedAt ? +new Date(row.effectiveAt || row.recordedAt) : NaN;

// Contract targets come from the effective master, including unworked routes.
// Never backdate today's master, apply utilization ratios, or allocate a
// provider's total to each independent operator.
export function weeklyCompassHours(inputs, division, payee, from, to = plusDays(from, 6), operatorAliases = {}) {
  const base = { source: 'compass_master', policy: COMPASS_HOURS_POLICY, hours: null, historical: false,
    basis: 'Compass dated master scheduled route-window hours', from, to, days: [], masterRevisions: [] };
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
  const days = [], evidence = new Map();
  for (let date = from; date <= to; date = plusDays(date, 1)) {
    evidence.set(revisionKey, { id: revisionKey, sequence: revision.sequence, effectiveAt: revision.effectiveAt || revision.recordedAt,
      recordedAt: revision.recordedAt, assignmentHash: signature });
    const weekday = weekdays[new Date(date + 'T12:00:00Z').getUTCDay()], selected = new Map();
    for (const assignment of revision.assignments) {
      if (!(assignment.daysOfWeek || []).includes(weekday) || assignment.routeActive === false || assignment.routeType === 'standby') continue;
      const overrides = (assignment.weekdayOverrides || []).filter(row => row.day === weekday);
      const override = overrides[0], value = (field, selected = override) => selected?.fields?.includes(field) || selected?.fields?.includes(field.replace(/Id$/, '')) ? selected[field] : assignment[field];
      const operator = selected => { const sourceId = id(value('operatorId', selected)); return operatorAliases[sourceId] || sourceId; };
      const owned = selected => payee.type === 'provider' ? id(value('providerId', selected)) === payee.id
        : operator(selected) === payee.id && (payee.sourceProviderIds || []).includes(id(value('providerId', selected)));
      if (!(overrides.length ? overrides : [undefined]).some(owned)) continue;
      if (overrides.length > 1) return pending(`Conflicting Compass weekday overrides cover ${date}.`);
      if (['off', 'inactive', 'removed', 'retired'].includes(value('status'))) continue;
      const providerId = id(value('providerId')), operatorId = operator(override);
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
      const row = { assignmentId, routeId: id(assignment.routeId), providerId, operatorId, startTime, endTime, scheduledHours: round((end - start) / 3600000) };
      if (selected.has(assignmentId) && encodeSourceValue(selected.get(assignmentId)) !== encodeSourceValue(row)) return pending(`Conflicting copies of a Compass assignment cover ${date}.`);
      selected.set(assignmentId, row);
    }
    const routes = [...selected.values()];
    days.push({ date, scheduledHours: round(routes.reduce((sum, row) => sum + row.scheduledHours, 0)), routes, masterRevisionId: revisionKey });
  }
  const hours = round(days.reduce((sum, row) => sum + row.scheduledHours, 0));
  return { ...base, hours: hours > 0 ? hours : null, historical: hours > 0, timezone, cutoffAt: new Date(cutoff).toISOString(), days, masterRevisions: [...evidence.values()],
    reason: hours > 0 ? null : 'No dated Compass master route windows establish a target for this payee and week.' };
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
    revisions: assignment.masterRevisions, days: assignment.days };
}
