import { createHash, randomUUID } from 'node:crypto';
import { StatementError } from './domain/provider-statements.js';
import { reportingPeriod } from './domain/warehouse-performance.js';
import { WORKSPACE_DIVISION_CODES } from './domain/workspace-scope.js';
import { isIndependentGroup } from './domain/payees.js';
import { generatePayCycles } from './domain/pay-cycles.js';
import { statementTripDetails } from './domain/statement-trip-details.js';
import { calculateProviderFinancials, providerFinancialReport, providerStatementOptions } from './domain/provider-financials.js';

function providerDocument(statement) {
  const { contentHash, selection, adjustmentIds, adjustmentHistory, createdBy, updatedBy, tollEvidence, pending, ...visible } = statement;
  visible.terms = statement.terms.map(({ key, ...term }) => ({ ...term,
    schedule: Object.fromEntries(Object.entries(term.schedule).filter(([key]) => !['source', 'notes', 'reviewNotes', 'contractReference', 'handover', 'revisionId'].includes(key))),
    agreement: { id: term.agreement.id, name: term.agreement.name },
  }));
  if (visible.calculation) visible.calculation = { ...visible.calculation, gaps: [],
    ...(visible.calculation.tripDetails ? { tripDetails: visible.calculation.tripDetails.map(({ sourceId, ...row }) => row) } : {}),
    tui: visible.calculation.tui ? { ...visible.calculation.tui, rows: (visible.calculation.tui.rows || []).map(({ factId, dutyId, source, sourceBasis, ...row }) => row) } : null };
  if (visible.holidayCalculation) visible.holidayCalculation = { dates: visible.holidayCalculation.dates, policy: visible.holidayCalculation.policy };
  visible.review = { amountCents: statement.review.amountCents, at: statement.review.at };
  visible.release = { id: statement.release.id, at: statement.release.at, supersedesId: statement.release.supersedesId };
  return visible;
}

