import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { openProjectDatabase } from '../db/project-database.js';
import { createApp } from '../app.js';
import { calculationEngineView, createAgreement } from '../domain/calculation-engine.js';
import { contractStatus } from '../domain/profile-contracts.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { createContract, reviewTemplate, applyToProfile, latestTemplates, bundledTemplates, documentPdf, documentForm, signDocument, editTemplateWording } from '../contracting/workflow.js';
import { digitalPages, templateClauses } from '../contracting/digitalForms.js';
import { openPdf } from '../contracting/pdfGlyphs.js';

const id=(n)=>String(n).padStart(24,'0');
const division={id:id(1),code:'DIV_13',name:'Division 13',serviceType:'standard'}, now=new Date('2026-12-04T17:00:00Z'),actor={id:'staff',username:'Tester'};
const owner={id:id(2),type:'operator',key:`operator:${id(2)}`,name:'Alex Operator',hasOperations:true};
const provider={id:id(3),type:'provider',key:`provider:${id(3)}`,name:'Example Transit',hasOperations:true};
const fields=[
  {id:'f1',key:'effective_date',label:'Effective date',source:'contract.effectiveDate',type:'date',fillBy:'staff',required:true,page:1,x:.1,y:.1,w:.3,h:.03},
  {id:'f2',key:'company',label:'Company',source:'contractor.company',type:'text',fillBy:'staff',required:true,page:1,x:.1,y:.2,w:.6,h:.03},
  {id:'f3',key:'signature',label:'Contractor signature',type:'signature',fillBy:'contractor',required:true,page:1,x:.1,y:.5,w:.5,h:.06},
  {id:'f4',key:'counter_signature',label:'Staff signature',type:'signature',fillBy:'countersigner',required:true,page:1,x:.1,y:.7,w:.5,h:.06},
];
const engine={id:'test-trip',origin:'project',source:null,divisionCodes:['DIV_13'],name:'Test trip',tuiMode:'non_tui',paymentBasis:'trip',notes:[],rules:{model:'trip',baseMiles:5,flatMiles:8},rates:[{label:'Trip core',role:'core',amountCents:2000,unit:'trip'}]};
async function pdfBytes(){const pdf=await PDFDocument.create();const page=pdf.addPage([612,792]);const font=await pdf.embedFont(StandardFonts.Helvetica);page.drawText('Contract template for workflow tests',{x:50,y:750,font,size:15});return Buffer.from(await pdf.save());}
async function setup(t){
  const temp=await mkdtemp(path.join(tmpdir(),'compass-contract-test-'));assert.equal(path.dirname(path.resolve(temp)),path.resolve(tmpdir()));t.after(()=>rm(temp,{recursive:true,force:true}));
  const database=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory:temp}), bytes=await pdfBytes();
  await database.updateContracting((state)=>{state.library.schedules.push(engine);state.templates=[['schedulea','test-trip'],['serviceagreement','service-standard-2027']].map(([branch,financeId],i)=>({id:`template-${i}`,family:`family-${i}`,version:1,name:branch,branch,filename:`${branch}.pdf`,divisionCodes:['DIV_13'],tuiMode:'non_tui',financeId,status:'ready',file:bytes.toString('base64'),sha256:'a'.repeat(64),pageCount:1,pageSizes:[{width:612,height:792}],fields:structuredClone(fields),rates:[]}));});
  return {database,temp,bytes};
}
const routeOptions={applicable:true,timezone:'America/Chicago',revisionId:'master-revision',recordedAt:'2026-12-04',routes:[{id:'route-option',assignmentId:'assignment',route:'309',days:['MON','TUE','WED','THU','FRI'],start:'08:00',end:'16:00',weeklyHours:40,weeklyMinutes:2400}]};
const input=(payee=owner)=>({payeeKey:payee.key,effectiveDate:'2026-12-04',contractor:{company:payee.name,signerName:payee.name,email:'test@example.test',title:'Owner',phone:'5550100'},documents:[{branch:'serviceagreement',templateId:'template-1',values:{}},{branch:'schedulea',templateId:'template-0',values:{},amounts:['25.00'],routeIds:['route-option']}]});
function signature(){const c=createCanvas(300,70),ctx=c.getContext('2d');ctx.font='24px sans-serif';ctx.fillText('Test signature',10,40);return {image:c.toDataURL('image/png'),method:'typed'};}

