import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { isIndependentGroup, payeeDirectory, payeeOwnsFact } from '../domain/payees.js';
import { contractStatus, profileStatus, profileOwners } from '../domain/profile-contracts.js';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { createCalculationRevision, documentTerms } from '../domain/calculation-revisions.js';
import { providerStatementData, statementTerms } from '../domain/provider-statements.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';
import { compassHistory } from './fixtures/compass-hours.js';

const ids = Object.fromEntries(['division','group','group2','provider','a','b','idle','normal','vehicle'].map((key,i)=>[key,(i+1).toString(16).padStart(24,'0')]));
const division = { id: ids.division, code: 'DIV_13', name: 'Division 13', serviceType: 'standard', timezone: 'America/Chicago' };
const now = new Date('2026-12-04T17:00:00Z'), period = { from: '2026-11-16', to: '2026-11-29' }, actor = { id: 'staff', username: 'Test Staff' };
function rawFixture() {
  const entries = [
    ['a-1','2026-11-16',ids.a,ids.group,10], ['b-1','2026-11-16',ids.b,ids.group,20],
    ['a-2','2026-11-17',ids.a,ids.group2,5], ['a-new','2026-11-24',ids.a,ids.provider,30],
  ].map(([key,date,operator,provider,trips]) => ({ _id: key, division: ids.division, date, source: 'pivit', updatedAt: '2026-11-30',
    components: [{ sourceRecordKey: key, sourceDutyId: key, matchedOperator: operator, matchedProvider: provider, matchedVehicle: ids.vehicle,
      assignment: { operator, provider, vehicle: ids.vehicle, runCutDay: key }, completedTrips: trips, reportedRevenueHours: 8, reportedServiceHours: 8 }] }));
  return { division: { _id: ids.division, code: division.code, type: 'standard', timezone: division.timezone },
    providers: [{ _id: ids.group, name: 'BIG STAR-13' }, { _id: ids.group2, name: 'Big Star 13' }, { _id: ids.provider, name: 'Real Provider' }],
    operators: [{ _id: ids.a, name: 'Operator A', provider: ids.provider }, { _id: ids.b, name: 'Operator B', provider: ids.group }, { _id: ids.idle, name: 'New inactive operator', provider: ids.group }, { _id: ids.normal, name: 'Regular operator', provider: ids.provider }].map((row)=>({ ...row, division: ids.division })),
    vehicles: [{ _id: ids.vehicle, division: ids.division, code: 'V1', provider: ids.group }], entries, uberDays: [], issues: [], routes: [] };
}
const snapshot = () => payeeDirectory(buildWarehouseSnapshot(rawFixture(), period));
const library = initialCalculationLibrary();
const custom = { id: 'shared-style', origin: 'project', source: null, name: 'Shared trip style', divisionCodes: ['DIV_13'], tuiMode: 'non_tui', paymentBasis: 'trip', notes: [],
  rules: { model: 'trip', baseMiles: 5, flatMiles: 8 }, rates: [{ label: 'Trip rate', unit: 'trip', role: 'core', amountCents: 2000 }] };
library.schedules.push(custom);
function revision(owner, revisions = [], { amount = '25.00', documentId = custom.id, date = '2026-12-04', shape = {} } = {}) {
  const document = [...library.schedules,...library.agreements].find((row)=>row.id===documentId);
  const terms = documentTerms(document, library.schedules.includes(document) ? 'schedules' : 'agreements');
  return createCalculationRevision({ library, revisions, division, documentId, actor, now, input: {
    providerId: owner.type === 'provider' ? owner.id : null, operatorId: owner.type === 'operator' ? owner.id : null,
    expectedRevisionId: revisions.filter((row)=>(row.providerId||null)===(owner.type==='provider'?owner.id:null)&&(row.operatorId||null)===(owner.type==='operator'?owner.id:null)&& (library.schedules.includes(document) ? row.kind==='schedules' : row.documentId===documentId)).at(-1)?.id || null,
    effectiveFrom: date, reason: 'Individual contract rates', terms: { ...terms, notes: terms.notes.join('\n'), ...(terms.rates ? { rates: terms.rates.map((rate)=>({...rate,amount})), profileContract: true } : {}), ...shape },
  } });
}
const finance = (rows = []) => ({ status: 'available', operators: [ids.a,ids.b].map((id)=>({ operatorId:id, identityLinked:true, review:{}, rows: rows.filter((row)=>row.operatorId===id) })) });

