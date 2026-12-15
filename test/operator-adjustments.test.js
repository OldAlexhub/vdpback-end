import test from 'node:test';
import assert from 'node:assert/strict';
import { adjustmentIdentities, buildOperatorAdjustments, moneyCents } from '../domain/operator-adjustments.js';
import { createOrionFinanceSource } from '../db/source-orion-finance.js';
import { createWarehouseService } from '../domain/warehouse-service.js';

const period = { from: '2026-10-01', to: '2026-12-03' };
const snapshot = () => ({ division: { _id: 'division', code: 'DIV_6' }, period,
  operatorAliases: { operator: 'operator', old: 'operator' }, vehicleAliases: { vehicle: 'vehicle' },
  operators: [{ id: 'operator', name: 'Operator One' }, { id: 'other', name: 'Other Operator' }],
  facts: [{ operatorId: 'operator', vehicleId: 'vehicle', date: '2026-11-01' }],
});
const links = () => [
  { kind: 'operator', orionId: 'orion-operator', profiles: [{ entityId: 'operator', division: 'division' }, { entityId: 'old', division: 'division' }] },
  { kind: 'vehicle', orionId: 'orion-vehicle', profiles: [{ entityId: 'vehicle', division: 'division' }] },
];
const record = (fields = {}) => ({ id: 'fine-1', date: '2026-11-01', referenceOperatorId: 'orion-operator', operatorId: null,
  fineAmount: 50, fineType: 'Violations', commentText: 'Recorded liquidated damages', isArchived: false,
  performanceDetails: JSON.stringify([{ divisionID: '6 - FL', description: 'Options are not assessed charges' }]),
  ingestion_date: '2026-12-03T12:00:00Z', ...fields });
const build = (raw, data = snapshot(), sourceLinks = links()) => buildOperatorAdjustments(data, 'operator', adjustmentIdentities(data, sourceLinks), raw);
const toll = (fields = {}) => ({ transaction_number: 'toll-1', row_key: 'toll-1|date|1', date: '2026-11-01', division_id: '6 - FL',
  fleet_id: 'orion-vehicle', driver: 'OPERATOR ONE', debit: 1.38, is_within_start_end_time: 'Yes', fleet_match_status: 'MATCHED', ...fields });

test('amounts preserve decimal cents and reversals, rejecting ambiguous or malformed values', () => {
  for (const [amount, cents] of [[.1, 10], [.29, 29], ['562.50', 56250], ['50.000', 5000], ['-1.38', -138], [0, 0]]) assert.equal(moneyCents(amount), cents);
  for (const amount of [null, '', 'pending', '1,000', '$12', '0.123', true, Infinity, '900719925474099100']) assert.equal(moneyCents(amount), null);
});

test('latest source IDs deduplicate and archived or corrected records cannot resurrect old charges', () => {
  const current = record();
  const result = build({ orion: [record({ fineAmount: 20, ingestion_date: '2026-12-01' }), current, { ...current }, record({ id: 'archived', isArchived: true }), record({ id: 'past', date: '2026-09-30' })] });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].amountCents, 5000);
  assert.equal(result.totals.find((total) => total.category === 'liquidated_damages').deductionCents, 5000);
  assert.equal(result.rows[0].processed, null);
  const conflict = build({ orion: [current, record({ fineAmount: 100 })] });
  assert.equal(conflict.rows.length, 0);
  assert.equal(conflict.review.conflicts, 1);
});

test('LD refunds stay credits, fines stay deductions, missing amounts stay unknown and comments never create money', () => {
  const result = build({ orion: [record(), record({ id: 'refund', fineAmount: 0, bonusAmount: 25.01, bonusType: 'Reimbursement', commentText: 'LD adjustment' }),
    record({ id: 'bonus', fineAmount: null, fineType: null, bonusAmount: 100, bonusType: 'BTW', commentText: 'Training bonus' }),
    record({ id: 'recoupment', fineType: 'Recoupment', fineAmount: -10, commentText: 'Reversal' }),
    record({ id: 'missing', fineAmount: 'unknown' }), record({ id: 'no-charge', fineAmount: 0, commentText: 'No charge, mentions $500' })] });
  assert.equal(result.rows.length, 5);
  const ld = result.totals.find((total) => total.category === 'liquidated_damages');
  assert.equal(ld.creditCents, 2501); assert.equal(ld.deductionCents, 5000);
  assert.equal(result.rows.find((row) => row.reference === 'missing').amountCents, null);
  assert.equal(result.review.amounts, 1);
  assert.equal(result.totals.find((total) => total.category === 'other_deductions').deductionCents, -1000);
  assert.equal(result.orionRecords.find((row) => row.id === 'no-charge').hasAmounts, false);
  assert.match(result.orionRecords.find((row) => row.id === 'no-charge').description, /No charge/);
});

