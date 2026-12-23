import { usesServiceQueue } from '../domain/workspace-scope.js';
import { createHash } from 'node:crypto';
import { calculateObjectSize } from 'bson';
import { statementRecordMetadata } from './project-statement-records.js';

export const FINANCE_LAYOUT = 'collections-v2';
export const FINANCE_META = 'compass_finance_metadata';
const arrays = {
  users: 'users', accountEvents: 'account_events', contracts: 'contracts', contractTemplates: 'contract_templates',
  calculationRevisions: 'contract_revisions', statements: 'statements', statementHeads: 'statement_heads',
  statementReviews: 'statement_reviews', statementReviewInvalidations: 'statement_review_invalidations',
  statementReleases: 'statement_releases', statementRecalls: 'statement_recalls', statementApprovals: 'statement_approvals',
  statementQuestions: 'statement_questions', statementAdjustments: 'statement_adjustments', statementTollEvidence: 'toll_evidence',
  returnedTickets: 'returned_tickets', orlandoFuel: 'orlando_fuel', standbyReviews: 'standby_reviews',
  statementHolidayCalculations: 'holiday_calculations', statementHoursCorrections: 'statement_hours_corrections', payCycles: 'pay_cycles', fuelBenchmarkSetup: 'setup_flags',
};
const singletons = { settings: 'settings', calculationLibrary: 'calculation_library', payCyclePolicy: 'pay_cycle_policy' };
export const FINANCE_MODEL_KEYS = Object.freeze([...Object.keys(arrays), ...Object.keys(singletons)]);

export function financeModel(key) {
  if (Object.hasOwn(arrays, key)) return { key, collection: `compass_finance_${arrays[key]}`, array: true };
  if (Object.hasOwn(singletons, key)) return { key, collection: `compass_finance_${singletons[key]}`, array: false };
  const invoice = /^(invoiceIndex|invoiceHead|invoiceBody):([a-f\d]{24})(?::([a-zA-Z\d-]+))?$/.exec(key);
  if (invoice && (invoice[1] === 'invoiceIndex' ? !invoice[3] : !!invoice[3])) return { key, array: invoice[1] === 'invoiceIndex',
    collection: `compass_finance_${{ invoiceIndex: 'invoice_index', invoiceHead: 'invoice_heads', invoiceBody: 'invoices' }[invoice[1]]}` };
  throw new Error(`Unknown Finance model: ${key}. Review its storage model before migration.`);
}

const hash = value => createHash('sha256').update(value).digest('hex');
export function financeDocuments(key, value) {
  const model = financeModel(key);
  if (model.array && !Array.isArray(value)) throw new Error(`Finance model ${key} must be an array.`);
  const values = model.array ? value : [value], ids = new Set();
  return values.map((original, order) => {
    const json = JSON.stringify(original);
    if (json === undefined || Buffer.byteLength(json) > 15 * 1024 * 1024) throw new Error('A Finance record is invalid or exceeds the document limit.');
    const body = JSON.parse(json), object = body !== null && typeof body === 'object' && !Array.isArray(body);
    if (object && ['_id', '__finance'].some(field => Object.hasOwn(body, field))) throw new Error('A Finance record contains reserved storage fields.');
    const stable = model.array ? body?.id || (key === 'statementHeads' ? body?.stream : key === 'statementReviewInvalidations' ? body?.reviewId : null) : key;
    const _id = stable ? (key.startsWith('invoiceIndex:') ? `${key}:${stable}` : String(stable)) : hash(`${key}:position:${order}`);
    if (ids.has(_id)) throw new Error('Duplicate Finance record identity.'); ids.add(_id);
    const metadata = { key, order, object };
    if (key === 'statements') {
      const { statementScope, summaryJson } = statementRecordMetadata(body);
      if (statementScope) metadata.scope = statementScope;
      if (summaryJson) metadata.summary = JSON.parse(summaryJson);
    }
    const document = { _id, ...(object ? body : { value: body }), __finance: metadata };
    if (calculateObjectSize(document) > 15 * 1024 * 1024) throw new Error('A native Finance record exceeds the document limit.');
    return document;
  });
}

export function financeValue(row, summary = false) {
  if (!row?.__finance) throw new Error('Finance storage metadata is missing.');
  if (summary && row.__finance.summary) {
    const result = structuredClone(row.__finance.summary);
    if (usesServiceQueue(result.division?.code) && !result.performance) {
      result.summary = row.summary;
      for (const [index, section] of (result.recipientSections || []).entries()) {
        section.summary = row.recipientSections?.[index]?.summary;
      }
    }
    // Earlier compact summaries omitted the calculation policy. Read only
    // that field from the original body alongside the summary.
    if (row.calculation?.additionalServicePolicy && result.calculation) result.calculation.additionalServicePolicy = row.calculation.additionalServicePolicy;
    for (const [index, section] of (row.recipientSections || []).entries()) {
      const policy = section.calculation?.additionalServicePolicy;
      if (policy && result.recipientSections?.[index]) result.recipientSections[index].calculation = { additionalServicePolicy: policy };
    }
    return result;
  }
  const { _id, __finance, ...body } = row;
  return __finance.object ? body : body.value;
}

export function financeStatementFilter(scope) {
  if (scope.any) return { $or: scope.any.length ? scope.any.map(financeStatementFilter) : [{ _id: { $in: [] } }] };
  if (scope.ids) return { _id: { $in: [...new Set(scope.ids)] } };
  const filter = {};
  for (const field of ['divisionId', 'cycleId', 'payeeId', 'payeeType']) if (scope[field]) filter[`__finance.scope.${field}`] = scope[field];
  if (scope.payeeId && !scope.payeeType) filter['__finance.scope.payeeType'] = 'provider';
  if (!Object.keys(filter).length) throw new Error('Select a division, payee or statement ID.');
  return filter;
}

export async function createFinanceIndexes(db, keys = FINANCE_MODEL_KEYS) {
  const names = new Set([...FINANCE_MODEL_KEYS, ...keys].map(key => financeModel(key).collection));
  for (const name of ['invoices', 'invoice_index', 'invoice_heads']) names.add(`compass_finance_${name}`);
  for (const name of names) await db.collection(name).createIndex({ '__finance.key': 1, '__finance.order': 1 });
  await db.collection(financeModel('users').collection).createIndex({ role: 1, username: 1 }, { unique: true,
    partialFilterExpression: { role: { $type: 'string' }, username: { $type: 'string' } } });
  await db.collection(financeModel('statements').collection).createIndex({ '__finance.scope.divisionId': 1, '__finance.scope.cycleId': 1, '__finance.scope.payeeType': 1, '__finance.scope.payeeId': 1 });
  await db.collection(financeModel('calculationRevisions').collection).createIndex({ divisionId: 1, providerId: 1, operatorId: 1, kind: 1, effectiveFrom: 1 });
}