export function registerProviderStatementRoutes(app, { database, divisionDirectory, warehouse, sourceSync, now }) {
  const instance = randomUUID();
  async function linksFor(request) {
    const user = await database.findUser(request.session.user.username, 'provider');
    const divisions = await divisionDirectory.listDivisions(), links = [];
    for (const link of user.links || []) {
      const division = divisions.find(row => row.id === link.divisionId); if (!division) continue;
      const directory = await warehouse.directory(division.id, reportingPeriod({}, now(), division.serviceType));
      const provider = directory?.providers.find(row => row.id === link.providerId);
      if (provider && !isIndependentGroup(provider.name, division.code)) links.push({ divisionId: division.id, providerId: provider.id,
        name: provider.name, refreshedAt: directory.refreshedAt });
    }
    return links;
  }
  const wrap = action => async (request, response) => {
    try {
      if (!['GET', 'HEAD'].includes(request.method) && !request.is('application/json')) throw new StatementError('Send changes from the provider portal as JSON.');
      const links = await linksFor(request);
      await database.autoApproveStatements(now());
      await action(request, response, links);
    } catch (error) { response.status(error instanceof StatementError ? error.status : 503).json({ message: error instanceof StatementError ? error.message : 'Your VDP workspace is temporarily unavailable. Please try again.' }); }
  };
  // Check access before checking published activity. Reporting requests never
  // trigger vendor collection, approval or VDP generation.
  const reporting = handler => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const links = await linksFor(req);
      await handler(req, res, await reportContext(req, links));
    } catch (error) {
      res.status(error instanceof StatementError ? error.status : 503).json({ message: error instanceof StatementError
        ? error.message : 'Reporting is temporarily unavailable. Please try again.' });
    }
  };
  async function reportContext(req, links) {
    const divisions = await divisionDirectory.listDivisions();
    const profiles = links.map(link => ({ key: `${link.divisionId}:${link.providerId}`, divisionId: link.divisionId, providerId: link.providerId,
      name: link.name, divisionName: divisions.find(row => row.id === link.divisionId)?.name }));
    const selected = req.query.profile === undefined ? profiles[0] : profiles.find(row => row.key === req.query.profile);
    if (!selected) throw new StatementError('This performance profile is not available.', 404);
    const division = divisions.find(row => row.id === selected.divisionId);
    const history = reportingPeriod({}, now(), division.serviceType);
    const link = links.find(link => link.providerId === selected.providerId && link.divisionId === selected.divisionId);
    const header = { profiles, profile: selected.key, refreshedAt: link.refreshedAt,
      division: { name: division.name, code: division.code, serviceType: division.serviceType, timezone: division.timezone } };
    async function checkActivity(period) {
      if (!WORKSPACE_DIVISION_CODES.includes(division.code) || !warehouse.checkProviderActivity) return;
      const cycle = generatePayCycles(Number(history.to.slice(0, 4))).find(row => row.startDate <= history.to && history.to <= row.endDate);
      if (!cycle || period.to < cycle.startDate) return;
      header.activity = await warehouse.checkProviderActivity(division.id, history, cycle);
      if (!header.activity) return;
      const current = await warehouse.directory(division.id, history);
      const provider = current?.providers.find(row => row.id === selected.providerId);
      if (!provider || isIndependentGroup(provider.name, division.code)) throw new StatementError('This profile is unavailable.', 404);
      selected.name = provider.name;
      header.refreshedAt = current.refreshedAt;
      return cycle.startDate;
    }
    const version = parts => createHash('sha256').update(JSON.stringify([instance, selected.key, history.to,
      sourceSync?.version?.(), header.refreshedAt, profiles, ...parts])).digest('hex');
    return { links, division, history, version, checkActivity, ...selected, header };
  }
  function dates(query, division) {
    try { return reportingPeriod(query, now(), division.serviceType); }
    catch { throw new StatementError('Choose a valid reporting period.'); }
  }
  app.get('/api/provider/performance', reporting(async (req, res, context) => {
    const { divisionId, providerId, division, history, version, header } = context;
    const period = dates(req.query, division);
    await context.checkActivity(period);
    const token = version(['performance', period]);
    if (sourceSync?.version && req.query.version === token) return res.json({ unchanged: true, version: token, activity: header.activity });
    const report = await warehouse.provider(divisionId, providerId, period, history, { analytics: true });
    if (!report) throw new StatementError('This performance profile is not available.', 404);
    res.json({ ...header, period, range: history, version: token, daily: report.daily || [], standards: report.standards || {},
      provider: { name: report.provider.name, summary: report.provider.summary },
      operators: report.operators.map(row => {
        // A former provider can see its own performance, never the operator's current roster status.
        const pending = row.providerId === providerId && row.currentAssignment === true
          && !row.activityOnly && row.hasProviderActivity === false;
        return { id: row.id, name: row.name, summary: row.summary, pending,
          ...(pending ? { warehouseStatus: row.roster?.linked ? row.roster.status || null : null } : {}) };
      }), refreshedAt: report.refreshedAt });
  }));
  app.get('/api/provider/performance/closures', reporting(async (req,res,context) => {
    const { divisionId, providerId, division, history, version, header } = context;
    if (division.code !== 'DIV_13') throw new StatementError('Route estimates are unavailable for this division.',404);
    const period = dates(req.query,division);
    await context.checkActivity(period);
    const cycles = new Set();
    for (let year = Number(period.from.slice(0,4)); year <= Number(period.to.slice(0,4)); year++) {
      for (const cycle of generatePayCycles(year)) {
        if (cycle.startDate <= period.to && cycle.endDate >= period.from) cycles.add(cycle.id);
      }
    }
    const inputs = await database.providerFinanceInputs(divisionId,providerId,[...cycles]);
    const token = version(['route-closures',period,inputs.revisions.map(row => row.id),inputs.library,inputs.holidays,inputs.corrections]);
    if (sourceSync?.version && req.query.version === token) return res.json({unchanged:true,version:token,activity:header.activity});
    const report = await warehouse.providerClosures(divisionId,providerId,period,history,
      cycle => providerStatementOptions(division,providerId,cycle,inputs));
    if (!report) throw new StatementError('This performance profile is not available.',404);
    res.json({...report,profile:header.profile,period,version:token,activity:header.activity});
  }));
  app.get('/api/provider/performance/trips', reporting(async (req, res, context) => {
    const { divisionId, providerId, division, history, version } = context;
    const period = dates(req.query, division);
    const { operator, page = '1' } = req.query;
    if (typeof operator !== 'string' || !/^[a-f\d]{24}$/.test(operator) || typeof page !== 'string' || !/^[1-9]\d{0,3}$/.test(page)) {
      throw new StatementError('Choose an operator and a valid page.');
    }
    const currentFrom = await context.checkActivity(period);
    const token = version(['trips', operator, period, page]);
    if (sourceSync?.version && req.query.version === token) return res.json({ unchanged: true, version: token, activity: context.header.activity });
    const trips = await warehouse.providerTrips(divisionId, providerId, operator, period, history, currentFrom);
    if (!trips) throw new StatementError('Operator unavailable for this profile.', 404);
    const size = 40, pages = Math.max(1, Math.ceil(trips.length / size)), current = Math.min(Number(page), pages);
    const numbered = statementTripDetails(trips.map(row => ({ ...row, sourceId: row.reference }))).reverse();
    const localClock = value => typeof value === 'string' && /^\d{1,2}:\d\d(:\d\d)?(\s?[ap]m)?$/i.test(value) ? value : null;
    res.json({ version: token, activity: context.header.activity, total: trips.length, pages, page: current,
      trips: numbered.slice((current - 1) * size, current * size).map(row => ({
        date: row.date, route: row.route, reference: row.shortId, status: row.status, miles: row.miles,
        requestedAt: row.requestedPickupAt, scheduledAt: row.scheduledPickupAt, pickupAt: row.actualPickupAt, dropoffAt: row.actualDropoffAt,
        scheduledTime: localClock(row.scheduledPickupTime), pickupTime: localClock(row.actualPickupTime), dropoffTime: localClock(row.actualDropoffTime),
      })) });
  }));
  app.get('/api/provider/financials', reporting(async (req, res, context) => {
    const { divisionId, providerId, division, history, version, header, links } = context;
    if (!WORKSPACE_DIVISION_CODES.includes(division.code)) throw new StatementError('Financials are unavailable for this division.', 404);
    const cycles = [];
    for (let year = Number(history.from.slice(0, 4)); year <= Number(history.to.slice(0, 4)); year++) {
      cycles.push(...generatePayCycles(year).filter(row => row.startDate.startsWith(String(year))
        && row.startDate >= history.from && row.startDate <= history.to)
        .map(({ id, startDate, endDate }) => ({ id, startDate, endDate })));
    }
    cycles.reverse();
    const cycle = req.query.cycle === undefined ? cycles[0] : cycles.find(row => row.id === req.query.cycle);
    if (!cycle) throw new StatementError('Choose an available financial cycle.');
    await context.checkActivity({ to: cycle.endDate });
    const inputs = await database.providerFinanceInputs(divisionId, providerId, cycle.id);
    let lynxVersion;
    if (division.code === 'DIV_6') {
      const [tickets, standbyReviews, fuel] = await Promise.all([
        database.getTickets(divisionId, cycle.id), database.getStandbyReviews(divisionId, cycle.id),
        database.readOrlandoFuel(cycle.startDate, cycle.endDate),
      ]);
      inputs.lynx = { tickets, standbyReviews };
      lynxVersion = [tickets?.id, standbyReviews.map(row => row.id), fuel.map(row => [row.date, row.price])];
    }
    const token = version(['financials', cycle.id, inputs.releaseId, inputs.revisions.map(row => row.id),
      inputs.holiday?.id, inputs.corrections.map(row => row.id), inputs.manualAdjustments, lynxVersion]);
    if (sourceSync?.version && req.query.version === token) return res.json({ unchanged: true, version: token, activity: header.activity });
    const current = await calculateProviderFinancials({ warehouse, division, providerId, cycle, history, inputs });
    const pushed = inputs.releaseId ? await database.releasedStatement(inputs.releaseId, links) : null;
    if (pushed && (pushed.superseded || pushed.release.id !== inputs.releaseId || pushed.cycle.id !== cycle.id
      || pushed.division.id !== divisionId || pushed.payee?.type !== 'provider' || pushed.payee.id !== providerId
      || !pushed.review || pushed.review.id !== pushed.release.reviewId || pushed.review.contentHash !== pushed.contentHash)) {
      throw new StatementError('Accounting updated this cycle. Please refresh.', 409);
    }
    const through = cycle.endDate < history.to ? cycle.endDate : history.to;
    const report = providerFinancialReport(current, pushed, providerId, through);
    const unavailable = current.financial?.status !== 'available';
    res.json({ ...header, provider: { name: current.payee.name }, cycles, cycle, through, asOf: history.to,
      version: unavailable ? null : token, unavailable,
      pushedAt: pushed?.release.at || null, ...report });
  }));
  app.get('/api/provider/statements', wrap(async (req, res, links) => res.json({ statements: await database.releasedStatements(links) })));
  app.get('/api/provider/statements/:id', wrap(async (req, res, links) => res.json(providerDocument(await database.releasedStatement(req.params.id, links)))));
  app.post('/api/provider/statements/:id/approve', wrap(async (req, res, links) => res.json(await database.approveStatement(req.params.id, links, req.session.user, now()))));
  app.get('/api/provider/statement-questions', wrap(async (req, res, links) => res.json({ questions: await database.statementQuestions({ links }) })));
  app.post('/api/provider/statements/:id/questions', wrap(async (req, res, links) => res.status(201).json(await database.askStatementQuestion(req.params.id, links, req.body, req.session.user, now()))));
  app.post('/api/provider/statement-questions/:id/replies', wrap(async (req, res, links) => res.status(201).json(await database.replyStatementQuestion(req.params.id, { links }, req.body, req.session.user, now()))));
}