test('signing API requires the configured video once and persists completion across both documents and reloads', async(t) => {
  const {database,temp}=await setup(t);
  const introVideo={videoId:'M7lc1UVf-VE',required:true,unavailable:false};
  const prepared=await database.updateContracting(state=>createContract(state,division,owner,input(),actor,now,introVideo));
  // A later configuration change does not replace the video's pinned policy.
  const server=createApp({database,sessionSecret:'video-test-secret-with-at-least-32-characters',introVideo:{...introVideo,videoId:'different01'},now:()=>now}).listen(0,'127.0.0.1');
  await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/contract-sign/${prepared.token}`;
  let contract=await (await fetch(base)).json();assert.deepEqual(contract.introVideo,introVideo);
  const [agreement,schedule]=contract.documents, mark=signature();
  const body=()=>({expectedVersion:contract.version,name:owner.name,title:'Owner',consent:true,values:{},signature:mark,initials:mark});
  const sign=(doc,data)=>fetch(`${base}/documents/${doc.id}/sign`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await sign(agreement,body())).status,400);
  assert.equal((await sign(agreement,{...body(),introVideo:{videoId:'different01',completed:true}})).status,400);
  assert.equal((await database.getContractingState()).contracts[0].version,prepared.version);
  const signed=await sign(agreement,{...body(),introVideo:{videoId:introVideo.videoId,completed:true}});assert.equal(signed.status,200);contract=await signed.json();
  assert.equal(contract.introVideo.completedAt,now.toISOString());
  assert.equal(contract.documents[0].status,'awaiting_countersign');
  assert.equal(contract.documents[1].locked,false);
  const next=await sign(schedule,body());assert.equal(next.status,200);
  contract=await next.json();assert.equal(contract.introVideo.completedAt,now.toISOString());
  const reopened=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory:temp});
  assert.deepEqual((await reopened.getContractingState()).contracts[0].introVideo,contract.introVideo);
  assert.equal((await reopened.getCalculationRevisions()).length,0); // Video/signing does not activate rates before countersigning.
});

test('private signing, ordered countersigning and profile population are division/payee scoped and immutable',async(t)=>{
  const {database,temp}=await setup(t);await database.seedStaff({username:'tester',password:'test-password'});
  const directory={providers:[{id:id(4),name:'BIG STAR-13'},provider],operators:[{...owner,roster:{linked:true,status:"APPROVED FOR SERVICE"},currentIndependent:true,providerId:id(4)}],payees:[owner,provider,{id:id(5),type:'operator',key:`operator:${id(5)}`,name:'New inactive operator',hasOperations:false}]};
  const routeReads=[];
  const server=createApp({database,sessionSecret:'contract-tests-secret-at-least-32-characters',divisionDirectory:{listDivisions:async()=>[division,{...division,id:id(9),code:'DIV_9'}]},warehouse:{directory:async()=>directory,contractRoutes:async(...args)=>{routeReads.push(args);return routeOptions;}},now:()=>now}).listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise((resolve)=>server.close(resolve)));
  const origin=`http://127.0.0.1:${server.address().port}`,base=`/api/staff/divisions/${division.id}/contracting`;
  assert.equal((await fetch(origin+base)).status,401);
  const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'tester',password:'test-password',role:'staff'})});const cookie=login.headers.get('set-cookie').split(';')[0];
  const call=async(url,body,staff=true)=>{const result=await fetch(origin+url,{method:body?'POST':'GET',headers:{...(staff?{cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:result.status,data:await result.json()};};
  const queue=(await call(base)).data;assert.equal(queue.payees.length,3);assert.equal(queue.payees[0].status.attention,true);assert.equal(queue.payees[2].status.attention,false);
  const candidate={...directory.payees[2],roster:{linked:true,status:'LICENSING'}};
  directory.operators.push(candidate);
  const onboarding=base+'?view=onboarding';
  assert.deepEqual((await call(onboarding)).data.payees,[]);
  candidate.roster.status='APPROVED FOR SERVICE';
  const refreshed=(await call(onboarding+'&refresh=true')).data;
  assert.equal(refreshed.openRouteCount,1);
  assert.deepEqual(refreshed.profileCounts,{total:3,operating:directory.payees.filter(row=>row.hasOperations).length});
  assert.deepEqual(refreshed.payees.map(row=>row.key),[candidate.key]);
  assert.deepEqual(routeReads,[[division.id,false],[division.id,true]]);
  directory.operators[0].roster.status='APPROVED FOR LEASING';
  assert.equal((await call(base+'/prepare?payeeKey='+owner.key)).status,409);
  assert.equal((await call(base+'/contracts',input())).status,409);
  directory.operators[0].roster.status='APPROVED FOR SERVICE';
  const beforeUpload=(await database.getContractingState()).templates.length;
  for(const contentType of ['application/pdf','application/json','multipart/form-data']) {
    const rejected=await fetch(origin+base+'/templates',{method:'POST',headers:{cookie,'Content-Type':contentType},body:contentType==='application/json'?'{}':'%PDF-1.7 upload'});
    assert.equal(rejected.status,410);assert.match((await rejected.json()).message,/uploads are disabled/);
  }
  assert.equal((await database.getContractingState()).templates.length,beforeUpload);
  assert.equal((await call(base+'/contracts',{...input(),payeeKey:`provider:${id(4)}`})).status,400);
  const made=await call(base+'/contracts',input());assert.equal(made.status,201);let contract=made.data;
  assert.deepEqual(routeReads.at(-1),[division.id,true]);
  assert.equal(contract.documents[1].finance.terms.contractCore.weeklyHours,40);
  assert.equal(contract.documents[1].finance.terms.contractCore.timezone,'America/Chicago');
  assert.equal((await call(base+'/contracts',input())).status,409,'a concurrent duplicate signing package is rejected');
  assert.equal((await database.getCalculationRevisions()).length,0);
  assert.equal((await call(`/api/staff/divisions/${id(9)}/contracting/contracts/${contract.id}`)).status,404);
  assert.equal((await call('/api/contract-sign/'+'x'.repeat(43),null,false)).status,404);
  const opened=(await call('/api/contract-sign/'+contract.token,null,false)).data;
  assert.equal(opened.token,undefined);assert.equal(opened.events,undefined);assert.equal(opened.payee,undefined);assert.equal(opened.documents[0].finance,undefined);
  const agreement=contract.documents[0],schedule=contract.documents[1];
  const signing=(doc,body)=>call(`/api/contract-sign/${contract.token}/documents/${doc.id}/sign`,body,false);
  const mark=signature(), signedBody=()=>({expectedVersion:contract.version,name:owner.name,title:'Owner',consent:true,signature:mark,initials:mark,values:{}});
  assert.equal((await signing(schedule,signedBody())).status,400);
  assert.equal((await signing(agreement,{...signedBody(),consent:false})).status,400);
  let result=await signing(agreement,signedBody());assert.equal(result.status,200);contract={...contract,...result.data};
  assert.equal((await signing(agreement,signedBody())).status,400);
  result=await signing(schedule,signedBody());assert.equal(result.status,200);contract={...contract,...result.data};
  const counter=(doc)=>call(`${base}/contracts/${contract.id}/documents/${doc.id}/countersign`,{...signedBody(),name:'Staff Counter'});
  assert.equal((await counter(schedule)).status,400);
  result=await counter(agreement);assert.equal(result.status,200);contract=result.data;
  result=await counter(schedule);assert.equal(result.status,200);contract=result.data;
  assert.equal(contract.status,'completed');assert.equal(contract.profileSync.status,'applied');
  const state=await database.getContractingState();assert.equal(state.revisions.length,2);assert.ok(state.revisions.every((row)=>row.operatorId===owner.id&&!row.providerId));
  const view=calculationEngineView(state.library,division,{revisions:state.revisions,on:'2026-12-04',operatorId:owner.id});assert.equal(view.schedules.find((row)=>row.id===engine.id).rates[0].amountCents,2500);
  assert.equal(contractStatus(state.library,state.revisions,division,owner,'2026-12-04').code,'configured');
  assert.equal(contractStatus(state.library,state.revisions,division,provider,'2026-12-04').code,'schedule_a_needed');
  const before=await fetch(origin+`/api/contract-sign/${contract.token}/documents/${schedule.id}/pdf`);assert.equal(before.status,200);const bytes=Buffer.from(await before.arrayBuffer());assert.equal((await PDFDocument.load(bytes)).getPageCount(),3);
  await database.updateContracting((next)=>reviewTemplate(next,division,'template-0',{fields:[...fields,{...fields[0],id:'f5',key:'extra',label:'Extra'}]},now));
  const reopened=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory:temp});const saved=(await reopened.getContractingState()).contracts[0];assert.equal(saved.documents[1].templateVersion,1);assert.deepEqual(Buffer.from(saved.documents[1].executedPdf,'base64'),bytes);
  const profile=(await call(`/api/staff/divisions/${division.id}/profiles/operators/${owner.id}/contracts`)).data;assert.equal(profile.contracts[0].contractor.email,'test@example.test');
});

