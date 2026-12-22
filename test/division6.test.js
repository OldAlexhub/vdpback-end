import test from 'node:test';
import { once } from 'node:events';
import { createApp } from '../app.js';
import { createProjectDatabase } from '../db/project-database.js';
import { hashPassword } from '../auth/passwords.js';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { orlandoSource, startOrlandoCollector, parseOrlando } from '../db/orlando-fuel.js';
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { lynxScheduleRevisions } from '../domain/division6.js';
import { providerStatementData, statementTerms } from '../domain/provider-statements.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { calculateFuel } from '../domain/fuel-calculation.js';
import { compassHistory } from './fixtures/compass-hours.js';
import { ticketRevision, ticketDeductions, currentTickets } from '../domain/returned-tickets.js';
import { applyStandby, reviewStandby, standbyCurrent } from '../domain/lynx-standby.js';
import { bundledTemplates, createContract } from '../contracting/workflow.js';
import { renderForm } from '../contracting/formLayout.js';
import reviewed from '../domain/reviewed-div6.json' with { type:'json' };

const division = { id:reviewed.divisionId, code:'DIV_6', name:'LYNX', type:'standard', timezone:'America/New_York' };
const cycle = { id:'VDP-2026-11-16',startDate:'2026-11-16',endDate:'2026-11-29' };
const now = new Date('2026-12-22T14:00:00Z'), actor = {id:'staff',username:'staff'};
const library = initialCalculationLibrary();
const revisions = lynxScheduleRevisions(library,[],division,now);
const provider = reviewed.schedules.find(row => row.documentId === 'div6-standby' && row.effectiveFrom < cycle.startDate);
const payee = { id:provider.providerId, name:provider.name, type:'provider' };
const terms = statementTerms(library,revisions,division,cycle,'',payee.id);

test('signed schedules select three dated LYNX engines and never mark the blank master as signed', () => {
  assert.equal(revisions.length,20);
  assert.equal(lynxScheduleRevisions(library,revisions,division,now).length,0);
  assert.equal(lynxScheduleRevisions(library,[],{...division,id:'other'},now).length,0);
  const view = calculationEngineView(library,division);
  assert.equal(view.schedules.length,3);
  for (const row of reviewed.schedules) {
    const args = {providerId:row.providerId,revisions,on:row.effectiveFrom};
    const own = calculationEngineView(library,division,args);
    assert.equal(own.activeEngineId,row.documentId);
    assert.equal(own.schedules.find(r => r.id === row.documentId).agreementId,'service-standard-2027');
    assert.equal(calculationEngineView(library,division,{...args,on:'2023-01-01'}).activeEngineId,null);
  }
  assert.equal(terms[0].agreement.scope,'division');
  assert.deepEqual(statementTerms(library,revisions,division,cycle,'div6-sbp',null,payee.id),[]);
});
test('all four digital templates render and prepare without storing PDF bodies',async () => {
  const templates = await bundledTemplates(division,[]);
  assert.equal(templates.length,4);
  assert.deepEqual(await bundledTemplates(division,templates),[]);
  for(const template of templates) {
    assert.ok(template.formHash && !template.file && !template.text);
    const pdf = await renderForm(template);
    assert.equal(pdf.getPageCount(),template.pageCount);
  }
  for(const schedule of templates.slice(1)) {
    const state = {library,templates,contracts:[],revisions:[]};
    createContract(state,division,payee,{ effectiveDate:'2026-12-23',contractor:{company:payee.name,signerName:'Fixture Operator'},
      documents:[templates[0],schedule].map(t => ({templateId:t.id,branch:t.branch})) },actor,now);
    assert.equal(state.contracts[0].documents.length,2);
    assert.ok(state.contracts[0].documents.every(doc => doc.formHash && !doc.file));
  }
});

