import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { openProjectDatabase, createProjectDatabase } from '../db/project-database.js';
import { buildStatement } from '../domain/provider-statements.js';
import { generatePayCycles } from '../domain/pay-cycles.js';
import { createApp } from '../app.js';
import { startStatementAutomation } from '../domain/statement-automation.js';

const division = { id: '000000000000000000000013', name: 'Division 13', code: 'DIV_13', serviceType: 'standard' };
const provider = { id: '000000000000000000000001', name: 'Fixture Transit', hasTripData: true, hasOperations: true };
const other = { id: '000000000000000000000002', name: 'Other Transit', hasTripData: true, hasOperations: true };
const individual = { id: '000000000000000000000003', name: 'Individual Operator', type: 'operator', hasOperations: true };
const cycle = generatePayCycles(2026).find(row => row.id === 'VDP-2026-11-16');
const actor = { id: 'staff-fixture', displayName: 'Accounting', role: 'staff' };
const now = new Date('2026-12-05T15:00:00Z');
const links = [{ divisionId: division.id, providerId: provider.id }];
const data = (payee = provider, cents = 10000, gaps = []) => ({ provider: { id: payee.id, name: payee.name }, payee: { type: payee.type || 'provider', id: payee.id, name: payee.name }, summary: { completedTrips: 1 },
  totals: { creditsCents: 0, deductionsCents: 0, tollExpensesCents: 0, otherExpensesCents: 0, leaseCents: 0 },
  weekly: [], daily: [], operators: [], adjustments: [], financial: { status: 'available' },
  calculation: { status: gaps.length ? 'partial' : 'ready', estimatedCoreCents: cents, knownSubtotalCents: cents, earnedIncentiveCents: 0, gaps },
});
const statement = (payee = provider, cents = 10000, gaps = []) => ({ ...buildStatement({ division, cycle, data: data(payee, cents, gaps), terms: [] }), selection: { providerId: payee.id, payeeType: payee.type || 'provider', cycleId: cycle.id, scheduleId: '' } });
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'compass-vdp-flow-'));
  t.after(async () => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('compass-vdp-flow-')); await rm(directory, { recursive: true, force: true }); });
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await database.seedStaff({ username: 'accounting', password: 'fixture-password' });
  const identity = { divisionId: division.id, providerId: provider.id, name: provider.name, orionId: '11111111-1111-4111-8111-111111111111', providerNumber: '13001' };
  const account = (await database.createProviderAccount(identity, actor, now)).account;
  await database.changePassword(account, { password: 'provider-fixture-password' }, now);
  return { database, directory };
}
async function reviewed(database, draft = statement()) {
  const saved = await database.saveStatement(draft, actor, now);
  const review = await database.reviewStatement(division.id, { statementId: saved.id, contentHash: saved.contentHash }, actor, now);
  return { saved, entry: { statementId: saved.id, reviewId: review.id } };
}

test('provider financial polling follows accounting push, recall and replacement without reviving superseded releases', async t => {
  const { database } = await fixture(t);
  const inputs = async () => (await database.providerFinanceInputs(division.id, provider.id, cycle.id)).releaseId;
  const first = await reviewed(database);
  assert.equal(await inputs(), null);
  const [release] = await database.releaseStatements(division.id, [first.entry], actor, now);
  assert.equal(await inputs(), release.id);
  assert.equal((await database.providerFinanceInputs(division.id, other.id, cycle.id)).releaseId, null);
  assert.equal((await database.providerFinanceInputs(division.id, provider.id, 'VDP-2026-11-30')).releaseId, null);
  const second = await reviewed(database, statement(provider, 22222));
  assert.equal(await inputs(), release.id);
  const [replacement] = await database.releaseStatements(division.id, [second.entry], actor, now);
  assert.equal(await inputs(), replacement.id);
  await database.recallStatement(division.id, replacement.id, actor, now);
  assert.equal(await inputs(), null);
});

test('contracted-hours corrections are audited, reject stale drafts, and cannot edit a released VDP', async t => {
  const { database } = await fixture(t);
  const make = week => buildStatement({ division, cycle, terms: [], data: { ...data(), weekly: [week] } });
  const week = { from: cycle.startDate, to: '2026-11-22', contractedHours: 57.5, commitment: {} };
  const draft = await reviewed(database, make(week));
  const input = { statementId: draft.saved.id, contentHash: draft.saved.contentHash, payeeType: 'provider', payeeId: provider.id,
    weekFrom: week.from, hours: 55, reason: 'Verify with signed revision', expectedCorrectionId: null };
  const edit = await database.saveStatementHoursCorrection(division.id, input, actor, now);
  assert.equal(edit.previousHours, 57.5);
  assert.equal(edit.createdBy.id, actor.id);
  await assert.rejects(database.saveStatementHoursCorrection(division.id, input, actor, now), /Someone corrected these hours/);
  await assert.rejects(database.saveStatement(make(week), actor, now), /correction changed/);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].review, null);
  const corrected = await reviewed(database, make({ ...week, contractedHours: edit.hours, commitment: { correction: edit } }));
  assert.equal(corrected.saved.id, draft.saved.id);
  assert.equal(corrected.saved.calculation.knownSubtotalCents, draft.saved.calculation.knownSubtotalCents);
  await database.releaseStatements(division.id, [corrected.entry], actor, now);
  await assert.rejects(database.saveStatementHoursCorrection(division.id, { ...input, contentHash: corrected.saved.contentHash, expectedCorrectionId: edit.id }, actor, now), /fixed or has changed/);
});

