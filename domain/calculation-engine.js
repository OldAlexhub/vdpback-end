import { isRetiredDivision, STANDARD_SERVICE_CODES } from './workspace-scope.js';
import { withLynxSchedules } from './division6.js';
import { readFile } from 'node:fs/promises';
import { effectiveRateAmendment } from './contract-hours-amendments.js';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import catalog from './calculation-catalog.json' with { type: 'json' };
import { currentCalendarDate } from './pay-cycles.js';
import { FUEL_BENCHMARKS } from './fuel-rules.js';
import { revisionTimeline, effectiveRevision, activeProviderEngine, createCalculationRevision, sameScope } from './calculation-revisions.js';
import { engineFields } from './engine-rules.js';
import { randomUUID } from 'node:crypto';
import { reviewedUberStandards } from './uber-contract-standards.js';

export function retainReviewedUberStandards(library) {
  let changed = false;
  const schedules = library.schedules.map((schedule) => {
    const standards = reviewedUberStandards(schedule.id);
    const bundled = catalog.schedules.find((row) => row.id === schedule.id);
    if (schedule.id === 'div13-provider' && bundled?.source.sha256 === schedule.source.sha256 &&
        JSON.stringify(schedule.rates) === JSON.stringify(bundled.rates)) {
      changed = true;
      return { ...schedule, rates: [...schedule.rates, { label: 'Core trip fare over 5 through 8 miles', amountCents: 2145, unit: 'trip', page: 2 }] };
    }
    if (schedule.uberStandards === undefined && standards && bundled?.source.sha256 === schedule.source.sha256) {
      changed = true; return { ...schedule, uberStandards: standards };
    }
    return schedule;
  });
  return withLynxSchedules(changed ? { ...library, schedules } : library);
}
export function initialCalculationLibrary() { return retainReviewedUberStandards(structuredClone(catalog)); }

export function validateCalculationLibrary(library) {
  if (library?.version !== 1 || !Array.isArray(library.schedules) || !Array.isArray(library.agreements)) throw new Error('The calculation library is invalid. Existing records were retained.');
  const ids = new Set();
  for (const document of [...library.schedules, ...library.agreements]) {
    if (!document || !/^[a-z0-9-]+$/.test(document.id) || ids.has(document.id) || !['tui', 'non_tui'].includes(document.tuiMode) || (document.source ? !/^[a-f0-9]{64}$/.test(document.source.sha256) : document.origin !== 'project')) throw new Error('Invalid calculation engine.');
    ids.add(document.id);
  }
  for (const mode of ['tui', 'non_tui']) if (library.agreements.filter((item) => item.tuiMode === mode && item.origin !== 'project').length !== 1) throw new Error('Each agreement type must have one shared default.');
  for (const schedule of library.schedules) {
    if (!Array.isArray(schedule.divisionCodes) || !schedule.divisionCodes.length || !Array.isArray(schedule.rates) || schedule.rates.some((rate) => rate.amountCents !== null && (!Number.isSafeInteger(rate.amountCents) || rate.amountCents < 0))) throw new Error('Invalid Schedule A configuration.');
  }
}

export function agreementForSchedule(schedule, agreements) {
  if (!['tui', 'non_tui'].includes(schedule?.tuiMode)) throw new Error('Schedule A must specify its TUI terms.');
  const matches = agreements.filter((agreement) => agreement.tuiMode === schedule.tuiMode && (schedule.agreementId ? agreement.id === schedule.agreementId : agreement.origin !== 'project'));
  if (matches.length !== 1) throw new Error('A matching service agreement is required.');
  return matches[0];
}

