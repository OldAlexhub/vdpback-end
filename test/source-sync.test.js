import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createMongoSourceSyncStore } from '../db/source-sync-store.js';
import { encodeSourceValue, decodeSourceValue } from '../db/source-codec.js';
import { packSourceResult } from '../db/source-feed-codec.js';
import { createSourceSync, SOURCE_SYNC_INTERVAL_MS } from '../domain/source-sync.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { sqlSourceNamespace } from '../db/source-sql.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { divisionFeedFilter } from '../domain/workspace-scope.js';

test('scoped reconciliation leaves paused and unscoped orphan feeds unchanged across restart, and refreshes active dependencies once', async () => {
  const fixture = fixtureStore(), store = await fixture.store;
  const divisions = [{ id: 'division13', code: 'DIV_13' }];
  let amount = 10, fail = false, calls = [], completed = 0, calculations = 0;
  function readers(sync) {
    const raw = sync.reader('identity-input', async query => {
      calls.push(query.owner);
      if (fail && query.owner === 'active') throw new Error('source unavailable');
      return [{ id: query.owner, amount }];
    });
    const report = sync.reader('report', async ([divisionId]) => { calculations++; return { total: (await raw({ owner: divisionId === 'division13' ? 'active' : 'paused' }))[0].amount }; }, { materialized: true });
    const finance = sync.reader('finance:load', async ([query]) => { calls.push(query.divisionCode); return [{ amount }]; });
    return { raw, report, finance };
  }
  const first = createSourceSync({ store }), initial = readers(first);
  await initial.report(['division13', { from: '2026-11-16' }]);
  await initial.report(['division6', { from: '2026-11-16' }]);
  await initial.raw({ owner: 'orphan' });
  await initial.finance([{ divisionCode: 'DIV_13' }]);
  await initial.finance([{ divisionCode: 'DIV_6' }]);
  await first.close();
  const original = await store.listFeeds(), originalRecords = structuredClone(fixture.tables.get('compass_finance_source_records'));
  const inactive = original.filter(feed => /paused|orphan|division6|DIV_6/.test(feed.query));
  calls = []; amount = 20;
  const sync = createSourceSync({ store, reconcileFilter: async () => divisionFeedFilter(divisions), onReconciled: async () => { completed++; } });
  const current = readers(sync);
  let status = await sync.run();
  assert.equal(status.failed, 0); assert.equal(completed, 1);
  assert.deepEqual(calls.sort(), ['DIV_13', 'active']);
  assert.equal((await current.report(['division13', { from: '2026-11-16' }])).total, 20);
  assert.equal((await current.report(['division6', { from: '2026-11-16' }])).total, 10);
  for (const feed of inactive) assert.deepEqual(await store.getFeed(feed._id), feed);
  for (const [id, record] of originalRecords) assert.deepEqual(fixture.tables.get('compass_finance_source_records').get(id), record);
  const previousCalculations = calculations;
  await sync.run(); assert.equal(calculations, previousCalculations);
  fail = true; calls = [];
  status = await sync.run();
  assert.ok(status.failed > 0); assert.equal(completed, 2);
  assert.equal((await current.report(['division13', { from: '2026-11-16' }])).total, 20);
  assert.ok(!calls.some(call => ['paused', 'orphan', 'DIV_6'].includes(call)));
  fail = false; divisions.push({ id: 'division6', code: 'DIV_6' });
  await sync.run();
  assert.equal((await current.report(['division6', { from: '2026-11-16' }])).total, 20);
  await sync.close();
});

test('stored-only recalculation never starts or waits for a source read, including swallowed optional failures', async () => {
  const { store: opening } = fixtureStore(), store = await opening;
  const first = createSourceSync({ store });
  await first.reader('holiday-inputs', async () => [{ amount: 42 }])({ cycle: 'saved' });
  await first.close();
  let calls = 0, release;
  const sync = createSourceSync({ store });
  const read = sync.reader('holiday-inputs', async () => { calls++; await new Promise(resolve => { release = resolve; }); return [{ amount: 84 }]; });
  const refresh = sync.fresh(() => read({ cycle: 'saved' }));
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await sync.savedOnly(() => read({ cycle: 'saved' })), [{ amount: 42 }]);
  const sourceCalls = calls;
  await assert.rejects(sync.savedOnly(async () => { try { await read({ cycle: 'missing' }); } catch {} return 'partial calculation'; }), /Stored calculation inputs are incomplete/);
  await assert.rejects(sync.savedOnly(() => sync.fresh(() => read({ cycle: 'missing' }))), /Stored calculation inputs are incomplete/);
  assert.equal(calls, sourceCalls);
  release(); await refresh;
  assert.deepEqual(await sync.savedOnly(() => read({ cycle: 'saved' })), [{ amount: 84 }]);
  await sync.close();
});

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