test('holiday updates invalidate the cycle drafts and stale saves, while a released statement remains fixed', async t => {
  const { database } = await fixture(t);
  const first = await reviewed(database);
  const released = (await database.releaseStatements(division.id, [first.entry], actor, now))[0];
  const fixed = await database.getStatement(division.id, first.saved.id);
  const second = await reviewed(database, statement(other));
  const independent = await reviewed(database, statement(individual));
  const holiday = await database.saveStatementHolidays(division, cycle, { cycleId: cycle.id, dates: ['2026-11-26'], expectedId: null }, actor, now);
  assert.equal((await database.getStatementHolidays(division.id, cycle.id)).id, holiday.id);
  const queue = await database.statementQueue(division.id, cycle.id);
  assert.ok(queue.every(row => row.holidaysChanged && !row.review));
  await assert.rejects(database.saveStatement(statement(other), actor, now), /Holiday dates changed/);
  await assert.rejects(database.saveStatement(statement(individual), actor, now), /Holiday dates changed/);
  await assert.rejects(database.reviewStatement(division.id, { statementId: independent.saved.id, contentHash: independent.saved.contentHash }, actor, now), /Holiday dates changed/);
  await assert.rejects(database.releaseStatements(division.id, [second.entry], actor, now), /Holiday dates changed/);
  const recalculated = { ...buildStatement({ division, cycle, terms: [], data: { ...data(), holidayCalculation: holiday } }), selection: first.saved.selection };
  const fresh = await database.saveStatement(recalculated, actor, now);
  assert.notEqual(fresh.id, fixed.id);
  assert.deepEqual(await database.getStatement(division.id, fixed.id), fixed);
  assert.equal((await database.releasedStatement(released.id, links)).id, fixed.id);
  assert.equal((await database.statementQueue(division.id, cycle.id)).find(row => row.id === fresh.id).holidaysChanged, false);
});

test('holiday endpoint queues providers and independent operators from saved source data without requesting recollection', async t => {
  const { database } = await fixture(t); const calculated = [], recollections = [];
  let directoryReads = 0, savedReads = 0, incomplete = false;
  const app = createApp({ database, sessionSecret: 'holiday-fixture-session-secret-32-characters', now: () => now,
    divisionDirectory: { listDivisions: async () => [division] }, pivitRecollection: { refresh: async () => { recollections.push(true); } },
    sourceSync: { savedOnly: async action => { savedReads++; const value = await action();
      if (incomplete && value.contentHash) throw Object.assign(new Error('Stored calculation inputs are incomplete.'), { code: 'SAVED_SOURCE_UNAVAILABLE' }); return value; } },
    warehouse: { directory: async () => { directoryReads++; return { providers: [provider, other], payees: [{ ...provider, type: 'provider' }, { ...other, type: 'provider' }, individual] }; }, statement: async (divisionId, providerId, period, history, terms, operatorId, amendments, holidayCalculation) => {
      if (operatorId) { assert.equal(providerId, null); assert.deepEqual(amendments, []); }
      calculated.push(operatorId || providerId); return { ...data(operatorId ? individual : providerId === provider.id ? provider : other), holidayCalculation, ...(operatorId ? { weekly: [{ from: cycle.startDate, holiday: { excludedHours: 23 } }] } : {}) };
    } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'accounting', password: 'fixture-password', role: 'staff' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const base = `${origin}/api/staff/divisions/${division.id}`;
  const initial = await fetch(base + '/statement-holidays?cycleId=' + cycle.id, { headers });
  assert.deepEqual(await initial.json(), { id: null, dates: [] });
  const submit = await fetch(base + '/statement-holidays', { method: 'POST', headers, body: JSON.stringify({ cycleId: cycle.id, dates: ['2026-11-26'], expectedId: null }) });
  assert.equal(submit.status, 202);
  const result = await submit.json(); assert.equal(result.run.kind, 'holiday');
  let queue;
  for (let attempt = 0; attempt < 30; attempt++) {
    queue = await (await fetch(base + '/statement-queue?cycleId=' + cycle.id, { headers })).json();
    if (!queue.run.running) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(queue.run.running, false); assert.deepEqual(queue.run.errors, []);
  assert.deepEqual(calculated.sort(), [provider.id, other.id, individual.id].sort()); assert.deepEqual(recollections, []);
  assert.equal(directoryReads, 1, 'The roster is prepared once, not reloaded for every provider.');
  assert.equal(savedReads, 4, 'Preparation and each provider must pass stored-only validation before saving.');
  assert.equal(queue.rows.length, 3); assert.ok(queue.rows.every(row => !row.holidaysChanged));
  assert.deepEqual(queue.run.holidayResults, { reduced: 1, pending: 0 });
  const fixed = await Promise.all(queue.rows.map(row => database.getStatement(division.id, row.id)));
  incomplete = true;
  const retry = await fetch(base + '/statement-holidays', { method: 'POST', headers, body: JSON.stringify({ cycleId: cycle.id, dates: ['2026-11-27'], expectedId: result.holiday.id }) });
  assert.equal(retry.status, 202);
  for (let attempt = 0; attempt < 30; attempt++) {
    queue = await (await fetch(base + '/statement-queue?cycleId=' + cycle.id, { headers })).json();
    if (!queue.run.running) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(queue.run.errors.length, 3); assert.equal(queue.run.running, false);
  assert.ok(queue.run.errors.every(row => /Stored calculation inputs/.test(row.message)));
  for (const original of fixed) assert.deepEqual(await database.getStatement(division.id, original.id), original, 'An incomplete stored source cannot replace the previous draft.');
});

test('changing one draft invalidates review even after reverting; released and recalled documents remain fixed', async t => {
  const { database } = await fixture(t);
  const first = await reviewed(database);
  const changed = await database.saveStatement(statement(provider, 12000), actor, new Date(+now + 1000));
  assert.equal(changed.id, first.saved.id); assert.equal((await database.listStatements(division.id)).length, 1);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].review, null);
  await database.saveStatement(statement(), actor, new Date(+now + 2000));
  await assert.rejects(database.releaseStatements(division.id, [first.entry], actor, now), /current accounting review/);
  const current = await reviewed(database);
  const release = (await database.releaseStatements(division.id, [current.entry], actor, now))[0];
  const fixed = await database.getStatement(division.id, current.saved.id);
  const approval = await database.approveStatement(release.id, links, actor, now);
  const reopen = {approvalId:approval.id,reason:'Correct the service amount'};
  await assert.rejects(database.recallStatement(division.id, release.id, actor, now), /Finalized/);
  await assert.rejects(database.reopenStatement(division.id,release.id,{...reopen,approvalId:'stale'},actor,now),/no longer finalized/);
  await assert.rejects(database.reopenStatement(division.id,release.id,{...reopen,reason:' '},actor,now),/reason/);
  const recall = await database.reopenStatement(division.id,release.id,reopen,actor,now);
  await assert.rejects(database.reopenStatement(division.id,release.id,reopen,actor,now),/no longer finalized/);
  const [open] = await database.statementQueue(division.id,cycle.id);
  assert.equal(open.id,recall.draftId);
  assert.equal(open.readyForPayment,false);
  assert.equal(open.review,null);
  assert.equal(open.release.recall.reason,reopen.reason);
  await assert.rejects(database.releaseStatements(division.id,[current.entry],actor,now),/newer calculation/);
  assert.equal((await database.releasedStatements(links)).length, 0);
  await assert.rejects(database.releasedStatement(release.id, links), /not available/);
  await assert.rejects(database.approveStatement(release.id, links, actor, now), /current released/);
  const draft = await database.saveStatement(statement(provider, 14000), actor, now);
  assert.notEqual(draft.id, fixed.id); assert.deepEqual(await database.getStatement(division.id, fixed.id), fixed);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].release.approval.id, approval.id);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].release.recall.id, recall.id);
});