function workbook(date, trips=2) {
  const header = ['PARTNER NAME','DriverName','Date','Trips','Fare To Collect','# Tickets Collected','# PAW Pass Used','# No Pay',
    '$ Ticket Value','$ PAW Pass Value','$ No Pay Value','Cash to be Deducted','Operator Reported Cash','Difference (L-M)'];
  const cells = [header,[payee.name,'Operator',Date.parse(date)/86400000+25569,trips,10,1,1,1,2,3,1,4,3,-1]];
  const rows = cells.map((row,i) => '<row>'+row.map((value,j) => '<c r="'+String.fromCharCode(65+j)+(i+1)+'"><v>'+value+'</v></c>').join('')+'</row>');
  return Buffer.from(zipSync({'xl/workbook.xml':strToU8('<workbook/>'),'xl/worksheets/sheet1.xml':strToU8('<worksheet>'+rows.join('')+'</worksheet>')})).toString('base64');
}
const files = [workbook(cycle.startDate),workbook('2026-11-23')];
const upload = ticketRevision(null,division,cycle,{expectedId:null,files},actor,now);
test('weekly uploads are cycle-scoped, idempotent, audited and reject overlap, stale writes and unrelated files',() => {
  assert.equal(upload.weeks.length,2);
  assert.equal(ticketRevision(upload,division,cycle,{expectedId:upload.id,files},actor,now),upload);
  assert.throws(()=>ticketRevision(upload,division,cycle,{expectedId:null,files},actor,now),/changed/);
  for(const invalid of [[workbook('2026-11-30')],[files[0],files[0]],['bad']])
    assert.throws(()=>ticketRevision(null,division,cycle,{expectedId:null,files:invalid},actor,now));
  const changed = ticketRevision(upload,division,cycle,{expectedId:upload.id,files:[workbook(cycle.startDate,3)]},actor,now);
  assert.equal(changed.previousId,upload.id);
  assert.equal(changed.weeks[1].sha256,upload.weeks[1].sha256);
  assert.equal(currentTickets({division,cycle,returnedTickets:{id:upload.id}},[upload,changed]),false);
});
const facts = [cycle.startDate,'2026-11-23'].map((date,i) => ({ id:'f'+i, date, operatorId:'operator',providerId:payee.id,
  completedTrips:2, revenueHours:5,serviceHours:6,otp:{numerator:2,denominator:2} }));
