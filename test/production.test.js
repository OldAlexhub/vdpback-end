import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { runtimeConfig } from '../runtime-config.js';
import { projectMongoConfig } from '../db/project-mongo-config.js';
import { encodeProjectState, decodeProjectState } from '../db/project-state-codec.js';
import { openMongoProjectState } from '../db/mongo-project-state.js';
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
  const valueAt = (row, field) => field.split('.').reduce((value, key) => value?.[key], row);
  const expression = (row, value) => {
    if (typeof value === 'string' && value.startsWith('$')) return valueAt(row, value.slice(1));
    if (!value || typeof value !== 'object') return value;
    if (value.$and) return value.$and.every(item => !!expression(row, item));
    if (value.$eq) return expression(row, value.$eq[0]) === expression(row, value.$eq[1]);
    if (value.$cond) return expression(row, value.$cond[expression(row, value.$cond[0]) ? 1 : 2]);
    if (value.$ifNull) return expression(row, value.$ifNull[0]) ?? expression(row, value.$ifNull[1]);
    throw new Error('Unsupported fixture projection');
  };
  const condition = (value, expected) => !expected || typeof expected !== 'object' ? value === expected : Object.entries(expected).every(([key, operand]) => {
    if (key === '$ne') return value !== operand;
    if (key === '$in') return operand.includes(value);
    if (key === '$exists') return (value !== undefined) === operand;
    if (key === '$regex') return typeof value === 'string' && new RegExp(operand).test(value);
    if (key === '$not') return !condition(value, operand);
    throw new Error(`Unsupported fixture condition ${key}`);
  });
  const matches = (row, filter) => Object.entries(filter).every(([key, expected]) => key === '$or' ? expected.some(item => matches(row, item))
    : key === '$and' ? expected.every(item => matches(row, item)) : condition(valueAt(row, key), expected));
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
    find(filter, opts = {}) {
      const read = { name, filter, options: opts }; reads.push(read); let ordering, limit;
      return { sort(value) { ordering = value; return this; }, limit(value) { limit = value; return this; }, async toArray() {
        let rows = [...table(name, opts.session).values()].filter(row => matches(row, filter));
        if (ordering) { const [field, direction] = Object.entries(ordering)[0]; rows.sort((a, b) => (a[field] - b[field]) * direction); }
        if (limit) rows = rows.slice(0, limit);
        read.ids = rows.map(row => row._id);
        rows = rows.map(row => opts.projection ? Object.fromEntries(Object.entries(opts.projection).map(([key, value]) => [key,
          value === 1 ? row[key] : expression(row, value)])) : row);
        read.bytes = Buffer.byteLength(JSON.stringify(rows));
        return structuredClone(rows);
      } };
    },
    async findOne(filter) { const row = table(name).get(filter._id); return row && (!filter.expiresAt || row.expiresAt > filter.expiresAt.$gt) ? structuredClone(row) : null; },
    async deleteOne(filter) { table(name).delete(filter._id); },
    async createIndex() {},
    async bulkWrite(changes, opts) { for (const operation of changes) {
      if (operation.replaceOne) table(name, opts.session).set(operation.replaceOne.replacement._id, structuredClone(operation.replaceOne.replacement));
      else if (operation.updateOne) { const change = operation.updateOne, rows = table(name, opts.session); rows.set(change.filter._id, { ...rows.get(change.filter._id), ...structuredClone(change.update.$set) }); }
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

test('an initialized deployment starts without taking the busy project write lock or resetting the administrator', async () => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  await database.seedStaff({ username: 'accounting', password: 'fixture-password' });
  const before = await storage.read(['users']), client = fake.createClient();
  const guarded = { ...client, db(name) {
    const db = client.db(name);
    return { collection(name) { return { ...db.collection(name), async updateOne() { throw new Error('Another deployment holds the project write lock.'); } }; } };
  } };
  const replacement = await openMongoProjectState(config, { createClient: () => guarded });
  await createProjectDatabase(replacement).seedStaff({ username: 'accounting', password: 'must-not-replace-password' });
  assert.deepEqual(await replacement.read(['users']), before);
  await replacement.close(); await storage.close();
});

test('statement queues and draft updates stay scoped and preserve unrelated history and global positions', async () => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  const division = { id: 'division-13', code: 'DIV_13' }, provider = { id: 'same-id', name: 'Fixture Provider' };
  const cycle = { id: 'VDP-2026-11-16', submissionCloseDate: '2026-12-10' };
  const first = { id: 'first', version: 1, division, provider, cycle, createdAt: '2026-12-01', contentHash: 'first-hash',
    calculation: { knownSubtotalCents: 12345, gaps: [{ code: 'trip_mileage', message: 'Trip T1 needs mileage.', tripId: 'T1' }] }, terms: [], report: 'detail'.repeat(10000) };
  const second = { ...first, id: 'second', version: 2, contentHash: 'second-hash' };
  const individual = { ...first, id: 'independent', payee: { id: provider.id, type: 'operator', name: 'Individual' } };
  const unrelated = { ...first, id: 'other-division', division: { id: 'division-5', code: 'DIV_5' }, report: 'archive'.repeat(1000000) };
  const oldCycle = { ...first, id: 'old-cycle', cycle: { ...cycle, id: 'VDP-2026-11-02' } };
  await importProjectState(storage, { version: 1, users: [], statements: [first, unrelated, second, individual, oldCycle],
    statementHeads: [{ stream: `${division.id}:provider:${provider.id}:${cycle.id}`, statementId: first.id }] });
  const table = fake.tables.get('compass_finance_state');
  // Exercise mixed legacy/modern storage, including an operator without a head.
  for (const row of table.values()) if (row.key === 'statements' && row.kind === 'item' && ['first', 'second', 'independent'].includes(JSON.parse(row.json).id)) {
    delete row.statementScope; delete row.summaryJson;
  }
  const originals = structuredClone(table); fake.reads.length = 0;
  const readOnly = await openMongoProjectState(config, { createClient: fake.createClient, initialize: false });
  await createProjectDatabase(readOnly).statementQueue(division.id, cycle.id);
  assert.deepEqual(fake.tables.get('compass_finance_state'), originals, 'read-only diagnostics never populate metadata');
  await readOnly.close(); fake.reads.length = 0;
  const queue = await database.statementQueue(division.id, cycle.id);
  assert.equal(queue.length, 2); assert.equal(queue.find(row => row.payee.type === 'provider').id, first.id);
  assert.equal(queue[0].readiness.amountCents, 12345); assert.equal(queue[0].readiness.gaps[0].tripId, 'T1');
  assert.ok(fake.reads.every(read => read.bytes < 250000), 'no unrelated archive may cross the wire');
  assert.deepEqual(await database.getStatement(division.id, first.id), first);
  assert.equal(await database.getStatement('foreign', first.id), null);
  const actor = { id: 'staff', displayName: 'Accounting' };
  const duplicate = await database.saveStatement(first, actor);
  assert.equal(duplicate.id, first.id);
  fake.reads.length = 0;
  const compactQueue = await database.statementQueue(division.id, cycle.id);
  assert.deepEqual(compactQueue, queue);
  assert.ok(fake.reads.reduce((sum, read) => sum + read.bytes, 0) < 65000, 'normal saves backfill compact metadata without changing VDPs');
  const third = await database.saveStatement({ ...first, id: undefined, contentHash: 'third-hash' }, actor);
  assert.equal(third.version, 2); assert.equal(third.id, first.id);
  const after = fake.tables.get('compass_finance_state');
  for (const [id, row] of originals) if (row.key === 'statements' && row.kind === 'item' && !['first','second'].includes(JSON.parse(row.json).id)) {
    assert.equal(after.get(id).json, row.json); assert.equal(after.get(id).position, row.position);
  }
  const newRow = [...after.values()].find(row => row.key === 'statements' && row.kind === 'item' && JSON.parse(row.json).id === third.id);
  assert.equal(newRow.position, 0);
  assert.equal((await storage.read()).statements.length, 4);
  const current = await database.statementQueue(division.id, cycle.id);
  assert.equal(current.find(row => row.payee.type === 'provider').id, third.id);
  assert.equal(current.find(row => row.payee.type === 'operator').id, individual.id);
  const [fourth, secondIndividual] = await Promise.all([
    database.saveStatement({ ...first, contentHash: 'fourth-hash' }, actor),
    database.saveStatement({ ...individual, contentHash: 'individual-two' }, actor),
  ]);
  assert.equal(fourth.version, 3); assert.equal(secondIndividual.version, 2);
  const persisted = await storage.read();
  assert.equal(persisted.statements.length, 4);
  assert.equal(new Set([...fake.tables.get('compass_finance_state').values()].filter(row => row.key === 'statements' && row.kind === 'item').map(row => row.position)).size, 4);
  await storage.close();
});