test('large source versions are compressed once and restore identical feeds after restart', async () => {
  const fixture = fixtureStore(), store = await fixture.store;
  let value = 100;
  const loader = async () => [{ id: 'one', amount: value, evidence: 'verified source detail '.repeat(2000) }];
  let sync = createSourceSync({ store }), read = sync.reader('large-fixture', loader);
  assert.equal((await read({ division: '13' }))[0].amount, 100);
  const records = fixture.tables.get('compass_finance_source_records');
  assert.equal([...records.values()][0].json, undefined);
  assert.equal([...records.values()][0].encoding, 'gzip-json-v1');
  const ids = [...records.keys()];
  assert.equal((await store.getRecords(ids))[0].json.includes('verified source detail'), true);
  await sync.run(); assert.equal(records.size, 1);
  await sync.close();
  sync = createSourceSync({ store }); read = sync.reader('large-fixture', loader);
  assert.equal((await read({ division: '13' }))[0].amount, 100);
  value = 200; await sync.run();
  assert.equal((await read({ division: '13' }))[0].amount, 200);
  assert.equal(records.size, 2); assert.ok(records.has(ids[0]));
  await sync.close();
});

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
  assert.deepEqual(Object.keys(source).sort(), ['close', 'loadAdjustmentLinks', 'loadCalculationInputs', 'loadContractHours', 'loadContractRoutes', 'loadDartProviderRoster', 'loadDivisionHourSettings', 'loadInvoiceInputs', 'loadInvoiceReports', 'loadMasterHistory', 'loadProviderLinks', 'loadPublishedActivity', 'loadRouteExceptions', 'loadSnapshot', 'loadTrips']);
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

test('calculated reports survive restarts and recompute only when their consumed data changes', async () => {
  const fixture = fixtureStore(), store = await fixture.store; let amount = 100, reads = 0, calculations = 0, fail = false;
  const setup = () => {
    const sync = createSourceSync({ store });
    const read = sync.reader('source', async () => { reads++; if (fail) throw new Error('outage'); return [{ id: 'one', amount }]; });
    const report = sync.reader('calculated', async () => { calculations++; const rows = await read({}); return { total: rows[0].amount * 2 }; }, { materialized: true });
    return { sync, report };
  };
  let { sync, report } = setup();
  assert.equal((await report({})).total, 200); assert.equal(calculations, 1);
  await sync.close(); ({ sync, report } = setup());
  assert.equal((await report({})).total, 200); assert.equal(reads, 1); assert.equal(calculations, 1);
  await sync.run(); assert.equal(calculations, 1);
  amount = 125; await sync.run(); assert.equal(calculations, 2); assert.equal((await report({})).total, 250);
  fail = true; amount = 500; await sync.run(); assert.equal((await report({})).total, 250); assert.equal(calculations, 2);
  await sync.close();
});

test('scheduled runs catch up once, retry failures, coalesce and run calculations before claiming success', async () => {
  const store = await fixtureStore().store; let time = Date.parse('2026-12-14T22:59:00Z'), callbacks = 0, fail = false;
  const sync = createSourceSync({ store, clock: () => time, onReconciled: async () => { callbacks++; if (fail) throw new Error(); } });
  await sync.due(); assert.equal(callbacks, 1); await sync.due(); assert.equal(callbacks, 1);
  time = Date.parse('2026-12-14T23:00:00Z'); await Promise.all([sync.due(), sync.due()]); assert.equal(callbacks, 2);
  await sync.close();
  const reopened = createSourceSync({ store, clock: () => time, onReconciled: async () => { callbacks++; if (fail) throw new Error(); } });
  await reopened.due(); assert.equal(callbacks, 2);
  const previous = (await reopened.status()).lastSuccessAt;
  time = Date.parse('2026-12-15T05:00:00Z'); fail = true; await reopened.due(); assert.equal(callbacks, 3);
  assert.equal((await reopened.status()).lastSuccessAt, previous);
  time += 60000; await reopened.due(); assert.equal(callbacks, 3);
  time += 240000; fail = false; await reopened.due(); assert.equal(callbacks, 4);
  assert.equal((await reopened.status()).lastReconciledSlot, '2026-12-15T05:00:00.000Z');
  await reopened.close();
});

