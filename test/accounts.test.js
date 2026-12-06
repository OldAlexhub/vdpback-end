import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { effectiveIntroVideo } from '../contracting/intro-video.js';

const id = (n) => String(n).padStart(24, '0');
const divisions = [1,2].map((n) => ({ id: id(n), code: `DIV_${n}`, name: `Division ${n}`, serviceType: 'standard' }));
const providerId = id(3), otherId = id(4), now = new Date('2026-12-04T17:00:00Z');
async function setup(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'compass-accounts-')); assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await database.seedStaff({ username: 'administrator', password: 'admin-test-password' });
  await database.initializeSettings({ videoId: 'M7lc1UVf-VE', required: true });
  const warehouse = {
    async directory() { return { providers: [{ id: providerId, name: 'First Transit' }, { id: otherId, name: 'Other Transit' }], operators: [], vehicles: [] }; },
    async providerIdentity(divisionId, provider) { return [providerId, otherId].includes(provider) ? { divisionId, providerId: provider, name: provider === providerId ? 'First Transit' : 'Other Transit', orionId: provider === providerId ? 'registration-uuid' : null, providerNumber: provider === providerId ? '1032' : null, issue: provider === otherId ? 'No Orion provider ID is linked yet.' : null } : null; },
  };
  const server = createApp({ database, warehouse, divisionDirectory: { listDivisions: async () => divisions }, sessionSecret: 'accounts-test-session-secret-long-enough', now: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  function client() {
    let cookie = '';
    const call = async (url, body, method = body === undefined ? 'GET' : 'POST') => {
      const response = await fetch(origin + '/api' + url, { method, headers: { cookie, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, data: response.status === 204 ? null : await response.json() };
    };
    return { call, login: (username, password, role = 'staff') => call('/auth/login', { username, password, role }) };
  }
  const admin = client(); assert.equal((await admin.login('administrator', 'admin-test-password')).status, 200);
  return { database, directory, admin, client };
}
const staff = (patch = {}) => ({ username: 'reviewer', displayName: 'Review Staff', permissions: ['assets.view'], divisionIds: [id(1)], active: true, ...patch });

test('new staff must replace the temporary password before any workspace access; permissions and divisions are enforced', async (t) => {
  const { admin, client, database, directory } = await setup(t);
  const created = await admin.call('/staff/users', staff()); assert.equal(created.status, 201); assert.equal(created.data.passwordHash, undefined);
  const employee = client(); const login = await employee.login('reviewer', '12345678'); assert.equal(login.status, 200); assert.equal(login.data.user.mustChangePassword, true);
  assert.equal((await employee.call('/staff/divisions')).status, 403);
  assert.equal((await employee.call('/portal/staff')).status, 403);
  assert.equal((await employee.call('/auth/change-password', { password: '12345678' })).status, 400);
  const changed = await employee.call('/auth/change-password', { password: 'new-reviewer-password' }); assert.equal(changed.status, 200); assert.equal(changed.data.user.mustChangePassword, false);
  assert.deepEqual((await employee.call('/staff/divisions')).data.divisions.map((row) => row.id), [id(1)]);
  assert.equal((await employee.call(`/staff/divisions/${id(1)}/directory`)).status, 200);
  assert.equal((await employee.call(`/staff/divisions/${id(2)}/directory`)).status, 403);
  for (const url of ['/staff/users', '/staff/settings', `/staff/divisions/${id(1)}/contracting`, `/staff/divisions/${id(1)}/statements`, `/staff/divisions/${id(1)}/calculation-engine`]) assert.equal((await employee.call(url)).status, 403, url);
  assert.equal((await employee.call('/staff/users', staff({ username: 'attacker', permissions: ['users.manage'], divisionIds: null }))).status, 403);
  const reset = await admin.call(`/staff/users/${created.data.id}/reset-password`, { expectedVersion: 2 }); assert.equal(reset.status, 200);
  assert.equal((await employee.call('/staff/divisions')).status, 401);
  assert.equal((await client().login('reviewer', 'new-reviewer-password')).status, 401);
  assert.equal((await client().login('reviewer', '12345678')).data.user.mustChangePassword, true);
  const persisted = JSON.parse(await readFile(path.join(directory, 'project-demo.json'), 'utf8'));
  assert.ok(!JSON.stringify(persisted).includes('new-reviewer-password')); assert.ok(!JSON.stringify(persisted).includes('12345678'));
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.deepEqual((await reopened.findUser('reviewer', 'staff')).permissions, ['assets.view']);
  assert.equal((await database.findUser('administrator', 'staff')).mustChangePassword, false);
});

test('access edits invalidate existing sessions, duplicate usernames are atomic, and the owner is protected', async (t) => {
  const { admin, client } = await setup(t);
  const results = await Promise.all([admin.call('/staff/users', staff()), admin.call('/staff/users', staff())]);
  assert.deepEqual(results.map((row) => row.status).sort(), [201,409]);
  let user = results.find((row) => row.status === 201).data;
  const employee = client(); await employee.login('reviewer', '12345678'); await employee.call('/auth/change-password', { password: 'reviewer-new-pass' });
  const updated = await admin.call(`/staff/users/${user.id}`, { ...staff(), permissions: ['contracts.view', 'contracts.edit'], expectedVersion: 2 }, 'PATCH'); assert.equal(updated.status, 200); user = updated.data;
  assert.equal((await employee.call('/staff/divisions')).status, 401);
  await employee.login('reviewer', 'reviewer-new-pass');
  assert.equal((await employee.call(`/staff/divisions/${id(1)}/calculation-engine/engines`, { terms: { profileContract: true }, providerId })).status, 403);
  const disabled = await admin.call(`/staff/users/${user.id}`, { ...staff(), active: false, expectedVersion: user.version }, 'PATCH'); assert.equal(disabled.status, 200);
  assert.equal((await client().login('reviewer', 'reviewer-new-pass')).status, 401);
  const owner = (await admin.call('/staff/users')).data.users.find((row) => row.owner);
  assert.equal((await admin.call(`/staff/users/${owner.id}`, { ...staff(), active: false, expectedVersion: owner.version }, 'PATCH')).status, 400);
});

test('the primary administrator can gradually grant and remove division access on an existing account', async t => {
  const { admin, client } = await setup(t);
  const created = await admin.call('/staff/users', staff());
  const employee = client(); await employee.login('reviewer', '12345678');
  await employee.call('/auth/change-password', { password: 'reviewer-private-password' });
  let version = 2;
  for (const scope of [[id(1), id(2)], [id(2)]]) {
    const updated = await admin.call(`/staff/users/${created.data.id}`, { ...staff(), divisionIds: scope, expectedVersion: version }, 'PATCH');
    assert.equal(updated.status, 200); version = updated.data.version;
    assert.equal((await employee.call('/staff/divisions')).status, 401);
    await employee.login('reviewer', 'reviewer-private-password');
    assert.deepEqual((await employee.call('/staff/divisions')).data.divisions.map(row => row.id), scope);
  }
  assert.equal((await employee.call(`/staff/divisions/${id(1)}/directory`)).status, 403);
  assert.equal((await employee.call(`/staff/divisions/${id(2)}/directory`)).status, 200);
  assert.equal((await employee.call('/staff/source-sync')).status, 403);
  assert.equal((await employee.call('/staff/source-sync', {})).status, 403);
});

test('provider accounts use the resolved Orion ID, remain scoped, and share an existing account without resetting its password', async (t) => {
  const { admin, client } = await setup(t);
  const base = `/staff/divisions/${id(1)}/providers/${providerId}/account`;
  assert.equal((await admin.call(base)).data.identity.providerNumber, '1032');
  const made = await admin.call(base, { username: 'forged-name', password: 'forged-password', providerNumber: '99999' }); assert.equal(made.status, 201); assert.equal(made.data.account.username, '1032'); assert.equal(made.data.created, true);
  assert.equal((await admin.call(`/staff/divisions/${id(1)}/providers/${otherId}/account`, {})).status, 400);
  const provider = client(); assert.equal((await provider.login('1032', '12345678', 'provider')).data.user.mustChangePassword, true);
  assert.equal((await provider.call('/provider/profile')).status, 403);
  assert.equal((await provider.call('/auth/change-password', { password: 'provider-private-password' })).status, 200);
  const profile = await provider.call('/provider/profile?providerId=' + otherId); assert.equal(profile.status, 200); assert.deepEqual(profile.data.profiles.map((row) => row.provider.id), [providerId]); assert.equal(profile.data.profiles[0].provider.providerNumber, '1032'); assert.equal(profile.data.profiles[0].provider.orionId, undefined);
  for (const url of ['/staff/users', '/staff/settings', `/staff/divisions/${id(1)}/directory`, '/portal/staff']) assert.equal((await provider.call(url)).status, 403);
  const linked = await admin.call(`/staff/divisions/${id(2)}/providers/${providerId}/account`, {}); assert.equal(linked.data.created, false); assert.equal(linked.data.account.links.length, 2);
  assert.equal((await client().login('1032', '12345678', 'provider')).status, 401);
  const fresh = client(); assert.equal((await fresh.login('1032', 'provider-private-password', 'provider')).status, 200);
  assert.equal((await fresh.call('/provider/profile')).data.profiles.length, 2);
});

test('different division registrations of the same canonical provider create separate scoped accounts', async t => {
  const { database } = await setup(t);
  const actor = { id: 'test-admin' };
  const austin = await database.createProviderAccount({ divisionId: id(1), providerId, name: 'Shared Provider', orionId: 'austin-id', providerNumber: '13002' }, actor, now);
  const pennsylvania = await database.createProviderAccount({ divisionId: id(2), providerId, name: 'Shared Provider', orionId: 'pennsylvania-id', providerNumber: '12002' }, actor, now);
  assert.notEqual(austin.account.id, pennsylvania.account.id);
  assert.equal(austin.account.username, '13002'); assert.equal(pennsylvania.account.username, '12002');
  assert.deepEqual(austin.account.links.map(row => row.divisionId), [id(1)]);
  assert.deepEqual(pennsylvania.account.links.map(row => row.divisionId), [id(2)]);
  assert.equal(austin.account.mustChangePassword, true); assert.equal(pennsylvania.account.mustChangePassword, true);
  await assert.rejects(database.createProviderAccount({ divisionId: id(2), providerId: otherId, name: 'Another identity', orionId: 'different-uuid', providerNumber: '13002' }, actor, now), /different Orion identity/);
  await assert.rejects(database.createProviderAccount({ divisionId: id(1), providerId: otherId, name: 'Missing number', orionId: 'some-uuid' }, actor, now), /verified Orion provider number/);
});

test('video controls persist, keep the URL when off, apply without restart and reject stale saves', async (t) => {
  const { admin, database } = await setup(t);
  const old = (await admin.call('/staff/settings')).data;
  const saved = await admin.call('/staff/settings', { expectedVersion: old.version, introVideo: { ...old.introVideo, enabled: false } }, 'PUT'); assert.equal(saved.status, 200);
  assert.equal(saved.data.introVideo.videoId, old.introVideo.videoId); assert.equal(saved.data.introVideo.required, true);
  assert.equal(effectiveIntroVideo({ introVideo: old.introVideo }, saved.data.introVideo).required, false);
  assert.equal((await admin.call('/staff/settings', { expectedVersion: old.version, introVideo: old.introVideo }, 'PUT')).status, 409);
  await database.initializeSettings({ videoId: 'different01', required: false });
  assert.deepEqual(await database.getSettings(), saved.data);
});

test('Orion identity is taken only from the selected provider and division; conflicting IDs stay unresolved', async () => {
  let links = [{ kind: 'provider', orionId: 1032, profiles: [{ entityId: providerId, division: id(1) }] }];
  const raw = { division: { _id: id(1), code: 'DIV_1', type: 'standard' }, providers: [{ _id: providerId, name: 'First Transit' }], operators: [{ _id: id(9), provider: providerId, division: id(1) }], vehicles: [], entries: [], uberDays: [], issues: [], routes: [] };
  const warehouse = createWarehouseService({ source: { loadSnapshot: async () => raw, loadProviderLinks: async () => links }, identitySource: {
    loadProviderRegistrations: async ids => ids.map(providerId => ({ providerId, providerNumber: '10001', divisionId: 'DIV_1', request_date: '2026-12-04', ingestion_date: '2026-12-04T01:00:00Z' })),
  } });
  const period = { from: '2026-10-01', to: '2026-12-04' };
  assert.equal((await warehouse.providerIdentity(id(1), providerId, period)).orionId, '1032');
  const unique = links[0];
  raw.providers.push({ _id: otherId, name: 'Other Transit' });
  raw.operators.push({ _id: id(10), provider: otherId, division: id(1) });
  // Refresh the snapshot before checking a genuinely separate provider member.
  const conflictWarehouse = createWarehouseService({ source: { loadSnapshot: async () => raw, loadProviderLinks: async () => links }, identitySource: {
    loadProviderRegistrations: async () => [{ providerId: '1032', providerNumber: '10001', divisionId: 'DIV_1', request_date: '2026-12-04', ingestion_date: '2026-12-04T01:00:00Z' }],
  } });
  links = [{ ...unique, profiles: [...unique.profiles, { entityId: otherId, division: id(1) }] }];
  assert.equal((await conflictWarehouse.providerIdentity(id(1), providerId, period)).orionId, null);
  links = [unique];
  links = [...links, { ...links[0], orionId: 999 }];
  assert.equal((await warehouse.providerIdentity(id(1), providerId, period)).orionId, null);
  links = [{ ...links[0], profiles: [{ entityId: providerId, division: id(2) }] }];
  assert.equal((await warehouse.providerIdentity(id(1), providerId, period)).orionId, null);
  assert.equal(await warehouse.providerIdentity(id(1), otherId, period), null);
});
