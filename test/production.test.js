import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { runtimeConfig } from '../runtime-config.js';
import { projectMongoConfig, encodeProjectState, decodeProjectState, openMongoProjectState } from '../db/mongo-project-state.js';
import { createProjectDatabase } from '../db/project-database.js';
import { importProjectState } from '../db/import-project-state.js';
import { MongoSessionStore } from '../auth/mongo-session-store.js';
import { createApp } from '../app.js';
import { loginThrottle } from '../auth/login-throttle.js';
import { projectMongoStartupError } from '../db/mongo-startup-error.js';

const config = { uri: 'mongodb://fixture/finance', sourceUri: 'mongodb://source/warehouse', sourceDatabaseName: 'warehouse' };
const secret = 'production-fixture-session-secret-32-characters';
// Transactional fake, isolated from all source and project databases. A failed
// callback rolls back its changes; separate client objects share committed data.
function fakeMongo() {
  const tables = new Map(), calls = [], reads = []; let queue = Promise.resolve();
  const table = (name, session) => { const scope = session?.tables || tables; if (!scope.has(name)) scope.set(name, new Map()); return scope.get(name); };
  const collection = name => ({
    async updateOne(filter, update, opts = {}) {
      const rows = table(name, opts.session); let row = rows.get(filter._id);
      if (!row && !opts.upsert) return { matchedCount: 0 };
      row = row || { _id: filter._id, ...update.$setOnInsert };
      row = { ...row, ...update.$set };
      for (const [key, value] of Object.entries(update.$inc || {})) row[key] = (row[key] || 0) + value;
      rows.set(row._id, structuredClone(row)); return { matchedCount: 1 };
    },
    find(filter, opts = {}) { reads.push({ name, filter }); return { toArray: async () => [...table(name, opts.session).values()].filter(row => row._id !== filter._id?.$ne && (!filter.key || filter.key.$in.includes(row.key))).map(row => structuredClone(row)) }; },
    async findOne(filter) { const row = table(name).get(filter._id); return row && (!filter.expiresAt || row.expiresAt > filter.expiresAt.$gt) ? structuredClone(row) : null; },
    async deleteOne(filter) { table(name).delete(filter._id); },
    async createIndex() {},
    async bulkWrite(changes, opts) { for (const operation of changes) {
      if (operation.replaceOne) table(name, opts.session).set(operation.replaceOne.replacement._id, structuredClone(operation.replaceOne.replacement));
      else table(name, opts.session).delete(operation.deleteOne.filter._id);
    } },
  });
  const createClient = () => ({
    async connect() {}, async close() {},
    db(name) { calls.push(name); return { collection: name => collection(name) }; },
    startSession() { return { async withTransaction(fn, options) {
      assert.equal(options.readConcern.level, 'snapshot'); assert.equal(options.writeConcern.w, 'majority');
      const operation = queue.then(async () => {
        this.tables = structuredClone(tables);
        const result = await fn(); tables.clear(); for (const [key, value] of this.tables) tables.set(key, value); return result;
      }); queue = operation.catch(() => {}); return operation;
    }, async endSession() {} }; },
  });
  return { createClient, tables, calls, reads, collection };
}

test('account writes read only their scoped records and preserve statement and template history', async () => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  await importProjectState(storage, { version: 1, users: [], statements: [{ id: 'historic', amountCents: 456 }], contractTemplates: [{ id: 'pdf', bytes: 'original' }] });
  await database.seedStaff({ username: 'accounting', password: 'fixture-password' });
  const actor = await database.findUser('accounting', 'staff'); fake.reads.length = 0;
  await database.createStaffAccount({ username: 'reviewer', displayName: 'Reviewer', permissions: ['assets.view'], divisionIds: null, active: true }, actor, new Date());
  assert.ok(fake.reads.length > 0);
  assert.ok(fake.reads.every(({ filter }) => filter.key && filter.key.$in.every(key => ['version', 'users', 'accountEvents'].includes(key))));
  const state = await storage.read();
  assert.deepEqual(state.statements, [{ id: 'historic', amountCents: 456 }]);
  assert.deepEqual(state.contractTemplates, [{ id: 'pdf', bytes: 'original' }]);
  await assert.rejects(storage.update(data => ({ ...data, statements: [] }), ['users']), /declared scope/);
  assert.deepEqual((await storage.read()).statements, state.statements);
  await storage.close();
});

