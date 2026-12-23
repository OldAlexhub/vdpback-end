import { statementTerms, StatementError } from './provider-statements.js';
import { contractHoursHistory } from './contract-hours-amendments.js';
import { activeStatementHours } from './statement-hours-corrections.js';
import { engineFields } from './engine-rules.js';
import { tuiActive } from './tui-settings.js';
import { holidayTarget } from './statement-holidays.js';

const cents = value => Number.isSafeInteger(value) ? value : null;
const key = (...parts) => JSON.stringify(parts);
const sum = values => values.every(Number.isSafeInteger) ? cents(values.reduce((a, b) => a + b, 0)) : null;

// Only a provider's own dated section is visible here. A combined handover VDP
// also contains the former independent operator's separate financial history.
function providerSection(report, providerId) {
  const matches = (report.recipientSections || [report]).filter(row =>
    row.payee?.type === 'provider' && row.payee.id === providerId);
  if (matches.length !== 1) throw new StatementError('The financial profile could not be verified.', 409);
  return matches[0];
}

function assignedSchedule(terms, providerId, from, through = from) {
  return terms?.find(term => term.from <= through && term.through >= from
    && term.schedule.scope === 'provider' && term.schedule.providerId === providerId)?.schedule;
}

function tierMilestones(week, terms, providerId) {
  // Use only this provider's dated settings. A rate change can leave the
  // thresholds intact, but conflicting thresholds have no single weekly goal.
  const settings = terms.filter(term => term.from <= week.to && term.through >= week.from
    && term.schedule.scope === 'provider' && term.schedule.providerId === providerId).map(({ schedule }) => {
    if (!tuiActive(schedule)) return [];
    const { tui } = engineFields(schedule);
    return tui.method === 'distance_bands' ? tui.tiers.map(tier => tier.minPercent) : [];
  });
  const thresholds = settings[0] || [];
  if (settings.some(values => key(values) !== key(thresholds))) return [];
  const target = week.target;
  const validTarget = Number.isFinite(target) && target > 0;
  // The statement engine has already applied holidays, corrections and clock
  // coverage. Never infer attainment from partial hours or rounded percentages.
  const known = validTarget && Number.isFinite(week.hours) && Number.isFinite(week.attainment);
  return thresholds.map(minPercent => {
    const requiredHours = validTarget ? target * minPercent / 100 : null;
    const reached = known ? week.attainment * 100 >= minPercent : null;
    const minutes = known ? (requiredHours - week.hours) * 60 : null;
    return { minPercent, requiredHours, reached,
      remainingMinutes: !known ? null : reached ? 0 : Math.max(1, Math.ceil(minutes - 1e-8)) };
  });
}

function weeklyProgress(week, section, providerId) {
  const { from, to, qualifyingHours: hours } = week;
  // With reported service the statement already includes the holiday share.
  // Before the first duty, preview the same target without creating activity,
  // statement gaps or tier eligibility.
  let holiday = week.holiday;
  if (!holiday && section.holidayCalculation?.dates?.length && week.tui?.records === 0
    && section.terms.some(({ schedule, from: start, through }) => start <= to && through >= from
      && schedule.scope === 'provider' && schedule.providerId === providerId && tuiActive(schedule))) {
    holiday = holidayTarget(section.holidayCalculation, section.terms, from, to, week.contractedHours, week.commitment?.days);
  }
  const target = holiday ? holiday.adjustedHours : week.contractedHours;
  const pending = holiday && (!week.holiday || holiday.reason || !(target > 0));
  const attainment = pending ? null : week.attainment;
  const excluded = holiday && target === 0 && holiday.originalHours > 0;
  const missingClocks = (section.calculation.tui?.rows || []).filter(row =>
    row.date >= from && row.date <= to && row.status === 'missing' && row.issueKind === 'pivit_timing_import');
  const progress = { from, to, target, hours, attainment, tier: excluded ? 'No TUI target' : pending ? 'Pending' : week.tier,
    targetSource: week.commitment?.source,
    ...(section.calculation.additionalServicePolicy === 'div13_incentive_windows_v2'
      ? { additionalHours: week.additionalRouteHours, additionalIncomplete: !!week.tui?.incompleteAdditional } : {}),
    ...(week.standby?.length ? { standbyReview: true } : {}),
    ...(missingClocks.length && !excluded ? { clockCoverage: { missing: missingClocks.length,
      dates: [...new Set(missingClocks.map(row => row.date))].sort() } } : {}),
    ...(!pending && !Number.isFinite(attainment) && Number.isFinite(week.availableTuiAttainment)
      ? { recordedAttainment: week.availableTuiAttainment } : {}),
    ...(holiday ? { holiday: { dates: holiday.dates, originalHours: holiday.originalHours, excludedHours: holiday.excludedHours } } : {}),
  };
  return { ...progress, milestones: excluded ? [] : tierMilestones(progress, section.terms, providerId) };
}

