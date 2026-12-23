import test from 'node:test';
import assert from 'node:assert/strict';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { dartEligibleProviders } from '../domain/dart-eligibility.js';

const program = code => ({ division: { _id: code, code }, providers: [{ _id: 'one' }, { _id: 'other' }],
  links: [{ kind: 'provider', orionId: 'uuid', profiles: [{ division: code, entityId: 'one' }] }] });
const ada = program('DIV_3'), go = program('DIV_3GL');
const registration = { providerId: 'uuid', divisionId: '3 - TX', providerNumber: '012',
  request_date: '2026-12-22', ingestion_date: '2026-12-22', eligibilities:
    [{ eligibilityTitle: 'DART' }, { eligibilityTitle: 'DART Go-Link' }] };
const row = title => ({ providerId: 'uuid', eligibility_id: title, eligibility_title: title,
  eligibility_division_id: '3 - TX', isArchived: false, ingestion_date: '2026-12-22' });
const rows = [row('DART'), row('DART Go-Link')];

test('both provider links and current Orion scopes are required, repeated imports count once', () => {
  const matches = input => dartEligibleProviders(ada, go, [registration], input);
  assert.deepEqual(matches([...rows,...rows,row('Uber')]), ['one']);
  assert.deepEqual(matches([rows[0], row('Uber')]), []);
  for (const patch of [{ isArchived: true }, { eligibility_operator_id: 'op' }, { eligibility_fleet_id: 'fleet' },
    { eligibility_division_id: '5 - CA' }, { ingestion_date: '2026-12-21' }, { eligibility_id: 'DART' }]) {
    assert.deepEqual(matches([rows[0], { ...rows[1], ...patch }]), []);
  }
  assert.deepEqual(matches([...rows, { ...rows[1], isArchived: true }]), []);
  assert.deepEqual(dartEligibleProviders(ada, go, [], rows), []);
  const ambiguous = program('DIV_3GL');
  ambiguous.links[0].profiles.push({ division: 'DIV_3GL', entityId: 'other' });
  assert.deepEqual(dartEligibleProviders(ada, ambiguous, [registration], rows), []);
  assert.deepEqual(dartEligibleProviders(ada, { ...go, providers: [{ _id: 'other' }] }, [registration], rows), []);
});

test('the DART roster reads only scoped provider links and stops before reading an Uber roster', async () => {
  const divisionId = 'a'.repeat(24), provider = 'b'.repeat(24), calls = [];
  let code = 'DIV_3GL';
  const source = createWarehouseSource({ sourceSync: { reader: () => async query => {
    calls.push(query);
    return { divisions: [{ _id: divisionId, code }], operators: [{ provider }], providers: [{ _id: provider }] }[query.collection] || [];
  } } });
  await source.loadDartProviderRoster(divisionId);
  for (const call of calls) {
    if (call.collection === 'divisions') assert.equal(String(call.filter._id), divisionId);
    else if (call.collection === 'providers') {
      assert.deepEqual(call.filter._id.$in.map(String), [provider]);
      assert.deepEqual(call.projection, { _id: 1 });
    } else if (call.collection === 'rostersourcelinks') {
      assert.equal(call.filter.kind, 'provider');
      assert.deepEqual(call.filter['profiles.entityId'].$in.map(String), [provider]);
      assert.deepEqual(Object.keys(call.projection).sort(), ['_id','kind','orionId','profiles.division','profiles.entityId']);
    } else assert.equal(String(call.filter.division), divisionId);
  }
  assert.equal(calls.length, 6);
  code = 'DIV_3U'; calls.length = 0;
  assert.equal(await source.loadDartProviderRoster(divisionId), null);
  assert.deepEqual(calls.map(query => query.collection), ['divisions']);
});
