import { STANDARD_SERVICE_CODES } from './workspace-scope.js';
import { createMileageReader } from './trip-mileage.js';
import { known, observedHours, weeklyCommitment, uberEarnings } from './statement-inputs.js';
import { buildTuiRows, dailyRunCutAttendance, summarizeTui, tuiAttainment } from './tui-hours.js';

import { engineFields } from './engine-rules.js';
import { tuiActive } from './tui-settings.js';
import { applyStandby, lynxStandby } from './lynx-standby.js';
import { ticketDeductions } from './returned-tickets.js';
import { calculateFuel } from './fuel-calculation.js';
import { payeeOwnsFact } from './payees.js';
import { calculateLeases } from './lease-calculation.js';
import { operationsCommitment, standbyAssignments } from './operations-commitment.js';
import { coreSettings, weeklyContractCore } from './contract-core.js';
import { hasReportedService, hasStatementData } from './statement-activity.js';
import { weeklyOrionHours } from './orion-weekly-hours.js';
import { relatedIndependentHours, weeklyCompassHours } from './compass-weekly-hours.js';
import { amendedWeeklyHours, effectiveHoursAmendment } from './contract-hours-amendments.js';
import { statementTripDetails } from './statement-trip-details.js';
import { holidayTarget } from './statement-holidays.js';
import { division13WeekTarget, reviewedScheduleFor } from './division13-contract-hours.js';

export function multiplyCents(rate, quantity) {
  if (!Number.isSafeInteger(rate) || rate < 0 || !known(quantity) || !Number.isSafeInteger(Math.round(quantity * 1e6))) return null;
  const value = Number((BigInt(rate) * BigInt(Math.round(quantity * 1e6)) + 500000n) / 1000000n);
  return Number.isSafeInteger(value) ? value : null;
}
export const rateFor = (schedule, role, unit) => {
  const matches = engineFields(schedule).rates.filter((row) => row.role === role && (!unit || row.unit === unit));
  return matches.length === 1 && Number.isSafeInteger(matches[0].amountCents) ? matches[0].amountCents : null;
};
// Also used to price comparable trips in provider performance analytics.
export function distanceCoreFare(rules, rate, middle, perMile, miles, mileageCents = 0) {
  const extra = multiplyCents(perMile, Math.max(0, miles - rules.flatMiles));
  if (extra === null || !Number.isSafeInteger(middle + extra + mileageCents)) return null;
  return miles <= rules.baseMiles ? rate : middle + extra;
}
const sumKnown = (rows, field) => {
  const values = rows.map((row) => row[field]).filter(Number.isSafeInteger);
  const value = values.reduce((sum, item) => sum + item, 0);
  return values.length && Number.isSafeInteger(value) ? value : null;
};

export function statementTuiFacts(facts, snapshot, inputs, terms, useSourceHours) {
  const uber = snapshot.division.type === 'uber', includeAdditionalService = snapshot.division.code === 'DIV_13';
  const useCompassHours = !uber && includeAdditionalService;
  const scheduledAttendance = dailyRunCutAttendance(inputs?.scheduledDays, snapshot);
  return facts.filter((fact) => terms.some((segment) => segment.from <= fact.date && segment.through >= fact.date && tuiActive(segment.schedule)))
    .map(fact => uber ? fact : { ...fact, ...(useCompassHours ? { attendance: scheduledAttendance(fact) } : {}), includeAdditionalService, contractCore: { ...coreSettings(terms.find(segment => segment.from <= fact.date && segment.through >= fact.date).schedule), ...(useSourceHours ? { targetSource: useCompassHours ? 'compass_master' : 'orion' } : {}) },
      contractRoute: snapshot.routes?.find(route => String(route._id || route.id) === fact.routeId)?.code || fact.route });
}

// Use the same thresholds, distance bands and cent rounding in estimates.
export function attainedDistanceTier(fields, attainment) {
  return Number.isFinite(attainment) ? fields.tui.tiers.filter(tier => attainment * 100 >= tier.minPercent).at(-1) : null;
}

export function tierTripCents(rules, tier, miles) {
  const extra = multiplyCents(tier.mileCents, Math.max(0, miles - rules.flatMiles));
  return miles <= rules.baseMiles ? tier.baseCents : extra === null || !Number.isSafeInteger(tier.middleCents) ? null : tier.middleCents + extra;
}

