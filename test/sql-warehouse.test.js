import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOnlySqlConnections, sqlSourceNamespace } from '../db/source-sql.js';
import { createOrionFinanceSource } from '../db/source-orion-finance.js';
import { createOrionContractsSource } from '../db/source-orion-contracts.js';
import { createSqlWarehouseSource } from '../db/source-warehouse-sql.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { selectSqlRoster } from '../domain/warehouse-roster.js';

const env = { SQL_endpoint: 'production.fixture', database: 'warehouse', tenant_ID: 'tenant', Application_client_ID: 'client', Value_ID: 'private-secret', new_SQL_endpoint: 'unused.fixture' };
const id = n => n.toString(16).padStart(24, '0');
const period = { from: '2026-10-01', to: '2026-12-13' };
const views = ['vw_tolls_sunpass','vw_div5_tolls_fastrack','vw_brz_div2_tolls','vw_brz_div3_tolls','vw_brz_div12_tolls'];
function sqlFixture({ available = [], respond = () => [], fail = () => false } = {}) {
  const calls = [], pools = []; let authCalls = 0;
  return { calls, pools, authCalls: () => authCalls,
    fetchImpl: async () => { authCalls++; return { ok: true, json: async () => ({ access_token: 'fixture-token' }) }; },
    sqlModule: { Date: 'date', VarChar: () => 'text', ConnectionPool: class {
      constructor(settings) { this.settings = settings; this.closed = false; pools.push(this); }
      async connect() { return this; }
      async close() { this.closed = true; }
      request() { const inputs = {}, settings = this.settings; return {
        input(name, type, value) { inputs[name] = value; },
        async query(query) {
          calls.push({ query, inputs, settings });
          if (fail(query)) throw new Error('driver contains private-secret');
          if (query.includes('INFORMATION_SCHEMA.VIEWS')) return { recordset: available.map(TABLE_NAME => ({ TABLE_NAME })) };
          return { recordset: respond(query, inputs) };
        },
      }; }
    } },
  };
}

test('all financial reads use the one configured endpoint; missing compatibility feeds preserve daily records and explicit availability', async () => {
  const f = sqlFixture({ respond: query => query.includes('bronze_orion_providerperformance') ? [{ id: 'adjustment', bonusAmount: '25.00' }]
    : query.includes('FROM DWH_LH.sunpass.bronze_sunpass_transponder') ? [{ transponder_number: '001' }]
      : query.includes('FROM DWH_LH.sunpass.bronze_sunpass_transactions') ? [{ transaction_number: '001', amount: '($1.53)' }] : [] });
  const result = await createOrionFinanceSource({ env, ...f }).load({ operatorIds: ['operator'], vehicleIds: ['vehicle'], uberDriverIds: ['driver'],
    vehicleCodes: ['123'], vehiclePlates: ['PLATE'], divisionCode: 'DIV_2', period, includeLeaseReferences: true, includeLeaseCharges: true, leaseProviderIds: ['provider'], leaseOperatorIds: ['operator'] });
  assert.equal(f.pools.length, 1); assert.equal(f.authCalls(), 1);
  assert.equal(f.pools[0].settings.server, 'production.fixture'); assert.equal(f.pools[0].settings.options.readOnlyIntent, true); assert.equal(f.pools[0].closed, true);
  assert.equal(result.orion[0].bonusAmount, '25.00'); assert.equal(result.sunpassTransactions[0].amount, '($1.53)');
  assert.equal(result.uberTollSourceAvailable, false); assert.deepEqual(result.uberTolls, []);
  assert.deepEqual(result.feedAvailability, { legacySunpass: false, legacyFastrak: false }); assert.equal(result.sourceNotices.length, 2);
  assert.equal(result.leaseCharges.available, true);
  for (const call of f.calls) {
    assert.equal(call.settings.server, 'production.fixture');
    assert.ok(!/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b|SELECT\s+\*/i.test(call.query));
    assert.ok(!/FROM api\.vw_tolls_sunpass|FROM api\.vw_div5_tolls_fastrack|FROM api\.vw_brz_div2_tolls/.test(call.query));
    assert.ok(!/bank|account_number|balance|purchaseCost/i.test(call.query));
  }
});