test('operator and division identity must be unambiguous; names and provider-only records do not assign a charge', () => {
  const data = snapshot();
  const ambiguous = links(); ambiguous[0].profiles.push({ entityId: 'other-division-profile', division: 'other-division' });
  assert.equal(build({ orion: [record()] }, data, ambiguous).rows.length, 0);
  assert.equal(build({ orion: [record()] }, data, ambiguous).review.identity, 1);
  assert.equal(build({ orion: [record({ referenceOperatorId: null, providerId: 'a-provider' })] }).rows.length, 0);
  assert.equal(build({ orion: [record({ operatorId: 'different-person' })] }).rows.length, 0);
  assert.equal(build({ orion: [record({ performanceDetails: '[{"divisionID":"3 - TX"}]' })] }).rows.length, 0);
  assert.equal(build({ orion: [record({ referenceOperatorId: null, operatorId: 'orion-operator' })] }).rows.length, 1);
  assert.equal(build({ orion: [record()] }).identityLinked, true, 'merged aliases resolve to one operator');
});

test('tolls need driver, verified vehicle and dated activity evidence; repeated transaction joins count once', () => {
  const result = build({ tolls: [toll(), toll({ row_key: 'another-joined-trip' }), toll({ transaction_number: 'unmatched', is_within_start_end_time: 'No' })],
    fastrak: [{ row_key: 'vehicle-only', date: '2026-11-01' }] });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].amountCents, 138);
  assert.equal(result.rows[0].treatment, 'expense', 'a toll expense does not automatically become an operator deduction');
  assert.equal(result.review.tolls, 2);
  assert.equal(result.reviewRecords.length, 2);
  assert.equal(result.reviewRecords[0].reference, 'unmatched');
  assert.equal(result.reviewRecords[0].amountCents, 138);
  assert.match(result.reviewRecords[0].reason, /outside.*trip/);
  assert.equal(buildOperatorAdjustments(snapshot(), 'other', adjustmentIdentities(snapshot(), links()), { tolls: [toll({ is_within_start_end_time: 'No' })] }).review.tolls, 0);
  for (const fields of [{ driver: 'Other Operator' }, { fleet_id: 'other-vehicle' }, { date: '2026-11-02' }, { division_id: '3 - TX' }]) assert.equal(build({ tolls: [toll(fields)] }).rows.length, 0);
  const duplicateNames = snapshot(); duplicateNames.operators.push({ id: 'duplicate', name: 'Operator One' });
  assert.equal(build({ tolls: [toll()] }, duplicateNames).rows.length, 0);
  assert.equal(build({ tolls: [toll(), toll({ debit: 3 })] }).rows.length, 0);
});

test('SQL facade uses projected, parameterized SELECTs and read-only intent, with no client escape hatch', async () => {
  let settings, closed = false;
  const calls = [];
  const sqlModule = { Date: 'date', VarChar: () => 'text', ConnectionPool: class {
    constructor(options) { settings = options; }
    async connect() { return this; }
    request() { const inputs = {}; return { input(name, type, value) { inputs[name] = value; }, async query(query) {
      if (query.includes('INFORMATION_SCHEMA.VIEWS')) return { recordset: Object.entries(inputs).filter(([key]) => key.startsWith('view')).map(([,TABLE_NAME]) => ({ TABLE_NAME })) };
      calls.push({ query, inputs }); return { recordset: [] }; } }; }
    async close() { closed = true; }
  } };
  const env = Object.fromEntries(['tenant_ID', 'Application_client_ID', 'Value_ID', 'SQL_endpoint', 'database'].map((key) => [key, 'fake']));
  const source = createOrionFinanceSource({ env, sqlModule, fetchImpl: async () => ({ ok: true, json: async () => ({ access_token: 'fake-token' }) }) });
  await source.load({ operatorIds: ["operator'--"], vehicleIds: ['vehicle'], uberDriverIds: ["driver'--"], divisionCode: 'DIV_3U', period });
  assert.deepEqual(Object.keys(source), ['auditTollImports', 'inspectTollSources', 'load']);
  assert.equal(settings.options.readOnlyIntent, true); assert.equal(closed, true);
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.ok(!/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b/i.test(call.query));
    assert.ok(!call.query.includes("operator'--")); assert.ok(call.query.includes('@id0')); assert.ok(call.inputs.from instanceof Date);
    assert.ok(!/SELECT\s+\*/i.test(call.query));
  }
  assert.ok(calls[0].query.indexOf('DENSE_RANK') < calls[0].query.indexOf('BETWEEN @from AND @to'));
  assert.ok(!calls[0].query.includes('vw_orion_providerperformance'));
  assert.match(calls[4].query, /api\.vw_brz_div3_tolls/);
  assert.equal(calls[4].inputs.id0, "driver'--");
  assert.ok(!calls[4].query.includes("driver'--"));
  assert.ok(!/driver_first_name|payouts|source_file|total_earnings/i.test(calls[4].query));
  const before = calls.length;
  const noFeed = await source.load({ operatorIds: [], vehicleIds: [], uberDriverIds: ['driver'], divisionCode: 'DIV_3', period });
  assert.equal(calls.length, before);
  assert.equal(noFeed.uberTollSourceAvailable, false);
  const lease = await source.load({ operatorIds: [], vehicleIds: [], divisionCode: 'DIV_13', vehicleCodes: ["123'--"], includeLeaseReferences: true, period });
  assert.equal(lease.leaseReferencesAvailable, true);
  assert.equal(calls.length, before + 2);
  assert.match(calls.at(-2).query, /DWH_LH\.sunpass\.bronze_sunpass_transponder/);
  const query = calls.at(-1);
  assert.match(query.query, /division_id IN \(@divisionCode,@sourceDivision,@leaseDivision\)/);
  assert.equal(query.inputs.sourceDivision, '13 - ATX');
  assert.equal(query.inputs.id0, "123'--");
  assert.ok(!query.query.includes("123'--"));
  const leaseRead = await source.load({ operatorIds: [], vehicleIds: [], divisionCode: 'DIV_13', period,
    includeLeaseCharges: true, leaseProviderIds: ["provider'--"], leaseOperatorIds: ["independent'--"] });
  assert.equal(leaseRead.leaseCharges.available, true);
  const leaseQueries = calls.slice(-3);
  assert.match(leaseQueries[0].query, /DWH_LH\.orion\.bronze_orion_providerslists/);
  assert.match(leaseQueries[1].query, /DWH_LH\.orion\.bronze_orion_liftlease/);
  assert.match(leaseQueries[2].query, /DWH_LH\.orion\.bronze_orion_operatorslist/);
  for (const call of leaseQueries) {
    assert.ok(!/SELECT\s+\*|\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b/i.test(call.query));
    assert.ok(call.query.includes('@id0')); assert.ok(!call.query.includes("'--"));
    assert.ok(!/bank|address|mobile|email|purchaseCost|firstName|lastName/i.test(call.query));
    assert.match(call.query, /request_date, ingestion_date/);
  }
});