test('a pulled-back unapproved release is not auto-approved and can be pushed again', async t => {
  const { database } = await fixture(t), current = await reviewed(database);
  const first = (await database.releaseStatements(division.id, [current.entry], actor, now))[0];
  await database.recallStatement(division.id, first.id, actor, now);
  await database.autoApproveStatements(new Date('2026-12-16T12:00:00Z'));
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].release.approval, null);
  const second = (await database.releaseStatements(division.id, [current.entry], actor, now))[0];
  assert.notEqual(first.id, second.id); assert.equal(second.supersedesId, first.id);
  assert.equal((await database.releasedStatements(links)).length, 1);
});

test('consolidating old drafts preserves imported toll evidence and never rewrites the released head', async () => {
  const base = statement(), earlier = { ...base, id: 'earlier', version: 1, createdAt: '2026-12-07', adjustments: [{
    id: 'sunpass:one', reference: 'one', source: 'SunPass', matchingPolicy: 'div13_vehicle_v1', date: '2026-11-24', amountCents: 207, vehicleId: 'vehicle',
  }] }, fixed = { ...base, id: 'fixed', version: 2, createdAt: '2026-12-14' };
  const stream = `${division.id}:provider:${provider.id}:${cycle.id}`;
  let state = { statements: [earlier, fixed], statementHeads: [{ stream, statementId: 'fixed' }], statementReleases: [{ id: 'release', statementId: 'fixed' }] };
  const database = createProjectDatabase({ mode: 'fixture', read: async () => structuredClone(state), update: async fn => { state = await fn(state); } });
  const result = await database.saveStatement(base, actor, now);
  assert.deepEqual(result, fixed); assert.deepEqual(state.statements, [fixed]);
  const evidence = await database.getStatementTollEvidence(division.id, { ...provider, type: 'provider' }, { from: cycle.startDate, to: cycle.endDate });
  assert.equal(evidence.length, 1); assert.equal(evidence[0].amountCents, 207);
  assert.equal((await database.getStatementTollEvidence(division.id, { ...provider, type: 'operator' }, { from: cycle.startDate, to: cycle.endDate })).length, 0);
});

test('hours amendments invalidate reviews and stale saves while preserving released and saved VDPs', async t => {
  const { database } = await fixture(t);
  const draft = { ...statement(), weekly: [{ from: '2026-11-16', contractedHours: 275 }, { from: '2026-11-23', contractedHours: 275 }] };
  const { saved, entry } = await reviewed(database, draft);
  const released = (await database.releaseStatements(division.id, [entry], actor, now))[0];
  const amendment = await database.saveContractHoursAmendment({ division, providerId: provider.id, actor, now,
    input: { weeklyHours: 242.5, effectiveFrom: '2026-11-23', reason: 'Run-cut change', expectedRevisionId: null } });
  await assert.rejects(database.saveStatement(draft, actor, now), /Schedule A rates, route windows or contracted hours changed/);
  await assert.rejects(database.reviewStatement(division.id, { statementId: saved.id, contentHash: saved.contentHash }, actor, now), /Schedule A rates, route windows or contracted hours changed/);
  await assert.rejects(database.releaseStatements(division.id, [entry], actor, now), /Schedule A rates, route windows or contracted hours changed/);
  const stale = (await database.statementQueue(division.id, cycle.id))[0];
  assert.equal(stale.status, 'needs_refresh'); assert.equal(stale.review, null); assert.equal(stale.readiness.ready, false);
  assert.deepEqual(await database.getStatement(division.id, saved.id), saved);
  assert.equal((await database.releasedStatement(released.id, links)).weekly[1].contractedHours, 275);
  const recalculated = { ...buildStatement({ division, cycle, terms: [], data: { ...data(), weekly: [draft.weekly[0], { from: '2026-11-23', contractedHours: 242.5, commitment: { amendment } }] } }), selection: draft.selection };
  const next = await database.saveStatement(recalculated, actor, now);
  assert.notEqual(next.id, saved.id);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].review, null);
  await database.reviewStatement(division.id, { statementId: next.id, contentHash: next.contentHash }, actor, now);
  assert.equal((await database.getStatement(division.id, saved.id)).weekly[1].contractedHours, 275);
});

test('review and batch release are immutable, idempotent and reject manual corrections, gaps and independent portal delivery', async t => {
  const { database, directory } = await fixture(t);
  const { saved, entry } = await reviewed(database);
  await assert.rejects(database.reviewStatement(division.id, { statementId: saved.id, contentHash: saved.contentHash, amountCents: 7 }, actor, now), /manual amounts/);
  await assert.rejects(database.releaseStatements(division.id, [entry, { statementId: 'missing', reviewId: 'missing' }], actor, now), /not found/);
  await assert.rejects(database.releaseStatements(division.id, [null], actor, now), /Choose 1 to 500/);
  await assert.rejects(database.releaseStatements(division.id, [{ ...entry, amountCents: 1 }], actor, now), /manual amounts/);
  assert.deepEqual(await database.releasedStatements(links), []);
  const [first, second] = await Promise.all([database.releaseStatements(division.id, [entry], actor, now), database.releaseStatements(division.id, [entry], actor, now)]);
  assert.equal(first[0].id, second[0].id);
  assert.equal((await database.releasedStatements(links)).length, 1);
  const own = await reviewed(database, statement(individual));
  await assert.rejects(database.releaseStatements(division.id, [own.entry], actor, now), /Independent operator/);
  const missing = await database.saveStatement(statement(other, 500, [{ code: 'mileage', message: 'Missing trip miles' }]), actor, now);
  await assert.rejects(database.reviewStatement(division.id, { statementId: missing.id, contentHash: missing.contentHash }, actor, now), /calculation gaps/);
  const changed = await reviewed(database, statement(provider, 11000));
  await assert.rejects(database.releaseStatements(division.id, [entry], actor, now), /newer calculation/);
  const next = (await database.releaseStatements(division.id, [changed.entry], actor, now))[0];
  assert.equal(next.supersedesId, first[0].id);
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal((await reopened.releasedStatement(first[0].id, links)).review.amountCents, 10000);
  assert.equal((await reopened.releasedStatement(next.id, links)).review.amountCents, 11000);
  assert.equal((await reopened.releasedStatement(first[0].id, links)).superseded, true);
});

