import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize, deserialize, ObjectId, calculateObjectSize } from 'bson';
import { encodeSourceRecord, decodeSourceRecord } from '../db/source-record-codec.js';
import { compactSourceRecords } from '../db/compact-source-records.js';
import { packSourceResult, unpackSourceResult } from '../db/source-feed-codec.js';

const evidence = { _id: new ObjectId('000000000000000000000013'), serviceDate: new Date('2026-12-14T00:00:00Z'), count: 134,
  trips: Array.from({ length: 1000 }, (_, index) => ({ id: `trip-${index}`, miles: 15.2, onTime: true, source: 'confirmed-report', amountCents: 1234 })) };
const record = () => ({ ...packSourceResult('fixture-source', [evidence]).records[0], firstSyncedAt: '2026-12-14T23:00:00.000Z' });

test('BSON compression keeps exact source JSON, identity, dates, money and first-recorded time', async () => {
  const original = record(), encoded = await encodeSourceRecord(original);
  assert.ok(calculateObjectSize(encoded) < calculateObjectSize(original) / 5);
  assert.equal(encoded.json, undefined);
  const stored = deserialize(serialize(encoded));
  assert.deepEqual(decodeSourceRecord(stored), original);
  const packed = packSourceResult('fixture-source', [evidence]);
  assert.deepEqual(unpackSourceResult(packed.shape, [decodeSourceRecord(stored)]), [evidence]);
  assert.deepEqual(decodeSourceRecord(await encodeSourceRecord({ _id: 'small', namespace: 'small', json: '{}' })), { _id: 'small', namespace: 'small', json: '{}' });
});

test('incomplete, corrupt or mismatched compressed evidence fails closed', async () => {
  const encoded = await encodeSourceRecord(record());
  for (const patch of [{ jsonGzip: null }, { jsonGzip: Buffer.from('broken') }, { jsonBytes: 16 * 1024 * 1024 }, { jsonBytes: 1 }, { _id: 'incorrect-hash' }, { encoding: 'unknown' }]) {
    assert.throws(() => decodeSourceRecord({ ...encoded, ...patch }), /saved source record/);
  }
});

function fixture({ race = false } = {}) {
  const plain = record(), data = new Map([[plain._id, plain], ['small', { _id: 'small', namespace: 'fixture', json: '{}' }]]);
  let writes = 0;
  const collection = {
    find(filter) {
      const values = [...data.values()].filter(row => filter._id ? filter._id.$in.includes(row._id) : !row.encoding && typeof row.json === 'string' && (!filter.$expr || Buffer.byteLength(row.json) >= filter.$expr.$gte[1]));
      return { batchSize() { return this; }, async *[Symbol.asyncIterator]() { yield* values; }, async toArray() { return values; }, async close() {} };
    },
    async bulkWrite(operations) {
      let matchedCount = 0;
      for (const { updateOne: { filter, update } } of operations) {
        assert.equal(update.$unset.json, '');
        const original = data.get(filter._id);
        if (race) data.set(original._id, await encodeSourceRecord(original));
        const current = data.get(filter._id);
        if (current.encoding || current.json !== filter.json) continue;
        const next = { ...current, ...update.$set }; delete next.json;
        data.set(current._id, next); writes++; matchedCount++;
      }
      return { modifiedCount: matchedCount, matchedCount };
    },
  };
  return { db: { collection(name) { assert.equal(name, 'compass_finance_source_records'); return collection; } }, data, plain, writes: () => writes };
}

test('compaction preview makes no writes; apply is lossless, conditional and restartable without deleting versions', async () => {
  const store = fixture(), preview = await compactSourceRecords(store.db);
  assert.equal(preview.scanned, 2); assert.equal(preview.candidates, 1); assert.ok(preview.savedBytes > 0); assert.equal(store.writes(), 0);
  const applied = await compactSourceRecords(store.db, { apply: true });
  assert.equal(applied.updated, 1); assert.equal(applied.savedBytes, preview.savedBytes); assert.equal(store.data.size, 2);
  assert.deepEqual(decodeSourceRecord(store.data.get(store.plain._id)), store.plain);
  const repeated = await compactSourceRecords(store.db, { apply: true });
  assert.equal(repeated.updated, 0); assert.equal(store.writes(), 1);
});

test('a concurrent compactor cannot overwrite a record or change its identity', async () => {
  const store = fixture({ race: true }), applied = await compactSourceRecords(store.db, { apply: true });
  assert.equal(applied.updated, 0); assert.equal(applied.conflicts, 1); assert.equal(store.writes(), 0);
  assert.deepEqual(decodeSourceRecord(store.data.get(store.plain._id)), store.plain);
});

test('size-priority conversion touches only qualifying source records and rejects invalid sizes', async () => {
  const store = fixture();
  const result = await compactSourceRecords(store.db, { apply: true, minBytes: 65536 });
  assert.equal(result.scanned, 1); assert.equal(result.updated, 1); assert.equal(store.data.size, 2);
  assert.equal(store.data.get('small').json, '{}');
  await assert.rejects(compactSourceRecords(store.db, { minBytes: NaN }), /valid minimum/);
});