test('production configuration binds Render PORT, requires persistent storage and validates exact HTTPS origins', () => {
  const env = { NODE_ENV: 'production', PORT: '10000', MONGO_URL_PROJECT_DATABASE: config.uri, SESSION_SECRET: secret, RENDER_EXTERNAL_URL: 'https://backend.example.com', ALLOWED_ORIGINS: 'https://finance.example.com' };
  assert.deepEqual(runtimeConfig(env), { production: true, port: 10000, host: '0.0.0.0', allowedOrigins: ['https://backend.example.com', 'https://finance.example.com'] });
  for (const changes of [{ MONGO_URL_PROJECT_DATABASE: 'demo://compass-finance' }, { ALLOWED_ORIGINS: '*' }, { ALLOWED_ORIGINS: 'http://finance.example.com' }, { SESSION_SECRET: 'replace-with-a-random-secret-of-at-least-32-characters' }]) assert.throws(() => runtimeConfig({ ...env, ...changes }));
  assert.throws(() => runtimeConfig({ ...env, NODE_ENV: 'development', RENDER: 'true', MONGO_URL_PROJECT_DATABASE: 'demo://compass-finance' }), /Production requires/);
  assert.equal(runtimeConfig({ SESSION_SECRET: secret }).host, '127.0.0.1');
  assert.equal(projectMongoConfig({ ...config, uri: 'mongodb://fixture/' }).databaseName, 'compass_finance');
  for (const args of [{ ...config, uri: config.sourceUri }, { ...config, databaseName: 'warehouse' }, { ...config, databaseName: 'bigstar_db' }, { ...config, databaseName: 'admin' }]) assert.throws(() => projectMongoConfig(args));
});

test('repeated sign-in attempts are limited per address and recover after the window', () => {
  let time = 1000, passed = 0, status;
  const throttle = loginThrottle({ now: () => time, limit: 2, windowMs: 5000 });
  const response = { set(key, value) { assert.equal(key, 'Retry-After'); assert.equal(value, '5'); }, status(value) { status = value; return this; }, json() {} };
  const request = { method: 'POST', ip: 'fixture-address' };
  for (let index = 0; index < 3; index++) throttle(request, response, () => passed++);
  assert.equal(passed, 2); assert.equal(status, 429);
  time += 5001; throttle(request, response, () => passed++); assert.equal(passed, 3);
});

test('Mongo project records round-trip beyond the total BSON document limit and preserve order and immutable IDs', () => {
  const state = { version: 1, users: [], statements: Array.from({ length: 20 }, (_, i) => ({ id: `snapshot-${i}`, note: 'x'.repeat(1024 * 1024), amountCents: i })), settings: { version: 1 } };
  const records = encodeProjectState(state);
  assert.ok(records.size > state.statements.length);
  assert.deepEqual(decodeProjectState([...records.values()].reverse()), state);
  assert.throws(() => encodeProjectState({ ...state, users: [{ id: 'duplicate' }, { id: 'duplicate' }] }), /Duplicate/);
});

test('separate Mongo clients preserve concurrent domain changes, rollback failures and refuse destructive imports', async () => {
  const fake = fakeMongo(), first = await openMongoProjectState(config, fake), second = await openMongoProjectState(config, fake);
  const a = createProjectDatabase(first), b = createProjectDatabase(second);
  const source = { version: 1, users: [], calculationRevisions: [{ id: 'historic', terms: { amount: 123 } }], statements: [{ id: 'original', amountCents: 456 }] };
  await importProjectState(first, source); await importProjectState(first, source);
  await Promise.all([a.getPayCycleSchedule(2026), b.getPayCycleSchedule(2027)]);
  await a.seedStaff({ username: 'accounting', password: 'fixture-password' });
  assert.equal((await b.findUser('accounting', 'staff')).owner, true);
  assert.equal((await first.read()).calculationRevisions[0].id, 'historic');
  assert.equal((await first.read()).statements[0].amountCents, 456);
  assert.equal((await first.read(['users'])).statements, undefined);
  await assert.rejects(importProjectState(first, source), /already contains data/);
  await assert.rejects(first.update(() => { throw new Error('intentional rollback'); }), /rollback/);
  assert.equal((await b.findUser('accounting', 'staff')).username, 'accounting');
  assert.ok(fake.calls.every(name => name === 'finance'));
  const failure = { createClient: () => ({ async connect() { throw new Error('secret mongodb://credentials'); }, async close() {} }) };
  await assert.rejects(openMongoProjectState(config, failure), error => error.message.includes('Check project credentials') && !error.message.includes('secret'));
});

