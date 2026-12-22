import { reviewStandby, standbyCurrent } from '../domain/lynx-standby.js';
import { latestTickets, currentTickets, ticketRevision } from '../domain/returned-tickets.js';
import { checkAdjustmentHistory, manualLines, postAdjustment } from '../domain/statement-adjustments.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../auth/passwords.js';
import { isDeepStrictEqual } from 'node:util';
import { generatePayCycles, PAY_CYCLE_POLICY, currentCalendarDate } from '../domain/pay-cycles.js';
import { initialCalculationLibrary, validateCalculationLibrary, retainReviewedUberStandards, createEngine } from '../domain/calculation-engine.js';
import { createCalculationRevision, RevisionError } from '../domain/calculation-revisions.js';
import { createHoursAmendment, contractHoursAreCurrent } from '../domain/contract-hours-amendments.js';
import { StatementError } from '../domain/provider-statements.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { fuelSettings } from '../domain/fuel-rules.js';
import { accountStore } from '../auth/account-store.js';
import { ALL_PERMISSIONS } from '../auth/access.js';
import { reviewedCoreAdditions } from '../domain/reviewed-contract-core.js';
import { providerHandoverRevisions } from '../domain/provider-handovers.js';
import { assertNotFinalized, statementWorkflow } from './statement-workflow.js';
import { statementStream } from '../domain/statement-readiness.js';
import { invoiceStore } from './invoice-store.js';
import { statementTollEvidence } from '../domain/retained-tolls.js';
import { createHolidayCalculation, currentHolidayCalculation, holidaysAreCurrent } from '../domain/statement-holidays.js';
import { createStatementHoursCorrection, statementHoursAreCurrent } from '../domain/statement-hours-corrections.js';

import { openLocalProjectState } from './local-project-state.js';
import { openMongoFinanceModels } from './mongo-finance-models.js';

const defaultDataDirectory = fileURLToPath(new URL('../data/', import.meta.url));

// Both adapters share the existing domain rules. Only project-owned state is
// persisted here; the separate source-sync store also uses this project adapter.
export async function openProjectDatabase({ uri, dataDirectory = defaultDataDirectory, enabledDivisionCodes = null, ...config }) {
  const storage = uri === 'demo://compass-finance' ? await openLocalProjectState(dataDirectory) : await openMongoFinanceModels({ uri, ...config });
  return createProjectDatabase(storage, { enabledDivisionCodes });
}

