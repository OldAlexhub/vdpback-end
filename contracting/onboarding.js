export function approvedForService(source) {
  return source?.roster?.linked === true && String(source.roster.status || '').trim().toUpperCase() === 'APPROVED FOR SERVICE';
}

// Signing readiness is separate from operating activity and entered settings.
// Existing operating payees are not required to sign again to populate Finance.
export function onboardingState(state, division, payee, source) {
  const contracts = state.contracts.filter(row => row.division.id === division.id && row.payee.type === payee.type && row.payee.id === payee.id);
  const latest = contracts.filter(row => row.status !== 'voided').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).at(0);
  if (latest) return { stage: latest.status === 'completed' && latest.profileSync?.status === 'needs_review' ? 'needs_review' : latest.status, contractId: latest.id };
  const entered = state.revisions.some(row => row.kind !== 'contract_hours' && row.divisionId === division.id && (payee.type === 'operator' ? row.operatorId === payee.id : row.providerId === payee.id && !row.operatorId));
  const status = source?.roster?.status || '';
  return { stage: !payee.hasOperations && !entered && approvedForService(source) ? 'ready_to_prepare' : 'profile_setup', sourceStatus: status || null };
}
