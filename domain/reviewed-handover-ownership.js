import reviews from './reviewed-div13-handovers.json' with { type: 'json' };
import { hasOperations, isIndependentGroup } from './payees.js';

const id = value => value == null ? null : String(value._id || value);
const dutyKey = row => JSON.stringify([row.date, row.dutyId, row.runCutId, row.routeId, row.operatorId]);

// The reviewed dates and duty IDs preserve ownership from before Compass
// refreshed the provider labels. Current metrics and explicit corrections win.
export function reconcileReviewedOwnership({ division, period, providers, operators, facts, scheduledDuties }, reviewed = reviews) {
  if (division.code !== 'DIV_13') return { facts, scheduledDuties, reviewedHandovers: [] };
  const reviewedHandovers = [], corrected = new Map();
  for (const review of reviewed) {
    const { divisionId, operatorId, sourceProviderId, providerId, runCutId, routeId,
      independentFrom, lastIndependentDate, effectiveFrom } = review;
    if (divisionId !== id(division) || period.to < independentFrom) continue;
    if (!operators.some(row => id(row) === operatorId && id(row.division) === divisionId)) continue;
    const group = providers.find(row => id(row) === sourceProviderId), provider = providers.find(row => id(row) === providerId);
    if (!group || !provider || !isIndependentGroup(group.name, division.code) || isIndependentGroup(provider.name, division.code)) continue;
    const scoped = facts.filter(row => row.operatorId === operatorId && row.date >= independentFrom && hasOperations(row));
    const exact = row => row.dutyId && row.runCutId === runCutId && row.routeId === routeId;
    const matchesBoundary = (date, dutyId, owners) => date < period.from || date > period.to
      || scoped.some(row => row.date === date && row.dutyId === dutyId && exact(row) && owners.includes(row.providerId));
    if (!matchesBoundary(lastIndependentDate, review.lastIndependentDutyId, [sourceProviderId, providerId])
      || !matchesBoundary(effectiveFrom, review.firstProviderDutyId, [providerId])) continue;
    if (facts.some(row => row.providerId === providerId && row.operatorId !== operatorId && hasOperations(row))
      || scoped.some(row => row.date < effectiveFrom && row.providerId === providerId
        && (!exact(row) || row.assignmentOverridden || row.date > lastIndependentDate))) continue;
    const evidence = { ...review, source: 'reviewed_dated_warehouse_handover' };
    for (const row of facts) {
      if (row.operatorId !== operatorId || row.providerId !== providerId || row.assignmentOverridden
        || row.date < independentFrom || row.date > lastIndependentDate || !exact(row)) continue;
      corrected.set(dutyKey(row), evidence);
    }
    reviewedHandovers.push(evidence);
  }
  const applyOwner = row => {
    const evidence = corrected.get(dutyKey(row));
    return evidence && row.providerId === evidence.providerId && !row.assignmentOverridden && !row.conflict
      ? { ...row, providerId: evidence.sourceProviderId, publishedProviderId: row.providerId, reviewedOwnership: evidence } : row;
  };
  if (!corrected.size) return { facts, scheduledDuties, reviewedHandovers };
  return { facts: facts.map(applyOwner), reviewedHandovers, scheduledDuties: scheduledDuties.map(row => {
    const next = applyOwner(row);
    return next === row ? row : { ...next, providerIds: [next.providerId] };
  }) };
}
