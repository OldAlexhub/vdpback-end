import { currentCalendarDate } from './pay-cycles.js';
import { compassOtpReader, compassPickupOutcome, compassOtpIncluded } from './compass-otp.js';
import { summarizeUber, UBER_FIELDS } from './uber-performance.js';
import { connectReportedVehicles, vehicleBelongsToProvider } from './vehicle-connections.js';
import { publishedSchedules } from './operations-commitment.js';
import { compassPerformanceFacts, compassScheduleEntries } from './compass-performance.js';
import { reconcileReviewedOwnership } from './reviewed-handover-ownership.js';

export const historyStartDate = (serviceType) => serviceType === 'uber' ? '2026-09-28' : '2026-10-01';

export const id = (value) => value == null ? null : String(value._id || value);
const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const day = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] || 0), 0);
const inPeriod = (date, period) => date >= period.from && date <= period.to;
const natural = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }) || a.id.localeCompare(b.id);

export function reportingPeriod(query = {}, now = new Date(), serviceType = 'standard') {
  const today = currentCalendarDate(now);
  const firstDate = historyStartDate(serviceType);
  if (query.from === undefined && query.to === undefined) return {
    from: firstDate, to: today,
  };
  const valid = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!valid(query.from) || !valid(query.to) || query.from > query.to || query.from < firstDate || query.to > today) {
    throw new RangeError(`Choose valid start and end dates between ${firstDate} and ${today}.`);
  }
  return { from: query.from, to: query.to };
}

// Mirrors the warehouse's otpMetrics rule: use event counts first, otherwise
// weight a published percentage by completed trips. Never average percentages.
function otpContribution(metrics = {}) {
  for (const [onTime, eligible] of [[metrics.otpOnTimeCount, metrics.otpEligibleCount], [metrics.otpOnTimeRequests, metrics.otpEligibleRequests]]) {
    if (number(onTime) !== null && number(eligible) !== null && onTime <= eligible) return { numerator: onTime, denominator: eligible, estimated: false, reported: true };
  }
  if (number(metrics.completedTrips) > 0 && number(metrics.otpPct) !== null && metrics.otpPct <= 1) {
    return { numerator: metrics.otpPct * metrics.completedTrips, denominator: metrics.completedTrips, estimated: true, reported: true };
  }
  return { numerator: 0, denominator: 0, estimated: false, reported: false };
}

// One aggregation for reporting and invoice review. Keep published counts and
// their denominator; detailed manifests and mileage never replace these totals.
export function publishedOtp(facts) {
  const reported = facts.filter(fact => fact.otp?.reported === true || fact.otp?.denominator > 0);
  const numerator = reported.reduce((total, fact) => total + fact.otp.numerator, 0);
  const denominator = reported.reduce((total, fact) => total + fact.otp.denominator, 0);
  const estimated = reported.some(fact => fact.otp.estimated);
  const expectedTrips = facts.every(fact => number(fact.completedTrips) !== null) ? sum(facts, 'completedTrips') : null;
  const repairPendingTrips = sum(facts, 'otpRepairPendingTrips');
  const bases = [...new Set(facts.map(fact => fact.otpBasis).filter(Boolean))].sort();
  const populations = [...new Set(facts.map(fact => fact.otpPopulation).filter(Boolean))].sort();
  const missingTrips = facts.reduce((total, fact) => total + (fact.otp?.missingTrips || 0), 0);
  const excludedTrips = facts.reduce((total, fact) => total + (fact.otp?.excludedTrips || 0), 0);
  const definitions = [...new Map(facts.filter(fact => fact.otp?.policy).map(fact => {
    const value = { policy: fact.otp.policy, pickupWindowMinutes: fact.otp.evidence.pickupWindowMinutes, sparePickupOtpPopulation: fact.otp.evidence.sparePickupOtpPopulation };
    return [JSON.stringify(value), value];
  })).values()];
  return { value: denominator > 0 ? numerator / denominator : null, numerator, denominator, estimated,
    expectedTrips, expectedEligibleTrips: facts.every(fact => fact.otp?.policy) ? denominator + missingTrips : expectedTrips,
    reportedDuties: reported.length, totalDuties: facts.length, repairPendingTrips, missingTrips, excludedTrips, bases, populations, definitions,
    complete: facts.length > 0 && reported.length === facts.length && !estimated && !repairPendingTrips && expectedTrips !== null
      && facts.every(fact => fact.otp.complete ?? fact.otp.denominator === fact.completedTrips) };
}

