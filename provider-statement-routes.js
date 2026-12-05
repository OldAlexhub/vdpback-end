import { StatementError } from './domain/provider-statements.js';
import { reportingPeriod } from './domain/warehouse-performance.js';
import { isIndependentGroup } from './domain/payees.js';

function providerDocument(statement) {
  const { contentHash, selection, createdBy, pending, ...visible } = statement;
  visible.terms = statement.terms.map(({ key, ...term }) => ({ ...term,
    schedule: Object.fromEntries(Object.entries(term.schedule).filter(([key]) => !['source', 'notes', 'reviewNotes', 'contractReference', 'handover', 'revisionId'].includes(key))),
    agreement: { id: term.agreement.id, name: term.agreement.name },
  }));
  if (visible.calculation) visible.calculation = { ...visible.calculation, gaps: [], tui: visible.calculation.tui ? { ...visible.calculation.tui, rows: [] } : null };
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
  app.get('/api/provider/statements', wrap(async (req, res, links) => res.json({ statements: await database.releasedStatements(links) })));
  app.get('/api/provider/statements/:id', wrap(async (req, res, links) => res.json(providerDocument(await database.releasedStatement(req.params.id, links)))));
  app.post('/api/provider/statements/:id/approve', wrap(async (req, res, links) => res.json(await database.approveStatement(req.params.id, links, req.session.user, now()))));
  app.get('/api/provider/statement-questions', wrap(async (req, res, links) => res.json({ questions: await database.statementQuestions({ links }) })));
  app.post('/api/provider/statements/:id/questions', wrap(async (req, res, links) => res.status(201).json(await database.askStatementQuestion(req.params.id, links, req.body, req.session.user, now()))));
  app.post('/api/provider/statement-questions/:id/replies', wrap(async (req, res, links) => res.status(201).json(await database.replyStatementQuestion(req.params.id, { links }, req.body, req.session.user, now()))));
}