test('Big Star grouping names match exact division numbers and known separators', () => {
  for (const name of ['BIG STAR-13','Big Star 13','bigstar_division_13','Big Star 013 - Transit']) assert.equal(isIndependentGroup(name,'DIV_13'),true,name);
  for (const name of ['Big Star','BIG STAR-131','Big Star Transit 13','Another Big Star 13','BIG STAR-3']) assert.equal(isIndependentGroup(name,'DIV_13'),false,name);
  assert.equal(isIndependentGroup('BIG STAR-3','DIV_3U'),true);
});

test('payees include independent historical operators, exclude grouping providers and retain quiet inactive profiles', () => {
  const data=snapshot();
  assert.deepEqual(data.payees.filter((row)=>row.type==='provider').map((row)=>row.id),[ids.provider]);
  const a=data.payees.find((row)=>row.id===ids.a), idle=data.payees.find((row)=>row.id===ids.idle);
  assert.deepEqual(a.sourceProviderIds,[ids.group,ids.group2]);
  assert.equal(a.hasOperations,true); assert.equal(idle.hasOperations,false);
  assert.equal(data.operators.find((row)=>row.id===ids.a).currentIndependent,false);
  assert.equal(profileOwners(data,division,'operators',ids.a).owners[0].id,ids.provider);
  assert.equal(profileStatus(data,library,[],division,'providers',ids.group,'2026-12-04').code,'individual_operators');
  assert.equal(profileStatus(data,library,[],division,'operators',ids.idle,'2026-12-04').attention,false);
  assert.equal(profileStatus(data,library,[],division,'operators',ids.normal,'2026-12-04').code,'schedule_a_needed');
});

test('individual statement service and money follow dated group work, excluding other operators and later provider activity', () => {
  const data=snapshot(), owner=data.payees.find((row)=>row.id===ids.a);
  const money=finance([
    { id:'a-credit',date:'2026-11-16',operatorId:ids.a,treatment:'credit',amountCents:500 },
    { id:'b-credit',date:'2026-11-16',operatorId:ids.b,treatment:'credit',amountCents:1000 },
    { id:'new-provider',date:'2026-11-24',operatorId:ids.a,treatment:'credit',amountCents:900 },
    { id:'cross-owner-period',date:'2026-11-16',periodStart:'2026-11-16',periodEnd:'2026-11-29',operatorId:ids.a,treatment:'credit',amountCents:700 },
    { id:'same-payee-two-groups',date:'2026-11-16',periodStart:'2026-11-16',periodEnd:'2026-11-17',operatorId:ids.a,treatment:'credit',amountCents:200 },
  ]);
  const own=providerStatementData(data,null,money,owner);
  assert.equal(own.summary.completedTrips,15); assert.equal(own.operators.length,1); assert.equal(own.totals.creditsCents,700);
  assert.deepEqual(own.adjustments.map((row)=>row.id).sort(),['a-credit','same-payee-two-groups']);
  const regular=providerStatementData(data,ids.provider,money,data.payees.find((row)=>row.id===ids.provider));
  assert.equal(regular.summary.completedTrips,30); assert.equal(regular.totals.creditsCents,900);
  const selected=[{from:period.from,through:period.to,schedule:{...custom,revisionId:'original'}}];
  const result=calculateStatement(own,data,{master:{division:{type:'uber'},plans:[{provider:ids.group,contractedWeeklyHours:1000}]}},selected);
  assert.equal(result.calculation.estimatedCoreCents,30000); assert.equal(result.calculation.knownSubtotalCents,30700);
  assert.ok(result.weekly.every((row)=>row.contractedHours===null));
  assert.equal(result.weekly[0].commitment.source, 'compass_master');
  assert.ok(result.weekly[0].operationsSchedule.issues.length > 0);
});