function uploadedDriver(source, component) {
  if (['ecolane', 'rideco', 'pivit'].includes(source)) return true;
  if (source !== 'spare') return false;
  if (component.assignmentMode) return component.assignmentMode === 'uploaded_driver';
  if (component.sourceFormat) return component.sourceFormat === 'spare_kpi_otp_ap';
  return Boolean(component.sourceDutyId || component.sourceServiceCompany || component.sourceProvider);
}

function assignmentFor(entry, component) {
  if (entry.assignmentOverride) return entry.assignmentOverride;
  if (component.assignmentOverride) return component.assignmentOverride;
  if (uploadedDriver(entry.source, component)) {
    const matched = { operator: component.matchedOperator, provider: component.matchedProvider, vehicle: component.matchedVehicle };
    const dated = component.assignment;
    // The published component's own dated assignment can fill an absent link
    // only when every supplied identity agrees. Never use today's roster.
    const explicitlyUnmatched = Object.hasOwn(component, 'matchedOperator') && !matched.operator
      || Object.hasOwn(component, 'matchedProvider') && !matched.provider;
    const compatible = dated && !explicitlyUnmatched && (!matched.operator || id(matched.operator) === id(dated.operator))
      && (!matched.provider || id(matched.provider) === id(dated.provider));
    return compatible ? { operator: matched.operator || dated.operator, provider: matched.provider || dated.provider, vehicle: matched.vehicle || dated.vehicle } : matched;
  }
  return component.assignment?.operator ? component.assignment : entry.deployment || {};
}

function resolver(records) {
  const recordsById = new Map(records.map((record) => [id(record), record]));
  return (value) => {
    let key = id(value);
    const seen = new Set();
    while (recordsById.get(key)?.mergedInto && recordsById.has(id(recordsById.get(key).mergedInto)) && !seen.has(key)) {
      seen.add(key); key = id(recordsById.get(key).mergedInto);
    }
    return key;
  };
}

const eventKind = (label) => ({ 'Late to First': 'lateToFirst', 'Late Deploy': 'lateDeploy',
  'Early Route Closure': 'closures', 'Closed to Cover Another Route': 'closures' }[label] || 'other');

export function summarizePerformance(facts, events) {
  const knownTrips = facts.filter((fact) => fact.completedTrips !== null);
  const otp = publishedOtp(facts);
  const eventCount = (kind) => events.filter((event) => event.kind === kind).length;
  const observed = facts.some((fact) => fact.source !== 'uber');
  return {
    uber: summarizeUber(facts),
    completedTrips: knownTrips.length ? sum(knownTrips, 'completedTrips') : null,
    revenueHours: facts.some(fact => number(fact.revenueHours) !== null) ? facts.reduce((total, fact) => total + (number(fact.revenueHours) || 0), 0) : null,
    missingHourRecords: facts.filter(fact => number(fact.revenueHours) === null).length,
    otpPct: otp.value,
    otpEligible: otp.denominator, otpEstimated: otp.estimated,
    otpOnTime: otp.numerator, otpBasis: otp.bases, otpPopulation: otp.populations,
    otpSource: observed ? 'Compass' : null,
    otpDefinitions: otp.definitions,
    otpCoverage: { complete: otp.complete, reportedDuties: otp.reportedDuties, totalDuties: otp.totalDuties, missingTrips: otp.missingTrips, excludedTrips: otp.excludedTrips },
    otpMissingRecords: facts.filter((fact) => fact.completedTrips > 0 && fact.otp?.complete !== true && (!fact.otp?.denominator || fact.otp?.missingTrips > 0)).length,
    otpRepairPendingTrips: sum(facts, 'otpRepairPendingTrips'),
    missingTripRecords: facts.length - knownTrips.length,
    lateToFirst: eventCount('lateToFirst') || (observed ? 0 : null),
    lateDeploy: eventCount('lateDeploy') || (observed ? 0 : null),
    closures: eventCount('closures') || (observed ? 0 : null),
    daysReported: new Set(facts.map((fact) => fact.date)).size,
    provisionalRecords: facts.filter((fact) => fact.provisional).length,
  };
}

