import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { unzipSync, strFromU8 } from 'fflate';
import { buildInvoiceEvidence, calculateInvoice, defaultInvoice, invoiceInputWithEvidence, invoicePeriod, PDC_FIELDS } from '../domain/invoicing.js';
import { exportInvoice } from '../invoicing/export.js';
import { invoiceStore } from '../db/invoice-store.js';
import { createWarehouseSource } from '../db/source-warehouse.js';
import { summarizePerformance } from '../domain/warehouse-performance.js';
import { createApp } from '../app.js';
import { hashPassword } from '../auth/passwords.js';

const division={id:'000000000000000000000013',code:'DIV_13',name:'Division 13',serviceType:'standard'};
const other={id:'000000000000000000000012',code:'DIV_12',name:'Division 12'};
const now=new Date('2026-12-08T15:00:00Z');
function fixture() {
  const fact={id:'pivit:2026-11-02:duty',source:'pivit',date:'2026-11-02',operatorId:'operator',providerId:'provider',dutyId:'duty',route:'300',completedTrips:5,otp:{numerator:4,denominator:5,reported:true,estimated:false},revenueHours:10.25};
  const snapshot={division,period:{from:'2026-11-01',to:'2026-11-30'},facts:[fact],operatorAliases:{operator:'operator'}};
  const trips=[0,3,3.01,8,8.5].map((m,i)=>({sourceTripId:String(i+1),tripStatus:'performed',googleCalculatedMileage:m,passengerCount:i===0?0:2,scheduledPickupAt:'2026-11-02T15:00:00Z',actualPickupAt:i===0?'2026-11-02T15:15:01Z':'2026-11-02T15:15:00Z'}));
  const batch={_id:'batch',serviceDate:'2026-11-02',publishedAt:'2026-11-03T13:00:00Z',collectedAt:'2026-11-03T12:00:00Z',publishedLedgerRows:[{operator:'operator',provider:'provider',runCutDay:'duty',tripRecords:trips}]};
  return {snapshot,batch,trips};
}
function evidence() {const {snapshot,batch}=fixture();return buildInvoiceEvidence(snapshot,[batch]);}
function readyInput() {return {...defaultInvoice('2026-11',now),invoiceNumber:'13-004',representative:'Invoice Reviewer',quantities:{eligibleUnfulfilled:0},pdcs:Object.fromEntries(PDC_FIELDS.map(f=>[f.key,0])),reviewed:true,reviewNote:'Reviewed Pivit activity and cancellation log.'};}
function memoryStore(){let data={version:1,users:[]},queue=Promise.resolve();const reads=[];return {reads,store:invoiceStore(async keys=>{reads.push(keys);await queue;return structuredClone(Object.fromEntries(keys.map(k=>[k,data[k]])));},(fn)=>{const operation=queue.then(async()=>{data=await fn(data);});queue=operation.catch(()=>{});return operation;})};}

test('invoice mileage bands, strict 15-minute threshold and rates are independent of provider terms',()=>{
  const source=evidence();assert.deepEqual(source.quantities,{shortTrips:2,middleTrips:2,longTrips:1,excessMiles:.5,eligibleUnfulfilled:0});
  assert.equal(source.metrics.fulfilled,5);assert.equal(source.metrics.passengers,undefined);assert.equal(source.metrics.lateTrips,1);assert.equal(source.metrics.revenueHours,10.25);
  assert.equal(source.metrics.offered,5);assert.equal(source.metrics.accepted,5);assert.equal(source.quantities.eligibleUnfulfilled,0);
  const invoice=calculateInvoice(readyInput(),source,now);assert.equal(invoice.ready,true);assert.equal(invoice.totalCents,265220);assert.equal(invoice.derived.otp,.8);
  assert.equal(invoice.fareQuantity,null);assert.equal(invoice.fareValueCents,null);
});
test('unknown detail and conflicting trips retain other known figures but cannot become complete billing',()=>{
  let {snapshot,batch,trips}=fixture();trips[1].googleCalculatedMileage=null;trips[2].passengerCount=null;
  let source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.quantities.shortTrips,1);assert.equal(source.fieldCoverage.shortTrips.complete,false);assert.equal(source.metrics.fulfilled,5);assert.equal(source.metrics.passengers,undefined);assert.equal(source.coverage.passengersKnown,4);
  assert.equal(calculateInvoice(readyInput(),source,now).totalCents,null);assert.equal(calculateInvoice(readyInput(),source,now).ready,false);
  ({snapshot,batch,trips}=fixture());delete trips[0].googleCalculatedMileage;batch.collectedAt='2026-11-03T14:00:00Z';batch.trips=[{tripNumber:'1',googleCalculatedMileage:9}];
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.quantities.shortTrips,1);assert.equal(source.fieldCoverage.shortTrips.complete,false);
  ({snapshot,batch,trips}=fixture());batch.publishedLedgerRows[0].tripRecords.push({...trips[0]});source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,5);
  batch.publishedLedgerRows[0].tripRecords.push({...trips[0],googleCalculatedMileage:20});source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,5);assert.equal(source.fieldCoverage.shortTrips.complete,false);assert.ok(source.issues.some(i=>i.field==='Conflicting trip'));
});

