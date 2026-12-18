import { generatePayCycles } from './pay-cycles.js';
import { providerStatementData } from './provider-statements.js';
import { createMileageReader } from './trip-mileage.js';
import { engineFields } from './engine-rules.js';
import { tuiActive } from './tui-settings.js';
import { hasReportedService } from './statement-activity.js';
import { buildTuiRows, potentialDutyTui, summarizeTui, tuiAttainment } from './tui-hours.js';
import { calculateStatement, statementTuiFacts, distanceCoreFare, rateFor, attainedDistanceTier, tierTripCents } from './statement-calculation.js';

const total = values => {
  const sum = values.reduce((a,b) => a + b, 0);
  return values.every(Number.isSafeInteger) && Number.isSafeInteger(sum) ? sum : null;
};
const count = facts => total(facts.map(f => f.provisional || f.completedTrips < 0 ? null : f.completedTrips));
const within = ({from,to}) => row => row.date >= from && row.date <= to;

function pricing(schedule, providerId) {
  if (schedule?.scope !== 'provider' || schedule.providerId !== providerId || !tuiActive(schedule)) return null;
  const fields = engineFields(schedule), { rules, tui } = fields;
  if (rules.model !== 'distance' || tui.method !== 'distance_bands') return null;
  const rate = rateFor(schedule, 'core', 'trip'), middle = rateFor(schedule, 'middle_band', 'trip');
  const perMile = rateFor(schedule, 'excess_mile', 'mile');
  if (rate === null || rate < 0 || middle === null || middle < rate || perMile === null || perMile < 0) return null;
  const tier = attainment => attainedDistanceTier(fields, attainment);
  return { tier, price(miles, attainment) {
    if (!Number.isFinite(miles)) return null;
    const core = distanceCoreFare(rules,rate,middle,perMile,miles), band = tier(attainment);
    const earned = band ? tierTripCents(rules,band,miles) : core;
    return Number.isSafeInteger(earned) && core !== null && earned >= core ? earned : null;
  }};
}

// Group by canonical route and service date across the division. Only aggregate
// volume and the price under this provider's terms leave the comparison.
function closureDays(history, providerId, period) {
  const days = new Map(), duties = new Map(), groups = new Map();
  for (const fact of history.facts.filter(within(period))) {
    if (!fact.routeId) continue;
    if (!days.has(fact.date)) days.set(fact.date, new Map());
    const routes = days.get(fact.date);
    if (!routes.has(fact.routeId)) routes.set(fact.routeId, {facts:[]});
    routes.get(fact.routeId).facts.push(fact);
    if (fact.dutyId) {
      const key = fact.date + ':' + fact.dutyId;
      if (!duties.has(key)) duties.set(key,new Set());
      duties.get(key).add(fact.routeId);
    }
  }
  for (const event of history.events.filter(within(period))) {
    if (event.kind !== 'closures') continue;
    const ids = duties.get(event.date + ':' + event.dutyId);
    const routeId = event.routeId || (ids?.size === 1 ? [...ids][0] : null);
    const routes = days.get(event.date), day = routes?.get(routeId);
    if (day) day.closed = true;
    if (event.providerId !== providerId) continue;
    const key = JSON.stringify([event.date,routeId || event.dutyId || event.id]);
    if (!groups.has(key)) groups.set(key, {event, routes, facts: day?.facts.filter(f => f.providerId === providerId) || [],
      labels:new Set(), duties:new Set()});
    const group = groups.get(key);
    group.labels.add(event.label);
    if (event.dutyId) group.duties.add(event.dutyId);
  }
  return [...groups.values()];
}