const snapshot = {division,facts,period:{from:cycle.startDate,to:cycle.endDate},providers:[payee],operators:[{id:'operator',name:'Operator',providerId:payee.id}],events:[]};
test('cash reconciles once by dated service and excludes discrepancies and unmatched drivers',() => {
  const r=ticketDeductions(upload,snapshot,payee,facts,assert.fail);
  assert.equal(r.totals.cash,800); assert.equal(r.totals.difference,-200);
  const gaps=[];
  const other=ticketDeductions(upload,snapshot,payee,[{...facts[0],completedTrips:3}],code=>gaps.push(code));
  assert.equal(other.totals.cash,null); assert.deepEqual(gaps,['returned_tickets']);
});
test('AAA isolates Orlando regular and keeps exact service dates and four-decimal threshold comparisons',() => {
  const html = '<p>Price as of 11/17/26</p><h3>Orlando</h3><table><th></th><th>Regular</th><td>Current Avg.</td><td>$3.2499</td><td>Yesterday Avg.</td><td>$3.2500</td><td>Week Ago Avg.</td><td>$3.4000</td></table>';
  const observations=parseOrlando(html,'2026-11-17');
  assert.throws(()=>parseOrlando(html.replace('Orlando','Miami'),'2026-11-17'));
  assert.throws(()=>parseOrlando(html,'2026-11-23'));
  const gaps=[];
  const result = calculateFuel({facts:[...facts,{...facts[0],date:'2026-11-17'}],terms,prices:[{seriesId:'AAA_ORLANDO_REGULAR',observations,status:'available'}],financialAvailable:true,gap:c=>gaps.push(c)});
  assert.equal(result.amountCents,250); assert.deepEqual(gaps,['orlando_price']);
  const fixed = statementTerms(library,revisions,division,cycle,'',reviewed.schedules.find(r => r.documentId==='div6-fixed').providerId);
  assert.equal(calculateFuel({facts,terms:fixed,financialAvailable:true,gap:assert.fail}).amountCents,800);
});
test('Orlando collection survives restarts and outages without replacing a saved daily price', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  let state = {}, now = new Date('2026-11-16T19:00:00Z'), requests = 0, warnings = 0;
  const open = () => createProjectDatabase({mode:'fixture',read:async()=>structuredClone(state),
    update:async mutate=>{state=await mutate(structuredClone(state));}});
  const options = {clock:()=>now, logger:{warn(){warnings++;}}, fetchImpl:async()=>{
    requests++;
    if (requests === 2) throw new Error('AAA offline');
    const date = requests === 1 ? '11/16/26' : '11/17/26';
    return {ok:true,text:async()=>'<p>Price as of '+date+'</p><h3>Orlando</h3><table><th></th><th>Regular</th>'+
      '<td>Current Avg.</td><td>$3.2500</td><td>Yesterday Avg.</td><td>$3.2499</td><td>Week Ago Avg.</td><td>$3.4000</td></table>'};
  }};
  const first = startOrlandoCollector(open(),options);
  await first.ready;
  await first.close();
  const database = open(), saved = orlandoSource(database);
  const read = () => saved.load('2026-11-16','2026-11-17');
  const original = await read();
  assert.equal(original.observations[0].price,'3.2500');
  const restarted = startOrlandoCollector(database,options);
  t.after(()=>restarted.close());
  await restarted.ready;
  assert.equal(requests,1);
  const advance = async hours => {
    now = new Date(+now + hours*3600000);
    t.mock.timers.tick(hours*3600000);
    await restarted.ready;
  };
  await advance(13); // 03:00 Eastern
  assert.equal(requests,1);
  await advance(1); // 04:00 Eastern, report is offline
  assert.equal(warnings,1);
  assert.deepEqual(await read(),original);
  const fuel = calculateFuel({facts,terms,prices:[await read()],financialAvailable:true,gap:()=>{}});
  assert.equal(fuel.amountCents,250);
  assert.equal(requests,2);
  await advance(1);
  assert.equal(requests,3);
  const after = await read();
  assert.equal(after.observations.length,2);
  assert.deepEqual(after.observations[0],original.observations[0]);
  assert.equal(after.observations[1].date,'2026-11-17');
  assert.equal(state.orlandoFuel.length,5);
  assert.ok(!JSON.stringify(state).includes('<table>'));
});

test('Monday master standby is priced at one trip unit per scheduled hour only after verification',() => {
  const inputs=compassHistory(50,{providerId:payee.id,timezone:division.timezone,start:'07:00'});
  inputs.revisions[0].assignments[0].routeType='standby';
  const calculate = standbyReviews => calculateStatement(providerStatementData(snapshot,payee.id,{status:'available',operators:[]},payee),snapshot,
    {...inputs,lynx:{tickets:upload,standbyReviews}},terms,[]);
  const draft = {...calculate([]),division,cycle,status:'draft',id:'d',contentHash:'v'};
  const a = draft.weekly[0].standby[0], b=draft.weekly[1].standby[0];
  assert.equal(a.potentialCents,110000); assert.equal(a.amountCents,null);
  const state={statements:[draft],statementHeads:[{stream:[division.id,'provider',payee.id,cycle.id].join(':'),statementId:'d'}]};
  const review=(key,status,days=[])=>reviewStandby(state,division.id,{statementId:'d',contentHash:'v',key,status,days,reason:'Attendance confirmed'},actor,now);
  const rows=[review(a.key,'available'),review(b.key,'forfeited')];
  assert.equal(standbyCurrent(draft,rows),false);
  const ready=calculate(rows);
  assert.equal(ready.calculation.estimatedCoreCents,114400);
  const finalDay = a.days.at(-1);
  const extra = [{operatorId:a.operatorId,date:finalDay,actualStartAt:finalDay+'T22:30:00Z',amountCents:2200}];
  applyStandby([ready.weekly[0]],extra);
  assert.equal(extra[0].amountCents,2200);
  assert.equal(ready.returnedTickets.totals.cash,800);
  assert.equal(ready.calculation.knownSubtotalCents,113600);
  assert.equal(calculate([review(a.key,'force_majeure',[cycle.startDate])]).weekly[0].standby[0].amountCents,22000);
  state.statementReleases=[{statementId:'d'}];
  assert.throws(()=>review(a.key,'available'),/unreleased/);
});