function lines(report, providerId, through) {
  const section = providerSection(report, providerId);
  const { calculation, terms, operators = [] } = section;
  const lynx = !!section.returnedTickets;
  const standard = Array.isArray(calculation.unpricedService);
  const names = new Map(operators.map(row => [row.id, row.name]));
  const assigned = date => assignedSchedule(terms, providerId, date);
  const rows = [], detailed = new Map();
  const add = (identity, evidence, row, reference, operatorId) => {
    // Names can be corrected and two operators may share a name.
    if (row.date && row.date <= through) rows.push({ identity, operatorId, signature: key(evidence, { ...row, operator: undefined }),
      row: reference ? { ...row, reference } : row });
  };
  for (const trip of calculation.tripDetails || []) {
    const schedule = assigned(trip.date);
    const core = schedule ? cents(trip.coreCents) : null;
    const incentive = schedule ? cents(trip.incentiveCents) : null;
    const group = key(trip.date, trip.operatorId);
    const totals = detailed.get(group) || { count: 0, core: 0, incentive: 0 };
    totals.count++;
    totals.core += core ?? 0;
    totals.incentive += incentive ?? 0;
    detailed.set(group, totals);
    // Display references are intentionally short and can change on collision.
    // Compare the actual source identity, never a row position or short reference.
    const identity = trip.sourceId ? key('trip', trip.date, trip.sourceId) : null;
    add(identity, [trip.operatorId, schedule?.revisionId], {
      kind: 'trip', date: trip.date, operator: names.get(trip.operatorId) || null,
      route: trip.route, miles: trip.miles, band: trip.band, pickupAt: trip.pickupAt, dropoffAt: trip.dropoffAt,
      coreCents: core, incentiveCents: incentive, tier: schedule ? trip.tier : null,
      amountCents: core === null ? null : cents(core + (incentive ?? 0)),
    }, trip.shortId, trip.operatorId);
  }
  // Retain supported revenue when the published duty count exceeds the
  // number of individually identified trips. Never invent trip identities.
  // A driver may work more than one duty in a day. Remove the detailed
  // trips once from their combined daily amount, never once per duty.
  const groups = new Map();
  for (const line of calculation.lines || []) {
    const id = key(line.date, line.operatorId, line.unit, lynx && line.basis);
    const total = groups.get(id);
    if (!total) groups.set(id, { ...line });
    else {
      total.quantity += line.quantity;
      total.amountCents = sum([total.amountCents, line.amountCents]);
      total.earnedIncentiveCents = sum([total.earnedIncentiveCents, line.earnedIncentiveCents]);
    }
  }
  for (const line of groups.values()) {
    const schedule = assigned(line.date);
    const seen = line.unit === 'trip' && detailed.get(key(line.date, line.operatorId));
    const quantity = line.quantity - (seen?.count || 0);
    if (!(quantity > 0)) continue;
    const core = schedule && cents(line.amountCents) !== null ? cents(line.amountCents - (seen?.core || 0)) : null;
    const incentive = schedule && cents(line.earnedIncentiveCents) !== null
      ? cents(line.earnedIncentiveCents - (seen?.incentive || 0)) : null;
    add(key('summary', line.date, line.operatorId, line.unit, lynx && line.basis), schedule?.revisionId, {
      kind: 'summary', date: line.date, operator: names.get(line.operatorId) || null, quantity, unit: line.unit,
      ...(lynx || standard ? { basis: line.basis, rateCents: schedule ? cents(line.rateCents) : null } : {}),
      coreCents: core, incentiveCents: incentive, amountCents: core === null ? null : cents(core + (incentive ?? 0)),
    }, null, line.operatorId);
  }
  for (const day of calculation.unpricedService || []) {
    add(null, null, { kind: 'summary', date: day.date, operator: names.get(day.operatorId) || null,
      basis: assigned(day.date) ? 'Pricing pending' : 'Schedule A pending',
      quantity: day.trips > 0 ? day.trips : day.hours, unit: day.trips > 0 ? 'trip' : 'hour',
      trips: day.trips, hours: day.hours, coreCents: null, incentiveCents: null, amountCents: null, rateCents: null,
    }, null, day.operatorId);
  }
  if (lynx) {
    // Keep unpriced service visible, without substituting another provider's terms.
    const dailyUnits = new Map();
    for (const line of groups.values()) {
      if (line.unit === 'trip') dailyUnits.set(line.date, (dailyUnits.get(line.date) || 0) + line.quantity);
    }
    for (const day of section.daily || []) {
      const quantity = day.summary?.completedTrips - (dailyUnits.get(day.date) || 0);
      if (quantity > 0) add(null, null, { kind: 'summary', date: day.date, quantity, unit: 'trip',
        basis: 'Schedule A pending', coreCents: null, amountCents: null, rateCents: null });
    }
    const tickets = section.returnedTickets;
    if (!tickets.overlap) for (const row of tickets.rows || []) {
      add(key('cash', row.date, row.operatorId), [tickets.id, row.trips], {
        kind: 'tickets', date: row.date, operator: names.get(row.operatorId) || null,
        label: 'Cash collected', treatment: 'deduction', amountCents: cents(row.cash),
      });
    }
  }
  for (const entry of section.adjustments || []) {
    add(entry.id ? key('adjustment', entry.id) : null, [entry.operatorId, entry.vehicleId, entry.periodStart, entry.periodEnd], {
      kind: 'adjustment', date: entry.date, operator: names.get(entry.operatorId) || entry.operatorName || null,
      label: entry.type, treatment: entry.treatment, amountCents: cents(entry.amountCents),
    });
  }
  for (const lease of calculation.lease?.rows || []) {
    if (lease.through > through || lease.status === 'no_charge') continue;
    add(key('lease', lease.from, lease.through), lease.sourceId, {
      kind: 'lease', date: lease.through, label: 'Weekly lease', treatment: 'deduction', amountCents: cents(lease.amountCents),
    });
  }
  for (const fuel of calculation.fuel?.rows || []) {
    if (!assigned(fuel.date) || fuel.dates?.some(date => date > through)) continue;
    add(key('fuel', fuel.week, fuel.operatorId, fuel.vehicleClass, fuel.revisionId, lynx && [fuel.date, fuel.vehicleId]), fuel.dates, {
      kind: 'fuel', date: fuel.date, operator: names.get(fuel.operatorId) || null,
      label: 'Fuel reimbursement', treatment: 'credit', amountCents: cents(fuel.amountCents),
    });
  }
  return rows;
}

