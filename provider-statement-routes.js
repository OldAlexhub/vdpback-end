import { StatementError } from './domain/provider-statements.js';
import { reportingPeriod } from './domain/warehouse-performance.js';
import { isIndependentGroup } from './domain/payees.js';

function providerDocument(statement) {
  const { contentHash, selection, createdBy, updatedBy, tollEvidence, pending, ...visible } = statement;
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

export function registerProviderStatementRoutes(app, { database, divisionDirectory, warehouse, now }) {
  async function linksFor(request) {
    const user = await database.findUser(request.session.user.username, 'provider');
    const divisions = await divisionDirectory.listDivisions(), links = [];
    for (const link of user.links || []) {
      const division = divisions.find(row => row.id === link.divisionId); if (!division) continue;
      const directory = await warehouse.directory(division.id, reportingPeriod({}, now(), division.serviceType));
      const provider = directory?.providers.find(row => row.id === link.providerId);
      if (provider && !isIndependentGroup(provider.name, division.code)) links.push({ divisionId: division.id, providerId: provider.id });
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
  app.get('/api/provider/performance', wrap(async (req, res, links) => {
    const divisions = await divisionDirectory.listDivisions();
    const profiles = links.map(link => ({ key: `${link.divisionId}:${link.providerId}`, divisionId: link.divisionId, providerId: link.providerId,
      divisionName: divisions.find(row => row.id === link.divisionId)?.name }));
    const selected = req.query.profile === undefined ? profiles[0] : profiles.find(row => row.key === req.query.profile);
    if (!selected) throw new StatementError('This performance profile is not available.', 404);
    const division = divisions.find(row => row.id === selected.divisionId);
    let period;
    try { period = reportingPeriod(req.query, now(), division.serviceType); }
    catch { throw new StatementError('Choose a valid reporting period.'); }
    const report = await warehouse.provider(selected.divisionId, selected.providerId, period, reportingPeriod({}, now(), division.serviceType));
    if (!report) throw new StatementError('This performance profile is not available.', 404);
    res.json({ profiles, profile: selected.key, period, division: { name: division.name, code: division.code, serviceType: division.serviceType },
      provider: { name: report.provider.name, summary: report.provider.summary },
      operators: report.operators.map(row => {
        // A former provider can see its own performance, never the operator's current roster status.
        const pending = row.providerId === selected.providerId && row.currentAssignment === true
          && !row.activityOnly && row.hasProviderActivity === false;
        return { id: row.id, name: row.name, summary: row.summary, pending,
          ...(pending ? { warehouseStatus: row.roster?.linked ? row.roster.status || null : null } : {}) };
      }), refreshedAt: report.refreshedAt });
  }));
  app.get('/api/provider/statements', wrap(async (req, res, links) => res.json({ statements: await database.releasedStatements(links) })));
  app.get('/api/provider/statements/:id', wrap(async (req, res, links) => res.json(providerDocument(await database.releasedStatement(req.params.id, links)))));
  app.post('/api/provider/statements/:id/approve', wrap(async (req, res, links) => res.json(await database.approveStatement(req.params.id, links, req.session.user, now()))));
  app.get('/api/provider/statement-questions', wrap(async (req, res, links) => res.json({ questions: await database.statementQuestions({ links }) })));
  app.post('/api/provider/statements/:id/questions', wrap(async (req, res, links) => res.status(201).json(await database.askStatementQuestion(req.params.id, links, req.body, req.session.user, now()))));
  app.post('/api/provider/statement-questions/:id/replies', wrap(async (req, res, links) => res.status(201).json(await database.replyStatementQuestion(req.params.id, { links }, req.body, req.session.user, now()))));
}