test('published OTP shares reporting counts, remains independent of workbook timing, and pins source selection',async()=>{
  const {snapshot,batch,trips}=fixture();
  Object.assign(snapshot.facts[0],{otp:{numerator:4,denominator:4,estimated:false,reported:true},otpBasis:'pivit_requested_pickup_window',otpPopulation:'completed_pickups'});
  snapshot.facts.push({...snapshot.facts[0],id:'spare',source:'spare',completedTrips:100,otp:{numerator:90,denominator:100,estimated:false,reported:true}});
  let source=buildInvoiceEvidence(snapshot,[batch]);
  assert.equal(source.performance.otp.value,94/104);
  assert.equal(source.performance.otp.value,summarizePerformance(snapshot.facts,[]).otpPct);
  assert.equal(source.performance.otp.expectedTrips,105);assert.equal(source.performance.otp.complete,false);
  assert.equal(source.metrics.fulfilled,105);assert.equal(source.metrics.lateTrips,1);
  assert.equal(source.dutyReferences[0].otpBasis,'pivit_requested_pickup_window');
  snapshot.facts[1].otp.denominator=101;
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).performance.otp.complete,false,'offsetting duty mismatches cannot imply full coverage');
  snapshot.facts[0].otpBasis='changed_basis';assert.notEqual(source.hash,buildInvoiceEvidence(snapshot,[batch]).hash);
  snapshot.facts.pop();snapshot.facts[0].otp={numerator:5,denominator:5,reported:true,estimated:false};
  for(const trip of trips)trip.googleCalculatedMileage=null;
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.performance.otp.value,1);assert.equal(source.performance.otp.complete,true);assert.equal(source.fieldCoverage.shortTrips.complete,false);
  const invoice=calculateInvoice(readyInput(),source,now);assert.equal(invoice.derived.otp,1,'C15 follows Compass while C14 retains the separate late count');
  const xml=strFromU8(unzipSync(await exportInvoice({...invoice,createdAt:now.toISOString()}))['xl/worksheets/sheet2.xml']);
  assert.match(xml,/<c\b[^>]*r="C15"[^>]*><v>1<\/v>/);
  snapshot.facts[0].otp={numerator:4.5,denominator:5,estimated:true,reported:true};
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.performance.otp.value,.9);assert.equal(source.performance.otp.estimated,true);assert.equal(source.performance.otp.complete,false);
  snapshot.facts[0].otp={numerator:0,denominator:0,reported:true};
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.performance.otp.value,null);assert.equal(source.performance.otp.complete,false);
});

