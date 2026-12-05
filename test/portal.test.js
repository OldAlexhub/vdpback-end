import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { openProjectDatabase } from '../db/project-database.js';
import { verifyPassword } from '../auth/passwords.js';
import { createApp } from '../app.js';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'compass-finance-test-'));
  t.after(async () => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
    assert.ok(path.basename(resolved).startsWith('compass-finance-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await database.seedStaff({ username: 'teststaff', password: 'test-password-only' });
  return { database, directory };
}

test('demo staff persists across database reopen with only a password hash stored', async (t) => {
  const { directory } = await fixture(t);
  const contents = await readFile(path.join(directory, 'project-demo.json'), 'utf8');
  assert.ok(!contents.includes('test-password-only'));
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  const user = await reopened.findUser('teststaff', 'staff');
  assert.equal(user.role, 'staff');
  assert.ok(await verifyPassword('test-password-only', user.passwordHash));
  assert.equal(await verifyPassword('wrong-password', user.passwordHash), false);
  assert.equal(await reopened.findUser('teststaff', 'provider'), null);
});

test('startup seeding preserves an existing staff account', async (t) => {
  const { database, directory } = await fixture(t);
  const original = await database.findUser('teststaff', 'staff');
  await database.seedStaff({ username: 'TESTSTAFF', password: 'a-different-password' });
  assert.deepEqual(await database.findUser('teststaff', 'staff'), original);
  assert.equal(JSON.parse(await readFile(path.join(directory, 'project-demo.json'), 'utf8')).users.length, 1);
});

test('missing project configuration and protected source database names are rejected before connecting', async () => {
  for (const uri of ['', undefined, 'mongodb://127.0.0.1/bigstar_db', 'mongodb+srv://example.invalid/admin']) {
    await assert.rejects(openProjectDatabase({ uri }), /dedicated|MONGO_URL_PROJECT_DATABASE/);
  }
});

test('unreadable demo data fails without replacing existing data', async (t) => {
  const { directory } = await fixture(t);
  const filename = path.join(directory, 'project-demo.json');
  await writeFile(filename, '{invalid-data');
  await assert.rejects(openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory }), /Existing data was not changed/);
  assert.equal(await readFile(filename, 'utf8'), '{invalid-data');
});

