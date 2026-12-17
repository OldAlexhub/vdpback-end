import { randomUUID } from 'node:crypto';
import { activeProviderEngine, RevisionError, validateTermsDate } from './calculation-revisions.js';
import { validateCore } from './contract-core.js';
import { division13WeekTarget } from './division13-contract-hours.js';

export const CONTRACT_HOURS_POLICY = 'provider_hours_amendment_v1';
export const contractHoursHistory = (revisions, divisionId, providerId) => revisions.filter(row =>
  row.kind === 'contract_hours' && row.divisionId === divisionId && row.providerId === providerId && !row.operatorId);

function latest(rows, on) {
  return rows.reduce((best, row) => row.effectiveFrom <= on && (!best || row.effectiveFrom >= best.effectiveFrom) ? row : best, null);
}

// Older compact references only carry identity and effective date. Only an
// explicit routes-only change may be skipped when checking the hours stream.
const changesHours = row => !row.routeSchedule || Object.hasOwn(row, 'weeklyHours');
export function effectiveHoursAmendment(revisions, divisionId, providerId, monday) {
  return latest(contractHoursHistory(revisions, divisionId, providerId).filter(changesHours), monday);
}

// Route windows belong to one dated Schedule A. An hours-only correction does
// not erase them, and a subsequent Schedule A supplies its own windows.
export function effectiveRouteAmendment(revisions, divisionId, providerId, on) {
  const own = contractHoursHistory(revisions, divisionId, providerId).filter(row => row.routeSchedule);
  if (!own.length) return null;
  const schedule = activeProviderEngine(revisions, divisionId, providerId, on);
  return schedule && latest(own.filter(row => row.routeSchedule.scheduleRevisionId === schedule.id), on);
}

