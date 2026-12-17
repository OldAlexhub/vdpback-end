import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateLeases } from '../domain/lease-calculation.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { providerStatementData } from '../domain/provider-statements.js';
import { initialCalculationLibrary } from '../domain/calculation-engine.js';

const division = { _id: 'division', code: 'DIV_13', type: 'standard', timezone: 'America/Chicago' };
const provider = { id: 'provider', name: 'Example Transit' };
const period = { from: '2026-11-16', to: '2026-11-29' };
const weeks = [{ from: period.from, to: '2026-11-22' }, { from: '2026-11-23', to: period.to }];
const link = (sourceId = 'orion-provider', entityId = provider.id) => ({ kind: 'provider', orionId: sourceId, profiles: [{ entityId, division: 'division' }] });
const stamp = { request_date: '2026-10-01', ingestion_date: '2026-10-02T12:00:00Z' };
const identity = (patch = {}) => ({ providerId: 'orion-provider', divisionId: '13 - ATX', leaseRate: 260, ...stamp, ...patch });
const agreement = (patch = {}) => ({ providerId: 'orion-provider', divisionID: 'LL - 11', leaseAmount: 1300, leaseStartDate: '2026-10-01T00:00:00', leaseEndDate: null, liftleaseVehicleCount: '6', ...stamp, ...patch });
const input = (patch = {}) => ({ available: true, providerLinks: [link()], operatorLinks: [], providers: [identity()], agreements: [agreement()], operators: [], ...patch });
function run(source = input(), patch = {}) {
  const gaps = [], data = { provider, weekly: weeks, adjustments: [], ...patch.data };
  const snapshot = { division, facts: [], ...patch.snapshot };
  const result = calculateLeases({ data, snapshot, input: source, gap: (...args) => gaps.push(args) });
  return { ...result, gaps };
}

test('provider weekly total is deducted twice without multiplying vehicles, aliases or repeated imports', () => {
  const records = [agreement(), agreement(), agreement({ liftleaseVehicleCount: '5', request_date: '2026-10-29', ingestion_date: '2026-10-31T12:00:00Z' })];
  const result = run(input({ agreements: records }));
  assert.equal(result.amountCents, 260000);
  assert.equal(result.complete, true); assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.rows.map((row) => row.amountCents), [130000, 130000]);
  assert.equal(result.rows[0].sourceId, 'orion-provider');
  assert.equal(result.rows[0].vehicleCount, 5);
  assert.ok(result.rows[0].evidence[0].updated);
});

test('cross-location aliases never carry another division lease into the selected provider statement', () => {
  const result = run(input({ providerLinks: [link(), link('pennsylvania')], providers: [identity(), identity({ providerId: 'pennsylvania', divisionId: '12 - PA' })],
    agreements: [agreement(), agreement({ providerId: 'pennsylvania', divisionID: 'LL - 6', leaseAmount: 10000 })] }));
  assert.equal(result.amountCents, 260000); assert.deepEqual(result.gaps, []);
  const ambiguous = run(input({ providerLinks: [{ ...link(), profiles: [...link().profiles, { entityId: 'foreign', division: 'division' }] }] }));
  assert.equal(ambiguous.amountCents, null); assert.equal(ambiguous.gaps[0][0], 'lease_identity');
  const crossProduct = input({ providerLinks: [{ ...link(), profiles: [...link().profiles, { entityId: 'foreign', division: 'division' }] }] });
  assert.equal(run(crossProduct, { snapshot: { providers: [provider] } }).amountCents, 260000);
  assert.equal(run(crossProduct, { snapshot: { providers: [provider, { id: 'foreign' }] } }).amountCents, null);
});

test('dated lease boundaries charge complete weeks and isolate partial weeks without invented proration', () => {
  let result = run(input({ agreements: [agreement({ leaseStartDate: '2026-11-18' })] }));
  assert.equal(result.amountCents, 130000); assert.equal(result.status, 'partial');
  assert.equal(result.rows[0].status, 'pending'); assert.equal(result.rows[1].status, 'deducted');
  assert.equal(result.gaps[0][0], 'lease_partial_week');
  result = run(input({ agreements: [agreement(), agreement({ leaseEndDate: '2026-11-15', request_date: '2026-12-01', ingestion_date: '2026-12-02T12:00:00Z' })] }));
  assert.equal(result.amountCents, 0); assert.equal(result.complete, true);
  result = run(input({ agreements: [agreement({ leaseEndDate: '2026-11-22' })] }));
  assert.deepEqual(result.rows.map((row) => row.amountCents), [130000, 0]);
});

