import { usesServiceQueue, STANDARD_SERVICE_CODES } from './domain/workspace-scope.js';
import { applyStatementAdjustments } from './domain/statement-adjustments.js';
import { randomUUID } from 'node:crypto';
import { divisionAllowed } from './auth/access.js';
import { untrustedCrossSite } from './auth/request-origin.js';
import { currentCalendarDate } from './domain/pay-cycles.js';
import { statementPerformance } from './domain/statement-activity.js';
import { historyStartDate, reportingPeriod, summarizePerformance } from './domain/warehouse-performance.js';
import { calculationEngineView } from './domain/calculation-engine.js';
import { StatementError, buildStatement, statementTerms } from './domain/provider-statements.js';
import { directoryPayees, isIndependentGroup, payeeKey, payeeOwnsFact, statementPayeeTransition, supportsHandover } from './domain/payees.js';
import { contractStatus } from './domain/profile-contracts.js';
import { reconcileProviderHandovers } from './domain/provider-handovers.js';
import { statementReadiness, statementStream } from './domain/statement-readiness.js';
import { registerProviderStatementRoutes } from './provider-statement-routes.js';
import { contractHoursHistory } from './domain/contract-hours-amendments.js';
import { combineTransitionStatements, transitionInCycle } from './domain/statement-transitions.js';
import { weeklyCompassHours } from './domain/compass-weekly-hours.js';
import { plusDays } from './domain/statement-inputs.js';
import { activeStatementHours } from './domain/statement-hours-corrections.js';