test('Mongo startup diagnostics distinguish failures without leaking driver messages or credentials', async () => {
  const sensitive = 'mongodb://private-user:private-password@private-host/private-db';
  const cases = [
    [{ code: 18 }, 'MONGO_AUTH'], [{ code: 8000, message: `bad auth ${sensitive}` }, 'MONGO_AUTH'],
    [{ code: 13 }, 'MONGO_PERMISSIONS'], [{ name: 'MongoParseError' }, 'MONGO_URI'],
    [{ code: 'ENOTFOUND' }, 'MONGO_DNS'], [{ code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' }, 'MONGO_TLS_ALERT'],
    [{ code: 'CERT_HAS_EXPIRED' }, 'MONGO_TLS'],
    [{ code: 20 }, 'MONGO_TRANSACTIONS'], [{ code: 85 }, 'MONGO_INDEX'],
    [{ name: 'MongoServerSelectionError' }, 'MONGO_NETWORK'], [{ code: 'ETIMEDOUT' }, 'MONGO_NETWORK'],
    [{ name: 'MongoServerSelectionError', reason: { servers: new Map([['private-host', { error: { cause: { code: 18 } } }]]) } }, 'MONGO_AUTH'],
    [{}, 'MONGO_STARTUP'],
  ];
  for (const [detail, code] of cases) {
    const result = projectMongoStartupError({ message: sensitive, ...detail }, 'connection');
    assert.equal(result.code, code); assert.equal(result.stage, 'connection');
    assert.doesNotMatch(result.stack, /private-|mongodb:\/\//);
    assert.equal(result.cause, undefined);
  }
  assert.equal(projectMongoStartupError({}, sensitive).stage, 'startup');
  await assert.rejects(openMongoProjectState(config, { createClient() { throw new Error(sensitive); } }), error => error.code === 'MONGO_URI' && !error.message.includes(sensitive));
  for (const failureStage of ['connection', 'project initialization', 'project index', 'transaction read', 'session index']) {
    const fake = fakeMongo(), base = fake.createClient(); let closed = false;
    const fail = () => { throw Object.assign(new Error(sensitive), { code: 13 }); };
    const client = { ...base, async close() { closed = true; },
      connect: failureStage === 'connection' ? fail : base.connect,
      db(name) { const database = base.db(name); return { collection(name) {
        const collection = database.collection(name);
        if (failureStage === 'project initialization') collection.updateOne = fail;
        if (failureStage === 'project index' || (failureStage === 'session index' && name === 'compass_finance_sessions')) collection.createIndex = fail;
        if (failureStage === 'transaction read') collection.find = fail;
        return collection;
      } }; },
    };
    const check = error => error.code === 'MONGO_PERMISSIONS' && error.stage === failureStage && !error.message.includes(sensitive);
    if (failureStage === 'session index') {
      const storage = await openMongoProjectState(config, { createClient: () => client });
      await assert.rejects(storage.sessionStore(), check); await storage.close();
    } else await assert.rejects(openMongoProjectState(config, { createClient: () => client }), check);
    assert.equal(closed, true);
  }
});

test('HTTPS proxy login survives app recreation, trusted frontend works, other origins and expired sessions are rejected', async t => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  await database.seedStaff({ username: 'accounting', password: 'fixture-password' });
  const options = { database, production: true, sessionSecret: secret, allowedOrigins: ['https://finance.example.com'], divisionDirectory: { listDivisions: async () => [] } };
  assert.throws(() => createApp(options), /persistent session/);
  const start = async () => { const app = createApp({ ...options, sessionStore: await storage.sessionStore() }); const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); return server; };
  let server = await start(); t.after(() => new Promise(resolve => server.close(resolve)));
  let base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', Origin: 'https://finance.example.com', 'Sec-Fetch-Site': 'cross-site', 'X-Forwarded-Proto': 'https' };
  const preflight = await fetch(base + '/api/auth/login', { method: 'OPTIONS', headers }); assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), headers.Origin);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ username: 'accounting', password: 'fixture-password', role: 'staff' }) });
  assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie'); assert.match(cookie, /Secure/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=None/);
  await new Promise(resolve => server.close(resolve)); server = await start(); base = `http://127.0.0.1:${server.address().port}`;
  const auth = { ...headers, Cookie: cookie.split(';')[0] };
  assert.equal((await fetch(base + '/api/staff/divisions', { headers: auth })).status, 200);
  const navigation = { Cookie: auth.Cookie, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'X-Forwarded-Proto': 'https' };
  assert.equal((await fetch(base + '/api/staff/divisions', { headers: navigation })).status, 200);
  assert.equal((await fetch(base + '/api/staff/divisions', { headers: { ...auth, Origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await fetch(base + '/api/auth/logout', { method: 'POST', headers: { ...navigation, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(base + '/api/auth/logout', { method: 'POST', headers: { ...auth, Origin: 'https://attacker.example' }, body: '{}' })).status, 403);
  const sessions = fake.tables.get('compass_finance_sessions'); for (const row of sessions.values()) row.expiresAt = new Date(0);
  assert.equal((await fetch(base + '/api/staff/divisions', { headers: auth })).status, 401);
  const store = new MongoSessionStore(fake.collection('test_sessions'));
  await new Promise((resolve, reject) => store.set('fixture-sid', { cookie: { expires: new Date(Date.now() + 60000) }, user: {} }, error => error ? reject(error) : resolve()));
  await new Promise((resolve, reject) => store.destroy('fixture-sid', error => error ? reject(error) : resolve()));
  assert.equal(await new Promise((resolve, reject) => store.get('fixture-sid', (error, row) => error ? reject(error) : resolve(row))), null);
});