test('an assigned standby without trips remains visible and earns one unit per scheduled hour', () => {
  const empty = { ...snapshot, facts:[] };
  const inputs = compassHistory(50,{providerId:payee.id,timezone:division.timezone,start:'07:00'});
  inputs.revisions[0].assignments[0].routeType = 'standby';
  const calculate = standbyReviews => calculateStatement(providerStatementData(empty,payee.id,
    {status:'available',operators:[]},payee),empty,{...inputs,lynx:{standbyReviews}},terms,[]);
  const draft = calculate([]);
  assert.notEqual(draft.calculation.status,'no_activity');
  assert.ok(draft.calculation.gaps.some(g => g.code === 'standby_guarantee'));
  const confirmed = calculate(draft.weekly.map(w=>({key:w.standby[0].key,status:'available',id:w.from})));
  assert.equal(confirmed.calculation.lines.length,10);
  assert.ok(confirmed.calculation.lines.every(line => line.quantity === 10 && line.amountCents === 22000));
  assert.equal(confirmed.calculation.estimatedCoreCents,220000);
  assert.equal(confirmed.returnedTickets.totals.cash,null);
});

test('staff ticket upload recalculates the current draft and rejects a stale replacement', async t => {
  const passwordHash = await hashPassword('fixture-password');
  let state = {version:1,users:[{...actor,displayName:'Staff',role:'staff',owner:true,passwordHash}],
    calculationLibrary:library,calculationRevisions:revisions,statements:[]};
  const database = createProjectDatabase({mode:'fixture',read:async()=>structuredClone(state),
    update:async mutate=>{state=await mutate(structuredClone(state));}});
  const warehouse = {
    directory:async()=>({...snapshot,providers:[{...payee,hasOperations:true}],vehicles:[]}),
    statement:async (...args)=>calculateStatement(providerStatementData(snapshot,payee.id,
      {status:'available',operators:[]},payee),snapshot,{lynx:args.at(-1)},args[4],[])
  };
  const app = createApp({database,warehouse,fuelPrices:{orlando:orlandoSource(database)},sessionSecret:'division-six-test-secret-at-least-32',
    divisionDirectory:{listDivisions:async()=>[{...division,serviceType:'standard'}]},now:()=>now});
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin = 'http://127.0.0.1:'+server.address().port+'/api';
  const login = await fetch(origin+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({username:actor.username,password:'fixture-password',role:'staff'})});
  assert.equal(login.status,200);
  const headers = {'Content-Type':'application/json',cookie:login.headers.get('set-cookie').split(';')[0]};
  const base = origin+'/staff/divisions/'+division.id;
  const url = base+'/calculation-engine/fuel-prices?benchmark=AAA_ORLANDO_REGULAR&from=2026-11-16&to=2026-11-17';
  const empty = await fetch(url,{headers});
  assert.equal(empty.status,200);
  assert.deepEqual((await empty.json()).observations,[]);
  await database.recordOrlandoFuel([{date:cycle.startDate,price:'3.2600',published:cycle.startDate}]);
  const stored = await fetch(url,{headers});
  assert.equal(stored.status,200);
  assert.equal((await stored.json()).observations[0].price,'3.2600');
  const post = ()=>fetch(base+'/statement-tickets',{method:'POST',headers,body:JSON.stringify({files,cycleId:cycle.id,expectedId:null})});
  const response = await post();
  assert.equal(response.status,202);
  let {run} = await response.json();
  for(let i=0;run.running && i<30;i++){
    const result = await fetch(base+'/statement-queue?cycleId='+cycle.id,{headers});
    run=(await result.json()).run;
  }
  assert.equal(run.running,false);
  assert.deepEqual(run.errors,[]);
  assert.equal(run.changed,1);
  assert.equal(state.statements[0].returnedTickets.totals.cash,800);
  assert.ok(!JSON.stringify(state).includes(files[0]));
  assert.equal((await post()).status,409);
});
