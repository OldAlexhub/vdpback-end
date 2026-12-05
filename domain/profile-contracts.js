import { activeProviderEngine, effectiveRevision, revisionTimeline } from './calculation-revisions.js';
import { engineFields } from './engine-rules.js';
import { tuiActive } from './tui-settings.js';
import { directoryPayees, isIndependentGroup } from './payees.js';

export function contractStatus(library, revisions, division, owner, on) {
  if (!owner.hasOperations) return { code: 'not_required', attention: false, message: 'No operations yet; contract setup is not required.', owner };
  const providerId = owner.type === 'provider' ? owner.id : null, operatorId = owner.type === 'operator' ? owner.id : null;
  const version = activeProviderEngine(revisions, division.id, providerId, on, operatorId);
  if (!version) return { code: 'schedule_a_needed', attention: true, message: 'Schedule A data needed', owner };
  const fields = engineFields({ id: version.documentId, ...version.terms });
  const activeTui = tuiActive({ ...version.terms, tui: fields.tui });
  const required = fields.rates.filter((rate) => rate.role !== 'reference' && (rate.role !== 'incentive' || (activeTui && fields.tui.method === 'rate')));
  const missingTier = activeTui && fields.tui.method === 'distance_bands' && fields.tui.tiers.some((row) => ['baseCents', 'middleCents', 'mileCents'].some((key) => !Number.isSafeInteger(row[key])));
  if (fields.rules.model === 'review' || !required.length || missingTier || required.some((rate) => !Number.isSafeInteger(rate.amountCents))) return { code: 'rates_needed', attention: true, message: 'Schedule A rates need completion', owner, engineId: version.documentId };
  const agreement = library.agreements.find((row) => row.tuiMode === version.terms.tuiMode && (version.terms.agreementId ? row.id === version.terms.agreementId : row.origin !== 'project'));
  const terms = agreement && effectiveRevision(revisionTimeline(agreement, 'agreements', revisions, division.id, providerId, operatorId), on);
  if (!terms || terms.id === 'original') return { code: 'agreement_needed', attention: true, message: 'Service agreement data needed', owner, engineId: version.documentId };
  if (activeTui && division.type !== 'uber' && division.serviceType !== 'uber' && !version.terms.uberStandards && fields.rules.model !== 'online hour'
    && (!(fields.contractCore.weeklyHours > 0) || !fields.contractCore.timezone || !fields.contractCore.routes.length)) {
    return { code: 'contract_core_needed', attention: true, message: 'Schedule A core hours and route windows needed', owner, engineId: version.documentId };
  }
  return { code: 'configured', attention: false, message: 'Contract settings entered', owner, engineId: version.documentId };
}

export function profileOwners(directory, division, kind, id) {
  const payees = directoryPayees(directory, division);
  if (kind === 'providers') {
    const provider = directory.providers.find((row) => row.id === id);
    if (!provider) return null;
    return { profile: { id, name: provider.name }, group: isIndependentGroup(provider.name, division.code), owners: payees.filter((row) => row.type === 'provider' && row.id === id) };
  }
  const operator = directory.operators?.find((row) => row.id === id);
  if (!operator) return null;
  const individual = payees.find((row) => row.type === 'operator' && row.id === id);
  const provider = payees.find((row) => row.type === 'provider' && row.id === operator.providerId);
  return { profile: { id, name: operator.name }, group: false, owners: operator.currentIndependent ? [individual].filter(Boolean) : [provider, individual].filter(Boolean) };
}

export function profileStatus(directory, library, revisions, division, kind, id, on) {
  const context = profileOwners(directory, division, kind, id);
  if (!context) return null;
  if (context.group) return { code: 'individual_operators', attention: false, message: 'Operators receive individual statements' };
  if (!context.owners.length) return { code: 'unassigned', attention: false, message: 'Provider assignment needed' };
  return contractStatus(library, revisions, division, context.owners[0], on);
}
