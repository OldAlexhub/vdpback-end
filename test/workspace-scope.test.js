import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../app.js';
import { createProjectDatabase } from '../db/project-database.js';
import { hashPassword } from '../auth/passwords.js';
import { WORKSPACE_DIVISION_CODES, divisionFeedFilter } from '../domain/workspace-scope.js';

const id = n => String(n).padStart(24, '0');
const active = { id: id(13), code: 'DIV_13', name: 'Austin', serviceType: 'standard' };
const paused = { id: id(32), code: 'DIV_3U', name: 'DART Uber', serviceType: 'uber' };

test('workspace feed roots require an enabled exact canonical division', () => {
  const includes = divisionFeedFilter([active]);
  for (const query of [{ divisionId: active.id }, [active.id, {}], [{ divisionCode: 'DIV_13' }], { filter: { division: active.id } }, { collection: 'divisions', filter: { _id: active.id } }]) assert.equal(includes(query), true);
  for (const query of [{ divisionId: active.id, goLinkId: paused.id }, { divisionId: paused.id }, [paused.id, {}], [{ divisionCode: 'DIV_13U' }], { filter: { division: { $in: [active.id, paused.id] } } }, [[active.id]], {}, { collection: 'operators', filter: { _id: active.id } }]) assert.equal(includes(query), false);
});