export function providerFinancialReport(current, released, providerId, through) {
  const section = providerSection(current, providerId);
  const working = lines(current, providerId, through);
  const pushed = released ? lines(released, providerId, through) : [];
  const remaining = new Set(pushed);
  const unique = items => {
    const map = new Map();
    for (const item of items) if (item.identity) map.set(item.identity, map.has(item.identity) ? null : item);
    return map;
  };
  const prior = unique(pushed), live = unique(working);
  const rows = working.map(item => {
    const match = prior.get(item.identity);
    const finalized = !!match && live.get(item.identity) === item && match.signature === item.signature;
    if (finalized) remaining.delete(match);
    return { ...item.row, finalized, ...(finalized && match.row.reference ? { pushedReference: match.row.reference } : {}) };
  });
  // Changed/removed lines remain available in the pushed view only. Never
  // count both the original and the revised amount in the current estimate.
  const previous = [...remaining].map(item => ({ ...item.row, finalized: true }));
  const service = rows.filter(row => row.kind === 'trip' || row.kind === 'summary');
  const adjustments = rows.filter(row => row.treatment === 'credit' || row.treatment === 'deduction');
  const known = service.filter(row => Number.isSafeInteger(row.amountCents));
  const incomeCents = known.length ? sum(known.map(row => row.amountCents)) : null;
  const tickets = section.returnedTickets;
  const standard = Array.isArray(section.calculation.unpricedService);
  const ticketsPending = !!tickets && (!tickets.complete || !!tickets.overlap);
  const adjustmentsCents = !ticketsPending && section.financial?.status === 'available'
    ? sum(adjustments.map(row => row.treatment === 'deduction' && row.amountCents !== null ? -row.amountCents : row.amountCents)) : null;
  const partial = section.calculation.gaps?.some(gap => gap.severity !== 'warning')
    || service.some(row => row.coreCents === null || (!standard && !tickets && (row.kind === 'summary' || row.incentiveCents === null || row.miles == null)));
  const byOperator = new Map();
  for (const { operatorId, row } of working) {
    if (!['trip', 'summary'].includes(row.kind) || !Number.isSafeInteger(row.amountCents)) continue;
    const group = byOperator.get(operatorId) || { name: row.operator || 'Unassigned', incomeCents: 0 };
    group.incomeCents = sum([group.incomeCents, row.amountCents]);
    byOperator.set(operatorId, group);
  }
  return { ...(standard ? { serviceSummary: true } : {}), rows, previous, partial: !!partial, completedTrips: section.summary?.completedTrips ?? null,
    byOperator: [...byOperator.values()].sort((a, b) => b.incomeCents - a.incomeCents),
    incomeCents, adjustmentsCents, subtotalCents: (tickets || standard) && service.some(row => row.amountCents == null) ? null : sum([incomeCents, adjustmentsCents]),
    ...(tickets ? { ticketsPending, fuelPending: rows.some(row => row.kind === 'fuel' && row.amountCents == null),
      standbyPending: section.weekly?.some(week => week.from <= through && week.standby?.some(row => row.status === 'pending')) || false } : {}),
    weekly: tickets ? [] : (section.weekly || []).filter(row => row.from <= through
      && assignedSchedule(section.terms, providerId, row.from, row.to < through ? row.to : through))
      .map(row => weeklyProgress(row, section, providerId)) };
}