test('Mongo scoped reviews, releases, approvals and questions preserve history and reject stale versions', async () => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  const division = { id: 'division-13', code: 'DIV_13' }, provider = { id: 'provider', name: 'Fixture Transit' };
  const links = [{ divisionId: division.id, providerId: provider.id }], actor = { id: 'staff', role: 'staff', displayName: 'Accounting' };
  await importProjectState(storage, { version: 1, users: [{ id: 'portal', role: 'provider', active: true, links }], statements: [] });
  const draft = { division, provider, cycle: { id: 'VDP-2026-11-16', submissionCloseDate: '2026-12-10' }, contentHash: 'one',
    calculation: { knownSubtotalCents: 100, gaps: [] }, terms: [] };
  const now = new Date('2026-12-07T15:00:00Z'), first = await database.saveStatement(draft, actor, now);
  const review = await database.reviewStatement(division.id, { statementId: first.id, contentHash: first.contentHash }, actor, now);
  const [release] = await database.releaseStatements(division.id, [{ statementId: first.id, reviewId: review.id }], actor, now);
  assert.equal((await database.releasedStatements(links)).length, 1);
  assert.deepEqual(await database.releasedStatements([]), []);
  assert.equal((await database.releasedStatement(release.id, links)).calculation.knownSubtotalCents, 100);
  await assert.rejects(database.releasedStatement(release.id, []), /not available/);
  const question = await database.askStatementQuestion(release.id, links, { aspect: 'Service', subject: 'Hours', message: 'Review these hours.' }, { id: 'portal', role: 'provider' }, now);
  await database.replyStatementQuestion(question.id, { divisionId: division.id }, { expectedVersion: 1, message: 'Reviewed.', status: 'resolved' }, actor, now);
  assert.equal((await database.statementQuestions({ divisionId: division.id }))[0].status, 'resolved');
  await database.autoApproveStatements(new Date('2026-12-11T15:00:00Z'));
  assert.equal((await database.releasedStatements(links))[0].approval.method, 'automatic');
  const [final] = await database.statementQueue(division.id,draft.cycle.id);
  assert.equal(final.readyForPayment,true);
  await assert.rejects(database.saveStatement({ ...draft, contentHash:'two' }, actor, now),/ready for payment/);
  const reopened = await database.reopenStatement(division.id,release.id,
    {approvalId:final.release.approval.id, reason:'Check service records'},actor,new Date('2026-12-12T15:00:00Z'));
  const second = await database.saveStatement({ ...draft, contentHash: 'two' }, actor, now);
  assert.equal(reopened.draftId,second.id);
  await assert.rejects(database.reviewStatement(division.id, { statementId: first.id, contentHash: first.contentHash }, actor, now), /newer calculation/);
  assert.equal((await database.getStatement(division.id, first.id)).contentHash, 'one');
  assert.equal((await database.statementQueue(division.id, draft.cycle.id))[0].id, second.id);
  assert.equal((await storage.read()).statements.length, 2);
  await storage.close();
});

