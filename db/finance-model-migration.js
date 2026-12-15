import { isDeepStrictEqual } from 'node:util';
import { calculateObjectSize } from 'bson';
import { decodeProjectState } from './mongo-project-state.js';
import { financeDocuments, financeModel, financeValue, FINANCE_LAYOUT, FINANCE_META, createFinanceIndexes } from './finance-models.js';
import { sourceHash, encodeSourceValue } from './source-sync-store.js';
import { statementStream } from '../domain/statement-readiness.js';
import { statementTollEvidence } from '../domain/retained-tolls.js';

const fingerprint = value => sourceHash(encodeSourceValue(value));
export function consolidateStatementDrafts(state) {
  if (!state.statements) return structuredClone(state);
  const next = structuredClone(state), released = new Set((state.statementReleases || []).map(row => row.statementId));
  for (const row of state.statements) if (['released', 'approved'].includes(row.status)) released.add(row.id);
  const groups = new Map(), keep = new Set(), evidence = new Map((state.statementTollEvidence || []).map(row => [row.id, row]));
  for (const row of state.statements) {
    if (!row.division?.id || !row.cycle?.id || !(row.payee?.id || row.provider?.id)) throw new Error('A statement has no canonical stream; migration stopped.');
    const key = statementStream(row); groups.set(key, [...(groups.get(key) || []), row]);
  }
  for (const [key, rows] of groups) {
    const fixed = rows.filter(row => released.has(row.id));
    fixed.forEach(row => keep.add(row.id));
    const head = state.statementHeads?.find(row => row.stream === key);
    const latest = rows.find(row => row.id === head?.statementId) || [...rows].sort((a, b) => (a.updatedAt || a.createdAt || '').localeCompare(b.updatedAt || b.createdAt || '') || (a.version || 0) - (b.version || 0)).at(-1);
    if (latest && !released.has(latest.id)) keep.add(latest.id);
    const records = statementTollEvidence([{ tollEvidence: evidence.get(key)?.records || [] }, ...rows]);
    if (records.length) evidence.set(key, { id: key, records });
  }
  next.statements = next.statements.filter(row => keep.has(row.id));
  if (evidence.size) next.statementTollEvidence = [...evidence.values()];
  if (next.statementHeads?.some(row => !keep.has(row.statementId))) throw new Error('A statement head points to an unresolved draft; migration stopped.');
  return next;
}

export function planFinanceModels(legacyRows) {
  const input = legacyRows.filter(row => row._id !== '__compass_finance_state__');
  const before = decodeProjectState(input), after = consolidateStatementDrafts(before), documents = [];
  for (const [key, value] of Object.entries(after)) {
    if (key === 'version') continue;
    const model = financeModel(key);
    documents.push(...financeDocuments(key, value).map(row => ({ collection: model.collection, row })));
  }
  const counts = {};
  for (const { collection, row } of documents) {
    counts[collection] ||= { documents: 0, bytes: 0 }; counts[collection].documents++; counts[collection].bytes += calculateObjectSize(row);
  }
  return { layout: FINANCE_LAYOUT, sourceFingerprint: fingerprint([...legacyRows].sort((a,b)=>a._id.localeCompare(b._id))),
    before, after, documents, preview: { layout: FINANCE_LAYOUT, sourceDocuments: legacyRows.length,
      statementsBefore: before.statements?.length || 0, statementsAfter: after.statements?.length || 0,
      supersededDrafts: (before.statements?.length || 0) - (after.statements?.length || 0), collections: counts,
      targets: documents.map(({ collection, row }) => ({ collection, id: row._id, fingerprint: fingerprint(row) })) } };
}

export async function migrateFinanceModels(db, plan, { importsStopped = false, backup, onProgress = () => {} } = {}) {
  if (!importsStopped || typeof backup !== 'function') throw new Error('Stop Finance API/import instances and provide a durable backup before model migration.');
  if (await db.collection(FINANCE_META).findOne({ _id: 'schema' })) throw new Error('Finance model storage is already initialized. No existing models were overwritten.');
  const legacy = db.collection('compass_finance_state');
  const original = await legacy.find({}).toArray();
  if (fingerprint(original.sort((a,b)=>a._id.localeCompare(b._id))) !== plan.sourceFingerprint) throw new Error('Legacy Finance data changed. Create a new migration preview.');
  const names = [...new Set(plan.documents.map(row => row.collection))];
  for (const name of names) if (await db.collection(name).findOne({})) throw new Error('A migration target already contains data. Inspect it before continuing.');
  // Every original record is durable before target writes. Legacy collections
  // remain intact for rollback; this tool never drops a collection.
  for (const row of original) await backup({ collection: 'compass_finance_state', row });
  onProgress({ phase: 'original Finance backup complete', records: original.length });
  let written = 0;
  for (const name of names) {
    const collection = db.collection(name), selected = plan.documents.filter(row => row.collection === name).map(row => row.row);
    for (let offset = 0; offset < selected.length;) {
      const batch = []; let bytes = 0;
      while (offset < selected.length && batch.length < 50) {
        const size = calculateObjectSize(selected[offset]);
        if (batch.length && bytes + size > 8 * 1024 * 1024) break;
        batch.push(selected[offset++]); bytes += size;
      }
      await collection.bulkWrite(batch.map(row => ({ insertOne: { document: row } })), { ordered: true });
      const actual = new Map((await collection.find({ _id: { $in: batch.map(row=>row._id) } }).toArray()).map(row=>[row._id,row]));
      if (batch.some(row => fingerprint(actual.get(row._id)) !== fingerprint(row))) throw new Error('Native Finance record verification failed. Preserve the backup and keep the backend stopped.');
      written += batch.length; onProgress({ phase: 'native records verified', records: written });
    }
  }
  await createFinanceIndexes(db, Object.keys(plan.after).filter(key=>key!=='version'));
  // Detect any old instance writing during the migration before activation.
  const unchanged = await legacy.find({}).toArray();
  if (fingerprint(unchanged.sort((a,b)=>a._id.localeCompare(b._id))) !== plan.sourceFingerprint) throw new Error('Legacy Finance data changed during migration. Keep the backend stopped.');
  const decoded = { version: 1 };
  for (const key of Object.keys(plan.after).filter(key=>key!=='version')) {
    const model = financeModel(key), rows = await db.collection(model.collection).find({ '__finance.key': key }).sort({ '__finance.order': 1 }).toArray();
    decoded[key] = model.array ? rows.map(row=>financeValue(row)) : financeValue(rows[0]);
  }
  if (!isDeepStrictEqual(decoded, JSON.parse(JSON.stringify(plan.after)))) throw new Error('Finance model round-trip verification failed.');
  await db.collection(FINANCE_META).insertOne({ _id: 'schema', layout: FINANCE_LAYOUT, keys: Object.keys(plan.after).filter(key=>key!=='version'),
    indexesVersion: 1, revision: 0, migratedAt: new Date().toISOString(), legacyFingerprint: plan.sourceFingerprint });
  return { layout: FINANCE_LAYOUT, verifiedDocuments: written, supersededDrafts: plan.preview.supersededDrafts, legacyRetainedForRollback: true };
}
