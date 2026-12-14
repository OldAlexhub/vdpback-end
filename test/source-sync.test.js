import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createMongoSourceSyncStore, encodeSourceValue, decodeSourceValue, packSourceResult } from '../db/source-sync-store.js';
import { createSourceSync, SOURCE_SYNC_INTERVAL_MS } from '../domain/source-sync.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { sqlSourceNamespace } from '../db/source-sql.js';

test('replacing the SQL endpoint isolates its saved records and failed checks retain the last complete result', async () => {
  const fixture=fixtureStore(),store=await fixture.store,base={database:'fixture',tenant_ID:'tenant',Application_client_ID:'client'};
  const first=createSourceSync({store});
  const oldRead=first.reader(sqlSourceNamespace({...base,SQL_endpoint:'old.fixture'},'finance'),async()=>[{id:'one',amount:100}]);
  await oldRead({division:'one'});await first.close();
  const second=createSourceSync({store});let fails=true,calls=0;
  const read=second.reader(sqlSourceNamespace({...base,SQL_endpoint:'new.fixture'},'finance'),async()=>{calls++;if(fails)throw new Error('outage');return [{id:'one',amount:200}];});
  await assert.rejects(read({division:'one'}),/outage/);assert.equal(calls,1);
  fails=false;assert.equal((await read({division:'one'}))[0].amount,200);
  fails=true;await assert.rejects(second.fresh(()=>read({division:'one'})),/outage/);
  assert.equal((await read({division:'one'}))[0].amount,200);
  assert.equal((await store.listFeeds()).length,2);assert.equal(fixture.tables.get('compass_finance_source_records').size,2);
  await second.close();
});

