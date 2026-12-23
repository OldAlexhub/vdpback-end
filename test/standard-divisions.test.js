import test from 'node:test';
import assert from 'node:assert/strict';
import { bundledTemplates, createContract, latestTemplates, templatePdf } from '../contracting/workflow.js';
import { digitalPages } from '../contracting/digitalForms.js';
import { initialCalculationLibrary, calculationEngineView, readCalculationDocument } from '../domain/calculation-engine.js';
import { providerStatementData, statementTerms } from '../domain/provider-statements.js';
import { documentTerms } from '../domain/calculation-revisions.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { statementReadiness } from '../domain/statement-readiness.js';
import { statementPerformance } from '../domain/statement-activity.js';
import { providerFinancialReport } from '../domain/provider-financials.js';
import { WORKSPACE_DIVISION_CODES, scopedDivisionDirectory, divisionFeedFilter } from '../domain/workspace-scope.js';
import sources from '../contracting/bundled-documents.json' with {type:'json'};

const library = initialCalculationLibrary();
const expected = {
  DIV_3: ['div3-provider','div3-owner-operator'], DIV_3GL: ['div3-provider','div3-owner-operator'],
  DIV_5: ['div5-final','div5-supplied'], DIV_7: ['div7-provider','div7-extended'],
  DIV_10: ['div10-day','div10-night'],
};
const division = code => ({id:code,code,serviceType:'standard'});
const cycle = {startDate:'2026-11-16',endDate:'2026-11-29'};
const payee = {id:'012345678901234567890123',type:'provider',name:'Transit'};

test('only enabled services enter the workspace and sync, excluding Division 8, Division 11 and Uber', async () => {
  const enabled = [...Object.keys(expected),'DIV_6','DIV_13'];
  const rows = [...enabled,'DIV_8','DIV_11','DIV_2','DIV_3U','DIV_10U','DIV_12','DIV_14','DIV_99'].map(division);
  rows.push({...division('DIV_10'),serviceType:'uber'});
  const directory = scopedDivisionDirectory({listDivisions:async()=>rows}, WORKSPACE_DIVISION_CODES);
  const available = await directory.listDivisions();
  assert.deepEqual(available.map(row=>row.code),enabled);
  assert.deepEqual([...WORKSPACE_DIVISION_CODES].sort(), enabled.sort());
  const sync = divisionFeedFilter(available);
  for (const code of ['DIV_8','DIV_11']) {
    const div = division(code);
    assert.equal(library.schedules.some(row => row.divisionCodes.includes(code)), false);
    assert.deepEqual(await bundledTemplates(div, []), []);
    const legacy = { ...library.schedules[0], divisionCodes: [code] };
    const stored = { ...library, schedules: [legacy] };
    assert.deepEqual(calculationEngineView(stored, div).schedules, []);
    assert.deepEqual(statementTerms(stored, [], div, cycle, legacy.id, payee.id), []);
    assert.deepEqual(latestTemplates([legacy], div), []);
    assert.equal(sync({divisionId:code}),false);
    assert.equal(sync([{divisionCode:code}]),false);
    assert.equal(sync({filter:{division:code}}),false);
  }
});

test('SignNow editions are digital, division scoped, repeatable and paired with the correct master', async () => {
  const all = [];
  for (const [code, ids] of Object.entries(expected)) {
    const div = division(code);
    const documents = await bundledTemplates(div,all);
    all.push(...documents);
    assert.deepEqual(await bundledTemplates(div,all),[]);
    const master = code === 'DIV_5' ? 'service-standard-2027' : 'service-tui-2027';
    assert.deepEqual(documents.map(row=>row.financeId),[master,...ids]);
    assert.deepEqual(latestTemplates(all,div),documents);
    assert.deepEqual(calculationEngineView(library,div).schedules.map(row=>[row.id,row.agreementId]),ids.map(id=>[id,master]));
    for (const row of documents) {
      assert.equal(row.sha256,sources.find(item=>item.financeId===row.financeId).sha256);
      assert.equal(row.status,'ready');
      assert.equal(row.file,undefined);
      assert.equal(digitalPages(row).length,row.pageCount);
      assert.ok(row.fields.some(field=>field.type==='signature' && field.fillBy==='contractor'));
      assert.ok((await templatePdf(row)).length>1000);
    }
  }
  assert.deepEqual(latestTemplates(all,division('DIV_3U')),[]);
  assert.ok(await readCalculationDocument(library,division('DIV_5'),'fuel-policy'));
  assert.equal(await readCalculationDocument(library,division('DIV_3U'),'fuel-policy'),null);
});

