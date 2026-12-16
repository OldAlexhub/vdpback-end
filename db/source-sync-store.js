// Legacy source archive writer; native storage uses current-source-cache.
import { encodeSourceRecord, decodeSourceRecord } from './source-record-codec.js';
// Preserve the maintenance API for existing local tools.
export { encodeSourceValue, decodeSourceValue, sourceHash } from './source-codec.js';
export { packSourceResult, unpackSourceResult, unpackSourceValues, sourceRecordIds } from './source-feed-codec.js';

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