test('later source rates do not replace earlier weekly charges and explicit new start dates are honored', () => {
  const changed = agreement({ leaseAmount: 1400, request_date: '2026-11-23', ingestion_date: '2026-11-24T12:00:00Z' });
  let result = run(input({ agreements: [agreement(), changed] }));
  assert.deepEqual(result.rows.map((row) => row.amountCents), [130000, 140000]);
  const saved = structuredClone(result);
  result = run(input({ agreements: [agreement(), { ...changed, leaseAmount: 1500 }] }));
  assert.deepEqual(result.rows.map((row) => row.amountCents), [130000, 150000]);
  assert.deepEqual(saved.rows.map((row) => row.amountCents), [130000, 140000]);
  result = run(input({ agreements: [agreement(), { ...changed, leaseStartDate: '2026-11-23', request_date: '2026-11-25' }] }));
  assert.deepEqual(result.rows.map((row) => row.amountCents), [130000, 140000]);
});

const independent = { type: 'operator', id: 'operator', name: 'Independent Operator', sourceProviderIds: ['group'] };
const operatorRow = (patch = {}) => ({ id: 'orion-operator', providerId: 'orion-group', divisionID: '13 - ATX', leaseAmount: 260, ...stamp, ...patch });
const operatorInput = (patch = {}) => input({ providerLinks: [link('orion-group', 'group')],
  operatorLinks: [{ kind: 'operator', sourceId: 'orion-operator', profiles: [{ entityId: 'operator', divisionId: 'division' }] }],
  agreements: [agreement({ providerId: 'orion-group', leaseAmount: 9999 })], operators: [operatorRow()], ...patch });

function sharedRegistration() {
  const profiles = [provider.id, 'second'].map(entityId => ({ entityId, division: 'division' }));
  const source = input({
    providerLinks: ['orion-provider', 'other-region'].map(orionId => ({ ...link(orionId), profiles })),
    providers: [identity(), identity({ providerId: 'other-region', divisionId: '3 - TX' })],
    agreements: [agreement({ leaseAmount: 260 }), agreement({ providerId: 'other-region', leaseAmount: 2397.50 })],
    operatorLinks: operatorInput().operatorLinks,
    operators: [operatorRow({ providerId: 'orion-provider', leaseAmount: 0 })],
  });
  const route = { operatorId: 'operator', providerId: provider.id, assignmentId: 'cut', routeId: 'route' };
  const weekly = weeks.map(week => ({ ...week, commitment: { days: [
    { date: week.from, masterRevisionId: 'revision', routes: [route] },
  ] } }));
  const facts = weeks.map(week => ({ date: week.from, operatorId: 'operator', providerId: provider.id,
    runCutId: 'cut', routeId: 'route', dutyId: 'duty-' + week.from, completedTrips: 3 }));
  const snapshot = { providers: [provider, { id: 'second' }], operators: [{ id: 'operator' }], facts };
  return { source, snapshot, data: { weekly } };
}

test('Austin shared registration requires dated duty, master and operator evidence for each weekly aggregate', () => {
  const { source, snapshot, data } = sharedRegistration();
  source.operators.push(operatorRow({ providerId: 'other-region', divisionID: '3 - TX', ingestion_date: '2026-10-02T10:00:00Z' }));
  const result = run(source, { snapshot, data });
  assert.deepEqual(result.rows.map(row => row.amountCents), [26000, 26000]);
  assert.equal(result.amountCents, 52000);
  assert.deepEqual(result.gaps, []);
  for (const row of result.rows) {
    const evidence = row.evidence[0].ownershipEvidence;
    assert.equal(evidence.sourceProviderId, 'orion-provider');
    assert.equal(evidence.assignments[0].date, row.from);
    assert.equal(evidence.assignments[0].reports[0].location, '13 - ATX');
  }
  snapshot.facts.push({ ...snapshot.facts[1], operatorId: 'other', providerId: 'second' });
  const partial = run(source, { snapshot, data });
  assert.deepEqual(partial.rows.map(row => row.amountCents), [26000, null]);
  assert.equal(partial.gaps[0][4][0].date, weeks[1].from);
  assert.equal(run(source, { snapshot, data: { ...data, provider: { id: 'second' } } }).amountCents, null);
});

