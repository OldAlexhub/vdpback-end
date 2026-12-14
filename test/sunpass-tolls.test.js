import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSunpassTolls, sunpassExpenseCents } from '../domain/sunpass-tolls.js';
import { buildOperatorAdjustments } from '../domain/operator-adjustments.js';
import { createOrionFinanceSource } from '../db/source-orion-finance.js';
import { providerStatementData } from '../domain/provider-statements.js';

const snapshot = { division: { _id: 'division', code: 'DIV_13' }, period: { from: '2026-11-16', to: '2026-11-29' },
  vehicles: [{ id: 'vehicle', name: '4593', plate: 'ABC-123' }], operators: [{ id: 'operator', name: 'Driver One' },{ id: 'other', name: 'Driver Two' }],
  facts: [{ date: '2026-11-24', operatorId: 'operator', providerId: 'provider', vehicleId: 'vehicle', completedTrips: 2, otp: { numerator: 2, denominator: 2 } }] };
const identities = [{ kind: 'vehicle', sourceId: 'fleet-1', entityId: 'vehicle' },{ kind: 'operator', sourceId: 'driver-1', entityId: 'operator' }];
const transaction = (extra = {}) => ({ transaction_number: '524', date: '2026-11-24', posted_date: '2026-11-25', transaction_time: '07:18:23 AM',
  transponder_license_plate: '0012345', amount: '($1.53)', descrption_plaza: 'Mainline plaza', ingested_at: '2026-11-25T13:54:36Z', master_loaded_at: '2026-11-25T13:55:32Z', ...extra });
const registration = { transponder_number: '0012345', associated_plate: 'ABC123', friendly_name: '4593', ingested_at: '2026-11-25T13:54:44Z' };
const raw = (transactions = [transaction()], extra = {}) => ({ tolls: [], sunpassTransactions: transactions, sunpassTransponders: [registration], ...extra });
const build = input => buildOperatorAdjustments(snapshot,'operator',identities,input);

test('legacy Division 13 tolls ignore delayed clocks and trip-match flags', () => {
  const result = build({ tolls: [{ transaction_number: 'legacy', date: '2026-11-24', fleet_id: 'fleet-1', division_id: '13 - ATX',
    driver: 'Stale driver name', debit: '2.24', transaction_time: null, is_within_start_end_time: 'No', fleet_match_status: 'UNMATCHED' }] });
  assert.equal(result.rows[0].amountCents,224); assert.equal(result.review.tolls,0);
  assert.equal(result.rows[0].vehicleId,'vehicle');
});

test('shared vehicle tolls count once for a provider without assigning them to either operator', () => {
  const data = { ...snapshot, providers: [{ id: 'provider', name: 'Transit' }], events: [],
    facts: [...snapshot.facts, { ...snapshot.facts[0], operatorId: 'other' }] };
  const financial = { status: 'available', operators: ['operator','other'].map(id => buildOperatorAdjustments(data,id,identities,raw())) };
  for (const result of financial.operators) { assert.equal(result.rows.length,0); assert.equal(result.review.tolls,0); }
  const statement = providerStatementData(data,'provider',financial);
  assert.equal(statement.adjustments.length,1);assert.equal(statement.adjustments[0].operatorId,null);
  assert.equal(statement.totals.tollExpensesCents,153);assert.equal(statement.totals.deductionsCents,0);
  assert.equal(statement.financial.sourceReview,0);assert.equal(statement.financial.missingIdentity,0);
  const independent = providerStatementData(data,'provider',financial,{ type:'operator',id:'operator',name:'Independent',sourceProviderIds:['provider'] });
  assert.equal(independent.adjustments.length,0);assert.equal(independent.financial.reviewRecords.length,1);
});

test('toll ownership follows the dated vehicle, even if its operator serves another provider on the same day', () => {
  const data = { ...snapshot, providers: [{ id: 'provider', name: 'Transit' }, { id:'another',name:'Another' }], events: [],
    facts: [...snapshot.facts, { ...snapshot.facts[0], vehicleId:'another-vehicle',providerId:'another' }] };
  const financial = { status:'available',operators:[buildOperatorAdjustments(data,'operator',[],raw())] };
  const statement = providerStatementData(data,'provider',financial);
  assert.equal(statement.totals.tollExpensesCents,153);assert.equal(statement.financial.missingIdentity,0);
  assert.equal(providerStatementData(data,'another',financial).adjustments.length,0);
  const conflicting = { ...data, facts:[...data.facts, { ...snapshot.facts[0],providerId:'another' }] };
  assert.equal(buildOperatorAdjustments(conflicting,'operator',identities,raw()).review.tolls,1);
});

test('daily SunPass account debits become expenses and reversals reduce them; malformed or missing amounts remain unknown', () => {
  for (const [input, expected] of [['($1.53)',153],['-$2.24',224],['($1,234.56)',123456],['$1.53',-153],['1.53',-153],['($0.00)',0]]) assert.equal(sunpassExpenseCents(input),expected);
  for (const input of [null,'','pending','($1.234)','($1.23','-$1,23','(-$1.53)',true]) assert.equal(sunpassExpenseCents(input),null);
});