test('individual mileage reconciles original provider identities and Uber earnings resolve individual owners', () => {
  const data=snapshot(), owner=data.payees.find((row)=>row.id===ids.a);
  const original=data.facts.find((row)=>row.date==='2026-11-16'&&row.operatorId===ids.a);
  const scoped={...data,facts:[{...original,completedTrips:1}]};
  const inputs={pivitDays:[{serviceDate:original.date,collectedAt:'2026-11-17',publishedAt:'2026-11-18',trips:[{tripNumber:1,googleCalculatedMileage:10}],publishedLedgerRows:[{provider:ids.group,operator:ids.a,runCutDay:original.dutyId,tripRecords:[{sourceTripId:1,tripStatus:'performed'}]}]}]};
  const terms=[{from:period.from,through:period.to,schedule:{...library.schedules.find((row)=>row.id==='div13-provider'),revisionId:'original'}}];
  const result=calculateStatement(providerStatementData(scoped,null,finance(),owner),scoped,inputs,terms);
  assert.equal(result.calculation.estimatedCoreCents,2525);
  const uber={...scoped,division:{type:'uber'},facts:[{...original,source:'uber',uberDriverUuid:'driver-a',uberLocationId:'loc',uber:{totalSupplyHours:8}}, {...original,id:'b',operatorId:ids.b,uberDriverUuid:'driver-b',uberLocationId:'loc',uber:{totalSupplyHours:8}}]};
  const earnings={uberBatches:[{location:'loc',serviceDate:original.date,complete:true,paymentRecords:[{driverUuid:'driver-a',transactionId:'a',kind:'fare',amount:'10.00',currency:'USD'},{driverUuid:'driver-b',transactionId:'b',kind:'fare',amount:'99.00',currency:'USD'}]}]};
  const calculated=calculateStatement(providerStatementData(uber,null,finance(),owner),uber,earnings,[]);
  assert.equal(calculated.calculation.earnings.totals[0].fareCents,1000);
});

