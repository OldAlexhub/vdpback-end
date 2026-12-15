import { createHash } from 'node:crypto';
import { encodeSourceValue, decodeSourceValue } from './source-codec.js';
import { encodeSourceRecord, decodeSourceRecord } from './source-record-codec.js';
export { encodeSourceValue, decodeSourceValue } from './source-codec.js';
export const sourceHash = value => createHash('sha256').update(value).digest('hex');

// Immutable record versions are shared by feeds. A complete feed pointer is
// published only after all its records exist; failed reads never replace it.
export function packSourceResult(namespace, result) {
  const records = new Map();
  const pack = value => {
    if (Array.isArray(value)) return { kind: 'rows', ids: value.map(row => {
      const json = encodeSourceValue(row), id = sourceHash(`${namespace}:${json}`);
      if (Buffer.byteLength(json) > 15 * 1024 * 1024) throw new Error('Source record exceeds the project storage limit.');
      records.set(id, { _id: id, namespace, json }); return id;
    }) };
    if (value && Object.getPrototypeOf(value) === Object.prototype) return { kind: 'object', fields: Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'readAt').map(([key, item]) => [key, pack(item)])) };
    return { kind: 'value', json: encodeSourceValue(value) };
  };
  const shape = pack(result), json = JSON.stringify(shape);
  return { shape, hash: sourceHash(json), records: [...records.values()] };
}
export function unpackSourceResult(shape, records) {
  const byId = new Map(records.map(row => [row._id, row.json]));
  return unpackSourceValues(shape, id => {
    if (!byId.has(id)) throw new Error('The saved source feed is incomplete.');
    return decodeSourceValue(byId.get(id));
  });
}
export function unpackSourceValues(shape, valueFor) {
  const unpack = node => {
    if (node.kind === 'rows') return node.ids.map(valueFor);
    if (node.kind === 'object') return Object.fromEntries(Object.entries(node.fields).map(([key, item]) => [key, unpack(item)]));
    return decodeSourceValue(node.json);
  };
  return unpack(shape);
}
export function sourceRecordIds(shape) {
  if (shape.kind === 'rows') return shape.ids;
  return shape.kind === 'object' ? Object.values(shape.fields).flatMap(sourceRecordIds) : [];
}

export async function createMongoSourceSyncStore(db) {
  // db is supplied exclusively by the validated PROJECT adapter.
  const feeds = db.collection('compass_finance_source_feeds');
  const records = db.collection('compass_finance_source_records');
  const meta = db.collection('compass_finance_source_sync');
  await feeds.createIndex({ namespace: 1 });
  return {
    async getFeed(id) { return feeds.findOne({ _id: id }); },
    async listFeeds() { return feeds.find({}, { projection: { shape: 0 } }).toArray(); },
    async getRecords(ids) {
      const rows = [], unique = [...new Set(ids)];
      for (let i = 0; i < unique.length; i += 500) rows.push(...await records.find({ _id: { $in: unique.slice(i, i + 500) } }).toArray());
      return rows.map(decodeSourceRecord);
    },
    async *iterateRecords(ids) {
      const unique = [...new Set(ids)];
      for (let i = 0; i < unique.length; i += 500) {
        const cursor = records.find({ _id: { $in: unique.slice(i, i + 500) } }).batchSize(16);
        try { for await (const row of cursor) yield decodeSourceRecord(row); }
        finally { await cursor.close(); }
      }
    },
    async publish(feed, packed, previous) {
      if (previous?.hash === packed.hash) {
        const result = await feeds.updateOne({ _id: feed._id, checkedAt: previous.checkedAt, hash: previous.hash }, { $set: { checkedAt: feed.checkedAt, lastError: null,
          ...(feed.dependencies ? { dependencies: feed.dependencies } : {}) } });
        return { conflict: !result.matchedCount, inserted: 0, changed: false };
      }
      let inserted = 0;
      for (let i = 0; i < packed.records.length; i += 250) {
        const batch = packed.records.slice(i, i + 250);
        const known = new Set((await records.find({ _id: { $in: batch.map(row => row._id) } }, { projection: { _id: 1 } }).toArray()).map(row => row._id));
        const missing = batch.filter(row => !known.has(row._id));
        if (missing.length) {
          const operations = [];
          for (const row of missing) operations.push({ updateOne: { filter: { _id: row._id }, update: { $setOnInsert: { ...await encodeSourceRecord(row), firstSyncedAt: feed.checkedAt } }, upsert: true } });
          const result = await records.bulkWrite(operations, { ordered: false });
          inserted += result.upsertedCount;
        }
      }
      const changed = previous?.hash !== packed.hash;
      const next = { ...feed, shape: packed.shape, hash: packed.hash, revision: (previous?.revision || 0) + (changed ? 1 : 0),
        changedAt: changed ? feed.checkedAt : previous.changedAt, lastError: null };
      try {
        const result = await feeds.updateOne({ _id: feed._id, ...(previous ? { checkedAt: previous.checkedAt, hash: previous.hash } : { checkedAt: { $exists: false } }) }, { $set: next }, { upsert: !previous });
        if (!result.matchedCount && !result.upsertedCount) return { conflict: true, inserted: 0, changed: false };
      } catch (error) { if (error.code === 11000) return { conflict: true, inserted: 0, changed: false }; throw error; }
      return { inserted, changed };
    },
    async failure(id) { await feeds.updateOne({ _id: id }, { $set: { lastError: 'Source refresh failed; the previous successful data was retained.' } }); },
    async status() { return meta.findOne({ _id: 'hourly' }); },
    async saveStatus(value) { await meta.updateOne({ _id: 'hourly' }, { $set: value }, { upsert: true }); },
  };
}
