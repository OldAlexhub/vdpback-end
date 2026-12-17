import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHoursAmendment, contractHoursView, effectiveHoursAmendment, contractHoursAreCurrent } from '../domain/contract-hours-amendments.js';
import { createCalculationRevision, documentTerms } from '../domain/calculation-revisions.js';
import { statementTerms } from '../domain/provider-statements.js';
import { initialCalculationLibrary } from '../domain/calculation-engine.js';
import { openProjectDatabase } from '../db/project-database.js';
import { staffPermission } from '../auth/access.js';
import { statementRecordMetadata } from '../db/project-statement-records.js';

const division = { id: '000000000000000000000013', code: 'DIV_13', serviceType: 'standard' };
const providerId = '000000000000000000000001', actor = { id: 'accounting', displayName: 'Accounting' }, now = new Date('2026-12-13T17:00:00Z');
const input = { weeklyHours: 242.5, effectiveFrom: '2026-11-23', reason: 'Run-cut change confirmed by Larry', expectedRevisionId: null };
const args = { division, providerId, actor, now, input, revisions: [] };

test('route changes start on the selected Monday, survive hours corrections and stop at the next Schedule A', () => {
  const library = initialCalculationLibrary();
  const doc = library.schedules.find(row => row.id === 'div13-provider');
  const route = { route: '101', days: ['MON', 'TUE'], start: '07:00', end: '17:00' };
  const scoped = { ...division, timezone: 'America/Chicago' };
  const original = { kind: 'schedules', id: 's1', documentId: doc.id, effectiveFrom: '2026-10-01', providerId, divisionId: division.id,
    terms: { ...documentTerms(doc, 'schedules'), contractCore: { weeklyHours: 20, timezone: scoped.timezone, routes: [route] } } };
  const revisions = [original];
  const routeSchedule = { scheduleRevisionId: original.id, routes: [{ ...route, end: '16:00' }] };
  const create = patch => createHoursAmendment({ ...args, division: scoped, revisions, input: { ...input, routeSchedule, ...patch } });
  for (const bad of [null, { ...routeSchedule, routes: [] }, { ...routeSchedule, rates: [] },
    { ...routeSchedule, routes: [{ ...route, days: ['BAD'] }] }, { ...routeSchedule, routes: [{ ...route, start: '27:00' }] },
    { ...routeSchedule, routes: [route, route] }, { ...routeSchedule, scheduleRevisionId: 'other' }]) {
    assert.throws(() => create({ routeSchedule: bad }));
  }
  const first = create({ weeklyHours: 18 });
  revisions.push(first);
  assert.throws(() => create({}), error => error.status === 409);
  const hours = createHoursAmendment({ ...args, revisions, input: { ...input, expectedRevisionId: first.id, weeklyHours: 17 } });
  revisions.push(hours);
  const cycle = { startDate: '2026-11-16', endDate: '2026-11-29' };
  const terms = statementTerms(library, revisions, scoped, cycle, '', providerId);
  assert.deepEqual(terms.map(term => [term.from, term.schedule.contractCore.routes[0].end]), [['2026-11-16', '17:00'], ['2026-11-23', '16:00']]);
  assert.equal(terms[1].schedule.routeAmendmentId, first.id);
  assert.deepEqual(terms[0].schedule.rates, terms[1].schedule.rates);
  assert.equal(terms[1].schedule.signedSchedule, undefined);
  assert.equal(original.terms.contractCore.routes[0].end, '17:00');
  const summary = JSON.parse(statementRecordMetadata({ division, provider: { id: providerId }, cycle: { id: 'cycle' },
    weekly: [{ from: input.effectiveFrom, commitment: { amendment: hours, routeAmendmentId: first.id } }] }).summaryJson);
  assert.equal(contractHoursAreCurrent(summary, revisions), true);
  const correction = create({ weeklyHours: undefined, expectedRevisionId: hours.id, routeSchedule: { ...routeSchedule, routes: [route] } });
  assert.equal(correction.routeCorrectionOf, first.id);
  revisions.push(correction);
  assert.equal(contractHoursAreCurrent(summary, revisions), false);
  assert.equal(contractHoursView(revisions, division.id, providerId, input.effectiveFrom).current.weeklyHours, 17);
  assert.equal(contractHoursView(revisions, division.id, providerId, input.effectiveFrom).currentRoutes.id, correction.id);
  revisions.push({ ...original, id: 's2', effectiveFrom: '2026-12-07' });
  assert.equal(contractHoursView(revisions, division.id, providerId, '2026-12-07').currentRoutes, null);
});

