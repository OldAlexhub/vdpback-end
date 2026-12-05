import { buildContractHours } from './contract-hours.js';
import { id } from './warehouse-performance.js';
import { moneyCents } from './operator-adjustments.js';

export const known = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
export const plusDays = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const round = (value) => Math.round(value * 1000000) / 1000000;
const localDay = (value, zone) => {
  if (!value || !Number.isFinite(+new Date(value))) return null;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  return ['year', 'month', 'day'].map((name) => parts.find((part) => part.type === name).value).join('-');
};
const isDayBoundary = (value, zone) => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone || 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  return ['hour', 'minute', 'second'].every((name) => parts.find((part) => part.type === name)?.value === '00');
};

// Evaluate dated master assignments day by day, rather than applying today's
// roster to an earlier week. A current-master fallback is explicitly indicative.
export function weeklyCommitment(inputs, providerId, from) {
  const master = inputs?.master;
  if (!master) return { hours: null, basis: 'Master hours unavailable', historical: false };
  if (master.division.type === 'uber') {
    const overrides = (inputs.updates || []).filter((row) => id(row.provider) === providerId && String(row.weekStart?.toISOString?.() || row.weekStart).slice(0, 10) === from);
    if (overrides.length > 1) return { hours: null, basis: 'Conflicting weekly overrides', historical: false };
    if (overrides.length === 1 && overrides[0].active !== false) return { hours: known(overrides[0].weeklyHours) ? overrides[0].weeklyHours : null, basis: 'Dated weekly supply override', historical: true };
    const plans = master.plans.filter((row) => id(row.provider) === providerId);
    if (plans.length !== 1) return { hours: null, basis: 'Weekly supply commitment missing or conflicting', historical: false };
    const plan = plans[0];
    const versions = (plan.commitmentVersions || []).filter((row) => row.effectiveFrom <= from).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
    if (versions.length) {
      const version = versions[0];
      const withinWeek = (plan.commitmentVersions || []).some((row) => row.effectiveFrom > from && row.effectiveFrom <= plusDays(from, 6));
      return { hours: version.active === false ? 0 : known(version.hours) ? version.hours : null,
        basis: withinWeek ? 'Commitment changes within this week; allocation needs review' : 'Dated master weekly commitment', historical: !withinWeek, effectiveFrom: version.effectiveFrom };
    }
    if ((plan.commitmentVersions || []).length) return { hours: null, basis: 'No commitment version covers this week', historical: false };
    return { hours: plan.active === false ? 0 : known(plan.contractedWeeklyHours) ? plan.contractedWeeklyHours : null, basis: 'Current master commitment; historical date unverified', historical: false };
  }
  const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  let total = 0, historical = true, missing = false;
  const sequences = new Set();
  for (let offset = 0; offset < 7; offset++) {
    const date = plusDays(from, offset), weekday = days[new Date(date + 'T12:00:00Z').getUTCDay()];
    const revisions = (inputs.revisions || []).filter((row) => {
      const effective = localDay(row.effectiveAt || row.recordedAt, master.division.timezone);
      return effective && effective <= date;
    })
      .sort((a, b) => +new Date(b.effectiveAt || b.recordedAt) - +new Date(a.effectiveAt || a.recordedAt) || b.sequence - a.sequence);
    const revision = revisions[0];
    let cuts = master.runCuts, routes = master.routes;
    if (revision) {
      const effective = revision.effectiveAt || revision.recordedAt;
      if (localDay(effective, master.division.timezone) === date && !isDayBoundary(effective, master.division.timezone)) historical = false;
      sequences.add(revision.sequence);
      cuts = revision.assignments.map((row) => ({ ...row, _id: row.assignmentId, route: row.routeId, provider: row.providerId,
        weekdayOverrides: (row.weekdayOverrides || []).map((override) => ({ ...override, provider: override.providerId })) }));
      routes = revision.assignments.map((row) => ({ _id: row.routeId, type: row.routeType, active: row.routeActive }));
    } else historical = false;
    if (!(master.thresholds || []).some((row) => row.effectiveDate && new Date(row.effectiveDate).toISOString().slice(0, 10) <= date)) historical = false;
    const relevant = cuts.filter((cut) => id(cut.provider) === providerId || cut.weekdayOverrides?.some((row) => id(row.provider) === providerId));
    const dayCuts = relevant.map((cut) => ({ ...cut, daysOfWeek: (cut.daysOfWeek || []).filter((day) => day === weekday) })).filter((cut) => {
      const override = cut.weekdayOverrides?.find((row) => row.day === weekday);
      return id(override?.fields?.includes('provider') ? override.provider : cut.provider) === providerId;
    });
    const rows = buildContractHours({ ...master, runCuts: dayCuts, routes, providers: [{ _id: providerId, name: '' }], links: [] }, [], date).rows;
    const hours = rows[0]?.compassHours;
    if (hours === null && dayCuts.some((cut) => cut.daysOfWeek.length)) missing = true;
    else total += hours || 0;
  }
  // No assignment is an unknown commitment, not a zero-hour contract.
  return { hours: missing || total === 0 ? null : round(total), historical: historical && !missing,
    basis: historical && !missing ? 'Historical master scheduled revenue hours' : 'Dated master assignments are incomplete; current hours are an estimate', masterSequences: [...sequences] };
}