function fixtureStore() {
  const tables = new Map(), writes = [];
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => value && typeof value === 'object'
    ? '$in' in value ? value.$in.includes(row[key]) : '$exists' in value ? (row[key] !== undefined) === value.$exists : false
    : row[key] === value);
  const db = { collection(name) {
    assert.match(name, /^compass_finance_source_/);
    if (!tables.has(name)) tables.set(name, new Map()); const rows = tables.get(name);
    return {
      async createIndex() {},
      async findOne(filter) { return structuredClone([...rows.values()].find(row => matches(row, filter)) || null); },
      find(filter = {}) { return { async toArray() { return structuredClone([...rows.values()].filter(row => matches(row, filter))); },
        batchSize(value) { assert.equal(value, 16); return this; }, async *[Symbol.asyncIterator]() { yield* await this.toArray(); }, async close() {} }; },
      async updateOne(filter, update, options = {}) {
        const existing = [...rows.values()].find(row => matches(row, filter));
        if (!existing && !options.upsert) return { matchedCount: 0, upsertedCount: 0 };
        if (!existing && rows.has(filter._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
        const row = { ...(existing || { _id: filter._id, ...update.$setOnInsert }), ...update.$set };
        rows.set(row._id, structuredClone(row)); writes.push(name);
        return { matchedCount: Number(!!existing), upsertedCount: Number(!existing) };
      },
      async bulkWrite(operations) { let upsertedCount = 0; for (const { updateOne: operation } of operations) upsertedCount += (await this.updateOne(operation.filter, operation.update, { upsert: operation.upsert })).upsertedCount; return { upsertedCount }; },
    };
  } };
  return { store: createMongoSourceSyncStore(db), tables, writes };
}

test('source sync persists changed record versions only, survives restart, removes missing rows and retains the last successful feed on failure', async () => {
  const fixture = fixtureStore(), store = await fixture.store;
  const id = new mongoose.mongo.ObjectId('000000000000000000000001');
  let clock = Date.parse('2026-12-06T10:00:00Z'), calls = 0, failed = false;
  let rows = [{ _id: id, amount: 123, date: new Date('2026-10-01') }, { _id: 'two', amount: 456 }];
  const loader = async () => { calls++; if (failed) throw new Error('private credentials'); return decodeSourceValue(encodeSourceValue(rows)); };
  let sync = createSourceSync({ store, clock: () => clock });
  let read = sync.reader('fixture', loader);
  await Promise.all([read({ division: 'A' }), read({ division: 'A' })]); assert.equal(calls, 1);
  const records = fixture.tables.get('compass_finance_source_records'); assert.equal(records.size, 2);
  const writes = fixture.writes.filter(name => name.endsWith('_records')).length;
  clock += SOURCE_SYNC_INTERVAL_MS;
  const unchanged = await sync.run(); assert.equal(unchanged.changed, 0); assert.equal(records.size, 2);
  assert.equal(fixture.writes.filter(name => name.endsWith('_records')).length, writes);
  rows[0].amount = 999; clock += SOURCE_SYNC_INTERVAL_MS;
  const updated = await sync.run(); assert.equal(updated.changed, 1); assert.equal(updated.newVersions, 1); assert.equal(records.size, 3);
  assert.equal((await read({ division: 'A' }))[0].amount, 999);
  await sync.close(); sync = createSourceSync({ store, clock: () => clock }); read = sync.reader('fixture', loader);
  const beforeRestartRead = calls, saved = await read({ division: 'A' }); assert.equal(calls, beforeRestartRead);
  assert.equal(saved[0]._id.toHexString(), id.toHexString()); assert.ok(saved[0].date instanceof Date);
  rows = rows.slice(0, 1); clock += SOURCE_SYNC_INTERVAL_MS; await sync.run(); assert.equal((await read({ division: 'A' })).length, 1);
  assert.equal(records.size, 3); // Old versions stay available; missing rows leave the current feed.
  const lastSuccess = (await sync.status()).lastSuccessAt; failed = true; clock += SOURCE_SYNC_INTERVAL_MS;
  const failure = await sync.run(); assert.equal(failure.failed, 1); assert.equal(failure.lastSuccessAt, lastSuccess);
  assert.equal((await read({ division: 'A' }))[0].amount, 999);
  assert.doesNotMatch(JSON.stringify(await sync.status()), /private credentials/);
  await sync.close();
});

test('the source facade exposes reads only and all durable writes go through the separate project store', async () => {
  const fixture = fixtureStore(), store = await fixture.store;
  let reads = 0, sourceAvailable = true;
  const createClient = () => ({ db(name) {
    assert.equal(name, 'source-fixture');
    return { collection(name) {
      assert.equal(name, 'rostersourcelinks');
      return { find(filter, options) {
        reads++; if (!sourceAvailable) throw new Error('Source unavailable');
        assert.equal(options.projection.orionId, 1);
        return { limit() { return { async toArray() { return [{ _id: 'link', orionId: 'fixture-registration', profiles: [] }]; } }; } };
      } };
    } };
  }, async close() {} });
  const args = { uri: 'fake://read-only', databaseName: 'source-fixture', createClient };
  const first = createSourceSync({ store });
  const source = createWarehouseSource({ ...args, sourceSync: first });
  await source.loadProviderLinks('000000000000000000000001'); assert.equal(reads, 1); await first.close();
  sourceAvailable = false;
  const second = createSourceSync({ store }); const reopened = createWarehouseSource({ ...args, sourceSync: second });
  assert.equal((await reopened.loadProviderLinks('000000000000000000000001'))[0].orionId, 'fixture-registration');
  assert.equal(reads, 1);
  assert.ok(fixture.writes.every(name => name.startsWith('compass_finance_source_')));
  assert.deepEqual(Object.keys(source).sort(), ['close', 'loadAdjustmentLinks', 'loadCalculationInputs', 'loadContractHours', 'loadContractRoutes', 'loadInvoiceInputs', 'loadInvoiceReports', 'loadProviderLinks', 'loadSnapshot', 'loadTrips']);
  await second.close(); await source.close(); await reopened.close();
});

test('concurrent manual and hourly runs coalesce and a failed initial read never publishes an empty replacement', async () => {
  const fixture = fixtureStore(), store = await fixture.store; let calls = 0, release;
  const sync = createSourceSync({ store });
  const read = sync.reader('fixture', async () => { calls++; if (calls === 1) throw new Error('outage'); if (calls === 2) return [{ id: 'one' }]; return new Promise(resolve => { release = () => resolve([{ id: 'two' }]); }); });
  await assert.rejects(read({}), /outage/); assert.equal((await store.listFeeds()).length, 0);
  await read({}); const a = sync.run(), b = sync.run();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release(); await Promise.all([a, b]); assert.equal(calls, 3); assert.equal((await read({}))[0].id, 'two'); await sync.close();
});

test('explicit accounting refresh bypasses saved data once per query and rejects outages without losing it', async () => {
  const store = await fixtureStore().store; let calls = 0, amount = 100, failed = false;
  const sync = createSourceSync({ store }), read = sync.reader('fixture', async () => { calls++; if (failed) throw new Error('outage'); return [{ id: 'one', amount }]; });
  await read({}); amount = 200;
  assert.equal((await read({}))[0].amount, 100);
  await sync.fresh(async () => {
    assert.equal((await read({}))[0].amount, 200);
    await read({}); assert.equal(calls, 2);
  });
  assert.equal(sync.version(), 1);
  failed = true;
  await assert.rejects(sync.fresh(() => read({})), /outage/);
  assert.equal((await read({}))[0].amount, 200);
  await sync.close();
});

test('concurrent live checks share a source read, append changed versions, and keep the saved result after failure',async()=>{
  const fixture=fixtureStore(),store=await fixture.store;let calls=0,amount=100,release,fail=false;
  const sync=createSourceSync({store}),read=sync.reader('fixture',async()=>{
    calls++;if(calls>1)await new Promise(resolve=>{release=resolve;});
    if(fail)throw new Error('fixture outage');return [{id:'row',amount}];
  });
  await read({division:'13'});amount=200;
  const checks=Array.from({length:6},()=>sync.fresh(()=>read({division:'13'})));
  while(!release)await new Promise(resolve=>setImmediate(resolve));release();
  assert.ok((await Promise.all(checks)).every(rows=>rows[0].amount===200));assert.equal(calls,2);
  assert.equal(fixture.tables.get('compass_finance_source_records').size,2);
  release=null;fail=true;
  const rejected=Promise.allSettled([sync.fresh(()=>read({division:'13'})),sync.fresh(()=>read({division:'13'}))]);
  while(!release)await new Promise(resolve=>setImmediate(resolve));release();
  assert.ok((await rejected).every(result=>result.status==='rejected'));assert.equal(calls,3);
  assert.equal((await read({division:'13'}))[0].amount,200);assert.equal(fixture.tables.get('compass_finance_source_records').size,2);
  await sync.close();
});

test('feed publication rejects a stale writer without replacing newer data', async () => {
  const store = await fixtureStore().store, feed = { _id: 'feed', namespace: 'fixture', query: '{}', checkedAt: 'first' };
  await store.publish(feed, packSourceResult('fixture', [{ id: 'row', amount: 1 }]), null);
  const original = await store.getFeed('feed');
  await store.publish({ ...feed, checkedAt: 'second' }, packSourceResult('fixture', [{ id: 'row', amount: 2 }]), original);
  const newer = await store.getFeed('feed');
  assert.equal((await store.publish({ ...feed, checkedAt: 'third' }, packSourceResult('fixture', [{ id: 'row', amount: 3 }]), original)).conflict, true);
  assert.deepEqual(await store.getFeed('feed'), newer);
});

test('slow SQL work cannot starve Mongo profile reads, and hourly/live checks share the SQL refresh', async () => {
  const store = await fixtureStore().store, sync = createSourceSync({ store });
  let calls = 0, release;
  const sql = sync.reader('sql-fixture', async () => { calls++; if (calls > 1) await new Promise(resolve => { release = resolve; }); return [{ id: 'one' }]; }, { lane: 'sql' });
  const mongo = sync.reader('mongo-fixture', async () => [{ id: 'operator' }]);
  await sql({});
  const hourly = sync.run();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const live = sync.fresh(() => sql({}));
  assert.equal((await sync.fresh(() => mongo({})))[0].id, 'operator');
  assert.equal(calls, 2); release(); await Promise.all([hourly, live]); assert.equal(calls, 2);
  await sync.close();
});

test('a verified roster reuse does not re-query SQL inside a live scope; normal fresh financial reads still do', async () => {
  const store = await fixtureStore().store, sync = createSourceSync({ store }); let calls = 0;
  const read = sync.reader('sql-fixture', async () => [{ version: ++calls }], { lane: 'sql' });
  await read({});
  await sync.fresh(async () => {
    assert.equal(sync.isFresh(), true);
    assert.equal((await sync.reuse(() => read({})))[0].version, 1);
    assert.equal(sync.isFresh(), true);
    assert.equal((await read({}))[0].version, 2);
  });
  assert.equal(sync.isFresh(), false); await sync.close();
});

test('saved SQL rosters remain readable while a financial SQL request is blocked', async () => {
  const store = await fixtureStore().store, first = createSourceSync({ store });
  await first.reader('sql-roster', async () => [{ id: 'operator', revision: 7 }], { lane: 'sql' })({});
  await first.close();
  const sync = createSourceSync({ store }); let release;
  const finance = sync.reader('sql-finance', () => new Promise(resolve => { release = () => resolve([]); }), { lane: 'sql' });
  const roster = sync.reader('sql-roster', async () => { throw new Error('Do not reload a saved roster'); }, { lane: 'sql' });
  const blocked = finance({});
  while (!release) await new Promise(resolve => setImmediate(resolve));
  try {
    const result = await Promise.race([sync.fresh(() => sync.reuse(() => roster({}))),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Saved read queued behind SQL')), 1000); timer.unref(); })]);
    assert.equal(result[0].revision, 7);
  } finally { release(); await blocked; await sync.close(); }
});

test('saved large feeds decode through the bounded record iterator and reject missing records', async () => {
  const fixture = fixtureStore(), store = await fixture.store;
  const first = createSourceSync({ store }), rows = Array.from({ length: 30 }, (_, index) => ({ index, text: 'x'.repeat(5000) }));
  await first.reader('fixture', async () => rows)({}); await first.close();
  const reopened = createSourceSync({ store: { ...store, getRecords() { throw new Error('Bulk decode must not be used'); } } });
  const read = reopened.reader('fixture', async () => { throw new Error('Saved read must not re-fetch'); });
  assert.deepEqual(await read({}), rows);
  const records = fixture.tables.get('compass_finance_source_records'); records.delete(records.keys().next().value);
  await assert.rejects(read({}), /incomplete/);
  await reopened.close();
});