test('a mid-cycle provider swap preserves both providers work, own rates and dated adjustments even on the same day', () => {
  const first = { id: ids.group, name: 'Provider A' }, second = { id: ids.provider, name: 'Provider B' };
  const revisions = [first, second].map((provider, index) => ({ id: `provider-rate-${index}`, divisionId: division.id,
    providerId: provider.id, kind: 'schedules', documentId: custom.id, effectiveFrom: '2026-10-01', number: 1,
    terms: { ...documentTerms(custom, 'schedules'), rates: [{ label: 'Trip rate', role: 'core', unit: 'trip', amountCents: index ? 3000 : 2000 }] } }));
  const operations = [['2026-11-16', first.id, 3], ['2026-11-20', first.id, 2], ['2026-11-20', second.id, 4], ['2026-11-27', second.id, 5]];
  const money = finance([
    { id: 'first-credit', date: '2026-11-16', operatorId: ids.a, treatment: 'credit', amountCents: 100 },
    { id: 'second-credit', date: '2026-11-27', operatorId: ids.a, treatment: 'credit', amountCents: 200 },
    { id: 'ambiguous-same-day', date: '2026-11-20', operatorId: ids.a, treatment: 'credit', amountCents: 300 },
  ]);
  for (const current of [first, second]) {
    const raw = rawFixture();
    raw.providers = [first, second].map(provider => ({ _id: provider.id, name: provider.name }));
    raw.operators = [{ _id: ids.a, division: ids.division, provider: current.id, name: 'Moving Operator' }];
    raw.entries = operations.map(([date, provider, trips], index) => ({ _id: `move-${index}`, division: ids.division, source: 'pivit', date,
      components: [{ sourceRecordKey: `move-${index}`, matchedOperator: ids.a, matchedProvider: provider, assignment: { operator: ids.a, provider }, completedTrips: trips }] }));
    const data = payeeDirectory(buildWarehouseSnapshot(raw, period));
    const results = [first, second].map(provider => calculateStatement(providerStatementData(data, provider.id, money), data, null,
      statementTerms(library, revisions, division, { startDate: period.from, endDate: period.to }, '', provider.id)));
    assert.deepEqual(results.map(result => result.summary.completedTrips), [5, 9]);
    assert.deepEqual(results.map(result => result.calculation.estimatedCoreCents), [10000, 27000]);
    assert.deepEqual(results.map(result => result.calculation.knownSubtotalCents), [10100, 27200]);
    assert.deepEqual(results.map(result => result.adjustments.map(row => row.id)), [['first-credit'], ['second-credit']]);
    assert.ok(results.every(result => result.financial.ownershipReview > 0));
    assert.deepEqual(results.map(result => result.calculation.lines.map(row => row.revisionId)), [['provider-rate-0', 'provider-rate-0'], ['provider-rate-1', 'provider-rate-1']]);
    assert.equal(results.reduce((sum, result) => sum + result.summary.completedTrips, 0), 14);
    assert.equal(profileOwners(data, division, 'operators', ids.a).owners[0].id, current.id);
  }
});

test('contract completeness follows operations, own dated rates and matching agreement without treating defaults as completed', () => {
  const owner=snapshot().payees.find((row)=>row.id===ids.b);
  assert.equal(contractStatus(library,[],division,owner,'2026-12-04').code,'schedule_a_needed');
  const rate=revision(owner), revisions=[rate];
  assert.equal(contractStatus(library,revisions,division,owner,'2026-12-04').code,'agreement_needed');
  const agreement=library.agreements.find((row)=>row.tuiMode==='non_tui');
  revisions.push(revision(owner,revisions,{documentId:agreement.id}));
  assert.equal(contractStatus(library,revisions,division,owner,'2026-12-04').code,'configured');
  assert.equal(contractStatus(library,revisions,division,owner,'2026-12-03').code,'schedule_a_needed');
  assert.equal(contractStatus(library,revisions,division,{...owner,hasOperations:false},'2026-12-03').attention,false);
  const blank=revision(owner,[],{amount:''});
  assert.equal(contractStatus(library,[blank],division,owner,'2026-12-04').code,'rates_needed');
  assert.throws(()=>revision(owner,[],{shape:{rules:{model:'hour',baseMiles:5,flatMiles:8},rates:[{label:'Trip rate',role:'core',unit:'hour',amount:'25'}]}}),/structure/);
});

test('operator contract streams are isolated from providers and each other, pin amendments and reject stale saves', () => {
  const a={type:'operator',id:ids.a},b={type:'operator',id:ids.b},sameIdProvider={type:'provider',id:ids.a};
  const revisions=[revision(a,[],{amount:'25.00'}),revision(b,[],{amount:'30.00'}),revision(sameIdProvider,[],{amount:'90.00'})];
  revisions.push(revision(a,revisions,{amount:'27.00',date:'2026-12-10'}));
  const before=calculationEngineView(library,division,{revisions,operatorId:ids.a,on:'2026-12-04'});
  assert.equal(before.schedules.find((row)=>row.id===custom.id).rates[0].amountCents,2500);
  const terms=statementTerms(library,revisions,division,{startDate:'2026-12-04',endDate:'2026-12-17'},custom.id,null,ids.a);
  assert.deepEqual(terms.map((row)=>row.schedule.rates[0].amountCents),[2500,2700]);
  assert.ok(terms.every((row)=>row.schedule.scope==='operator'&&row.schedule.operatorId===ids.a));
  assert.equal(calculationEngineView(library,division,{revisions,providerId:ids.a,on:'2026-12-04'}).schedules.find((row)=>row.id===custom.id).rates[0].amountCents,9000);
});

