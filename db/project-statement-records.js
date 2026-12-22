import { createHash } from 'node:crypto';
import { hasStatementData, hasStatementService, statementPerformance } from '../domain/statement-activity.js';
import { statementRelatedOperator } from '../domain/payees.js';

export const STATEMENT_SUMMARY_VERSION = 10;

export const statementRecordId = id => createHash('sha256').update(`statements:id:${id}`).digest('hex');
const escaped = value => JSON.stringify(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const objectId = (field, id) => `"${field}":\\{[^}]*"id":${escaped(id)}[,}]`;

const weeklySummary = week => ({ from: week.from,
  ...(week.standby?.some(r => r.key) ? { standby:week.standby.map(({key,reviewId}) => ({key,reviewId})) } : {}),
  commitment: {
  amendment: week.commitment?.amendment ? { id: week.commitment.amendment.id } : null,
  ...(week.commitment?.routeAmendmentId ? { routeAmendmentId: week.commitment.routeAmendmentId } : {}),
  ...(week.commitment?.rateAmendmentId ? { rateAmendmentId: week.commitment.rateAmendmentId } : {}),
  ...(week.commitment?.correction ? { correction: { id: week.commitment.correction.id } } : {}),
  ...(week.commitment?.compassComparison ? { compassComparison: { status: week.commitment.compassComparison.status } } : {}),
} });

// Search metadata is disposable; the immutable JSON remains the saved VDP.
// Older records are readable without a migration or rewriting their contents.
export function statementRecordMetadata(statement) {
  if (!statement?.division?.id || !statement?.cycle?.id) return {};
  const { id, version, status, createdAt, updatedAt, contentHash, division, provider, payee, cycle, calculation } = statement;
  const relatedOperator = statementRelatedOperator(statement);
  const summaryJson = JSON.stringify({ id, version, status, createdAt, updatedAt, contentHash, division, provider, payee, cycle, holidayCalculation: statement.holidayCalculation ? { id: statement.holidayCalculation.id } : null, hasStatementData: hasStatementData(statement),
    hasStatementService: hasStatementService(statement), ...statementPerformance(statement),
    ...(statement.returnedTickets ? { returnedTickets: { id: statement.returnedTickets.id } } : {}),
    ...(statement.payeeTransition ? { payeeTransition: statement.payeeTransition } : {}),
    ...(relatedOperator ? { relatedOperator } : {}),
    ...(statement.recipientSections ? { recipientSections: statement.recipientSections.map(section => ({ division: section.division, cycle: section.cycle, payee: section.payee,
      holidayCalculation: section.holidayCalculation ? { id: section.holidayCalculation.id } : null,
      ...(section.calculation?.additionalServicePolicy ? { calculation: { additionalServicePolicy: section.calculation.additionalServicePolicy } } : {}),
      weekly: (section.weekly || []).map(weeklySummary) })) } : {}),
    weekly: (statement.weekly || []).map(weeklySummary),
    ...(calculation ? { calculation: { additionalServicePolicy: calculation.additionalServicePolicy, knownSubtotalCents: calculation.knownSubtotalCents, gaps: calculation.gaps } } : {}) });
  return {
    statementScope: { divisionId: division.id, cycleId: cycle.id, payeeType: payee?.type || 'provider', payeeId: payee?.id || provider?.id },
    ...(Buffer.byteLength(summaryJson) <= 64 * 1024 ? { summaryJson, summaryVersion: STATEMENT_SUMMARY_VERSION } : {}),
  };
}

export function statementRecordFilter(scope) {
  if (scope.any) return scope.any.length ? { $or: scope.any.map(statementRecordFilter) } : { _id: { $in: [] } };
  if (scope.ids) return { _id: { $in: [...new Set(scope.ids)].map(statementRecordId) } };
  const indexed = {}, legacy = [];
  for (const [field, object] of [['divisionId', 'division'], ['cycleId', 'cycle']]) if (scope[field]) {
    indexed[`statementScope.${field}`] = scope[field];
    legacy.push({ json: { $regex: objectId(object, scope[field]) } });
  }
  if (scope.payeeId) {
    indexed['statementScope.payeeId'] = scope.payeeId;
    indexed['statementScope.payeeType'] = scope.payeeType || 'provider';
    const explicit = { $and: [{ json: { $regex: objectId('payee', scope.payeeId) } },
      { json: { $regex: `"payee":\\{[^}]*"type":${escaped(scope.payeeType || 'provider')}[,}]` } }] };
    legacy.push(scope.payeeType === 'operator' ? explicit : { $or: [explicit,
      { $and: [{ json: { $not: { $regex: '"payee":\\{' } } }, { json: { $regex: objectId('provider', scope.payeeId) } }] }] });
  }
  if (!legacy.length) throw new Error('A saved-statement read must select a division, recipient or statement ID.');
  return { $or: [indexed, { $and: [{ statementScope: { $exists: false } }, ...legacy] }] };
}
