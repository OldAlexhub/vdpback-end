import { applyStatementAdjustments } from '../domain/statement-adjustments.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStatement } from '../domain/provider-statements.js';
import { combineTransitionStatements, transitionInCycle } from '../domain/statement-transitions.js';
import { createProjectDatabase } from '../db/project-database.js';
import { statementRecordMetadata } from '../db/project-statement-records.js';
import { contractHoursAreCurrent } from '../domain/contract-hours-amendments.js';
import { holidaysAreCurrent } from '../domain/statement-holidays.js';

const division = { id: 'division', code: 'DIV_13', serviceType: 'standard' };
const cycle = { id: 'VDP-2026-11-30', startDate: '2026-11-30', endDate: '2026-12-13' };
const transition = { operatorId: 'individual', operatorName: 'Owner', providerId: 'company', providerName: 'New Company', effectiveFrom: '2026-12-07', rule: 'sole_operator_new_provider' };
const actor = { id: 'accounting', displayName: 'Accounting' };
const make = (type, cents) => {
  const payee = { type, id: type === 'operator' ? 'individual' : 'company', name: type === 'operator' ? 'Owner' : 'New Company' };
  const date = type === 'operator' ? '2026-11-30' : '2026-12-07';
  return { ...buildStatement({ division, cycle, terms: [], data: { payee, provider: { id: payee.id, name: payee.name }, activity: { serviceRecords: 1 },
    weekly: [{ from: date, to: type === 'operator' ? '2026-12-06' : cycle.endDate }], adjustments: [], financial: { status: 'available' },
    totals: { creditsCents: 0, deductionsCents: 0, tollExpensesCents: cents, leaseCents: 0 },
    calculation: { version: 14, status: 'ready', estimatedCoreCents: cents, earnedIncentiveCents: 0, incentiveComplete: true, knownSubtotalCents: cents,
      gaps: [], lines: [{ date, quantity: 1, amountCents: cents }], tripDetails: [{ date, sourceId: type, shortId: '12345' }] } } }),
    selection: { providerId: payee.id, payeeType: type, cycleId: cycle.id } };
};

test('warehouse transition consolidates distinct dated service without merging targets or reusing short trip IDs', () => {
  const independent = make('operator', 1492), provider = make('provider', 2566);
  const combined = combineTransitionStatements(independent, provider, transition);
  assert.equal(combined.totals.tollExpensesCents, 4058);
  assert.equal(combined.calculation.knownSubtotalCents, 4058);
  assert.deepEqual(combined.recipientSections.map(row => row.servicePeriod), [{ from: '2026-11-30', to: '2026-12-06' }, { from: '2026-12-07', to: '2026-12-13' }]);
  assert.deepEqual(combined.recipientSections.map(row => row.calculation.knownSubtotalCents), [1492, 2566]);
  assert.equal(combined.selection.payeeType, 'provider');
  assert.equal(new Set(combined.recipientSections.flatMap(row => row.calculation.tripDetails.map(trip => trip.shortId))).size, 2);
  assert.equal(independent.calculation.tripDetails[0].shortId, '12345');
  assert.equal(transitionInCycle({ ...transition, effectiveFrom: '2026-12-14' }, cycle), false);
  assert.throws(() => combineTransitionStatements(independent, provider, { ...transition, operatorId: 'other' }), /does not match/);
  const overlap = { ...provider, calculation: { ...provider.calculation, tripDetails: independent.calculation.tripDetails } };
  assert.throws(() => combineTransitionStatements(independent, overlap, transition), /overlapping/);
});