test('Division 13 daily tolls match the vehicle without driver names or trip times and count once', () => {
  const result=build(raw([transaction(),transaction()]));
  assert.equal(result.rows.length,1);assert.equal(result.review.tolls,0);
  assert.equal(result.rows[0].amountCents,153);assert.equal(result.rows[0].reference,'524');
  assert.equal(result.rows[0].vehicleNames,'4593');assert.equal(result.rows[0].operatorId,'operator');
  assert.equal(result.rows[0].treatment,'expense');
  assert.equal(result.totals[0].expenseCents,153);assert.equal(result.totals[0].deductionCents,0);
  assert.equal(result.rows[0].sourceEvidence[0].reportedAmount,'($1.53)');
  assert.equal(buildOperatorAdjustments(snapshot,'other',identities,raw()).rows.length,0);
  for (const transaction_time of [null,'25:99','11:59:00 PM']) {
    assert.equal(build(raw([transaction({transaction_time})])).rows[0].amountCents,153);
  }
});

test('latest corrections supersede old tolls without requiring matching trip timestamps', () => {
  const legacy={transaction_number:'524',date:'2026-11-24',transaction_time:'07:18:23',transponder_license_plate:'0012345',division_id:'13 - ATX',fleet_id:'fleet-1',driver:'Driver One',debit:'1.00',is_within_start_end_time:'Yes',fleet_match_status:'MATCHED'};
  const corrected=raw([transaction({amount:'($2.24)'})],{tolls:[legacy]});
  assert.equal(build(corrected).rows[0].amountCents,224);assert.equal(build(corrected).rows.length,1);
  assert.equal(build(corrected).rows[0].treatment,'expense');
  const changedTime=raw([transaction({transaction_time:'08:18:23 AM'})],{tolls:[legacy]});
  assert.equal(build(changedTime).rows.length,1);assert.equal(build(changedTime).review.tolls,0);
  const moved=raw([transaction({date:'2026-12-01'})],{tolls:[legacy]});
  assert.equal(build(moved).rows.length,0);assert.equal(build(moved).review.tolls,0);
  const latest=raw([transaction({amount:'($3.00)',ingested_at:'2026-11-26'}),transaction()],{tolls:[legacy]});
  assert.equal(build(latest).rows[0].amountCents,300);
  const conflict=raw([transaction(),transaction({amount:'($2.00)'})],{tolls:[legacy]});
  assert.equal(build(conflict).rows.length,0);assert.equal(build(conflict).reviewRecords[0].amountCents,null);
});

test('genuine vehicle and amount conflicts remain review items; a unique plate does not need a second identity link', () => {
  const conflict=raw(undefined,{sunpassTransponders:[registration,{...registration,associated_plate:'OTHER',friendly_name:'9999'}]});
  assert.match(build(conflict).reviewRecords[0].reason,/conflicting vehicles/);
  assert.equal(buildOperatorAdjustments(snapshot,'operator',[],raw()).rows[0].vehicleId,'vehicle');
  assert.match(build(raw([transaction({amount:'pending'})])).reviewRecords[0].reason,/amount cannot be read: pending/);
  assert.match(build(raw([transaction({date:null})])).reviewRecords[0].reason,/date is missing/);
  assert.equal(build(raw([transaction({transaction_time:'25:99'})])).review.tolls,0);
  const unrelated={...snapshot,vehicles:[{id:'vehicle',name:'1111',plate:'NOPE'}]};
  assert.equal(prepareSunpassTolls(unrelated,identities,raw()).tolls.length,0);
});

test('daily SQL reads use the confirmed view names, projected parameters and latest imports before date or ownership filters', async () => {
  const calls=[];let settings;
  const sqlModule={Date:'date',VarChar:()=> 'text',ConnectionPool:class {
    constructor(value){settings=value;}async connect(){return this;}async close(){}
    request(){const inputs={};return {input(name,type,value){inputs[name]=value;},async query(query){calls.push({query,inputs});return {recordset:query.includes('FROM DWH_LH.sunpass.bronze_sunpass_transponder')?[registration]:[]};}};}
  }};
  const env=Object.fromEntries(['tenant_ID','Application_client_ID','Value_ID','SQL_endpoint','database'].map(key=>[key,'fake']));
  const source=createOrionFinanceSource({env,sqlModule,fetchImpl:async()=>({ok:true,json:async()=>({access_token:'fake'})})});
  await source.load({operatorIds:[],vehicleIds:[],vehicleCodes:["4593'--"],vehiclePlates:['ABC-123'],period:snapshot.period,divisionCode:'DIV_13'});
  assert.equal(settings.options.readOnlyIntent,true);assert.equal(calls.length,3);
  assert.match(calls[2].query,/DWH_LH\.fastrak\.bronze_fastrak_transactions/);
  assert.match(calls[0].query,/DWH_LH\.sunpass\.bronze_sunpass_transponder/);assert.equal(calls[0].inputs.id0,"unit:4593'--");
  assert.match(calls[1].query,/DWH_LH\.sunpass\.bronze_sunpass_transactions/);assert.equal(calls[1].inputs.id0,'transponder:0012345');
  assert.ok(calls[1].query.indexOf('DENSE_RANK')<calls[1].query.indexOf('BETWEEN @from AND @to'));
  for(const call of calls){assert.ok(!call.query.includes("4593'--"));assert.ok(!/SELECT\s+\*|\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC)\b/i.test(call.query));assert.ok(!/source_file|lakehouse_file_path|bank|account_number/i.test(call.query));}
});