test('warehouse reporting reopens the saved calculation without loading source facts or running the worker', async () => {
  const store = await fixtureStore().store, period = { from: '2026-12-01', to: '2026-12-14' };
  let loads = 0;
  const raw = { division: { _id: 'division', type: 'standard' }, operators: [{ _id: 'one', division: 'division', provider: 'provider', name: 'Driver' }, { _id: 'old', mergedInto: 'one' }],
    providers: [{ _id: 'provider', name: 'Provider' }], vehicles: [], entries: [], uberDays: [], issues: [], routes: [] };
  const first = createSourceSync({ store });
  const source = { loadSnapshot: async () => { loads++; return raw; } };
  const warehouse = createWarehouseService({ source, sourceSync: first });
  const original = await warehouse.directory('division', period); await first.close();
  const second = createSourceSync({ store });
  const reopened = createWarehouseService({ source, sourceSync: second, compute: () => { throw new Error('Must reuse the completed calculation'); } });
  assert.deepEqual(await reopened.directory('division', period), original); assert.equal(loads, 1);
  await second.close();
});

test('open portal checks share published activity, reuse prior weeks and retry stale data without a full sync', async () => {
  const sync = createSourceSync({ store: await fixtureStore().store });
  const history = { from: '2026-12-07', to: '2026-12-17' };
  const cycle = { id: 'VDP-2026-12-14', startDate: '2026-12-14', endDate: '2026-12-27' };
  const earlier = { from: history.from, to: '2026-12-13' };
  let clock = 0, trips = 13, priorReads = 0, checks = 0, rebuilds = 0, inputs = 0, fail = false;
  const performance = sync.reader('compass-performance-v1:test', async ({ period }) => {
    if (period.from === earlier.from) { priorReads++; return []; }
    checks++;
    if (fail) throw new Error('Offline');
    return [{ id: 'entry', date: history.to, source: 'pivit', providerId: 'p', operatorId: 'op', trips, hasTripData: true }];
  }, { lane: 'api' });
  const source = {
    loadPublishedActivity: (divisionId, period) => performance({ divisionId, period }),
    loadCalculationInputs: async (id, period) => {
      assert.deepEqual(period, { from: cycle.startDate, to: cycle.endDate }); inputs++;
    },
    async loadSnapshot(divisionId) {
      rebuilds++;
      await performance({ divisionId, period: earlier });
      const current = await performance({ divisionId, period: { from: cycle.startDate, to: history.to } });
      return { division: { _id: divisionId, type: 'standard', code: 'DIV_13' }, operators: [{ _id: 'op', division: divisionId, provider: 'p' }],
        providers: [{ _id: 'p', name: 'Provider' }], vehicles: [], entries: [], uberDays: [], issues: [], routes: [], compassPerformance: current };
    },
  };
  const warehouse = createWarehouseService({ source, sourceSync: sync, sourceVersion: sync.version, isFreshRead: sync.isFresh, cacheMs: Infinity, clock: () => clock });
  const check = () => warehouse.checkProviderActivity('division', history, cycle);
  const total = async () => (await warehouse.directory('division', history)).providers[0].summary.completedTrips;
  assert.equal(await total(), 13);
  trips = 59;
  await Promise.all([check(), check(), check()]);
  assert.equal(await total(), 59);
  assert.deepEqual([checks, priorReads, rebuilds, inputs], [2, 1, 2, 1]);
  clock += 60000;
  await check();
  assert.deepEqual([checks, priorReads, rebuilds, inputs], [3, 1, 2, 1]);
  clock += 60000; fail = true;
  assert.equal((await check()).stale, true);
  assert.equal(await total(), 59);
  clock += 60000; fail = false; trips = 67;
  await check();
  assert.equal(await total(), 67);
  assert.deepEqual([checks, priorReads, rebuilds, inputs], [5, 1, 3, 2]);
  await sync.close();
});

test('slow Compass API reads cannot block reopening saved reports from the project database', async () => {
  const store = await fixtureStore().store, first = createSourceSync({ store });
  await first.reader('saved-report', async () => [{ trips: 25 }], { materialized: true })({}); await first.close();
  const sync = createSourceSync({ store }); let release;
  const remote = sync.reader('compass-api', () => new Promise(resolve => { release = () => resolve([]); }), { lane: 'api' });
  const report = sync.reader('saved-report', () => { throw new Error('Saved data must be reused'); }, { materialized: true });
  const blocked = remote({});
  while (!release) await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal((await Promise.race([report({}), new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Saved report queued behind API')), 1000); timer.unref();
    })]))[0].trips, 25);
  } finally { release(); await blocked; await sync.close(); }
});