test('questions remain open through automatic approval; late and revised releases use the original calendar deadline', async t => {
  const { database } = await fixture(t), { entry } = await reviewed(database);
  const release = (await database.releaseStatements(division.id, [entry], actor, now))[0];
  const providerActor = { id: 'provider-actor', displayName: provider.name, role: 'provider' };
  const question = await database.askStatementQuestion(release.id, links, { aspect: 'Leases', subject: 'Weekly lease', message: 'Which weeks are included?' }, providerActor, now);
  await database.autoApproveStatements(new Date('2026-12-15T04:59:59.999Z'));
  assert.equal((await database.releasedStatement(release.id, links)).approval, null);
  await Promise.all([database.autoApproveStatements(new Date('2026-12-15T05:00:00Z')), database.autoApproveStatements(new Date('2026-12-15T05:00:00Z'))]);
  assert.equal((await database.releasedStatement(release.id, links)).approval.method, 'automatic');
  assert.equal((await database.statementQuestions({ links }))[0].status, 'awaiting_accounting');
  const reply = await database.replyStatementQuestion(question.id, { divisionId: division.id }, { message: 'Both complete service weeks.', expectedVersion: 1, status: 'resolved' }, actor, now);
  assert.equal(reply.messages.length, 2);
  await assert.rejects(database.replyStatementQuestion(question.id, { links }, { message: 'Thanks', expectedVersion: 1 }, providerActor, now), /conversation changed/);
  const reopened = await database.replyStatementQuestion(question.id, { links }, { message: 'I have one more question.', expectedVersion: 2 }, providerActor, now);
  assert.equal(reopened.status, 'awaiting_accounting');
  const [final] = await database.statementQueue(division.id,cycle.id);
  assert.equal(final.readyForPayment,true);
  await database.reopenStatement(division.id,release.id,{approvalId:final.release.approval.id,reason:'Review new records'},actor,now);
  const changed = await reviewed(database, statement(provider, 12000));
  const next = (await database.releaseStatements(division.id, [changed.entry], actor, new Date('2026-12-17T12:00:00Z')))[0];
  assert.equal((await database.releasedStatement(next.id, links)).approval.method, 'automatic');
  const [late] = await database.statementQueue(division.id,cycle.id);
  assert.equal(late.readyForPayment,true);
  assert.notEqual(late.release.approval.id,final.release.approval.id);
  assert.equal(late.readiness.amountCents,12000);
  assert.equal((await database.statementQuestions({ links }))[0].releaseId, release.id);
  assert.equal((await database.statementQuestions({ links }))[0].statementVersion, 1);
});

test('provider approval is explicit, foreign providers cannot see or change releases/questions, and superseded approvals stay separate', async t => {
  const { database } = await fixture(t), { entry } = await reviewed(database);
  const release = (await database.releaseStatements(division.id, [entry], actor, now))[0];
  const stranger = [{ divisionId: division.id, providerId: other.id }];
  await assert.rejects(database.releasedStatement(release.id, stranger), /not available/);
  await assert.rejects(database.approveStatement(release.id, stranger, { ...actor, role: 'provider' }, now), /current released version/);
  await assert.rejects(database.askStatementQuestion(release.id, stranger, { aspect: 'Other', subject: 'Hi', message: 'Question' }, actor, now), /released VDPs/);
  const approval = await database.approveStatement(release.id, links, { ...actor, role: 'provider' }, now);
  assert.equal(approval.method, 'provider');
  assert.equal((await database.approveStatement(release.id, links, actor, now)).id, approval.id);
  await assert.rejects(database.saveStatement(statement(provider,15000),actor,now),/ready for payment/);
  await database.reopenStatement(division.id,release.id,{approvalId:approval.id,reason:'Verify operating hours'},actor,now);
  const changed = await reviewed(database, statement(provider, 15000));
  const next = (await database.releaseStatements(division.id, [changed.entry], actor, now))[0];
  assert.equal((await database.releasedStatement(next.id, links)).approval, null);
  assert.equal((await database.statementDelivery(division.id,release.statementId)).approval.id, approval.id);
  assert.equal((await database.statementQueue(division.id,cycle.id))[0].readyForPayment,false);
  await database.approveStatement(next.id,links,actor,now);
  assert.equal((await database.statementQueue(division.id,cycle.id))[0].readyForPayment,true);
});

