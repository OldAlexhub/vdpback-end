import test from 'node:test';
import assert from 'node:assert/strict';
import { compassHistory } from './fixtures/compass-hours.js';
import { routeClosureEarnings } from '../domain/route-closure-earnings.js';
import { providerRouteExceptions } from '../domain/provider-route-exceptions.js';

const date = '2026-11-23', next = '2026-11-24';
const schedule = {id:'div13-provider',scope:'provider',providerId:'p',tuiMode:'tui',
  contractCore:{timezone:'UTC',weeklyHours:20,routes:[{route:'301',days:['MON','TUE'],start:'06:00',end:'16:00'}]},
  tui:{enabled:true,method:'distance_bands',tiers:[
    {minPercent:90,baseCents:1800,middleCents:2200,mileCents:195},
    {minPercent:98,baseCents:1900,middleCents:2400,mileCents:200}]},
  rules:{model:'distance',baseMiles:5,flatMiles:8},rates:[
    {role:'core',unit:'trip',amountCents:1600},{role:'middle_band',unit:'trip',amountCents:2000},
    {role:'excess_mile',unit:'mile',amountCents:190},
  ]};
const service = (route,providerId,miles,day=date,end='14:00') => ({
  id:route+day,date:day,completedTrips:miles.length,route,routeId:'r'+route,providerId,
  dutyId:route+day,operatorId:'op'+route,source:'pivit',miles,
  attendance:{actualStartAt:day+'T06:00:00Z',actualEndAt:day+'T'+end+':00Z',serviceHoursBasis:'pivit_pullout_pullin'},
});
const closed = fact => ({...fact,kind:'closures',label:'Early Route Closure'});
const a = service('301','p',[3]), b = service('301','p',[6],next);
const peers = [service('401','other',[3,4]),service('402','another',[6,10,3,4])];
async function compare(facts,events=[closed(a)],overrides={}) {
  const history = {facts,events,operators:[],providers:[{id:'p',name:'Provider'}],vehicles:[],
    division:{_id:'d',code:'DIV_13',timezone:'UTC'}};
  const inputs = {...compassHistory(20,{providerId:'p',timezone:'UTC',days:['MON','TUE']}),scheduledDays:facts.map(row => ({_id:row.dutyId,date:row.date,division:'d',operator:row.operatorId,
    route:row.routeId,startTime:'06:00',endTime:'16:00'})),
    pivitDays:[date,next].map(serviceDate=>({serviceDate,publishedAt:serviceDate,
      publishedLedgerRows:facts.filter(f=>f.date===serviceDate).map(row=>({operator:row.operatorId,provider:row.providerId,
        runCutDay:row.dutyId,tripRecords:row.miles.map((googleCalculatedMileage,i)=>({
          tripStatus:'performed',sourceTripId:row.dutyId+i,googleCalculatedMileage,
        }))}))}))};
  const options = {terms:[{from:'2026-11-16',through:'2026-11-29',schedule}]};
  return routeClosureEarnings({history,providerId:'p',period:{from:date,to:next},
    optionsForCycle:()=>options,loadInputs:async()=>inputs,...overrides});
}

test('same-date average, remaining trips, full-week TUI and earned trip repricing use provider terms', async()=>{
  const result = await compare([a,b,...peers,service('403','other',[4],next),service('404','other',[2],date)],
    [closed(a),closed(a),closed(service('404','other',[2]))],{period:{from:date,to:date}});
  const week = result.weeks[0], row = week.rows[0];
  assert.equal(week.rows.length,1);
  assert.equal(row.sampleRoutes,2);
  assert.equal(row.averageTrips,3);
  assert.equal(row.extraTrips,2);
  assert.equal(week.attainment,.8);
  assert.equal(week.projected,.9);
  assert.equal(week.tierGainCents,400);
  assert.equal(row.additionalCents,Math.round((1800*4+2200+2590)*2/6));
  assert.equal(result.additionalCents,row.additionalCents+400);
  assert.doesNotMatch(JSON.stringify(result),/other|401|op301/);
});

test('two closed days move the week up two tiers together with one increase on performed trips',async()=>{
  const result = await compare([a,b,...peers,service('401','other',[1,2],next),service('402','another',[1,2],next)],[closed(a),closed(b)]);
  const [week] = result.weeks;
  assert.deepEqual(week.rows.map(r=>r.projected),[.9,.9]);
  assert.equal(week.projected,1);
  assert.equal(week.tierGainCents,700);
  assert.equal(result.priced,2);
  assert.equal(result.additionalCents,700+1900+Math.round((1900*4+2400+2800)/3));
});

