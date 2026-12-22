import { randomUUID } from 'node:crypto';
import { StatementError, statementTerms } from '../domain/provider-statements.js';
import { retainReviewedUberStandards } from '../domain/calculation-engine.js';
import { currentCalendarDate } from '../domain/pay-cycles.js';
import { currentStatements, statementStream, statementPayee, statementReadiness } from '../domain/statement-readiness.js';
import { isIndependentGroup, statementRelatedOperator } from '../domain/payees.js';
import { hasStatementData, hasStatementService, requiresService, statementPerformance } from '../domain/statement-activity.js';
import { contractHoursAreCurrent } from '../domain/contract-hours-amendments.js';
import { standbyCurrent } from '../domain/lynx-standby.js';
import { currentTickets } from '../domain/returned-tickets.js';
import { holidaysAreCurrent } from '../domain/statement-holidays.js';
import { statementHoursAreCurrent } from '../domain/statement-hours-corrections.js';

const fail = (message, status = 400) => { throw new StatementError(message, status); };
const who = actor => ({ id: actor.id, name: actor.displayName || actor.username, role: actor.role || 'staff' });
const reviewFor = (data, id) => (data.statementReviews || []).filter(row => row.statementId === id
  && !(data.statementReviewInvalidations || []).some(item => item.reviewId === row.id)
  && row.contentHash === (data.statements || []).find(statement => statement.id === id)?.contentHash).at(-1) || null;
const releaseFor = (data, stream) => (data.statementReleases || []).filter(row => row.stream === stream).at(-1) || null;
const recallFor = (data, id) => (data.statementRecalls || []).find(row => row.releaseId === id) || null;
const approvalFor = (data, id) => (data.statementApprovals || []).find(row => row.releaseId === id) || null;
// Approval belongs to one delivery, never to the payee or a later draft.
function finalizedRelease(data, stream) {
  const release = releaseFor(data, stream);
  return release && !recallFor(data, release.id) && approvalFor(data, release.id) ? release : null;
}
export function assertNotFinalized(data, statement) {
  if (statement && finalizedRelease(data, statementStream(statement))) {
    fail('This VDP is ready for payment. Reopen it in Finalized before making corrections.', 409);
  }
}
const activeAccount = (data, statement) => (data.users || []).some(user => user.role === 'provider' && user.active !== false && user.links?.some(link => link.divisionId === statement.division.id && link.providerId === statement.provider.id));
// A pre-change draft cannot keep an accounting review earned under the
// superseded rule. Statements already delivered retain their original terms.
const obsoleteIncentiveDraft = (data, statement) => statement.division.code === 'DIV_13'
  && [statement, ...(statement.recipientSections || [])].some(row => row.calculation?.additionalServicePolicy === 'div13_core_first_v1')
  && !(data.statementReleases || []).some(release => release.statementId === statement.id);