test('staff sign-in, session restoration, portal boundaries and logout work over HTTP', async (t) => {
  const { database } = await fixture(t);
  let directoryReads = 0;
  let directoryFails = false;
  const divisions = [{ id: 'div-1', code: 'DIV_1', name: 'Division 1', serviceType: 'standard', timezone: 'America/New_York', active: true }];
  const divisionDirectory = { async listDivisions() {
    directoryReads++;
    if (directoryFails) throw new Error('Sensitive driver connection details');
    return divisions;
  } };
  const server = createApp({ database, sessionSecret: 'a-test-only-session-secret-with-32-characters', divisionDirectory, now: () => new Date('2026-12-03T15:00:00Z') }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = 'http://127.0.0.1:' + server.address().port;
  const login = (body) => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await fetch(base + '/api/portal/staff')).status, 401);
  assert.equal((await fetch(base + '/api/staff/divisions')).status, 401);
  assert.equal((await fetch(base + '/api/staff/pay-cycles')).status, 401);
  assert.equal((await fetch(base + '/api/staff/pay-cycles/source')).status, 401);
  assert.equal(directoryReads, 0);
  assert.deepEqual(await (await fetch(base + '/api/auth/session')).json(), { user: null, mode: 'demo' });
  assert.equal((await login({ username: 'teststaff', password: 'wrong', role: 'staff' })).status, 401);
  assert.equal((await login({ username: 'teststaff', password: 'test-password-only', role: 'provider' })).status, 401);
  assert.equal((await login({ username: { $ne: null }, password: 'test-password-only', role: 'staff' })).status, 400);
  assert.equal((await login({ username: 'teststaff', password: 'test-password-only', role: 'admin' })).status, 400);

  const result = await login({ username: ' TESTSTAFF ', password: 'test-password-only', role: 'staff' });
  assert.equal(result.status, 200);
  const responseBody = await result.json();
  assert.equal(responseBody.user.role, 'staff');
  assert.ok(!Object.hasOwn(responseBody.user, 'passwordHash'));
  const setCookie = result.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const headers = { Cookie: setCookie.split(';')[0] };
  const payResponse = await fetch(base + '/api/staff/pay-cycles', { headers });
  assert.equal(payResponse.status, 200);
  const payBody = await payResponse.json();
  assert.equal(payBody.year, 2026);
  assert.equal(payBody.policy.scope, 'all_divisions');
  assert.equal(payBody.cycles.length, 29);
  assert.equal(payBody.summary.nextRemittance.remittanceDate, '2026-12-04');
  assert.equal((await (await fetch(base + '/api/staff/pay-cycles?year=2027', { headers })).json()).year, 2027);
  for (const query of ['year=2025', 'year=2101', 'year=2026.5', 'year=2026abc', 'year=2026&year=2027', 'year=']) {
    assert.equal((await fetch(base + '/api/staff/pay-cycles?' + query, { headers })).status, 400);
  }
  const sourcePdf = await fetch(base + '/api/staff/pay-cycles/source', { headers });
  assert.equal(sourcePdf.status, 200);
  assert.match(sourcePdf.headers.get('content-type'), /application\/pdf/);
  assert.equal((await fetch(base + '/api/staff/pay-cycles', { headers, method: 'POST' })).status, 404);
  const directoryResponse = await fetch(base + '/api/staff/divisions', { headers });
  assert.equal(directoryResponse.status, 200);
  assert.equal(directoryResponse.headers.get('cache-control'), 'no-store');
  const directoryBody = await directoryResponse.json();
  assert.deepEqual(directoryBody.divisions, divisions);
  assert.ok(!Number.isNaN(Date.parse(directoryBody.refreshedAt)));
  divisions.push({ ...divisions[0], id: 'div-2', code: 'DIV_2', name: 'Division 2' });
  assert.equal((await (await fetch(base + '/api/staff/divisions', { headers })).json()).divisions.length, 2);
  assert.equal(directoryReads, 2);
  directoryFails = true;
  const failureResponse = await fetch(base + '/api/staff/divisions', { headers });
  assert.equal(failureResponse.status, 503);
  assert.ok(!(await failureResponse.text()).includes('Sensitive driver'));
  assert.equal((await fetch(base + '/api/staff/divisions', { headers, method: 'POST' })).status, 404);
  assert.deepEqual((await (await fetch(base + '/api/auth/session', { headers })).json()).user, responseBody.user);
  const portal = await fetch(base + '/api/portal/staff', { headers });
  assert.equal(portal.status, 200);
  assert.equal((await portal.json()).paymentsEnabled, false);
  assert.equal((await fetch(base + '/api/portal/provider', { headers })).status, 403);
  assert.equal((await fetch(base + '/api/auth/logout', { method: 'POST', headers })).status, 204);
  assert.equal((await fetch(base + '/api/portal/staff', { headers })).status, 401);
  assert.equal((await fetch(base + '/api/staff/divisions', { headers })).status, 401);
  assert.equal((await (await fetch(base + '/api/auth/session', { headers })).json()).user, null);

  const originalFind = database.findUser;
  const provider = { ...await originalFind('teststaff', 'staff'), id: 'provider-test', username: 'provider-test', role: 'provider' };
  database.findUser = async (username, role) => username === provider.username && role === provider.role ? provider : originalFind(username, role);
  const providerResponse = await login({ username: provider.username, password: 'test-password-only', role: 'provider' });
  assert.equal(providerResponse.status, 200);
  const providerCookie = providerResponse.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/api/staff/divisions', { headers: { Cookie: providerCookie } })).status, 403);
  assert.equal((await fetch(base + '/api/staff/pay-cycles', { headers: { Cookie: providerCookie } })).status, 403);
  assert.equal((await fetch(base + '/api/staff/pay-cycles/source', { headers: { Cookie: providerCookie } })).status, 403);
  assert.equal(directoryReads, 3);
});