test('contract creation validates rates, division, matching agreements and template readiness before any write',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();
  assert.throws(()=>createContract(state,division,owner,{...input(),effectiveDate:'2026-11-30'},actor,now),/today or a future/);
  const bad=input();bad.documents[1].amounts=['12.345'];assert.throws(()=>createContract(state,division,owner,bad,actor,now),/Rates must/);
  state.templates[0].status='needs_review';assert.throws(()=>createContract(state,division,owner,input(),actor,now),/reviewed template/);state.templates[0].status='ready';
  state.templates[1].tuiMode='tui';assert.throws(()=>createContract(state,division,owner,input(),actor,now),/same TUI/);assert.equal(state.contracts.length,0);
});

test('digital package pins structured TUI and core terms and fills reviewed document blanks from the same values',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();
  state.templates.push(...await bundledTemplates(division,state.templates));
  const view=calculationEngineView(state.library,division,{on:'2026-12-04',today:'2026-12-04',providerId:provider.id});
  const schedule=view.schedules.find(row=>row.id==='div13-provider'),agreement=view.agreements.find(row=>row.id===schedule.agreementId);
  const core={weeklyHours:40,timezone:'America/Chicago',routes:[{route:'301',days:['MON','TUE','WED','THU','FRI'],start:'08:00',end:'16:00'}]};
  const request={...input(provider),documents:[agreement,schedule].map(finance=>({branch:finance.id===schedule.id?'schedulea':'serviceagreement',templateId:state.templates.find(row=>row.financeId===finance.id).id,expectedRevisionId:finance.latestRevisionId || null,values:{f1:999},terms:{notes:'Digitally entered terms',...(finance===schedule?{rates:finance.rates.map(row=>({...row,amount:(row.amountCents/100).toFixed(2)})),tui:finance.tui,contractCore:core}: {})}}))};
  const stale=structuredClone(request);stale.documents[1].expectedRevisionId='stale';assert.throws(()=>createContract(state,division,provider,stale,actor,now),/Profile terms changed/);
  const altered=structuredClone(request);altered.documents[1].terms.rates[0].unit='hour';assert.throws(()=>createContract(state,division,provider,altered,actor,now),/selected Schedule A structure|must use the unit/);
  const prepared=createContract(state,division,provider,request,actor,now);
  const doc=prepared.documents[1];assert.equal(doc.values.f1,40,'document fields cannot override the structured target');
  assert.equal(doc.values.f2,'301');assert.deepEqual(doc.values.f4,['Mon','Tue','Wed','Thu','Fri']);
  assert.deepEqual(doc.finance.terms.contractCore,core);assert.equal(doc.finance.terms.tui.tiers[1].minPercent,98);
  assert.equal(state.revisions.length,0,'preparation never activates terms');
  const pdf=await documentPdf(state,state.contracts[0],state.contracts[0].documents[1]);
  assert.ok((await PDFDocument.load(pdf)).getPageCount()>1);
  applyToProfile(state,state.contracts[0],actor,now);
  const saved=state.revisions.find(row=>row.kind==='schedules');assert.deepEqual(saved.terms.contractCore,core);assert.equal(saved.terms.tui.tiers[1].baseCents,doc.finance.terms.tui.tiers[1].baseCents);
});