test('shared lease stays unresolved for absent, future, ambiguous or conflicting assignments', () => {
  for (const change of [
    ({ data }) => { data.weekly[0].commitment.days[0].routes = []; },
    ({ snapshot }) => { snapshot.facts[0].runCutId = 'wrong'; },
    ({ snapshot }) => { snapshot.facts[0].completedTrips = 0; },
    ({ source }) => { source.operatorLinks.push({ ...source.operatorLinks[0], profiles: [{ divisionId: 'division', entityId: 'another' }] }); },
    ({ source }) => { source.operators[0].request_date = '2026-11-17'; },
    ({ source }) => { source.operators[0].divisionID = '3 - TX'; },
    ({ source }) => { source.operators.push(operatorRow({ providerId: 'other-region' })); },
    ({ source }) => { source.operators.push(operatorRow({ providerId: 'other-region', request_date: '2026-11-22' })); },
    ({ source }) => { source.providers[1].divisionId = '13 - ATX'; },
  ]) {
    const setup = sharedRegistration();
    change(setup);
    const result = run(setup.source, setup);
    assert.equal(result.rows[0].amountCents, null);
    assert.equal(result.gaps[0][0], 'lease_identity');
  }
});

test('independent operators use their own historical lease amount, never the Big Star group total', () => {
  const result = run(operatorInput({ operators: [operatorRow(), operatorRow({ providerId: 'new-provider', leaseAmount: 0, request_date: '2026-11-30', ingestion_date: '2026-12-01T12:00:00Z' })] }), { data: { payee: independent } });
  assert.equal(result.amountCents, 52000); assert.equal(result.complete, true);
  assert.ok(result.rows.every((row) => row.source === 'Orion operator lease'));
  assert.equal(result.rows[0].evidence[0].providerId, 'orion-group');
  const empty = { division, period, providers: [{ id: 'group', name: 'Big Star 13' }], operators: [], facts: [], events: [] };
  const noTrips = providerStatementData(empty, null, { status: 'available', operators: [] }, independent);
  assert.deepEqual(noTrips.payee.sourceProviderIds, ['group']);
  assert.equal(run(operatorInput(), { data: noTrips }).amountCents, 52000);
});

test('operator rate and ownership changes isolate the affected week, with explicit zero preserved', () => {
  const data = { payee: independent };
  let result = run(operatorInput({ operators: [operatorRow({ leaseAmount: 0 })] }), { data });
  assert.equal(result.amountCents, 0); assert.equal(result.complete, true);
  result = run(operatorInput({ operators: [operatorRow(), operatorRow({ providerId: 'other', request_date: '2026-11-25', ingestion_date: '2026-11-26T12:00:00Z' })] }), { data });
  assert.equal(result.amountCents, 26000); assert.equal(result.gaps[0][0], 'lease_ownership');
  result = run(operatorInput({ operators: [operatorRow(), operatorRow({ leaseAmount: 200, request_date: '2026-11-25', ingestion_date: '2026-11-26T12:00:00Z' })] }), { data });
  assert.equal(result.amountCents, 26000); assert.equal(result.gaps[0][0], 'lease_partial_week');
});

