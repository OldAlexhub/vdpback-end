import { randomUUID } from 'node:crypto';
import { RevisionError, validateTermsDate } from './calculation-revisions.js';

export const CONTRACT_HOURS_POLICY = 'provider_hours_amendment_v1';
export const contractHoursHistory = (revisions, divisionId, providerId) => revisions.filter(row =>
  row.kind === 'contract_hours' && row.divisionId === divisionId && row.providerId === providerId && !row.operatorId);

export function effectiveHoursAmendment(revisions, divisionId, providerId, monday) {
  return contractHoursHistory(revisions, divisionId, providerId).filter(row => row.effectiveFrom <= monday)
    .map((row, index) => ({ row, index })).sort((a, b) => b.row.effectiveFrom.localeCompare(a.row.effectiveFrom) || b.index - a.index)[0]?.row || null;
}

export function contractHoursView(revisions, divisionId, providerId, on) {
  const own = contractHoursHistory(revisions, divisionId, providerId);
  const latest = new Map(own.map(row => [row.effectiveFrom, row.id]));
  const dates = [...latest.keys()].sort();
  return { expectedRevisionId: own.at(-1)?.id || null,
    current: structuredClone(effectiveHoursAmendment(own, divisionId, providerId, on)),
    history: own.map(row => {
      const next = dates.find(date => date > row.effectiveFrom);
      return { ...structuredClone(row), superseded: latest.get(row.effectiveFrom) !== row.id,
        effectiveThrough: next ? new Date(Date.parse(`${next}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) : null };
    }) };
}

// A separate hours-only stream permits recording an earlier run-cut amendment
// without backdating rates, rewriting agreements or changing source records.
export function createHoursAmendment({ revisions, division, providerId, input, actor, now }) {
  if ((division.serviceType || division.type) === 'uber') throw new RevisionError('Hours amendments are available for standard provider contracts only.');
  if (typeof providerId !== 'string' || !/^[a-f\d]{24}$/.test(providerId)) throw new RevisionError('Choose a valid provider.');
  if (!input || Object.keys(input).some(key => !['weeklyHours', 'effectiveFrom', 'reason', 'expectedRevisionId'].includes(key))) throw new RevisionError('Enter only weekly hours, the effective Monday and a reason.');
  const own = contractHoursHistory(revisions, division.id, providerId);
  if (input.expectedRevisionId !== (own.at(-1)?.id || null)) throw new RevisionError('Someone saved a newer hours amendment. Refresh this profile before saving.', 409);
  const effectiveFrom = validateTermsDate(input.effectiveFrom);
  if (new Date(`${effectiveFrom}T00:00:00Z`).getUTCDay() !== 1) throw new RevisionError('Choose a Monday. The target stays fixed for the whole week.');
  const hours = input.weeklyHours;
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0 || hours > 100000 || Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-7) throw new RevisionError('Enter weekly hours from 0 to 100,000 with up to two decimal places.');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.trim().length > 500) throw new RevisionError('Enter a reason or reference using at most 500 characters.');
  return { id: randomUUID(), number: own.length + 1, kind: 'contract_hours', documentId: 'provider-contracted-hours',
    divisionId: division.id, providerId, effectiveFrom, weeklyHours: hours, reason: input.reason.trim(),
    correctionOf: own.filter(row => row.effectiveFrom === effectiveFrom).at(-1)?.id || null,
    createdAt: now.toISOString(), createdBy: { id: actor.id, name: actor.displayName || actor.username } };
}

export function amendedWeeklyHours(amendment, baseline) {
  if (!amendment) return baseline;
  const compass = baseline?.source === 'compass_master';
  const comparison = { status: typeof baseline?.hours !== 'number' || baseline.checkIncomplete || compass && !baseline.historical ? 'unavailable' : baseline.hours === amendment.weeklyHours ? 'matching' : 'different',
    hours: baseline?.hours ?? null, effectiveFrom: baseline?.effectiveFrom || baseline?.from || null,
    ...(compass ? { differenceHours: Number.isFinite(baseline?.hours) ? Math.round((amendment.weeklyHours - baseline.hours) * 1e6) / 1e6 : null,
      reason: baseline.reason || null, masterRevisions: baseline.masterRevisions || [] } : {}) };
  return { hours: amendment.weeklyHours, historical: true, source: 'contract_amendment', policy: CONTRACT_HOURS_POLICY,
    effectiveFrom: amendment.effectiveFrom, basis: 'Dated provider contracted-hours amendment', reason: null,
    amendment: structuredClone(amendment),
    ...(compass ? { compassComparison: comparison, days: baseline.days, masterRevisions: baseline.masterRevisions, timezone: baseline.timezone, cutoffAt: baseline.cutoffAt }
      : { orionComparison: comparison }) };
}

// Re-check under the project write lock, including weeks that previously used
// Orion. A new amendment invalidates earlier previews/reviews, not their records.
export function contractHoursAreCurrent(statement, revisions) {
  if (statement.recipientSections?.length) return statement.recipientSections.every(section => contractHoursAreCurrent(section, revisions));
  const payee = statement.payee || { type: 'provider', id: statement.provider.id };
  if (statement.division.serviceType === 'uber' || payee.type !== 'provider') return true;
  return (statement.weekly || []).every(week =>
    (effectiveHoursAmendment(revisions, statement.division.id, payee.id, week.from)?.id || null) === (week.commitment?.amendment?.id || null));
}
