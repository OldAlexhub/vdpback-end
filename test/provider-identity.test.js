import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProviderIdentity } from '../domain/provider-identity.js';
import { createWarehouseService } from '../domain/warehouse-service.js';

const division = { id: 'division', code: 'DIV_13' }, provider = { id: 'provider', name: 'Shared Provider' };
const snapshot = { division, providers: [provider] };
const link = orionId => ({ kind: 'provider', orionId, profiles: [
  { entityId: 'provider', division: 'division' }, { entityId: 'provider', division: 'other-division' },
  { entityId: 'other-profile', division: 'division' },
] });
const registration = (providerId, divisionId, extra = {}) => ({ providerId, providerNumber: {texas:'31002',austin:'13002',pennsylvania:'12002'}[providerId] || '13005', divisionId, request_date: '2026-12-04', ingestion_date: '2026-12-04T08:00:00Z', ...extra });
const links = ['texas', 'austin', 'pennsylvania'].map(link);
const registrations = [registration('texas', '3 - TX'), registration('austin', '13 - ATX'), registration('pennsylvania', '12 - PA')];

test('cross-location identity links resolve the selected division registration using canonical membership', () => {
  const before = structuredClone({ links, registrations });
  const result = resolveProviderIdentity(snapshot, provider.id, links, registrations);
  assert.equal(result.orionId, 'austin'); assert.equal(result.providerNumber, '13002'); assert.equal(result.divisionCode, 'DIV_13'); assert.equal(result.issue, null);
  const pa = resolveProviderIdentity({ ...snapshot, division: { ...division, code: 'DIV_12' } }, provider.id, links, registrations);
  assert.equal(pa.orionId, 'pennsylvania');
  assert.deepEqual({ links, registrations }, before);
  const explicitOther = [{ ...link('austin'), profiles: [{ entityId: provider.id, division: 'other-division' }] }];
  assert.equal(resolveProviderIdentity(snapshot, provider.id, explicitOther, registrations).orionId, null);
  assert.equal(resolveProviderIdentity(snapshot, 'not-a-member', links, registrations), null);
});

test('multiple services can share a registration, but an ADA-only ID cannot become an Uber username', () => {
  const entries = [
    { eligibilityDescription: 'DART', divisionId: '3 - TX' },
    { eligibilityDescription: 'DART GL', divisionId: '3 - TX' },
  ];
  const regs = [registration('texas', '3 - TX', { eligibilities: JSON.stringify(entries) })];
  const identify = code => resolveProviderIdentity({ ...snapshot, division: { ...division, code } }, provider.id, [link('texas')], regs);
  assert.equal(identify('DIV_3').orionId, 'texas'); assert.equal(identify('DIV_3GL').orionId, 'texas');
  assert.equal(identify('DIV_3U').orionId, null);
  entries.push({ eligibilityDescription: 'UBER D2D', divisionId: '3 - TX' }); regs[0].eligibilities = entries;
  assert.equal(identify('DIV_3U').orionId, 'texas');
});

test('a changed registration uses its latest reporting date and keeps true same-division conflicts unresolved', () => {
  const changed = [...registrations, registration('austin', '12 - PA', { request_date: '2026-12-05', ingestion_date: '2026-12-05T08:00:00Z' })];
  assert.equal(resolveProviderIdentity(snapshot, provider.id, links, changed).orionId, null);
  const two = [...registrations, registration('another-austin', '13 - ATX')];
  assert.match(resolveProviderIdentity(snapshot, provider.id, [...links, link('another-austin')], two).issue, /Multiple Orion IDs.*DIV_13/);
  const conflict = [...registrations, registration('austin', '12 - PA')];
  assert.match(resolveProviderIdentity(snapshot, provider.id, links, conflict).issue, /conflicting division/);
  const actualOther = { ...snapshot, providers: [...snapshot.providers, { id: 'other-profile', name: 'Another Provider' }] };
  assert.match(resolveProviderIdentity(actualOther, provider.id, links, registrations).issue, /multiple provider profiles/);
  assert.equal(resolveProviderIdentity(snapshot, provider.id, links, null).orionId, null);
  assert.equal(resolveProviderIdentity(snapshot, provider.id, links, registrations.slice(1)).orionId, null);
});

test('warehouse access lookup re-reads authoritative registrations and recovers after an unavailable source', async () => {
  const raw = { division: { _id: 'division', code: 'DIV_13', type: 'standard' }, providers: [{ _id: 'provider', name: 'Shared Provider' }],
    operators: [{ _id: 'operator', provider: 'provider', division: 'division' }], vehicles: [], entries: [], uberDays: [], issues: [], routes: [] };
  let fails = true, calls = 0;
  const warehouse = createWarehouseService({ source: { loadSnapshot: async () => raw, loadProviderLinks: async () => links }, identitySource: {
    async loadProviderRegistrations(ids) { calls++; assert.deepEqual(ids, ['texas', 'austin', 'pennsylvania']); if (fails) throw new Error('private source failure'); return registrations; },
  } });
  const period = { from: '2026-10-01', to: '2026-12-04' };
  const failure = await warehouse.providerIdentity('division', provider.id, period);
  assert.equal(failure.orionId, null); assert.ok(!failure.issue.includes('private'));
  fails = false;
  assert.equal((await warehouse.providerIdentity('division', provider.id, period)).orionId, 'austin');
  assert.equal(calls, 2);
});

test('numeric provider numbers preserve leading zeros and never fall back to an internal UUID', () => {
  const identify = records => resolveProviderIdentity(snapshot, provider.id, [link('austin')], records);
  assert.equal(identify([registration('austin', '13 - ATX', { providerNumber: '00123' })]).providerNumber, '00123');
  for (const value of [null, '', 'e5fda330-c7ec-4151-91c9-12fc9300d89f', '13002.0']) {
    const result = identify([registration('austin', '13 - ATX', { providerNumber: value })]);
    assert.equal(result.providerNumber, null); assert.match(result.issue, /provider number/);
  }
  const conflict = identify([registration('austin', '13 - ATX'), registration('austin', '13 - ATX', { providerNumber: '13099' })]);
  assert.equal(conflict.providerNumber, null);
});