test('a mileage disagreement preserves agreeing passenger, timing and fare fields; status disagreements exclude detail',()=>{
  const {snapshot,batch,trips}=fixture();
  trips[0].fareCollection={collectedAmount:1.75,mediaType:'Cash'};
  batch.publishedLedgerRows[0].tripRecords.push({...trips[0],googleCalculatedMileage:20});
  let source=buildInvoiceEvidence(snapshot,[batch]);
  assert.equal(source.metrics.fulfilled,5);assert.equal(source.metrics.passengers,undefined);assert.equal(source.metrics.lateTrips,1);
  assert.equal(source.coverage.passengersKnown,5);assert.equal(source.fieldCoverage.lateTrips.complete,true);
  assert.equal(source.fieldCoverage.shortTrips.complete,false);assert.equal(source.fares[0].value,1.75);
  assert.ok(source.issues.some(issue=>issue.detailField==='miles'));
  batch.publishedLedgerRows[0].tripRecords.push({...trips[0],tripStatus:'cancelled'});
  source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.coverage.passengersKnown,4);assert.equal(source.fares.length,0);
});
test('unpublished or wrong-period detail never bills; mixed reports keep canonical published operational totals',()=>{
  const {snapshot,batch}=fixture();assert.equal(buildInvoiceEvidence(snapshot,[{...batch,publishedAt:null}]).quantities.shortTrips,undefined);
  assert.equal(buildInvoiceEvidence(snapshot,[{...batch,serviceDate:'2026-10-31'}]).quantities.shortTrips,undefined);
  snapshot.facts[0].completedTrips=6;assert.equal(buildInvoiceEvidence(snapshot,[batch]).metrics.fulfilled,6);assert.equal(buildInvoiceEvidence(snapshot,[batch]).fieldCoverage.shortTrips.complete,false);
  snapshot.facts[0].completedTrips=5;snapshot.facts.push({...snapshot.facts[0],source:'spare',id:'spare',revenueHours:null});
  const result=buildInvoiceEvidence(snapshot,[batch]);assert.equal(result.metrics.fulfilled,10);assert.equal(result.quantities.shortTrips,2);assert.equal(result.metrics.revenueHours,10.25);assert.equal(result.fieldCoverage.revenueHours.complete,false);
});
test('unassigned non-performed Pivit trips remain status counts without erasing supported billing or inferring fault',()=>{
  const {snapshot,batch}=fixture();batch.publishedLedgerRows.push({operator:'unmatched',tripRecords:[{sourceTripId:'C1',tripStatus:'cancelled'},{sourceTripId:'N1',tripStatus:'no_show'}]});
  const source=buildInvoiceEvidence(snapshot,[batch]);assert.equal(source.metrics.fulfilled,5);assert.equal(source.coverage.cancelled,1);assert.equal(source.coverage.noShows,1);assert.equal(source.quantities.eligibleUnfulfilled,undefined);
  batch.publishedLedgerRows[1].tripRecords.push({sourceTripId:'1',tripStatus:'cancelled'});
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).quantities.shortTrips,1);
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).fieldCoverage.shortTrips.complete,false);
  assert.ok(buildInvoiceEvidence(snapshot,[batch]).issues.some(issue=>issue.field==='Conflicting trip'));
});
test('drafts preserve missing versus zero and require manual provenance and complete billing for review',()=>{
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
  assert.equal((await store.getInvoice(division.id,saved.id)).totalCents,265220);assert.equal(await store.getInvoice(other.id,saved.id),null);
  assert.equal((await store.listInvoices(division.id)).length,2);assert.deepEqual(reads.at(-1),[`invoiceIndex:${division.id}`]);
});
test('four-tab Excel download keeps the template layout and extends only overflowing data tables',async()=>{
  const input=readyInput();input.faresComplete=true;
  input.fares=Array.from({length:200},(_,i)=>({date:'2026-11-01',driver:'Driver',duty:'D'+i,tickets:1,other:2,value:5.25}));
  input.incidents=Array.from({length:13},()=>({date:'2026-11-02',driver:'Driver',description:'=HYPERLINK("bad")'}));
  const invoice=calculateInvoice(input,evidence(),now);
  const out=unzipSync(await exportInvoice(invoice)),original=unzipSync(await readFile(new URL('../invoicing/div13-overflow-v2.xlsx',import.meta.url)));
  const xml=path=>strFromU8(out[path]);
  assert.deepEqual(Object.keys(out),Object.keys(original));
  for(const path of Object.keys(out)) if(!/^xl\/(worksheets\/sheet\d+|tables\/table[23])\.xml$/.test(path))assert.deepEqual(out[path],original[path]);
  assert.deepEqual([...xml('xl/workbook.xml').matchAll(/<sheet name="([^"]+)"/g)].map(m=>m[1]),
    ['INVOICE COVER','Metrics, Performance, PDCs','ACCIDENT&amp;INCIDENT','FARES']);
  assert.doesNotMatch(xml('xl/workbook.xml'),/state="hidden"|veryHidden|FilePath|ExternalData/);
  assert.ok(!Object.keys(out).some(name=>/pivot|connection|queryTable|customXml/.test(name)));
  for(let n=1;n<=4;n++){
    const path='xl/worksheets/sheet'+n+'.xml';
    const layout=xml=>xml.replace(/<sheetData>[\s\S]*?<\/sheetData>/,'').replace(/<dimension [^>]*>/,'');
    assert.equal(layout(xml(path)),layout(strFromU8(original[path])));
    const styles=xml=>[...xml.matchAll(/<c r="([A-Z]+\d+)"(?: s="(\d+)")?/g)].map(m=>[m[1],m[2]]);
    const prior=styles(strFromU8(original[path]));
    assert.deepEqual(styles(xml(path)).slice(0,prior.length),prior);
    assert.doesNotMatch(xml(path),/RidershipData|DutyReport|#REF!|#DIV\/0!/);
  }
  assert.match(xml('xl/worksheets/sheet1.xml'),/<v>152.2<\/v>/);
  assert.match(xml('xl/tables/table2.xml'),/ref="A1:G14"/);
  assert.match(xml('xl/tables/table3.xml'),/ref="A1:H201"/);
  assert.match(xml('xl/worksheets/sheet4.xml'),/<v>1050<\/v>/);
  assert.match(xml('xl/worksheets/sheet4.xml'),/<c r="D201" s="47" t="inlineStr".*?>D199</);
  assert.match(xml('xl/worksheets/sheet3.xml'),/<c r="G14" s="48" t="inlineStr"[^>]*><is><t[^>]*>=HYPERLINK/);
  assert.doesNotMatch(xml('xl/sharedStrings.xml'),/CARTS|13-003|Larry Biggers|Eric DeJesus|Spare Ridership Report/);
  await assert.rejects(exportInvoice({...invoice,template:{sha256:'changed'}}),/template has changed/);
});

test('unfinished exports include saved partial quantities, metrics, fares and zeroes, with unknown inputs left blank',async()=>{
  const source=evidence();
  source.fieldCoverage.shortTrips.complete=false;
  source.fieldCoverage.lateTrips.complete=false;
  source.fares=[{sourceKey:'pivit-fares:source',date:'2026-11-01',driver:'Driver',duty:'300',value:4,complete:false}];
  const input={...defaultInvoice('2026-11',now),fares:source.fares,invoiceDate:'',metrics:{compliments:0},incidents:[{description:'Under review'}]};
  const invoice=calculateInvoice(input,source,now,{download:true});
  assert.equal(invoice.ready,false);
  const zip=unzipSync(await exportInvoice({...invoice,evidence:source}));
  const sheet=i=>strFromU8(zip['xl/worksheets/sheet'+i+'.xml']);
  const cell=(i,ref)=>sheet(i).match(new RegExp('<c r="'+ref+'"[^>]*?(?:/>|>.*?</c>)'))[0];
  for(const [i,refs] of [[1,['C5','C7','I25','I40','I46']],[2,['C11','C18','H4','H6']],[3,['B2','C2','I6']],[4,['D2','E2','F2','A3','J2','K2']]]){
    for(const ref of refs) assert.match(cell(i,ref),/\/>$/,ref);
  }
  assert.match(cell(1,'H13'),/<v>2<\/v>/);
  assert.match(cell(1,'H12'),/<v>2<\/v>/);
  assert.match(cell(1,'I12'),/<v>52<\/v>/);
  assert.match(cell(2,'C2'),/<v>2<\/v>/);
  assert.match(cell(2,'C19'),/C18\*10000\/C11/);
  assert.match(cell(2,'C14'),/<v>1<\/v>/);
  assert.match(cell(4,'H2'),/<v>4<\/v>/);
  assert.match(cell(2,'C20'),/<v>0<\/v>/);
  assert.equal(invoice.serviceCents,null);
  assert.match(cell(3,'G2'),/Under review/);
  assert.match(strFromU8(zip['xl/tables/table2.xml']),/ref="A1:G13"/);
  assert.match(strFromU8(zip['xl/tables/table3.xml']),/ref="A1:H199"/);
});
test('Pivit invoice source facade uses projected find only with division and monthly scope',async()=>{
  const calls=[];
  const source=createWarehouseSource({uri:'mongodb://fixture',databaseName:'fixture',createClient:()=>({db:name=>({collection:collection=>({find:(filter,options)=>{calls.push({name,collection,filter,options});return {limit:()=>({toArray:async()=>[]})};}})}),close:async()=>{}})});
  await source.loadInvoiceInputs(division.id,{from:'2026-11-01',to:'2026-11-30'});
  const call=calls[0];assert.equal(call.collection,'pivitdays');assert.equal(String(call.filter.division),division.id);assert.deepEqual(call.filter.serviceDate,{$gte:'2026-11-01',$lte:'2026-11-30'});
  assert.equal(call.options.projection['publishedLedgerRows.tripRecords.cancellationApprovedAt'],1);
  assert.equal(call.options.projection['trips.cancellationApprovalTime'],1);
  assert.equal(call.options.projection['trips.tripAcceptTime'],1);assert.equal(call.options.projection['trips.actualTripCost'],undefined);assert.equal(call.options.projection['trips.riderName'],undefined);
  assert.equal(call.options.projection['publishedLedgerRows.tripRecords.fareCollection.collectedAmount'],1);
  assert.equal(call.options.projection['trips.fareCollection.mediaReference'],undefined);
  await source.loadInvoiceReports({division:{_id:division.id},period:{from:'2026-11-01',to:'2026-11-30'},facts:[{source:'spare',submissionId:'000000000000000000000001'}]});
  for(const report of calls.slice(1)) {assert.ok(report.options.projection);if(report.collection!=='settings')assert.equal(String(report.filter.division),division.id);}
  const safety=calls.find(c=>c.collection==='safetytickets');assert.deepEqual(safety.filter.occurredDate,{$gte:'2026-11-01',$lte:'2026-11-30'});assert.equal(safety.options.projection.information,undefined);assert.equal(safety.options.projection.sourceData,undefined);
  assert.equal(calls.find(c=>c.collection==='actualoperationssubmissions').options.projection['rows.tripRecords.inVehicleMiles'],1);
});

test('confirmed non-Pivit detail is reconciled, scoped, deduplicated and excludes replaced rows',()=>{
  const {snapshot,batch}=fixture();snapshot.division={_id:division.id};
  snapshot.facts.push({...snapshot.facts[0],id:'spare',source:'spare',submissionId:'submission',date:'2026-11-01',sourceDutyId:'spare-duty',completedTrips:1});
  const row={date:'2026-11-01',sourceDutyId:'spare-duty',operator:'operator',tripRecords:[{sourceTripId:'S1',tripStatus:'performed',inVehicleMiles:2,googleCalculatedMileage:99,passengerCount:1}]};
  const submission={_id:'submission',division:division.id,status:'confirmed',source:'spare',rows:[row,{...row}, {...row,supersededBy:'new',tripRecords:[{sourceTripId:'old',tripStatus:'performed'}]}]};
  let result=buildInvoiceEvidence(snapshot,[batch],{submissions:[submission]});assert.equal(result.metrics.fulfilled,6);assert.equal(result.coverage.passengersKnown,6);assert.equal(result.quantities.shortTrips,3);assert.equal(result.fieldCoverage.shortTrips.complete,true);
  assert.equal(result.trips.find(trip=>trip.reference==='S1').mileageBasis,'spare_in_vehicle_miles');
  row.tripRecords[0].inVehicleMiles=0;assert.equal(buildInvoiceEvidence(snapshot,[batch],{submissions:[submission]}).trips.find(trip=>trip.reference==='S1').miles,0);
  delete row.tripRecords[0].inVehicleMiles;assert.equal(buildInvoiceEvidence(snapshot,[batch],{submissions:[submission]}).fieldCoverage.shortTrips.complete,false);
  submission.division=other.id;result=buildInvoiceEvidence(snapshot,[batch],{submissions:[submission]});assert.equal(result.quantities.shortTrips,2);assert.equal(result.fieldCoverage.shortTrips.complete,false);
});

test('independent report outages retain available safety and feedback without fabricating empty feeds',async()=>{
  const source=createWarehouseSource({uri:'mongodb://fixture',databaseName:'fixture',createClient:()=>({db:()=>({collection:collection=>({find:()=>({limit:()=>({toArray:async()=>{
    if(collection==='actualoperationssubmissions'||collection==='vehicles')throw new Error('fixture outage');
    if(collection==='safetytickets')return [{_id:'ticket',division:division.id,occurredDate:'2026-11-02',eventType:'Accident',vehicle:'000000000000000000000001'}];
    if(collection==='settings')return [{customerServiceTicketStartMonth:'2026-10'}];
    return [];
  }})})})}),close:async()=>{}})});
  const {snapshot}=fixture();snapshot.division={_id:division.id};snapshot.facts[0].source='spare';snapshot.facts[0].submissionId='000000000000000000000002';
  const reports=await source.loadInvoiceReports(snapshot);
  assert.equal(reports.submissions,undefined);assert.equal(reports.incidents.length,1);assert.equal(reports.incidentVehicles,undefined);
  assert.deepEqual(reports.unavailableFields,['submissions','incidentVehicles']);
  const result=buildInvoiceEvidence(snapshot,[],reports);assert.equal(result.metrics.fulfilled,5);assert.equal(result.metrics.accidents,1);assert.equal(result.metrics.complaints,0);
  assert.equal(result.fieldCoverage.shortTrips.complete,false);assert.ok(result.issues.some(issue=>issue.field==='Confirmed trip detail'));
  await source.close();
});

test('fare collections and Compass tickets populate draft logs with pinned evidence and no invented ticket quantities',()=>{
  const {snapshot,batch,trips}=fixture();snapshot.division={_id:division.id};snapshot.operators=[{id:'operator',name:'Driver'}];
  trips[0].fareCollection={collectedAmount:0,mediaType:'Non-payment',nonPaymentReason:'No fare'};
  trips[1].fareCollection={collectedAmount:'1.75',mediaType:'Paper Access monthly pass'};
  const reports={incidents:[{_id:'case',division:division.id,occurredDate:'2026-11-02',eventType:'Accident',ticketNumber:'SAFE-1',preventability:'pending',description:'Reported event',revision:3}],
    feedbackSettings:[{customerServiceTicketStartMonth:'2026-10'}],feedback:[{complaints:99,compliments:99}],feedbackTickets:[{_id:'valid',division:division.id,receivedDate:'2026-11-02',kind:'complaint',validity:'valid'},{_id:'pending',division:division.id,receivedDate:'2026-11-02',kind:'complaint',validity:'pending'},{_id:'good',division:division.id,receivedDate:'2026-11-02',kind:'commendation'}]};
  const source=buildInvoiceEvidence(snapshot,[batch],reports),input=invoiceInputWithEvidence(readyInput(),source);
  assert.equal(input.fares[0].value,1.75);assert.equal(input.fares[0].tickets,null);assert.equal(input.fares[0].other,null);assert.equal(input.fares[0].complete,false);assert.equal(source.coverage.fareAmountTrips,2);assert.equal(source.coverage.reportedFareCents,175);
  assert.match(input.fares[0].media,/Paper Access monthly pass: 1/);assert.equal(input.incidents[0].ruling,'Pending');assert.equal(source.metrics.accidents,1);assert.equal(source.metrics.complaints,1);assert.equal(source.metrics.compliments,1);assert.equal(source.fieldCoverage.complaints.complete,false);
  const saved=calculateInvoice(input,source,now);assert.equal(saved.input.fares[0].media,input.fares[0].media);assert.equal(saved.input.incidents[0].revision,3);assert.equal(saved.fareValueCents,null);
  assert.notEqual(source.hash,buildInvoiceEvidence(snapshot,[batch],{...reports,incidents:[]}).hash);
  delete trips[0].fareCollection;batch.trips=[{tripNumber:'1',fareCollection:{collectedAmount:50}}];batch.collectedAt='2026-11-04T00:00:00Z';
  assert.equal(buildInvoiceEvidence(snapshot,[batch],reports).fares[0].value,1.75);
});
test('HTTP invoice authorization, stale source checks, version saving and immutable exports',async t=>{
  const {store}=memoryStore();let source=evidence(),reads=0,lastPeriod,freshChecks=0,invalidations=0;
  const users=[{id:'staff',username:'staff',displayName:'Staff',role:'staff',owner:true,passwordHash:await hashPassword('test-pass')},
    {id:'viewer',username:'viewer',role:'staff',permissions:['invoices.view'],divisionIds:[division.id],passwordHash:await hashPassword('test-pass')},
    {id:'provider',username:'provider',role:'provider',passwordHash:await hashPassword('test-pass')}];
  const database={...store,mode:'test',findUser:async(name,role)=>users.find(u=>u.username===name&&u.role===role)};
  const server=createApp({database,sessionSecret:'invoice-test-session-secret-at-least-32-characters',divisionDirectory:{listDivisions:async()=>[division,other]},
    sourceSync:{fresh:async action=>{freshChecks++;return action();}},warehouse:{refresh:()=>{invalidations++;},invoicing:async(id,period)=>{reads++;lastPeriod=period;return source;}},now:()=>now}).listen(0,'127.0.0.1');
  await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const host=`http://127.0.0.1:${server.address().port}`,url=`${host}/api/staff/divisions/${division.id}/invoicing`;
  assert.equal((await fetch(url)).status,401);
  const login=async name=>{const response=await fetch(`${host}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:name,password:'test-pass',role:name==='provider'?'provider':'staff'})});return response.headers.get('set-cookie').split(';')[0];};
  const cookie=await login('staff'),headers={Cookie:cookie,'Content-Type':'application/json'};
  assert.equal((await fetch(`${url}/source?month=2026-12`,{headers})).status,200);
  assert.deepEqual(lastPeriod,{from:'2026-12-01',to:'2026-12-08'});
  assert.equal(freshChecks,0);assert.equal(invalidations,0,'opening an invoice reuses the reconciliation');
  assert.equal((await fetch(url.replace(division.id,other.id),{headers})).status,404);
  assert.equal((await fetch(url,{headers:{Cookie:await login('provider')}})).status,403);
  const viewer={Cookie:await login('viewer'),'Content-Type':'application/json'};
  assert.equal((await fetch(url,{headers:viewer})).status,200);assert.equal((await fetch(url,{method:'POST',headers:viewer,body:'{}'})).status,403);
  const download = (hash,auth=headers) => fetch(url+'/export',{method:'POST',headers:auth,
    body:JSON.stringify({input:defaultInvoice('2026-11',now),sourceHash:hash})});
  assert.equal((await download(source.hash,viewer)).status,403);
  assert.equal((await download('stale')).status,409);
  const partial=await download(source.hash);
  assert.equal(partial.status,200);
  assert.match(partial.headers.get('Content-Disposition'),/attachment; filename="DIV13-Invoice-2026-11.xlsx"/);
  assert.equal((await (await fetch(url,{headers})).json()).invoices.length,0);
  assert.equal(freshChecks,0);
  const beforeSaves=reads;
  const body={input:readyInput(),expectedId:null,sourceHash:'stale'};
  assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status,409);
  body.sourceHash=source.hash;const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(response.status,201);const saved=await response.json();assert.equal(saved.ready,true);
  const before=reads,checksBeforeExport=freshChecks;source={...source,hash:'changed'};const exported=await fetch(`${url}/${saved.id}/export`,{headers});assert.equal(exported.status,200);assert.equal(reads,before);assert.equal(freshChecks,checksBeforeExport);
  assert.equal(freshChecks,reads-beforeSaves);assert.equal(invalidations,reads-beforeSaves,'saves still verify current evidence');
  source={...source,fieldCoverage:{...source.fieldCoverage,shortTrips:{known:4,total:5,complete:false}}};
  body.sourceHash=source.hash;body.expectedId=saved.id;
  const partialSaved=await (await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).json();
  assert.equal(partialSaved.ready,false);
  assert.equal(partialSaved.lines[0].complete,false);
  source={...source,hash:'later',quantities:{...source.quantities,shortTrips:77}};
  const savedDownload=await fetch(url+'/'+partialSaved.id+'/export',{headers});
  assert.equal(savedDownload.status,200);
  const cover=strFromU8(unzipSync(new Uint8Array(await savedDownload.arrayBuffer()))['xl/worksheets/sheet1.xml']);
  assert.match(cover,/<c r="H12"[^>]*><v>2<\/v>/);
  assert.match(cover,/<c r="I25"[^>]*\/>/);
  source={...source,refreshComplete:false};body.sourceHash=source.hash;body.expectedId=partialSaved.id;
  assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status,503,'an incomplete verification cannot save a reviewed invoice');
  assert.equal((await fetch(`${url}/${saved.id}/export`,{headers:viewer})).status,403);
  assert.equal((await fetch(`${url.replace(division.id,other.id)}/${saved.id}`,{headers})).status,404);
});

test('only verified cancellations up to 60 minutes before pickup count once across the cover, trip totals and incentives',async()=>{
  const {snapshot,batch}=fixture();
  const event=(id,time,status='cancelled')=>({sourceTripId:id,tripStatus:status,
    scheduledPickupAt:'2026-11-02T15:00:00Z',cancellationApprovedAt:time && '2026-11-02T'+time+'Z'});
  const records=[event('a','14:00:00'),event('a','14:00:00'),event('b','15:00:00','no_show'),
    {...event('c','14:30:00','missed'),noRiderFault:true}, event('d','14:00:00','missed'),
    event('e','13:59:59.999'),event('f','15:00:00.001'),event('g',null,'no_show'),
    event('h','14:30:00'),event('h','14:32:00'),event('i',null)];
  batch.publishedLedgerRows.push({tripRecords:records});
  const source=buildInvoiceEvidence(snapshot,[batch]);
  assert.deepEqual(source.coverage.eligibility,{eligible:3,cancellations:1,noShows:1,missed:1,missingTime:2,after:1,early:1,unresolved:2});
  assert.equal(source.fieldCoverage.eligibleUnfulfilled.complete,false);
  const input={...readyInput(),quantities:{},metrics:{offered:1,accepted:2,fulfilled:3,noRiderFault:0}};
  const invoice=calculateInvoice(input,source,now);
  assert.deepEqual(['offered','accepted','fulfilled','noRiderFault'].map(k=>invoice.metrics[k].value),[8,8,8,3]);
  assert.equal(invoice.lines[4].amountCents,6000);
  assert.equal(invoice.totalCents,null);
  assert.equal(invoice.derived.fulfillment,1);
  assert.deepEqual(invoice.pdcs.slice(0,2).map(p=>p.amountCents),[250000,0]);
  const zip=unzipSync(await exportInvoice(invoice));
  const sheet=i=>strFromU8(zip['xl/worksheets/sheet'+i+'.xml']);
  const cell=(i,ref)=>sheet(i).match(new RegExp('<c r="'+ref+'"[^>]*?(?:/>|>.*?</c>)'))[0];
  for (const ref of ['C7','C8','C9']) assert.match(cell(2,ref),/<v>8<\/v>/);
  assert.match(cell(2,'C16'),/<v>3<\/v>/);
  assert.match(cell(1,'H16'),/<v>3<\/v>/);
  assert.match(cell(1,'I16'),/<v>60<\/v>/);
  assert.match(cell(1,'I23'),/<v>2500<\/v>/);
  const corrected=calculateInvoice({...input,quantities:{eligibleUnfulfilled:4}},source,now);
  assert.equal(corrected.ready,true);
  assert.deepEqual(['offered','accepted','fulfilled','noRiderFault'].map(k=>corrected.metrics[k].value),[9,9,9,4]);
  assert.equal(corrected.totalCents,273220);
  records[0].cancellationApprovedAt='2026-11-02T14:01:00Z';
  assert.notEqual(buildInvoiceEvidence(snapshot,[batch]).hash,source.hash);
});

test('paratransit incentives use strict thresholds, complete Compass counts and no assumed zeroes',()=>{
  for(const [numerator,expected] of [[9500,0],[9501,250000],[9350,0]]) {
    const source=evidence();
    source.performance.otp={complete:true,numerator,denominator:10000};
    const invoice=calculateInvoice(readyInput(),source,now);
    assert.equal(invoice.derived.otp,numerator/10000);
    assert.equal(invoice.pdcs[1].amountCents,expected);
    source.performance.otp.complete=false;
    assert.equal(calculateInvoice(readyInput(),source,now).pdcs[1].amountCents,null);
  }
  const {snapshot,batch}=fixture();
  snapshot.facts[0].completedTrips=0;
  snapshot.facts[0].otp=null;
  batch.publishedLedgerRows[0].tripRecords=[];
  const invoice=calculateInvoice(readyInput(),buildInvoiceEvidence(snapshot,[batch]),now);
  assert.equal(invoice.derived.fulfillment,null);
  assert.equal(invoice.pdcs[0].amountCents,null);
  assert.equal(invoice.ready,false);
});

test('division invoice retains exact duty mileage across provider changes without reassigning a VDP',()=>{
  const {snapshot,batch}=fixture(),row=batch.publishedLedgerRows[0];
  row.sourceDutyId=snapshot.facts[0].sourceDutyId='duty';
  row.provider='previous';
  const source=buildInvoiceEvidence(snapshot,[batch]);
  assert.equal(source.coverage.milesKnown,5);
  assert.equal(source.issues.find(i=>i.field==='Duty provider').reportedProviderId,'previous');
  assert.ok(source.trips.every(t=>t.providerId==='provider'));
  row.operator='other';
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).coverage.milesKnown,0);
  row.operator='operator';row.sourceDutyId='mismatch';
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).coverage.milesKnown,0);
  row.sourceDutyId='duty';snapshot.facts.push({...snapshot.facts[0],id:'ambiguous'});
  assert.equal(buildInvoiceEvidence(snapshot,[batch]).coverage.milesKnown,0);
});

test('a reconciled unassigned Spare duty requires an exact confirmed source duty and submission',()=>{
  const {snapshot}=fixture();
  snapshot.division={_id:division.id};
  Object.assign(snapshot.facts[0],{source:'spare',sourceDutyId:'s1',dutyId:null,operatorId:null,submissionId:'report',completedTrips:1});
  const row={date:'2026-11-02',sourceDutyId:'s1',confirmedAction:'reconciled',matchStatus:'unmatched',
    tripRecords:[{sourceTripId:'t1',tripStatus:'performed',inVehicleMiles:3}]};
  const submission={_id:'report',division:division.id,source:'spare',status:'confirmed',rows:[row]};
  const count=()=>buildInvoiceEvidence(snapshot,[],{submissions:[submission]}).coverage.milesKnown;
  assert.equal(count(),1);
  row.sourceDutyId='s2';assert.equal(count(),0);
  row.sourceDutyId='s1';row.confirmedAction=null;assert.equal(count(),0);
  row.confirmedAction='reconciled';submission._id='other';assert.equal(count(),0);
});

test('only an external passenger count supplies C11 and the complaint rate, even with full trip data', async()=>{
  const source=evidence();
  assert.equal(source.metrics.passengers,undefined);
  assert.match(source.notes.passengers,/external passenger report/);
  source.metrics.passengers=99; // Older cached evidence must never prefill a new version.
  const input={...readyInput(),metrics:{complaints:3}};
  const blank=calculateInvoice(input,source,now);
  assert.equal(blank.metrics.passengers.value,null);
  assert.equal(blank.derived.complaintRate,null);
  input.metrics.passengers=1200;
  const entered=calculateInvoice(input,source,now);
  assert.equal(entered.metrics.passengers.value,1200);
  assert.equal(entered.derived.complaintRate,25);
  const xml=strFromU8(unzipSync(await exportInvoice(entered))['xl/worksheets/sheet2.xml']);
  assert.match(xml,/<c r="C11"[^>]*><v>1200<\/v>/);
  assert.equal(calculateInvoice(entered.input,source,now).metrics.passengers.value,1200);
});