test('HTTP workflow recalculates before review/release, blocks stale amounts, isolates provider access and recovers from source failure', async t => {
  const { database } = await fixture(t);
  let cents = 10000, failSource = false;
  let sourceVersion = 1;
  let activityChecks = 0;
  const sourceSync = { version: () => sourceVersion, fresh: action => action() };
  const warehouse = { refresh() {}, directory: async () => ({ providers: [provider, other] }),
    checkProviderActivity: async (divisionId, history, activeCycle) => {
      assert.equal(divisionId, division.id);
      assert.equal(history.to, '2026-12-05');
      assert.equal(activeCycle.id, 'VDP-2026-11-30');
      activityChecks++;
      return { checkedAt: now.toISOString() };
    },
    providerClosures: async (divisionId, providerId, period, history, optionsForCycle) => {
      assert.deepEqual([divisionId,providerId,period.from,period.to],[division.id,provider.id,'2026-11-22','2026-11-28']);
      assert.equal(history.from,'2026-10-01');
      assert.ok(Array.isArray(optionsForCycle(cycle).terms));
      return {weeks:[{from:'2026-11-23',rows:[{route:'301',date:'2026-11-24',additionalCents:1000}]}]};
    },
    providerTrips: async (divisionId, providerId, operatorId) => {
      assert.deepEqual([divisionId, providerId, operatorId], [division.id, provider.id, individual.id]);
      return Array.from({ length: 41 }, (_, index) => ({ date: '2026-12-01', reference: 'private-trip-' + index,
        status: 'performed', route: '301', miles: 2, scheduledPickupTime: '09:30', actualPickupTime: 'private', source: 'private' }));
    },
    provider: async (divisionId, providerId, period, history) => {
      assert.equal(divisionId, division.id); assert.equal(providerId, provider.id);
      assert.equal(history.from, '2026-10-01');
      const operator = { name: 'Driver', providerId, currentAssignment: true, mobile: 'private', employeeId: 'private',
        hasProviderActivity: false, roster: { linked: true, status: 'DOT SCREENING', observedAt: 'private' }, summary: { completedTrips: null } };
      return { provider: { ...provider, summary: { completedTrips: 12 } }, operators: [
        { ...operator, id: 'driver', hasProviderActivity: true, summary: { completedTrips: 12 } },
        { ...operator, id: 'new' }, { ...operator, id: 'unlinked', roster: { linked: false, status: 'private' } },
        { ...operator, id: 'former', currentAssignment: false, providerId: other.id },
        { ...operator, id: 'related', activityOnly: true },
      ], period };
    },
    statement: async (divisionId, providerId, period) => {
      if (failSource) throw new Error('private source secret');
      return { ...data(provider, cents), adjustments: [{ id: 'private-toll', date: period.from, type: 'Toll',
        treatment: 'expense', amountCents: 265, operatorId: individual.id }] };
    } };
  const app = createApp({ database, sourceSync, sessionSecret: 'fixture-statement-session-secret-very-long', divisionDirectory: { listDivisions: async () => [division, { ...division, id: '000000000000000000000099', code: 'DIV_99' }] }, warehouse, now: () => now });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`, base = `/api/staff/divisions/${division.id}`;
  async function login(username, password, role) {
    const response = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password, role }) });
    assert.equal(response.status, 200); return { Cookie: response.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  }
  const staff = await login('accounting', 'fixture-password', 'staff'), providerHeaders = await login('13001', 'provider-fixture-password', 'provider');
  const get = (route, headers = staff) => fetch(origin + route, { headers });
  const post = (route, body, headers = staff) => fetch(origin + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const preview = await (await get(base + '/statements/preview?' + new URLSearchParams({ providerId: provider.id, cycleId: cycle.id }))).json();
  const saved = await database.saveStatement(preview, actor, now);
  for (const [username, permissions, scope] of [
    ['viewer', ['statements.view'], division.id], ['reviewer', ['statements.review'], division.id],
    ['publisher', ['statements.release'], division.id], ['responder', ['statements.respond'], division.id],
    ['other-division', ['statements.review', 'statements.release', 'statements.respond'], '000000000000000000000099'],
  ]) {
    assert.equal((await post('/api/staff/users', { username, displayName: username, permissions, divisionIds: [scope], active: true })).status, 201);
    const temporary = await login(username, '12345678', 'staff');
    assert.equal((await post('/api/auth/change-password', { password: 'workflow-fixture-password' }, temporary)).status, 200);
    const employee = await login(username, 'workflow-fixture-password', 'staff');
    assert.equal((await get(base + '/statement-queue?cycleId=' + cycle.id, employee)).status, scope === division.id ? 200 : 403);
    for (const [route, permission, body] of [
      ['/statement-reviews', 'statements.review', { statementId: 'missing' }],
      ['/statement-adjustments', 'statements.review', { statementId: 'missing',kind:'credit' }],
      ['/statement-releases', 'statements.release', { entries: [{ statementId: 'missing', reviewId: 'missing' }] }],
      ['/statement-releases/missing/recall', 'statements.release', {}],
      ['/statement-releases/missing/reopen', 'statements.release', {approvalId:'missing',reason:'Check amount'}],
      ['/statement-questions/missing/replies', 'statements.respond', { expectedVersion: 1, message: 'Fixture reply' }],
      ['/statement-runs', 'statements.review', { cycleId: cycle.id, refresh: true, statementId: 'missing' }],
    ]) assert.equal((await post(base + route, body, employee)).status, scope === division.id && permissions.includes(permission) ? 404 : 403, username + route);
  }
  assert.equal((await post(base + '/statement-releases', { entries: [null] })).status, 400);
  assert.equal((await get('/api/provider/statements', providerHeaders)).status, 200);
  assert.deepEqual((await (await get('/api/provider/statements', providerHeaders)).json()).statements, []);
  const performance = await get('/api/provider/performance', providerHeaders);
  assert.equal(performance.status, 200);
  const report = await performance.json(); assert.equal(report.provider.summary.completedTrips, 12);
  const poll = '/api/provider/performance?version=' + report.version;
  assert.equal((await (await get(poll, providerHeaders)).json()).unchanged, true);
  sourceVersion++;
  assert.notEqual((await (await get(poll, providerHeaders)).json()).version, report.version);
  const trips = await (await get('/api/provider/performance/trips?operator=' + individual.id + '&page=2', providerHeaders)).json();
  assert.equal(trips.trips.length, 1);
  assert.equal(trips.trips[0].scheduledTime, '09:30');
  assert.match(trips.trips[0].reference, /^\d{5}$/);
  assert.ok(!JSON.stringify(trips).includes('private'));
  assert.deepEqual(report.operators[1], { id: 'new', name: 'Driver', pending: true, warehouseStatus: 'DOT SCREENING', summary: { completedTrips: null } });
  assert.deepEqual(report.operators.filter(row => row.pending).map(row => row.id), ['new', 'unlinked']);
  assert.equal(report.operators[2].warehouseStatus, null);
  assert.ok(report.operators.filter(row => !row.pending).every(row => !Object.hasOwn(row, 'warehouseStatus')));
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.equal((await get(`/api/provider/performance?profile=${division.id}:${other.id}`, providerHeaders)).status, 404);
  assert.equal((await get('/api/provider/performance?from=2026-01-01&to=2026-01-02', providerHeaders)).status, 400);
  assert.equal((await get('/api/provider/performance', staff)).status, 403);
  const closuresUrl = '/api/provider/performance/closures?from=2026-11-22&to=2026-11-28';
  const closures = await (await get(closuresUrl,providerHeaders)).json();
  assert.equal(closures.weeks[0].rows[0].additionalCents,1000);
  assert.equal((await (await get(closuresUrl+'&version='+closures.version,providerHeaders)).json()).unchanged,true);
  assert.equal((await get(closuresUrl,staff)).status,403);
  assert.equal((await get(closuresUrl+'&profile='+division.id+':'+other.id,providerHeaders)).status,404);
  const financials = await (await get('/api/provider/financials', providerHeaders)).json();
  assert.equal(financials.activity.checkedAt, now.toISOString());
  const currentChecks = activityChecks;
  assert.equal(financials.cycle.id, 'VDP-2026-11-30');
  assert.equal(financials.through, '2026-12-05');
  assert.equal(financials.pushedAt, null);
  assert.equal(financials.terms, undefined);
  assert.equal((await get('/api/provider/financials', staff)).status, 403);
  assert.equal((await get('/api/provider/financials?cycle=VDP-2026-12-14', providerHeaders)).status, 400);
  assert.equal((await get(`/api/provider/financials?profile=${division.id}:${other.id}`, providerHeaders)).status, 404);
  assert.equal((await get(`/api/provider/performance/trips?profile=${division.id}:${other.id}&operator=${individual.id}`, providerHeaders)).status, 404);
  assert.equal((await get('/api/provider/performance?from=2026-11-01&to=2026-11-29', providerHeaders)).status, 200);
  assert.equal((await get('/api/provider/financials?cycle=' + cycle.id, providerHeaders)).status, 200);
  assert.equal(activityChecks, currentChecks);
  assert.equal((await get(base + '/statements/' + saved.id, providerHeaders)).status, 403);
  const entry = {statementId:saved.id,contentHash:saved.contentHash,kind:'charge',amountCents:1234,
    payeeType:'provider',payeeId:provider.id,date:cycle.endDate,description:'Replacement key'};
  assert.equal((await post(base+'/statement-adjustments',entry,providerHeaders)).status,403);
  assert.equal((await post(base+'/statement-adjustments',entry,{...staff,'Sec-Fetch-Site':'cross-site'})).status,403);
  const receipt = await post(base+'/statement-adjustments',entry);
  assert.equal(receipt.status,201);
  const changed = await receipt.json();
  assert.equal(changed.amountCents,cents-1234);
  const updated = await (await get(base+'/statements/'+saved.id)).json();
  assert.equal(updated.adjustmentHistory[0].description,entry.description);
  assert.equal((await post(base+'/statement-adjustments',entry)).status,409);
  const reviewResponse = await post(base + '/statement-reviews', { statementId: saved.id, contentHash: changed.contentHash });
  assert.equal(reviewResponse.status, 201); const review = await reviewResponse.json();
  cents = 12000;
  assert.equal((await post(base + '/statement-releases', { entries: [{ statementId: saved.id, reviewId: review.id }] })).status, 409);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].review, null);
  assert.equal((await database.getStatement(division.id, saved.id)).calculation.knownSubtotalCents, 12000-1234);
  const current = (await database.statementQueue(division.id, cycle.id))[0];
  const nextReview = await (await post(base + '/statement-reviews', { statementId: current.id, contentHash: current.contentHash })).json();
  const viewFinancials = async () => {
    const response = await get('/api/provider/financials?cycle=' + cycle.id, providerHeaders);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0].amountCents, 265);
    assert.equal(report.rows[1].label,entry.description);
    assert.equal(report.adjustmentsCents,-1234);
    assert.equal(report.rows[1].finalized,report.rows[0].finalized);
    assert.ok(!JSON.stringify(report).includes('private-toll'));
    return report;
  };
  const beforePush = await viewFinancials();
  assert.equal(beforePush.rows[0].finalized, false);
  const pollFinancials = async () => (await get('/api/provider/financials?cycle=' + cycle.id + '&version=' + beforePush.version, providerHeaders)).json();
  assert.equal((await pollFinancials()).unchanged, true);
  failSource = true;
  const failed = await post(base + '/statement-releases', { entries: [{ statementId: current.id, reviewId: nextReview.id }] });
  assert.equal(failed.status, 503); assert.ok(!(await failed.text()).includes('secret'));
  failSource = false;
  const pushed = await post(base + '/statement-releases', { entries: [{ statementId: current.id, reviewId: nextReview.id }] });
  assert.equal(pushed.status, 201); const released = (await pushed.json()).releases[0];
  const afterPush = await viewFinancials();
  assert.equal(afterPush.rows[0].finalized, true);
  assert.equal((await pollFinancials()).rows[0].finalized, true);
  assert.notEqual(afterPush.version, beforePush.version);
  const visible = await (await get('/api/provider/statements/'+released.id,providerHeaders)).json();
  assert.equal(visible.adjustments.at(-1).type,entry.description);
  assert.equal(visible.adjustmentHistory,undefined);
  assert.equal(visible.adjustmentIds,undefined);
  assert.equal((await post(base+'/statement-adjustments',{...entry,contentHash:current.contentHash})).status,409);
  assert.equal((await post('/api/provider/statements/' + released.id + '/approve', {}, staff)).status, 403);
  assert.equal((await post('/api/provider/statements/' + released.id + '/approve', {}, providerHeaders)).status, 200);
  assert.equal((await viewFinancials()).rows[0].finalized, true);
  const questionResponse = await post('/api/provider/statements/' + released.id + '/questions', { aspect: 'Service', subject: 'Trip count', message: 'Please explain the trips.' }, providerHeaders);
  assert.equal(questionResponse.status, 201); const question = await questionResponse.json();
  assert.equal((await post(base + '/statement-questions/' + question.id + '/replies', { expectedVersion: 1, message: 'The source reported one completed trip.' })).status, 201);
  assert.equal((await post(base + '/statement-releases', { entries: [{ statementId: current.id, reviewId: nextReview.id }] }, { ...staff, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const [finalized] = await database.statementQueue(division.id,cycle.id);
  assert.equal(finalized.readyForPayment,true);
  const reopen = base + '/statement-releases/' + released.id + '/reopen';
  const correction = {approvalId:finalized.release.approval.id,reason:'Recheck service'};
  assert.equal((await post(reopen,correction,providerHeaders)).status,403);
  assert.equal((await post(reopen,correction,{...staff,'Sec-Fetch-Site':'cross-site'})).status,403);
  const reply = await post(reopen,correction);
  assert.equal(reply.status,200);
  const {draftId} = await reply.json();
  const reopened = await database.getStatement(division.id,draftId);
  assert.equal(reopened.adjustments.at(-1).type,entry.description);
  assert.equal((await viewFinancials()).rows[0].finalized,false);
  assert.equal((await get('/api/provider/statements/'+released.id,providerHeaders)).status,404);
  assert.equal((await post(base+'/statement-reviews',{statementId:draftId,contentHash:reopened.contentHash})).status,201);
});

test('automatic drafts coalesce, retain unchanged versions, preserve releases and recover after source outages', async t => {
  const { database } = await fixture(t);
  let time = now, calls = 0, cents = 10000, failSource = false, unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const warehouse = { directory: async () => ({ providers: [provider] }), statement: async () => {
    calls++; await gate; if (failSource) throw new Error('private warehouse details'); return data(provider, cents);
  } };
  const app = createApp({ database, warehouse, divisionDirectory: { listDivisions: async () => [division] }, sessionSecret: 'automatic-vdp-fixture-secret-very-long', now: () => time });
  const first = app.locals.statementAutomation.tick(), second = app.locals.statementAutomation.tick();
  unblock(); await Promise.all([first, second]);
  assert.equal(calls, 1);
  let queue = await database.statementQueue(division.id, cycle.id);
  assert.equal(queue.length, 1);
  const original = queue[0];
  const review = await database.reviewStatement(division.id, { statementId: original.id, contentHash: original.contentHash }, actor, time);
  const [release] = await database.releaseStatements(division.id, [{ statementId: original.id, reviewId: review.id }], actor, time);
  time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  assert.equal((await database.listStatements(division.id)).length, 1);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].id, original.id);
  failSource = true; time = new Date(+time + 300000); await assert.rejects(app.locals.statementAutomation.tick(), /could not be reconciled/);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].id, original.id);
  failSource = false; cents = 13000; time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  queue = await database.statementQueue(division.id, cycle.id);
  assert.equal(queue[0].status, 'ready'); assert.equal(queue[0].review, null);
  assert.equal((await database.releasedStatement(release.id, links)).review.amountCents, 10000);
  assert.equal((await database.listStatements(division.id)).length, 2);
  // Reverting updates the working draft; the earlier release stays fixed.
  cents = 10000; time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].id, queue[0].id);
  assert.equal((await database.listStatements(division.id)).length, 2);
  const approval = await database.approveStatement(release.id,links,actor,time);
  const before = calls;
  cents = 14500; time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  assert.equal(calls,before);
  const [final] = await database.statementQueue(division.id,cycle.id);
  assert.equal(final.readyForPayment,true);
  assert.equal(final.id,original.id);
  assert.equal(final.readiness.amountCents,10000);
  await database.reopenStatement(division.id,release.id,{approvalId:approval.id,reason:'Review corrected totals'},actor,time);
  time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  const [corrected] = await database.statementQueue(division.id,cycle.id);
  assert.equal(corrected.id,queue[0].id);
  assert.equal(corrected.readyForPayment,false);
  assert.equal(corrected.readiness.amountCents,14500);
});

test('an incomplete Orion check cannot replace the saved VDP with a missing weekly target', async t => {
  const { database } = await fixture(t);
  let time = now, checked = true, hours = 40;
  const warehouse = { directory: async () => ({ providers: [provider] }), statement: async () => ({ ...data(),
    sourceChecks: { orionContractHours: checked }, weekly: [{ from: cycle.startDate, contractedHours: checked ? hours : null }] }) };
  const app = createApp({ database, warehouse, divisionDirectory: { listDivisions: async () => [division] }, sessionSecret: 'orion-vdp-fixture-secret-very-long', now: () => time });
  await app.locals.statementAutomation.tick();
  const original = (await database.statementQueue(division.id, cycle.id))[0];
  checked = false; time = new Date(+time + 300000); await assert.rejects(app.locals.statementAutomation.tick(), /could not be reconciled/);
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].id, original.id);
  assert.equal((await database.listStatements(division.id)).length, 1);
  assert.equal((await database.getStatement(division.id, original.id)).weekly[0].contractedHours, 40);
  checked = true; hours = 50; time = new Date(+time + 300000); await app.locals.statementAutomation.tick();
  assert.equal((await database.statementQueue(division.id, cycle.id))[0].id, original.id);
  assert.equal((await database.listStatements(division.id)).length, 1);
  assert.equal((await database.getStatement(division.id, original.id)).weekly[0].contractedHours, 50);
});

test('manual VDP sync queues a fresh scoped calculation behind automation, coalesces clicks and retains saved versions on failure', async t => {
  const { database } = await fixture(t);
  const original = await database.saveStatement(statement(), actor, now);
  const untouched = await database.saveStatement(statement(other), actor, now);
  const scope = new AsyncLocalStorage();
  let unblock, entered, freshCalls = 0, refreshCalls = 0, failSource = false, recollections = 0, pivitFailed = false;
  const gate = new Promise(resolve => { unblock = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const reads = [];
  const warehouse = {
    refresh() { refreshCalls++; },
    directory: async () => ({ providers: [provider, other] }),
    statement: async (divisionId, providerId, period) => {
      const fresh = scope.getStore() === true;
      reads.push({ divisionId, providerId, period, fresh });
      if (!recollections) { entered(); await gate; }
      if (fresh && failSource) throw new Error('private source details');
      return data(providerId === provider.id ? provider : other, recollections ? 12000 : 10000);
    },
  };
  const app = createApp({ database, warehouse, sourceSync: { fresh: action => { freshCalls++; assert.ok(recollections >= freshCalls - 1); return scope.run(true, action); } },
    pivitRecollection: { refresh: async (selectedDivision, selectedCycle, progress) => {
      recollections++; assert.equal(selectedDivision.id, division.id); assert.equal(selectedCycle.id, cycle.id); progress('pivit');
      if (pivitFailed) throw new Error('Pivit could not publish the refresh for 2026-11-18.');
    } },
    divisionDirectory: { listDivisions: async () => [division] }, sessionSecret: 'manual-sync-fixture-secret-very-long', now: () => now });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { unblock(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`, base = `/api/staff/divisions/${division.id}`;
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'accounting', password: 'fixture-password', role: 'staff' }) });
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const post = body => fetch(origin + base + '/statement-runs', { method: 'POST', headers, body: JSON.stringify(body) });
  const load = async () => (await fetch(origin + base + '/statement-queue?cycleId=' + cycle.id, { headers })).json();
  async function finish(id) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await load();
      if (result.run.id === id && !result.run.running) return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('The sync did not complete.');
  }
  const automatic = app.locals.statementAutomation.tick(); await started;
  const input = { cycleId: cycle.id, refresh: true, statementId: original.id };
  const accepted = await post(input); assert.equal(accepted.status, 202);
  const queued = (await accepted.json()).run;
  assert.equal(queued.queued, true); assert.equal(queued.refreshing, true);
  assert.equal((await (await post(input)).json()).run.id, queued.id);
  assert.equal(freshCalls, 0,'automatic generation consumes the completed reconciliation');
  unblock(); await automatic;
  const completed = await finish(queued.id);
  assert.equal(completed.run.total, 1); assert.equal(completed.run.changed, 1); assert.equal(completed.run.ready, 1);
  assert.equal(freshCalls, 1); assert.equal(refreshCalls, 1);
  assert.deepEqual(reads.map(row=>row.fresh),[false,false,true]);assert.equal(reads.length,3);
  assert.deepEqual(reads.at(-1), { divisionId: division.id, providerId: provider.id, period: { from: cycle.startDate, to: cycle.endDate }, fresh: true });
  assert.equal(completed.rows.find(row => row.payee.id === other.id).readiness.amountCents, 10000);
  assert.equal((await database.getStatement(division.id, untouched.id)).calculation.knownSubtotalCents, 10000);
  assert.equal((await database.getStatement(division.id, original.id)).calculation.knownSubtotalCents, 12000);
  const current = completed.rows.find(row => row.payee.id === provider.id);
  assert.equal(current.readiness.amountCents, 12000);
  const versionCount = (await database.listStatements(division.id)).length;
  const unchangedRun = (await (await post(input)).json()).run;
  const unchanged = await finish(unchangedRun.id);
  assert.equal(unchanged.run.changed, 0); assert.equal(unchanged.run.unchanged, 1);
  assert.equal((await database.listStatements(division.id)).length, versionCount);
  failSource = true;
  const failedRun = (await (await post(input)).json()).run;
  const failed = await finish(failedRun.id);
  assert.equal(failed.run.errors.length, 1); assert.ok(!JSON.stringify(failed.run).includes('private'));
  assert.equal(failed.rows.find(row => row.payee.id === provider.id).id, current.id);
  assert.equal((await post({ ...input, cycleId: 'VDP-2026-11-02' })).status, 404);
  assert.equal((await post({ ...input, statementId: 'unknown' })).status, 404);
  failSource = false; pivitFailed = true;
  const pivitFailure = await finish((await (await post(input)).json()).run.id);
  assert.match(pivitFailure.run.errors[0].message, /Pivit could not publish/);
  assert.equal(pivitFailure.run.unchanged, 1, 'Published warehouse data still refreshes after an upstream collection failure.');
});