export function calculationEngineView(library, division, { revisions = [], on = currentCalendarDate(new Date()), today = currentCalendarDate(new Date()), providerId = null, operatorId = null } = {}) {
  validateCalculationLibrary(library);
  const amendment = division.code === 'DIV_13' && providerId && !operatorId
    ? effectiveRateAmendment(revisions, division.id, providerId, on) : null;
  const withRevision = (item, kind) => {
    const defaults = revisionTimeline(item, kind, revisions, division.id);
    const history = providerId || operatorId ? revisionTimeline(item, kind, revisions, division.id, providerId, operatorId) : defaults;
    const candidate = effectiveRevision(history, on);
    const inherited = !!(providerId || operatorId) && (!candidate || candidate.id === 'original');
    const selectedRevision = inherited ? effectiveRevision(defaults, on) : candidate;
    if (!selectedRevision) return null;
    const stream = revisions.filter((row) => row.divisionId === division.id && sameScope(row, providerId, operatorId) && ((providerId || operatorId) && kind === 'schedules' ? row.kind === kind : row.documentId === item.id));
    const applied = kind === 'schedules' && amendment?.rateSchedule.scheduleRevisionId === selectedRevision.id ? amendment : null;
    const value = { ...item, ...selectedRevision.terms, ...(applied ? { rates: applied.rateSchedule.rates, tui: applied.rateSchedule.tui, rateAmendmentId: applied.id } : {}) };
    return { ...value, ...(kind === 'schedules' ? engineFields(value) : {}), history, selectedRevision, inherited,
      latestRevisionId: stream.at(-1)?.id || null };
  };
  const retired = isRetiredDivision(division.code);
  const schedules = retired ? [] : library.schedules.filter((schedule) => schedule.divisionCodes.includes(division.code)).map((item) => withRevision(item, 'schedules')).filter(Boolean);
  const agreements = retired ? [] : library.agreements.filter(item => (division.code !== 'DIV_6' || item.tuiMode === 'non_tui' ||
    schedules.some(s => s.tuiMode === 'tui')) && (!item.divisionCodes || item.divisionCodes.includes(division.code))).map((item) => withRevision(item, 'agreements')).filter(Boolean);
  const base = `/api/staff/divisions/${encodeURIComponent(division.id)}/calculation-engine/documents/`;
  const document = (source, id) => source && division.code !== 'DIV_6' ? { filename: source.filename, pages: source.pages, startPage: source.startPage, url: base + encodeURIComponent(id) } : null;
  return {
    divisionId: division.id,
    fuelBenchmarks: FUEL_BENCHMARKS.map(({ id, label }) => ({ id, label })),
    on, today, providerId, ...(operatorId ? { operatorId } : {}), activeEngineId: activeProviderEngine(revisions, division.id, providerId, on, operatorId)?.documentId || null,
    schedules: schedules.map((schedule) => ({ id: schedule.id, name: schedule.name, tuiMode: schedule.tuiMode, paymentBasis: schedule.paymentBasis,
      documentYear: schedule.documentYear, status: schedule.status, rates: schedule.rates, notes: schedule.notes, reviewNotes: schedule.reviewNotes,
      ...(schedule.rateAmendmentId ? {rateAmendmentId: schedule.rateAmendmentId} : {}),
      rules: schedule.rules, fuel: schedule.fuel, tui: schedule.tui, contractCore: schedule.contractCore, inherited: schedule.inherited, contractReference: schedule.contractReference || '',
      agreementId: agreementForSchedule(schedule, agreements).id, source: document(schedule.source, schedule.id),
      history: schedule.history, selectedRevision: schedule.selectedRevision, latestRevisionId: schedule.latestRevisionId,
      uberStandards: schedule.uberStandards || null,
      missingRateCount: schedule.rates.filter((rate) => rate.amountCents === null).length,
    })),
    agreements: agreements.map((agreement) => ({ id: agreement.id, name: agreement.name, tuiMode: agreement.tuiMode, notes: agreement.notes,
      inherited: agreement.inherited, contractReference: agreement.contractReference || '',
      history: agreement.history, selectedRevision: agreement.selectedRevision, latestRevisionId: agreement.latestRevisionId,
      documentYear: agreement.documentYear, status: agreement.status, source: document(agreement.source, agreement.id),
      scheduleIds: schedules.filter((schedule) => agreementForSchedule(schedule, agreements).id === agreement.id).map((schedule) => schedule.id),
    })),
    ...(STANDARD_SERVICE_CODES.includes(division.code) ? { references: [
      { id: 'fuel-policy', name: 'Fuel passthrough policy', source: document({ filename: 'MASTER Fuel Passthrough Policy.pdf', pages: 1, startPage: 1 }, 'fuel-policy') },
    ] } : {}),
    paymentsEnabled: false,
  };
}