for (const excluded of [paused, ...[8,11].map(n => ({
  id: id(n), code: 'DIV_' + n, name: 'Division ' + n, serviceType: 'standard',
}))]) test('staff, provider, signing and automation exclude ' + excluded.code, async t => {
  const paused = excluded;
  const providerId = id(101), token = 'a'.repeat(43), sourceReads = [];
  const passwordHash = await hashPassword('fixture-password');
  let state = { users: [{ id: 'staff', username: 'staff', displayName: 'Staff', role: 'staff', owner: true, passwordHash },
    { id: 'provider', username: 'provider', displayName: 'Provider', role: 'provider', passwordHash, links: [active, paused].map(division => ({ divisionId: division.id, providerId })) }],
    contracts: [{ id: 'paused-contract', token, status: 'awaiting_contractor', division: paused, version: 1 }], statements: [] };
  const database = createProjectDatabase({ mode: 'fixture', read: async () => structuredClone(state), update: async mutator => { state = await mutator(structuredClone(state)); } }, { enabledDivisionCodes: WORKSPACE_DIVISION_CODES });
  const app = createApp({ database, enabledDivisionCodes: WORKSPACE_DIVISION_CODES, sessionSecret: 'workspace-scope-test-secret-at-least-32',
    divisionDirectory: { listDivisions: async () => [active, paused] }, now: () => new Date('2026-12-15T17:00:00Z'),
    warehouse: { directory: async divisionId => { sourceReads.push(divisionId); return { providers: [{ id: providerId, name: 'Fixture Transit', hasOperations: false }], operators: [], vehicles: [] }; } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}/api`;
  async function login(role) {
    const result = await fetch(origin + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: role, password: 'fixture-password', role }) });
    assert.equal(result.status, 200);
    return result.headers.get('set-cookie').split(';')[0];
  }
  const staffCookie = await login('staff');
  const staff = (url, body) => fetch(origin + url, { method: body ? 'POST' : 'GET', headers: { cookie: staffCookie, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.deepEqual((await (await staff('/staff/divisions')).json()).divisions.map(row => row.id), [active.id]);
  for (const suffix of ['/directory', '/statements', '/statements/old-id', '/statement-queue?cycleId=VDP-2026-11-16', '/statement-questions', '/contracting', '/calculation-engine', '/invoicing']) {
    assert.equal((await staff(`/staff/divisions/${paused.id}${suffix}`)).status, 404, suffix);
  }
  for (const suffix of ['/statements', '/statement-runs', '/statement-holidays', '/statement-releases/release/recall', '/contracting/contracts']) {
    assert.equal((await staff(`/staff/divisions/${paused.id}${suffix}`, {})).status, 404, suffix);
  }
  assert.deepEqual(sourceReads, []);
  assert.ok([403, 404].includes((await staff(`/STAFF/DIVISIONS/${paused.id}/statements`)).status));
  assert.equal((await staff(`/staff/divisions/${active.id}/directory`)).status, 200);
  const providerCookie = await login('provider');
  const profile = await (await fetch(origin + '/provider/profile', { headers: { cookie: providerCookie } })).json();
  assert.deepEqual(profile.profiles.map(row => row.division.id), [active.id]);
  assert.deepEqual(state.users.find(row => row.role === 'provider').links.map(row => row.divisionId), [active.id, paused.id]);
  const before = structuredClone(state);
  for (const [suffix, method] of [['', 'GET'], ['/documents/document/pdf', 'GET'], ['/documents/document/sign', 'POST']]) {
    const response = await fetch(origin + '/contract-sign/' + token + suffix, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 404); assert.match((await response.json()).message, /paused/);
  }
  assert.deepEqual(state, before);
  await app.locals.statementAutomation.tick();
  assert.ok(sourceReads.length > 1);
  assert.ok(sourceReads.every(divisionId => divisionId === active.id));
  assert.deepEqual(state.statements, []);
});

test('automatic approval preserves paused releases and resumes only when their division is enabled', async () => {
  let state = { statements: [active, paused].map(division => ({ id: division.code, division, cycle: { submissionCloseDate: '2026-12-14' } })),
    statementReleases: [active, paused].map(division => ({ id: 'release-' + division.code, statementId: division.code, divisionId: division.id, stream: division.code })), statementApprovals: [] };
  const updates = [], originals = structuredClone(state.statements), storage = { read: async () => structuredClone(state), update: async (mutator, keys, scope) => {
    updates.push(typeof scope === 'function' ? scope(state) : scope);
    state = await mutator(structuredClone(state));
  } };
  await createProjectDatabase(storage, { enabledDivisionCodes: WORKSPACE_DIVISION_CODES }).autoApproveStatements(new Date('2026-12-15T17:00:00Z'));
  assert.deepEqual(state.statementApprovals.map(row => row.releaseId), ['release-DIV_13']);
  assert.deepEqual(updates, [{ ids: ['DIV_13'] }]);
  assert.deepEqual(state.statements, originals);
  await createProjectDatabase(storage, { enabledDivisionCodes: WORKSPACE_DIVISION_CODES }).autoApproveStatements(new Date('2026-12-15T17:00:00Z'));
  assert.equal(updates.length, 1, 'only paused pending releases must not open another statement-body write');
  await createProjectDatabase(storage, { enabledDivisionCodes: [...WORKSPACE_DIVISION_CODES, paused.code] }).autoApproveStatements(new Date('2026-12-15T17:00:00Z'));
  assert.equal(state.statementApprovals.length, 2);
  assert.deepEqual(state.statements, originals);
});

test('DART eligibility requires both program grants and excludes Uber even by direct URL', async t => {
  const ada = { ...active, id: id(3), code: 'DIV_3' };
  const go = { ...active, id: id(31), code: 'DIV_3GL' };
  const passwordHash = await hashPassword('fixture-password');
  const user = { id: 'staff', username: 'staff', displayName: 'Staff', role: 'staff', passwordHash, divisionIds: [ada.id] };
  const database = createProjectDatabase({ mode: 'fixture', read: async () => ({ users: [structuredClone(user)] }), update: async () => {} });
  const calls = [];
  const app = createApp({ database, sessionSecret: 'workspace-scope-test-secret-at-least-32',
    divisionDirectory: { listDivisions: async () => [go, paused, ada] },
    warehouse: { dartProviders: async query => { calls.push(query); return ['verified']; } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  const result = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'staff', password: 'fixture-password', role: 'staff' }) });
  const headers = { cookie: result.headers.get('set-cookie').split(';')[0] };
  const get = division => fetch(base + '/staff/divisions/' + division.id + '/statement-dart-providers', { headers });
  assert.equal((await get(ada)).status, 403);
  assert.equal((await get(go)).status, 403);
  assert.deepEqual(calls, []);
  user.divisionIds = null;
  assert.equal((await get(paused)).status, 403);
  assert.deepEqual(await (await get(go)).json(), { providers: ['verified'] });
  assert.deepEqual(calls, [{ divisionId: ada.id, goLinkId: go.id }]);
});