test('a reviewed handover retains the exact operator lease when Orion changes only its company label', () => {
  const week = { from: '2026-11-30', to: '2026-12-06' };
  const handover = { operatorId: independent.id, providerId: 'company', effectiveFrom: '2026-12-07',
    ownershipEvidence: { source: 'reviewed_dated_warehouse_handover', sourceProviderId: 'group', independentFrom: '2026-10-30',
      runCutId: 'cut', routeId: 'route' } };
  const row = { operatorId: independent.id, providerId: 'group', date: '2026-12-02',
    dutyId: 'duty', runCutId: 'cut', routeId: 'route', completedTrips: 5 };
  const source = operatorInput({ handoverProviderLinks: [link('orion-company', 'company')],
    operators: [operatorRow(), operatorRow({ providerId: 'orion-company', request_date: '2026-12-04', ingestion_date: '2026-12-05T12:00:00Z' })] });
  const evaluate = (changes = {}) => run(source, { data: { payee: independent, weekly: [week] },
    snapshot: { facts: [row], providerHandovers: [handover], ...changes } });
  const result = evaluate();
  assert.equal(result.amountCents, 26000);
  assert.deepEqual(result.gaps, []);
  assert.ok(result.rows[0].evidence.some(entry => entry.ownershipEvidence?.providerId === 'company'));
  assert.equal(evaluate({ providerHandovers: [] }).gaps[0][0], 'lease_ownership');
  assert.equal(evaluate({ facts: [{ ...row, routeId: 'other' }] }).gaps[0][0], 'lease_ownership');
  assert.equal(evaluate({ facts: [row, { ...row, providerId: 'company' }] }).gaps[0][0], 'lease_ownership');
});

test('conflicts, missing amounts and feed failures remain specific gaps instead of silently becoming zero', () => {
  for (const records of [[agreement(), agreement({ leaseAmount: 999 })], [agreement({ leaseAmount: null })], [agreement({ leaseStartDate: null })], [agreement({ leaseEndDate: 'bad-date' })]]) {
    const result = run(input({ agreements: records })); assert.equal(result.amountCents, null); assert.ok(result.gaps.length);
  }
  assert.equal(run(input({ available: false })).gaps[0][0], 'lease_source');
  assert.equal(run(input({ agreements: [] })).gaps[0][0], 'lease_record');
  const zero = run(input({ agreements: [], providers: [identity({ leaseRate: 0 })] }));
  assert.equal(zero.amountCents, 0); assert.equal(zero.complete, true);
});

test('a lease account covering several services is not charged in full to every service division', () => {
  const source = input({ providers: [identity({ divisionId: '3 - TX', eligibilities: JSON.stringify([{ eligibilityTitle: 'DART', divisionId: '3 - TX' }, { eligibilityTitle: 'UBER', divisionId: '3 - TX' }]) })], agreements: [agreement({ divisionID: 'LL - 3' })] });
  const result = run(source, { snapshot: { division: { ...division, code: 'DIV_3U', type: 'uber' } } });
  assert.equal(result.amountCents, null); assert.equal(result.gaps[0][0], 'lease_service_scope');
});

test('lease charges already reported as deductions are not deducted a second time', () => {
  const result = run(input(), { data: { adjustments: [{ treatment: 'deduction', type: 'Vehicle lease', amountCents: 260000 }] } });
  assert.equal(result.amountCents, null); assert.equal(result.gaps[0][0], 'lease_reported_deduction');
});

test('statement subtotal subtracts the supported lease once and keeps final payment unapproved', () => {
  const snapshot = { division, period, providers: [provider], operators: [{ id: 'operator', name: 'Operator' }], events: [], facts: [{ id: 'fact', date: period.from, providerId: provider.id, operatorId: 'operator', completedTrips: 1000, revenueHours: 8, otp: { numerator: 1000, denominator: 1000 } }] };
  const data = providerStatementData(snapshot, provider.id, { status: 'available', operators: [] });
  const schedule = structuredClone(initialCalculationLibrary().schedules.find((row) => row.id === 'div13-provider'));
  const result = calculateStatement(data, snapshot, null, [{ from: period.from, through: period.to, schedule }], [], input());
  assert.equal(result.totals.leaseCents, 260000);
  assert.equal(result.calculation.knownSubtotalCents, result.calculation.estimatedCoreCents - 260000);
  assert.equal(result.totals.deductionsCents, 0); assert.equal(result.totals.netCents, null);
  assert.ok(!result.calculation.gaps.some((row) => row.code.startsWith('lease_')));
});
