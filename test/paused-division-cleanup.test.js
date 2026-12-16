import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { packSourceResult, sourceRecordIds } from '../db/source-feed-codec.js';
import { encodeSourceValue } from '../db/source-codec.js';
import { encodeSourceRecord } from '../db/source-record-codec.js';
import { planPausedDivisionCleanup, applyPausedDivisionCleanup } from '../db/paused-division-cleanup.js';

const divisions = [{ id: 'active', code: 'DIV_13' }, { id: 'paused', code: 'DIV_6' }], options = { divisions, enabledCodes: ['DIV_13'] };
async function fixture() {
  const feeds = new Map(), records = new Map(), changes = [];
  async function feed(id, query, values, dependencies = {}) {
    const packed = packSourceResult('source', values);
    for (const row of packed.records) records.set(row._id, await encodeSourceRecord(row));
    feeds.set(id, { _id: id, namespace: 'source', query: encodeSourceValue(query), shape: packed.shape, hash: packed.hash, dependencies });
    return sourceRecordIds(packed.shape);
  }
  const shared = await feed('shared', {}, [{ id: 'shared', divisionId: 'active', detail: 'shared '.repeat(300) }]);
  const active = await feed('active-report', { divisionId: 'active' }, [{ id: 'active-record', divisionId: 'active' }], { shared: 'hash' });
  const paused = await feed('paused-report', { divisionId: 'paused' }, [{ id: 'paused-record', divisionId: 'paused' }], { shared: 'hash' });
  const historical = packSourceResult('source', [{ id: 'old-paused', divisionId: 'paused' }]).records[0]; records.set(historical._id, historical);
  const earlierShared = packSourceResult('source', [{ id: 'shared', divisionId: 'paused', detail: 'historical ownership' }]).records[0]; records.set(earlierShared._id, earlierShared);
  const unknown = packSourceResult('source', [{ id: 'unresolved', detail: 'unknown ownership' }]).records[0]; records.set(unknown._id, unknown);
  const db = { collection(name) {
    assert.ok(['compass_finance_source_feeds', 'compass_finance_source_records'].includes(name), 'accounting collections must never be accessed');
    const rows = name.endsWith('_feeds') ? feeds : records;
    const matches = (row, filter) => Object.entries(filter).every(([key, value]) => value?.$in ? value.$in.includes(row[key]) : isDeepStrictEqual(row[key], value));
    return {
      find(filter = {}) { const values = () => [...rows.values()].filter(row => matches(row, filter)); return {
        toArray: async () => values(), batchSize() { return this; }, async close() {}, async *[Symbol.asyncIterator]() { yield* values(); },
      }; },
      async bulkWrite(operations) {
        let deletedCount = 0;
        for (const { deleteOne: { filter } } of operations) {
          const row = rows.get(filter._id);
          if (row && matches(row, filter)) { rows.delete(row._id); deletedCount++; changes.push(row._id); }
        }
        return { deletedCount };
      },
    };
  } };
  return { db, feeds, records, changes, active, paused, shared, historical, earlierShared, unknown };
}

test('cleanup removes only paused source/report data, preserving shared identities, unknown records and active history', async () => {
  const f = await fixture();
  const reversed = [...f.records].reverse(); f.records.clear(); for (const [id, row] of reversed) f.records.set(id, row);
  const plan = await planPausedDivisionCleanup(f.db, options);
  assert.deepEqual(f.changes, []);
  assert.equal(plan.summary.feedsToRemove, 1); assert.equal(plan.summary.recordsToRemove, 2);
  const backups = [];
  const result = await applyPausedDivisionCleanup(f.db, plan, { importsStopped: true, backup: async row => { assert.equal(f.changes.length, 0); backups.push(row); } });
  assert.deepEqual(result, { deletedFeeds: 1, deletedRecords: 2, conflicts: 0 });
  assert.equal(backups.length, 3);
  for (const id of [...f.active, ...f.shared, f.earlierShared._id, f.unknown._id]) assert.ok(f.records.has(id));
  for (const feed of f.feeds.values()) for (const id of sourceRecordIds(feed.shape)) assert.ok(f.records.has(id));
  assert.ok(!f.feeds.has('paused-report')); assert.ok(!f.records.has(f.historical._id));
});

test('cleanup refuses active imports, changed feeds, changed records and failed backups before any deletion', async () => {
  const f = await fixture(), plan = await planPausedDivisionCleanup(f.db, options);
  await assert.rejects(applyPausedDivisionCleanup(f.db, plan), /Stop Finance imports/);
  await assert.rejects(applyPausedDivisionCleanup(f.db, plan, { importsStopped: true, backup: async () => { throw new Error('disk full'); } }), /disk full/);
  const old = f.feeds.get('paused-report'); f.feeds.set('paused-report', { ...old, checkedAt: 'new source run' });
  await assert.rejects(applyPausedDivisionCleanup(f.db, plan, { importsStopped: true, backup: async () => {} }), /Source feeds changed/);
  f.feeds.set('paused-report', old);
  const row = f.records.get(f.paused[0]); f.records.set(row._id, { ...row, firstSyncedAt: 'changed' });
  await assert.rejects(applyPausedDivisionCleanup(f.db, plan, { importsStopped: true, backup: async () => {} }), /Cleanup candidate changed/);
  assert.deepEqual(f.changes, []);
});
