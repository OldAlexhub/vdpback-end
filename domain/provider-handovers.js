import { STANDARD_SERVICE_CODES } from './workspace-scope.js';
import { randomUUID } from 'node:crypto';
import { activeProviderEngine, effectiveRevision, revisionTimeline, sameScope } from './calculation-revisions.js';
import { agreementForSchedule } from './calculation-engine.js';
import { currentCalendarDate } from './pay-cycles.js';

// Candidates come from the full warehouse history, never a client-supplied
// owner or the selected reporting range. Only project-owned terms are copied.
export function providerHandoverRevisions({ library, revisions, division, handovers = [], now }) {
  // The IO and provider forms can have different guarantees and eligibility.
  if (STANDARD_SERVICE_CODES.includes(division.code)) return [];
  const additions = [], today = currentCalendarDate(now);
  const byProvider = new Map();
  for (const handover of handovers) {
    const list = byProvider.get(handover.providerId) || [];
    list.push(handover); byProvider.set(handover.providerId, list);
  }
  for (const candidates of byProvider.values()) {
    if (new Set(candidates.map(row => `${row.operatorId}:${row.effectiveFrom}`)).size !== 1) continue;
    const handover = candidates[0], { providerId, operatorId, effectiveFrom } = handover;
    if (![providerId, operatorId].every(value => typeof value === 'string' && /^[a-f\d]{24}$/.test(value))
      || typeof effectiveFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) || effectiveFrom > today
      || !Number.isFinite(Date.parse(effectiveFrom)) || new Date(effectiveFrom).toISOString().slice(0, 10) !== effectiveFrom) continue;
    if (handover.ownershipEvidence?.publishedExceptions?.length) continue;
    const companyTerms = revisions.filter(row => row.kind !== 'contract_hours' && row.divisionId === division.id && sameScope(row, providerId));
    const companySchedule = activeProviderEngine(revisions, division.id, providerId, effectiveFrom);
    const approvedProof = handover.ownershipEvidence?.providerScheduleHash;
    // A reviewed company's own signed rates win. Its existing service terms
    // also win, including future versions. A general roster match alone cannot
    // extend an agreement when the provider already has profile settings.
    const agreementOnly = companySchedule && approvedProof
      && companySchedule.terms.notes?.includes(`Source PDF SHA-256: ${approvedProof}`)
      && companyTerms.every(row => row.kind === 'schedules');
    if (companyTerms.length && !agreementOnly) continue;
    const source = activeProviderEngine(revisions, division.id, null, effectiveFrom, operatorId);
    const document = source && library.schedules.find(row => row.id === source.documentId && row.divisionCodes.includes(division.code));
    if (!document || document.effectiveFrom && document.effectiveFrom > effectiveFrom) continue;
    const agreements = library.agreements.filter(row => (!row.divisionCodes || row.divisionCodes.includes(division.code))
      && (!row.effectiveFrom || row.effectiveFrom <= effectiveFrom));
    let agreement;
    try {
      agreement = agreementForSchedule(source.terms, agreements);
      if (agreementOnly && agreementForSchedule(companySchedule.terms, agreements).id !== agreement.id) continue;
    } catch { continue; }
    const service = effectiveRevision(revisionTimeline(agreement, 'agreements', revisions, division.id, null, operatorId), effectiveFrom);
    const carry = original => ({
      id: randomUUID(), number: 1, divisionId: division.id, providerId, kind: original.kind,
      documentId: original.documentId, effectiveFrom, terms: structuredClone(original.terms), correctionOf: null,
      reason: `Carried forward from ${handover.operatorName || 'the owner'}'s independent-operator terms when provider operations began on ${effectiveFrom}.`,
      createdAt: now.toISOString(), createdBy: { id: 'provider-handover', name: 'Automatic provider setup' },
      handover: { operatorId, operatorName: handover.operatorName || '', effectiveFrom,
        sourceProviderIds: [...(handover.sourceProviderIds || [])], sourceRevisionId: original.id, rule: 'sole_operator_new_provider' },
    });
    if (!agreementOnly) additions.push(carry(source));
    // A shared default is not an entered individual agreement. Keep that gap
    // visible when no dated service terms exist for the independent operator.
    if (service && service.id !== 'original') additions.push(carry(service));
  }
  return additions;
}

export async function reconcileProviderHandovers(database, division, directory, now) {
  if (directory?.providerHandovers?.length && database.applyProviderHandovers) {
    await database.applyProviderHandovers({ division, handovers: directory.providerHandovers, now });
  }
}
