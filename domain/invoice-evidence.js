import { paratransitKpis } from './invoice-kpis.js';
import { createHash } from 'node:crypto';
import { publishedOtp } from './warehouse-performance.js';

const sid = value => value == null ? '' : String(value._id || value);
const number = value => (typeof value === 'number' || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const round = value => Math.round((value + Number.EPSILON) * 100) / 100;
const sum = (rows, field) => rows.reduce((total, row) => total + (number(row[field]) ?? 0), 0);
const inPeriod = (date, period) => date >= period.from && date <= period.to;
const instant = value => value && Number.isFinite(Date.parse(value));
const signature = value => JSON.stringify(value);

// Published cancellations can be unassigned. Collect them before matching
// performed duties, then resolve duplicate trip identities across the month.
const timedStatuses = new Set(['cancelled', 'no_show', 'missed', 'missed_trip']);
function timestamp(value) {
  if (!(value instanceof Date) && (typeof value !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value))) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}
function classifyEvents(events, conflicted) {
  const counts = { eligible: 0, cancellations: 0, noShows: 0, missed: 0, missingTime: 0, after: 0, early: 0, unresolved: 0 };
  const records = [];
  for (const [key, copies] of events) {
    const event = copies[0], { status, scheduled, cancelled, noRiderFault } = event;
    let decision;
    if (conflicted.has(key) || copies.some(copy => signature(copy) !== signature(event))) decision = 'unresolved';
    else if (scheduled === null || cancelled === null) decision = 'missingTime';
    else if (cancelled > scheduled) decision = 'after';
    else if (scheduled - cancelled > 3600000) decision = 'early';
    else if (status === 'cancelled') decision = 'cancellations';
    else if (status === 'no_show') decision = 'noShows';
    else decision = noRiderFault ? 'missed' : 'unresolved';
    counts[decision]++;
    records.push({ key, ...event, decision });
  }
  counts.eligible = counts.cancellations + counts.noShows + counts.missed;
  return { counts, records };
}