function comparison(routes, read, providerId) {
  const sample = [...routes.values()].filter(({closed,facts}) => !closed && facts.some(hasReportedService)
    && facts.every(f => f.providerId && !f.assignmentOverridden && f.routeType !== 'standby'
      && !f.attendance?.isExtra && !['off','removed','retired'].includes(f.attendance?.status)) && count(facts) !== null);
  // Avoid exposing the trip count of a single outside route by subtraction.
  const outside = sample.filter(row => row.facts.some(f => f.providerId !== providerId));
  if (!sample.length || outside.length === 1) return null;
  const facts = sample.flatMap(row => row.facts);
  const result = { size:sample.length, average:count(facts) / sample.length, miles:null, mileageRoutes:0 };
  // Spare and incomplete Pivit uploads still contribute reported counts.
  // Use only complete route ledgers for the distance distribution.
  const seen = new Set(), verified = [];
  for (const route of sample) {
    const miles = [];
    let complete = true;
    for (const fact of route.facts) {
      if (!fact.completedTrips) continue;
      const { trips } = read(fact);
      if (trips.length !== fact.completedTrips) complete = false;
      for (const trip of trips) {
        if (seen.has(trip.id)) return result;
        if (!trip.id || !Number.isFinite(trip.miles)) complete = false;
        else { seen.add(trip.id); miles.push(trip.miles); }
      }
    }
    if (complete && miles.length) verified.push({ route, miles });
  }
  const external = verified.filter(item => item.route.facts.some(f => f.providerId !== providerId));
  if (external.length === 1) return result;
  result.mileageRoutes = verified.length;
  result.miles = verified.flatMap(item => item.miles);
  return result;
}

// Reprice the week's performed trips once, even when multiple closures together
// cross a threshold. The existing statement remains the baseline.
function tierGain(report, week, projected, priceOn) {
  const trips = report.calculation.tripDetails.filter(within(week));
  if (week.summary.missingTripRecords || week.summary.provisionalRecords || trips.length !== week.summary.completedTrips) return null;
  return total(trips.map(trip => {
    const prices = priceOn(trip.date);
    if (!prices || !Number.isSafeInteger(trip.incentiveCents)) return null;
    if (prices.tier(week.attainment) === prices.tier(projected)) return 0;
    const revised = prices.price(trip.miles,projected);
    const earned = total([trip.coreCents,trip.incentiveCents]);
    return earned !== null && revised !== null && revised >= earned ? revised - earned : null;
  }));
}

function estimateWeek(week, groups, context) {
  const {report, data, inputs, terms, priceOn, providerId, sampleOn} = context;
  const zone = data.division.timezone;
  const facts = data.facts.filter(f => f.providerId === providerId && within(week)(f) && hasReportedService(f));
  const actual = buildTuiRows(statementTuiFacts(facts,data,inputs,terms,true),zone);
  const scenario = {from:week.from,to:week.to,target:week.contractedHours,holidayDates:week.holiday?.dates || [],
    attainment:week.attainment, projected:null, tierGainCents:null, additionalCents:null, rows:[]};
  const eligible = [];
  for (const group of groups) {
    const {event,labels,duties,facts:day} = group;
    const row = {date:event.date,route:event.route || day[0]?.route || 'Unreported',label:[...labels].join(' / '),
      completedTrips:day.length ? count(day) : null, additionalCents:null};
    scenario.rows.push(row);
    if (!day.length || row.completedTrips === null) { row.reason = 'Closure duty or trip count unverified'; continue; }
    const sample = sampleOn(group), rates = priceOn(row.date);
    if (sample) {
      row.sampleRoutes = sample.size;
      row.mileageRoutes = sample.mileageRoutes;
      row.averageTrips = sample.average;
      row.extraTrips = Math.max(0,sample.average - row.completedTrips);
    }
    const selected = day.filter(f => duties.size ? duties.has(f.dutyId) : day.length === 1);
    const windows = statementTuiFacts(selected,data,inputs,terms,true).map(f => potentialDutyTui(f,zone,actual));
    if (week.standby?.length) row.reason = 'Standby compensation under review';
    else if (!rates) row.reason = 'Provider Schedule A rates unavailable';
    else if (!Number.isFinite(week.attainment) || !(week.contractedHours > 0)) row.reason = 'Weekly TUI inputs incomplete';
    else if (!windows.length || windows.length !== selected.length || windows.some(w => w.status !== 'complete')
      || [...duties].some(id => !selected.some(f => f.dutyId === id))) row.reason = 'Eligible duty window unverified';
    else {
      const hours = summarizeTui([...actual,...windows]).hours;
      row.outsideIncentive = windows.every(window => window.additionalService);
      row.additionalHours = Math.max(0,hours - week.qualifyingHours);
      row.projected = tuiAttainment(hours,week.contractedHours);
      if (!sample) row.reason = 'Insufficient same-day routes';
      else if (row.extraTrips > 0 && !sample.miles?.length) row.reason = 'Same-day mileage incomplete';
      else eligible.push({row,windows,sample,rates});
    }
  }
  if (!eligible.length) return scenario;
  const combined = summarizeTui([...actual,...eligible.flatMap(item => item.windows)]);
  scenario.projected = tuiAttainment(combined.hours,week.contractedHours);
  for (const {row,sample,rates} of eligible) {
    row.tier = rates.tier(week.attainment)?.minPercent ?? 0;
    row.projectedTier = rates.tier(scenario.projected)?.minPercent ?? 0;
    const sum = row.extraTrips > 0 ? total(sample.miles.map(miles => rates.price(miles,scenario.projected))) : 0;
    const value = row.extraTrips > 0 && sum !== null ? Math.round(sum * row.extraTrips / sample.miles.length) : sum;
    if (Number.isSafeInteger(value)) row.additionalCents = value;
    else row.reason = 'Schedule A mileage rates incomplete';
  }
  scenario.tierGainCents = tierGain(report,week,scenario.projected,priceOn);
  scenario.additionalCents = total([scenario.tierGainCents,...eligible.map(item => item.row.additionalCents)]);
  return scenario;
}