test('consolidation keeps one stored draft, invalidates both reviews, preserves released bodies and recipient evidence', async () => {
  let state = { version: 1, users: [], statements: [], statementReleases: [] };
  const database = createProjectDatabase({ read: async () => structuredClone(state), update: async action => { state = action(structuredClone(state)); } });
  const independent = await database.saveStatement(make('operator', 1492), actor);
  const released = await database.saveStatement(make('provider', 2000), actor);
  state.statementReleases = [{ id: 'fixed-release', statementId: released.id }];
  const provider = await database.saveStatement(make('provider', 2566), actor);
  state.statementReviews = [independent, provider].map(row => ({ id: row.id + ':review', statementId: row.id, contentHash: row.contentHash }));
  const combined = combineTransitionStatements(make('operator', 1492), make('provider', 2566), transition);
  const saved = await database.saveStatement(combined, actor);
  assert.equal(saved.id, provider.id);
  assert.equal(state.statements.length, 2);
  assert.deepEqual(state.statements.find(row => row.id === released.id), released);
  assert.equal(state.statementReviewInvalidations.length, 2);
  assert.equal(state.statementHeads.length, 1);
  assert.equal((await database.saveStatement(combined, actor)).contentHash, saved.contentHash);
  assert.equal(state.statements.length, 2);
});

test('compact combined metadata checks each recipient’s hours and holiday revision', () => {
  const combined = combineTransitionStatements(make('operator', 1492), make('provider', 2566), transition);
  const summary = JSON.parse(statementRecordMetadata(combined).summaryJson);
  assert.equal(contractHoursAreCurrent(summary, []), true);
  assert.equal(holidaysAreCurrent(summary, []), true);
  assert.equal(contractHoursAreCurrent(summary, [{ id: 'new-target', kind: 'contract_hours', divisionId: division.id, providerId: 'company', effectiveFrom: '2026-12-07' }]), false);
  assert.equal(holidaysAreCurrent(summary, [{ id: 'holiday', divisionId: division.id, cycleId: cycle.id }]), false);
});

test('manual entries belong to one dated payee section and reach the combined subtotal exactly once',async()=>{
  let state={};
  const db=createProjectDatabase({read:async()=>state,update:async mutator=>{state=await mutator(state);}});
  const combined=combineTransitionStatements(make('operator',1492),make('provider',2566),transition);
  const draft=await db.saveStatement(combined,actor);
  const input={statementId:draft.id,contentHash:draft.contentHash,payeeType:'operator',payeeId:'individual',
    kind:'credit',description:'Approved reimbursement',amountCents:400,date:'2026-12-06'};
  await assert.rejects(db.postStatementAdjustment(division.id,{...input,date:'2026-12-07'},actor),/service period/);
  const receipt=await db.postStatementAdjustment(division.id,input,actor);
  assert.equal(receipt.amountCents,4458);
  const adjusted=await db.getStatement(division.id,draft.id);
  assert.deepEqual(adjusted.recipientSections.map(row=>row.calculation.knownSubtotalCents),[1892,2566]);
  assert.deepEqual(adjusted.recipientSections.map(row=>row.adjustments.length),[1,0]);
  const events=await db.getStatementAdjustments(division.id,cycle.id);
  const refreshed=applyStatementAdjustments(combined,events);
  assert.equal(refreshed.contentHash,adjusted.contentHash);
  assert.equal(applyStatementAdjustments(refreshed,events).adjustments.length,1);
  assert.equal((await db.saveStatement(refreshed,actor)).version,adjusted.version);
  assert.deepEqual((await db.providerFinanceInputs(division.id,'company',cycle.id)).manualAdjustments,[]);
  const moved = {...combined,recipientSections:combined.recipientSections.map((row,index)=>index ? row :
    {...row,servicePeriod:{...row.servicePeriod,to:'2026-12-05'}})};
  assert.throws(()=>applyStatementAdjustments(moved,events),/service dates/);
  await db.postStatementAdjustment(division.id,{statementId:draft.id,contentHash:receipt.contentHash,
    payeeType:input.payeeType,payeeId:input.payeeId,kind:'void',voids:events[0].id,reason:'Service date corrected'},actor);
  const afterVoid=applyStatementAdjustments(moved,await db.getStatementAdjustments(division.id,cycle.id));
  assert.equal(afterVoid.adjustments.length,0);
  assert.equal(afterVoid.calculation.knownSubtotalCents,combined.calculation.knownSubtotalCents);
});