test('background worker starts immediately, coalesces slow jobs and drains before source shutdown', async () => {
  let calls = 0, complete;
  const gate = new Promise(resolve => { complete = resolve; });
  const stop = startStatementAutomation({ automation: { tick: async () => { calls++; await gate; } }, database: { autoApproveStatements: async () => {} }, intervalMs: 10 });
  assert.equal(calls, 1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  let drained = false;
  const stopped = stop().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  complete(); await stopped; assert.equal(drained, true);
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(calls, 1);
});

test('draft using superseded extra-hour credit requires refresh before review or push',async t=>{
  const {database} = await fixture(t);
  const old = statement();
  old.calculation.additionalServicePolicy = 'div13_core_first_v1';
  const saved = await database.saveStatement(old,actor,now);
  const [item] = await database.statementQueue(division.id,cycle.id);
  assert.equal(item.status,'needs_refresh');
  assert.equal(item.incentiveChanged,true);
  await assert.rejects(database.reviewStatement(division.id,{statementId:saved.id,contentHash:saved.contentHash},actor,now),/Schedule A incentive/);
  await assert.rejects(database.releaseStatements(division.id,[{statementId:saved.id,reviewId:'old'}],actor,now),/Schedule A incentive/);
});

test('credits and voids are audited, invalidate reviews, and cannot change source entries or bypass gaps',async t=>{
  const {database} = await fixture(t);
  const {saved,entry} = await reviewed(database);
  const input = {statementId:saved.id,contentHash:saved.contentHash,payeeType:'provider',payeeId:provider.id,
    date:cycle.startDate,amountCents:2005,description:'Extra service credit',kind:'credit'};
  const post = patch => database.postStatementAdjustment(division.id,{...input,...patch},actor,now);
  for (const patch of [{amountCents:0},{amountCents:-1},{amountCents:2.3},{payeeId:other.id},{payeeType:'operator'},
    {date:'2026-11-15'},{date:'2026-11-30'},{description:' '},{treatment:'deduction'},{subtotal:5}]) await assert.rejects(post(patch));
  const result = await post({});
  assert.equal(result.amountCents,12005);
  const [queued] = await database.statementQueue(division.id,cycle.id);
  assert.equal(queued.review,null);
  await assert.rejects(database.releaseStatements(division.id,[entry],actor,now));
  await assert.rejects(database.saveStatement(statement(),actor,now),/Adjustments changed/);
  const [event] = await database.getStatementAdjustments(division.id,cycle.id);
  assert.equal(event.createdBy.id,actor.id);
  assert.equal((await database.providerFinanceInputs(division.id,other.id,cycle.id)).manualAdjustments.length,0);
  const undo = {statementId:saved.id,contentHash:result.contentHash,payeeType:'provider',payeeId:provider.id,
    kind:'void',voids:event.id,reason:'Duplicate receipt'};
  await assert.rejects(database.postStatementAdjustment(division.id,{...undo,voids:'source-entry'},actor,now));
  const reverted = await database.postStatementAdjustment(division.id,undo,actor,now);
  assert.equal(reverted.amountCents,10000);
  assert.notEqual(reverted.contentHash,saved.contentHash);
  assert.equal((await database.getStatementAdjustments(division.id,cycle.id)).length,2);
  assert.deepEqual((await database.getStatement(division.id,saved.id)).adjustments,[]);
  assert.equal((await database.statementQueue(division.id,cycle.id))[0].review,null);
  await assert.rejects(database.postStatementAdjustment(division.id,{...undo,contentHash:reverted.contentHash},actor,now));
});