export async function routeClosureEarnings({ history, providerId, period, optionsForCycle, loadInputs }) {
  const cycles = new Map(), years = new Map(), weeks = [];
  for (const group of closureDays(history,providerId,period)) {
    const date = group.event.date;
    const year = Number(date.slice(0,4));
    if (!years.has(year)) years.set(year,generatePayCycles(year));
    const cycle = years.get(year).find(c => c.startDate <= date && date <= c.endDate);
    if (!cycles.has(cycle.id)) cycles.set(cycle.id,{cycle,groups:[]});
    cycles.get(cycle.id).groups.push(group);
  }
  for (const {cycle,groups} of cycles.values()) {
    const range = {from:cycle.startDate,to:cycle.endDate};
    const data = {...history,period:range,facts:history.facts.filter(within(range)),events:history.events.filter(within(range))};
    const {terms,...settings} = optionsForCycle(cycle);
    const inputs = {...await loadInputs(range),...settings};
    const read = createMileageReader(inputs,data), samples = new Map();
    const sampleOn = ({event,routes}) => {
      if (!samples.has(event.date)) samples.set(event.date,comparison(routes,read,providerId));
      return samples.get(event.date);
    };
    const prices = terms.map(term => ({...term,rates:pricing(term.schedule,providerId)}));
    const priceOn = date => prices.find(t => t.from <= date && t.through >= date)?.rates;
    const report = calculateStatement(providerStatementData(data,providerId),data,inputs,terms);
    for (const week of report.weekly) {
      const selected = groups.filter(group => within(week)(group.event));
      if (selected.length) weeks.push(estimateWeek(week,selected,{report,data,inputs,terms,priceOn,providerId,sampleOn}));
    }
  }
  weeks.sort((a,b) => b.from.localeCompare(a.from));
  const complete = weeks.filter(week => week.additionalCents !== null);
  const priced = complete.flatMap(week => week.rows).filter(row => row.additionalCents !== null).length;
  const additionalCents = priced ? total(complete.map(week => week.additionalCents)) : null;
  return {weeks,priced,additionalCents,averageAdditionalCents:additionalCents === null ? null : Math.round(additionalCents / priced)};
}