// Invoice evidence uses the same canonical published duties as reporting. Each
// measure has its own coverage: missing trip mileage must not erase duty hours,
// fulfilled trips, safety tickets or other supported figures.
export function buildInvoiceEvidence(snapshot, batches, reports = {}) {
  const facts = snapshot.facts, period = snapshot.period, canonical = value => snapshot.operatorAliases?.[sid(value)] || sid(value);
  const candidates = [], issues = [], publications = [], statuses = new Map();
  const quantities = {}, metrics = {}, fieldCoverage = {}, notes = {};
  const events = new Map();
  const addStatus = (date, trip, source, field = key => trip[key]) => {
    if (!trip.sourceTripId) {
      if (timedStatuses.has(trip.tripStatus)) issues.push({ date, field: 'Trip number', message: 'A cancellation has no stable trip number.' });
      return;
    }
    const key = `${date}:${trip.sourceTripId}`;
    if (!statuses.has(key)) statuses.set(key, new Set());
    statuses.get(key).add(trip.tripStatus);
    if (!timedStatuses.has(trip.tripStatus)) return;
    if (!events.has(key)) events.set(key, []);
    events.get(key).push({ source, status: trip.tripStatus, scheduled: timestamp(field('scheduledPickupAt')),
      cancelled: timestamp(field('cancellationApprovedAt')), noRiderFault: trip.noRiderFault === true });
  };
  const add = (fact, trip, publicationId, field = key => trip[key]) => {
    if (!trip.sourceTripId) { issues.push({ date: fact.date, field: 'Trip number', message: 'A published trip has no stable number.' }); return; }
    candidates.push({ id: `${fact.date}:${trip.sourceTripId}`, reference: String(trip.sourceTripId), date: fact.date, factId: fact.id,
      source: fact.source, operatorId: fact.operatorId, providerId: fact.providerId, vehicleId: fact.vehicleId || null,
      dutyId: fact.dutyId || fact.sourceDutyId, route: fact.route, status: trip.tripStatus, publicationId,
      miles: number(field(fact.source === 'spare' ? 'inVehicleMiles' : 'googleCalculatedMileage')),
      mileageBasis: fact.source === 'spare' ? 'spare_in_vehicle_miles' : 'google_calculated_mileage', passengers: number(field('passengerCount')),
      scheduledPickupAt: field('scheduledPickupAt') || null, actualPickupAt: field('actualPickupAt') || null,
      acceptedAt: field('acceptedAt') || null, fareCollection: field('fareCollection') ?? null });
  };
  for (const batch of batches) {
    if (!batch.publishedAt || !inPeriod(batch.serviceDate, period)) continue;
    publications.push({ id: sid(batch), date: batch.serviceDate, publishedAt: batch.publishedAt });
    const raw = new Map();
    for (const trip of batch.trips || []) { const key = String(trip.tripNumber); raw.set(key, [...(raw.get(key) || []), trip]); }
    const rawSafe = !batch.publicationWarning && batch.collectedAt && +new Date(batch.collectedAt) <= +new Date(batch.publishedAt);
    const readTrip = trip => {
      const copies = raw.get(String(trip.sourceTripId)) || [], original = copies.length && new Set(copies.map(signature)).size === 1 ? copies[0] : null;
      const rawKeys = { passengerCount: 'numPassengers', scheduledPickupAt: 'scheduledPUTime', cancellationApprovedAt: 'cancellationApprovalTime', actualPickupAt: 'arriveAtPickupTime', acceptedAt: 'tripAcceptTime' };
      return key => Object.hasOwn(trip, key) ? trip[key] : rawSafe && original ? original[rawKeys[key] || key] : null;
    };
    for (const row of batch.publishedLedgerRows || []) {
      for (const trip of row.tripRecords || []) addStatus(batch.serviceDate, trip, 'pivit', readTrip(trip));
      // A division invoice can use the trip mileage on an exact dated duty
      // despite differing provider assignments. Never change the VDP owner.
      const exactDuty = f => f.dutyId && f.dutyId === sid(row.runCutDay);
      const matches = facts.filter(f => f.source === 'pivit' && f.date === batch.serviceDate
        && (f.dutyId && row.runCutDay ? exactDuty(f) : f.sourceDutyId && f.sourceDutyId === (row.sourceDutyId || (row.sourceDriverId ? `pivit:${batch.serviceDate}:${row.sourceDriverId}:unassigned` : '')))
        && (f.assignmentOverridden || f.operatorId && f.operatorId === canonical(row.operator)
          && (f.providerId === sid(row.provider) || exactDuty(f) && f.sourceDutyId && f.sourceDutyId === row.sourceDutyId)));
      if (matches.length !== 1) {
        if (row.tripRecords?.some(t => t.tripStatus === 'performed')) issues.push({ date: batch.serviceDate, reference: row.sourceDutyId || '', field: 'Published duty', message: 'Completed trip details need a unique canonical duty.' });
        continue;
      }
      if (sid(row.provider) !== matches[0].providerId && !matches[0].assignmentOverridden) {
        issues.push({ date: batch.serviceDate, reference: row.sourceDutyId, field: 'Duty provider',
          reportedProviderId: sid(row.provider), compassProviderId: matches[0].providerId,
          message: 'Compass and Pivit list different providers for the same duty and operator. Trip details count once for the division.' });
      }
      for (const trip of row.tripRecords || []) {
        add(matches[0], trip, sid(batch), readTrip(trip));
      }
    }
  }
  for (const submission of reports.submissions || []) {
    if (sid(submission.division) !== sid(snapshot.division) || submission.status !== 'confirmed' || submission.removedAt) continue;
    for (const row of submission.rows || []) {
      if (!inPeriod(row.date, period) || row.supersededBy || row.confirmedAction === 'excluded' || ['skipped', 'duplicate'].includes(row.matchStatus)) continue;
      const matches = facts.filter(f => f.source !== 'pivit' && f.source === submission.source && f.submissionId === sid(submission) && f.date === row.date
        && (f.assignmentOverridden || (f.operatorId ? f.operatorId === canonical(row.operator)
          : !row.operator && row.confirmedAction === 'reconciled' && f.sourceDutyId && f.sourceDutyId === row.sourceDutyId))
        && (f.sourceDutyId ? f.sourceDutyId === row.sourceDutyId : f.dutyId && f.dutyId === sid(row.runCutDay)));
      if (matches.length !== 1) continue;
      for (const trip of row.tripRecords || []) { addStatus(row.date, trip, submission.source); add(matches[0], trip, sid(submission)); }
    }
  }
  const grouped = new Map();
  for (const trip of candidates) grouped.set(trip.id, [...(grouped.get(trip.id) || []), trip]);
  const trips = [], conflicted = new Set();
  for (const [key, values] of statuses) if (values.size > 1) conflicted.add(key);
  for (const [key, copies] of grouped) {
    const detailFields = ['miles', 'passengers', 'scheduledPickupAt', 'actualPickupAt', 'acceptedAt', 'fareCollection'];
    const identity = trip => Object.fromEntries(Object.entries(trip).filter(([field]) => field !== 'publicationId' && !detailFields.includes(field)));
    if (new Set(copies.map(trip => signature(identity(trip)))).size > 1) conflicted.add(key);
    if (conflicted.has(key)) continue;
    const trip = { ...copies[0] };
    for (const field of detailFields) if (new Set(copies.map(copy => signature(copy[field]))).size > 1) {
      trip[field] = null;
      issues.push({ date: trip.date, reference: trip.reference, field: 'Conflicting trip', detailField: field,
        message: `Published copies disagree on ${field}. This field is excluded; other matching values are retained.` });
    }
    trips.push(trip);
  }
  for (const key of conflicted) issues.push({ date: key.slice(0, 10), reference: key.slice(11), field: 'Conflicting trip', message: 'Published copies disagree. This trip is excluded from detail-based figures.' });
  const completed = trips.filter(t => t.status === 'performed');
  const factTrips = new Map();
  for (const trip of completed) factTrips.set(trip.factId, (factTrips.get(trip.factId) || 0) + 1);
  const mismatched = facts.filter(f => number(f.completedTrips) === null || f.completedTrips !== (factTrips.get(f.id) || 0));
  for (const fact of mismatched) issues.push({ date: fact.date, reference: fact.sourceDutyId || fact.dutyId, field: 'Completed trip detail', message: 'Published trip details do not reconcile to this duty total. The known duty total is retained.' });
  const knownFacts = facts.filter(f => number(f.completedTrips) !== null), totalTrips = sum(knownFacts, 'completedTrips');
  const reconciled = facts.length > 0 && !mismatched.length && !conflicted.size && !issues.some(i => i.field === 'Published duty' || i.field === 'Trip number');
  const coverage = (group, key, value, known, total, unit, complete, basis = 'Published operations') => {
    fieldCoverage[key] = { known, total, unit, complete, basis };
    if (value !== null) group[key] = value;
  };
  const { counts, records } = classifyEvents(events, conflicted);
  const completedKnown = knownFacts.length > 0 && knownFacts.length === facts.length;
  const missing = counts.missingTime + counts.unresolved;
  const detailAvailable = !reports.unavailable && !reports.unavailableFields?.some(key => ['pivit','submissions'].includes(key));
  const eligibleComplete = detailAvailable && reconciled && missing === 0;
  const eligible = counts.eligible || (eligibleComplete || events.size > missing ? 0 : null);
  coverage(quantities, 'eligibleUnfulfilled', eligible, events.size - missing, events.size, 'events', eligibleComplete, 'Cancelled 0–60 minutes before scheduled pickup');
  coverage(metrics, 'noRiderFault', eligible, events.size - missing, events.size, 'events', eligibleComplete, 'Billable cancellations, no-shows and missed trips');
  for (const key of ['offered', 'accepted', 'fulfilled'])
    coverage(metrics, key, knownFacts.length ? totalTrips + (eligible ?? 0) : null, knownFacts.length, facts.length, 'duties', completedKnown, 'Completed trips plus qualifying events');
  fieldCoverage.completedTrips = { known: knownFacts.length, total: facts.length, complete: completedKnown };
  if (missing) issues.push({ field: 'Cancellation review', message: `${counts.missingTime} missing pickup or cancellation times and ${counts.unresolved} unresolved events excluded from billing.` });
  const performance = { otp: publishedOtp(facts) };
  // The workbook's >15-minute measure is separate from the published OTP rule.
  // Store both without deriving late counts from rounded percentages or using
  // fulfilled trips in place of the source OTP denominator.
  fieldCoverage.publishedOtp = { known: performance.otp.denominator, total: performance.otp.expectedEligibleTrips, unit: 'trips',
    complete: performance.otp.complete, basis: 'Compass operational OTP' };
  const withHours = facts.filter(f => number(f.revenueHours) !== null);
  coverage(metrics, 'revenueHours', withHours.length ? round(sum(withHours, 'revenueHours')) : null, withHours.length, facts.length, 'duties', withHours.length === facts.length && facts.length > 0);
  const working = facts.filter(f => f.completedTrips > 0), linked = working.filter(f => f.operatorId);
  coverage(metrics, 'drivers', facts.length ? new Set(linked.map(f => f.operatorId)).size : null, linked.length, working.length, 'duties', linked.length === working.length && knownFacts.length === facts.length);
  const mileage = completed.filter(t => t.miles !== null), passengers = completed.filter(t => t.passengers !== null);
  const timing = completed.filter(t => instant(t.scheduledPickupAt) && instant(t.actualPickupAt));
  for (const [key, value] of Object.entries({ shortTrips: mileage.filter(t => t.miles <= 3).length, middleTrips: mileage.filter(t => t.miles > 3 && t.miles <= 8).length,
    longTrips: mileage.filter(t => t.miles > 8).length, excessMiles: round(mileage.reduce((n, t) => n + Math.max(0, t.miles - 8), 0)) }))
    coverage(quantities, key, mileage.length || reconciled && totalTrips === 0 ? value : null, mileage.length, totalTrips, 'trips', reconciled && mileage.length === totalTrips, 'Reconciled trip mileage');
  for (const [key, rows, value] of [['revenueMiles', mileage, round(sum(mileage, 'miles'))],
    ['lateTrips', timing, timing.filter(t => Date.parse(t.actualPickupAt) - Date.parse(t.scheduledPickupAt) > 900000).length]])
    coverage(metrics, key, rows.length || reconciled && totalTrips === 0 ? value : null, rows.length, totalTrips, 'trips', reconciled && rows.length === totalTrips,
      key === 'lateTrips' ? 'Scheduled pickup + 15 minutes' : 'Reconciled trip mileage');
  // Trip passenger counts do not represent the external monthly passenger report.
  notes.passengers = 'Enter the total from the external passenger report.';
  const accepted = trips.filter(t => instant(t.acceptedAt));
  notes.eligibleUnfulfilled = 'All events require a cancellation time from 0 to 60 minutes before scheduled pickup, including no-shows.';
  notes.revenueHours = 'Published duty system utilization hours; confirm the invoice reporting definition.';
  notes.lateTrips = 'This workbook measure compares scheduled pickup and arrival with a strict 15-minute threshold. Operational OTP uses Compass pickup rules and its eligible population.';
  notes.fares = 'Pivit fare collection amounts and media types are imported when published. Ticket quantities are not supplied by this API.';
  const byDuty = new Map();
  for (const trip of completed.filter(t => t.source === 'pivit')) {
    const key = trip.factId;
    if (!byDuty.has(key)) byDuty.set(key, []);
    byDuty.get(key).push(trip);
  }
  const fares = [];
  for (const [factId, rows] of byDuty) {
    const reported = rows.filter(t => t.fareCollection && (number(t.fareCollection.collectedAmount) !== null || t.fareCollection.mediaType || t.fareCollection.nonPaymentReason));
    if (!reported.length) continue;
    const first = rows[0], amounts = reported.filter(t => number(t.fareCollection.collectedAmount) !== null);
    const media = new Map();
    for (const trip of reported) { const label = trip.fareCollection.mediaType || 'Media not reported'; media.set(label, (media.get(label) || 0) + 1); }
    const complete = rows.length === facts.find(f => f.id === factId)?.completedTrips && amounts.length === rows.length;
    fares.push({ sourceKey: `pivit-fares:${factId}`, date: first.date, driver: snapshot.operators?.find(o => o.id === first.operatorId)?.name || '',
      plate: snapshot.vehicles?.find(v => v.id === first.vehicleId)?.plate || '', duty: first.route || first.dutyId || '', tickets: null, other: null,
      value: amounts.length ? amounts.reduce((n, t) => n + Math.round(number(t.fareCollection.collectedAmount) * 100), 0) / 100 : null,
      media: [...media].sort(([a], [b]) => a.localeCompare(b)).map(([label, count]) => `${label}: ${count}`).join('; '),
      reportedCollections: reported.length, amountRecords: amounts.length, expectedTrips: facts.find(f => f.id === factId)?.completedTrips ?? null, complete });
  }
  const incidents = [];
  if (reports.unavailable) issues.push({ field: 'Compass reports', message: 'Safety, feedback and uploaded trip detail could not be refreshed. Known operational figures are retained.' });
  const unavailable = { pivit: 'Pivit trip detail and fares', submissions: 'Confirmed trip detail', incidents: 'Safety tickets',
    feedback: 'Monthly customer feedback', feedbackSettings: 'Customer feedback reporting policy', feedbackTickets: 'Customer feedback tickets', incidentVehicles: 'Incident vehicle plates' };
  for (const field of reports.unavailableFields || []) issues.push({ field: unavailable[field] || field,
    message: `${unavailable[field] || field} could not be refreshed. Other available figures are retained.` });
  if (reports.incidents) {
    const seen = new Map();
    for (const ticket of reports.incidents) {
      if (sid(ticket.division) !== sid(snapshot.division) || !inPeriod(ticket.occurredDate, period) || !['Accident', 'Incident'].includes(ticket.eventType)) continue;
      const key = ticket.eventKey || sid(ticket);
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(ticket);
    }
    for (const copies of seen.values()) {
      const ticket = copies[0];
      if (new Set(copies.map(({ _id, ticketNumber, updatedAt, revision, ...r }) => signature(r))).size > 1) {
        issues.push({ date: ticket.occurredDate, reference: ticket.ticketNumber, field: 'Safety ticket', message: 'Conflicting copies of this event need review.' }); continue;
      }
      incidents.push({ sourceKey: `compass-safety:${sid(ticket)}`, date: ticket.occurredDate, driver: ticket.operatorName || snapshot.operators?.find(o => o.id === canonical(ticket.operator))?.name || '',
        plate: reports.incidentVehicles?.find(v => sid(v) === sid(ticket.vehicle))?.plate || '', duty: ticket.route || '', location: ticket.location || '',
        ruling: ({ preventable: 'Preventable', non_preventable: 'Non-preventable', pending: 'Pending', not_applicable: 'Not applicable' })[ticket.preventability] || '',
        description: ticket.description || '', eventType: ticket.eventType, reference: ticket.ticketNumber || sid(ticket), revision: ticket.revision ?? null });
    }
    coverage(metrics, 'accidents', incidents.filter(i => i.eventType === 'Accident').length, incidents.length, seen.size, 'events', incidents.length === seen.size, 'Compass safety tickets');
  }
  const settings = reports.feedbackSettings || [], start = settings.length === 1 ? settings[0].customerServiceTicketStartMonth : null;
  if (start && period.from.slice(0, 7) >= start && reports.feedbackTickets) {
    const tickets = reports.feedbackTickets.filter(t => sid(t.division) === sid(snapshot.division) && inPeriod(t.receivedDate, period));
    const pending = tickets.filter(t => t.kind === 'complaint' && !['valid', 'invalid'].includes(t.validity)).length;
    coverage(metrics, 'complaints', tickets.filter(t => t.kind === 'complaint' && t.validity === 'valid').length, tickets.length - pending, tickets.length, 'tickets', !pending, 'Compass valid complaints');
    coverage(metrics, 'compliments', tickets.filter(t => t.kind === 'commendation').length, tickets.length, tickets.length, 'tickets', true, 'Compass commendations');
    const invalid = tickets.filter(t => t.kind === 'complaint' && t.validity === 'invalid').length;
    notes.complaints = `Based on date received. Excluded ${invalid} invalid and ${pending} pending complaints.`;
    notes.compliments = 'Compass commendations received during this period.';
  } else if (settings.length === 1 && reports.feedback?.length === 1 && (!start || period.from.slice(0, 7) < start)) {
    for (const key of ['complaints', 'compliments']) if (number(reports.feedback[0][key]) !== null)
      coverage(metrics, key, number(reports.feedback[0][key]), 1, 1, 'monthly report', true, 'Compass monthly feedback');
  }
  const result = { status: 'available', refreshComplete: !reports.unavailable && !reports.unavailableFields?.length,
    period, quantities, metrics, performance, paratransitKpis, cancellationEvents: records, fieldCoverage, notes, issues, publications, trips, fares, incidents,
    // Pin the small consumed duty metrics as well as trip evidence so the hash
    // detects changed source selection even if the overall total is unchanged.
    dutyReferences: facts.map(f => ({ id: f.id, entryId: f.entryId || null, submissionId: f.submissionId || null,
      date: f.date, source: f.source, completedTrips: f.completedTrips, revenueHours: f.revenueHours, hoursBasis: f.hoursBasis || null,
      otp: f.otp || null, otpBasis: f.otpBasis || null, otpPopulation: f.otpPopulation || null })),
    reportReferences: { safety: incidents.map(i => ({ id: i.sourceKey, revision: i.revision })), feedback: (reports.feedbackTickets || []).map(t => ({ id: sid(t), revision: t.revision ?? null, updatedAt: t.updatedAt || null })) },
    coverage: { eligibility: counts, publishedDays: new Set(facts.map(f => f.date)).size, completedTrips: totalTrips, tripRecords: trips.length, milesKnown: mileage.length, passengersKnown: passengers.length,
      acceptedTimestamps: accepted.length, cancelled: statuses.size ? [...statuses.values()].filter(s => s.size === 1 && s.has('cancelled')).length : null,
      noShows: statuses.size ? [...statuses.values()].filter(s => s.size === 1 && s.has('no_show')).length : null,
      otherSourceTrips: sum(facts.filter(f => f.source !== 'pivit'), 'completedTrips'), sources: [...new Set(facts.map(f => f.source))].sort(),
      reportedFareCents: fares.some(row => row.value !== null)
        ? fares.reduce((total, row) => total + Math.round((row.value ?? 0) * 100), 0) : null,
      fareAmountTrips: completed.filter(t => number(t.fareCollection?.collectedAmount) !== null).length, fareExpectedTrips: totalTrips } };
  return { ...result, hash: createHash('sha256').update(JSON.stringify(result)).digest('hex') };
}