test('a compatibility view published on the new endpoint is used there without a second connection', async () => {
  const f = sqlFixture({ available: views });
  const result = await createOrionFinanceSource({ env, ...f }).load({ operatorIds: [], vehicleIds: ['vehicle'], uberDriverIds: ['driver'], divisionCode: 'DIV_3U', period });
  assert.equal(result.uberTollSourceAvailable, true); assert.equal(result.feedAvailability.legacySunpass, true);
  assert.ok(f.calls.some(call => call.query.includes('FROM api.vw_brz_div3_tolls')));
  assert.equal(f.pools.length, 1); assert.equal(f.pools[0].settings.server, env.SQL_endpoint);
});

test('catalog and required feed outages fail the check rather than returning a successful empty financial feed', async () => {
  for (const failedPart of ['INFORMATION_SCHEMA.VIEWS','bronze_orion_providerperformance']) {
    const f = sqlFixture({ fail: query => query.includes(failedPart) });
    await assert.rejects(createOrionFinanceSource({ env, ...f }).load({ operatorIds: ['operator'], vehicleIds: ['vehicle'], period }), /Orion financial records are unavailable/);
    assert.ok(f.pools.every(pool => pool.closed));
  }
});

test('provider registrations and contract commitments use the configured endpoint and projected fields', async () => {
  const f = sqlFixture(), source = createOrionContractsSource({ env, ...f });
  await source.loadProviderRegistrations(['provider']); await source.loadContractHours(['provider']);
  assert.ok(f.pools.every(pool => pool.settings.server === env.SQL_endpoint && pool.closed));
  assert.ok(f.calls.every(call => !/bank|email|address|SELECT\s+\*/i.test(call.query)));
});

test('contract history retains dated parent markers and ranks full provider imports before any eligibility filters', async () => {
  const f = sqlFixture({ respond: query => query.includes('bronze_orion_providerslists') ? [{ providerId: 'fixture', eligibility_count: 0 }] : [] });
  const source = createOrionContractsSource({ env, ...f });
  const history = await source.loadContractHourHistory(["provider'--"]);
  assert.deepEqual(history, { snapshots: [{ providerId: 'fixture', eligibility_count: 0 }], eligibilities: [] });
  assert.equal(f.calls.length, 2);
  for (const { query, inputs, settings } of f.calls) {
    assert.equal(inputs.provider0, "provider'--"); assert.ok(!query.includes("provider'--"));
    assert.match(query, /PARTITION BY providerId,TRY_CONVERT\(date,request_date\) ORDER BY ingestion_date DESC/);
    assert.ok(!/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b|SELECT\s+\*|bank|email|address/i.test(query));
    assert.ok(!/eligibility_division_id\s*=|request_date\s*[<>]=|isArchived\s*=/.test(query));
    assert.equal(settings.options.readOnlyIntent, true); assert.equal(settings.server, env.SQL_endpoint);
  }
  assert.match(f.calls[0].query, /OPENJSON\(eligibilities\)/);
  assert.ok(f.pools.every(pool => pool.closed));
  const fail = sqlFixture({ fail: query => query.includes('bronze_orion_provider_eligibilities') });
  await assert.rejects(createOrionContractsSource({ env, ...fail }).loadContractHourHistory(['fixture']), /history unavailable/);
  assert.ok(fail.pools.every(pool => pool.closed));
});

test('endpoint fingerprints isolate saved feeds after replacing SQL_endpoint and never contain credentials', async () => {
  const before = sqlSourceNamespace(env, 'finance');
  assert.notEqual(before, sqlSourceNamespace({ ...env, SQL_endpoint: 'replacement.fixture' }, 'finance'));
  assert.equal(before, sqlSourceNamespace({ ...env, new_SQL_endpoint: 'ignored.fixture', Value_ID: 'rotated-secret' }, 'finance'));
  assert.ok(!/production|private|tenant|client/.test(before));
  const f = sqlFixture(), connections = createReadOnlySqlConnections({ env: { ...env, SQL_ENDPOINT: 'uppercase.fixture' }, ...f, appName: 'fixture' });
  await connections.get(); await connections.close(); assert.equal(f.pools[0].settings.server, 'uppercase.fixture');
});