test('new onboarding packages derive core hours and time zone on the server and retain shared service terms',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();
  const request=input(provider);
  request.documents[0].terms={notes:'Untrusted replacement service terms'};
  request.documents[1].terms={contractCore:{weeklyHours:999,timezone:'Pacific/Honolulu',routes:[]}};
  const invalid=structuredClone(request);invalid.documents[1].routeIds=['foreign-route'];
  assert.throws(()=>createContract(state,division,provider,invalid,actor,now,undefined,routeOptions),/no longer open/);
  assert.equal(state.contracts.length,0);
  const missing=structuredClone(request);delete missing.documents[1].routeIds;
  assert.throws(()=>createContract(state,division,provider,missing,actor,now,undefined,routeOptions),/Select 1/);
  const source=structuredClone(routeOptions),made=createContract(state,division,provider,request,actor,now,undefined,source);
  const core=made.documents[1].finance.terms.contractCore;
  assert.equal(core.weeklyHours,40);assert.equal(core.timezone,'America/Chicago');assert.equal(core.routes[0].route,'309');
  assert.equal(made.documents[1].finance.routeSelection.revisionId,'master-revision');
  assert.doesNotMatch(made.documents[0].finance.terms.notes,/Untrusted/);
  source.routes[0].start='10:00';source.timezone='America/New_York';
  assert.equal(core.routes[0].start,'08:00');assert.equal(core.timezone,'America/Chicago');
  applyToProfile(state,state.contracts[0],actor,now);
  assert.deepEqual(state.revisions.find(row=>row.kind==='schedules').terms.contractCore,core);
});

