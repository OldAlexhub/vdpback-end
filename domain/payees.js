import publishedReviews from './reviewed-div6-handovers.json' with { type:'json' };

// These warehouse providers are grouping records, not consolidated payees.
// Match the division number as a token: Big Star 1 must not match Division 13.
export function isIndependentGroup(name, divisionCode) {
  const division = String(divisionCode || '').match(/\d+/)?.[0];
  const match = String(name || '').trim().match(/^big\s*star[\s_-]*(?:(?:division|div)[\s_-]*)?0*(\d+)(?=$|[\s_-]|u\b)/i);
  return !!division && !!match && Number(match[1]) === Number(division);
}
// Shared onboarding and VDP identity policy. Calculation methods stay division-specific.
export const supportsHandover = division => ['DIV_6','DIV_13'].includes(division?.code);
export const hasOperations = (fact) => !!fact.hasTripData || fact.completedTrips > 0 || fact.revenueHours > 0 || fact.serviceHours > 0 || fact.uber?.totalSupplyHours > 0;
export const payeeKey = (payee) => `${payee.type}:${payee.id}`;
export function payeeOwnsFact(payee, fact) {
  return payee.type === 'operator' ? fact.operatorId === payee.id && payee.sourceProviderIds.includes(fact.providerId) : fact.providerId === payee.id;
}

export function providerHandovers(snapshot) {
  const groups = new Set(snapshot.providers.filter(row => isIndependentGroup(row.name, snapshot.division.code)).map(row => row.id));
  const handovers = [];
  for (const provider of snapshot.providers.filter(row => !groups.has(row.id))) {
    const activity = snapshot.facts.filter(fact => fact.providerId === provider.id);
    let first = activity.filter(hasOperations).map(fact => fact.date).sort()[0];
    if (!first || activity.some(fact => !fact.operatorId || fact.date < first)) continue;
    const operators = new Set([...activity.map(fact => fact.operatorId),
      ...snapshot.operators.filter(row => row.providerId === provider.id).map(row => row.id)]);
    if (operators.size !== 1) continue;
    const operatorId = [...operators][0], operator = snapshot.operators.find(row => row.id === operatorId);
    if (!operator || operator.providerId !== provider.id) continue;
    // A reviewed master change can establish the boundary despite specific
    // earlier published company duties. Those duties retain their owners.
    const review = publishedReviews.find(row => row.divisionId === String(snapshot.division.id || snapshot.division._id)
      && row.operatorId === operatorId && row.providerId === provider.id && groups.has(row.sourceProviderId));
    if (review) {
      const exact = fact => fact.operatorId === operatorId && fact.routeId === review.routeId
        && fact.runCutId === review.runCutId && !fact.assignmentOverridden && hasOperations(fact);
      const boundary = (date, duty, owner) => snapshot.facts.some(fact => exact(fact) && fact.date === date
        && fact.dutyId === duty && fact.providerId === owner);
      if (!boundary(review.lastIndependentDate, review.lastIndependentDutyId, review.sourceProviderId)
        || !boundary(review.firstProviderDate, review.firstProviderDutyId, provider.id)
        || activity.some(fact => fact.date < review.effectiveFrom && hasOperations(fact)
          && (!exact(fact) || !review.publishedExceptions.some(row => row.date === fact.date && row.dutyId === fact.dutyId)))) continue;
      first = review.effectiveFrom;
    }
    const prior = snapshot.facts.filter(fact => fact.operatorId === operatorId && fact.date < first && hasOperations(fact));
    const last = prior.map(fact => fact.date).sort().at(-1);
    if (!last || prior.filter(fact => fact.date === last).some(fact => !groups.has(fact.providerId))) continue;
    // A same-day/overlapping group assignment does not establish a clean
    // change date. A later move elsewhere also must not infer this handover.
    if (snapshot.facts.some(fact => fact.operatorId === operatorId && fact.date >= first && fact.providerId !== provider.id && hasOperations(fact))) continue;
    if (review && last !== review.lastIndependentDate) continue;
    const ownershipEvidence = review ? { ...review, source:'reviewed_master_change_keep_published' } : snapshot.reviewedHandovers?.find(row => row.providerId === provider.id && row.operatorId === operatorId
      && row.effectiveFrom === first && row.lastIndependentDate === last);
    handovers.push({ providerId: provider.id, operatorId, operatorName: operator.name, effectiveFrom: first,
      ...(ownershipEvidence ? { ownershipEvidence } : {}),
      lastIndependentDate: last, sourceProviderIds: [...new Set(prior.filter(fact => groups.has(fact.providerId)).map(fact => fact.providerId))].sort() });
  }
  return handovers;
}
export function payeeDirectory(snapshot) {
  const groups = new Set(snapshot.providers.filter((row) => isIndependentGroup(row.name, snapshot.division.code)).map((row) => row.id));
  const providers = snapshot.providers.map((row) => ({ ...row, payoutMode: groups.has(row.id) ? 'individual_operators' : 'provider',
    hasOperations: snapshot.facts.some((fact) => fact.providerId === row.id && hasOperations(fact)) }));
  const operators = snapshot.operators.map((row) => {
    const sourceProviderIds = [...new Set([...(groups.has(row.providerId) ? [row.providerId] : []), ...snapshot.facts.filter((fact) => fact.operatorId === row.id && groups.has(fact.providerId)).map((fact) => fact.providerId)])].sort();
    return { ...row, independentPayee: sourceProviderIds.length > 0, currentIndependent: groups.has(row.providerId), sourceProviderIds,
      hasIndependentOperations: snapshot.facts.some((fact) => fact.operatorId === row.id && groups.has(fact.providerId) && hasOperations(fact)) };
  });
  const payees = [
    ...providers.filter((row) => row.payoutMode === 'provider').map((row) => ({ type: 'provider', id: row.id, name: row.name, hasTripData: row.hasTripData, hasOperations: row.hasOperations })),
    ...operators.filter((row) => row.independentPayee).map((row) => ({ type: 'operator', id: row.id, name: row.name, sourceProviderIds: row.sourceProviderIds,
      hasOperations: row.hasIndependentOperations, hasTripData: snapshot.facts.some((fact) => fact.operatorId === row.id && groups.has(fact.providerId) && (fact.hasTripData || fact.completedTrips > 0)) })),
  ].map((row) => ({ ...row, key: payeeKey(row) })).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }) || a.key.localeCompare(b.key));
  return { ...snapshot, providers, operators, payees, providerHandovers: providerHandovers({ ...snapshot, providers, operators }) };
}

