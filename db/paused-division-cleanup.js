import { calculateObjectSize } from 'bson';
import { decodeSourceRecord } from './source-record-codec.js';
import { decodeSourceValue, encodeSourceValue, sourceHash } from './source-codec.js';
import { sourceRecordIds } from './source-feed-codec.js';

const FEEDS = 'compass_finance_source_feeds', RECORDS = 'compass_finance_source_records';
const fingerprint = value => sourceHash(encodeSourceValue(value));
async function readFeeds(db, onProgress = () => {}) {
  const feeds = [], cursor = db.collection(FEEDS).find({}).batchSize(64);
  let lastProgress = Date.now();
  try { for await (const row of cursor) {
    feeds.push(row);
    if (Date.now() - lastProgress > 10000) { onProgress({ phase: 'reading feed references', feeds: feeds.length }); lastProgress = Date.now(); }
  } } finally { await cursor.close(); }
  return feeds;
}
const identity = (namespace, value) => value && typeof value === 'object' && (value._id || value.id)
  ? `${namespace}:${String(value._id || value.id)}` : null;

export function divisionOwnership(value, divisions) {
  const byId = new Map(divisions.flatMap(row => [[row.id, row.code], [row.code, row.code]])), found = new Set();
  const add = candidate => {
    if (Array.isArray(candidate)) candidate.forEach(add);
    else if (candidate && typeof candidate === 'object' && !candidate._bsontype) {
      if (candidate.id || candidate._id || candidate.code) { add(candidate.id || candidate._id); add(candidate.code); }
      else if (candidate.$in) add(candidate.$in);
    } else if (candidate != null && byId.has(String(candidate))) found.add(byId.get(String(candidate)));
  };
  const walk = current => {
    if (Array.isArray(current)) { if (typeof current[0] === 'string') add(current[0]); current.forEach(walk); }
    else if (current && typeof current === 'object' && !current._bsontype) {
      for (const [name, item] of Object.entries(current)) {
        if (['division', 'divisionId', 'divisionCode', 'divisionCodes'].includes(name)) add(item);
        else if (item && typeof item === 'object') walk(item);
      }
      if (current.collection === 'divisions') add(current.filter?._id);
      if (current.code && byId.has(current.code)) add(current.code);
    }
  };
  walk(value); return [...found];
}

// This tool only targets source feeds and calculated source reports. Accounting
// state, invoices, contracts, users and sessions are never cleanup collections.
export async function planPausedDivisionCleanup(db, { divisions, enabledCodes, onProgress = () => {} }) {
  if (!divisions.some(row => enabledCodes.includes(row.code)) || !enabledCodes.length) throw new Error('Resolve the enabled canonical division before cleanup.');
  const enabled = new Set(enabledCodes), feeds = await readFeeds(db, onProgress);
  onProgress({ phase: 'classifying feeds', feeds: feeds.length });
  const pausedOnly = value => { const codes = divisionOwnership(value, divisions); return codes.length > 0 && codes.every(code => !enabled.has(code)); };
  const byId = new Map(feeds.map(feed => [feed._id, feed]));
  const removed = new Set(feeds.filter(feed => pausedOnly(decodeSourceValue(feed.query))).map(feed => feed._id));
  // A retained report may share an unscoped source with a paused report.
  const visited = new Set();
  const retain = feed => {
    if (!feed || visited.has(feed._id)) return;
    visited.add(feed._id); removed.delete(feed._id);
    Object.keys(feed.dependencies || {}).forEach(id => retain(byId.get(id)));
  };
  feeds.filter(feed => !removed.has(feed._id)).forEach(retain);
  const keptRecords = new Set(), removedRecords = new Set(), protectedIdentities = new Set();
  for (const feed of feeds) for (const id of sourceRecordIds(feed.shape)) (removed.has(feed._id) ? removedRecords : keptRecords).add(id);
  const records = db.collection(RECORDS);
  const candidates = feeds.filter(feed => removed.has(feed._id)).map(row => ({ collection: FEEDS, id: row._id, fingerprint: fingerprint(row), bytes: calculateObjectSize(row) }));
  const summary = { feedsScanned: feeds.length, feedsToRemove: candidates.length, recordsScanned: 0, recordsToRemove: 0, removableBytes: candidates.reduce((sum, row) => sum + row.bytes, 0), retainedSharedOrUnknown: 0 };
  const cursor = records.find({}).batchSize(1000);
  let lastProgress = Date.now();
  try { for await (const row of cursor) {
    summary.recordsScanned++;
    const value = decodeSourceValue(decodeSourceRecord(row).json), key = identity(row.namespace, value);
    if (key && keptRecords.has(row._id)) protectedIdentities.add(key);
    const ownership = divisionOwnership(value, divisions), active = ownership.some(code => enabled.has(code));
    if (!keptRecords.has(row._id) && !active && (removedRecords.has(row._id) || pausedOnly(value))) {
      const bytes = calculateObjectSize(row);
      candidates.push({ collection: RECORDS, id: row._id, fingerprint: fingerprint(row), bytes, identity: key });
      summary.recordsToRemove++; summary.removableBytes += bytes;
    } else summary.retainedSharedOrUnknown++;
    if (Date.now() - lastProgress > 10000) { onProgress(summary); lastProgress = Date.now(); }
  } } finally { await cursor.close(); }
  // Resolve historical shared identities after one bounded scan, regardless
  // of cursor order. Avoid downloading retained record bodies a second time.
  const selected = candidates.filter(item => !item.identity || !protectedIdentities.has(item.identity)).map(({ identity, ...item }) => item);
  summary.retainedSharedOrUnknown += candidates.length - selected.length;
  summary.recordsToRemove = selected.filter(item => item.collection === RECORDS).length;
  summary.removableBytes = selected.reduce((sum, item) => sum + item.bytes, 0);
  return { version: 1, enabledCodes: [...enabledCodes], createdAt: new Date().toISOString(),
    feedFingerprint: fingerprint(feeds.sort((a, b) => a._id.localeCompare(b._id))), summary, candidates: selected };
}