test('unassigned service is visible without pricing or accounting authority, even for a sole or explicitly requested template', () => {
  for (const [code, ids] of Object.entries(expected)) {
    const div = division(code);
    const terms = statementTerms(library,[],div,cycle,ids[0],payee.id);
    assert.deepEqual(terms,[]);
    assert.deepEqual(statementTerms(library,[],div,cycle,'',null,payee.id),[]);
    const snapshot = {division:{...div,type:'standard'},period:{from:cycle.startDate,to:cycle.endDate},
      providers:[payee],operators:[{id:'op',name:'Driver',providerId:payee.id}],events:[],
      facts:[{date:cycle.startDate,id:'duty',providerId:payee.id,operatorId:'op',completedTrips:3,revenueHours:4,serviceHours:5,otp:{numerator:2,denominator:3}}]};
    const data = providerStatementData(snapshot,payee.id,{status:'available',operators:[]},payee);
    const report = {...calculateStatement(data,snapshot,null,terms),terms,division:div};
    assert.equal(statementPerformance(report).performance.completedTrips,3);
    assert.equal(report.calculation.estimatedCoreCents,null);
    assert.equal(statementReadiness(report).ready,false);
    assert.ok(report.calculation.gaps.some(row=>row.code==='schedule_selection'));
    const financial = providerFinancialReport(report,null,payee.id,cycle.endDate);
    assert.equal(financial.incomeCents,null);
    assert.equal(financial.subtotalCents,null);
    const service = financial.rows.filter(row=>row.kind==='summary');
    assert.equal(service.length,1);
    assert.equal(service[0].basis,'Schedule A pending');
    assert.equal(service[0].hours,4);
    assert.equal(service[0].trips,3);
  }
});

test('DART program hours stay separate on each digital signing package',async()=>{
  for(const code of ['DIV_3','DIV_3GL']) {
    const div=division(code), templates=await bundledTemplates(div,[]);
    const state={library,templates,contracts:[],revisions:[]};
    const route={id:'route',route:'001',start:'08:00',end:'16:00',days:['MON'],weeklyMinutes:480};
    const selected={branch:'schedulea',templateId:templates[1].id,values:{f1:5,f2:4},routeIds:[route.id]};
    const input={effectiveDate:'2026-12-28',contractor:{company:payee.name,signerName:'Sam'},documents:[selected]};
    const args=[state,div,payee,input,{id:'staff'},new Date('2026-12-22T12:00:00Z'),null,
      {applicable:true,timezone:'America/Chicago',routes:[route]}];
    selected.amounts=['34.00','50.00','6.80'];
    assert.throws(()=>createContract(...args),/printed Schedule A/);
    delete selected.amounts;
    const doc=createContract(...args).documents[0];
    assert.equal(doc.values.f1,code==='DIV_3GL'?8:5);
    assert.equal(doc.values.f2,code==='DIV_3'?8:4);
    assert.equal(doc.finance.terms.contractCore.weeklyHours,8);
    assert.deepEqual(state.revisions,[]);
  }
});

test('a later assigned rate prices only matching dates and leaves earlier service pending', () => {
  const div = division('DIV_7');
  const schedule = library.schedules.find(row=>row.id==='div7-provider');
  const assigned = {id:'assigned',kind:'schedules',documentId:schedule.id,divisionId:div.id,providerId:payee.id,
    effectiveFrom:'2026-11-17',terms:documentTerms(schedule,'schedules')};
  assigned.terms.rates.find(row=>row.role==='core').amountCents=2711;
  const terms = statementTerms(library,[assigned],div,cycle,'',payee.id);
  assert.equal(terms[0].from,'2026-11-17');
  assert.deepEqual(statementTerms(library,[assigned],div,cycle,'',null,payee.id),[]);
  const snapshot = {division:{...div,type:'standard'},period:{from:cycle.startDate,to:cycle.endDate},
    providers:[payee],operators:[{id:'op',name:'Driver',providerId:payee.id}],events:[],
    facts:[cycle.startDate,'2026-11-17'].map(date=>({date,id:date,providerId:payee.id,operatorId:'op',
      completedTrips:3,revenueHours:4,serviceHours:5,otp:{numerator:2,denominator:3}}))};
  const data=providerStatementData(snapshot,payee.id,{status:'available',operators:[]},payee);
  const statement={...calculateStatement(data,snapshot,null,terms),division:div,terms};
  assert.equal(statement.calculation.estimatedCoreCents,10844);
  assert.equal(statementReadiness(statement).ready,false);
  const financial=providerFinancialReport(statement,null,payee.id,cycle.endDate);
  assert.equal(financial.completedTrips,6);
  assert.equal(financial.incomeCents,10844);
  assert.equal(financial.subtotalCents,null);
  assert.equal(financial.rows.find(row=>row.date===cycle.startDate && row.kind==='summary').amountCents,null);
});
