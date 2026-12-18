import { generatePayCycles } from './pay-cycles.js';
import { plusDays } from './statement-inputs.js';
import { createMileageReader } from './trip-mileage.js';
import { distanceCoreFare, multiplyCents, rateFor } from './statement-calculation.js';
import { engineFields } from './engine-rules.js';

const lookbackDays = 28;
const total = values => {
  const sum = values.reduce((a,b) => a + b, 0);
  return values.every(Number.isSafeInteger) && Number.isSafeInteger(sum) ? sum : null;
};

function pricing(schedule) {
  if (!schedule) return null;
  const { rules } = engineFields(schedule);
  const rate = rateFor(schedule, 'core', 'trip');
  if (rate === null || rate < 0) return null;
  if (rules.model === 'trip') return { price: day => multiplyCents(rate, day.count) };
  const middle = rateFor(schedule, 'middle_band', 'trip'), mile = rateFor(schedule, 'excess_mile', 'mile');
  if (rules.model !== 'distance' || middle === null || middle < rate || mile === null || mile < 0) return null;
  return { mileage: true, price: day => day.count === 0 ? 0 : day.miles
    ? total(day.miles.map(miles => distanceCoreFare(rules,rate,middle,mile,miles))) : null };
}

// Use the same dated, published trip ledger as Financials. Missing mileage or a
// repeated trip across duties invalidates that route-day, never just one fare.
function tripMiles(facts, read) {
  const seen = new Set(), miles = [];
  for (const fact of facts) {
    const { trips } = read(fact);
    if (trips.length !== fact.completedTrips) return null;
    for (const trip of trips) {
      if (!trip.id || seen.has(trip.id) || !Number.isFinite(trip.miles)) return null;
      seen.add(trip.id);
      miles.push(trip.miles);
    }
  }
  return miles;
}

export async function routeClosureEarnings({ history, providerId, period, scheduleOn, loadInputs }) {
  const from = plusDays(period.from, -lookbackDays);
  const inScope = row => row.providerId === providerId && row.date >= from && row.date <= period.to;
  const routes = new Map(), duties = new Map();
  for (const fact of history.facts.filter(inScope)) {
    if (!fact.routeId) continue;
    if (!routes.has(fact.routeId)) routes.set(fact.routeId,new Map());
    const days = routes.get(fact.routeId);
    if (!days.has(fact.date)) days.set(fact.date,{date:fact.date,facts:[]});
    days.get(fact.date).facts.push(fact);
    if (fact.dutyId) {
      const key = fact.date + ':' + fact.dutyId;
      if (!duties.has(key)) duties.set(key,new Set());
      duties.get(key).add(fact.routeId);
    }
  }
  const closures = new Map();
  for (const event of history.events.filter(inScope)) {
    if (event.kind !== 'closures') continue;
    const ids = event.dutyId && duties.get(event.date + ':' + event.dutyId);
    const routeId = event.routeId || (ids?.size === 1 ? [...ids][0] : null);
    const days = routes.get(routeId), day = days?.get(event.date);
    if (day) day.closed = true;
    if (event.date < period.from) continue;
    const key = JSON.stringify([event.date,routeId || event.dutyId || event.id]);
    if (!closures.has(key)) closures.set(key,{event,day,days,labels:new Set()});
    closures.get(key).labels.add(event.label);
  }

  // Only request the existing cycle feeds needed by actual closure comparisons.
  const needed = new Set();
  for (const group of closures.values()) {
    const {day,days} = group;
    if (!day) continue;
    group.rates = pricing(scheduleOn(day.date));
    const first = plusDays(day.date, -lookbackDays);
    group.samples = [...days.values()].filter(row => !row.closed && row.date >= first && row.date < day.date);
    for (const row of [day,...group.samples]) {
      row.count = total(row.facts.map(f => f.provisional ? null : f.completedTrips));
      if (group.rates?.mileage && row.count > 0) needed.add(row);
    }
  }
  const cycles = new Map(), years = new Map();
  for (const day of needed) {
    const year = Number(day.date.slice(0,4));
    if (!years.has(year)) years.set(year,generatePayCycles(year));
    const cycle = years.get(year).find(c => c.startDate <= day.date && day.date <= c.endDate);
    if (!cycle) continue;
    if (!cycles.has(cycle.id)) cycles.set(cycle.id,{cycle,days:[]});
    cycles.get(cycle.id).days.push(day);
  }
  for (const {cycle,days} of cycles.values()) {
    const inputs = await loadInputs({from:cycle.startDate,to:cycle.endDate});
    const read = createMileageReader(inputs,history);
    for (const day of days) day.miles = tripMiles(day.facts,read);
  }
  const rows = [...closures.values()].map(({event,labels,day,rates,samples}) => {
    const row = {date:event.date,route:event.route || day?.facts[0].route || 'Unreported',label:[...labels].join(' / '),
      sampleDays:0,averageCents:null,earnedCents:null,additionalCents:null};
    if (!day) return {...row,reason:'Route could not be verified'};
    if (!rates) return {...row,reason:'No applicable provider trip rate'};
    if (day.count !== null) row.earnedCents = rates.price(day);
    const amounts = samples.filter(s => s.count > 0).map(rates.price).filter(Number.isSafeInteger);
    row.sampleDays = amounts.length;
    const sum = total(amounts);
    if (!amounts.length || sum === null) return {...row,reason:'No comparable days with complete trips'};
    row.averageCents = Math.round(sum / amounts.length);
    if (row.earnedCents === null) return {...row,reason:'Incomplete trips or mileage on the closure date'};
    row.additionalCents = Math.max(0,row.averageCents - row.earnedCents);
    return row;
  }).sort((a,b) => b.date.localeCompare(a.date) || a.route.localeCompare(b.route,'en',{numeric:true}));
  const priced = rows.filter(row => row.additionalCents !== null);
  const additionalCents = priced.length ? total(priced.map(row => row.additionalCents)) : null;
  return {rows,lookbackDays,priced:priced.length,additionalCents,
    averageAdditionalCents:additionalCents === null ? null : Math.round(additionalCents / priced.length)};
}