export async function applyPausedDivisionCleanup(db, plan, { importsStopped = false, backup, onProgress = () => {} } = {}) {
  if (!importsStopped || typeof backup !== 'function') throw new Error('Stop Finance imports and provide a durable backup before applying cleanup.');
  const feeds = await readFeeds(db, onProgress);
  if (fingerprint(feeds.sort((a, b) => a._id.localeCompare(b._id))) !== plan.feedFingerprint) throw new Error('Source feeds changed. Create a new cleanup preview.');
  const seen = new Set();
  const batches = [];
  let batch = [], bytes = 0;
  for (const item of plan.candidates) {
    if (![FEEDS, RECORDS].includes(item.collection) || seen.has(`${item.collection}:${item.id}`)) throw new Error('Invalid cleanup candidate.');
    seen.add(`${item.collection}:${item.id}`);
    if (batch.length && (batch[0].collection !== item.collection || batch.length >= 1000 || bytes + item.bytes > 8 * 1024 * 1024)) { batches.push(batch); batch = []; bytes = 0; }
    batch.push(item); bytes += item.bytes;
  }
  if (batch.length) batches.push(batch);
  async function readBatch(items) {
    const rows = await db.collection(items[0].collection).find({ _id: { $in: items.map(item => item.id) } }).toArray();
    const byId = new Map(rows.map(row => [row._id, row]));
    for (const item of items) if (!byId.has(item.id) || fingerprint(byId.get(item.id)) !== item.fingerprint) throw new Error('Cleanup candidate changed. Create a new preview.');
    return rows;
  }
  // Finish every backup before the first deletion. Exact bodies are compared
  // again on deletion; a changed candidate is retained and reported as conflict.
  let backedUp = 0, lastProgress = Date.now();
  onProgress({ phase: 'backing up exact candidates', total: plan.candidates.length, backedUp });
  for (const items of batches) {
    for (const row of await readBatch(items)) await backup({ collection: items[0].collection, row });
    backedUp += items.length;
    if (Date.now() - lastProgress > 10000) { onProgress({ phase: 'backing up exact candidates', total: plan.candidates.length, backedUp }); lastProgress = Date.now(); }
  }
  onProgress({ phase: 'durable backup complete', backedUp });
  const result = { deletedFeeds: 0, deletedRecords: 0, conflicts: 0 };
  // Feed pointers must all be removed before deleting any of their records.
  batches.sort((a, b) => Number(a[0].collection === RECORDS) - Number(b[0].collection === RECORDS));
  for (const items of batches) {
    const collection = db.collection(items[0].collection), rows = await readBatch(items);
    const deletion = await collection.bulkWrite(rows.map(row => ({ deleteOne: { filter: row } })), { ordered: true });
    if (deletion.deletedCount !== rows.length) throw new Error('Cleanup candidate changed during deletion. Stop imports and inspect the backup.');
    result[items[0].collection === FEEDS ? 'deletedFeeds' : 'deletedRecords'] += deletion.deletedCount;
    if ((await collection.find({ _id: { $in: items.map(item => item.id) } }).toArray()).length) throw new Error('Cleanup verification failed. Preserve the backup and stop imports.');
    if (Date.now() - lastProgress > 10000) { onProgress({ phase: 'deleting and verifying candidates', ...result }); lastProgress = Date.now(); }
  }
  return result;
}