test('roster queries rank imports before division filtering and reject arbitrary scopes before connecting', async () => {
  const f = sqlFixture(), source = createSqlWarehouseSource({ env, ...f });
  await source.loadRoster({ kind: 'operators', divisionId: id(1) });
  const call = f.calls[0]; assert.equal(call.inputs.division, id(1));
  assert.ok(call.query.indexOf('DENSE_RANK') < call.query.indexOf('division__id=@division'));
  assert.ok(!call.query.includes(id(1))); assert.ok(!/email|address|SELECT\s+\*/i.test(call.query));
  await source.loadRoster({ kind: 'vehicles', ids: [id(2)] }); assert.equal(f.calls[1].inputs.id0, id(2));
  const count = f.pools.length;
  for (const scope of [{ kind: 'secrets', divisionId: id(1) }, { kind: 'operators', divisionId: "x'--" }, { kind: 'vehicles', ids: Array(501).fill(id(2)) }]) await assert.rejects(source.loadRoster(scope), /Invalid warehouse roster scope/);
  assert.equal(f.pools.length, count); assert.ok(f.pools.every(pool => pool.closed));
});

const identity = (extra = {}) => ({ _id: id(2), division: id(1), provider: id(3), active: true, updatedAt: new Date('2026-12-12T12:00:00Z'), ...extra });
const rosterRow = (extra = {}) => ({ _id: id(2), division__id: id(1), provider__id: id(3), name: 'Fixture Operator', active: 'true', eligibilities: 'CapMetro', updatedAt: '2026-12-12T12:00:00Z', ...extra });

test('only equal canonical revisions and ownership select SQL; duplicate copies count once and conflicting copies fall back', () => {
  assert.equal(selectSqlRoster('operators', [identity()], [rosterRow(),rosterRow()]).size, 1);
  for (const extra of [{ updatedAt: '2026-12-11T12:00:00Z' }, { updatedAt: null }, { provider__id: id(4) }, { division__id: id(4) }, { mergedInto: id(4) }, { active: false }, { name: null }, { eligibilities: '[invalid' }]) {
    assert.equal(selectSqlRoster('operators', [identity()], [rosterRow(extra)]).size, 0);
  }
  assert.equal(selectSqlRoster('operators', [identity()], [rosterRow(),rosterRow({ name: 'Conflicting operator' })]).size, 0);
  assert.equal(selectSqlRoster('operators', [identity()], [rosterRow({ _id: id(99) })]).size, 0);
});

test('hybrid roster reads retain new and conflicting Compass records while operational and onboarding reads remain on Compass', async () => {
  for (const failed of [false,true]) {
    const calls=[], current=[{ ...identity(),name:'Fixture Operator',eligibilities:'CapMetro' },{ ...identity({_id:id(4)}),name:'New Operator' }];
    const source=createWarehouseSource({ uri:'fake://source',databaseName:'fixture', sqlRoster:{ async loadRoster(){ if(failed)throw new Error('outage');return [rosterRow()]; } },
      createClient:()=>({ db:()=>({ collection:collection=>({ find(filter,{projection}) {
        calls.push({collection,filter,projection});let rows=[];
        if(collection==='divisions')rows=[{_id:id(1),code:'DIV_13',type:'standard'}];
        if(collection==='operators')rows=current.filter(row=>!filter._id||filter._id.$in.some(value=>String(value)===row._id));
        return {limit:()=>({toArray:async()=>rows.map(row=>Object.fromEntries(Object.keys(projection).filter(k=>k in row).map(k=>[k,row[k]])))})};
      } }) }),async close(){} }) });
    const result=await source.loadSnapshot(id(1),period);assert.equal(result.operators.length,2);assert.equal(result.operators[1].name,'New Operator');
    const fallback=calls.filter(c=>c.collection==='operators'&&c.filter._id&&c.projection.name);
    assert.equal(fallback.length,1);assert.equal(fallback[0].filter._id.$in.length,failed?2:1);
    assert.ok(calls.some(c=>c.collection==='networkkpientries'&&String(c.filter.division)===id(1)));
    await source.loadContractRoutes(id(1)); assert.ok(calls.some(c=>c.collection==='masterruncutrevisions'));
    await source.close();
  }
});