test('Uber toll refunds use exact dated driver identities and full periods, retaining reversals and deduplicating imports', () => {
  const data = { ...snapshot(), division: { _id: 'division', code: 'DIV_2', type: 'uber' }, facts: [{ operatorId: 'operator', uberDriverUuid: 'uuid-driver', date: '2026-10-06' }] };
  const refund = { driver_uuid: 'uuid-driver', div_id: 'div2', cycle_id: 23, period_start: '2026-10-05', period_end: '2026-10-18', amount: '25.30', ingested_at: '2026-11-07T12:00:00Z', master_loaded_at: '2026-11-08T12:00:00Z' };
  let result = build({ uberTolls: [refund, { ...refund }, { ...refund, amount: '10.00', ingested_at: '2026-11-01T12:00:00Z' }], uberTollSourceAvailable: true }, data);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].source, 'Uber'); assert.equal(result.rows[0].treatment, 'credit');
  assert.equal(result.rows[0].amountCents, 2530); assert.equal(result.rows[0].periodStart, '2026-10-05');
  assert.equal(result.totals.find((row) => row.category === 'tolls').creditCents, 2530);
  result = build({ uberTolls: [{ ...refund, amount: '-3.25' }] }, data);
  assert.equal(result.rows[0].amountCents, -325);
  result = build({ uberTolls: [refund] }, { ...data, period: { from: '2026-10-10', to: '2026-10-18' } });
  assert.equal(result.rows.length, 0); assert.equal(result.review.periods, 1);
  for (const records of [[refund, { ...refund, amount: '99.00' }], [{ ...refund, driver_uuid: 'different-driver' }], [{ ...refund, div_id: 'div12' }]]) assert.equal(build({ uberTolls: records }, data).rows.length, 0);
  const ambiguous = { ...data, facts: [...data.facts, { operatorId: 'other', uberDriverUuid: 'uuid-driver', date: '2026-10-10' }] };
  assert.equal(build({ uberTolls: [refund] }, ambiguous).rows.length, 0);
  const missing = build({ uberTolls: [{ ...refund, amount: null }] }, data);
  assert.equal(missing.rows.length, 0); assert.equal(missing.review.uberMissingAmounts, 1);
});

test('adjustments load separately, cache by operator/date and fail without disrupting trip profiles', async () => {
  const raw = { division: { _id: 'division', code: 'DIV_6' }, operators: [{ _id: 'operator', division: 'division', name: 'Operator One' }], vehicles: [], providers: [], entries: [], uberDays: [], issues: [], routes: [] };
  let reads = 0, fail = true;
  const service = createWarehouseService({ source: { async loadSnapshot() { return raw; }, async loadTrips() { return {}; }, async loadAdjustmentLinks() { return links(); } },
    financeSource: { async load() { reads++; if (fail) throw new Error('source down'); return { orion: [record()] }; } } });
  assert.equal(await service.adjustments('division', 'foreign', period), null);
  assert.equal(reads, 0);
  await assert.rejects(service.adjustments('division', 'operator', period));
  assert.ok(await service.operator('division', 'operator', period));
  fail = false;
  const [first, second] = await Promise.all([service.adjustments('division', 'operator', period), service.adjustments('division', 'operator', period)]);
  assert.deepEqual(first, second); assert.equal(reads, 2);
  await service.adjustments('division', 'operator', { from: '2026-11-02', to: period.to }, period);
  assert.equal(reads, 3);
});