export function buildWarehouseSnapshot(raw, period) {
  const divisionId = id(raw.division);
  const readCompassOtp = raw.compassPerformance ? () => ({}) : compassOtpReader(raw, period);
  const resolveOperator = resolver(raw.operators);
  const resolveVehicle = resolver(raw.vehicles);
  const vehicleIdentity = (value) => String(value || '').trim().toLowerCase();
  const uberVehicleIds = (evidence) => [...new Set((evidence?.vehicles || []).flatMap((vehicle) => {
    const uuid = vehicleIdentity(vehicle.vehicleUuid), plate = vehicleIdentity(vehicle.licensePlate);
    const matches = raw.vehicles.filter((record) => id(record.division) === divisionId && (uuid
      ? vehicleIdentity(record.uberVehicleUuid) === uuid : plate && vehicleIdentity(record.plate) === plate));
    const retained = [...new Set(matches.map(resolveVehicle))];
    return retained.length === 1 ? retained : [];
  }))];
  const factsByKey = new Map();
  const compassFacts = compassPerformanceFacts(raw.compassPerformance || [], resolveOperator, resolveVehicle);
  const compassByKey = new Map(compassFacts.map(fact => [JSON.stringify([fact.entryId, fact.sourceRecordKey]), fact]));
  for (const fact of compassFacts) factsByKey.set(fact.id, fact);
  for (const entry of [...(raw.division.type === 'uber' ? [] : raw.entries)].sort((a, b) => +new Date(a.updatedAt || 0) - +new Date(b.updatedAt || 0))) {
    if (id(entry.division) !== divisionId || !inPeriod(entry.date, period)) continue;
    const components = entry.components?.length ? entry.components : [entry.metrics || {}];
    // Entry-wide attribution is identical for every component.
    const assignments = new Set(components.map(part => resolveOperator(assignmentFor(entry, part).operator)).filter(Boolean));
    const duties = new Set(components.map(part => id(part.actualOperations?.runCutDay || part.assignment?.runCutDay || entry.deployment?.runCutDay) || part.sourceDutyId).filter(Boolean));
    components.forEach((component, index) => {
      const assignment = assignmentFor(entry, component);
      const operations = component.actualOperations || entry.actualOperations || {};
      const dutyId = id(operations.runCutDay || component.assignment?.runCutDay || entry.deployment?.runCutDay);
      const publishedDuties = (entry.deployment?.assignments || []).filter((row) => id(row.runCutDay) === dutyId);
      const schedule = { ...(publishedDuties.length === 1 ? publishedDuties[0] : components.length === 1 ? entry.deployment : {}), ...component.assignment };
      const attendanceOperations = component.actualOperations || (components.length === 1 ? entry.actualOperations : null) || {};
      // Source keys identify a confirmed duty across reimports. Row-number-only
      // fallbacks remain scoped to their entry, never to the entire day.
      const sourceKey = component.sourceRecordKey || (component.sourceDutyId ? `duty:${component.sourceDutyId}` : `${id(entry)}:${index}`);
      const key = `${entry.source}:${entry.date}:${sourceKey}`;
      const fact = {
        id: key, entryId: id(entry), date: entry.date, source: entry.source,
        operatorId: resolveOperator(assignment.operator), providerId: id(assignment.provider), vehicleId: resolveVehicle(assignment.vehicle || component.matchedVehicle),
        assignmentOverridden: Boolean(entry.assignmentOverride || component.assignmentOverride),
        routeId: id(entry.route), route: component.sourceRoute || entry.deployment?.canonicalRoute || entry.sourceRouteCodes?.join(', ') || 'Unreported route',
        routeType: entry.deployment?.routeType || null,
        dutyId, runCutId: id(schedule.runCut), sourceDutyId: component.sourceDutyId || null,
        completedTrips: number(component.completedTrips), otp: otpContribution(component),
        otpBasis: component.otpBasis || null, otpPopulation: component.otpPopulation || null,
        serviceHours: number(component.actualOperations?.actualServiceHours) ?? number(component.reportedServiceHours) ?? (components.length === 1 ? number(entry.actualOperations?.actualServiceHours) ?? number(entry.metrics?.reportedServiceHours) : null),
        revenueHours: number(component.actualOperations?.actualRevenueHours) ?? number(component.reportedRevenueHours) ?? (components.length === 1 ? number(entry.actualOperations?.actualRevenueHours) ?? number(entry.metrics?.reportedRevenueHours) : null),
        hoursBasis: component.actualOperations?.revenueHoursBasis || (component.reportedRevenueHours != null ? 'source_reported' : components.length === 1 ? entry.actualOperations?.revenueHoursBasis || 'source_reported' : null),
        attendance: {
          scheduledStartTime: schedule?.startTime || null, scheduledEndTime: schedule?.endTime || null,
          isExtra: attendanceOperations.isExtra === true || schedule?.isExtra === true, status: schedule?.status || null,
          actualStartAt: attendanceOperations.actualStartAt || null, actualEndAt: attendanceOperations.actualEndAt || null,
          serviceHoursBasis: attendanceOperations.serviceHoursBasis || null,
          startEvidence: attendanceOperations.sourceFields?.actualStartLocal || null, endEvidence: attendanceOperations.sourceFields?.actualEndLocal || null,
          breaks: attendanceOperations.sourceFields?.visionLunch?.intervals || [],
        },
        hasTripData: number(component.completedTrips) > 0,
        otpRepairPendingTrips: number(component.otpRepairPendingTrips) || 0,
        outcome: component.operationalOutcome || entry.operationalOutcome || operations.dutyStatus || '',
        lateToFirst: component.assignment?.lateToFirst === true,
        lateDeploy: component.assignment?.lateDeploy === true,
        submissionId: id(operations.submission), provisional: false,
        ...readCompassOtp(entry, component),
      };
      // Route-level late totals belong to a person only when attribution is unique.
      if (assignments.size === 1 && duties.size <= 1) {
        fact.lateToFirst ||= number(entry.deployment?.lateToFirst) > 0;
        fact.lateDeploy ||= number(entry.deployment?.lateDeploy) > 0;
      }
      if (raw.compassPerformance) {
        const componentKey = entry.components?.length ? component.sourceRecordKey || component.sourceDutyId || String(component.sourceRow ?? index) : null;
        const published = compassByKey.get(JSON.stringify([id(entry), componentKey]));
        // Keep the captured contract timing/break evidence only for the same
        // Compass revision. Performance numbers and attribution stay API-owned.
        if (published && entry.updatedAt && +new Date(entry.updatedAt) === +new Date(published.compassPerformance.updatedAt)) published.attendance = fact.attendance;
      } else factsByKey.set(key, fact);
    });
  }
  for (const record of [...raw.uberDays].sort((a, b) => +new Date(a.updatedAt || 0) - +new Date(b.updatedAt || 0))) {
    if (id(record.division) !== divisionId || !inPeriod(record.serviceDate, period)) continue;
    const key = `uber:${id(record.location) || divisionId}:${record.serviceDate}:${record.driverUuid || id(record)}`;
    factsByKey.set(key, { id: key, date: record.serviceDate, source: 'uber', operatorId: resolveOperator(record.operator), providerId: id(record.provider),
      uberDriverUuid: record.driverUuid || null,
      uberLocationId: id(record.location) || null,
      vehicleId: null, routeId: null, route: 'Uber daily activity', dutyId: null, completedTrips: number(record.metrics?.completedTrips),
      vehicleIds: uberVehicleIds(record.evidence),
      uber: Object.fromEntries(UBER_FIELDS.map((field) => [field, number(record.metrics?.[field])])),
      hasTripData: number(record.metrics?.completedTrips) > 0 || number(record.evidence?.tripRecords) > 0 || Boolean(record.evidence?.vehicles?.length),
      otp: otpContribution(), outcome: record.complete === false ? 'Provisional' : 'Reported', provisional: record.complete !== true,
    });
  }
  const { facts, scheduledDuties, reviewedHandovers } = reconcileReviewedOwnership({
    division: raw.division, period, providers: raw.providers, operators: raw.operators, facts: [...factsByKey.values()],
    scheduledDuties: publishedSchedules(raw.compassPerformance ? { ...raw, entries: compassScheduleEntries(raw.compassPerformance, divisionId) } : raw, resolveOperator),
  });
  const submissionFacts = new Map();
  for (const fact of facts) {
    if (!fact.submissionId) continue;
    const key = JSON.stringify([fact.submissionId, fact.source, fact.date]);
    if (!submissionFacts.has(key)) submissionFacts.set(key, []);
    submissionFacts.get(key).push(fact);
  }
  // A confirmed trip record is history even if it was cancelled or its summary
  // total is unavailable. Merely having a duty, roster row or issue is not.
  for (const submission of raw.tripActivity || []) {
    if (id(submission.division) !== divisionId || submission.status !== 'confirmed' || submission.removedAt) continue;
    const submissionId = id(submission);
    for (const row of submission.rows || []) {
      if (!(row.hasTripRecords || row.tripRecords?.length) || row.supersededBy || row.confirmedAction === 'excluded' || ['skipped', 'duplicate'].includes(row.matchStatus) || !inPeriod(row.date, period)) continue;
      const operatorId = resolveOperator(row.operator), dutyId = id(row.runCutDay);
      for (const fact of submissionFacts.get(JSON.stringify([submissionId, submission.source, row.date])) || []) {
        if ((!fact.assignmentOverridden && fact.operatorId !== operatorId)
          || !(fact.sourceDutyId ? fact.sourceDutyId === row.sourceDutyId : fact.dutyId && fact.dutyId === dutyId)) continue;
        fact.hasTripData = true;
        if (row.vehicle) fact.vehicleIds = [...new Set([...(fact.vehicleIds || []), resolveVehicle(row.vehicle)])];
      }
    }
  }
  const activeOperators = new Set(facts.filter((fact) => fact.hasTripData).map((fact) => fact.operatorId));
  const activeProviders = new Set(facts.filter((fact) => fact.hasTripData).map((fact) => fact.providerId));
  const activeVehicles = new Set(facts.filter((fact) => fact.hasTripData).flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])]));
  const eventsByKey = new Map();
  function addEvent(event) {
    const scope = event.dutyId || event.routeId || event.factId || event.id;
    const key = `${event.date}:${scope}:${event.operatorId}:${event.kind === 'other' ? event.label : event.kind}`;
    eventsByKey.set(key, { ...event, id: key });
  }
  for (const fact of facts) {
    for (const [kind, label] of [['lateToFirst', 'Late to First'], ['lateDeploy', 'Late Deploy']]) {
      if (fact[kind]) addEvent({ ...fact, factId: fact.id, kind, label });
    }
    if (eventKind(fact.outcome) === 'closures') addEvent({ ...fact, factId: fact.id, kind: 'closures', label: fact.outcome });
  }
  for (const record of raw.division.type === 'uber' ? [] : raw.issues) {
    const date = day(record.date);
    if (id(record.division) !== divisionId || !inPeriod(date, period)) continue;
    const operatorId = resolveOperator(record.operator);
    if (!operatorId) continue;
    const dutyId = id(record.runCutDay), routeId = id(record.route);
    const matching = facts.filter((fact) => fact.date === date && fact.operatorId === operatorId && (dutyId ? fact.dutyId === dutyId : routeId && fact.routeId === routeId));
    const providers = new Set(matching.map((fact) => fact.providerId).filter(Boolean));
    addEvent({ id: id(record), date, dutyId, routeId, operatorId, providerId: providers.size === 1 ? [...providers][0] : null,
      route: matching[0]?.route || raw.routes.find((route) => id(route) === routeId)?.code || 'Unreported route',
      kind: eventKind(record.disruptionType), label: record.disruptionType || 'Reported event',
    });
  }
  const events = [...eventsByKey.values()].map(({ id: key, date, dutyId, routeId, operatorId, providerId, route, kind, label }) =>
    ({ id: key, date, dutyId, routeId, operatorId, providerId, route, kind, label })).sort((a, b) => b.date.localeCompare(a.date) || a.label.localeCompare(b.label));
  const operatorIds = new Set([...raw.operators.filter((record) => id(record.division) === divisionId).map((record) => resolveOperator(record)), ...facts.map((fact) => fact.operatorId), ...events.map((event) => event.operatorId)]);
  const operatorRecords = new Map(raw.operators.map((record) => [id(record), record]));
  const providerNames = new Map(raw.providers.map((record) => [id(record), record.name]));
  const rosterState = (kind, entityId) => {
    const rows = (raw.rosterStates || []).filter(row => row.kind === kind && id(row.division) === divisionId && row.reconciliation === 'linked'
      && (kind === 'operator' ? resolveOperator(row.entityId) : id(row.entityId)) === entityId);
    const statuses = [...new Set(rows.map(row => String(row.status || '').trim().toUpperCase()).filter(Boolean))];
    return rows.length ? { linked: true, status: statuses.length === 1 ? statuses[0] : 'CONFLICT', observedAt: rows.map(row => row.lastSyncedAt).filter(Boolean).sort().at(-1) || null } : null;
  };
  const operators = [...operatorIds].filter((key) => key && operatorRecords.has(key)).map((key) => {
    const record = operatorRecords.get(key);
    return { id: key, name: record.name || 'Unnamed operator', employeeId: record.employeeId || '', mobile: record.mobile || '',
      eligibilities: record.eligibilities || '', active: record.active !== false, providerId: id(record.provider), providerName: providerNames.get(id(record.provider)) || 'Unassigned provider', roster: rosterState('operator', key),
      hasTripData: activeOperators.has(key),
      activityOnly: id(record.division) !== divisionId,
      summary: summarizePerformance(facts.filter((fact) => fact.operatorId === key), events.filter((event) => event.operatorId === key)),
    };
  }).sort(natural);
  const vehicleIds = new Set([...raw.vehicles.filter((record) => id(record.division) === divisionId).map((record) => resolveVehicle(record)), ...facts.flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])])]);
  let vehicles = raw.vehicles.filter((record) => vehicleIds.has(id(record)) && resolveVehicle(record) === id(record)).map((record) => ({
    id: id(record), name: record.code || 'Unnamed vehicle', make: record.make || '', model: record.model || '', year: record.year || '', plate: record.plate || '', vin: record.vin || '',
    active: record.active !== false, providerId: id(record.provider), providerName: providerNames.get(id(record.provider)) || 'Unassigned provider',
    hasTripData: activeVehicles.has(id(record)),
  })).sort(natural);
  if (raw.division.type === 'uber') vehicles = connectReportedVehicles(vehicles, facts, operators, raw.providers);
  const providerIds = new Set([...operators.map((operator) => operator.providerId), ...vehicles.flatMap((vehicle) => [vehicle.providerId, ...(vehicle.providerIds || [])]), ...facts.map((fact) => fact.providerId)]);
  // Count current and historical connections once. Scanning every fact for
  // every operator/provider pair makes a normal roster need millions of IDs.
  const knownOperators = new Set(operators.map(operator => operator.id));
  const providerOperators = new Map();
  const linkOperator = (providerId, operatorId) => {
    if (!knownOperators.has(operatorId)) return;
    if (!providerOperators.has(providerId)) providerOperators.set(providerId, new Set());
    providerOperators.get(providerId).add(operatorId);
  };
  for (const operator of operators) linkOperator(operator.providerId, operator.id);
  for (const fact of facts) linkOperator(fact.providerId, fact.operatorId);
  const providers = raw.providers.filter((record) => providerIds.has(id(record)) || rosterState('provider', id(record)) || record.uberRegistrations?.some((registration) => id(registration.division) === divisionId)).map((record) => {
    const providerId = id(record);
    return {
      id: providerId, name: record.name || 'Unnamed provider', manager: typeof record.manager === 'string' ? record.manager : '', active: record.active !== false, roster: rosterState('provider', providerId),
      hasTripData: activeProviders.has(providerId), operatorCount: providerOperators.get(providerId)?.size || 0,
      vehicleCount: vehicles.filter((vehicle) => vehicleBelongsToProvider(vehicle, providerId)).length,
      summary: summarizePerformance(facts.filter((fact) => fact.providerId === providerId), events.filter((event) => event.providerId === providerId)),
    };
  }).sort(natural);
  return { division: raw.division, period, providers, operators, vehicles, facts, events, resolveOperator,
    scheduledDuties, ...(reviewedHandovers.length ? { reviewedHandovers } : {}), routes: raw.routes,
    operatorAliases: Object.fromEntries(raw.operators.map((record) => [id(record), resolveOperator(record)])),
    vehicleAliases: Object.fromEntries(raw.vehicles.map((record) => [id(record), resolveVehicle(record)])),
    unassignedRecords: facts.filter((fact) => !knownOperators.has(fact.operatorId)).length,
    refreshedAt: new Date().toISOString(),
  };
}