export function contractHoursView(revisions, divisionId, providerId, on) {
  const own = contractHoursHistory(revisions, divisionId, providerId);
  const hours = new Map(own.filter(changesHours).map(row => [row.effectiveFrom, row.id]));
  const dates = [...hours.keys()].sort();
  return { expectedRevisionId: own.at(-1)?.id || null,
    current: structuredClone(effectiveHoursAmendment(own, divisionId, providerId, on)),
    currentRoutes: structuredClone(effectiveRouteAmendment(revisions, divisionId, providerId, on)),
    history: own.map(row => {
      const next = dates.find(date => date > row.effectiveFrom);
      return { ...structuredClone(row), superseded: changesHours(row) && hours.get(row.effectiveFrom) !== row.id,
        effectiveThrough: next ? new Date(Date.parse(`${next}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) : null };
    }) };
}

function validateRouteSchedule(value, division, providerId, revisions, effectiveFrom) {
  if (division.code !== 'DIV_13' || !value || Object.keys(value).some(key => !['scheduleRevisionId', 'routes'].includes(key))
    || !Array.isArray(value.routes) || !value.routes.length || value.routes.some(row => !row || Object.keys(row).some(key => !['route', 'days', 'start', 'end'].includes(key)))) {
    throw new RevisionError('Enter the complete Division 13 route list with days, start and end times.');
  }
  const schedule = activeProviderEngine(revisions, division.id, providerId, effectiveFrom);
  if (!schedule || schedule.terms.tuiMode !== 'tui') throw new RevisionError('Select a Monday covered by this provider’s TUI Schedule A.');
  if (schedule.id !== value.scheduleRevisionId) throw new RevisionError('Schedule A changed. Reload the route windows for that Monday.', 409);
  const { routes, timezone } = validateCore({ routes: value.routes, timezone: division.timezone }, message => { throw new RevisionError(message); });
  return { scheduleRevisionId: schedule.id, timezone, routes };
}

// Append one audited change, without backdating rates or rewriting agreements.
export function createHoursAmendment({ revisions, division, providerId, input, actor, now }) {
  if ((division.serviceType || division.type) === 'uber') throw new RevisionError('Hours amendments are available for standard provider contracts only.');
  if (typeof providerId !== 'string' || !/^[a-f\d]{24}$/.test(providerId)) throw new RevisionError('Choose a valid provider.');
  if (!input || Object.keys(input).some(key => !['weeklyHours', 'effectiveFrom', 'reason', 'expectedRevisionId', 'routeSchedule'].includes(key))) throw new RevisionError('Enter only contracted hours or route windows, the effective Monday and a reason.');
  const own = contractHoursHistory(revisions, division.id, providerId);
  if (input.expectedRevisionId !== (own.at(-1)?.id || null)) throw new RevisionError('Someone saved a newer hours amendment. Refresh this profile before saving.', 409);
  const effectiveFrom = validateTermsDate(input.effectiveFrom);
  if (new Date(`${effectiveFrom}T00:00:00Z`).getUTCDay() !== 1) throw new RevisionError('Choose a Monday. The target stays fixed for the whole week.');
  const routeSchedule = Object.hasOwn(input, 'routeSchedule') ? validateRouteSchedule(input.routeSchedule, division, providerId, revisions, effectiveFrom) : null;
  const hours = input.weeklyHours;
  if (!(routeSchedule && hours === undefined) && (!Number.isFinite(hours) || hours < 0 || hours > 100000 || Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-7)) throw new RevisionError('Enter weekly hours from 0 to 100,000 with up to two decimal places.');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.trim().length > 500) throw new RevisionError('Enter a reason or reference using at most 500 characters.');
  return { id: randomUUID(), number: own.length + 1, kind: 'contract_hours', documentId: 'provider-contracted-hours',
    divisionId: division.id, providerId, effectiveFrom, reason: input.reason.trim(),
    ...(hours !== undefined ? { weeklyHours: hours, correctionOf: own.filter(row => row.effectiveFrom === effectiveFrom && Number.isFinite(row.weeklyHours)).at(-1)?.id || null } : {}),
    ...(routeSchedule ? { routeSchedule, routeCorrectionOf: own.filter(row => row.effectiveFrom === effectiveFrom && row.routeSchedule).at(-1)?.id || null } : {}),
    createdAt: now.toISOString(), createdBy: { id: actor.id, name: actor.displayName || actor.username } };
}

export function amendedWeeklyHours(amendment, baseline) {
  if (!amendment) return baseline;
  if (baseline?.source === 'compass_master') return division13WeekTarget({ compass: baseline, amendment });
  const comparison = { status: typeof baseline?.hours !== 'number' || baseline.checkIncomplete ? 'unavailable' : baseline.hours === amendment.weeklyHours ? 'matching' : 'different',
    hours: baseline?.hours ?? null, effectiveFrom: baseline?.effectiveFrom || baseline?.from || null };
  return { hours: amendment.weeklyHours, historical: true, source: 'contract_amendment', policy: CONTRACT_HOURS_POLICY,
    effectiveFrom: amendment.effectiveFrom, basis: 'Dated provider contracted-hours amendment', reason: null,
    amendment: structuredClone(amendment), orionComparison: comparison };
}

// Re-check under the project write lock, including weeks that previously used
// Orion. A new amendment invalidates earlier previews/reviews, not their records.
export function contractHoursAreCurrent(statement, revisions) {
  if (statement.recipientSections?.length) return statement.recipientSections.every(section => contractHoursAreCurrent(section, revisions));
  const payee = statement.payee || { type: 'provider', id: statement.provider.id };
  if (statement.division.serviceType === 'uber' || payee.type !== 'provider') return true;
  return (statement.weekly || []).every(week =>
    (effectiveHoursAmendment(revisions, statement.division.id, payee.id, week.from)?.id || null) === (week.commitment?.amendment?.id || null)
    && (effectiveRouteAmendment(revisions, statement.division.id, payee.id, week.from)?.id || null) === (week.commitment?.routeAmendmentId || null));
}
