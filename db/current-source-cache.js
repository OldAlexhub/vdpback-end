import { gzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { encodeSourceValue, decodeSourceValue, normalizeRosterLinkQuery, sourceHash } from './source-codec.js';

const compress = promisify(gzip), MAX_BYTES = 64 * 1024 * 1024, CHUNK_BYTES = 4 * 1024 * 1024;
const omitReadTime = value => {
  if (Array.isArray(value) || !value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'readAt').map(([key, item]) => [key, omitReadTime(item)]));
};
export async function packCurrentResult(namespace, result) {
  const json = encodeSourceValue(omitReadTime(result)), jsonBytes = Buffer.byteLength(json);
  if (jsonBytes > MAX_BYTES) throw new Error('The requested source result exceeds the current-cache limit. Narrow the reporting dates.');
  const bytes = await compress(Buffer.from(json), { level: 6 }), chunks = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) chunks.push(bytes.subarray(offset, offset + CHUNK_BYTES));
  return { hash: sourceHash(json), jsonBytes, chunks, compressedBytes: bytes.length };
}

export function unpackCurrentResult(feed, rows) {
  if (feed.encoding !== 'current-gzip-v1' || !Number.isSafeInteger(feed.jsonBytes) || feed.jsonBytes < 0 || feed.jsonBytes > MAX_BYTES
    || !Number.isInteger(feed.chunkCount) || feed.chunkCount < 1 || feed.chunkCount > 17 || rows.length !== feed.chunkCount) throw new Error('The saved current result is incomplete.');
  const chunks = [...rows].sort((a, b) => a.index - b.index).map((row, index) => {
    if (row.feedId !== feed._id || row.hash !== feed.hash || row.index !== index) throw new Error('The saved current result changed during the read.');
    const bytes = row.bytes?._bsontype === 'Binary' ? row.bytes.value() : row.bytes;
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength > CHUNK_BYTES) throw new Error('The saved cache chunk is invalid.');
    return bytes;
  });
  const compressed = Buffer.concat(chunks);
  if (compressed.length !== feed.compressedBytes) throw new Error('The saved current result failed its size check.');
  const bytes = gunzipSync(compressed, { maxOutputLength: MAX_BYTES });
  if (bytes.length !== feed.jsonBytes || sourceHash(bytes) !== feed.hash) throw new Error('The saved current result failed its integrity check.');
  return { result: decodeSourceValue(bytes.toString('utf8')), bytes: bytes.length };
}