// Resolve only the reviewed, bundled documents. No request-derived file paths.
// Validate the stored catalog identity before rendering the digital edition.
export async function readCalculationDocument(library, division, documentId) {
  const view = calculationEngineView(library, division);
  if (![...view.schedules, ...view.agreements, ...(view.references || [])].some((item) => item.id === documentId)) return null;
  if (division.code === 'DIV_6') return null;
  const stored = [...library.schedules, ...library.agreements].find((item) => item.id === documentId);
  const bundled = [...catalog.schedules, ...catalog.agreements].find((item) => item.id === documentId);
  if (documentId !== 'fuel-policy' && !stored.source) return null;
  if (documentId !== 'fuel-policy' && (!bundled || stored.source.file !== bundled.source.file || stored.source.sha256 !== bundled.source.sha256)) throw new Error('The source document needs review.');
  if (STANDARD_SERVICE_CODES.includes(division.code) || division.code === 'DIV_13') {
    const { referenceForm } = await import('../contracting/digitalForms.js');
    const template = referenceForm(division.code, documentId);
    if (template) {
      const { renderForm } = await import('../contracting/formLayout.js');
      return Buffer.from(await (await renderForm(template)).save());
    }
  }
  const content = await readFile(fileURLToPath(new URL(`../../Documents/${bundled.source.file}`, import.meta.url)));
  if (createHash('sha256').update(content).digest('hex') !== stored.source.sha256) throw new Error('The source document has changed.');
  return content;
}

export function createEngine({ library, division, input, actor, now }) {
  const id = `engine-${randomUUID()}`;
  const model = input?.model || 'review', unit = model === 'distance' ? 'trip' : model === 'review' ? 'hour' : model;
  const rates = [{ label: 'Core rate', role: 'core', amount: '', unit },
    ...(model === 'distance' ? [{ label: 'Middle-band fare', role: 'middle_band', amount: '', unit: 'trip' }, { label: 'Excess-mile rate', role: 'excess_mile', amount: '', unit: 'mile' }] : []),
    ...(input?.tuiMode === 'tui' ? [{ label: 'TUI top-up rate', role: 'incentive', amount: '', unit }] : [])];
  const seed = { id, origin: 'project', source: null, divisionCodes: [division.code], name: input?.name, tuiMode: input?.tuiMode,
    documentYear: null, status: 'draft', notes: [], reviewNotes: [], paymentBasis: model, rates: [] };
  const revision = createCalculationRevision({ library: { ...library, schedules: [...library.schedules, seed] }, revisions: [], division, documentId: id, actor, now,
    input: { expectedRevisionId: null, effectiveFrom: input?.effectiveFrom, reason: 'Create engine', terms: { name: input?.name, tuiMode: input?.tuiMode, notes: '', paymentBasis: model, rates, rules: { model, baseMiles: 5, flatMiles: 8 } } } });
  return { ...seed, ...revision.terms, effectiveFrom: revision.effectiveFrom, createdAt: revision.createdAt, createdBy: revision.createdBy };
}

export function createAgreement({ library, division, input, actor, now }) {
  const seed = { id: `agreement-${randomUUID()}`, origin: 'project', source: null, divisionCodes: [division.code], name: input?.name, tuiMode: input?.tuiMode, notes: [], status: 'draft' };
  const version = createCalculationRevision({ library: { ...library, agreements: [...library.agreements, seed] }, revisions: [], division, documentId: seed.id, actor, now,
    input: { expectedRevisionId: null, effectiveFrom: input?.effectiveFrom, reason: 'Create service agreement', terms: { name: input?.name, tuiMode: input?.tuiMode, notes: input?.notes || '' } } });
  return { ...seed, ...version.terms, effectiveFrom: version.effectiveFrom, createdAt: version.createdAt, createdBy: version.createdBy };
}