test('Division 13 keeps reviewed fields and offers only the two TUI forms without copying earlier PDFs', async () => {
  const fresh=await bundledTemplates(division,[]);
  assert.deepEqual(fresh.map(row=>row.financeId),['service-tui-2027','div13-provider']);
  const previous=fresh.map(({formHash,...row})=>({...row,file:'legacy',version:3}));
  previous[0].fields[0].label='Reviewed date';
  previous.push({...previous[0],family:'bundled-service-standard-2027',financeId:'service-standard-2027',tuiMode:'non_tui'});
  const added=await bundledTemplates(division,previous);
  const all=[...previous,...added];
  assert.equal(added[0].fields[0].label,'Reviewed date');
  assert.ok(added.every(row=>row.formHash && !row.file && row.version===4));
  assert.deepEqual(latestTemplates(all,division),added);
  assert.deepEqual(await bundledTemplates(division,all),[]);
  assert.equal(previous[0].file,'legacy');
});

test('wording edits are versioned, survive field reviews and never change prepared packages',async t=>{
  const {database,temp}=await setup(t);
  const state=await database.getContractingState();
  state.templates=await bundledTemplates(division,[]);
  const [original,schedule]=state.templates;
  const term=templateClauses(original).find(row=>row.text.startsWith('Term.'));
  const wording='Term. The provider will receive a renewal notice in writing.';
  const payload={expectedVersion:original.version,formHash:original.formHash,summary:'Renewal notices',changes:[{id:term.id,text:wording}]};
  const change=(input,preview=true)=>editTemplateWording(state,division,original.id,input,now,actor,preview);
  const prepare=(payee,template)=>createContract(state,division,payee,{...input(payee),
    documents:[{branch:'serviceagreement',templateId:template.id,terms:{}}]},actor,now);
  prepare(provider,original);
  assert.throws(()=>change({...payload,changes:[{id:'1-0',text:wording}]}),/editable clause/);
  assert.throws(()=>change({...payload,changes:[{id:term.id,text:'Lengthy wording '.repeat(160)}]}),/available space/);
  assert.throws(()=>change({...payload,changes:[{id:term.id,text:'Bad character \u{1F600}'}]}),/character/);
  const reviewed=change(payload);
  assert.equal(state.templates.length,2);
  assert.ok(reviewed.pages[0].runs.some(run=>run.text===wording));
  assert.throws(()=>change({...payload,reviewedHash:original.formHash},false),/Review the current/);
  const next=change({...payload,reviewedHash:reviewed.formHash},false);
  assert.throws(()=>change(payload),/newer version/);
  assert.throws(()=>prepare(owner,original),/template changed/);
  assert.equal(next.version,2);
  assert.equal(state.templates.at(-1).publication.actorId,actor.id);
  assert.deepEqual(next.fields,original.fields);
  assert.equal(templateClauses(original).find(row=>row.id===term.id).text,term.text);
  const fieldsVersion=reviewTemplate(state,division,next.id,{fields:next.fields},now,actor);
  prepare(owner,fieldsVersion);
  await database.updateContracting(data=>Object.assign(data,state));
  const reopened=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory:temp});
  const stored=await reopened.getContractingState();
  const [before,after]=stored.contracts;
  assert.deepEqual(documentForm(before,before.documents[0]).pages,digitalPages(original));
  assert.deepEqual(documentForm(after,after.documents[0]).pages,reviewed.pages);
  assert.equal(after.documents[0].templateVersion,3);
  assert.equal(latestTemplates(stored.templates,division).find(t=>t.branch==='schedulea').id,schedule.id);
  const pdf=await openPdf(await documentPdf(stored,after,after.documents[0]));
  try {
    const page=await pdf.getPage(1);
    const text=(await page.getTextContent()).items.map(item=>item.str).join('').replace(/\s+/g,'');
    assert.ok(text.includes(wording.replace(/\s+/g,'')));
  } finally { await pdf.loadingTask.destroy(); }
  after.documents[0].textEdits[0].runs[0].text='Changed';
  assert.throws(()=>documentForm(after,after.documents[0]),/unavailable/);
});