// One current, compressed result per scoped query; stable chunk IDs are replaced
// atomically. No immutable source-record versions or orphan bodies accumulate.
export async function createCurrentSourceCache(db, transaction) {
  if (typeof transaction !== 'function') throw new Error('Current source caching requires project transactions.');
  const feeds = db.collection('compass_finance_cache_feeds'), bodies = db.collection('compass_finance_cache_bodies'), status = db.collection('compass_finance_cache_status');
  await feeds.createIndex({ namespace: 1 }); await bodies.createIndex({ feedId: 1, index: 1 }, { unique: true });
  const outward = row => row && { ...row, query: encodeSourceValue(row.query) };
  const readResult = feed => transaction(async session => {
    const current = await feeds.findOne({ _id: feed._id }, { session });
    if (!current || current.namespace !== feed.namespace) throw new Error('The saved current result is unavailable.');
    return { ...unpackCurrentResult(current, await bodies.find({ feedId: feed._id }, { session }).toArray()), hash: current.hash };
  });
  return {
    retention: 'current_results', packResult: packCurrentResult,
    async getFeed(id) { return outward(await feeds.findOne({ _id: id })); },
    async readSavedEquivalent(namespace, query) {
      const normalized = normalizeRosterLinkQuery(namespace, query);
      const rosterLookup = normalized !== query;
      const financeQuery = namespace.startsWith('orion-finance-v5:') && namespace.endsWith(':load') && query?.length === 1 ? query[0] : null;
      const retainedIds = financeQuery?.divisionCode === 'DIV_13' && financeQuery.includeLeaseCharges && financeQuery.retainedTransactionIds;
      const tollLookup = Array.isArray(retainedIds) && retainedIds.length > 0;
      if (!rosterLookup && !tollLookup) return null;
      const financeScope = ({ retainedTransactionIds, ...scope }) => encodeSourceValue(scope);
      const expected = rosterLookup ? encodeSourceValue(normalized) : financeScope(financeQuery);
      const match = rosterLookup ? { 'query.collection': query.collection }
        : { 'query.0.period.from': financeQuery.period.from, 'query.0.period.to': financeQuery.period.to };
      // Old feeds may have identical ObjectId sets in a different order.
      // Compare the whole query, including its clauses, projection and limit.
      const candidates = await feeds.find({ namespace, ...match },
        { projection: { _id: 1, query: 1, hash: 1, checkedAt: 1 } }).sort({ checkedAt: -1 }).limit(128).toArray();
      const matching = candidates.filter(row => rosterLookup ? encodeSourceValue(normalizeRosterLinkQuery(namespace, row.query)) === expected
        : row.query?.length === 1 && financeScope(row.query[0]) === expected);
      const latest = matching[0];
      if (!latest || matching.some(row => row.checkedAt === latest.checkedAt && row.hash !== latest.hash)) return null;
      const saved = await readResult({ ...latest, namespace });
      if (saved.hash !== latest.hash) return null;
      if (tollLookup) {
        // A just-saved draft can retain references from this same result. Reuse
        // it only when every reference was queried or is already in the ranked
        // SunPass rows. Otherwise a moved or corrected charge could be missed.
        const covered = new Set([...(latest.query[0].retainedTransactionIds || []),
          ...(saved.result?.sunpassTransactions || []).map(row => row.transaction_number)].map(value => String(value ?? '').trim()));
        if (retainedIds.some(value => !covered.has(String(value ?? '').trim()))) return null;
      }
      return saved;
    },
    async listFeeds() { return (await feeds.find({}).toArray()).map(outward); },
    readResult,
    async publish(feed, packed, previous) {
      try { return await transaction(async session => {
        const current = await feeds.findOne({ _id: feed._id }, { session });
        if ((current?.hash || null) !== (previous?.hash || null) || (current?.checkedAt || null) !== (previous?.checkedAt || null)) return { conflict: true, inserted: 0, changed: false };
        const filter = { _id: feed._id, ...(current ? { hash: current.hash, checkedAt: current.checkedAt } : { hash: { $exists: false } }) };
        if (current?.hash === packed.hash) {
          await feeds.updateOne(filter, { $set: { checkedAt: feed.checkedAt, lastError: null,
            ...(feed.dependencies ? { dependencies: feed.dependencies } : {}) } }, { session });
          return { conflict: false, inserted: 0, changed: false };
        }
        const next = { ...feed, query: decodeSourceValue(feed.query), hash: packed.hash, encoding: 'current-gzip-v1',
          jsonBytes: packed.jsonBytes, compressedBytes: packed.compressedBytes, chunkCount: packed.chunks.length,
          changedAt: feed.checkedAt, lastError: null };
        await feeds.replaceOne(filter, next, { session, upsert: !current });
        const changes = packed.chunks.map((bytes, index) => ({ replaceOne: { filter: { _id: `${feed._id}:${index}` },
          replacement: { _id: `${feed._id}:${index}`, feedId: feed._id, index, hash: packed.hash, bytes }, upsert: true } }));
        for (let index = packed.chunks.length; index < (current?.chunkCount || 0); index++) changes.push({ deleteOne: { filter: { _id: `${feed._id}:${index}` } } });
        if (changes.length) await bodies.bulkWrite(changes, { session, ordered: true });
        return { conflict: false, inserted: current ? 0 : 1, changed: true };
      }); } catch (error) { if (error.code === 11000) return { conflict: true, inserted: 0, changed: false }; throw error; }
    },
    async failure(id) { await feeds.updateOne({ _id: id }, { $set: { lastError: 'Source refresh failed; the previous successful result was retained.' } }); },
    async status() { return status.findOne({ _id: 'reconciliation' }); },
    async saveStatus(value) { await status.updateOne({ _id: 'reconciliation' }, { $set: value }, { upsert: true }); },
  };
}
