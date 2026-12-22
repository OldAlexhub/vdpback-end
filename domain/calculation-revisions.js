import { randomUUID } from 'node:crypto';
import { currentCalendarDate } from './pay-cycles.js';
import { reviewedUberStandards } from './uber-contract-standards.js';
import { engineFields, RATE_ROLES, validateEngineRules } from './engine-rules.js';
import { fuelSettings, validateFuel } from './fuel-rules.js';
import { validateTui } from './tui-settings.js';
import { validateCore } from './contract-core.js';

export class RevisionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function validateTermsDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '2026-01-01' || value > '2100-12-31' ||
      Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new RevisionError('Choose a valid date between 2026 and 2100.');
  }
  return value;
}

const dayBefore = (date) => new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const textField = (value, label, max, required = true) => {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) throw new RevisionError(`Enter ${label}${required ? '' : ' (or leave it blank)'} using at most ${max} characters.`);
  return value.trim();
};

export function documentTerms(document, kind) {
  const uberStandards = kind === 'schedules' ? structuredClone(document.uberStandards || reviewedUberStandards(document.id)) : null;
  return { name: document.name, tuiMode: document.tuiMode, notes: [...(document.notes || [])],
    ...(uberStandards ? { uberStandards } : {}),
    contractReference: document.contractReference || '',
    ...(kind === 'schedules' ? { paymentBasis: document.paymentBasis, ...(document.agreementId ? { agreementId: document.agreementId } : {}), ...engineFields(document) } : {}) };
}

// Only append snapshots. Effective end dates are derived, never written back
// into older records. Same-date corrections retain the superseded snapshot.
export const sameScope = (row, providerId = null, operatorId = null) => (row.providerId || null) === providerId && (row.operatorId || null) === operatorId;
export function revisionTimeline(document, kind, revisions, divisionId, providerId = null, operatorId = null) {
  const saved = revisions.filter((row) => row.divisionId === divisionId && row.documentId === document.id && sameScope(row, providerId, operatorId));
  const latestAtDate = new Map(saved.map((row) => [row.effectiveFrom, row]));
  const dates = [...latestAtDate.keys()].sort();
  return [{ id: 'original', number: 0, effectiveFrom: document.effectiveFrom || null, effectiveThrough: dates.length ? dayBefore(dates[0]) : null,
    superseded: false, terms: documentTerms(document, kind), reason: document.source ? 'Initial engine settings from reviewed references' : 'Initial engine settings', createdAt: null, createdBy: null },
  ...saved.map((row) => {
    const nextDate = dates.find((date) => date > row.effectiveFrom);
    return { ...structuredClone(row), effectiveThrough: nextDate ? dayBefore(nextDate) : null, superseded: latestAtDate.get(row.effectiveFrom).id !== row.id };
  })];
}

export function effectiveRevision(timeline, date) {
  return timeline.filter((row) => !row.superseded && (!row.effectiveFrom || row.effectiveFrom <= date))
    .map((row, index) => ({ row, index }))
    .sort((left, right) => (right.row.effectiveFrom || '').localeCompare(left.row.effectiveFrom || '') || right.index - left.index)[0]?.row;
}