test('holiday-adjusted target keeps worked hours and never invents more than 100% TUI',async()=>{
  const result = await compare([a,b,...peers],undefined,{optionsForCycle:()=>({
    terms:[{from:'2026-11-16',through:'2026-11-29',schedule}],statementHoursCorrections:[{weekFrom:date,hours:24}],
    holidayCalculation:{dates:[next]}})});
  const [week] = result.weeks;
  assert.equal(week.target,12);
  assert.equal(week.attainment,1);
  assert.equal(week.projected,1);
  assert.equal(week.tierGainCents,0);
});

test('missing evidence stays unknown and comparison never falls back to a prior date or one other route',async()=>{
  for (const facts of [[a,b],[a,b,peers[0]],[a,b,peers[0],service('402','other',[null])],
    [{...a,attendance:{}},b,...peers]]) {
    const result = await compare(facts);
    assert.equal(result.additionalCents,null);
    assert.ok(result.weeks[0].rows[0].reason);
  }
});

test('provider standards resolve independent overrides, paid breaks and resets on exact assignment days',()=>{
  const data = {facts:[a,a,b,...peers],scheduledDuties:[{...a,date:'2026-11-25'}]};
  const rules = [{route:a.routeId,effectiveDate:date,breakMinutes:0,paidBreakMinutes:30,revenueRatio:.95},
    {route:a.routeId,effectiveDate:next,breakMinutes:null},
    {route:a.routeId,effectiveDate:'2026-11-25',revenueRatio:null},
    {route:peers[0].routeId,effectiveDate:date,breakMinutes:60}];
  const result = providerRouteExceptions(data,'p',{from:date,to:'2026-11-25'},rules);
  assert.deepEqual(result,[{route:'301',field:'revenueRatio',value:.95,effectiveFrom:date,dates:[date,next]},
    {route:'301',field:'breakMinutes',value:0,paidMinutes:30,effectiveFrom:date,dates:[date]}]);
  assert.deepEqual(providerRouteExceptions(data,'p',{from:'2026-11-25',to:'2026-11-25'},rules),[]);
});

test('open routes with incomplete mileage count for volume, never for distance pricing',async()=>{
  const result = await compare([a,b,...peers,service('403','third',[null,null,null,null,null,null])]);
  const [row] = result.weeks[0].rows;
  assert.deepEqual([row.averageTrips,row.sampleRoutes,row.mileageRoutes],[4,3,2]);
  assert.equal(row.additionalCents,Math.round((1800*4+2200+2590)/2));
});

test('a closed route cannot recover a late start, a break, or time spent covering another duty',async()=>{
  const late = {...a,attendance:{...a.attendance,actualStartAt:date+'T07:00:00Z',
    breaks:[{startAt:date+'T10:00:00Z',endAt:date+'T10:30:00Z'}]}};
  const cover = {...service('999','p',[3]),operatorId:a.operatorId,attendance:{...a.attendance,isExtra:true,
    actualStartAt:date+'T14:00:00Z',actualEndAt:date+'T15:00:00Z'}};
  const [week] = (await compare([late,cover,b,...peers])).weeks;
  assert.equal(week.attainment,14.5/20);
  assert.equal(week.rows[0].additionalHours,1);
  assert.equal(week.projected,15.5/20);
  assert.equal(week.tierGainCents,0);
});

test('existing trips above average stay intact and a division fallback cannot price provider work',async()=>{
  const many = service('301','p',[3,4,3,4]);
  const result = await compare([many,b,...peers]);
  assert.equal(result.weeks[0].rows[0].additionalCents,0);
  assert.equal(result.additionalCents,1000);
  const missing = await compare([a,b,...peers],undefined,{optionsForCycle:()=>({
    terms:[{from:'2026-11-16',through:'2026-11-29',schedule:{...schedule,scope:'division'}}]})});
  assert.equal(missing.additionalCents,null);
  assert.equal(missing.weeks[0].rows[0].reason,'Provider Schedule A rates unavailable');
});

test('closing outside an incentive day can change trip earnings but never projected weekly TUI',async()=>{
  const offDay = {...schedule,contractCore:{...schedule.contractCore,routes:[{...schedule.contractCore.routes[0],days:['TUE']}]}};
  const result = await compare([a,b,...peers],undefined,{optionsForCycle:()=>({
    terms:[{from:'2026-11-16',through:'2026-11-29',schedule:offDay}]})});
  const [week] = result.weeks;
  assert.equal(week.attainment,.4);
  assert.equal(week.projected,.4);
  assert.equal(week.rows[0].outsideIncentive,true);
  assert.equal(week.rows[0].additionalHours,0);
  assert.equal(week.tierGainCents,0);
  assert.ok(result.additionalCents>0);
});