export function createProjectDatabase(storage, { enabledDivisionCodes = null } = {}) {
  const read = (keys, scope, options) => storage.read(keys, scope, options);
  const updateData = (mutator, keys, scope) => storage.update(mutator, keys, scope);
  return {
    mode: storage.mode,
    storageLayout: storage.layout || (storage.mode === 'mongodb' ? 'legacy-json' : 'demo-file'),
    close: () => storage.close(),
    sessionStore: storage.sessionStore,
    sourceSyncStore: storage.sourceSyncStore,
    ...invoiceStore(read, updateData),
    ...accountStore(() => read(['users']), mutator => updateData(mutator, ['users', 'accountEvents'])),
    ...statementWorkflow((scope, options) => read(['statements', 'statementHeads', 'statementReviews', 'statementReviewInvalidations', 'statementReleases', 'statementRecalls', 'statementApprovals', 'statementQuestions', 'calculationRevisions', 'returnedTickets', 'standbyReviews', 'statementHolidayCalculations', 'statementHoursCorrections'], scope, options),
      (mutator, scope) => updateData(mutator, ['statements', 'statementHeads', 'statementReviews', 'statementReviewInvalidations', 'statementReleases', 'statementRecalls', 'statementApprovals', 'statementQuestions', 'calculationLibrary', 'calculationRevisions', 'returnedTickets', 'standbyReviews', 'statementHolidayCalculations', 'statementHoursCorrections'], scope),
      () => read(['statementReleases', 'statementRecalls', 'statementApprovals']), { enabledDivisionCodes }),
    async getSettings() { const data = await read(['settings']); return structuredClone(data.settings || null); },
    async initializeSettings(introVideo) {
      await updateData((current) => current.settings ? current : { ...current, settings: { version: 1, introVideo: { enabled: !!introVideo?.videoId || !!introVideo?.required, videoId: introVideo?.videoId || null, required: !!introVideo?.required } } }, ['settings']);
    },
    async saveSettings(settings, expectedVersion, actor, now) {
      let saved;
      await updateData((current) => {
        if ((current.settings?.version || 1) !== expectedVersion) throw new RevisionError('Settings changed. Refresh and try again.', 409);
        saved = { ...settings, version: (current.settings?.version || 1) + 1, updatedAt: now.toISOString(), updatedBy: actor.id };
        return { ...current, settings: saved };
      }, ['settings']); return structuredClone(saved);
    },
    async getContractingState() {
      const data = await read(['contractTemplates', 'contracts', 'calculationLibrary', 'calculationRevisions']);
      return structuredClone({ templates: data.contractTemplates || [], contracts: data.contracts || [], library: retainReviewedUberStandards(data.calculationLibrary || initialCalculationLibrary()), revisions: data.calculationRevisions || [] });
    },
    async applyProviderHandovers({ division, handovers, now }) {
      await updateData(current => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        const revisions = current.calculationRevisions || [];
        const additions = providerHandoverRevisions({ library, revisions, division, handovers, now });
        return additions.length ? { ...current, calculationLibrary: library, calculationRevisions: [...revisions, ...additions] } : current;
      }, ['calculationLibrary', 'calculationRevisions']);
    },
    async updateContracting(mutator) {
      let result;
      await updateData(async (current) => {
        const state = structuredClone({ templates: current.contractTemplates || [], contracts: current.contracts || [], library: retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary()), revisions: current.calculationRevisions || [] });
        result = await mutator(state);
        validateCalculationLibrary(state.library);
        return { ...current, contractTemplates: state.templates, contracts: state.contracts, calculationLibrary: state.library, calculationRevisions: state.revisions };
      }, ['contractTemplates', 'contracts', 'calculationLibrary', 'calculationRevisions']);
      return structuredClone(result);
    },
    async initializeFuelBenchmark(division, now = new Date()) {
      if (division?.code !== 'DIV_5' || currentCalendarDate(now) < '2026-12-04') return;
      await updateData((current) => {
        if ((current.fuelBenchmarkSetup || []).includes(division.id)) return current;
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        const revisions = [...(current.calculationRevisions || [])], today = currentCalendarDate(now);
        // User selected this benchmark on 2026-12-04. Install it once as dated
        // defaults; preserve historical terms, provider overrides and futures.
        const view = calculationEngineView(library, division, { revisions, on: today, today });
        for (const document of view.schedules.filter((row) => ['div5-final', 'div5-supplied'].includes(row.id))) {
          if (revisions.some((row) => row.divisionId === division.id && row.documentId === document.id && !row.providerId && row.terms.fuel)) continue;
          revisions.push(createCalculationRevision({ library, revisions, division, documentId: document.id, now,
            actor: { id: 'project-setup', displayName: 'Compass Finance setup' },
            input: { expectedRevisionId: document.latestRevisionId, effectiveFrom: today,
              reason: 'User selected EIA California regular gasoline, Monday observation for the service week.',
              terms: { ...document, notes: document.notes.join('\n'),
                rates: document.rates.map((rate) => ({ ...rate, amount: rate.amountCents === null ? '' : (rate.amountCents / 100).toFixed(2) })),
                fuel: { ...fuelSettings(document), benchmark: 'EMM_EPMR_PTE_SCA_DPG' } } } }));
        }
        return { ...current, calculationLibrary: library, calculationRevisions: revisions, fuelBenchmarkSetup: [...(current.fuelBenchmarkSetup || []), division.id] };
      }, ['calculationLibrary', 'calculationRevisions', 'fuelBenchmarkSetup']);
    },
    async initializeReviewedContractCore(division, now = new Date()) {
      let count = 0;
      await updateData(current => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        const revisions = current.calculationRevisions || [];
        const additions = reviewedCoreAdditions(library, revisions, division, now);
        count = additions.length;
        return count ? { ...current, calculationRevisions: [...revisions, ...additions] } : current;
      }, ['calculationLibrary', 'calculationRevisions']);
      return count;
    },
    async listStatements(divisionId, { cycleId, payeeId, payeeType } = {}) {
      const data = await read(['statements', 'statementReleases'], { divisionId, cycleId, payeeId, payeeType }, { summary: true });
      return (data.statements || []).filter((row) => row.division.id === divisionId && (!cycleId || row.cycle.id === cycleId)
        && (!payeeId || (row.payee?.id || row.provider.id) === payeeId && (row.payee?.type || 'provider') === (payeeType || 'provider'))).map((row) => ({
        id: row.id, version: row.version, provider: structuredClone(row.provider), ...(row.payee ? { payee: structuredClone(row.payee) } : {}), cycle: structuredClone(row.cycle),
        status: (data.statementReleases || []).some(release => release.statementId === row.id) ? 'released' : 'draft', createdAt: row.createdAt, updatedAt: row.updatedAt,
      })).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version);
    },
    async getStatement(divisionId, statementId) {
      const data = await read(['statements'], { ids: [statementId] });
      return structuredClone((data.statements || []).find((row) => row.id === statementId && row.division.id === divisionId) || null);
    },
    async readOrlandoFuel(from,to) {
      const rows = (await read(['orlandoFuel'])).orlandoFuel || [];
      return rows.filter(r => r.date >= from && r.date <= to).sort((a,b) => a.date.localeCompare(b.date));
    },
    async recordOrlandoFuel(observations) {
      await updateData(current => {
        const rows = new Map((current.orlandoFuel || []).map(row => [row.date,row]));
        let changed = false;
        for (const row of observations) {
          const old = rows.get(row.date);
          if (old && (old.published < row.published || old.published === row.published && old.price === row.price)) continue;
          rows.set(row.date,{ ...row, id:row.date });
          changed = true;
        }
        return changed ? { ...current, orlandoFuel:[...rows.values()] } : current;
      },['orlandoFuel']);
    },
    async getStandbyReviews(divisionId,cycleId) {
      return ((await read(['standbyReviews'])).standbyReviews || []).filter(r => r.divisionId === divisionId && r.cycleId === cycleId);
    },
    async saveStandby(divisionId,input,actor,now) {
      let saved;
      await updateData(current => {
        assertNotFinalized(current,current.statements?.find(row => row.id === input.statementId));
        saved = reviewStandby(current,divisionId,input,actor,now);
        return { ...current, standbyReviews:[...(current.standbyReviews || []),saved] };
      },['statements','statementHeads','statementReleases','statementRecalls','statementApprovals','standbyReviews'], { ids:[input.statementId] });
      return saved;
    },
    async getTickets(divisionId, cycleId) {
      return latestTickets((await read(['returnedTickets'])).returnedTickets, divisionId, cycleId);
    },
    async saveTickets(division, cycle, input, actor, now) {
      let saved;
      await updateData(current => {
        const rows = current.returnedTickets || [];
        const previous = latestTickets(rows, division.id, cycle.id);
        saved = ticketRevision(previous, division, cycle, input, actor, now);
        return saved === previous ? current : { ...current, returnedTickets: [...rows, saved] };
      }, ['returnedTickets']);
      return saved;
    },
    async getStatementHolidays(divisionId, cycleId) {
      const data = await read(['statementHolidayCalculations']);
      return structuredClone(currentHolidayCalculation(data.statementHolidayCalculations, divisionId, cycleId));
    },
    // Poll the applicable settings and delivery head without reading any draft bodies.
    async providerFinanceInputs(divisionId, providerId, cycleId) {
      const data = await read(['calculationLibrary', 'calculationRevisions', 'statementHolidayCalculations',
        'statementHoursCorrections', 'statementReleases', 'statementRecalls', ...(Array.isArray(cycleId) ? [] : ['statementAdjustments'])]);
      // Closure analytics span multiple cycles but never need a release body.
      const cycleIds = Array.isArray(cycleId) ? cycleId : [cycleId];
      const stream = Array.isArray(cycleId) ? null : [divisionId, 'provider', providerId, cycleId].join(':');
      const latest = stream && data.statementReleases?.filter(row => row.stream === stream).at(-1);
      const pushed = latest && latest.providerId === providerId && latest.divisionId === divisionId
        && !data.statementRecalls?.some(row => row.releaseId === latest.id);
      return {
        library: retainReviewedUberStandards(data.calculationLibrary || initialCalculationLibrary()),
        revisions: (data.calculationRevisions || []).filter(row => row.divisionId === divisionId && !row.operatorId
          && (!row.providerId || row.providerId === providerId)),
        ...(Array.isArray(cycleId) ? { holidays: cycleId.map(id =>
          currentHolidayCalculation(data.statementHolidayCalculations, divisionId, id)).filter(Boolean) }
          : { holiday: currentHolidayCalculation(data.statementHolidayCalculations, divisionId, cycleId) }),
        corrections: (data.statementHoursCorrections || []).filter(row => row.divisionId === divisionId
          && row.payeeType === 'provider' && row.payeeId === providerId && cycleIds.includes(row.cycleId)),
        manualAdjustments: manualLines((data.statementAdjustments || []).filter(row => row.divisionId === divisionId
          && row.payeeType === 'provider' && row.payeeId === providerId && row.cycleId === cycleId)),
        releaseId: pushed ? latest.id : null,
      };
    },
    async saveStatementHolidays(division, cycle, input, actor, now) {
      let saved;
      await updateData(current => {
        const rows = current.statementHolidayCalculations || [];
        saved = createHolidayCalculation(rows, division, cycle, input, actor, now);
        return !saved || rows.some(row => row.id === saved.id) ? current : { ...current, statementHolidayCalculations: [...rows, saved] };
      }, ['statementHolidayCalculations']);
      return structuredClone(saved);
    },
    async getStatementTollEvidence(divisionId, payee, period, vehicleIds = []) {
      const cycleId = `VDP-${period.from}`, vehicles = new Set(vehicleIds);
      // sourceProviderIds comes from the canonical independent-payee directory,
      // never from a request body. Old grouping statements can hold the only
      // surviving transaction evidence after the source history rolls forward.
      const recipients = [{ type: payee.type, id: payee.id }, ...(payee.type === 'operator' && vehicles.size
        ? [...new Set(payee.sourceProviderIds || [])].map(id => ({ type: 'provider', id })) : [])];
      const scopes = recipients.map(row => ({ divisionId, cycleId, payeeType: row.type, payeeId: row.id }));
      const data = await read(['statements', 'statementTollEvidence'], scopes.length === 1 ? scopes[0] : { any: scopes });
      const evidence = recipients.map((recipient, index) => {
        const key = [divisionId, recipient.type, recipient.id, cycleId].join(':');
        const rows = [{ tollEvidence: (data.statementTollEvidence || []).find(row => row.id === key)?.records || [] }, ...(data.statements || []).filter(row => row.division.id === divisionId && row.cycle.startDate === period.from
          && row.cycle.endDate === period.to && (row.payee?.type || 'provider') === recipient.type && (row.payee?.id || row.provider.id) === recipient.id)];
        const entries = statementTollEvidence(rows);
        if (!index) return entries;
        // Import transaction evidence only for vehicles observed for this
        // operator in the cycle. Dated ownership is checked again downstream;
        // provider totals and other operators' charges are never allocated.
        return entries.filter(row => [row.vehicleId, ...(row.candidateVehicleIds || [])].some(id => vehicles.has(id)));
      });
      // A later operator-specific correction/conflict must not be replaced by
      // a copy from the former consolidated grouping statement.
      return [...new Map([...evidence.slice(1).flat(), ...evidence[0]].map(row => [row.id, row])).values()];
    },
    async getStatementHoursCorrections(divisionId, cycleId) {
      const data = await read(['statementHoursCorrections']);
      return (data.statementHoursCorrections || []).filter(row => row.divisionId === divisionId && row.cycleId === cycleId);
    },
    async getStatementAdjustments(divisionId, cycleId) {
      const data = await read(['statementAdjustments']);
      return (data.statementAdjustments || []).filter(row => row.divisionId === divisionId && row.cycleId === cycleId);
    },
    async postStatementAdjustment(divisionId, input, actor, now = new Date()) {
      if (typeof input?.statementId !== 'string' || !input.statementId) throw new StatementError('Choose a draft.');
      let result;
      await updateData(current => {
        assertNotFinalized(current, current.statements?.find(row => row.id === input.statementId && row.division.id === divisionId));
        const next = postAdjustment(current, divisionId, input, actor, now);
        const saved = next.statements.find(row => row.id === input.statementId);
        result = { id:saved.id, contentHash:saved.contentHash, version:saved.version, amountCents:saved.calculation.knownSubtotalCents };
        return next;
      }, ['statements','statementHeads','statementReleases','statementRecalls','statementApprovals','statementReviews','statementReviewInvalidations','statementAdjustments'],
      { ids:[input.statementId] });
      return result;
    },
    async saveStatementHoursCorrection(divisionId, input, actor, now = new Date()) {
      let saved;
      await updateData(current => {
        assertNotFinalized(current, current.statements?.find(row => row.id === input?.statementId && row.division.id === divisionId));
        saved = createStatementHoursCorrection(input, current, divisionId, actor, now, (message, status = 400) => { throw new StatementError(message, status); });
        return { ...current, statementHoursCorrections: [...(current.statementHoursCorrections || []), saved] };
      }, ['statements', 'statementHeads', 'statementReleases', 'statementRecalls', 'statementApprovals', 'statementHoursCorrections'], { ids: [input?.statementId].filter(Boolean) });
      return structuredClone(saved);
    },
    async saveStatement(statement, actor, now = new Date()) {
      let saved;
      const scopes = (statement.recipientSections || [statement]).map(section => ({ divisionId: statement.division.id, cycleId: statement.cycle.id,
        payeeType: section.payee?.type || 'provider', payeeId: section.payee?.id || section.provider.id }));
      await updateData((current) => {
        assertNotFinalized(current, statement);
        checkAdjustmentHistory(statement, current.statementAdjustments);
        if (!contractHoursAreCurrent(statement, current.calculationRevisions || [])) throw new StatementError('Schedule A rates, route windows or contracted hours changed. Refresh the VDP before saving.', 409);
        if (!statementHoursAreCurrent(statement, current.statementHoursCorrections)) throw new StatementError('The draft’s hours correction changed. Refresh the VDP before saving.', 409);
        if (!standbyCurrent(statement,current.standbyReviews)) throw new StatementError('Standby eligibility changed. Recalculate this VDP.',409);
        if (!currentTickets(statement, current.returnedTickets)) throw new StatementError('Returned tickets changed. Recalculate this draft.',409);
        if (!holidaysAreCurrent(statement, current.statementHolidayCalculations)) throw new StatementError('Holiday dates changed. Recalculate the VDP before saving.', 409);
        const statements = current.statements || [];
        const stream = statements.filter((row) => row.division.id === statement.division.id && (row.payee?.type || 'provider') === (statement.payee?.type || 'provider') && (row.payee?.id || row.provider.id) === (statement.payee?.id || statement.provider.id) && row.cycle.id === statement.cycle.id);
        if (statement.financial?.status === 'unavailable' && stream.some(row => row.financial?.status === 'available')) throw new StatementError('Financial adjustments could not be verified. Please retry; the previous VDP is retained.', 503);
        const released = new Set((current.statementReleases || []).map(row => row.statementId));
        const drafts = stream.filter(row => !released.has(row.id));
        const joinedDrafts = statement.recipientSections ? statements.filter(row => !released.has(row.id)
          && row.division.id === statement.division.id && row.cycle.id === statement.cycle.id && statementStream(row) !== statementStream(statement)
          && statement.recipientSections.some(section => statementStream(section) === statementStream(row))) : [];
        if (statement.financial?.status === 'unavailable' && joinedDrafts.some(row => row.financial?.status === 'available')) throw new StatementError('Financial adjustments could not be verified. Please retry; the previous VDP is retained.', 503);
        const head = current.statementHeads?.find(row => row.stream === statementStream(statement));
        const draft = drafts.find(row => row.id === head?.statementId) || drafts.at(-1);
        const existing = stream.find(row => row.id === head?.statementId && row.contentHash === statement.contentHash)
          || (draft?.contentHash === statement.contentHash ? draft : null);
        const key = statementStream(statement), archive = current.statementTollEvidence || [];
        const evidence = statementTollEvidence([{ tollEvidence: archive.find(row => row.id === key)?.records || [] }, ...stream, ...joinedDrafts]);
        saved = existing || { ...structuredClone(statement), id: draft?.id || randomUUID(), version: Math.max(0, ...stream.map(row => row.version || 0)) + 1,
          createdAt: draft?.createdAt || now.toISOString(), createdBy: draft?.createdBy || { id: actor.id, name: actor.displayName || actor.username },
          updatedAt: now.toISOString(), updatedBy: { id: actor.id, name: actor.displayName || actor.username } };
        const heads = current.statementHeads || [];
        if (existing && !joinedDrafts.length && drafts.every(row => row.id === saved.id) && isDeepStrictEqual(existing, saved) && heads.some(row => row.stream === key && row.statementId === saved.id)) return current;
        const removed = new Set([...drafts, ...joinedDrafts].map(row => row.id));
        const joinedEvidence = joinedDrafts.map(row => ({ id: statementStream(row), records: statementTollEvidence([
          { tollEvidence: archive.find(item => item.id === statementStream(row))?.records || [] }, row]) }));
        const invalidations = (current.statementReviews || []).filter(row => removed.has(row.statementId)
          && (row.statementId !== saved.id || row.contentHash !== saved.contentHash)
          && !(current.statementReviewInvalidations || []).some(item => item.reviewId === row.id)).map(row => ({ reviewId: row.id, at: now.toISOString(), reason: 'Draft recalculated', contentHash: saved.contentHash }));
        return { ...current, statements: [...statements.filter(row => !removed.has(row.id) && row.id !== saved.id), saved],
          ...(evidence.length || joinedEvidence.length ? { statementTollEvidence: [...archive.filter(row => row.id !== key && !joinedEvidence.some(item => item.id === row.id)), ...joinedEvidence,
            ...(evidence.length ? [{ id: key, records: evidence }] : [])] } : {}),
          ...(invalidations.length ? { statementReviewInvalidations: [...(current.statementReviewInvalidations || []), ...invalidations] } : {}),
          statementHeads: [...heads.filter(row => row.stream !== key && !removed.has(row.statementId)), { stream: key, statementId: saved.id }] };
      }, ['statements', 'statementHeads', 'statementReleases', 'statementRecalls', 'statementApprovals', 'statementReviews', 'statementReviewInvalidations', 'statementTollEvidence', 'calculationRevisions', 'returnedTickets', 'standbyReviews', 'statementHolidayCalculations', 'statementHoursCorrections', 'statementAdjustments'], scopes.length === 1 ? scopes[0] : { any: scopes });
      return structuredClone(saved);
    },
    async getCalculationRevisions() {
      const data = await read(['calculationRevisions']);
      if (data.calculationRevisions !== undefined && !Array.isArray(data.calculationRevisions)) throw new Error('Invalid revision history.');
      return structuredClone(data.calculationRevisions || []);
    },
    async saveContractHoursAmendment({ division, providerId, input, actor, now }) {
      let saved;
      await updateData(current => {
        const revisions = current.calculationRevisions || [];
        if (!Array.isArray(revisions)) throw new Error('Invalid revision history.');
        saved = createHoursAmendment({ revisions, division, providerId, input, actor, now });
        return { ...current, calculationRevisions: [...revisions, saved] };
      }, ['calculationRevisions']);
      return structuredClone(saved);
    },
    async saveCalculationRevision({ division, documentId, input, actor, now }) {
      let saved;
      await updateData((current) => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        validateCalculationLibrary(library);
        const revisions = current.calculationRevisions || [];
        if (!Array.isArray(revisions)) throw new Error('Invalid revision history.');
        saved = createCalculationRevision({ library, revisions, division, documentId, input, actor, now });
        return { ...current, calculationLibrary: library, calculationRevisions: [...revisions, saved] };
      }, ['calculationLibrary', 'calculationRevisions']);
      return structuredClone(saved);
    },
    async createEngine({ division, input, actor, now }) {
      let engine;
      await updateData((current) => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        engine = createEngine({ library, division, input, actor, now });
        const next = { ...library, schedules: [...library.schedules, engine] };
        validateCalculationLibrary(next);
        return { ...current, calculationLibrary: next };
      }, ['calculationLibrary']);
      return structuredClone(engine);
    },
    async getCalculationLibrary() {
      const stored = (await read(['calculationLibrary'])).calculationLibrary;
      if (stored !== undefined) {
        validateCalculationLibrary(stored);
        if (retainReviewedUberStandards(stored) === stored) return structuredClone(stored);
      }
      await updateData((current) => {
        if (current.calculationLibrary !== undefined) {
          validateCalculationLibrary(current.calculationLibrary);
          const library = retainReviewedUberStandards(current.calculationLibrary);
          return library === current.calculationLibrary ? current : { ...current, calculationLibrary: library };
        }
        return { ...current, calculationLibrary: initialCalculationLibrary() };
      }, ['calculationLibrary']);
      return structuredClone((await read(['calculationLibrary'])).calculationLibrary);
    },
    async findUser(username, role) {
      const data = await read(['users']);
      const user = data.users.find((candidate) => candidate.username === username && candidate.role === role);
      return user ? { ...user } : null;
    },
    async seedStaff({ username, password }) {
      const normalizedUsername = (username || '').trim().toLowerCase();
      if (!normalizedUsername || !password) {
        throw new Error('Set ADMIN_USERNAME and ADMIN_PASSWORD (or the existing DEMO_STAFF settings) to initialize the staff account.');
      }
      const initialized = (await read(['users'])).users.find(user => user.username === normalizedUsername && user.role === 'staff');
      if (initialized?.owner) return;
      await updateData(async (current) => {
        const existing = current.users.find((user) => user.username === normalizedUsername && user.role === 'staff');
        if (existing) return existing.owner ? current : { ...current, users: current.users.map((user) => user.id === existing.id ? { ...user, owner: true, permissions: ALL_PERMISSIONS, divisionIds: null, active: true } : user) };
        const user = {
          id: randomUUID(),
          username: normalizedUsername,
          displayName: normalizedUsername === 'mohamedgad' ? 'Mohamed Gad' : normalizedUsername,
          role: 'staff',
          owner: true, permissions: ALL_PERMISSIONS, divisionIds: null, active: true, mustChangePassword: false, authVersion: 0,
          passwordHash: await hashPassword(password),
          createdAt: new Date().toISOString(),
        };
        return { ...current, users: [...current.users, user] };
      }, ['users']);
    },
    async getPayCycleSchedule(year) {
      const generated = generatePayCycles(year);
      const existing = await read(['payCyclePolicy', 'payCycles']);
      const byId = new Map((existing.payCycles || []).map(cycle => [cycle.id, cycle]));
      if (isDeepStrictEqual(existing.payCyclePolicy, PAY_CYCLE_POLICY) && byId.size === existing.payCycles?.length && generated.every(cycle => isDeepStrictEqual(byId.get(cycle.id), cycle))) return { year, policy: { ...PAY_CYCLE_POLICY }, cycles: generated };
      await updateData((current) => {
        if (current.payCyclePolicy && !isDeepStrictEqual(current.payCyclePolicy, PAY_CYCLE_POLICY)) {
          throw new Error('The stored payment calendar rule differs from the shared rule. Review it before changing payment dates.');
        }
        if (current.payCycles !== undefined && !Array.isArray(current.payCycles)) {
          throw new Error('The stored payment calendar is invalid. Existing data was not changed.');
        }
        const saved = current.payCycles || [];
        const byId = new Map(saved.map((cycle) => [cycle.id, cycle]));
        if (byId.size !== saved.length) throw new Error('The stored payment calendar contains duplicate cycles.');
        const additions = [];
        for (const cycle of generated) {
          const existing = byId.get(cycle.id);
          if (existing && !isDeepStrictEqual(existing, cycle)) {
            throw new Error('A stored payment cycle differs from the shared rule. Existing dates were not changed.');
          }
          if (!existing) additions.push(cycle);
        }
        if (!additions.length && current.payCyclePolicy) return current;
        return {
          ...current,
          payCyclePolicy: { ...PAY_CYCLE_POLICY },
          payCycles: [...saved, ...additions].sort((left, right) => left.startDate.localeCompare(right.startDate)),
        };
      }, ['payCycles', 'payCyclePolicy']);
      // One global set of stable cycle IDs serves every division. No copies or
      // per-division overrides are created when a new division appears.
      return { year, policy: { ...PAY_CYCLE_POLICY }, cycles: generated };
    },
  };
}