export function providerStatementOptions(division, providerId, cycle, inputs) {
  const { library, revisions, corrections, holidays, holiday } = inputs;
  return {
    terms: statementTerms(library, revisions, division, cycle, '', providerId),
    hoursAmendments: contractHoursHistory(revisions, division.id, providerId),
    holidayCalculation: holidays ? holidays.find(row => row.cycleId === cycle.id) || null : holiday,
    statementHoursCorrections: activeStatementHours(corrections, division.id, cycle.id, { type: 'provider', id: providerId }),
  };
}

export async function calculateProviderFinancials({ warehouse, division, providerId, cycle, history, inputs }) {
  const { terms, hoursAmendments, holidayCalculation, statementHoursCorrections } = providerStatementOptions(division, providerId, cycle, inputs);
  const range = { from: cycle.startDate, to: cycle.endDate };
  const report = await warehouse.statement(division.id, providerId, range, history, terms, null,
    hoursAmendments, holidayCalculation, null, statementHoursCorrections, inputs.lynx || null);
  if (!report || report.sourceChecks?.compassContractHours === false) throw new StatementError('Financial inputs could not be verified. Please try again.', 503);
  return { ...report, terms, adjustments: [...(report.adjustments || []), ...(inputs.manualAdjustments || [])] };
}
