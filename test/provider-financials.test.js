import test from 'node:test';
import assert from 'node:assert/strict';
import { providerFinancialReport } from '../domain/provider-financials.js';

const providerId = 'company', through = '2026-12-13', date = '2026-12-01';
const trip = { sourceId: 'private-source', shortId: '01234', date, operatorId: 'operator', route: '301',
  coreCents: 2145, incentiveCents: 99, miles: 7, tier: 90 };
function sample() {
  return { payee: { type: 'provider', id: providerId }, summary: { completedTrips: 1 },
    terms: [{ from: date, through, schedule: { scope: 'provider', providerId, revisionId: 'private-revision' } }],
    operators: [{ id: 'operator', name: 'Operator', mobile: 'private-phone' }], financial: { status: 'available' },
    adjustments: [{ date, id: 'private-toll', type: 'Toll', amountCents: 265, treatment: 'expense', description: 'private-plaza' },
      { date, id: 'private-credit', type: 'Bonus', amountCents: 500, treatment: 'credit' }],
    calculation: { tripDetails: [{ ...trip }], lines: [{ date, operatorId: 'operator', unit: 'trip', quantity: 1, amountCents: 2145, earnedIncentiveCents: 99 }],
      lease: { rows: [{ from: '2026-11-30', through: '2026-12-06', amountCents: 1000, status: 'deducted' }] } },
  };
}

test('weekly milestones use each dated schedule and the adjusted target, before display rounding', () => {
  const current = sample();
  const schedule = { ...current.terms[0].schedule, tuiMode: 'tui',
    tui: { enabled: true, method: 'distance_bands', tiers: [{ minPercent: 90 }, { minPercent: 98 }] } };
  const later = structuredClone(schedule);
  later.tui.tiers[0].minPercent = 85;
  current.terms = [{ from: date, through: '2026-12-06', schedule }, { from: '2026-12-07', through, schedule: later }];
  current.weekly = [
    { from: '2026-11-30', to: '2026-12-06', contractedHours: 50, qualifyingHours: 45, attainment: .9 },
    { from: '2026-12-07', to: through, contractedHours: 40, qualifyingHours: 33.999, attainment: 33.999 / 40 },
  ];
  const weeks = () => providerFinancialReport(current, null, providerId, through).weekly;
  assert.deepEqual(weeks()[0].milestones, [
    { minPercent: 90, requiredHours: 45, reached: true, remainingMinutes: 0 },
    { minPercent: 98, requiredHours: 49, reached: false, remainingMinutes: 240 },
  ]);
  assert.deepEqual(weeks()[1].milestones[0], { minPercent: 85, requiredHours: 34, reached: false, remainingMinutes: 1 });
  Object.assign(current.weekly[1], { qualifyingHours: 39.2, attainment: .98 });
  assert.ok(weeks()[1].milestones.every(item => item.reached && item.remainingMinutes === 0));
  Object.assign(current.weekly[1], { attainment: null, availableTuiAttainment: .98 });
  assert.ok(weeks()[1].milestones.every(item => item.reached === null && item.remainingMinutes === null));
  current.weekly[1].contractedHours = null;
  assert.ok(weeks()[1].milestones.every(item => item.requiredHours === null));
  current.terms[0].through = '2026-12-07';
  current.terms[1].from = '2026-12-08';
  assert.deepEqual(weeks()[1].milestones, []);
  schedule.tui.enabled = false;
  assert.deepEqual(weeks()[0].milestones, []);
});
test('only exact pushed lines finalize, with no draft or source details and no toll deduction', () => {
  const current = sample();
  const pending = providerFinancialReport(current, null, providerId, through);
  assert.equal(pending.incomeCents, 2244);
  assert.equal(pending.subtotalCents, 1744);
  assert.equal(pending.rows.length, 4);
  assert.ok(pending.rows.every(row => !row.finalized));
  assert.ok(!JSON.stringify(pending).includes('private'));
  const original = sample();
  const pushed = { recipientSections: [{ payee: { type: 'operator', id: 'operator' }, name: 'private' }, original] };
  current.calculation.tripDetails[0].shortId = '09999';
  const same = providerFinancialReport(current, pushed, providerId, through);
  assert.ok(same.rows.every(row => row.finalized));
  assert.equal(same.rows[0].pushedReference, '01234');
  current.calculation.tripDetails[0].miles = 7.1;
  current.adjustments.pop();
  const updated = providerFinancialReport(current, pushed, providerId, through);
  assert.deepEqual(updated.rows.map(row => row.finalized), [false, true, true]);
  assert.deepEqual(updated.previous.map(row => row.amountCents), [2244, 500]);
  assert.equal(updated.subtotalCents, 1244);
  current.calculation.tripDetails[0] = { ...trip, sourceId: 'different-trip' };
  assert.equal(providerFinancialReport(current, pushed, providerId, through).rows[0].finalized, false);
  assert.throws(() => providerFinancialReport(current, pushed, 'unlinked', through), /verified/);
});

test('unknown rates stay unknown, partial trip detail reconciles without copying totals or future leases', () => {
  const current = sample();
  current.calculation.lines[0].quantity = 2;
  current.calculation.lines[0].amountCents += 1690;
  const view = providerFinancialReport(current, null, providerId, date);
  assert.deepEqual(view.rows.map(row => row.kind), ['trip', 'summary', 'adjustment', 'adjustment']);
  assert.equal(view.incomeCents, 2244 + 1690);
  assert.equal(view.partial, true);
  current.terms[0].schedule.scope = 'division';
  current.weekly = [{ from: date, to: through, tier: 'Core rate' }];
  const unassigned = providerFinancialReport(current, null, providerId, through);
  assert.deepEqual(unassigned.weekly, []);
  assert.equal(unassigned.incomeCents, null);
  assert.equal(unassigned.subtotalCents, null);
  assert.equal(unassigned.rows[0].coreCents, null);
  assert.equal(unassigned.rows[1].amountCents, null);
});

test('operator charts use canonical identity, and spelling changes do not alter accounting status', () => {
  const current = sample();
  current.operators.push({ id: 'other', name: 'Operator' });
  current.calculation.tripDetails.push({ ...trip, operatorId: 'other', sourceId: 'second', shortId: '99999' });
  const original = structuredClone(current);
  original.operators[0].name = 'Previous spelling';
  const report = providerFinancialReport(current, original, providerId, through);
  assert.ok(report.rows.every(row => row.finalized));
  assert.deepEqual(report.byOperator, [{ name: 'Operator', incomeCents: 2244 }, { name: 'Operator', incomeCents: 2244 }]);
});