test('Division 13 drafts without service leave the queue, including financial-only drafts; saved records remain', async () => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  const division = { id: 'division-13', code: 'DIV_13' }, cycle = { id: 'VDP-2026-11-16' };
  const empty = { id: 'empty', version: 1, createdAt: '2026-12-01', division, cycle, provider: { id: 'idle', name: 'Previously active' },
    summary: { completedTrips: null }, operators: [], adjustments: [], calculation: { knownSubtotalCents: null, gaps: [{ code: 'no_activity', message: 'No activity.' }] } };
  const working = { ...empty, id: 'working', provider: { id: 'working', name: 'Working' }, summary: { completedTrips: 1 },
    calculation: { knownSubtotalCents: 2100, gaps: [{ code: 'tui_attendance', message: 'Pullin missing.', records: [{ dutyId: 'worked-duty', operatorId: 'operator' }] }] } };
  const credit = { ...empty, id: 'credit', provider: { id: 'credit', name: 'Adjustment recipient' }, activity: { serviceRecords: 0 },
    adjustments: [{ id: 'actual-bonus', amountCents: 5000, treatment: 'credit' }], calculation: { knownSubtotalCents: 5000, gaps: [] } };
  await importProjectState(storage, { version: 1, users: [], statements: [empty, working, credit] });
  const before = await storage.read(['statements']);
  for (const row of fake.tables.get('compass_finance_state').values()) if (row.key === 'statements' && row.kind === 'item') {
    row.summaryVersion = 4;
    const summary = JSON.parse(row.summaryJson); delete summary.hasStatementService; row.summaryJson = JSON.stringify(summary);
  }
  const queue = await database.statementQueue(division.id, cycle.id);
  assert.deepEqual(queue.map(row => row.id).sort(), ['working']);
  assert.equal(queue.find(row => row.id === 'working').readiness.gaps[0].records[0].dutyId, 'worked-duty');
  assert.equal((await database.getStatement(division.id, credit.id)).calculation.knownSubtotalCents, 5000);
  await assert.rejects(database.reviewStatement(division.id, { statementId: credit.id }, { id: 'staff' }), /no reported trips or worked hours/);
  assert.equal((await database.listStatements(division.id)).length, 3);
  assert.deepEqual(await database.getStatement(division.id, empty.id), empty);
  await assert.rejects(database.reviewStatement(division.id, { statementId: empty.id }, { id: 'staff' }), /no reported activity or financial record/);
  assert.deepEqual(await storage.read(['statements']), before);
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

test('provider partitioned sessions rotate after password changes and clear on logout and revocation', async t => {
  const fake = fakeMongo(), storage = await openMongoProjectState(config, fake), database = createProjectDatabase(storage);
  await database.seedStaff({ username: 'accounting', password: 'fixture-password' });
  const actor = await database.findUser('accounting', 'staff');
  await database.createProviderAccount({ divisionId: 'division-13', providerId: 'fixture-provider', orionId: 'fixture-orion', providerNumber: '99002', name: 'Fixture Provider' }, actor, new Date());
  const server = createApp({ database, production: true, sessionStore: await storage.sessionStore(), sessionSecret: secret, allowedOrigins: ['https://finance.example.com'] }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await storage.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { 'Content-Type': 'application/json', Origin: 'https://finance.example.com', 'Sec-Fetch-Site': 'cross-site', 'X-Forwarded-Proto': 'https' };
  const call = (route, body, cookie = '') => fetch(base + route, { headers: { ...headers, Cookie: cookie }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const sessionCookie = response => response.headers.getSetCookie().find(value => value.startsWith('__Host-compass_finance.sid='));
  const login = await call('/auth/login', { username: '99002', password: '12345678', role: 'provider' }, 'compass_finance.sid=legacy-cookie');
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.mustChangePassword, true);
  const cookie = sessionCookie(login).split(';')[0];
  assert.ok(login.headers.getSetCookie().some(value => /^compass_finance.sid=;/.test(value) && value.includes('1970')));
  assert.equal((await (await call('/auth/session', null, cookie)).json()).user.username, '99002');
  assert.equal((await call('/portal/provider', null, cookie)).status, 403);
  const changed = await call('/auth/change-password', { password: 'replacement-fixture-password' }, cookie);
  assert.equal(changed.status, 200);
  assert.match(sessionCookie(changed), /Partitioned/);
  const replacement = sessionCookie(changed).split(';')[0];
  assert.notEqual(replacement, cookie);
  assert.equal((await (await call('/auth/session', null, cookie)).json()).user, null);
  assert.equal((await (await call('/auth/session', null, replacement)).json()).user.mustChangePassword, false);
  assert.equal((await call('/portal/provider', null, replacement)).status, 200);
  assert.equal((await call('/portal/staff', null, replacement)).status, 403);
  const logout = await call('/auth/logout', {}, replacement);
  assert.equal(logout.status, 204);
  assert.match(sessionCookie(logout), /Partitioned/);
  assert.match(sessionCookie(logout), /Expires=Thu, 01 Jan 1970/);
  assert.equal((await (await call('/auth/session', null, replacement)).json()).user, null);
  const again = await call('/auth/login', { username: '99002', password: 'replacement-fixture-password', role: 'provider' });
  const account = await database.findUser('99002', 'provider');
  await database.resetAccountPassword(account.id, account.version, actor, new Date());
  const revoked = await call('/auth/session', null, sessionCookie(again).split(';')[0]);
  assert.equal(revoked.status, 401);
  assert.match(sessionCookie(revoked), /Partitioned/);
  assert.match(sessionCookie(revoked), /Expires=Thu, 01 Jan 1970/);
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
  assert.equal(login.status, 200); const cookie = login.headers.getSetCookie().find(value => value.startsWith('__Host-compass_finance.sid=')); assert.match(cookie, /Secure/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=None/); assert.match(cookie, /Partitioned/); assert.match(cookie, /Path=\//); assert.doesNotMatch(cookie, /Domain=/i);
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
