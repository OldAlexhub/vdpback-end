import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { unzipSync, strFromU8 } from 'fflate';
import { buildInvoiceEvidence, calculateInvoice, defaultInvoice, invoicePeriod, PDC_FIELDS } from '../domain/invoicing.js';
import { exportInvoice } from '../invoicing/export.js';
import { invoiceStore } from '../db/invoice-store.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { createApp } from '../app.js';
import { hashPassword } from '../auth/passwords.js';

const division={id:'000000000000000000000013',code:'DIV_13',name:'Division 13',serviceType:'standard'};
const other={id:'000000000000000000000012',code:'DIV_12',name:'Division 12'};
const now=new Date('2026-12-08T15:00:00Z');
function fixture() {
  const fact={id:'pivit:2026-11-02:duty',source:'pivit',date:'2026-11-02',operatorId:'operator',providerId:'provider',dutyId:'duty',route:'300',completedTrips:5,revenueHours:10.25};
  const snapshot={division,period:{from:'2026-11-01',to:'2026-11-30'},facts:[fact],operatorAliases:{operator:'operator'}};
  const trips=[0,3,3.01,8,8.5].map((m,i)=>({sourceTripId:String(i+1),tripStatus:'performed',googleCalculatedMileage:m,passengerCount:i===0?0:2,scheduledPickupAt:'2026-11-02T15:00:00Z',actualPickupAt:i===0?'2026-11-02T15:15:01Z':'2026-11-02T15:15:00Z'}));
  const batch={_id:'batch',serviceDate:'2026-11-02',publishedAt:'2026-11-03T13:00:00Z',collectedAt:'2026-11-03T12:00:00Z',publishedLedgerRows:[{operator:'operator',provider:'provider',runCutDay:'duty',tripRecords:trips}]};
  return {snapshot,batch,trips};
}
function evidence() {const {snapshot,batch}=fixture();return buildInvoiceEvidence(snapshot,[batch]);}
function readyInput() {return {...defaultInvoice('2026-11',now),invoiceNumber:'13-004',representative:'Invoice Reviewer',quantities:{eligibleUnfulfilled:0},pdcs:Object.fromEntries(PDC_FIELDS.map(f=>[f.key,0])),reviewed:true,reviewNote:'Reviewed Pivit activity and cancellation log.'};}
function memoryStore(){let data={version:1,users:[]},queue=Promise.resolve();const reads=[];return {reads,store:invoiceStore(async keys=>{reads.push(keys);await queue;return structuredClone(Object.fromEntries(keys.map(k=>[k,data[k]])));},(fn)=>{const operation=queue.then(async()=>{data=await fn(data);});queue=operation.catch(()=>{});return operation;})};}