const assertCurrent = (data, statement) => {
  assertNotFinalized(data, statement);
  if (obsoleteIncentiveDraft(data, statement)) fail('Schedule A incentive hours changed. Refresh this VDP and review the recalculated draft.', 409);
  if (!contractHoursAreCurrent(statement, data.calculationRevisions || [])) fail('Schedule A rates, route windows or contracted hours changed. Recalculate and review the current VDP.', 409);
  if (!standbyCurrent(statement,data.standbyReviews)) fail('Standby eligibility changed. Recalculate this VDP.',409);
  if (!currentTickets(statement, data.returnedTickets)) fail('Returned tickets changed. Recalculate the draft.',409);
  if (!holidaysAreCurrent(statement, data.statementHolidayCalculations)) fail('Holiday dates changed. Recalculate and review the current VDP.', 409);
  if (!statementHoursAreCurrent(statement, data.statementHoursCorrections)) fail('Contracted hours changed. Recalculate and review the current VDP.', 409);
  if (!currentStatements(data, statement.division.id, statement.cycle.id).some(row => row.id === statement.id)) fail('A newer calculation exists. Open and review the current VDP.', 409);
  if (data.calculationLibrary && statement.selection) {
    const payee = statementPayee(statement);
    const terms = statementTerms(retainReviewedUberStandards(data.calculationLibrary), data.calculationRevisions || [], statement.division, statement.cycle,
      statement.selection.scheduleId || '', payee.type === 'provider' ? payee.id : null, payee.type === 'operator' ? payee.id : null);
    if (JSON.stringify(terms) !== JSON.stringify(statement.terms)) fail('Contract settings changed. Recalculate and review the current VDP.', 409);
  }
};
const getStatement = (data, divisionId, id) => (data.statements || []).find(row => row.id === id && row.division.id === divisionId) || fail('Statement not found.', 404);
const autoApprovals = (data, now, enabledDivisionCodes, divisionIds = null) => {
  const date = currentCalendarDate(now), additions = [];
  for (const release of data.statementReleases || []) {
    if (divisionIds && !divisionIds.includes(release.divisionId)) continue;
    if (releaseFor(data, release.stream)?.id !== release.id || approvalFor(data, release.id) || recallFor(data, release.id)) continue;
    const statement = getStatement(data, release.divisionId, release.statementId);
    if (enabledDivisionCodes && !enabledDivisionCodes.includes(statement.division.code)) continue;
    // A date is inclusive through the end of the day in Finance's calendar.
    // Open conversations deliberately do not defer automatic approval.
    if (statement.cycle.submissionCloseDate < date) additions.push({ id: randomUUID(), releaseId: release.id, method: 'automatic', at: now.toISOString(), deadline: statement.cycle.submissionCloseDate, timezone: 'America/New_York' });
  }
  return additions.length ? { ...data, statementApprovals: [...(data.statementApprovals || []), ...additions] } : data;
};
const cleanText = (value, max, label) => typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : fail(`Enter ${label} up to ${max} characters.`);
const pendingReleaseIds = (data, divisionIds = null) => {
  const latest = new Map((data.statementReleases || []).map(row => [row.stream, row]));
  const approved = new Set((data.statementApprovals || []).map(row => row.releaseId));
  return [...latest.values()].filter(row => (!divisionIds || divisionIds.includes(row.divisionId)) && !approved.has(row.id) && !recallFor(data, row.id)).map(row => row.statementId);
};
const releaseScope = (releaseId, links) => data => ({ ids: (data.statementReleases || [])
  .filter(row => (!releaseId || row.id === releaseId) && links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId)).map(row => row.statementId) });
export const STATEMENT_ASPECTS = ['Service', 'TUI / incentives', 'Fuel', 'Leases', 'Adjustments / tolls', 'Other'];

