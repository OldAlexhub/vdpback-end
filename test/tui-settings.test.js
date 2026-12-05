import test from 'node:test';
import assert from 'node:assert/strict';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { statementTerms } from '../domain/provider-statements.js';
import { engineFields } from '../domain/engine-rules.js';
import { contractStatus } from '../domain/profile-contracts.js';

const library = initialCalculationLibrary();
const division = { id: 'division13', code: 'DIV_13', serviceType: 'standard' };
const providerId = '00000000000000000000000a';
const now = new Date('2026-12-04T17:00:00Z');
const view = (revisions = [], on = '2026-12-04', scope = { providerId }) => calculationEngineView(library, division, { revisions, on, today: '2026-12-04', ...scope }).schedules[0];
const payload = (schedule = view(), enabled = false) => ({ providerId, effectiveFrom: '2026-12-04', expectedRevisionId: schedule.latestRevisionId, reason: 'Change TUI applicability', terms: { ...schedule, profileContract: true, notes: schedule.notes.join('\n'), tui: { ...schedule.tui, enabled }, rates: schedule.rates.map((row) => ({ ...row, amount: row.amountCents === null ? '' : (row.amountCents / 100).toFixed(2) })) } });
const make = (revisions, input) => createCalculationRevision({ library, revisions, division, documentId: 'div13-provider', input, actor: { id: 'staff', displayName: 'Staff' }, now });

test('Division 13 exposes reviewed total fare tiers only for the matching unchanged reference', () => {
  const schedule = view();
  assert.deepEqual(schedule.tui, { enabled: true, method: 'distance_bands', tiers: [
    { minPercent: 90, baseCents: 1820, middleCents: 2244, mileCents: 195 },
    { minPercent: 98, baseCents: 1950, middleCents: 2409, mileCents: 200 },
  ] });
  const original = library.schedules.find((row) => row.id === 'div13-provider');
  assert.equal(engineFields({ ...original, source: { sha256: 'different' } }).tui.method, 'rate');
  const changed = structuredClone(original); changed.rates[0].amountCents = 2000;
  assert.equal(engineFields(changed).tui.method, 'rate');
});

test('off/on revisions retain all tier values, rates, agreement, owner scope and historical snapshots', () => {
  const original = view();
  const off = make([], payload());
  const before = structuredClone(off);
  assert.equal(off.terms.tui.enabled, false);
  assert.deepEqual(off.terms.tui.tiers, original.tui.tiers);
  assert.deepEqual(off.terms.rates.map((row) => row.amountCents), original.rates.map((row) => row.amountCents));
  assert.equal(view([off]).agreementId, original.agreementId);
  assert.equal(view([off]).tuiMode, 'tui');
  assert.equal(view([off], '2026-12-03').tui.enabled, true);
  assert.equal(view([off], '2026-12-04', { operatorId: providerId }).tui.enabled, true);
  assert.equal(view([off], '2026-12-04', { providerId: '00000000000000000000000b' }).tui.enabled, true);
  const input = payload(view([off]), true); input.effectiveFrom = '2026-12-10';
  const on = make([off], input);
  assert.deepEqual(on.terms.tui.tiers, off.terms.tui.tiers);
  const cycle = { startDate: '2026-12-03', endDate: '2026-12-16' };
  const pinned = statementTerms(library, [off, on], division, cycle, '', providerId);
  assert.deepEqual(pinned.map((row) => [row.from, row.through, row.schedule.tui.enabled]), [
    ['2026-12-03', '2026-12-03', true], ['2026-12-04', '2026-12-09', false], ['2026-12-10', '2026-12-16', true],
  ]);
  const stored = structuredClone(pinned);
  const correction = payload(view([off, on]), false); correction.expectedRevisionId = on.id;
  const corrected = make([off, on], correction);
  assert.equal(corrected.correctionOf, off.id);
  assert.ok(view([off, on, corrected]).history.find((row) => row.id === off.id).superseded);
  assert.deepEqual(off, before); assert.deepEqual(pinned, stored);
  assert.throws(() => make([off, on], payload(original)), (error) => error.status === 409);
  const omitted = payload(view([off])); delete omitted.terms.tui;
  assert.deepEqual(make([off], omitted).terms.tui, off.terms.tui);
});

test('tier validation rejects malformed, out-of-order and below-base fares while off still retains editable amounts', () => {
  const invalid = (change) => { const input = payload(); change(input); assert.throws(() => make([], input)); };
  invalid((input) => input.terms.tui.enabled = 'false');
  invalid((input) => input.terms.tui.tiers[0].minPercent = 99);
  invalid((input) => input.terms.tui.tiers[0].baseCents = 1600);
  invalid((input) => input.terms.tui.tiers[0].middleCents = 22.44);
  invalid((input) => input.terms.tui.tiers[0].mileCents = -1);
  invalid((input) => input.terms.tui.tiers[1].minPercent = 101);
  invalid((input) => input.terms.tui.tiers[0].minPercent = 91); // Profile style is fixed.
  invalid((input) => input.effectiveFrom = '2026-12-03');
  const input = payload(); input.terms.tui.tiers[0].middleCents = 2300;
  const updated = make([], input);
  assert.equal(updated.terms.tui.enabled, false);
  assert.equal(updated.terms.tui.tiers[0].middleCents, 2300);
});

test('missing tier rates need attention only when TUI applies and the payee has operations', () => {
  const owner = { id: providerId, type: 'provider', hasOperations: true };
  const input = payload(); input.terms.tui.tiers[0].middleCents = null;
  input.terms.rates.find((row) => row.role === 'incentive').amount = '';
  const off = make([], input);
  assert.equal(contractStatus(library, [off], division, owner, '2026-12-04').code, 'agreement_needed');
  input.terms.tui.enabled = true; const on = make([], input);
  assert.equal(contractStatus(library, [on], division, owner, '2026-12-04').code, 'rates_needed');
  assert.equal(contractStatus(library, [on], division, { ...owner, hasOperations: false }, '2026-12-04').code, 'not_required');
});
