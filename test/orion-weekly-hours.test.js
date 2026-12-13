import test from 'node:test';
import assert from 'node:assert/strict';
import { weeklyOrionHours, followingMonday, ORION_HOURS_POLICY } from '../domain/orion-weekly-hours.js';
import { orionHistory, appendOrionSnapshot } from './fixtures/orion-hours.js';

const division = { _id: 'division', code: 'DIV_13', type: 'standard' }, payee = { type: 'provider', id: 'provider' };
const resolve = (input, from = '2026-11-16', selected = division, owner = payee) => weeklyOrionHours(input, selected, owner, from);

test('Orion changes start the following Monday and carry forward without altering the current week', () => {
  const input = appendOrionSnapshot(orionHistory(40), 50, '2026-11-18');
  appendOrionSnapshot(input, 60, '2026-11-23');
  const before = structuredClone(input), first = resolve(input), second = resolve(input, '2026-11-23');
  assert.equal(first.hours, 40); assert.equal(second.hours, 50);
  assert.equal(resolve(input, '2026-11-30').hours, 60); assert.equal(resolve(input, '2027-01-04').hours, 60);
  assert.equal(first.policy, ORION_HOURS_POLICY); assert.equal(first.effectiveFrom, '2026-11-16');
  assert.equal(second.sourceSnapshots[0].reportedOn, '2026-11-18');
  assert.match(second.sourceSnapshots[0].eligibilities[0].sourceHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(input, before);
  assert.equal(followingMonday('2026-11-16'), '2026-11-23');
  assert.equal(followingMonday('2026-11-22'), '2026-11-23');
  assert.equal(followingMonday('2026-12-31'), '2027-01-04');
  assert.equal(followingMonday('2026-02-30'), null); assert.equal(followingMonday(new Date('invalid')), null);
});

test('later reports never backfill unknown historical targets; missing and zero remain different', () => {
  assert.equal(resolve(orionHistory(40, 'DIV_13', '2026-11-16')).hours, null);
  assert.match(resolve(orionHistory(40, 'DIV_13', '2026-11-16')).reason, /not backdated/);
  assert.equal(resolve(orionHistory(0)).hours, 0); assert.equal(resolve(orionHistory(0)).historical, true);
  for (const hours of [null, undefined, '40', -1, NaN, Infinity]) {
    const input = orionHistory(); input.eligibilities[0].eligibility_contract_hours = hours;
    assert.equal(resolve(input).hours, null);
  }
  assert.equal(resolve({ ...orionHistory(), available: false }).hours, null);
  assert.equal(resolve(orionHistory(), '2026-11-17').hours, null);
});

test('the latest complete provider import wins before eligibility filtering and never resurrects removed hours', () => {
  const input = orionHistory(40), correction = orionHistory(20);
  for (const row of [...correction.snapshots, ...correction.eligibilities]) row.ingestion_date = '2026-11-16T02:00:00Z';
  input.snapshots.push(...correction.snapshots); input.eligibilities.push(...correction.eligibilities);
  assert.equal(resolve(input).hours, 20);
  correction.eligibilities[0].eligibility_title = 'Uber'; correction.eligibilities[0].eligibility_description = 'Uber';
  assert.equal(resolve(input).hours, null);
  const empty = appendOrionSnapshot(orionHistory(40), 60, '2026-11-18');
  empty.snapshots.at(-1).eligibility_count = 0; empty.eligibilities.pop();
  assert.equal(resolve(empty, '2026-11-23').hours, null);
  const mismatch = orionHistory(); mismatch.snapshots[0].ingestion_date = '2026-11-16T03:00:00Z';
  assert.match(resolve(mismatch).reason, /does not match/);
  assert.equal(resolve(mismatch).checkIncomplete, true);
  const partial = orionHistory(); partial.snapshots[0].eligibility_count = 2;
  assert.equal(resolve(partial).hours, null);
  assert.equal(resolve(partial).checkIncomplete, true);
});

test('duplicates count once while conflicting snapshots, scopes, hours and identities remain unresolved', () => {
  const input = orionHistory(); input.snapshots.push(structuredClone(input.snapshots[0])); input.eligibilities.push(structuredClone(input.eligibilities[0]));
  assert.equal(resolve(input).hours, 40);
  const badParent = structuredClone(input); badParent.snapshots[1].divisionId = 'DIV_6';
  assert.equal(resolve(badParent).hours, null);
  for (const patch of [{ eligibility_contract_hours: 41 }, { eligibility_title: 'Uber', eligibility_description: 'Uber' }, { eligibility_division_id: 'DIV_6' }]) {
    const conflict = structuredClone(input); Object.assign(conflict.eligibilities[1], patch);
    assert.equal(resolve(conflict).hours, null);
  }
  for (const patch of [{ eligibility_operator_id: 'operator' }, { eligibility_fleet_id: 'vehicle' }, { eligibility_provider_id: 'another-provider' }, { eligibility_id: null }, { isArchived: true }]) {
    const scoped = orionHistory(); Object.assign(scoped.eligibilities[0], patch); assert.equal(resolve(scoped).hours, null);
  }
  const archived = orionHistory(); archived.snapshots[0].isArchived = true; assert.equal(resolve(archived).hours, null);
  const invalid = orionHistory(); invalid.eligibilities[0].request_date = 'not-a-date'; assert.equal(resolve(invalid).hours, null);
});

test('exact canonical division links and service eligibility are required without allocating provider totals to operators', () => {
  const input = orionHistory(); input.links[0].profiles.push({ division: 'other-division', entityId: 'other-provider' });
  assert.equal(resolve(input).hours, 40);
  input.links[0].profiles.push({ division: 'division', entityId: 'cross-product-profile' });
  assert.equal(resolve(input).hours, 40);
  input.canonicalProviderIds.push('cross-product-profile'); assert.equal(resolve(input).hours, null);
  assert.equal(resolve(orionHistory(), '2026-11-16', division, { type: 'operator', id: 'operator' }).hours, null);
  assert.equal(resolve(orionHistory(), '2026-11-16', { ...division, type: 'uber' }).hours, null);
  const wrongDivision = orionHistory(); wrongDivision.links[0].profiles[0].division = 'other-division'; assert.equal(resolve(wrongDivision).hours, null);
  const dart = orionHistory(40, 'DIV_3'); dart.snapshots[0].divisionId = '3 - TX'; dart.eligibilities[0].eligibility_division_id = '3 - TX';
  assert.equal(resolve(dart, '2026-11-16', { ...division, code: 'DIV_3' }).hours, 40);
  assert.equal(resolve(dart, '2026-11-16', { ...division, code: 'DIV_3GL' }).hours, null);
  const night = orionHistory(40, 'DIV_10'); night.snapshots[0].eligibility_count = 2;
  night.eligibilities.push({ ...night.eligibilities[0], eligibility_id: 'night', eligibility_title: 'TDEV NIGHT', eligibility_description: 'TDEV NIGHT' });
  assert.equal(resolve(night, '2026-11-16', { ...division, code: 'DIV_10' }).hours, null);
});

test('several linked registrations in the same service remain ambiguous instead of being added together', () => {
  const input = orionHistory(), second = orionHistory();
  second.links[0].orionId = 'second';
  for (const row of [...second.snapshots, ...second.eligibilities]) row.providerId = 'second';
  second.eligibilities[0].eligibility_provider_id = 'second';
  for (const field of ['links','snapshots','eligibilities']) input[field].push(...second[field]);
  assert.equal(resolve(input).hours, null);
  second.snapshots[0].divisionId = 'DIV_6'; assert.equal(resolve(input).hours, 40);
});