test('historical Monday hours amendments retain audit details, same-date corrections and derived end dates', () => {
  const first = createHoursAmendment(args), before = structuredClone(first);
  const next = createHoursAmendment({ ...args, revisions: [first], input: { ...input, weeklyHours: 250, effectiveFrom: '2026-11-30', expectedRevisionId: first.id } });
  const correction = createHoursAmendment({ ...args, revisions: [first, next], input: { ...input, weeklyHours: 243, expectedRevisionId: next.id } });
  const rows = [first, next, correction], view = contractHoursView(rows, division.id, providerId, '2026-11-23');
  assert.equal(effectiveHoursAmendment(rows, division.id, providerId, '2026-11-16'), null);
  assert.equal(view.current.weeklyHours, 243);
  assert.equal(view.history[0].superseded, true);
  assert.equal(view.history[2].effectiveThrough, '2026-11-29');
  assert.equal(view.history[2].correctionOf, first.id);
  assert.equal(effectiveHoursAmendment(rows, division.id, providerId, '2026-12-07').id, next.id);
  assert.equal(view.expectedRevisionId, correction.id);
  assert.equal(first.createdAt, now.toISOString());
  assert.equal(first.createdBy.name, 'Accounting');
  assert.equal(effectiveHoursAmendment(rows, 'other-division', providerId, '2026-11-23'), null);
  assert.equal(effectiveHoursAmendment(rows, division.id, 'other-provider', '2026-11-23'), null);
  assert.deepEqual(first, before);
});

test('hours-only changes reject midweek dates, blanks, unknown fields, Uber and stale heads; ordinary past rates stay protected', () => {
  for (const patch of [{ effectiveFrom: '2026-11-25' }, { weeklyHours: null }, { weeklyHours: '' }, { weeklyHours: -1 }, { weeklyHours: 242.555 }, { weeklyHours: Infinity }, { reason: ' ' }, { amountCents: 100 }, { operatorId: providerId }, { expectedRevisionId: 'stale' }]) {
    assert.throws(() => createHoursAmendment({ ...args, input: { ...input, ...patch } }));
  }
  assert.equal(createHoursAmendment({ ...args, input: { ...input, weeklyHours: 0 } }).weeklyHours, 0);
  assert.throws(() => createHoursAmendment({ ...args, division: { ...division, serviceType: 'uber' } }), /standard provider/);
  assert.throws(() => createCalculationRevision({ ...args, library: initialCalculationLibrary(), documentId: 'div13-provider', input: { providerId, effectiveFrom: input.effectiveFrom, expectedRevisionId: null } }), /Past dates are protected/);
  const route = `/api/staff/divisions/${division.id}/profiles/providers/${providerId}/contracts/hours`;
  assert.deepEqual(staffPermission({ originalUrl: route, method: 'POST' }), ['contracts.edit']);
});

test('project serialization accepts one concurrent amendment and preserves it after reopening', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'compass-hours-'));
  t.after(async () => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('compass-hours-')); await rm(directory, { recursive: true, force: true }); });
  const db = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  const results = await Promise.allSettled([db.saveContractHoursAmendment(args), db.saveContractHoursAmendment(args)]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(results.find(row => row.status === 'rejected').reason.status, 409);
  const saved = results.find(row => row.status === 'fulfilled').value;
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.deepEqual(await reopened.getCalculationRevisions(), [saved]);
});

test('compact Mongo queue summaries preserve amendment identity and detect newly amended earlier drafts', () => {
  const amendment = createHoursAmendment(args);
  const draft = { division, provider: { id: providerId }, cycle: { id: 'VDP-2026-11-16' }, weekly: [{ from: '2026-11-16' }, { from: '2026-11-23', commitment: { amendment } }] };
  const summary = JSON.parse(statementRecordMetadata(draft).summaryJson);
  assert.equal(contractHoursAreCurrent(summary, [amendment]), true);
  assert.equal(contractHoursAreCurrent({ ...draft, weekly: [{ from: '2026-11-23' }] }, [amendment]), false);
  assert.equal(contractHoursAreCurrent({ ...draft, payee: { type: 'operator', id: providerId } }, [amendment]), true);
  assert.ok(!JSON.stringify(summary).includes(input.reason));
});