test('signed digital forms reopen from data alone and reject changes after countersigning', async t => {
  const {database,temp}=await setup(t);
  const templates=await bundledTemplates(division,[]);
  const payload={...input(provider),documents:templates.map(row=>({
    branch:row.branch,templateId:row.id,routeIds:['route-option'],terms:{},
  }))};
  const mark=signature();
  await database.updateContracting(async state=>{
    state.templates=templates;
    createContract(state,division,provider,payload,actor,now,undefined,routeOptions);
    const c=state.contracts[0];
    for (const party of ['contractor','countersigner']) {
      for (const doc of c.documents) {
        const placed=doc.fields.filter(f=>f.type==='initials'&&f.fillBy===party).slice(0,1).map(f=>f.id);
        await signDocument(state,c,doc.id,party,{
          name:party==='contractor'?provider.name:'Staff signer',title:'Owner',consent:true,placed,
          signature:mark,initials:mark,expectedVersion:c.version,
        },actor,now,{ip:'127.0.0.1',get:()=>''});
      }
    }
  });
  const reopened=await openProjectDatabase({uri:'demo://compass-finance',dataDirectory:temp});
  const state=await reopened.getContractingState(), c=state.contracts[0];
  assert.equal(c.status,'completed');
  assert.equal(c.profileSync.status,'applied');
  assert.ok(state.templates.every(t=>!t.file));
  const [agreement,schedule]=c.documents;
  assert.equal(documentForm(c,agreement).pages.at(-1).calendar.rows.length,29);
  const view=documentForm(c,schedule);
  assert.ok(view.fields.some(f=>f.type==='initials'&&f.image));
  assert.ok(view.fields.some(f=>f.text==='309'));
  assert.ok(view.terms.some(item=>item.text.includes('40 per week')));
  for (const doc of c.documents) {
    assert.ok(!doc.executedPdf&&!doc.file&&doc.signedDataHash);
    const bytes=await documentPdf(state,c,doc);
    assert.equal((await PDFDocument.load(bytes)).getPageCount(),doc.pageCount+2);
  }
  schedule.finance.terms.contractCore.weeklyHours++;
  await assert.rejects(documentPdf(state,c,schedule),/signed document data has changed/);
});