export function observedHours(facts, uber = false) {
  const field = uber ? (fact) => fact.uber?.totalSupplyHours : (fact) => fact.revenueHours;
  const usable = facts.filter((fact) => known(field(fact)) && fact.hoursBasis !== 'missing');
  const service = facts.filter((fact) => known(fact.serviceHours));
  return { hours: usable.length ? round(usable.reduce((sum, fact) => sum + field(fact), 0)) : null,
    serviceHours: service.length ? round(service.reduce((sum, fact) => sum + fact.serviceHours, 0)) : null,
    missing: facts.length - usable.length, records: facts.length, provisional: facts.filter((fact) => fact.provisional).length,
    basis: uber ? 'Reported Uber online hours' : 'Reported revenue hours',
    derived: usable.filter((fact) => !uber && fact.hoursBasis !== 'source_reported' && fact.hoursBasis !== 'cancelled').length };
}

export function tripMileage(inputs, fact) {
  if (fact.source !== 'pivit') return [];
  const matches = [];
  for (const batch of inputs?.pivitDays || []) {
    // A refreshed raw payload must not amend the already-published trip ledger.
    if (batch.serviceDate !== fact.date || batch.publicationWarning || !batch.publishedAt || !batch.collectedAt || +new Date(batch.collectedAt) > +new Date(batch.publishedAt)) continue;
    const ledger = (batch.publishedLedgerRows || []).filter((row) => id(row.runCutDay || row.sourceDutyId) === fact.dutyId && id(row.operator) === fact.operatorId && id(row.provider) === fact.providerId);
    for (const duty of ledger) for (const trip of duty.tripRecords || []) {
      if (trip.tripStatus !== 'performed') continue;
      const source = (batch.trips || []).filter((row) => String(row.tripNumber) === String(trip.sourceTripId));
      const values = new Set(source.map((row) => row.googleCalculatedMileage));
      matches.push({ id: String(trip.sourceTripId), miles: values.size === 1 && known([...values][0]) ? [...values][0] : null });
    }
  }
  const grouped = new Map();
  for (const row of matches) grouped.set(row.id, [...(grouped.get(row.id) || []), row.miles]);
  return [...grouped].map(([tripId, miles]) => ({ id: tripId, miles: new Set(miles).size === 1 ? miles[0] : null }));
}

// Fare/tip evidence is independent of hour guarantees. Do not add it to hourly
// guarantees or re-import refunds that already exist in the adjustment ledger.
export function uberEarnings(inputs, facts, providerId, ownerOf = (fact) => fact.providerId) {
  const latest = new Map();
  for (const batch of inputs?.uberBatches || []) {
    const key = `${id(batch.location)}:${batch.serviceDate}`;
    const previous = latest.get(key);
    if (!previous || +new Date(batch.collectedAt) > +new Date(previous.collectedAt) || +new Date(batch.collectedAt) === +new Date(previous.collectedAt) && batch.revision > previous.revision) latest.set(key, batch);
  }
  const groups = new Map();
  let unresolved = 0;
  for (const batch of latest.values()) for (const row of batch.paymentRecords || []) {
    const activity = facts.filter((fact) => fact.date === batch.serviceDate && fact.uberDriverUuid === row.driverUuid && fact.uberLocationId === id(batch.location));
    if (!activity.length) continue;
    if (!row.transactionId) { if (activity.some((fact) => ownerOf(fact) === providerId)) unresolved++; continue; }
    const key = `${row.transactionId}:${row.component || row.kind}`;
    const owners = [...new Set(activity.map(ownerOf))].sort();
    const value = { owners, driverUuid: row.driverUuid, amountCents: moneyCents(row.amount), kind: row.kind, currency: row.currency || null, provisional: batch.complete !== true || batch.provisional === true };
    groups.set(key, [...(groups.get(key) || []), value]);
  }
  const currencies = new Map();
  for (const rows of groups.values()) {
    if (!rows.some((row) => row.owners.includes(providerId))) continue;
    if (new Set(rows.map((row) => JSON.stringify(row))).size !== 1 || rows[0].owners.length !== 1 || rows[0].amountCents === null) { unresolved++; continue; }
    const row = rows[0], currency = row.currency || 'Unreported';
    const total = currencies.get(currency) || { currency, fareCents: 0, tipCents: 0, otherCents: 0, records: 0, provisional: false };
    total[row.kind === 'fare' ? 'fareCents' : row.kind === 'tip' ? 'tipCents' : 'otherCents'] += row.amountCents;
    total.records++; total.provisional ||= row.provisional;
    currencies.set(currency, total);
  }
  return { totals: [...currencies.values()], unresolved, basis: 'Reported Uber earnings; separate from hourly guarantee and adjustments' };
}