export function createCalculationRevision({ library, revisions, division, documentId, input, actor, now }) {
  const schedule = library.schedules.find((row) => row.id === documentId && row.divisionCodes.includes(division.code));
  const document = schedule || library.agreements.find((row) => row.id === documentId && (!row.divisionCodes || row.divisionCodes.includes(division.code)));
  if (!document) throw new RevisionError('This document is not available in the selected division.', 404);
  const kind = schedule ? 'schedules' : 'agreements';
  const providerId = input?.providerId || null;
  const operatorId = input?.operatorId || null;
  if (operatorId !== null && (typeof operatorId !== 'string' || !/^[a-f\d]{24}$/.test(operatorId))) throw new RevisionError('Choose a valid operator.');
  if (providerId && operatorId) throw new RevisionError('Choose one contract owner.');
  if (providerId !== null && (typeof providerId !== 'string' || !/^[a-f\d]{24}$/.test(providerId))) throw new RevisionError('Choose a valid provider.');
  const own = revisions.filter((row) => row.divisionId === division.id && sameScope(row, providerId, operatorId) && ((providerId || operatorId) && schedule ? row.kind === 'schedules' : row.documentId === documentId));
  if (!input || input.expectedRevisionId !== (own.at(-1)?.id || null)) throw new RevisionError('Someone saved a newer version. Refresh the library and reopen the editor before saving.', 409);
  const effectiveFrom = validateTermsDate(input.effectiveFrom);
  if (effectiveFrom < currentCalendarDate(now)) throw new RevisionError('Past dates are protected. Choose today or a future date for this update.');
  if (document.effectiveFrom && effectiveFrom < document.effectiveFrom) throw new RevisionError('This engine is not available before its initial start date.');
  const reason = textField(input.reason, 'a short change note', 500);
  const source = input.terms;
  if (!source || typeof source !== 'object') throw new RevisionError('Enter the updated terms.');
  const terms = { name: textField(source.name, 'a name', 160), tuiMode: source.tuiMode,
    contractReference: textField(source.contractReference || '', 'a contract reference', 240, false),
    notes: textField(source.notes, 'terms or notes', 4000, false).split(/\r?\n/).map((line) => line.trim()).filter(Boolean) };
  if (!['tui', 'non_tui'].includes(terms.tuiMode) || (!schedule && terms.tuiMode !== document.tuiMode)) throw new RevisionError('Choose the matching TUI arrangement. Agreement types cannot be changed.');
  if (schedule) {
    terms.paymentBasis = textField(source.paymentBasis, 'a payment basis', 120);
    if (!Array.isArray(source.rates) || !source.rates.length || source.rates.length > 40) throw new RevisionError('Include between 1 and 40 rate lines.');
    terms.rates = source.rates.map((rate) => {
      if (!rate || typeof rate.amount !== 'string' || (rate.amount !== '' && !/^\d{1,6}(\.\d{1,2})?$/.test(rate.amount))) throw new RevisionError('Rates must be positive dollar amounts with up to two decimal places, zero, or blank for unknown.');
      const [whole, fraction = ''] = rate.amount.split('.');
      if (rate.role !== undefined && !RATE_ROLES.includes(rate.role)) throw new RevisionError('Choose a valid rate purpose.');
      return { label: textField(rate.label, 'a rate label', 160), unit: textField(rate.unit, 'a rate unit', 60), ...(rate.role ? { role: rate.role } : {}),
        amountCents: rate.amount === '' ? null : Number(whole) * 100 + Number(fraction.padEnd(2, '0')), page: null };
    });
    if (new Set(terms.rates.map((row) => row.label.toLowerCase())).size !== terms.rates.length) throw new RevisionError('Give each rate line a different label.');
    if (source.rules !== undefined) terms.rules = validateEngineRules(source.rules, terms.rates, (message) => { throw new RevisionError(message); });
    const priorVersion = effectiveRevision(revisionTimeline(document, kind, revisions, division.id, providerId, operatorId), effectiveFrom);
    const agreementId = source.agreementId || (priorVersion?.terms.tuiMode === terms.tuiMode ? priorVersion?.terms.agreementId : null);
    if (agreementId) {
      const agreement = library.agreements.find((row) => row.id === agreementId && row.tuiMode === terms.tuiMode && (!row.divisionCodes || row.divisionCodes.includes(division.code)) && (!row.effectiveFrom || row.effectiveFrom <= effectiveFrom));
      if (!agreement) throw new RevisionError('Choose an available service agreement with the same TUI arrangement.');
      terms.agreementId = agreement.id;
    }
    const priorFuel = ((providerId || operatorId) && priorVersion?.id === 'original' ? effectiveRevision(revisionTimeline(document, kind, revisions, division.id), effectiveFrom) : priorVersion)?.terms.fuel;
    terms.fuel = source.fuel === undefined ? structuredClone(priorFuel || fuelSettings(document)) : validateFuel(source.fuel, engineFields({ ...document, rates: terms.rates }).rates, (message) => { throw new RevisionError(message); });
    if (terms.fuel.mode === 'fixed' && documentId !== 'div6-fixed') throw new RevisionError('Fixed fuel requires the LYNX fixed fuel schedule.');
    if (['div6-sbp','div6-standby'].includes(documentId)) {
      if (terms.fuel.benchmark || terms.fuel.mode !== 'trip') throw new RevisionError('Use the Orlando per-trip benchmark for this schedule.');
      terms.fuel.locationRequirement = 'Orlando';
    }
    const priorTerms = ((providerId || operatorId) && priorVersion?.id === 'original' ? effectiveRevision(revisionTimeline(document, kind, revisions, division.id), effectiveFrom) : priorVersion)?.terms;
    const fields = engineFields({ ...document, ...terms });
    terms.contractCore = source.contractCore === undefined ? engineFields({ ...document, ...priorTerms }).contractCore
      : validateCore(source.contractCore, (message) => { throw new RevisionError(message); });
    terms.tui = source.tui === undefined ? engineFields({ ...document, ...priorTerms }).tui
      : validateTui(source.tui, fields.rules, fields.rates, (message) => { throw new RevisionError(message); });
    if (terms.rules && ((division.serviceType === 'uber' && terms.rules.model === 'hour') || (division.serviceType !== 'uber' && terms.rules.model === 'online hour'))) throw new RevisionError('Use online hours for Uber divisions and system utilization hours for standard divisions.');
    if (source.profileContract) {
      const prior = priorVersion?.id !== 'original' ? priorVersion : effectiveRevision(revisionTimeline(document, kind, revisions, division.id), effectiveFrom);
      const shape = (value) => { const fields = engineFields({ id: documentId, ...value }); return JSON.stringify({ tuiMode: value.tuiMode, rules: fields.rules, rates: fields.rates.map(({ role, unit, label }) => ({ role, unit, label })) }); };
      if (!prior || shape(terms) !== shape(prior.terms)) throw new RevisionError('Keep the selected Schedule A structure. Change its style in Calculation Engine, or choose another style for this profile.');
      const priorTui = engineFields({ ...document, ...prior.terms }).tui;
      if (terms.tui.method !== priorTui.method || JSON.stringify(terms.tui.tiers.map((row) => row.minPercent)) !== JSON.stringify(priorTui.tiers.map((row) => row.minPercent))) throw new RevisionError('Keep the TUI tier structure of the selected Schedule A. Edit the amounts or activate/deactivate TUI for this profile.');
    }
    if (reviewedUberStandards(documentId)) {
      const prior = effectiveRevision(revisionTimeline(document, kind, revisions, division.id), effectiveFrom).terms;
      if (source.uberStandards === undefined) terms.uberStandards = prior.uberStandards || reviewedUberStandards(documentId);
      else {
        if (!Array.isArray(source.uberStandards) || !source.uberStandards.length || source.uberStandards.length > 20) throw new RevisionError('Include between 1 and 20 Uber contract requirements.');
        terms.uberStandards = source.uberStandards.map((row) => ({ label: textField(row?.label, 'a requirement label', 120), requirement: textField(row?.requirement, 'a contract requirement', 1000), page: null }));
      }
    }
  }
  return { id: randomUUID(), number: own.length + 1, divisionId: division.id, documentId, kind, providerId, ...(operatorId ? { operatorId } : {}), effectiveFrom, terms, reason,
    correctionOf: own.filter((row) => row.effectiveFrom === effectiveFrom).at(-1)?.id || null,
    createdAt: now.toISOString(), createdBy: { id: actor.id, name: actor.displayName || actor.username } };
}

export function activeProviderEngine(revisions, divisionId, providerId, date, operatorId = null) {
  if (!providerId && !operatorId) return null;
  return revisions.filter((row) => row.divisionId === divisionId && sameScope(row, providerId, operatorId) && row.kind === 'schedules' && row.effectiveFrom <= date)
    .map((row, index) => ({ ...row, index })).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.index - a.index)[0] || null;
}