export function directoryPayees(directory, division) {
  // Production directories include dated payees; this fallback supports older
  // adapters without inventing historical operator ownership.
  return directory.payees || (directory.providers || []).filter((row) => !isIndependentGroup(row.name, division.code)).map((row) => ({ ...row, type: 'provider', key: `provider:${row.id}`, hasOperations: row.hasOperations ?? row.hasTripData }));
}

// Display the evidenced transition without merging typed accounting streams or
// moving any trip, financial entry or contract target across its service date.
export function statementPayeeTransition(directory, payee) {
  const candidates = (directory.providerHandovers || []).filter(row => payee.type === 'operator'
    ? row.operatorId === payee.id : row.providerId === payee.id);
  if (candidates.length !== 1) return null;
  const row = candidates[0], provider = directory.providers?.find(item => item.id === row.providerId);
  if (!provider?.name || !row.operatorName || !row.effectiveFrom) return null;
  return { operatorId: row.operatorId, operatorName: row.operatorName, providerId: row.providerId, providerName: provider.name,
    effectiveFrom: row.effectiveFrom, lastIndependentDate: row.lastIndependentDate || null, rule: 'sole_operator_new_provider',
    ...(row.ownershipEvidence ? { ownershipEvidence: row.ownershipEvidence } : {}) };
}

// A matched operator can identify a draft in search before its dated handover
// is reconciled. The link has no effect on calculation or recipient scope.
export function statementRelatedOperator(statement) {
  if (statement.division.code !== 'DIV_13' || statement.payeeTransition || statement.payee?.type !== 'provider') return null;
  const candidates = new Map();
  for (const week of statement.weekly || []) {
    const operator = week.commitment?.compassComparison?.relatedOperator;
    if (operator?.id && operator.name) candidates.set(operator.id, { id: operator.id, name: operator.name });
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}
