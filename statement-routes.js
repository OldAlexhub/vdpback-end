import { untrustedCrossSite } from './auth/request-origin.js';
import { currentCalendarDate } from './domain/pay-cycles.js';
import { historyStartDate, reportingPeriod } from './domain/warehouse-performance.js';
import { calculationEngineView } from './domain/calculation-engine.js';
import { StatementError, buildStatement, statementTerms } from './domain/provider-statements.js';
import { directoryPayees, isIndependentGroup } from './domain/payees.js';
import { contractStatus } from './domain/profile-contracts.js';
import { reconcileProviderHandovers } from './domain/provider-handovers.js';
import { statementReadiness, statementStream } from './domain/statement-readiness.js';
import { registerProviderStatementRoutes } from './provider-statement-routes.js';

export function registerStatementRoutes(app, { requireStaff, database, divisionDirectory, warehouse, sourceSync, now }) {
  const runs = new Map();
  const freshReads = action => sourceSync ? sourceSync.fresh(action) : action();
  const base = '/api/staff/divisions/:divisionId';
  const handle = (action, resolveDivision = true) => async (request, response) => {
    try {
      if (!/^[a-f\d]{24}$/i.test(request.params.divisionId)) throw new StatementError('Choose a valid division.');
      const divisionId = request.params.divisionId.toLowerCase();
      const division = resolveDivision ? (await divisionDirectory.listDivisions()).find((row) => row.id === divisionId) : { id: divisionId };
      if (!division) throw new StatementError('This division is not available.', 404);
      await action(request, response, division);
    } catch (error) {
      response.status(error instanceof StatementError ? error.status : 503).json({ message: error instanceof StatementError ? error.message : 'Statements are unavailable. Please try again. Saved statements were retained.' });
    }
  };
  async function cyclesFor(division, year) {
    const today = currentCalendarDate(now());
    const chosen = year === undefined ? Number(today.slice(0, 4)) : typeof year === 'string' && /^\d{4}$/.test(year) ? Number(year) : NaN;
    if (!Number.isInteger(chosen) || chosen < 2026 || chosen > Number(today.slice(0, 4))) throw new StatementError('Choose an available statement year.');
    const schedule = await database.getPayCycleSchedule(chosen);
    return schedule.cycles.filter((row) => row.startDate >= historyStartDate(division.serviceType) && row.endDate <= today);
  }
  async function preview(input, division) {
    if (!input || typeof input.providerId !== 'string' || !/^[a-f\d]{24}$/i.test(input.providerId) || typeof input.cycleId !== 'string' || !/^VDP-\d{4}-\d{2}-\d{2}$/.test(input.cycleId) || input.scheduleId !== undefined && (typeof input.scheduleId !== 'string' || input.scheduleId.length > 150)) throw new StatementError('Choose a provider, completed pay cycle and valid Schedule A reference.');
    const cycle = (await cyclesFor(division, input.cycleId.slice(4, 8))).find((row) => row.id === input.cycleId);
    if (!cycle) throw new StatementError('Choose a completed cycle from the shared payment calendar within the available history.');
    const payeeType = input.payeeType || 'provider';
    if (!['provider', 'operator'].includes(payeeType)) throw new StatementError('Choose a valid statement recipient.');
    const history = reportingPeriod({}, now(), division.serviceType);
    const directory = await warehouse.directory(division.id, history, history);
    const payee = directory && directoryPayees(directory, division).find((row) => row.type === payeeType && row.id === input.providerId.toLowerCase());
    if (!payee) throw new StatementError('This recipient is unavailable. Big Star division groups use individual operator statements.', 404);
    await reconcileProviderHandovers(database, division, directory, now());
    const [library, revisions] = await Promise.all([database.getCalculationLibrary(), database.getCalculationRevisions()]);
    const scheduleId = input.scheduleId || '';
    const terms = statementTerms(library, revisions, division, cycle, scheduleId, payeeType === 'provider' ? payee.id : null, payeeType === 'operator' ? payee.id : null);
    const data = await warehouse.statement(division.id, payeeType === 'provider' ? payee.id : null, { from: cycle.startDate, to: cycle.endDate }, history, terms, payeeType === 'operator' ? payee.id : null);
    if (!data) throw new StatementError('This provider is not available in this division.', 404);
    return { ...buildStatement({ division, cycle, data, terms }), selection: { providerId: payee.id, payeeType, cycleId: cycle.id, scheduleId } };
  }
  const runKey = (division, cycleId) => `${division.id}:${cycleId}`;
  async function generate(division, cycleId, actor = { id: 'statement-automation', displayName: 'Automatic VDP generation' }, force = false) {
    if (!(await cyclesFor(division, typeof cycleId === 'string' ? cycleId.slice(4, 8) : '')).some(row => row.id === cycleId)) throw new StatementError('Choose a completed cycle.');
    const key = runKey(division, cycleId), previous = runs.get(key);
    if (previous?.running) return previous.promise;
    if (!force && previous?.completedAt && +now() - Date.parse(previous.completedAt) < 60000) return;
    const run = { running: true, startedAt: now().toISOString(), completedAt: null, errors: [], total: 0, processed: 0 };
    runs.set(key, run);
    // Explicit recalculation reads the latest source and updates only Finance's copy.
    if (force) warehouse.refresh?.(division.id);
    const calculate = async () => {
      try {
        const history = reportingPeriod({}, now(), division.serviceType), directory = await warehouse.directory(division.id, history, history);
        if (!directory) throw new StatementError('The source division is unavailable.');
        const payees = directoryPayees(directory, division).filter(row => row.hasOperations);
        run.total = payees.length;
        for (const payee of payees) {
          try {
            const statement = await preview({ providerId: payee.id, payeeType: payee.type, cycleId }, division);
            await database.saveStatement(statement, actor, now());
          } catch (error) { run.errors.push({ payee: { id: payee.id, type: payee.type, name: payee.name }, message: error instanceof StatementError ? error.message : 'Source data could not be loaded. The previous VDP is retained.' }); }
          run.processed++;
        }
      } catch { run.errors.push({ message: 'The warehouse is unavailable. Previously calculated VDPs are retained.' }); }
      finally { run.running = false; run.completedAt = now().toISOString(); }
    };
    run.promise = force ? freshReads(calculate) : calculate();
    if (runs.size > 100) for (const [oldKey, old] of runs) if (!old.running && oldKey !== key) { runs.delete(oldKey); break; }
    return run.promise;
  }
  async function freshStatement(division, statementId) {
    const saved = await database.getStatement(division.id, statementId);
    if (!saved) throw new StatementError('VDP not found.', 404);
    warehouse.refresh?.(division.id);
    const selection = saved.selection || { providerId: saved.payee?.id || saved.provider.id, payeeType: saved.payee?.type || 'provider', cycleId: saved.cycle.id };
    const current = await preview(selection, division);
    await database.saveStatement(current, { id: 'statement-automation', displayName: 'Source verification' }, now());
    if (current.contentHash !== saved.contentHash) throw new StatementError('Source data or contract settings changed. A new draft is ready for accounting review.', 409);
    return saved;
  }
  app.locals.statementAutomation = {
    async tick() {
      await database.autoApproveStatements(now());
      const divisions = await divisionDirectory.listDivisions();
      for (const division of divisions) {
        try {
          const cycles = await cyclesFor(division), latest = cycles.at(-1);
          if (latest) await generate(division, latest.id);
        } catch { /* A division outage must not prevent other divisions' drafts. */ }
      }
    },
  };
  app.post(base + '/statement-runs', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send the selected cycle as JSON.');
    const cycleId = request.body?.cycleId;
    if (!(await cyclesFor(division, typeof cycleId === 'string' ? cycleId.slice(4, 8) : '')).some(row => row.id === cycleId)) throw new StatementError('Choose a completed cycle.');
    void generate(division, cycleId, request.session.user, request.body.refresh === true).catch(() => {});
    response.status(202).json({ accepted: true });
  }));
  app.get(base + '/statement-queue', requireStaff, handle(async (request, response, division) => {
    const cycleId = request.query.cycleId;
    if (typeof cycleId !== 'string' || !/^VDP-\d{4}-\d{2}-\d{2}$/.test(cycleId)) throw new StatementError('Choose a pay cycle.');
    await database.autoApproveStatements(now());
    const run = runs.get(runKey(division, cycleId));
    response.json({ rows: await database.statementQueue(division.id, cycleId), run: run ? { running: run.running, completedAt: run.completedAt, total: run.total, processed: run.processed, errors: run.errors } : null });
  }, false));
  app.post(base + '/statement-reviews', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send the reviewed VDP as JSON.');
    await freshReads(() => freshStatement(division, request.body?.statementId));
    response.status(201).json(await database.reviewStatement(division.id, request.body, request.session.user, now()));
  }));
  app.post(base + '/statement-releases', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || !Array.isArray(request.body?.entries) || !request.body.entries.length || request.body.entries.length > 500 || request.body.entries.some(entry => !entry || typeof entry.statementId !== 'string' || typeof entry.reviewId !== 'string' || Object.keys(entry).some(key => !['statementId', 'reviewId'].includes(key)))) throw new StatementError('Choose reviewed VDPs to push. Release does not accept manual amounts or corrections.');
    await freshReads(async () => { for (const entry of request.body.entries) await freshStatement(division, entry.statementId); });
    response.status(201).json({ releases: await database.releaseStatements(division.id, request.body.entries, request.session.user, now()) });
  }));
  app.get(base + '/statement-questions', requireStaff, handle(async (request, response, division) => response.json({ questions: await database.statementQuestions({ divisionId: division.id }) }), false));
  app.post(base + '/statement-questions/:questionId/replies', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send your reply as JSON.');
    response.status(201).json(await database.replyStatementQuestion(request.params.questionId, { divisionId: division.id }, request.body, request.session.user, now()));
  }, false));
  app.get(base + '/statement-options', requireStaff, handle(async (request, response, division) => {
    const period = reportingPeriod({}, now(), division.serviceType);
    const [directory, cycles, library] = await Promise.all([warehouse.directory(division.id, period, period), cyclesFor(division, request.query.year), database.getCalculationLibrary()]);
    if (!directory) throw new StatementError('This division is not available.', 404);
    await reconcileProviderHandovers(database, division, directory, now());
    const revisions = await database.getCalculationRevisions();
    const payees = directoryPayees(directory, division).map((row) => ({ ...row, contractStatus: contractStatus(library, revisions, division, row, currentCalendarDate(now())) }));
    response.json({ payees, providers: payees.filter((row) => row.type === 'provider'), cycles,
      schedules: calculationEngineView(library, division).schedules.map(({ id, name }) => ({ id, name })),
      asOf: currentCalendarDate(now()) });
  }));
  app.get(base + '/statements', requireStaff, handle(async (request, response, division) => response.json({ statements: await database.listStatements(division.id) }), false));
  app.get(base + '/statements/preview', requireStaff, handle(async (request, response, division) => response.json(await preview(request.query, division))));
  app.get(base + '/statements/:statementId', requireStaff, handle(async (request, response, division) => {
    const statement = await database.getStatement(division.id, request.params.statementId);
    if (!statement) throw new StatementError('This statement is not available in this division.', 404);
    response.json({ ...statement, readiness: statementReadiness(statement), stream: statementStream(statement), ...(!statement.payee && isIndependentGroup(statement.provider.name, statement.division.code) ? { legacyGroupedPayee: true } : {}) });
  }, false));
  app.post(base + '/statements', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Save statements from the staff portal.', 403);
    if (typeof request.body?.previewToken !== 'string') throw new StatementError('Preview the statement before saving.');
    const statement = await preview(request.body, division);
    if (statement.contentHash !== request.body.previewToken) throw new StatementError('Source activity or terms changed. Refresh the preview before saving.', 409);
    response.status(201).json(await database.saveStatement(statement, request.session.user, now()));
  }));
  registerProviderStatementRoutes(app, { database, divisionDirectory, warehouse, now });
}