export function calculateStatement(data, snapshot, inputs, terms, fuelPrices = [], leaseInput = null) {
  const providerId = data.provider.id, uber = snapshot.division.type === 'uber';
  const payee = data.payee || { type: 'provider', id: providerId };
  const useCompassHours = !uber && snapshot.division.code === 'DIV_13';
  const lynxTrip = snapshot.division.code === 'DIV_6' && terms.length > 0 && terms.every(t => t.schedule.id.startsWith('div6-'));
  const standard = STANDARD_SERVICE_CODES.includes(snapshot.division.code);
  const useOrionHours = (!standard || terms.some(term => tuiActive(term.schedule))) && !lynxTrip && !uber && payee.type === 'provider' && !useCompassHours;
  const useSourceHours = useCompassHours || useOrionHours;
  const weeklyTargets = useSourceHours ? data.weekly.map(week => {
    const amendment = payee.type === 'provider' ? effectiveHoursAmendment(inputs?.hoursAmendments || [], String(snapshot.division._id || snapshot.division.id), payee.id, week.from) : null;
    if (!useCompassHours) return amendedWeeklyHours(amendment, weeklyOrionHours(inputs?.orionCommitments, snapshot.division, payee, week.from));
    const schedule = terms.find(term => term.from <= week.from && term.through >= week.from)?.schedule;
    const signed = schedule?.signedSchedule || reviewedScheduleFor(snapshot.division, payee, week.from);
    const compass = weeklyCompassHours(inputs, snapshot.division, payee, week.from, week.to, snapshot.operatorAliases);
    if (schedule?.routeAmendmentId) compass.routeAmendmentId = schedule.routeAmendmentId;
    if (schedule?.rateAmendmentId) compass.rateAmendmentId = schedule.rateAmendmentId;
    const related = compass.awaitingAssignment ? relatedIndependentHours(inputs, snapshot, payee, week.from, week.to) : null;
    if (related) {
      delete compass.awaitingAssignment;
      const { days, ...operator } = related;
      const operatorSchedule = reviewedScheduleFor(snapshot.division, { id: related.id, type: 'operator' }, week.from);
      compass.relatedOperator = { ...operator, signedHours: operatorSchedule?.weeklyHours ?? null };
      const reviewed = snapshot.providerHandovers?.find(row => row.providerId === payee.id && row.operatorId === related.id
        && row.effectiveFrom <= week.from)?.ownershipEvidence;
      const routes = days.flatMap(day => day.routes);
      if (signed?.hash && reviewed?.providerScheduleHash === signed.hash && routes.length
        && routes.every(route => route.assignmentId === reviewed.runCutId && route.routeId === reviewed.routeId
          && route.providerId === reviewed.sourceProviderId && route.operatorId === reviewed.operatorId)) {
        compass.linkedAssignment = { hours: related.hours, operatorId: related.id, providerId: reviewed.sourceProviderId,
          assignmentId: reviewed.runCutId, masterRevisions: related.revisions };
        compass.days = days;
        compass.breakRule = related.breakRule;
        compass.masterRevisions = related.revisions;
        compass.reason = `Compass still lists this assignment under ${related.providers.join(', ')} for ${related.name} at the Monday cutoff. The verified handover links these Monday hours to ${payee.name}.`;
      } else compass.reason = `${related.name} is the only reported operator. The Compass Monday master assigns ${related.hours} hours to that operator under ${related.providers.join(', ')}, while Compass performance lists the service under ${payee.name}.`;
    }
    return division13WeekTarget({ signed, amendment,
      profileHours: payee.type === 'provider' && schedule?.scope === 'provider' && schedule.providerId === payee.id
        ? schedule.contractCore?.weeklyHours : null,
      correction: inputs?.statementHoursCorrections?.find(row => row.weekFrom === week.from),
      compass });
  }) : [];
  const includeAdditionalService = snapshot.division.code === 'DIV_13';
  const facts = snapshot.facts.filter((row) => payeeOwnsFact(payee, row) && hasReportedService(row));
  const activeTerms = terms.filter(segment => facts.some(fact => segment.from <= fact.date && segment.through >= fact.date));
  const tuiApplicable = terms.some((segment) => tuiActive(segment.schedule));
  const commitments = data.weekly.map(week => !uber && Array.isArray(snapshot.scheduledDuties)
    ? operationsCommitment(snapshot, inputs, payee, week.from, week.to, leaseInput)
    : payee.type === 'operator' ? { hours: null, historical: false, basis: 'Individual contracted hours not established; group targets are not allocated to operators' }
      : weeklyCommitment(inputs, providerId, week.from));
  const tuiRows = buildTuiRows(statementTuiFacts(facts, snapshot, inputs, terms, useSourceHours), snapshot.division.timezone);
  const mileageFor = createMileageReader(inputs, snapshot);
  const record = (row, extra = {}) => ({ date: row.date || row.from, through: row.through || row.to,
    operatorId: row.operatorId || null, operatorName: snapshot.operators.find(operator => operator.id === row.operatorId)?.name || null,
    providerId: row.providerId || providerId, providerName: snapshot.providers.find(provider => provider.id === (row.providerId || providerId))?.name || data.provider.name,
    route: row.route || null, dutyId: row.dutyId || null, ...extra });
  const gaps = new Map();
  const gap = (code, message, action, count = 1, records = []) => {
    const previous = gaps.get(code);
    const details = records.length ? records : [record({ from: data.weekly[0]?.from, to: data.weekly.at(-1)?.to }, { reason: message })];
    gaps.set(code, { code, message, action, ...(code === 'compass_hours_discrepancy' ? { severity: 'warning' } : {}), count: (previous?.count || 0) + count,
      records: [...new Map([...(previous?.records || []), ...details].map(row => [JSON.stringify(row), row])).values()] });
  };
  const conflicts = facts.filter(fact => snapshot.providerHandovers?.some(link =>
    link.providerId === fact.providerId && link.operatorId === fact.operatorId && fact.date < link.effectiveFrom
    && link.ownershipEvidence?.publishedExceptions?.some(row => row.date === fact.date && row.dutyId === fact.dutyId)));
  if (conflicts.length) gap('handover_ownership', 'Published company duties precede the confirmed master change.',
    'Verify the listed Compass duties. The published ownership is retained.', conflicts.length,
    conflicts.map(fact => record(fact, { reason:'Company duty before the master handover. Published ownership retained.' })));
  if (!terms.length && facts.length && standard) {
    gap('schedule_selection', 'Schedule A pending for this recipient.', 'Enter dated terms in Contracting > Profile setup. Reported service remains unpriced.',
      1, [record({ from: snapshot.period.from, to: snapshot.period.to }, { field: 'Schedule A', reason: 'No dated assignment for this service.' })]);
  } else if (!terms.length && facts.length) gap('schedule_selection', 'No engine is available for this provider and cycle.', 'Choose an applicable engine or configure dated provider settings. A sole division engine is selected automatically.');
  else for (const term of activeTerms) {
    const missing = [term.schedule.scope !== payee.type ? 'Schedule A rates' : null,
      term.agreement?.scope !== payee.type || term.agreement?.revisionId === 'original' ? 'service agreement terms' : null].filter(Boolean);
    if (missing.length) gap('contract_assignment', 'Payee terms are incomplete for these dates.', 'Open profile setup and complete the specified terms for the affected dates.', 1,
      [record(term, { field: missing.join(' and '), reason: `${missing.join(' and ')} not entered for this payee.${missing.length === 1 && missing[0] === 'service agreement terms' ? ' Schedule A rates are entered.' : ''}` })]);
  }
  const uncovered = facts.filter((fact) => !terms.some((segment) => segment.from <= fact.date && segment.through >= fact.date));
  if (terms.length && uncovered.length) gap('dated_engine', 'Some activity predates the available engine settings.', 'Choose the correct earlier engine. A later rate version is never applied retroactively.', uncovered.length, uncovered.map(row => record(row, { reason: 'No dated rate version covers this service date.' })));
  if (data.unassignedActivity) gap('operator_assignment', 'Some provider activity has no matched operator.', 'Resolve dated operator identity in the warehouse; provider-attributed totals remain included.', data.unassignedActivity, facts.filter(fact => !snapshot.operators.some(op => op.id === fact.operatorId)).map(row => record(row, { reason: 'The dated duty has no resolved operator identity.' })));
  const weekly = data.weekly.map((week, index) => {
    const hours = observedHours(facts.filter((row) => row.date >= week.from && row.date <= week.to), uber);
    const { missingAttendance, ...operationsSchedule } = commitments[index];
    const tui = summarizeTui(tuiRows.filter((row) => row.date >= week.from && row.date <= week.to));
    const weekTerms = terms.filter((segment) => segment.from <= week.to && segment.through >= week.from);
    const weekTui = facts.some(row => row.date >= week.from && row.date <= week.to) && weekTerms.some((segment) => tuiActive(segment.schedule));
    const standby = useCompassHours ? standbyAssignments(snapshot, payee, facts, week)
      : snapshot.division.code === 'DIV_6' ? lynxStandby(snapshot,inputs,payee,facts,week,weekTerms,gap) : [];
    if (lynxTrip && standby.length && weekTerms.some(term => term.agreement?.scope !== payee.type || term.agreement.revisionId === 'original') && !gaps.has('contract_assignment'))
      gap('contract_assignment','Standby requires dated service agreement terms.','Complete the recipient’s service agreement in Profile setup.');
    if (useCompassHours && standby.length) gap('standby_guarantee', 'Standby compensation requires verification.',
      'Confirm scheduled availability, the division guarantee and any qualifying work accepted after the commitment.', standby.length,
      standby.map(row => record({ ...week, operatorId: row.operatorId }, { field: 'Standby guarantee',
        reason: row.hours === null ? 'Dated standby service hours are unavailable.'
          : row.hours + ' scheduled standby hours across ' + row.days.length + ' days. Guarantee and bonus eligibility are unverified.' })));
    const sourceTarget = weeklyTargets[index];
    const comparison = sourceTarget?.compassComparison;
    if (useCompassHours && (comparison?.status === 'different' || comparison?.relatedOperator)
      && facts.some(row => row.date >= week.from && row.date <= week.to)) {
      const applied = sourceTarget.hours, master = comparison.hours;
      const lunch = comparison.breakRule ? ` after ${comparison.breakRule.minutes} min scheduled lunch per duty` : '';
      const label = comparison.differenceBasis === 'signed' ? 'Signed' : 'Applied';
      const reason = comparison.status === 'different'
        ? `Compass Monday hours total ${master}${lunch}. ${label} hours minus Compass hours equal ${comparison.differenceHours}. Applied target before holidays is ${applied} hours.${comparison.linkedAssignment ? ` ${comparison.reason}` : ''}`
        : (comparison.reason || 'Compass Monday hours are unavailable for comparison.')
          + (Number.isFinite(comparison.relatedOperator?.signedHours) ? ` That operator’s signed Schedule A states ${comparison.relatedOperator.signedHours} hours.` : '');
      gap('compass_hours_discrepancy', 'Contracted hours need reconciliation with Compass.', 'Check Profile setup and the dated Compass assignment. Refresh the draft after correcting the discrepancy.', 1,
        [record(week, { field: 'Contracted hours comparison', reason, signedHours: comparison.signedHours,
          compassHours: master, contractedHours: applied, differenceHours: comparison.differenceHours, correctionReason: sourceTarget.correction?.reason })]);
    }
    // A historical utilization ratio is not required to validate Compass
    // contract hours. Actual duty attendance still has its own completeness check.
    const attendanceEstablished = operationsSchedule.attendanceComplete ?? (useCompassHours || operationsSchedule.historical);
    const contractCore = !uber && weekTui ? weeklyContractCore(terms, week.from, week.to, sourceTarget) : null;
    const originalCommitment = contractCore || sourceTarget || operationsSchedule;
    const holiday = includeAdditionalService && weekTui ? holidayTarget(inputs?.holidayCalculation, terms, week.from, week.to, originalCommitment.hours, originalCommitment.days) : null;
    const commitment = holiday ? { ...originalCommitment, hours: holiday.adjustedHours, historical: originalCommitment.historical && !holiday.reason } : originalCommitment;
    if (holiday?.reason) gap('holiday_target', holiday.reason, 'Review the holiday dates and the dated contracted schedule.', 1, [record(week, { field: 'Holiday target', reason: holiday.reason })]);
    if (weekTui && useSourceHours && (sourceTarget.reason || sourceTarget.hours === 0)) {
      const reason = sourceTarget.reason || 'The contracted hours target is zero for this week; a positive TUI target is not established.';
      gap(useCompassHours ? 'compass_contract_hours' : 'orion_contract_hours', reason, useCompassHours ? 'Check the Compass Monday assignment and dated lunch rule, or record a contracted-hours correction for this draft.' : 'Review the dated provider hours in Contracting > Profile setup. Record any hours amendment with its effective Monday.', 1,
        [record(week, { field: 'Contracted weekly hours', hours: sourceTarget.hours, reason })]);
    }
    if (contractCore?.reason) gap('contract_core', contractCore.reason, useSourceHours
      ? 'Complete the dated route incentive windows and timezone in the profile Schedule A.'
      : 'Fill the contracted weekly core hours and route incentive windows in the profile Schedule A. Operations system utilization hours cannot replace the contract target.', 1,
    [record(week, { field: useSourceHours ? 'Incentive windows / timezone' : 'Weekly core hours / incentive windows', reason: contractCore.reason })]);
    const mixedTui = weekTui && weekTerms.some((segment) => !tuiActive(segment.schedule));
    if (mixedTui) gap('tui_period_scope', 'TUI applicability changes within a week.', 'Confirm the contracted-hours allocation for the TUI portion before determining attainment.', 1, [record(week, { reason: 'TUI is enabled for only part of this week.' })]);
    if (tui.missingRecords && weekTui) {
      const affected = tuiRows.filter(row => row.date >= week.from && row.date <= week.to && row.status === 'missing');
      gap('tui_attendance', 'Login/logout times need attention on these duties.', 'Correct the listed login/logout times or scheduled window, then refresh. Available hours remain included.', tui.missingRecords,
        affected.map(row => record(row, { reason: row.reason, ...(row.issueKind ? { issueKind: row.issueKind } : {}), scheduledStartTime: row.scheduledStartTime, scheduledEndTime: row.scheduledEndTime,
          actualStartAt: row.actualStartAt, actualEndAt: row.actualEndAt, timezone: row.timezone })));

    }
    if (weekTui && operationsSchedule.source === 'operations') {
      for (const issue of operationsSchedule.issues.filter(issue => issue.blocksAttendance !== false)) gap(`schedule_${issue.date}_${issue.dutyId || issue.route || 'coverage'}`,
        `${issue.date}${issue.route ? ` · Route ${issue.route}` : ''}: ${issue.reason}`,
        issue.operatorName ? `${issue.operatorName}. Review this dated duty in the warehouse. Available scheduled hours remain shown.` : 'Restore this dated duty. Available scheduled hours remain shown.', 1, [record(issue, { reason: issue.reason })]);
    } else if (weekTui && !contractCore && !known(commitment.hours)) gap('contract_hours', 'A weekly contracted-hours target could not be established.', commitment.basis);
    else if (weekTui && !contractCore && !commitment.historical) gap('historical_commitment', commitment.basis, 'Confirm the dated weekly supply commitment before determining incentive attainment.');
    if (hours.missing && weekTerms.some(term => ['hour', 'online hour'].includes(engineFields(term.schedule).rules.model))) gap('hours_missing', 'Some activity has no usable system utilization or online hours.', 'Complete the missing actual-hours records in the warehouse.', hours.missing, facts.filter(row => row.date >= week.from && row.date <= week.to && observedHours([row], uber).missing).map(row => record(row, { field: uber ? 'Online hours' : 'System utilization hours', reason: 'Hours are not reported for this duty.' })));
    if (hours.provisional) gap('provisional_activity', 'Some Uber driver-day reports are provisional.', 'Wait for complete source reports.', hours.provisional);
    return { ...week, ...(holiday ? { holiday } : {}), contractedHours: commitment.hours, reportedHours: hours.hours, reportedServiceHours: hours.serviceHours,
      tui, qualifyingHours: tui.hours, ...(standby.length ? { standby } : {}),
      ...(includeAdditionalService && weekTui ? { coreRouteHours: tui.coreHours, additionalRouteHours: tui.additionalHours,
        additionalHoursToCore: 0, additionalRevenueHours: tui.additionalHours } : {}),
      reportedAttainment: known(hours.hours) && commitment.hours > 0 ? hours.hours / commitment.hours : null,
      availableTuiAttainment: weekTui && !mixedTui && commitment.historical && commitment.hours > 0 && known(tui.hours) ? tuiAttainment(tui.hours, commitment.hours) : null,
      attainment: !weekTui ? known(hours.hours) && commitment.hours > 0 && (commitment.source !== 'operations' || commitment.historical) ? hours.hours / commitment.hours : null
        : !mixedTui && tui.complete && commitment.historical && attendanceEstablished && commitment.hours > 0 && known(tui.hours) ? tuiAttainment(tui.hours, commitment.hours) : null,
      tier: weekTerms.length && !weekTui ? 'Not applicable' : 'Eligibility review',
      hoursBasis: hours.basis, missingHours: hours.missing, commitment, operationsSchedule: contractCore || sourceTarget ? operationsSchedule : undefined,
      indicative: !commitment.historical || !!hours.missing || !!hours.provisional };
  });
  // A missing weekly input already identifies the exact affected duty/terms.
  // Do not repeat its consequence against every otherwise complete trip duty.
  const tuiGapWeeks = new Set(weekly.filter(week => [...gaps.values()].some(issue =>
    /^(contract_core|orion_contract_hours|compass_contract_hours|holiday_target|tui_period_scope|tui_attendance|contract_hours|historical_commitment|schedule_)/.test(issue.code)
    && issue.records.some(row => row.date <= week.to && (row.through || row.date) >= week.from))).map(week => week.from));
  const lines = [], tripDetails = [], seenMileage = new Set();
  const unpriced = new Set();
  for (const fact of facts) {
    // Track service separately from money. Missing terms, classification or
    // quantities must not remove a duty from the provider's financial view.
    if (standard) unpriced.add(fact);
    const factTripStart = tripDetails.length;
    const schedule = terms.find((row) => row.from <= fact.date && row.through >= fact.date)?.schedule;
    const fields = schedule ? engineFields(schedule) : null;
    const rules = fields?.rules;
    const model = rules?.model !== 'review' ? rules?.model : null;
    if (!model) {
      if (schedule?.id.startsWith('div5')) gap('service_classification', 'Division 5 needs CCCTA / One Seat and wheelchair / sedan classification.', 'Connect dated service and capacity categories before applying the corresponding rate.');
      else if (schedule) gap('calculation_model', 'This engine needs a supported calculation method.', 'Configure its method and rate purposes. Earnings-offset and classified service rules still need their applicable contract inputs.');
      continue;
    }
    const unit = model, unitLabel = unit === 'distance' ? 'trip' : unit;
    if ((uber && unit === 'hour') || (!uber && unit === 'online hour')) { gap('hours_model', 'The engine hours method does not match this division.', 'Use online hours for Uber and system utilization hours for standard service.'); continue; }
    const rate = rateFor(schedule, 'core', unitLabel);
    if (rate === null) { gap('core_rate', 'The engine core rate is missing or has an incompatible unit.', `Enter the core rate per ${unitLabel} in profile setup.`, 1, [record(fact, { field: 'Core rate', reason: `A core rate per ${unitLabel} is missing for this date.` })]); continue; }
    const hours = observedHours([fact], unit === 'online hour');
    const quantity = unit === 'trip' || unit === 'distance' ? fact.completedTrips : hours.hours;
    if (!known(quantity)) { gap('missing_units', 'Some activity has no usable quantity for the selected rate.', 'Complete the missing quantity for this duty.', 1, [record(fact, { field: unitLabel, reason: `The quantity of ${unitLabel}s is unavailable.` })]); continue; }
    let amountCents = multiplyCents(rate, quantity), mileageCents = 0, missingMiles = 0;
    const distanceTui = tuiActive(schedule) && fields.tui.method === 'distance_bands';
    const week = weekly.find(row => fact.date >= row.from && fact.date <= row.to);
    const standbyReview = week?.standby?.some(row => row.operatorId === fact.operatorId);
    const attainedTier = distanceTui && !standbyReview ? attainedDistanceTier(fields, week?.attainment) : null;
    let earnedIncentiveCents = !tuiActive(schedule) ? 0 : distanceTui && !standbyReview && Number.isFinite(week?.attainment) && !uber ? 0 : null;
    const topTier = distanceTui ? fields.tui.tiers.at(-1) : null;
    let distanceTopUpCents = topTier && ['baseCents', 'middleCents', 'mileCents'].every((key) => Number.isSafeInteger(topTier[key])) ? 0 : null;
    if (amountCents === null) { gap('amount_overflow', 'A calculation exceeds supported monetary precision.', 'Review the source quantity and rate.'); continue; }
    if (unit === 'distance' && quantity > 0) {
      const mileage = mileageFor(fact), trips = mileage.trips;
      const perMile = rateFor(schedule, 'excess_mile', 'mile');
      const middle = rateFor(schedule, 'middle_band', 'trip');
      const measured = trips.filter((trip) => known(trip.miles) && !seenMileage.has(`${fact.date}:${trip.id}`));
      if (trips.length <= quantity && middle !== null && middle >= rate && perMile !== null && perMile >= 0) {
        let measuredCount = 0;
        for (const trip of measured) {
          const fare = distanceCoreFare(rules, rate, middle, perMile, trip.miles, mileageCents);
          if (fare === null) continue;
          let tripIncentiveCents = earnedIncentiveCents === null ? null : 0;
          if (earnedIncentiveCents !== null && attainedTier) {
            const earnedFare = tierTripCents(rules, attainedTier, trip.miles);
            earnedIncentiveCents = Number.isSafeInteger(earnedFare) && earnedFare >= fare && Number.isSafeInteger(earnedIncentiveCents + earnedFare - fare) ? earnedIncentiveCents + earnedFare - fare : null;
            tripIncentiveCents = Number.isSafeInteger(earnedFare) && earnedFare >= fare ? earnedFare - fare : null;
          }
          if (distanceTopUpCents !== null) {
            const topExtra = multiplyCents(topTier.mileCents, Math.max(0, trip.miles - rules.flatMiles));
            const topFare = trip.miles <= rules.baseMiles ? topTier.baseCents : topExtra === null ? null : topTier.middleCents + topExtra;
            distanceTopUpCents = Number.isSafeInteger(topFare) && topFare >= fare && Number.isSafeInteger(distanceTopUpCents + topFare - fare) ? distanceTopUpCents + topFare - fare : null;
          }
          mileageCents += fare - rate; seenMileage.add(`${fact.date}:${trip.id}`);
          if (includeAdditionalService) tripDetails.push({ sourceId: trip.id, date: fact.date, operatorId: fact.operatorId,
            route: fact.route, miles: trip.miles, band: trip.miles <= rules.baseMiles ? `0-${rules.baseMiles} mi` : trip.miles <= rules.flatMiles ? `>${rules.baseMiles}-${rules.flatMiles} mi` : `Over ${rules.flatMiles} mi`,
            pickupAt: trip.pickupAt, dropoffAt: trip.dropoffAt, timezone: snapshot.division.timezone,
            coreCents: fare, incentiveCents: tripIncentiveCents, tier: tripIncentiveCents === null ? null : attainedTier?.minPercent || 0 });
          measuredCount++;
        }
        missingMiles = quantity - measuredCount;
        if (includeAdditionalService) for (const trip of trips.filter(row => row.id && !known(row.miles) && !seenMileage.has(`${fact.date}:${row.id}`))) {
          tripDetails.push({ sourceId: trip.id, date: fact.date, operatorId: fact.operatorId, route: fact.route,
            miles: null, band: 'Unresolved', pickupAt: trip.pickupAt, dropoffAt: trip.dropoffAt, timezone: snapshot.division.timezone,
            coreCents: rate, incentiveCents: null, tier: null });
          seenMileage.add(`${fact.date}:${trip.id}`);
        }
      } else missingMiles = quantity;
      amountCents += mileageCents;
      if (missingMiles) {
        const rateProblem = middle === null || middle < rate || perMile === null || perMile < 0;
        const countProblem = trips.length > quantity;
        const affected = trips.filter(trip => rateProblem || countProblem || !known(trip.miles)).map(trip => record(fact, {
          tripId: trip.id, miles: trip.miles, field: rateProblem ? 'Mileage-band rate' : 'Trip mileage',
          reason: rateProblem ? 'The middle-band fare or excess-mile rate is missing or invalid.' : countProblem ? `This duty reports ${quantity} completed trips but has ${trips.length} distinct matched trip records.` : trip.reason,
          evidence: trip.evidence,
        }));
        if (trips.length < quantity || !affected.length) affected.push(record(fact, { field: 'Trip list', reason: mileage.reason || `This duty reports ${quantity} completed trips but has ${trips.length} matched trip records.`, expectedTrips: quantity, matchedTrips: trips.length }));
        gap(rateProblem ? 'mileage_rate' : 'trip_mileage', rateProblem ? 'Mileage-band rates need attention.' : 'Completed trip mileage needs attention.',
          rateProblem ? 'Complete the middle-band fare and excess-mile rate in profile setup.' : 'Correct or refresh the listed trip records. These trips currently contribute the minimum trip core only.', missingMiles, affected);
      }
      if (missingMiles) distanceTopUpCents = null;
      if (missingMiles && attainedTier) earnedIncentiveCents = null;
    }
    if (!Number.isSafeInteger(amountCents)) { gap('amount_overflow', 'A calculation exceeds supported monetary precision.', 'Review the source quantity and rate.'); continue; }
    const maximumTopUp = tuiActive(schedule) ? rateFor(schedule, 'incentive', unitLabel) : null;
    // Hourly incentive illustrations must use the same clipped attendance as
    // TUI. Missing windows never fall back to revenue or online-hour totals.
    const attendance = tuiRows.find((row) => row.factId === fact.id);
    const incentiveQuantity = tuiActive(schedule) && ['hour', 'online hour'].includes(unit) ? attendance?.hours : quantity;
    if (distanceTui && distanceTopUpCents === null && !(includeAdditionalService && missingMiles)) gap('tui_tier_inputs', 'The TUI tier illustration needs complete mileage and tier rates.', 'Complete the listed tier rates or trip-mileage items. No flat top-up is substituted.', 1, [record(fact, { reason: missingMiles ? `${missingMiles} trip(s) on this duty have unresolved mileage; see the trip items.` : 'The highest TUI tier has missing or invalid fare amounts.' })]);
    const duplicateTuiGap = includeAdditionalService && (missingMiles || distanceTopUpCents === null
      || !Number.isFinite(week?.attainment) && tuiGapWeeks.has(week?.from));
    if (distanceTui && !standbyReview && earnedIncentiveCents === null && !duplicateTuiGap) gap('tui_earned_inputs', 'Earned TUI needs complete weekly service times, contracted windows and applicable mileage tier rates.', 'Resolve the listed service times, weekly target or tier-rate items, then refresh.', 1, [record(fact, { reason: !Number.isFinite(week?.attainment) ? `TUI service hours or the contracted target is unresolved for the week beginning ${week?.from || fact.date}.` : 'Applicable TUI mileage fares are incomplete for this duty.' })]);
    if (earnedIncentiveCents === null) for (const trip of tripDetails.slice(factTripStart)) { trip.incentiveCents = null; trip.tier = null; }
    if (standard && (quantity > 0 || !(fact.completedTrips > 0 || fact.revenueHours > 0 || fact.serviceHours > 0))) unpriced.delete(fact);
    lines.push({ date: fact.date, operatorId: fact.operatorId, scheduleId: schedule.id, revisionId: schedule.revisionId,
      ...(lynxTrip && standbyReview ? { actualStartAt:fact.attendance?.actualStartAt || null } : {}),
      ...(schedule.rateAmendmentId ? { rateAmendmentId: schedule.rateAmendmentId } : {}),
      quantity, unit: unitLabel, rateCents: rate, amountCents, mileageCents, missingMiles,
      earnedIncentiveCents, attainedTier: attainedTier?.minPercent ?? null,
      maximumTopUpCents: distanceTui ? distanceTopUpCents : maximumTopUp === null ? null : multiplyCents(maximumTopUp, incentiveQuantity),
      fuelPotentialCents: rateFor(schedule, 'fuel', 'completed trip') !== null && ['trip', 'distance'].includes(unit) ? multiplyCents(rateFor(schedule, 'fuel', 'completed trip'), quantity) : null,
      basis: unit === 'distance' ? 'Completed trips with available mileage bands' : unit === 'trip' ? 'Reported completed trips' : hours.basis });
  }
  for (const { schedule } of activeTerms) {
    if (tuiActive(schedule) && (uber || engineFields(schedule).tui.method !== 'distance_bands')) gap('incentive_eligibility', 'This incentive method still needs structured eligibility rules and the required reported inputs.', 'Configure the applicable contract thresholds and source evidence before this incentive can be calculated. Accounting cannot override the amount.');
    if (uber) gap('uber_qualification', 'Online hours alone do not establish the contract’s service window, area or authorization conditions.', 'Validate the division-specific Uber requirements before converting the hourly estimate into guaranteed pay.');
    else if (engineFields(schedule).rules.model === 'hour') gap('hour_qualification', 'The hourly estimate uses reported system utilization hours.', 'Reconcile contract-available hours, pauses / breaks and authorized excess or bonus work.');
    if (schedule.id.startsWith('div10-') && !uber) gap('day_night_scope', 'Daytime and nighttime activity must match the selected service agreement.', 'Confirm the dated service scope; the estimate uses the selected Schedule A.');
    if (schedule.reviewNotes?.length) gap('contract_review', 'The Schedule A contains clauses or version differences flagged for review.', 'Resolve the source review notes in Calculation Engine.');
  }
  if (data.financial.status !== 'available') gap('financial_source', 'Financial adjustments are unavailable.', 'Restore the financial source connection.');
  if (data.financial.tollCoverage?.status === 'partial') gap('toll_history', data.financial.tollCoverage.reason, 'Restore the missing historical toll records in the warehouse, then sync this VDP.');
  const adjustmentRecord = row => record(row, { reference: row.reference || row.id, field: row.type || 'Adjustment', amountCents: row.amountCents, treatment: row.treatment, reason: row.reason });
  if (data.financial.ownershipReview) gap('financial_ownership', 'Some adjustments have no unique historical provider match.', 'Confirm the dated provider assignment for this adjustment.', data.financial.ownershipReview, (data.financial.ownershipRecords || []).map(adjustmentRecord));
  if (data.financial.sourceReview || data.financial.missingIdentity) gap('financial_review', 'Some financial records have missing identity, amount or period evidence.', 'Check the listed transaction and resolve its matching evidence.', data.financial.sourceReview + data.financial.missingIdentity, (data.financial.reviewRecords || []).map(adjustmentRecord));
  if (uber && !data.financial.uberTollSourceAvailable) gap('uber_toll_feed', 'A dedicated Uber toll-refund feed is not available for this division.', 'Connect the division-specific refund report; no refund amount is assumed.');
  const lease = calculateLeases({ data: { ...data, weekly }, snapshot, input: leaseInput, gap });
  if (data.totals.tollExpensesCents && !includeAdditionalService) gap('toll_treatment', 'Verified toll expenses have not been classified as provider deductions.', 'Confirm contractual treatment; expenses remain separate from credits and deductions.');
  const earnings = uber ? payee.type === 'operator' ? uberEarnings(inputs, snapshot.facts, `operator:${payee.id}`, (fact) => payee.sourceProviderIds.includes(fact.providerId) ? `operator:${fact.operatorId}` : `provider:${fact.providerId}`) : uberEarnings(inputs, snapshot.facts, providerId) : null;
  if (earnings?.totals.some((row) => row.provisional)) gap('uber_earnings_provisional', 'Some reported Uber earnings come from provisional batches.', 'Refresh after the source reports are complete. These earnings remain reference amounts outside the subtotal.');
  if (earnings?.totals.some((row) => row.currency === 'Unreported')) gap('uber_currency', 'Uber earnings reports do not identify a currency.', 'Confirm the report currency. These amounts are shown separately and excluded from USD totals.');
  if (earnings?.unresolved) gap('uber_earnings_identity', 'Some Uber earnings have conflicting or incomplete transaction evidence.', 'Resolve excluded source earnings records.', earnings.unresolved);
  if (snapshot.division.code === 'DIV_6') applyStandby(weekly,lines);
  const estimatedCoreCents = facts.length || lines.length ? sumKnown(lines, 'amountCents') : 0;
  const fuel = calculateFuel({ facts, terms, prices: fuelPrices, adjustments: data.adjustments, financialAvailable: data.financial.status === 'available', gap });
  const earnedIncentiveCents = sumKnown(lines, 'earnedIncentiveCents');
  if (earnedIncentiveCents === null && lines.some(line => Number.isSafeInteger(line.earnedIncentiveCents))) gap('amount_overflow', 'The incentive total exceeds supported monetary precision.', 'Review the reported quantities and dated tier rates.');
  const returnedTickets = snapshot.division.code === 'DIV_6'
    ? ticketDeductions(inputs?.lynx?.tickets, snapshot, { ...payee, name: payee.name || data.provider.name }, facts, gap) : null;
  if (returnedTickets?.totals.cash && data.adjustments?.some(row => row.treatment === 'deduction' &&
      /\b(cash|fares?|ticket collection)\b/i.test([row.type,row.description].join(' ')))) {
    returnedTickets.overlap = true;
    gap('returned_tickets_overlap','A reported deduction may already include collected fares.',
      'Reconcile the existing deduction before applying the ticket amount.');
  }
  const knownSubtotalCents = estimatedCoreCents !== null && Number.isSafeInteger(data.totals.creditsCents) && Number.isSafeInteger(data.totals.deductionsCents) ? estimatedCoreCents + (earnedIncentiveCents || 0) + (fuel.amountCents || 0) + data.totals.creditsCents - data.totals.deductionsCents - (lease.amountCents || 0) - (returnedTickets?.overlap ? 0 : returnedTickets?.totals.cash || 0) : null;
  const summarize = (selected) => ({ estimatedCoreCents: sumKnown(selected, 'amountCents'), earnedIncentiveCents: sumKnown(selected, 'earnedIncentiveCents'),
    incentiveComplete: selected.length > 0 && selected.every(line => Number.isSafeInteger(line.earnedIncentiveCents)),
    maximumTopUpCents: sumKnown(selected, 'maximumTopUpCents'), missingMiles: selected.reduce((sum, row) => sum + row.missingMiles, 0) });
  const operators = data.operators.filter(row => facts.some(fact => fact.operatorId === row.id) || data.adjustments.some(item => item.operatorId === row.id)).map((row) => ({ ...row, calculation: summarize(lines.filter((line) => line.operatorId === row.id)), hours: observedHours(facts.filter((fact) => fact.operatorId === row.id), uber), tui: summarizeTui(tuiRows.filter((fact) => fact.operatorId === row.id)) }));
  const daily = data.daily.filter(row => facts.some(fact => fact.date === row.date)).map((row) => ({ ...row, calculation: summarize(lines.filter((line) => line.date === row.date)), hours: observedHours(facts.filter((fact) => fact.date === row.date), uber), tui: summarizeTui(tuiRows.filter((fact) => fact.date === row.date)) }));
  const enrichedWeekly = weekly.map((week) => {
    const selected = lines.filter(line => line.date >= week.from && line.date <= week.to);
    const tiers = [...new Set(selected.filter(line => line.earnedIncentiveCents !== null).map(line => line.attainedTier).filter(value => value !== null))];
    const distance = terms.filter(term => term.from <= week.to && term.through >= week.from).every(term => !tuiActive(term.schedule) || engineFields(term.schedule).tui.method === 'distance_bands');
    return { ...week, tier: distance && Number.isFinite(week.attainment) && selected.length && selected.every(line => line.earnedIncentiveCents !== null) ? tiers.length ? `${tiers.join(' / ')}% TUI tier` : 'Core rate' : week.tier, calculation: summarize(selected) };
  });
  const grouped = new Map();
  for (const line of lines) {
    const key = [line.date, line.operatorId, line.scheduleId, line.revisionId, line.unit, line.rateCents, lynxTrip ? line.basis : ''].join(':');
    const current = grouped.get(key);
    if (!current) grouped.set(key, { ...line });
    else { current.quantity += line.quantity; current.amountCents = current.amountCents === null || line.amountCents === null ? null : current.amountCents + line.amountCents; current.mileageCents += line.mileageCents; current.missingMiles += line.missingMiles; for (const field of ['maximumTopUpCents', 'fuelPotentialCents', 'earnedIncentiveCents']) current[field] = current[field] !== null && line[field] !== null ? current[field] + line[field] : null; }
  }
  const unpricedDays = new Map();
  for (const fact of unpriced) {
    const key = JSON.stringify([fact.date, fact.operatorId]);
    const day = unpricedDays.get(key) || { date: fact.date, operatorId: fact.operatorId, trips: null, hours: null };
    if (known(fact.completedTrips)) day.trips = (day.trips ?? 0) + fact.completedTrips;
    if (known(fact.revenueHours)) day.hours = (day.hours ?? 0) + fact.revenueHours;
    unpricedDays.set(key, day);
  }
  const result = { ...data, ...(returnedTickets ? { returnedTickets } : {}), ...(includeAdditionalService && inputs?.holidayCalculation ? { holidayCalculation: inputs.holidayCalculation } : {}), activity: { serviceRecords: facts.length }, leaseFrequency: 'weekly', totals: { ...data.totals, leaseCents: lease.amountCents },
    ...(useSourceHours ? { sourceChecks: useCompassHours ? { compassContractHours: !!inputs?.master && Array.isArray(inputs.revisions)
      && (payee.type !== 'provider' || !!inputs.master.providerHours && !weeklyTargets.some(row => row.providerHoursUnavailable)) }
      : { orionContractHours: weeklyTargets.every(row => row.source === 'contract_amendment' || (inputs?.orionCommitments?.available === true && !row.checkIncomplete)) } } : {}),
    leaseReferences: (data.leaseReferences || []).map((row) => ({ ...row, frequency: 'weekly', frequencyBasis: 'project_rule' })),
    weekly: enrichedWeekly, operators, daily,
    calculation: { version: useCompassHours ? 17 : 15, ...(includeAdditionalService ? { additionalServicePolicy: 'div13_incentive_windows_v2', tripDetails: statementTripDetails(tripDetails), tripDetailsComplete: lines.length === facts.length && lines.every(line => !line.missingMiles) } : {}), status: estimatedCoreCents === null ? 'blocked' : [...gaps.values()].some(row => row.severity !== 'warning') ? 'partial' : 'ready', estimatedCoreCents, earnedIncentiveCents, lease,
      incentiveComplete: lines.length > 0 && lines.length === facts.length && lines.every(line => Number.isSafeInteger(line.earnedIncentiveCents)),
      knownSubtotalCents: Number.isSafeInteger(knownSubtotalCents) ? knownSubtotalCents : null,
      maximumTopUpCents: sumKnown(lines, 'maximumTopUpCents'), fuelPotentialCents: sumKnown(lines, 'fuelPotentialCents'), fuel, earnings,
      ...(standard ? { unpricedService: [...unpricedDays.values()] } : {}),
      lines: [...grouped.values()], gaps: [...gaps.values()],
      tui: tuiApplicable ? { ...summarizeTui(tuiRows), rows: tuiRows.map(({ intervals, loggedIntervals, outsideIntervals, breakIntervals, ...row }) => ({ ...row, operatorName: snapshot.operators.find((operator) => operator.id === row.operatorId)?.name || 'Unmatched operator' })) } : null,
      basis: 'Draft calculation from reported activity, selected dated rates and supported Orion lease deductions. Estimates exclude unverified incentives, unresolved lease charges, expense treatment and other identified gaps.' },
  };
  if (!hasStatementData(result)) result.calculation = { ...result.calculation, status: 'no_activity', gaps: [] };
  return result;
}