export function statementWorkflow(read, update, readApprovalState = read, { enabledDivisionCodes = null } = {}) {
  async function reviewScope(divisionId, ids) {
    // IDs refer to immutable snapshots. Resolve their streams first, then read
    // every version and the current heads again under the project write lock.
    const state = await read({ ids }, { summary: true });
    const streams = (state.statements || []).filter(row => row.division.id === divisionId && ids.includes(row.id)).map(row => ({
      divisionId, cycleId: row.cycle.id, payeeId: statementPayee(row).id, payeeType: statementPayee(row).type,
    }));
    return data => ({ any: [...streams, { ids: pendingReleaseIds(data) }] });
  }
  return {
    async statementDelivery(divisionId, statementId) {
      const data = await read({ ids: [] });
      const release = (data.statementReleases || []).filter(row => row.divisionId === divisionId && row.statementId === statementId).at(-1);
      if (!release) return {};
      return { status: 'released', release: { ...release, recall: recallFor(data, release.id) },
        review: (data.statementReviews || []).find(row => row.id === release.reviewId), approval: approvalFor(data, release.id) };
    },
    async autoApproveStatements(now = new Date()) {
      const state = await readApprovalState();
      if (!(state.statementReleases || []).some(release => !approvalFor(state, release.id) && !recallFor(state, release.id) && releaseFor(state, release.stream)?.id === release.id)) return;
      let divisionIds = null;
      if (enabledDivisionCodes) {
        // Do not load every paused statement body on the minute timer. Resolve
        // enabled division IDs from compact stored summaries before the write.
        const pendingIds = pendingReleaseIds(state), pendingSet = new Set(pendingIds);
        const pending = await read({ ids: pendingIds }, { summary: true });
        divisionIds = [...new Set((pending.statements || []).filter(row => pendingSet.has(row.id) && enabledDivisionCodes.includes(row.division.code)).map(row => row.division.id))];
        if (!divisionIds.length) return;
      }
      await update(data => autoApprovals(data, now, enabledDivisionCodes, divisionIds), data => ({ ids: pendingReleaseIds(data, divisionIds) }));
    },
    async statementQueue(divisionId, cycleId) {
      const data = await read({ divisionId, cycleId }, { summary: true });
      return currentStatements(data, divisionId, cycleId).map(statement => {
        const finalized = finalizedRelease(data, statementStream(statement));
        if (finalized) return getStatement(data, divisionId, finalized.statementId);
        if (!requiresService(statement) || hasStatementService(statement)) return statement;
        const release = releaseFor(data, statementStream(statement));
        return release ? (data.statements || []).find(row => row.id === release.statementId) || statement : statement;
      }).filter(statement => {
        // Delivered/approved history remains accessible, including after recall.
        if (releaseFor(data, statementStream(statement))?.statementId === statement.id) return true;
        if (requiresService(statement)) return hasStatementService(statement);
        return hasStatementData(statement) || reviewFor(data, statement.id) || releaseFor(data, statementStream(statement));
      }).map(statement => {
        const readyForPayment = !!finalizedRelease(data, statementStream(statement));
        const hoursChanged = !readyForPayment && (!contractHoursAreCurrent(statement, data.calculationRevisions || []) || !statementHoursAreCurrent(statement, data.statementHoursCorrections));
        const holidaysChanged = !readyForPayment && !holidaysAreCurrent(statement, data.statementHolidayCalculations);
        const incentiveChanged = obsoleteIncentiveDraft(data, statement);
        const ticketsChanged = !readyForPayment && !currentTickets(statement, data.returnedTickets);
        const needsRefresh = (!readyForPayment && !standbyCurrent(statement,data.standbyReviews)) || ticketsChanged || hoursChanged || holidaysChanged || incentiveChanged;
        const compassHoursReview = !readyForPayment && [statement, ...(statement.recipientSections || [])].some(section =>
          (section.weekly || []).some(week => week.commitment?.compassComparison?.status === 'different'));
        const stream = statementStream(statement), review = needsRefresh ? null : reviewFor(data, statement.id), release = releaseFor(data, stream), recall = release && recallFor(data, release.id);
        const readiness = statementReadiness(statement), payee = statementPayee(statement);
        const relatedOperator = statement.relatedOperator || statementRelatedOperator(statement);
        if (needsRefresh) readiness.ready = false;
        if (readyForPayment && review) readiness.amountCents = review.amountCents;
        return { id: statement.id, version: statement.version, contentHash: statement.contentHash, payee, cycle: statement.cycle, ...statementPerformance(statement),
          ...(statement.payeeTransition ? { payeeTransition: structuredClone(statement.payeeTransition) } : {}),
          ...(relatedOperator ? { relatedOperator } : {}),
          readyForPayment, readiness, review, hoursChanged, holidaysChanged, ...(ticketsChanged ? { ticketsChanged } : {}), ...(incentiveChanged ? { incentiveChanged } : {}), compassHoursReview, release: release ? { ...release, approval: approvalFor(data, release.id), recall, current: !recall && release.statementId === statement.id } : null,
          portalAvailable: payee.type === 'provider' && !isIndependentGroup(payee.name, statement.division.code) && activeAccount(data, statement),
          questionCount: (data.statementQuestions || []).filter(row => row.stream === stream && row.status !== 'resolved').length,
          status: needsRefresh ? 'needs_refresh' : !recall && release?.statementId === statement.id ? approvalFor(data, release.id) ? 'approved' : 'released' : review ? 'reviewed' : readiness.ready ? 'ready' : 'needs_data',
        };
      }).sort((a, b) => a.payee.name.localeCompare(b.payee.name));
    },
    async reviewStatement(divisionId, input, actor, now = new Date()) {
      let saved;
      const scope = await reviewScope(divisionId, [input?.statementId].filter(Boolean));
      await update(data => {
        if (Object.keys(input || {}).some(key => !['statementId', 'contentHash'].includes(key))) fail('Accounting review does not accept manual amounts or corrections.');
        const statement = getStatement(data, divisionId, input?.statementId);
        assertCurrent(data, statement);
        if (!hasStatementData(statement)) fail('There is no reported activity or financial record to include in a VDP for this cycle.', 409);
        if (requiresService(statement) && !hasStatementService(statement)) fail('There are no reported trips or worked hours to include in a VDP for this cycle.', 409);
        if (statement.contentHash !== input.contentHash) fail('This calculation changed. Refresh before reviewing.', 409);
        const readiness = statementReadiness(statement);
        if (!readiness.ready) fail('Resolve the reported calculation gaps and refresh before marking this VDP reviewed.', 409);
        saved = reviewFor(data, statement.id);
        if (saved) return data;
        saved = { id: randomUUID(), statementId: statement.id, contentHash: statement.contentHash, amountCents: readiness.amountCents, at: now.toISOString(), by: who(actor) };
        return { ...data, statementReviews: [...(data.statementReviews || []), saved] };
      }, scope); return structuredClone(saved);
    },
    async releaseStatements(divisionId, entries, actor, now = new Date()) {
      let results;
      const scope = await reviewScope(divisionId, Array.isArray(entries) ? entries.map(row => row?.statementId).filter(Boolean) : []);
      await update(data => {
        if (!Array.isArray(entries) || !entries.length || entries.length > 500 || entries.some(row => !row || typeof row.statementId !== 'string' || typeof row.reviewId !== 'string' || Object.keys(row).some(key => !['statementId', 'reviewId'].includes(key))) || new Set(entries.map(row => row.statementId)).size !== entries.length) fail('Choose 1 to 500 different reviewed VDPs. Release does not accept manual amounts or corrections.');
        const additions = [];
        results = entries.map(input => {
          const statement = getStatement(data, divisionId, input.statementId); assertCurrent(data, statement);
          const payee = statementPayee(statement), review = reviewFor(data, statement.id);
          if (payee.type !== 'provider' || isIndependentGroup(payee.name, statement.division.code)) fail('Independent operator VDPs stay internal. Only provider statements can be pushed to a portal.');
          if (!review || review.id !== input.reviewId || review.contentHash !== statement.contentHash || !statementReadiness(statement).ready) fail('Every selected VDP must have a current accounting review.', 409);
          if (!activeAccount(data, statement)) fail(`${payee.name} needs an active provider portal account before release.`, 409);
          const stream = statementStream(statement), previous = releaseFor(data, stream);
          if (previous?.statementId === statement.id && previous.reviewId === review.id && !recallFor(data, previous.id)) return previous;
          const release = { id: randomUUID(), stream, divisionId, providerId: payee.id, statementId: statement.id, reviewId: review.id,
            at: now.toISOString(), by: who(actor), supersedesId: previous?.id || null };
          additions.push(release); return release;
        });
        return autoApprovals(additions.length ? { ...data, statementReleases: [...(data.statementReleases || []), ...additions] } : data, now, enabledDivisionCodes);
      }, scope); return structuredClone(results);
    },
    async recallStatement(divisionId, releaseId, actor, now = new Date()) {
      let saved;
      await update(data => {
        const release = (data.statementReleases || []).find(row => row.id === releaseId && row.divisionId === divisionId);
        if (!release) fail('Released VDP not found.', 404);
        if (approvalFor(data, release.id)) fail('Approved VDPs must be reopened from Finalized.', 409);
        saved = recallFor(data, release.id);
        if (saved) return data;
        if (releaseFor(data, release.stream)?.id !== release.id) fail('Only the current pushed VDP can be pulled back.', 409);
        saved = { id: randomUUID(), releaseId: release.id, statementId: release.statementId, at: now.toISOString(), by: who(actor) };
        return { ...data, statementRecalls: [...(data.statementRecalls || []), saved] };
      }, { ids: [] });
      return structuredClone(saved);
    },
    async reopenStatement(divisionId, releaseId, input, actor, now = new Date()) {
      const reason = cleanText(input?.reason, 500, 'a reason for reopening');
      if (Object.keys(input).some(key => !['approvalId','reason'].includes(key))) fail('Only an approval and reason can be submitted.');
      let saved;
      await update(data => {
        const release = data.statementReleases?.find(row => row.id === releaseId && row.divisionId === divisionId);
        if (!release) fail('Released VDP not found.', 404);
        const approval = approvalFor(data, releaseId);
        if (!approval || approval.id !== input.approvalId || finalizedRelease(data, release.stream)?.id !== releaseId) {
          fail('This VDP is no longer finalized. Refresh the list before continuing.', 409);
        }
        const original = getStatement(data, divisionId, release.statementId);
        const stream = data.statements.filter(row => statementStream(row) === release.stream);
        const released = new Set(data.statementReleases.map(row => row.statementId));
        // A newer calculation may already exist if the source changed while the provider was reviewing.
        const current = currentStatements(data, divisionId, original.cycle.id).find(row => statementStream(row) === release.stream);
        const working = current && !released.has(current.id) ? current : stream.find(row => !released.has(row.id));
        const at = now.toISOString(), by = who(actor);
        const draft = working || { ...original, id:randomUUID(), status:'draft',
          version:Math.max(...stream.map(row => row.version || 0)) + 1, createdAt:at, createdBy:by, updatedAt:at, updatedBy:by };
        saved = { id:randomUUID(), releaseId, statementId:original.id, approvalId:approval.id,
          draftId:draft.id, reason, at, by };
        const review = reviewFor(data, draft.id);
        return { ...data, statements:working ? data.statements : [...data.statements,draft],
          statementHeads:[...(data.statementHeads || []).filter(row => row.stream !== release.stream),
            { stream:release.stream, statementId:draft.id }],
          statementRecalls:[...(data.statementRecalls || []),saved],
          ...(review ? {statementReviewInvalidations:[...(data.statementReviewInvalidations || []),
            {reviewId:review.id, at, reason:'Reopened for correction', contentHash:draft.contentHash}]} : {}) };
      }, data => {
        const release = data.statementReleases?.find(row => row.id === releaseId && row.divisionId === divisionId);
        return release ? {divisionId, payeeType:'provider', payeeId:release.providerId, cycleId:release.stream.split(':').at(-1)} : {ids:[]};
      });
      return structuredClone(saved);
    },
    async releasedStatements(links) {
      const data = await read(releaseScope(null, links), { summary: true });
      return (data.statementReleases || []).filter(row => !recallFor(data, row.id) && links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId)).map(release => {
        const statement = getStatement(data, release.divisionId, release.statementId), review = reviewFor(data, release.statementId);
        return { ...release, cycle: statement.cycle, provider: statement.provider, division: statement.division, version: statement.version,
          amountCents: review.amountCents, approval: approvalFor(data, release.id), superseded: releaseFor(data, release.stream)?.id !== release.id };
      }).sort((a, b) => b.at.localeCompare(a.at));
    },
    async releasedStatement(releaseId, links) {
      const data = await read(releaseScope(releaseId, links)), release = (data.statementReleases || []).find(row => row.id === releaseId && links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId));
      if (!release || recallFor(data, release.id)) fail('This released VDP is not available.', 404);
      const statement = getStatement(data, release.divisionId, release.statementId);
      if (statementPayee(statement).type !== 'provider') fail('This released VDP is not available.', 404);
      return { ...structuredClone(statement), status: 'released', release, review: reviewFor(data, statement.id), approval: approvalFor(data, release.id), superseded: releaseFor(data, release.stream)?.id !== release.id };
    },
    async approveStatement(releaseId, links, actor, now = new Date()) {
      let approval;
      await update(original => {
        const data = autoApprovals(original, now, enabledDivisionCodes);
        const release = (data.statementReleases || []).find(row => row.id === releaseId && links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId));
        if (!release || recallFor(data, releaseId) || releaseFor(data, release.stream)?.id !== releaseId) fail('Open the current released version before approving.', 409);
        approval = approvalFor(data, releaseId);
        if (approval) return data;
        approval = { id: randomUUID(), releaseId, method: 'provider', at: now.toISOString(), by: who(actor) };
        return { ...data, statementApprovals: [...(data.statementApprovals || []), approval] };
      }, data => ({ ids: pendingReleaseIds(data) })); return structuredClone(approval);
    },
    async statementQuestions({ divisionId, links, stream } = {}) {
      const data = await read({ ids: [] });
      return (data.statementQuestions || []).filter(row => (!divisionId || row.divisionId === divisionId) && (!stream || row.stream === stream)
        && (!links || links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId))).map(row => structuredClone(row)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async askStatementQuestion(releaseId, links, input, actor, now = new Date()) {
      let question;
      await update(data => {
        const release = (data.statementReleases || []).find(row => row.id === releaseId && links.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId));
        if (!release || recallFor(data, releaseId)) fail('Open one of your released VDPs to ask accounting a question.', 404);
        if (!STATEMENT_ASPECTS.includes(input.aspect)) fail('Choose the part of the VDP your question concerns.');
        const statement = getStatement(data, release.divisionId, release.statementId), at = now.toISOString();
        question = { id: randomUUID(), version: 1, releaseId, statementId: statement.id, statementVersion: statement.version,
          stream: release.stream, divisionId: release.divisionId, providerId: release.providerId, providerName: statement.provider.name, cycle: statement.cycle,
          aspect: input.aspect, subject: cleanText(input.subject, 120, 'a subject'), status: 'awaiting_accounting', createdAt: at, updatedAt: at,
          messages: [{ id: randomUUID(), body: cleanText(input.message, 4000, 'your question'), at, by: who(actor) }] };
        return { ...data, statementQuestions: [...(data.statementQuestions || []), question] };
      }, releaseScope(releaseId, links)); return structuredClone(question);
    },
    async replyStatementQuestion(id, access, input, actor, now = new Date()) {
      let saved;
      await update(data => {
        const old = (data.statementQuestions || []).find(row => row.id === id && (access.divisionId ? row.divisionId === access.divisionId : access.links?.some(link => link.divisionId === row.divisionId && link.providerId === row.providerId)));
        if (!old) fail('Question not found.', 404);
        if (old.version !== input.expectedVersion) fail('This conversation changed. Refresh before replying.', 409);
        const at = now.toISOString(), provider = actor.role === 'provider';
        if (!provider && input.status && !['awaiting_provider', 'resolved'].includes(input.status)) fail('Choose a valid conversation status.');
        saved = { ...old, version: old.version + 1, updatedAt: at, status: provider ? 'awaiting_accounting' : input.status || 'awaiting_provider',
          messages: [...old.messages, { id: randomUUID(), body: cleanText(input.message, 4000, 'your reply'), at, by: who(actor) }] };
        return { ...data, statementQuestions: data.statementQuestions.map(row => row.id === id ? saved : row) };
      }, { ids: [] }); return structuredClone(saved);
    },
  };
}