test('saved reports reopen while both warehouse source slots are busy', async () => {
  const store = await fixtureStore().store, first = createSourceSync({ store });
  await first.reader('saved-report', async () => [{ trips: 25 }], { materialized: true })({});
  await first.close();
  const sync = createSourceSync({ store }), releases = [];
  const source = sync.reader('warehouse-source', () => new Promise(resolve => releases.push(resolve)));
  const blocked = [source({ day: 1 }), source({ day: 2 })];
  while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
  const report = sync.reader('saved-report', () => assert.fail('Must reopen the saved report'), { materialized: true });
  try {
    const value = await Promise.race([report({}), new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Saved report queued behind warehouse reads')), 1000);
      timer.unref();
    })]);
    assert.deepEqual(value, [{ trips: 25 }]);
  } finally {
    releases.forEach(resolve => resolve([]));
    await Promise.all(blocked);
    await sync.close();
  }
});

test('a cold view shares a source refresh already started by reconciliation', async () => {
  const store = await fixtureStore().store, sync = createSourceSync({ store });
  let release, calls = 0;
  const read = sync.reader('warehouse-source', async () => {
    if (++calls === 1) await new Promise(resolve => { release = resolve; });
    return [{ trips: 25 }];
  });
  const reconcile = sync.fresh(() => read({}));
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const view = read({});
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(await view, await reconcile);
  assert.equal(calls, 1);
  await sync.close();
});

test('holiday preparation bypasses an in-flight live snapshot and reuses the saved report', async () => {
  const store = await fixtureStore().store, sync = createSourceSync({ store });
  const period = { from: '2026-11-16', to: '2026-11-29' };
  const raw = { division: { _id: 'division', code: 'DIV_13', type: 'standard' }, operators: [], providers: [], vehicles: [], entries: [], uberDays: [], issues: [], routes: [] };
  let release, slow = false;
  const warehouse = createWarehouseService({ sourceSync: sync, isFreshRead: sync.isFresh,
    source: { loadSnapshot: async () => { if (slow) await new Promise(resolve => { release = resolve; }); return raw; } } });
  await warehouse.directory('division', period);
  slow = true;
  const live = sync.fresh(() => { warehouse.refresh('division'); return warehouse.directory('division', period); });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  try {
    const prepared = await Promise.race([sync.savedOnly(() => warehouse.prepareStatementCycle('division', period)), new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Holiday preparation joined the live snapshot')), 1000); timer.unref();
    })]);
    assert.deepEqual(prepared.servicePayeeKeys, []);
  } finally { release(); await live; await sync.close(); }
});

test('a concurrent source correction cannot publish a calculation with an incorrect dependency version', async () => {
  const store = await fixtureStore().store, sync = createSourceSync({ store });
  let amount = 10, release, pause = false;
  const read = sync.reader('amounts', async () => [{ id: 'one', amount }]);
  const report = sync.reader('totals', async () => {
    const rows = await read({});
    if (pause) await new Promise(resolve => { release = resolve; });
    return { total: rows[0].amount };
  }, { materialized: true });
  assert.equal((await report({})).total, 10);
  pause = true;
  const refreshing = sync.fresh(() => report({}));
  while (!release) await new Promise(resolve => setImmediate(resolve));
  amount = 20; await sync.fresh(() => read({})); release();
  await assert.rejects(refreshing, /changed during calculation/);
  assert.equal((await report({})).total, 10);
  pause = false; await sync.run(); assert.equal((await report({})).total, 20);
  await sync.close();
});

test('a profile uses the oldest actual Compass check and loses verification on refresh failure', async () => {
  const store = await fixtureStore().store;
  let time = Date.parse('2026-12-01T10:00:00Z'), fail = false;
  const sync = createSourceSync({ store, clock: () => time });
  const read = sync.reader('assignments', async key => {
    if (fail && key === 'master') throw new Error('Master unavailable');
    return [{ id: key }];
  });
  const check = () => sync.withSourceChecks(() => Promise.all([read('master'), read('hours')]));
  const first = await check();
  assert.equal(first.checkedAt, new Date(time).toISOString());
  time += 5000;
  await sync.fresh(() => read('hours'));
  assert.equal((await check()).checkedAt, first.checkedAt);
  await sync.fresh(() => read('master'));
  assert.equal((await check()).checkedAt, new Date(time).toISOString());
  fail = true;
  await assert.rejects(sync.fresh(() => read('master')));
  assert.equal((await check()).checkedAt, null);
  await sync.close();
});