export function registerStatementRoutes(app, { requireStaff, database, divisionDirectory, warehouse, sourceSync, pivitRecollection, now }) {
  const runs = new Map();
  const freshReads = action => sourceSync ? sourceSync.fresh(action) : action();
  const savedReads = action => sourceSync?.savedOnly ? sourceSync.savedOnly(action) : action();
  const calculationError = (error, fallback) => error instanceof StatementError || error.code === 'SAVED_SOURCE_UNAVAILABLE' ? error.message : fallback;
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
  async function previewSingle(input, division, context = null) {
    if (!input || typeof input.providerId !== 'string' || !/^[a-f\d]{24}$/i.test(input.providerId) || typeof input.cycleId !== 'string' || !/^VDP-\d{4}-\d{2}-\d{2}$/.test(input.cycleId) || input.scheduleId !== undefined && (typeof input.scheduleId !== 'string' || input.scheduleId.length > 150)) throw new StatementError('Choose a provider, completed pay cycle and valid Schedule A reference.');
    const cycle = context?.cycle || (await cyclesFor(division, input.cycleId.slice(4, 8))).find((row) => row.id === input.cycleId);
    if (!cycle) throw new StatementError('Choose a completed cycle from the shared payment calendar within the available history.');
    const payeeType = input.payeeType || 'provider';
    if (!['provider', 'operator'].includes(payeeType)) throw new StatementError('Choose a valid statement recipient.');
    const history = context?.history || reportingPeriod({}, now(), division.serviceType);
    const directory = context?.directory || await warehouse.directory(division.id, history, history);
    const payee = directory && directoryPayees(directory, division).find((row) => row.type === payeeType && row.id === input.providerId.toLowerCase());
    if (!payee) throw new StatementError('This recipient is unavailable. Big Star division groups use individual operator statements.', 404);
    if (!context) await reconcileProviderHandovers(database, division, directory, now());
    const [library, revisions, holidayCalculation] = context ? [context.library, context.revisions, context.holidayCalculation]
      : await Promise.all([database.getCalculationLibrary(), database.getCalculationRevisions(), database.getStatementHolidays(division.id, cycle.id)]);
    const scheduleId = input.scheduleId || '';
    const terms = statementTerms(library, revisions, division, cycle, scheduleId, payeeType === 'provider' ? payee.id : null, payeeType === 'operator' ? payee.id : null);
    const corrections = division.code === 'DIV_13' ? context?.hoursCorrections || await database.getStatementHoursCorrections?.(division.id, cycle.id) : [];
    const lynx = context?.lynx || (division.code === 'DIV_6' ? {
      tickets: await database.getTickets(division.id, cycle.id),
      standbyReviews: await database.getStandbyReviews?.(division.id, cycle.id) || [],
    } : null);
    const data = await warehouse.statement(division.id, payeeType === 'provider' ? payee.id : null, { from: cycle.startDate, to: cycle.endDate }, history, terms, payeeType === 'operator' ? payee.id : null,
      payeeType === 'provider' ? contractHoursHistory(revisions, division.id, payee.id) : [], holidayCalculation, context?.prepared || null, activeStatementHours(corrections, division.id, cycle.id, payee),
      lynx && { tickets:lynx.tickets, standbyReviews:lynx.standbyReviews });
    if (!data) throw new StatementError('This provider is not available in this division.', 404);
    if (data.sourceChecks?.orionContractHours === false && division.code !== 'DIV_6') throw new StatementError('Orion contracted-hours history could not be fully checked. Please retry; the previous VDP is retained.', 503);
    if (data.sourceChecks?.compassContractHours === false) throw new StatementError('Compass Provider Assignments or route history could not be verified. Please retry. The previous VDP is retained.', 503);
    const payeeTransition = supportsHandover(division) ? statementPayeeTransition(directory, payee) : null;
    return { ...buildStatement({ division, cycle, data: { ...data, ...(payeeTransition ? { payeeTransition } : {}) }, terms }), selection: { providerId: payee.id, payeeType, cycleId: cycle.id, scheduleId } };
  }
  async function preview(input, division, context = null) {
    const statement = await previewRecipients(input, division, context);
    if (division.code !== 'DIV_13') return statement;
    const events = context?.adjustments || await database.getStatementAdjustments?.(division.id,statement.cycle.id);
    return applyStatementAdjustments(statement,events);
  }
  async function previewRecipients(input, division, context) {
    const selected = await previewSingle(input, division, context);
    const transition = selected.payeeTransition;
    if (!transitionInCycle(transition, selected.cycle)) return selected;
    const independent = selected.payee.type === 'operator';
    const other = await previewSingle({ ...input, providerId: independent ? transition.providerId : transition.operatorId,
      payeeType: independent ? 'provider' : 'operator', scheduleId: '' }, division, context);
    return combineTransitionStatements(independent ? selected : other, independent ? other : selected, transition) || selected;
  }
  const runKey = (division, cycleId) => `${division.id}:${cycleId}`;
  const savedSelection = saved => saved.selection || { providerId: saved.payee?.id || saved.provider.id, payeeType: saved.payee?.type || 'provider', cycleId: saved.cycle.id };
  const sameSelection = (left, right) => !!left && !!right && left.providerId === right.providerId && left.payeeType === right.payeeType && (left.scheduleId || '') === (right.scheduleId || '');
  const runSummary = run => run ? { id: run.id, running: run.running, queued: run.queued, refreshing: run.force, kind: run.kind, phase: run.phase, startedAt: run.startedAt, completedAt: run.completedAt,
    total: run.total, processed: run.processed, changed: run.changed, unchanged: run.unchanged, ready: run.ready, pending: run.pending, currentPayee: run.currentPayee || null,
    ...(run.holidayResults ? { holidayResults: { ...run.holidayResults } } : {}), errors: run.errors } : null;
  const runStatus = run => run ? { ...runSummary(run), completed: run.completed || [] } : null;
  async function generate(division, cycleId, actor = { id: 'statement-automation', displayName: 'Automatic VDP generation' }, force = false, selection = null, kind = 'source') {
    if (!(await cyclesFor(division, typeof cycleId === 'string' ? cycleId.slice(4, 8) : '')).some(row => row.id === cycleId)) throw new StatementError('Choose a completed cycle.');
    const key = runKey(division, cycleId), previous = runs.get(key);
    const storedRecalculation = ['holiday','hours','tickets','standby'].includes(kind);
    if (previous?.running) {
      if (!force && !storedRecalculation) return previous;
      if (kind === 'holiday' && previous.kind === 'holiday' && previous.queued) return previous;
      // Coalesce fresh requests, but never let a cached calculation swallow a sync.
      // At most one fresh run waits behind the active calculation for this cycle.
      if (force && previous.force && previous.queued) {
        if (!sameSelection(previous.selection, selection)) previous.selection = null;
        return previous;
      }
      if (force && previous.force && (!previous.selection || sameSelection(previous.selection, selection))) return previous;
    }
    const run = { id: randomUUID(), running: true, queued: !!previous?.running, force, selection, kind, startedAt: now().toISOString(), completedAt: null,
      errors: [], total: 0, processed: 0, changed: 0, unchanged: 0, ready: 0, pending: 0,
      ...(kind === 'holiday' ? { holidayResults: { reduced: 0, pending: 0 } } : {}), completed: previous?.completed || [] };
    runs.set(key, run);
    const calculate = async () => {
      try {
        // Scheduled generation follows reconciliation. Sync now reads live
        // sources and can also request recollection when its bridge is enabled.
        if (force) warehouse.refresh?.(division.id);
        const history = reportingPeriod({}, now(), division.serviceType);
        let context = null;
        if (storedRecalculation || usesServiceQueue(division.code)) {
          run.phase = 'preparing';
          const prepare = async () => {
            const cycle = (await cyclesFor(division, cycleId.slice(4, 8))).find(row => row.id === cycleId);
            const prepared = await warehouse.prepareStatementCycle?.(division.id, { from: cycle.startDate, to: cycle.endDate }, history);
            const directory = prepared?.data || await warehouse.directory(division.id, history, history);
            // Publish only cycle-scoped service, before waiting on master cuts,
            // leases or adjustments. No statement IDs or accounting actions.
            if (usesServiceQueue(division.code) && prepared?.servicePayeeKeys && !run.selection) {
              const keys = new Set(prepared.servicePayeeKeys);
              run.activity = directoryPayees(directory, division).filter(row => keys.has(payeeKey(row))).map(row => {
                const summary = summarizePerformance(directory.facts.filter(fact => payeeOwnsFact(row, fact)), []);
                return { payee: { type: row.type, id: row.id, name: row.name }, ...statementPerformance({ division, summary }) };
              });
              if (division.code === 'DIV_6') run.phase = 'assignments';
            }
            await reconcileProviderHandovers(database, division, directory, now());
            const [library, revisions, holidayCalculation, hoursCorrections, adjustments] = await Promise.all([database.getCalculationLibrary(), database.getCalculationRevisions(), database.getStatementHolidays(division.id, cycleId), database.getStatementHoursCorrections?.(division.id, cycleId), database.getStatementAdjustments?.(division.id,cycleId)]);
            const lynx = division.code === 'DIV_6' ? {
              tickets: await database.getTickets(division.id,cycleId),
              standbyReviews: await database.getStandbyReviews(division.id,cycleId),
              masterInputs: await prepared?.inputs?.(),
            } : null;
            return { cycle, history, prepared, directory, library, revisions, holidayCalculation, hoursCorrections, adjustments, lynx };
          };
          context = storedRecalculation ? await savedReads(prepare) : await prepare();
        }
        const directory = context?.directory || await warehouse.directory(division.id, history, history);
        if (!directory) throw new StatementError('The source division is unavailable.');
        const candidates = directoryPayees(directory, division).filter(row => {
          if (run.selection) return row.id === run.selection.providerId && row.type === (run.selection.payeeType || 'provider');
          if (STANDARD_SERVICE_CODES.includes(division.code) && context?.prepared?.servicePayeeKeys) return context.prepared.servicePayeeKeys.includes(payeeKey(row));
          if (context?.lynx && context.prepared?.servicePayeeKeys) {
            if (context.prepared.servicePayeeKeys.includes(row.type + ':' + row.id)) return true;
            if (!context.lynx.masterInputs) return false;
            for (let date=context.cycle.startDate; date <= context.cycle.endDate; date=plusDays(date,7)) {
              const master = weeklyCompassHours(context.lynx.masterInputs,division,row,date,plusDays(date,6),directory.operatorAliases,true);
              if (master.days.some(day => day.routes.length)) return true;
            }
            return false;
          }
          if (kind === 'holiday') return context.prepared ? context.prepared.servicePayeeKeys.includes(`${row.type}:${row.id}`) : row.hasOperations;
          return row.hasOperations;
        });
        const cycle = context?.cycle || (await cyclesFor(division, cycleId.slice(4, 8))).find(row => row.id === cycleId);
        const payees = candidates.filter(row => !supportsHandover(division) || row.type !== 'operator' || !candidates.some(other => other.type === 'provider'
          && statementPayeeTransition(directory, row)?.providerId === other.id && transitionInCycle(statementPayeeTransition(directory, row), cycle)));
        if (run.selection && !payees.length) throw new StatementError('This VDP recipient is no longer available in the division.');
        const before = await database.statementQueue(division.id, cycleId);
        const heads = new Map(before.map(row => [`${row.payee.type}:${row.payee.id}`, row.contentHash]));
        const finalized = new Set(before.filter(row => row.readyForPayment).map(row => row.payee.type + ':' + row.payee.id));
        const open = payees.filter(row => !finalized.has(row.type + ':' + row.id));
        run.total = open.length;
        run.phase = 'calculating';
        for (const payee of open) {
          run.currentPayee = payee.name;
          try {
            const calculatePayee = () => preview(run.selection || { providerId: payee.id, payeeType: payee.type, cycleId }, division, context);
            const statement = await (storedRecalculation ? savedReads(calculatePayee) : calculatePayee());
            const saved = await database.saveStatement(statement, actor, now());
            if (heads.get(`${saved.payee.type}:${saved.payee.id}`) === saved.contentHash) run.unchanged++; else run.changed++;
            if (run.holidayResults) {
              if (saved.weekly?.some(week => week.holiday?.excludedHours > 0)) run.holidayResults.reduced++;
              if (saved.weekly?.some(week => week.holiday?.reason)) run.holidayResults.pending++;
            }
            if (statementReadiness(saved).ready) run.ready++; else run.pending++;
          } catch (error) { run.errors.push({ payee: { id: payee.id, type: payee.type, name: payee.name }, message: calculationError(error, 'Source data could not be loaded. The previous VDP is retained.') }); }
          run.processed++;
        }
      } catch (error) { run.errors.push({ message: calculationError(error, 'The warehouse is unavailable. Previously calculated VDPs are retained.') }); }
      finally { run.currentPayee = null; }
    };
    run.promise = (async () => {
      if (previous?.running) await previous.promise;
      if (previous) run.completed = [...(previous.completed || []), runSummary(previous)].slice(-4);
      run.queued = false;
      if (force && pivitRecollection && division.code === 'DIV_13') {
        try {
          const cycle = (await cyclesFor(division, cycleId.slice(4, 8))).find(row => row.id === cycleId);
          await pivitRecollection.refresh(division, cycle, phase => { run.phase = phase; });
        } catch (error) { run.errors.push({ message: error.message }); }
      }
      run.phase = 'warehouse';
      try { await (force ? freshReads(calculate) : calculate()); }
      catch { run.errors.push({ message: 'Sync could not finish. Previously calculated VDPs are retained.' }); }
      finally { if (!run.errors.length) delete run.activity; run.running = false; run.completedAt = now().toISOString(); }
    })();
    if (runs.size > 100) for (const [oldKey, old] of runs) if (!old.running && oldKey !== key) { runs.delete(oldKey); break; }
    return run;
  }
  async function freshStatement(division, statementId) {
    const saved = await database.getStatement(division.id, statementId);
    if (!saved) throw new StatementError('VDP not found.', 404);
    warehouse.refresh?.(division.id);
    const selection = savedSelection(saved);
    const current = await preview(selection, division);
    await database.saveStatement(current, { id: 'statement-automation', displayName: 'Source verification' }, now());
    if (current.contentHash !== saved.contentHash) throw new StatementError('Source data or contract settings changed. A new draft is ready for accounting review.', 409);
    return saved;
  }
  app.locals.statementAutomation = {
    async tick() {
      await database.autoApproveStatements(now());
      const divisions = await divisionDirectory.listDivisions();
      let failed = false;
      for (const division of divisions) {
        try {
          const cycles = await cyclesFor(division), latest = cycles.at(-1);
          if (latest) { const run = await generate(division, latest.id); await run.promise; failed ||= !!run.errors.length; }
        } catch { failed = true; /* Continue other divisions and retry this run. */ }
      }
      if (failed) throw new Error('Some statements could not be reconciled. Previous versions were retained.');
    },
  };
  app.post(base + '/statement-runs', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send the selected cycle as JSON.');
    const cycleId = request.body?.cycleId;
    if (!(await cyclesFor(division, typeof cycleId === 'string' ? cycleId.slice(4, 8) : '')).some(row => row.id === cycleId)) throw new StatementError('Choose a completed cycle.');
    let selection = null;
    if (request.body.statementId !== undefined) {
      if (request.body.refresh !== true || typeof request.body.statementId !== 'string' || request.body.statementId.length > 150) throw new StatementError('Choose a saved VDP to sync.');
      const saved = await database.getStatement(division.id, request.body.statementId);
      if (!saved || saved.cycle.id !== cycleId) throw new StatementError('This VDP is not available in the selected division and cycle.', 404);
      selection = savedSelection(saved);
    }
    const run = await generate(division, cycleId, request.session.user, request.body.refresh === true, selection);
    response.status(202).json({ accepted: true, run: runStatus(run) });
  }));
  const lynxCycle = async (division, cycleId) => {
    const cycle = division.code === 'DIV_6' && typeof cycleId === 'string' &&
      (await cyclesFor(division,cycleId.slice(4,8))).find(row => row.id === cycleId);
    if (!cycle) throw new StatementError('Choose a completed Division 6 cycle.');
    return cycle;
  };
  const ticketSummary = upload => ({ id:upload?.id || null, weeks:upload?.weeks.map(({week,rows}) => ({
    week, count:rows.length, cashCents:rows.reduce((sum,row) => sum + row.cash,0),
  })) || [] });
  app.get(base + '/statement-tickets', requireStaff, handle(async (request,response,division) => {
    const cycle = await lynxCycle(division,request.query.cycleId);
    response.json(ticketSummary(await database.getTickets(division.id,cycle.id)));
  }));
  app.post(base + '/statement-tickets', requireStaff, handle(async (request,response,division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Submit tickets from the staff portal.',403);
    const cycle = await lynxCycle(division,request.body?.cycleId);
    const saved = await database.saveTickets(division,cycle,request.body,request.session.user,now());
    const run = await generate(division,cycle.id,request.session.user,false,null,'tickets');
    response.status(202).json({ ...ticketSummary(saved), run:runStatus(run) });
  }));
  app.get(base + '/statement-holidays', requireStaff, handle(async (request, response, division) => {
    const cycleId = request.query.cycleId;
    if (division.code !== 'DIV_13' || typeof cycleId !== 'string' || !(await cyclesFor(division, cycleId.slice(4, 8))).some(row => row.id === cycleId)) throw new StatementError('Choose a completed Division 13 pay cycle.');
    response.json(await database.getStatementHolidays(division.id, cycleId) || { id: null, dates: [] });
  }));
  app.post(base + '/statement-holidays', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Submit holiday dates from the staff portal.', 403);
    const cycleId = request.body?.cycleId;
    const cycle = typeof cycleId === 'string' && (await cyclesFor(division, cycleId.slice(4, 8))).find(row => row.id === cycleId);
    if (!cycle) throw new StatementError('Choose a completed pay cycle.');
    const holiday = await database.saveStatementHolidays(division, cycle, request.body, request.session.user, now());
    const run = await generate(division, cycleId, request.session.user, false, null, 'holiday');
    response.status(202).json({ holiday, run: runStatus(run) });
  }));
  app.post(base + '/statement-adjustments', requireStaff, handle(async (request, response, division) => {
    if (division.code !== 'DIV_13') throw new StatementError('Statement adjustments are unavailable for this division.',404);
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Submit adjustments from the staff portal.',403);
    response.status(201).json(await database.postStatementAdjustment(division.id,request.body,request.session.user,now()));
  }));
  app.post(base + '/statement-standby', requireStaff, handle(async (request,response,division) => {
    if (division.code !== 'DIV_6' || !request.is('application/json') || untrustedCrossSite(request) ||
        typeof request.body?.statementId !== 'string') throw new StatementError('Use a current Division 6 draft.',403);
    const review = await database.saveStandby(division.id,request.body,request.session.user,now());
    const draft = await database.getStatement(division.id,review.statementId);
    const run = await generate(division,review.cycleId,request.session.user,false,savedSelection(draft),'standby');
    response.status(202).json({ run:runStatus(run) });
  }));
  app.post(base + '/statement-hours-corrections', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Submit the hours correction from the staff portal.', 403);
    const correction = await database.saveStatementHoursCorrection(division.id, request.body, request.session.user, now());
    const draft = await database.getStatement(division.id, correction.statementId);
    if (!draft) throw new StatementError('Reopen the current draft to recalculate its corrected hours.', 409);
    const run = await generate(division, correction.cycleId, request.session.user, false, savedSelection(draft), 'hours');
    response.status(202).json({ accepted: true, run: runStatus(run) });
  }));
  app.get(base + '/statement-dart-providers', requireStaff, handle(async (request, response, division) => {
    const programs = (await divisionDirectory.listDivisions()).filter(row =>
      row.serviceType === 'standard' && divisionAllowed(request.session.user, row.id));
    const ada = programs.find(row => row.code === 'DIV_3');
    const goLink = programs.find(row => row.code === 'DIV_3GL');
    if (!ada || !goLink || ![ada.id, goLink.id].includes(division.id)) throw new StatementError('Both DART services are required.', 403);
    response.json({ providers: await warehouse.dartProviders({ divisionId: ada.id, goLinkId: goLink.id }) });
  }));
  app.get(base + '/statement-queue', requireStaff, handle(async (request, response, division) => {
    const cycleId = request.query.cycleId;
    if (typeof cycleId !== 'string' || !/^VDP-\d{4}-\d{2}-\d{2}$/.test(cycleId)) throw new StatementError('Choose a pay cycle.');
    await database.autoApproveStatements(now());
    // A run that finishes during this read must get one more poll for its final rows.
    const current = runs.get(runKey(division, cycleId));
    const run = runStatus(current), activity = current?.activity;
    const rows = await database.statementQueue(division.id, cycleId);
    // A combined handover VDP replaces both typed service previews.
    const saved = new Set(rows.flatMap(row => row.performance?.recipients || [payeeKey(row.payee)]));
    const pending = activity?.filter(row => !saved.has(payeeKey(row.payee)));
    response.json({ rows, run, ...(pending?.length ? { pending } : {}) });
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
  app.post(base + '/statement-releases/:releaseId/reopen', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Reopen VDPs from the staff portal.', 403);
    response.json(await database.reopenStatement(division.id, request.params.releaseId, request.body, request.session.user, now()));
  }, false));
  app.post(base + '/statement-releases/:releaseId/recall', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send the pull-back request as JSON.');
    response.json(await database.recallStatement(division.id, request.params.releaseId, request.session.user, now()));
  }, false));
  app.get(base + '/statement-questions', requireStaff, handle(async (request, response, division) => response.json({ questions: await database.statementQuestions({ divisionId: division.id }) }), false));
  app.post(base + '/statement-questions/:questionId/replies', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json')) throw new StatementError('Send your reply as JSON.');
    response.status(201).json(await database.replyStatementQuestion(request.params.questionId, { divisionId: division.id }, request.body, request.session.user, now()));
  }, false));
  app.get(base + '/statement-options', requireStaff, handle(async (request, response, division) => {
    if (request.query.view === 'queue') {
      response.json({ cycles: await cyclesFor(division, request.query.year), asOf: currentCalendarDate(now()) });
      return;
    }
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
  app.get(base + '/statements', requireStaff, handle(async (request, response, division) => {
    const { cycleId, payeeId, payeeType } = request.query;
    if (cycleId !== undefined && (typeof cycleId !== 'string' || !/^VDP-\d{4}-\d{2}-\d{2}$/.test(cycleId))
      || payeeId !== undefined && (typeof payeeId !== 'string' || !/^[a-f\d]{24}$/i.test(payeeId))
      || payeeType !== undefined && !['provider', 'operator'].includes(payeeType)) throw new StatementError('Choose a valid statement history.');
    response.json({ statements: await database.listStatements(division.id, { cycleId, payeeId, payeeType }) });
  }, false));
  app.get(base + '/statements/preview', requireStaff, handle(async (request, response, division) => response.json(await preview(request.query, division))));
  app.get(base + '/statements/:statementId', requireStaff, handle(async (request, response, division) => {
    const statement = await database.getStatement(division.id, request.params.statementId);
    if (!statement) throw new StatementError('This statement is not available in this division.', 404);
    const adjustmentHistory = statement.adjustmentIds?.length
      ? (await database.getStatementAdjustments(division.id,statement.cycle.id)).filter(row => statement.adjustmentIds.includes(row.id)) : [];
    response.json({ ...statement, ...(adjustmentHistory.length ? {adjustmentHistory} : {}), ...await database.statementDelivery(division.id, statement.id), readiness: statementReadiness(statement), stream: statementStream(statement), ...(!statement.payee && isIndependentGroup(statement.provider.name, statement.division.code) ? { legacyGroupedPayee: true } : {}) });
  }, false));
  app.post(base + '/statements', requireStaff, handle(async (request, response, division) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) throw new StatementError('Save statements from the staff portal.', 403);
    if (typeof request.body?.previewToken !== 'string') throw new StatementError('Preview the statement before saving.');
    const statement = await preview(request.body, division);
    if (statement.contentHash !== request.body.previewToken) throw new StatementError('Source activity or terms changed. Refresh the preview before saving.', 409);
    response.status(201).json(await database.saveStatement(statement, request.session.user, now()));
  }));
  registerProviderStatementRoutes(app, { database, divisionDirectory, warehouse, sourceSync, now });
}
