import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../auth/passwords.js';
import { isDeepStrictEqual } from 'node:util';
import { generatePayCycles, PAY_CYCLE_POLICY, currentCalendarDate } from '../domain/pay-cycles.js';
import { initialCalculationLibrary, validateCalculationLibrary, retainReviewedUberStandards, createEngine } from '../domain/calculation-engine.js';
import { createCalculationRevision, RevisionError } from '../domain/calculation-revisions.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { fuelSettings } from '../domain/fuel-rules.js';
import { accountStore } from '../auth/account-store.js';
import { ALL_PERMISSIONS } from '../auth/access.js';
import { reviewedCoreAdditions } from '../domain/reviewed-contract-core.js';
import { providerHandoverRevisions } from '../domain/provider-handovers.js';
import { statementWorkflow } from './statement-workflow.js';
import { statementStream } from '../domain/statement-readiness.js';

const defaultDataDirectory = fileURLToPath(new URL('../data/', import.meta.url));

// This adapter is deliberately local-only. It never opens a MongoDB connection,
// never falls back to MONGO_URL_READ_ONLY, and rejects real connection strings.
// A live project database adapter will be added when live access is configured.
export async function openProjectDatabase({ uri, dataDirectory = defaultDataDirectory }) {
  if (uri !== 'demo://compass-finance') {
    throw new Error('For local development, set MONGO_URL_PROJECT_DATABASE=demo://compass-finance. Live database support is not enabled yet.');
  }

  await mkdir(dataDirectory, { recursive: true });
  const filename = path.join(dataDirectory, 'project-demo.json');
  let data;
  try {
    data = JSON.parse(await readFile(filename, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.users)) {
      throw new Error('Unsupported demo data format.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error('Cannot read the local demo database. Existing data was not changed.');
    }
    data = { version: 1, users: [] };
  }

  // Serialize writes so concurrent year requests cannot overwrite each other
  // or a newly seeded account. Commit the in-memory state only after rename.
  let writeQueue = Promise.resolve();
  function updateData(mutator) {
    const operation = writeQueue.then(async () => {
      const nextData = await mutator(data);
      if (nextData === data) return;
      const temporaryFile = `${filename}.${randomUUID()}.tmp`;
      await writeFile(temporaryFile, `${JSON.stringify(nextData, null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryFile, filename);
      data = nextData;
    });
    writeQueue = operation.catch(() => {});
    return operation;
  }

  return {
    mode: 'demo',
    ...accountStore(async () => { await writeQueue; return structuredClone(data); }, updateData),
    ...statementWorkflow(async () => { await writeQueue; return structuredClone(data); }, updateData),
    async getSettings() { await writeQueue; return structuredClone(data.settings || null); },
    async initializeSettings(introVideo) {
      await updateData((current) => current.settings ? current : { ...current, settings: { version: 1, introVideo: { enabled: !!introVideo?.videoId || !!introVideo?.required, videoId: introVideo?.videoId || null, required: !!introVideo?.required } } });
    },
    async saveSettings(settings, expectedVersion, actor, now) {
      let saved;
      await updateData((current) => {
        if ((current.settings?.version || 1) !== expectedVersion) throw new RevisionError('Settings changed. Refresh and try again.', 409);
        saved = { ...settings, version: (current.settings?.version || 1) + 1, updatedAt: now.toISOString(), updatedBy: actor.id };
        return { ...current, settings: saved };
      }); return structuredClone(saved);
    },
    async getContractingState() {
      await writeQueue;
      return structuredClone({ templates: data.contractTemplates || [], contracts: data.contracts || [], library: retainReviewedUberStandards(data.calculationLibrary || initialCalculationLibrary()), revisions: data.calculationRevisions || [] });
    },
    async applyProviderHandovers({ division, handovers, now }) {
      await updateData(current => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        const revisions = current.calculationRevisions || [];
        const additions = providerHandoverRevisions({ library, revisions, division, handovers, now });
        return additions.length ? { ...current, calculationLibrary: library, calculationRevisions: [...revisions, ...additions] } : current;
      });
    },
    async updateContracting(mutator) {
      let result;
      await updateData(async (current) => {
        const state = structuredClone({ templates: current.contractTemplates || [], contracts: current.contracts || [], library: retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary()), revisions: current.calculationRevisions || [] });
        result = await mutator(state);
        validateCalculationLibrary(state.library);
        return { ...current, contractTemplates: state.templates, contracts: state.contracts, calculationLibrary: state.library, calculationRevisions: state.revisions };
      });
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
      });
    },
    async initializeReviewedContractCore(division, now = new Date()) {
      let count = 0;
      await updateData(current => {
        const library = retainReviewedUberStandards(current.calculationLibrary || initialCalculationLibrary());
        const revisions = current.calculationRevisions || [];
        const additions = reviewedCoreAdditions(library, revisions, division, now);
        count = additions.length;
        return count ? { ...current, calculationRevisions: [...revisions, ...additions] } : current;
      });
      return count;
    },
    async listStatements(divisionId) {
      await writeQueue;
      return (data.statements || []).filter((row) => row.division.id === divisionId).map((row) => ({
        id: row.id, version: row.version, provider: structuredClone(row.provider), ...(row.payee ? { payee: structuredClone(row.payee) } : {}), cycle: structuredClone(row.cycle),
        status: row.status, createdAt: row.createdAt,
      })).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version);
    },
    async getStatement(divisionId, statementId) {
      await writeQueue;
      return structuredClone((data.statements || []).find((row) => row.id === statementId && row.division.id === divisionId) || null);
    },
    async saveStatement(statement, actor, now = new Date()) {
      let saved;
      await updateData((current) => {
        const statements = current.statements || [];
        const stream = statements.filter((row) => row.division.id === statement.division.id && (row.payee?.type || 'provider') === (statement.payee?.type || 'provider') && (row.payee?.id || row.provider.id) === (statement.payee?.id || statement.provider.id) && row.cycle.id === statement.cycle.id);
        const existing = stream.find((row) => row.contentHash === statement.contentHash);
        saved = existing || { ...structuredClone(statement), id: randomUUID(), version: stream.length + 1,
          createdAt: now.toISOString(), createdBy: { id: actor.id, name: actor.displayName || actor.username } };
        const key = statementStream(saved), heads = current.statementHeads || [];
        if (existing && heads.some(row => row.stream === key && row.statementId === saved.id)) return current;
        return { ...current, statements: existing ? statements : [...statements, saved],
          statementHeads: [...heads.filter(row => row.stream !== key), { stream: key, statementId: saved.id }] };
      });
      return structuredClone(saved);
    },
    async getCalculationRevisions() {
      await writeQueue;
      if (data.calculationRevisions !== undefined && !Array.isArray(data.calculationRevisions)) throw new Error('Invalid revision history.');
      return structuredClone(data.calculationRevisions || []);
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
      });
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
      });
      return structuredClone(engine);
    },
    async getCalculationLibrary() {
      await updateData((current) => {
        if (current.calculationLibrary !== undefined) {
          validateCalculationLibrary(current.calculationLibrary);
          const library = retainReviewedUberStandards(current.calculationLibrary);
          return library === current.calculationLibrary ? current : { ...current, calculationLibrary: library };
        }
        return { ...current, calculationLibrary: initialCalculationLibrary() };
      });
      return structuredClone(data.calculationLibrary);
    },
    async findUser(username, role) {
      await writeQueue;
      const user = data.users.find((candidate) => candidate.username === username && candidate.role === role);
      return user ? { ...user } : null;
    },
    async seedStaff({ username, password }) {
      const normalizedUsername = (username || '').trim().toLowerCase();
      if (!normalizedUsername || !password) {
        throw new Error('Set DEMO_STAFF_USERNAME and DEMO_STAFF_PASSWORD in server/.env to create the demo staff account.');
      }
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
      });
    },
    async getPayCycleSchedule(year) {
      const generated = generatePayCycles(year);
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
      });
      // One global set of stable cycle IDs serves every division. No copies or
      // per-division overrides are created when a new division appears.
      return { year, policy: { ...PAY_CYCLE_POLICY }, cycles: generated };
    },
  };
}