test('contract preparation loads the bundled templates and Division Needs for an empty template store', async t => {
  const { database } = await setup(t);
  await database.updateContracting(state => { state.templates.length = 0; });
  await database.seedStaff({ username: 'tester', password: 'test-password' });
  const routeReads = [];
  const server = createApp({ database, sessionSecret: 'contract-tests-secret-at-least-32-characters', now: () => now,
    divisionDirectory: { listDivisions: async () => [division] }, warehouse: { directory: async () => ({ payees: [owner], operators: [{...owner,roster:{linked:true,status:'APPROVED FOR SERVICE'}}] }),
      contractRoutes: async (...args) => { routeReads.push(args); return routeOptions; } } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'test-password', role: 'staff' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const url = `${origin}/api/staff/divisions/${division.id}/contracting/prepare?${new URLSearchParams({ payeeKey: owner.key })}`;
  const first = await fetch(url, { headers: { cookie } });
  assert.equal(first.status, 200);
  const prepared = await first.json();
  assert.deepEqual(prepared.contractRoutes, routeOptions);
  assert.equal(prepared.openRouteCount,1);
  assert.ok(prepared.templates.some(row => row.financeId === 'div13-provider' && row.status === 'ready'));
  assert.ok(prepared.templates.some(row => row.financeId === 'service-tui-2027' && row.status === 'ready'));
  assert.equal(prepared.templates.length,2);
  for (const row of prepared.templates) {
    const path=origin+'/api/staff/divisions/'+division.id+'/contracting/templates/'+row.id;
    assert.equal((await fetch(path+'/form')).status,401);
    const form=await (await fetch(path+'/form',{headers:{cookie}})).json();
    assert.equal(form.pages.length,row.pageCount);
    const bytes=await (await fetch(path+'/pdf',{headers:{cookie}})).arrayBuffer();
    assert.equal((await PDFDocument.load(bytes)).getPageCount(),row.pageCount);
  }
  const refreshed = await fetch(`${url}&refresh=true`, { headers: { cookie } });
  assert.equal(refreshed.status, 200);
  assert.deepEqual((await refreshed.json()).templates, prepared.templates);
  assert.deepEqual(routeReads, [[division.id, false], [division.id, true]]);
  const schedule=prepared.templates.find(row=>row.branch==='schedulea');
  const api=origin+'/api/staff/divisions/'+division.id+'/contracting/templates';
  const path=api+'/'+schedule.id;
  const {clauses}=await (await fetch(path+'/form',{headers:{cookie}})).json();
  const clause=clauses.find(row=>row.text.startsWith('The Core Rate'));
  const payload={formHash:schedule.formHash,expectedVersion:schedule.version,changes:[{id:clause.id,text:'Updated core rate language.'}]};
  const post=(suffix,body)=>fetch(path+suffix,{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const preview=await (await post('/wording/review',payload)).json();
  assert.notEqual(preview.formHash,schedule.formHash);
  const published=await post('/wording',{...payload,reviewedHash:preview.formHash});
  assert.equal(published.status,200);
  assert.equal((await post('/wording',{...payload,reviewedHash:preview.formHash})).status,409);
  const history=await (await fetch(api,{headers:{cookie}})).json();
  const current=history.templates.find(row=>row.branch==='schedulea');
  assert.equal(current.formHash,preview.formHash);
  assert.deepEqual(current.versions.map(row=>row.version),[2,1]);
  assert.ok(current.versions[0].by);
  assert.equal((await fetch(path+'/pdf',{headers:{cookie}})).status,200);
  assert.deepEqual((await (await fetch(api+'/'+current.id+'/form',{headers:{cookie}})).json()).pages,preview.pages);
  assert.equal((await database.getContractingState()).contracts.length, 0);
});

test('completed contract sync refuses intervening profile updates and never backdates the new version',async(t)=>{
  const {database}=await setup(t);const state=await database.getContractingState();const c=createContract(state,division,owner,input(),actor,now);const stored=state.contracts[0];
  const terms=stored.documents[1].finance.terms;
  state.revisions.push(createCalculationRevision({library:state.library,revisions:[],division,documentId:engine.id,input:{providerId:null,operatorId:owner.id,expectedRevisionId:null,effectiveFrom:'2026-12-04',reason:'Another profile edit',terms},actor,now}));
  applyToProfile(state,stored,actor,now);assert.equal(stored.profileSync.status,'needs_review');assert.equal(state.revisions.length,1);
  state.revisions=[];applyToProfile(state,stored,actor,new Date('2026-12-06T17:00:00Z'));assert.equal(stored.profileSync.effectiveFrom,'2026-12-06');assert.equal(stored.effectiveDate,c.effectiveDate);
  const count=state.revisions.length;applyToProfile(state,stored,actor,now);assert.equal(state.revisions.length,count);
});

test('new service agreements coexist with shared defaults and remain scoped to the selected division',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();const agreement=createAgreement({library:state.library,division,input:{name:'Custom agreement',tuiMode:'non_tui',effectiveFrom:'2026-12-04'},actor,now});state.library.agreements.push(agreement);
  const view=calculationEngineView(state.library,division,{on:'2026-12-04'});assert.ok(view.agreements.some((row)=>row.id===agreement.id));assert.equal(view.schedules.find((row)=>row.id===engine.id).agreementId,'service-standard-2027');
  assert.equal(calculationEngineView(state.library,{...division,code:'DIV_9'},{on:'2026-12-04'}).agreements.some((row)=>row.id===agreement.id),false);
  state.templates[1].financeId=agreement.id;const c=createContract(state,division,owner,input(),actor,now);applyToProfile(state,state.contracts[0],actor,now);
  const selected=calculationEngineView(state.library,division,{revisions:state.revisions,on:'2026-12-04',operatorId:owner.id});assert.equal(selected.schedules.find((row)=>row.id===engine.id).agreementId,agreement.id);assert.equal(contractStatus(state.library,state.revisions,division,owner,'2026-12-04').code,'configured');assert.equal(c.documents.length,2);
});

test('built-in template review validates fields and keeps prior versions',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();
  const reviewed=reviewTemplate(state,division,'template-1',{fields},now);assert.equal(reviewed.version,2);assert.equal(reviewed.status,'ready');
  assert.throws(()=>reviewTemplate(state,division,'template-1',{fields},now),/newer version/);
  assert.throws(()=>reviewTemplate(state,division,reviewed.id,{fields:[{...fields[0],key:'__proto__.x'}]},now),/safe field/);
  const badFields=fields.map((row)=>({...row,x:2}));assert.throws(()=>reviewTemplate(state,division,reviewed.id,{fields:badFields},now),/inside/);
});

test('replacing or reviewing a shared template keeps other divisions on their own available version',async(t)=>{
  const {database}=await setup(t),state=await database.getContractingState();state.templates[1].divisionCodes=[];
  const replacement=reviewTemplate(state,division,'template-1',{fields},now);
  assert.equal(latestTemplates(state.templates,division).find((row)=>row.branch==='serviceagreement').id,replacement.id);
  const other={...division,id:id(9),code:'DIV_9'};
  assert.equal(latestTemplates(state.templates,other).find((row)=>row.branch==='serviceagreement').id,'template-1');
  const second=reviewTemplate(state,other,'template-1',{fields},now);
  assert.equal(second.version,3);assert.equal(latestTemplates(state.templates,division).find((row)=>row.branch==='serviceagreement').id,replacement.id);
});
