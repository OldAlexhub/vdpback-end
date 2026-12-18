import test from 'node:test';
import assert from 'node:assert/strict';
import { routeClosureEarnings } from '../domain/route-closure-earnings.js';

const period = {from:'2026-11-23',to:'2026-11-29'};
const schedule = {id:'div13-provider',rules:{model:'distance',baseMiles:5,flatMiles:8},rates:[
  {role:'core',unit:'trip',amountCents:1600},{role:'middle_band',unit:'trip',amountCents:2000},
  {role:'excess_mile',unit:'mile',amountCents:190},
]};
const service = (date,completedTrips,extra={}) => ({date,completedTrips,route:'301',routeId:'r',providerId:'p',
  dutyId:date,operatorId:'operator',source:'pivit',...extra});
const closure = (date,extra={}) => ({...service(date,0),kind:'closures',label:'Early Route Closure',...extra});
const batch = (serviceDate,miles) => ({serviceDate,publishedAt:serviceDate,publishedLedgerRows:[
  {operator:'operator',provider:'p',runCutDay:serviceDate,tripRecords:miles.map((googleCalculatedMileage,i)=>({
    tripStatus:'performed',sourceTripId:String(i+1),googleCalculatedMileage,
  }))},
]});
const compare = (facts,events,extra={}) => routeClosureEarnings({history:{facts,events},providerId:'p',period,
  scheduleOn:()=>schedule,loadInputs:async()=>({pivitDays:[]}),...extra});

test('compares only this provider and route, counts one closure per day and subtracts the trips already earned',async()=>{
  const a='2026-11-16',b='2026-11-18',c='2026-11-24';
  const seen=[];
  const result=await compare([service(a,2),service(b,2),service(c,1),service(b,20,{providerId:'other'}),
    service(b,3,{routeId:'other'}),service('2026-11-25',18),service('2026-10-01',11)],
    [closure(c),closure(c,{operatorId:'replacement'}),closure(a,{providerId:'other'})],{
      loadInputs:async range=>{seen.push(range);return {pivitDays:[batch(a,[4,10]),batch(b,[6,5]),batch(c,[3])]};},
    });
  assert.equal(seen.length,1);
  assert.equal(result.rows.length,1);
  assert.equal(result.rows[0].sampleDays,2);
  assert.equal(result.rows[0].averageCents,(1600+2380+2000+1600)/2);
  assert.equal(result.rows[0].earnedCents,1600);
  assert.equal(result.averageAdditionalCents,2190);
  assert.equal(result.additionalCents,2190);
});

test('uses rates on the closure date, excludes prior closures, floors at zero and leaves unpriced days out',async()=>{
  const dates=['2026-11-22','2026-11-23','2026-11-24','2026-11-25','2026-11-26'];
  const result=await compare(dates.map((date,i)=>service(date,[4,0,8,null,2][i])),dates.slice(1).map(date=>closure(date)),{
    scheduleOn:date=>date===dates[4]?null:{id:'scheduled',rules:{model:'trip'},rates:[
      {role:'core',unit:'trip',amountCents:date===dates[1]?1500:1700}]},
    loadInputs:async()=>assert.fail('Trip rates do not require mileage reads'),
  });
  assert.deepEqual(result.rows.map(row=>row.additionalCents),[null,null,0,6000]);
  assert.deepEqual(result.rows.map(row=>row.averageCents),[null,6800,6800,6000]);
  assert.equal(result.priced,2);
  assert.equal(result.averageAdditionalCents,3000);
});

test('missing mileage, inactive days and unknown routes cannot create a dollar estimate',async()=>{
  const a='2026-11-21',b='2026-11-24';
  const result=await compare([service(a,1),service('2026-11-22',0),service(b,0)],
    [closure(b),closure(b,{route:'Unreported route',routeId:null,dutyId:'other'})],
    {loadInputs:async()=>({pivitDays:[batch(a,[null])]})});
  assert.equal(result.priced,0);
  assert.equal(result.additionalCents,null);
  assert.equal(result.rows[0].earnedCents,0);
  assert.ok(result.rows.every(row=>row.reason && row.averageCents===null));
});
