import { calculateObjectSize } from 'bson';
import { encodeSourceRecord, decodeSourceRecord } from './source-record-codec.js';

// Caller supplies the validated project DB. No feed, statement, invoice, account,
// index or source write is performed. Exact old JSON is the compare-and-swap guard.
export async function compactSourceRecords(db, { apply = false, minBytes = 0, onProgress = () => {} } = {}) {
  if (!Number.isSafeInteger(minBytes) || minBytes < 0 || minBytes > 15 * 1024 * 1024) throw new Error('Choose a valid minimum source record size.');
  const collection = db.collection('compass_finance_source_records');
  const result = { scanned: 0, candidates: 0, updated: 0, conflicts: 0, skipped: 0, beforeBytes: 0, afterBytes: 0, savedBytes: 0 };
  const cursor = collection.find({ encoding: { $exists: false }, json: { $type: 'string' },
    ...(minBytes ? { $expr: { $gte: [{ $strLenBytes: { $ifNull: ['$json', ''] } }, minBytes] } } : {}) }).batchSize(128);
  let batch = [], lastProgress = Date.now(), batchBytes = 0;
  async function flush() {
    if (apply && batch.length) {
      const saved = await collection.bulkWrite(batch.map(item => item.operation), { ordered: false });
      result.updated += saved.modifiedCount;
      result.conflicts += batch.length - saved.matchedCount;
      // Read every successful/contended candidate back through the runtime decoder.
      // Its content-derived ID must still match the original JSON bytes.
      const stored = await collection.find({ _id: { $in: batch.map(item => item.id) } }).toArray();
      const byId = new Map(stored.map(row => [row._id, row]));
      for (const item of batch) {
        const row = byId.get(item.id);
        if (!row || decodeSourceRecord(row).json !== item.json) throw new Error('Source compaction verification failed.');
      }
    }
    batch = []; batchBytes = 0;
  }
  try {
    for await (const row of cursor) {
      result.scanned++;
      const packed = await encodeSourceRecord(row);
      const before = calculateObjectSize(row), after = calculateObjectSize(packed);
      result.beforeBytes += before; result.afterBytes += after;
      if (packed !== row) {
        if (decodeSourceRecord(packed).json !== row.json) throw new Error('Source compaction verification failed.');
        const operation = { updateOne: { filter: { _id: row._id, json: row.json, encoding: { $exists: false } },
          update: { $set: { encoding: packed.encoding, jsonBytes: packed.jsonBytes, jsonGzip: packed.jsonGzip }, $unset: { json: '' } } } };
        const bytes = calculateObjectSize(operation);
        if (bytes > 15 * 1024 * 1024) { result.skipped++; result.afterBytes += before - after; }
        else {
          if (batchBytes + bytes > 12 * 1024 * 1024 || batch.length >= 100) await flush();
          batch.push({ operation, id: row._id, json: row.json }); batchBytes += bytes;
          result.candidates++; result.savedBytes += before - after;
        }
      }
      if (Date.now() - lastProgress >= 10000) { onProgress({ ...result }); lastProgress = Date.now(); }
    }
    await flush();
  } finally { await cursor.close(); }
  return result;
}
