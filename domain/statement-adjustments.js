import { createHash, randomUUID } from 'node:crypto';
import { StatementError } from './provider-statements.js';
import { statementPayee, statementStream } from './statement-readiness.js';
import { isIndependentGroup } from './payees.js';

const owns = (payee, event) => payee.type === event.payeeType && payee.id === event.payeeId;
const parts = statement => statement.recipientSections || [statement];
const eventsFor = (statement, events = []) => events.filter(event =>
  event.divisionId === statement.division.id && event.cycleId === statement.cycle.id
  && parts(statement).some(section => owns(statementPayee(section), event)));

export function checkAdjustmentHistory(statement, events) {
  const ids = statement.adjustmentIds || [];
  const expected = eventsFor(statement, events);
  if (expected.length !== ids.length || expected.some((event,i) => event.id !== ids[i])) {
    throw new StatementError('Adjustments changed. Reopen the current VDP before continuing.', 409);
  }
}

const lineId = event => 'manual:' + event.id;
const toLine = event => ({ id: lineId(event), date: event.date, type: event.description,
  category: 'manual', treatment: event.kind === 'credit' ? 'credit' : 'deduction', amountCents: event.amountCents });

export function manualLines(events = []) {
  const voided = new Set(events.filter(row => row.kind === 'void').map(row => row.voids));
  return events.filter(row => row.kind !== 'void' && !voided.has(row.id)).map(toLine);
}

function addCents(value, change) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(value + change)) throw new StatementError('Adjustment exceeds the supported statement amount.');
  return value + change;
}

// Apply to the accounting totals only. Source adjustments, service income,
// contract terms, TUI, lease and toll calculations are already complete.
function applyEntry(statement, event) {
  const reverse = event.kind === 'void';
  const adjustments = statement.adjustments || [];
  const line = reverse ? adjustments.find(row => row.category === 'manual' && row.id === 'manual:' + event.voids) : toLine(event);
  if (!line || !statement.calculation || !statement.totals) throw new StatementError('Refresh this VDP before adjusting it.', 409);
  const credit = line.treatment === 'credit', field = credit ? 'creditsCents' : 'deductionsCents';
  const delta = reverse ? -line.amountCents : line.amountCents;
  return { ...statement,
    adjustments: reverse ? adjustments.filter(row => row.id !== line.id) : [...adjustments,line],
    totals: { ...statement.totals, [field]: addCents(statement.totals[field], delta) },
    calculation: { ...statement.calculation,
      knownSubtotalCents: addCents(statement.calculation.knownSubtotalCents, credit ? delta : -delta) },
  };
}

// Replay the same ordered events on every source refresh. A void is a new
// revision even if the subtotal returns to a previously reviewed value.
export function applyStatementAdjustments(statement, events) {
  const applied = new Set(statement.adjustmentIds || []);
  let draft = statement;
  const scoped = eventsFor(statement, events);
  const voided = new Set(scoped.filter(row => row.kind === 'void').map(row => row.voids));
  for (const event of scoped) {
    if (applied.has(event.id)) continue;
    const section = parts(draft).find(row => owns(statementPayee(row),event));
    const range = section.servicePeriod;
    if (range && event.kind !== 'void' && !voided.has(event.id) && (event.date < range.from || event.date > range.to)) {
      throw new StatementError('An adjustment falls outside the updated recipient service dates. Review the adjustment before refreshing.',409);
    }
    const next = applyEntry(draft,event);
    if (draft.recipientSections) next.recipientSections = draft.recipientSections.map(row => row === section ? applyEntry(row,event) : row);
    applied.add(event.id);
    draft = { ...next, adjustmentIds: [...applied],
      contentHash: createHash('sha256').update(JSON.stringify([draft.contentHash,event.id,event.kind,event.date,
        event.payeeType,event.payeeId,event.amountCents,event.description,event.voids])).digest('hex') };
  }
  return draft;
}

function description(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 180 || /[\x00-\x1f\x7f]/.test(text)) throw new StatementError('Enter a single line of 1 to 180 characters.');
  return text;
}

export function postAdjustment(data, divisionId, input, actor, now) {
  const keys = ['statementId','contentHash','kind','payeeType','payeeId',
    ...(input?.kind === 'void' ? ['voids','reason'] : ['date','amountCents','description'])];
  if (!input || Object.keys(input).some(key => !keys.includes(key)) || !['credit','charge','void'].includes(input.kind)) {
    throw new StatementError('Choose a credit, charge or void.');
  }
  const draft = data.statements?.find(row => row.division.id === divisionId && row.id === input.statementId);
  if (!draft || draft.division.code !== 'DIV_13') throw new StatementError('Choose a Division 13 statement.',404);
  if (draft.status !== 'draft' || !input.contentHash || input.contentHash !== draft.contentHash ||
      !data.statementHeads?.some(head => head.stream === statementStream(draft) && head.statementId === draft.id) ||
      data.statementReleases?.some(release => release.statementId === draft.id)) {
    throw new StatementError('Only the current unreleased draft can be adjusted. Reopen it and try again.',409);
  }
  const section = parts(draft).find(row => owns(statementPayee(row), input));
  if (!section || (input.payeeType === 'provider' && isIndependentGroup(statementPayee(section).name, draft.division.code))) {
    throw new StatementError('Choose a recipient on this statement.');
  }
  const history = data.statementAdjustments || [];
  checkAdjustmentHistory(draft,history);
  const event = { id: randomUUID(), statementId:draft.id, divisionId, cycleId:draft.cycle.id,
    payeeType:input.payeeType, payeeId:input.payeeId, kind:input.kind, previousHash:draft.contentHash,
    createdAt:now.toISOString(), createdBy:{ id:actor.id, name:actor.displayName || actor.username } };
  if (input.kind === 'void') {
    const original = eventsFor(draft,history).find(row => row.id === input.voids && row.kind !== 'void' && owns(statementPayee(section),row));
    if (!original || history.some(row => row.voids === original.id)) throw new StatementError('Choose an active manual adjustment on this draft.',409);
    Object.assign(event,{voids:original.id, date:original.date, reason:description(input.reason)});
  } else {
    const range = section.servicePeriod || {from:draft.cycle.startDate,to:draft.cycle.endDate};
    if (typeof input.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !Number.isFinite(Date.parse(input.date))
      || new Date(input.date).toISOString().slice(0,10) !== input.date || input.date < range.from || input.date > range.to) {
      throw new StatementError('Choose a date within this recipient’s service period.');
    }
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new StatementError('Enter a positive amount in dollars and cents.');
    Object.assign(event,{date:input.date, amountCents:input.amountCents, description:description(input.description)});
  }
  const next = { ...applyStatementAdjustments(draft,[event]), version:draft.version+1,
    updatedAt:event.createdAt,updatedBy:event.createdBy };
  const previous = data.statementReviewInvalidations || [];
  const invalidations = (data.statementReviews || []).filter(review => review.statementId === draft.id
    && !previous.some(row => row.reviewId === review.id)).map(review => ({reviewId:review.id,at:event.createdAt,
      reason:'Statement adjustment changed',contentHash:next.contentHash}));
  return { ...data, statements:data.statements.map(row => row.id === draft.id ? next : row),
    statementAdjustments:[...history,event],
    ...(invalidations.length ? {statementReviewInvalidations:[...previous,...invalidations]} : {}) };
}