test('warehouse automatically discovers new operating payees and prevents consolidated Big Star drafts', async () => {
  let raw=rawFixture(), clock=0;
  const service=createWarehouseService({source:{loadSnapshot:async()=>raw,loadCalculationInputs:async()=>compassHistory(40, { providerId: ids.group, operatorId: ids.a })},clock:()=>clock});
  const first=await service.directory(ids.division,period);
  assert.equal(first.payees.find((row)=>row.id===ids.idle).hasOperations,false);
  assert.equal(await service.statement(ids.division,ids.group,period),null);
  const single=await service.statement(ids.division,null,period,period,[{from:period.from,through:period.to,schedule:{...custom,revisionId:'original'}}],ids.b);
  assert.equal(single.summary.completedTrips,20); assert.equal(single.payee.type,'operator'); assert.equal(single.operators[0].id,ids.b);
  raw.entries.push({...raw.entries[0],_id:'new-op',components:[{...raw.entries[0].components[0],sourceRecordKey:'new-op',matchedOperator:ids.idle,assignment:{operator:ids.idle,provider:ids.group}}]});
  clock=30001;
  assert.equal((await service.directory(ids.division,period)).payees.find((row)=>row.id===ids.idle).hasOperations,true);
});

test('profile APIs validate owners, separate operator settings, retain shared shape and expose individual statement options', async (t) => {
  const dataDirectory=await mkdtemp(path.join(tmpdir(),'compass-profile-'));t.after(()=>rm(dataDirectory,{recursive:true,force:true}));
  const database=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory});await database.seedStaff({username:'staff',password:'test-password'});
  const warehouse=createWarehouseService({source:{loadSnapshot:async()=>rawFixture(),loadCalculationInputs:async()=>compassHistory(40, { providerId: ids.group, operatorId: ids.a })}});
  const server=createApp({database,sessionSecret:'profile-test-secret-at-least-32-characters',divisionDirectory:{listDivisions:async()=>[division]},warehouse,now:()=>now}).listen(0,'127.0.0.1');
  await once(server,'listening');t.after(()=>new Promise((resolve)=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}`,prefix=`/api/staff/divisions/${ids.division}`;
  const profile=`${prefix}/profiles/operators/${ids.b}/contracts`;
  assert.equal((await fetch(base+profile)).status,401);
  const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'staff',password:'test-password',role:'staff'})});
  const headers={Cookie:login.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json'};
  const data=await (await fetch(base+profile,{headers})).json();
  assert.equal(data.owner.type,'operator');assert.equal(data.status.code,'schedule_a_needed');
  const schedule=data.view.schedules[0];
  const body={operatorId:ids.b,providerId:null,effectiveFrom:'2026-12-04',expectedRevisionId:null,reason:'Independent operator terms',terms:{...schedule,profileContract:true,notes:schedule.notes.join('\n'),rates:schedule.rates.map((row)=>({...row,amount:row.amountCents===null?'':(row.amountCents/100).toFixed(2)}))}};
  const route=`${prefix}/calculation-engine/engines/${schedule.id}/versions`;
  assert.equal((await fetch(base+route,{method:'POST',headers,body:JSON.stringify(body)})).status,201);
  assert.equal((await fetch(base+route,{method:'POST',headers,body:JSON.stringify(body)})).status,409);
  assert.equal((await fetch(base+route,{method:'POST',headers,body:JSON.stringify({...body,operatorId:ids.normal})})).status,404);
  assert.equal((await fetch(base+route,{method:'POST',headers,body:JSON.stringify({...body,providerId:ids.provider})})).status,400);
  assert.equal((await fetch(base+profile+`?owner=operator:${ids.a}`,{headers})).status,404);
  const options=await (await fetch(base+prefix+'/statement-options',{headers})).json();
  assert.ok(options.payees.some((row)=>row.id===ids.b&&row.type==='operator'));
  assert.ok(!options.payees.some((row)=>row.id===ids.group));
  const query=`&cycleId=VDP-2026-11-16&scheduleId=div13-provider`;
  assert.equal((await fetch(base+prefix+`/statements/preview?providerId=${ids.group}${query}`,{headers})).status,404);
  const preview=await (await fetch(base+prefix+`/statements/preview?providerId=${ids.b}&payeeType=operator${query}`,{headers})).json();
  assert.equal(preview.payee.id,ids.b);assert.equal(preview.operators.length,1);assert.equal(preview.summary.completedTrips,20);
  const save=await fetch(base+prefix+'/statements',{method:'POST',headers,body:JSON.stringify({providerId:ids.b,payeeType:'operator',cycleId:'VDP-2026-11-16',scheduleId:'div13-provider',previewToken:preview.contentHash})});
  assert.equal(save.status,201);const saved=await save.json();assert.equal(saved.payee.id,ids.b);
  const reopen=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory});assert.equal((await reopen.getStatement(ids.division,saved.id)).payee.id,ids.b);
  const hoursPath = `${prefix}/profiles/providers/${ids.provider}/contracts/hours`;
  const hours = { weeklyHours: 275, effectiveFrom: '2026-11-16', reason: 'Initial dated target', expectedRevisionId: null };
  assert.equal((await fetch(base + hoursPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(hours) })).status, 401);
  assert.equal((await fetch(base + hoursPath, { method: 'POST', headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify(hours) })).status, 403);
  assert.equal((await fetch(base + `${prefix}/profiles/providers/${ids.group}/contracts/hours`, { method: 'POST', headers, body: JSON.stringify(hours) })).status, 404);
  assert.equal((await fetch(base + `${prefix}/profiles/providers/${ids.b}/contracts/hours`, { method: 'POST', headers, body: JSON.stringify(hours) })).status, 404);
  const first = await fetch(base + hoursPath, { method: 'POST', headers, body: JSON.stringify(hours) });
  assert.equal(first.status, 201);
  const firstHours = await first.json();
  assert.equal((await fetch(base + hoursPath, { method: 'POST', headers, body: JSON.stringify(hours) })).status, 409);
  const second = await fetch(base + hoursPath, { method: 'POST', headers, body: JSON.stringify({ ...hours, weeklyHours: 242.5, effectiveFrom: '2026-11-23', reason: 'Run-cut change', expectedRevisionId: firstHours.revisionId }) });
  assert.equal(second.status, 201);
  const updatedProfile = await (await fetch(base + `${prefix}/profiles/providers/${ids.provider}/contracts`, { headers })).json();
  assert.equal(updatedProfile.hoursAmendments.current.weeklyHours, 242.5);
  assert.equal(updatedProfile.hoursAmendments.history.length, 2);
  assert.equal(updatedProfile.hoursAmendments.history[0].effectiveThrough, '2026-11-22');
  const providerPreview = await fetch(base + prefix + `/statements/preview?providerId=${ids.provider}${query}`, { headers });
  assert.equal(providerPreview.status, 200);
  const providerData = await providerPreview.json();
  assert.deepEqual(providerData.weekly.map(row => row.contractedHours), [null, null]);
  assert.deepEqual(providerData.weekly.map(row => row.commitment.compassComparison.enteredHours), [275, 242.5]);
  assert.equal(providerData.weekly[0].commitment.compassComparison.status, 'awaiting_assignment');
  assert.equal(providerData.weekly[1].commitment.amendment.reason, 'Run-cut change');
});
