import test from 'node:test';
import assert from 'node:assert/strict';
import { fastrakExpenseCents, fastrakPlate, prepareFastrakTolls } from '../domain/fastrak-tolls.js';
import { buildOperatorAdjustments } from '../domain/operator-adjustments.js';

const snapshot={division:{_id:'division',code:'DIV_5'},period:{from:'2026-11-16',to:'2026-11-29'},vehicles:[{id:'vehicle',name:'4412',plate:'9JMP547'}],operators:[{id:'operator',name:'Driver'}],facts:[{date:'2026-11-26',vehicleId:'vehicle',operatorId:'operator',providerId:'provider'}]};
const identities=[{kind:'vehicle',sourceId:'fleet',entityId:'vehicle'}];
const transaction=(extra={})=>({date:'2026-11-26',transaction_time:'01:34:16 PM',toll_tag_plate:'9JMP547-CA',exit_plaza:'Benicia',exit_lane:'1',debit:'$8.50',credit:'-',ingested_at:'2026-12-01',...extra});
const raw=(rows=[transaction()])=>({fastrakTransactions:rows,tollVehicles:[]});

test('FasTrak plate suffixes and debit/credit columns keep their separate meanings',()=>{
  assert.equal(fastrakPlate('9JMP547-CA'),'9JMP547');assert.equal(fastrakPlate('ABC-12'),'ABC12');
  assert.equal(fastrakExpenseCents(transaction()),850);
  assert.equal(fastrakExpenseCents({debit:'-',credit:'$8.50'}),-850);
  assert.equal(fastrakExpenseCents({debit:'$8.50',credit:'$1.00'}),750);
  assert.equal(fastrakExpenseCents({debit:null,credit:'-'}),null);
  assert.equal(fastrakExpenseCents({debit:'bad',credit:'$1.00'}),null);
});

test('FasTrak exact plates link to the canonical vehicle and show usable amounts as unresolved expenses',()=>{
  const result=buildOperatorAdjustments(snapshot,'operator',identities,raw());
  assert.equal(result.rows.length,0);assert.equal(result.reviewRecords.length,1);
  assert.equal(result.reviewRecords[0].amountCents,850);assert.equal(result.reviewRecords[0].vehicleNames,'4412');
  assert.equal(result.reviewRecords[0].unconfirmedOperator,true);assert.match(result.reviewRecords[0].reason,/13:34:16.*no confirmed driver/);
  assert.equal(result.totals[0].reviewAmountCents,850);assert.equal(result.totals[0].deductionCents,0);
  assert.equal(buildOperatorAdjustments(snapshot,'unrelated',identities,raw()).review.tolls,0);
  assert.equal(prepareFastrakTolls({...snapshot,vehicles:[{id:'other',plate:'OTHER'}]},[],raw()).fastrak.length,0);
});

test('FasTrak reimports and legacy copies deduplicate by transaction evidence, excluding conflicting latest amounts',()=>{
  const duplicate=raw([transaction(),transaction()]);
  duplicate.fastrak=[{...transaction({debit:4}),transaction_time:'13:34:16',fleet_id:'fleet',row_key:'legacy',created_at:'2026-11-27'}];
  assert.equal(prepareFastrakTolls(snapshot,identities,duplicate).fastrak.length,1);
  assert.equal(prepareFastrakTolls(snapshot,identities,duplicate).fastrak[0].amount_cents,850);
  const corrected=raw([transaction(),transaction({debit:'$9.00',ingested_at:'2026-12-02'})]);
  assert.equal(prepareFastrakTolls(snapshot,identities,corrected).fastrak[0].amount_cents,900);
  const conflicting=raw([transaction(),transaction({debit:'$9.00'})]);
  assert.equal(prepareFastrakTolls(snapshot,identities,conflicting).fastrak[0].amount_cents,null);
});

test('FasTrak toll tags require an exact fleet link; shared tags remain conflicting vehicle candidates',()=>{
  const source=raw([transaction({toll_tag_plate:'0012345'})]);source.tollVehicles=[{id:'fleet',tollPass:'0012345',plate:'9JMP547'}];
  assert.equal(prepareFastrakTolls(snapshot,identities,source).fastrak[0].candidate_vehicle_ids[0],'vehicle');
  const mismatch={...source,tollVehicles:[{id:'fleet',tollPass:'12345',plate:'9JMP547'}]};
  assert.equal(prepareFastrakTolls(snapshot,identities,mismatch).fastrak.length,0,'leading digits are never guessed');
  source.tollVehicles.push({id:'fleet-other',tollPass:'0012345',plate:'OTHER'});
  const result=prepareFastrakTolls({...snapshot,vehicles:[...snapshot.vehicles,{id:'other',name:'4413',plate:'OTHER'}]},[...identities,{kind:'vehicle',sourceId:'fleet-other',entityId:'other'}],source);
  assert.match(result.fastrak[0].review_reason,/conflicting warehouse vehicles/);
});