test('invoice mileage bands, strict 15-minute threshold and rates are independent of provider terms',()=>{
  const source=evidence();assert.deepEqual(source.quantities,{shortTrips:2,middleTrips:2,longTrips:1,excessMiles:.5});
  assert.equal(source.metrics.fulfilled,5);assert.equal(source.metrics.passengers,8);assert.equal(source.metrics.lateTrips,1);assert.equal(source.metrics.revenueHours,10.25);
  assert.equal(source.metrics.offered,undefined);assert.equal(source.metrics.accepted,undefined);assert.equal(source.quantities.eligibleUnfulfilled,undefined);
  const invoice=calculateInvoice(readyInput(),source,now);assert.equal(invoice.ready,true);assert.equal(invoice.totalCents,15220);assert.equal(invoice.derived.otp,.8);
  assert.equal(invoice.fareQuantity,null);assert.equal(invoice.fareValueCents,null);
});
test('Pivit unknown mileage, passengers, publication enrichment and conflicting copies remain excluded',()=>{
  let {snapshot,batch,trips}=fixture();trips[1].googleCalculatedMileage=null;trips[2].passengerCount=null;
  let source=buildInvoiceEvidence(snapshot,[batch]);assert.deepEqual(source.quantities,{});assert.equal(source.metrics.fulfilled,5);assert.equal(source.metrics.passengers,undefined);
  ({snapshot,batch,trips}=fixture());delete trips[0].googleCalculatedMileage;batch.collectedAt='2026-11-03T14:00:00Z';batch.trips=[{tripNumber:'1',googleCalculatedMileage:9}];
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.quantities.shortTrips,undefined);
  ({snapshot,batch,trips}=fixture());batch.publishedLedgerRows[0].tripRecords.push({...trips[0]});source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,5);
  batch.publishedLedgerRows[0].tripRecords.push({...trips[0],googleCalculatedMileage:20});source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,undefined);assert.ok(source.issues.some(i=>i.field==='Conflicting trip'));
});
test('unpublished, wrong-period and unreconciled duties cannot populate billing totals',()=>{
  const {snapshot,batch}=fixture();assert.equal(buildInvoiceEvidence(snapshot,[{...batch,publishedAt:null}]).metrics.fulfilled,undefined);
  assert.equal(buildInvoiceEvidence(snapshot,[{...batch,serviceDate:'2026-10-31'}]).metrics.fulfilled,undefined);
  snapshot.facts[0].completedTrips=6;assert.equal(buildInvoiceEvidence(snapshot,[batch]).metrics.fulfilled,undefined);
  snapshot.facts[0].completedTrips=5;snapshot.facts.push({...snapshot.facts[0],source:'spare',id:'spare'});assert.equal(buildInvoiceEvidence(snapshot,[batch]).metrics.fulfilled,undefined);
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).pivitFigures.metrics.fulfilled,5);
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).pivitFigures.quantities.shortTrips,2);
});
test('unassigned non-performed Pivit trips remain status counts without erasing supported billing or inferring fault',()=>{
  const {snapshot,batch}=fixture();batch.publishedLedgerRows.push({operator:'unmatched',tripRecords:[{sourceTripId:'C1',tripStatus:'cancelled'},{sourceTripId:'N1',tripStatus:'no_show'}]});
  const source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,5);assert.equal(source.coverage.cancelled,1);assert.equal(source.coverage.noShows,1);assert.equal(source.quantities.eligibleUnfulfilled,undefined);
  batch.publishedLedgerRows[1].tripRecords.push({sourceTripId:'1',tripStatus:'cancelled'});
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).quantities.shortTrips,undefined);
  assert.ok(buildInvoiceEvidence(snapshot,[batch]).issues.some(issue=>issue.field==='Conflicting trip'));
});
test('drafts preserve missing versus zero and require manual provenance and complete billing before export',()=>{
  const input=defaultInvoice('2026-11',now);let invoice=calculateInvoice(input,evidence(),now);
  assert.equal(invoice.totalCents,null);assert.equal(invoice.ready,false);assert.equal(invoice.metrics.complaints.value,null);
  input.metrics.complaints=0;input.quantities.shortTrips=0;invoice=calculateInvoice(input,evidence(),now);assert.equal(invoice.metrics.complaints.value,0);assert.equal(invoice.lines[0].amountCents,0);
  assert.ok(invoice.gaps.some(g=>g.includes('review note')));assert.ok(invoice.gaps.some(g=>g.includes('mileage-band')));
  for(const month of ['2026-09','2027-01','2026-13','2026-02','bad'])assert.throws(()=>invoicePeriod(month,now));
  for(const value of [-1,'Infinity','1e4',{},true,'2.123'])assert.throws(()=>calculateInvoice({...readyInput(),rates:{...input.rates,shortTrips:value}},evidence(),now));
  assert.throws(()=>calculateInvoice({...readyInput(),rates:{shortTrips:100000000},quantities:{shortTrips:100000000}},evidence(),now),/too large/);
  const current=calculateInvoice({...readyInput(),month:'2026-12'},evidence(),now);
  assert.equal(current.ready,false);assert.ok(current.gaps.some(g=>g.includes('still in progress')));
});
test('fare and incident rows stay within the month, duplicate fare duties reject, and zero confirmations are explicit',()=>{
  const input=readyInput();input.faresComplete=true;input.incidentsComplete=true;
  assert.equal(calculateInvoice(input,evidence(),now).fareQuantity,0);
  input.fares=[{date:'2026-11-01',driver:'Driver',duty:'D1',tickets:0,other:2,value:3.5}];
  assert.equal(calculateInvoice(input,evidence(),now).fareValueCents,350);
  input.fares.push({...input.fares[0]});assert.throws(()=>calculateInvoice(input,evidence(),now),/Duplicate fare/);
  input.fares=[{date:'2026-12-01'}];assert.throws(()=>calculateInvoice(input,evidence(),now),/invoice month/);
});
test('project invoice saves are immutable, serialized, scoped and reject stale monthly heads',async()=>{
  const {store,reads}=memoryStore(),calc=calculateInvoice(readyInput(),evidence(),now),actor={id:'reviewer',displayName:'Reviewer'};
  const saved=await store.saveInvoice(division,calc,evidence(),null,actor,now);
  const results=await Promise.allSettled([store.saveInvoice(division,{...calc,totalCents:10},evidence(),saved.id,actor,now),store.saveInvoice(division,{...calc,totalCents:20},evidence(),saved.id,actor,now)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  assert.equal((await store.getInvoice(division.id,saved.id)).totalCents,15220);assert.equal(await store.getInvoice(other.id,saved.id),null);
  assert.equal((await store.listInvoices(division.id)).length,2);assert.deepEqual(reads.at(-1),[`invoiceIndex:${division.id}`]);
});
test('export preserves the five-sheet template and native parts, clears samples, extends tables, caches and recalculates formulas',async()=>{
  const input=readyInput();input.faresComplete=true;input.fares=Array.from({length:200},(_,i)=>({date:'2026-11-01',driver:'Driver',duty:`D${i}`,tickets:1,other:2,value:5.25}));
  input.incidents=[{date:'2026-11-02',driver:'Driver',description:'=HYPERLINK("bad")'}];
  const invoice={...calculateInvoice(input,evidence(),now),createdAt:now.toISOString(),version:1};
  const out=unzipSync(await exportInvoice(invoice)),original=unzipSync(await readFile(new URL('../invoicing/div13-overflow-template.xlsx',import.meta.url)));
  const oldStyles=strFromU8(original['xl/styles.xml']),newStyles=strFromU8(out['xl/styles.xml']);
  assert.ok(newStyles.includes(oldStyles.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)[1]));
  const unchanged=xml=>xml.replace(/<cellXfs\b[^>]*>[\s\S]*?<\/cellXfs>/,'').replace(/<fonts\b[^>]*>[\s\S]*?<\/fonts>/,'');
  assert.equal(unchanged(newStyles),unchanged(oldStyles));
  assert.deepEqual(out['xl/media/image1.png'],original['xl/media/image1.png']);
  const xml=path=>strFromU8(out[path]);assert.match(xml('xl/workbook.xml'),/state="hidden"/);assert.match(xml('xl/workbook.xml'),/fullCalcOnLoad="1"/);assert.equal(out['xl/calcChain.xml'],undefined);
  assert.match(xml('xl/worksheets/sheet1.xml'),/ROUND\(G12\*H12,2\)/);assert.match(xml('xl/worksheets/sheet1.xml'),/<v>152.2<\/v>/);
  assert.match(xml('xl/tables/table2.xml'),/ref="A1:H201"/);assert.match(xml('xl/worksheets/sheet4.xml'),/SUM\(G2:G201\)/);assert.match(xml('xl/worksheets/sheet4.xml'),/<v>1050<\/v>/);
  assert.match(xml('xl/worksheets/sheet3.xml'),/t="inlineStr"[^>]*><is><t[^>]*>=HYPERLINK/);
  assert.doesNotMatch(xml('xl/worksheets/sheet1.xml'),/<v>5140<\/v>|<v>740<\/v>/);
  assert.doesNotMatch(xml('xl/worksheets/sheet5.xml'),/<v>62289<\/v>|<v>81<\/v>|<v>2314<\/v>/);
  assert.doesNotMatch(xml('xl/sharedStrings.xml'),/CARTS|Test Driver ABC|Leonardo Davinci|Suzie Edrington/);
  await assert.rejects(exportInvoice({...invoice,template:{sha256:'changed'}}),/template has changed/);
});
test('Pivit invoice source facade uses projected find only with division and monthly scope',async()=>{
  const calls=[];
  const source=createWarehouseSource({uri:'mongodb://fixture',databaseName:'fixture',createClient:()=>({db:name=>({collection:collection=>({find:(filter,options)=>{calls.push({name,collection,filter,options});return {limit:()=>({toArray:async()=>[]})};}})}),close:async()=>{}})});
  await source.loadInvoiceInputs(division.id,{from:'2026-11-01',to:'2026-11-30'});
  const call=calls[0];assert.equal(call.collection,'pivitdays');assert.equal(String(call.filter.division),division.id);assert.deepEqual(call.filter.serviceDate,{$gte:'2026-11-01',$lte:'2026-11-30'});
  assert.equal(call.options.projection['trips.tripAcceptTime'],1);assert.equal(call.options.projection['trips.actualTripCost'],undefined);assert.equal(call.options.projection['trips.riderName'],undefined);
});
test('HTTP invoice authorization, stale source checks, version saving and immutable exports',async t=>{
  const {store}=memoryStore();let source=evidence(),reads=0,lastPeriod;
  const users=[{id:'staff',username:'staff',displayName:'Staff',role:'staff',owner:true,passwordHash:await hashPassword('test-pass')},
    {id:'viewer',username:'viewer',role:'staff',permissions:['invoices.view'],divisionIds:[division.id],passwordHash:await hashPassword('test-pass')},
    {id:'provider',username:'provider',role:'provider',passwordHash:await hashPassword('test-pass')}];
  const database={...store,mode:'test',findUser:async(name,role)=>users.find(u=>u.username===name&&u.role===role)};
  const server=createApp({database,sessionSecret:'invoice-test-session-secret-at-least-32-characters',divisionDirectory:{listDivisions:async()=>[division,other]},warehouse:{invoicing:async(id,period)=>{reads++;lastPeriod=period;return source;}},now:()=>now}).listen(0,'127.0.0.1');
  await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const host=`http://127.0.0.1:${server.address().port}`,url=`${host}/api/staff/divisions/${division.id}/invoicing`;
  assert.equal((await fetch(url)).status,401);
  const login=async name=>{const response=await fetch(`${host}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:name,password:'test-pass',role:name==='provider'?'provider':'staff'})});return response.headers.get('set-cookie').split(';')[0];};
  const cookie=await login('staff'),headers={Cookie:cookie,'Content-Type':'application/json'};
  assert.equal((await fetch(`${url}/source?month=2026-12`,{headers})).status,200);
  assert.deepEqual(lastPeriod,{from:'2026-12-01',to:'2026-12-08'});
  assert.equal((await fetch(url.replace(division.id,other.id),{headers})).status,404);
  assert.equal((await fetch(url,{headers:{Cookie:await login('provider')}})).status,403);
  const viewer={Cookie:await login('viewer'),'Content-Type':'application/json'};
  assert.equal((await fetch(url,{headers:viewer})).status,200);assert.equal((await fetch(url,{method:'POST',headers:viewer,body:'{}'})).status,403);
  const body={input:readyInput(),expectedId:null,sourceHash:'stale'};
  assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status,409);
  body.sourceHash=source.hash;const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(response.status,201);const saved=await response.json();assert.equal(saved.ready,true);
  const before=reads;source={...source,hash:'changed'};const exported=await fetch(`${url}/${saved.id}/export`,{headers});assert.equal(exported.status,200);assert.equal(reads,before);
  assert.equal((await fetch(`${url}/${saved.id}/export`,{headers:viewer})).status,403);
  assert.equal((await fetch(`${url.replace(division.id,other.id)}/${saved.id}`,{headers})).status,404);
});