// The ledger and report totals use the same current Compass pickup rules.
export function pickupTiming(trip, division) {
  return compassPickupOutcome(trip, division).status;
}

export function operatorTrips(snapshot, operatorId, { submissions = [], pivitEntries = [] }, { includeTiming = true } = {}) {
  const facts = snapshot.facts.filter((fact) => fact.operatorId === operatorId);
  const trips = new Map();
  const addTrips = (records, fact, rowKey) => records.forEach((trip, index) => {
    const key = `${fact.source}:${fact.date}:${trip.sourceTripId || `${rowKey}:${trip.sourceRow ?? index}:${trip.sequence ?? index}`}`;
    const instant = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
    trips.set(key, { id: key, reference: trip.sourceTripId || `Row ${trip.sourceRow ?? trip.sequence ?? index + 1}`, date: fact.date,
      route: fact.route, source: fact.source, status: trip.tripStatus || 'unreported',
      requestedPickupAt: instant(trip.requestedPickupAt), scheduledPickupAt: instant(trip.scheduledPickupAt), actualPickupAt: instant(trip.actualPickupAt), actualDropoffAt: instant(trip.actualDropoffAt),
      scheduledPickupTime: trip.scheduledPickupTime || null, actualPickupTime: trip.actualPickupTime || null, actualDropoffTime: trip.actualDropoffTime || null,
      pickupVarianceMinutes: Number.isFinite(trip.pickupVarianceMinutes) ? trip.pickupVarianceMinutes : null,
      ...(includeTiming ? { timing: pickupTiming(trip, snapshot.division), otpIncluded: compassOtpIncluded(trip, snapshot.division) } : {}),
      miles: number(trip.googleCalculatedMileage),
    });
  });
  const activeRows = new Map();
  for (const submission of [...submissions].sort((a, b) => +new Date(a.confirmedAt || 0) - +new Date(b.confirmedAt || 0))) {
    if (id(submission.division) !== id(snapshot.division) || submission.status !== 'confirmed' || submission.removedAt) continue;
    for (const row of submission.rows || []) {
      if (row.supersededBy || row.confirmedAction === 'excluded' || ['skipped', 'duplicate'].includes(row.matchStatus) || !inPeriod(row.date, snapshot.period)) continue;
      const fact = facts.find((candidate) => candidate.source === submission.source && candidate.submissionId === id(submission)
        && candidate.date === row.date && (candidate.assignmentOverridden || snapshot.resolveOperator(row.operator) === operatorId)
        && (candidate.sourceDutyId ? candidate.sourceDutyId === row.sourceDutyId : candidate.dutyId && candidate.dutyId === id(row.runCutDay)));
      if (!fact) continue;
      const dutyKey = `${submission.source}:${row.date}:${id(row.runCutDay) || row.sourceDutyId || row.rowKey}`;
      const previous = activeRows.get(dutyKey);
      const owner = id(submission);
      if (!previous || previous.owner !== owner) activeRows.set(dutyKey, { owner, rows: [] });
      const rowKey = `${dutyKey}:${row.rowKey || row.sourceDutyId || row.sourceRow || 0}`;
      activeRows.get(dutyKey).rows.push({ row, fact, key: rowKey });
    }
  }
  for (const group of activeRows.values()) for (const { row, fact, key } of group.rows) addTrips(row.tripRecords || [], fact, key);
  for (const entry of pivitEntries) {
    if (id(entry.division) !== id(snapshot.division)) continue;
    (entry.components || []).forEach((component, index) => {
      const key = `${entry.source}:${entry.date}:${component.sourceRecordKey || (component.sourceDutyId ? `duty:${component.sourceDutyId}` : `${id(entry)}:${index}`)}`;
      const componentKey = component.sourceRecordKey || component.sourceDutyId || String(component.sourceRow ?? index);
      const fact = facts.find((candidate) => candidate.entryId === id(entry) && candidate.date === entry.date
        && (candidate.compassPerformance ? candidate.sourceRecordKey === componentKey : candidate.id === key));
      if (fact) addTrips(component.sourceFields?.tripRecords || [], fact, key);
    });
  }
  return [...trips.values()].sort((a, b) => b.date.localeCompare(a.date) || (a.actualPickupAt || a.scheduledPickupAt || '').localeCompare(b.actualPickupAt || b.scheduledPickupAt || '') || a.id.localeCompare(b.id));
}
