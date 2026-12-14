// Read-only counterpart of Compass reportTiming / latenessSettings (2026-12-13).
// Consume its confirmed evidence and division settings; never contact trip vendors.
export const COMPASS_OTP_POLICY = 'compass_pickup_reporting_v1';
export const OTP_TRIP_FIELDS = 'sourceTripId sourceRow sequence tripStatus requestedPickupAt scheduledPickupAt actualPickupAt scheduledPickupTime actualPickupTime pickupVarianceMinutes pickupTimingBasis scheduledPickupSource visionPickupLate sparePickupLatenessSeconds spareArriveBy pickupWindowStartAt pickupWindowEndAt';
const id = value => value == null ? null : String(value._id || value);
const normalized = value => String(value || '').trim().toUpperCase();
const instant = value => value ? +new Date(value) : NaN;
const minute = value => Math.floor(value / 60000);
const excludedPivitDrivers = new Set(['56453', '56712', '56706', '56711']); // Compass's explicit exclusions.
export const isSparePickup = trip => ['spare_pickup_otp', 'spare_pickup_window_end'].includes(trip.pickupTimingBasis)
  || trip.scheduledPickupSource === 'Spare Scheduled Pickup Time';
export const compassOtpIncluded = (trip, division) => !isSparePickup(trip)
  || division.sparePickupOtpPopulation !== 'arrive_by_pickups' || trip.spareArriveBy === true;
const windowMinutes = division => {
  const value = division.pickupWindowMinutes, parsed = Number(value);
  return ['number', 'string'].includes(typeof value) && String(value).trim() && Number.isInteger(parsed) && parsed >= 0 && parsed <= 1440 ? parsed : 30;
};
function varianceMinutes(trip) {
  if (Number.isFinite(trip.pickupVarianceMinutes)) return trip.pickupVarianceMinutes;
  if (trip.scheduledPickupAt && trip.actualPickupAt) {
    const minutes = (instant(trip.actualPickupAt) - instant(trip.scheduledPickupAt)) / 60000;
    if (Number.isFinite(minutes)) return minutes;
  }
  const clock = value => {
    const match = String(value || '').match(/^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/);
    return match ? Number(match[1]) * 60 + Number(match[2]) + Number(match[3] || 0) / 60 : null;
  };
  const scheduled = clock(trip.scheduledPickupTime), actual = clock(trip.actualPickupTime);
  if (scheduled === null || actual === null) return null;
  const minutes = actual - scheduled;
  return minutes < -720 ? minutes + 1440 : minutes > 720 ? minutes - 1440 : minutes;
}

export function compassPickupOutcome(trip, division = {}) {
  const status = trip.tripStatus || trip.status, performed = status === 'performed';
  const pivit = ['pivit_pickup_window', 'pivit_requested_pickup_window'].includes(trip.pickupTimingBasis) || trip.scheduledPickupSource === 'Pivit scheduled pickup';
  const eligible = pivit ? performed : !['cancelled', 'no_show', 'scheduled', 'rejected', 'deleted'].includes(status);
  const arrival = instant(trip.actualPickupAt), deadline = instant(trip.pickupWindowEndAt), start = instant(trip.pickupWindowStartAt);
  const hasActual = Boolean(trip.actualPickupAt || trip.actualPickupTime), hasScheduled = Boolean(trip.scheduledPickupAt || trip.scheduledPickupTime);
  const variance = varianceMinutes(trip);
  const outcome = (valid, late, basis, repairPending = false) => ({ status: valid ? late ? 'late' : 'on_time' : 'unavailable', basis, repairPending });
  if (isSparePickup(trip) && division.code === 'DIV_13') return outcome(performed && Number.isFinite(arrival) && Number.isFinite(deadline),
    minute(arrival) > minute(deadline), 'spare_pickup_window_end', performed && !Object.hasOwn(trip, 'pickupWindowEndAt'));
  if (trip.pickupTimingBasis === 'spare_pickup_otp' || trip.scheduledPickupSource === 'Spare Scheduled Pickup Time') return outcome(
    performed && Number.isFinite(arrival) && Number.isFinite(trip.sparePickupLatenessSeconds) && trip.sparePickupLatenessSeconds >= 0,
    trip.sparePickupLatenessSeconds > 0, 'spare_pickup_otp', performed && !Object.hasOwn(trip, 'sparePickupLatenessSeconds'));
  if (typeof trip.visionPickupLate === 'boolean') return outcome(performed && hasActual && hasScheduled, trip.visionPickupLate, 'vision_manifest');
  if (pivit && division.code === 'DIV_13') {
    const requested = instant(trip.requestedPickupAt);
    return outcome(eligible && Number.isFinite(arrival) && Number.isFinite(requested), minute(arrival) > minute(requested) + windowMinutes(division), 'pivit_requested_pickup_window');
  }
  if (pivit && Number.isFinite(deadline)) return outcome(eligible && Number.isFinite(arrival) && (!Number.isFinite(start) || deadline >= start), arrival > deadline, 'pivit_pickup_window');
  return outcome(eligible && hasActual && hasScheduled && Number.isFinite(variance), variance > windowMinutes(division), 'division_pickup_window');
}

export function compassTripOtp(trips, division, evidence = {}) {
  const selected = trips.filter(trip => compassOtpIncluded(trip, division));
  const timings = selected.map(trip => compassPickupOutcome(trip, division));
  const eligible = timings.filter(row => row.status !== 'unavailable');
  const numerator = eligible.filter(row => row.status === 'on_time').length;
  const bases = [...new Set((eligible.length ? eligible : timings).map(row => row.basis))];
  const population = division.sparePickupOtpPopulation === 'arrive_by_pickups' && (!trips.length || trips.every(isSparePickup))
    ? 'spare_arrive_by_pickup_otp' : bases.length > 1 ? 'mixed_pickup_windows' : bases[0] || 'division_pickup_window';
  const missingIntent = division.sparePickupOtpPopulation === 'arrive_by_pickups'
    ? trips.filter(trip => isSparePickup(trip) && trip.tripStatus === 'performed' && typeof trip.spareArriveBy !== 'boolean').length : 0;
  const pending = timings.filter(row => row.repairPending).length + missingIntent;
  const missingTrips = selected.filter((trip, index) => !['cancelled', 'no_show', 'scheduled', 'rejected', 'deleted'].includes(trip.tripStatus)
    && (!timings[index].basis.startsWith('pivit_') || trip.tripStatus === 'performed') && timings[index].status === 'unavailable').length + missingIntent;
  const missingPublishedTrips = Number.isFinite(evidence.expectedCompletedTrips)
    ? Math.max(0, evidence.expectedCompletedTrips - trips.filter(trip => trip.tripStatus === 'performed').length) : 0;
  return { otp: { numerator, denominator: eligible.length, reported: true, estimated: false,
    complete: missingTrips + missingPublishedTrips === 0, missingTrips: missingTrips + missingPublishedTrips, excludedTrips: trips.length - selected.length,
    policy: COMPASS_OTP_POLICY, evidence }, otpBasis: population, otpPopulation: population, otpRepairPendingTrips: pending };
}

// Match only referenced confirmed duties, at Compass's component grain. Route
// summary exports may span duties; ordinary components require a unique duty.
export function compassOtpReader(raw, period) {
  const division = raw.division, rowsBySubmission = new Map(), visionDates = new Set();
  for (const submission of raw.tripActivity || []) {
    if (id(submission.division) !== id(division) || submission.status !== 'confirmed' || submission.removedAt) continue;
    const submissionId = id(submission);
    for (const row of submission.rows || []) {
      if (row.date < period.from || row.date > period.to || row.confirmedAction === 'excluded' || row.supersededBy || ['skipped', 'duplicate'].includes(row.matchStatus)) continue;
      const key = `${submissionId}:${submission.source}:${row.date}`;
      if (!rowsBySubmission.has(key)) rowsBySubmission.set(key, { all: [], days: new Map(), duties: new Map() });
      const index = rowsBySubmission.get(key); index.all.push(row);
      for (const [map, value] of [[index.days, id(row.runCutDay)], [index.duties, row.sourceDutyId]]) if (value) {
        if (!map.has(value)) map.set(value, []); map.get(value).push(row);
      }
      if (submission.source === 'vision' && row.tripRecords?.some(trip => Object.hasOwn(trip, 'tripStatus'))) visionDates.add(row.date);
    }
  }
  return (entry, component) => {
    // The facade can reduce trip detail after its projected source records have
    // been synchronized. This is the same calculation, with its evidence pinned.
    if (Object.hasOwn(component, 'compassOtp')) return component.compassOtp;
    const evidence = { entryId: id(entry), componentKey: component.sourceRecordKey || component.sourceDutyId || null,
      entryUpdatedAt: entry.updatedAt || null, expectedCompletedTrips: component.completedTrips ?? null,
      pickupWindowMinutes: windowMinutes(division), sparePickupOtpPopulation: division.sparePickupOtpPopulation || 'all_pickups' };
    if (entry.source === 'pivit') {
      if (excludedPivitDrivers.has(id(component.sourceFields?.pivitDriverId))) return compassTripOtp([], division, { ...evidence, expectedCompletedTrips: 0, excludedByCompass: true });
      const trips = component.sourceFields?.tripRecords;
      return trips?.length ? compassTripOtp(trips, division, evidence) : null;
    }
    const submissionId = id(component.actualOperations?.submission || entry.actualOperations?.submission);
    const codes = [raw.routes?.find(route => id(route) === id(entry.route))?.code, entry.deployment?.canonicalRoute, ...(entry.sourceRouteCodes || [])].filter(Boolean).map(normalized);
    const days = [entry.deployment?.runCutDay, ...(entry.deployment?.assignments || []).map(row => row.runCutDay)].map(id).filter(Boolean);
    const routeSummary = entry.source === 'spare' && component.sourceFormat === 'spare_daily_duty_performance' && !component.sourceDutyId;
    const day = routeSummary ? null : id(component.actualOperations?.runCutDay || component.assignment?.runCutDay);
    const duty = routeSummary ? null : component.actualOperations?.sourceDutyId || component.sourceDutyId;
    const index = rowsBySubmission.get(`${submissionId}:${entry.source}:${entry.date}`);
    const scoped = day ? index?.days.get(day) : duty ? index?.duties.get(duty) : index?.all;
    let candidates = (scoped || []).filter(row =>
      row.route && id(row.route) === id(entry.route) || days.includes(id(row.runCutDay)) || codes.includes(normalized(row.matchedRouteCode || row.sourceRoute)));
    if (day) candidates = candidates.filter(row => id(row.runCutDay) === day);
    if (duty && (!day || entry.source === 'spare')) candidates = candidates.filter(row => row.sourceDutyId === duty);
    else if (!day) {
      const exact = entry.source === 'spare' ? candidates.filter(row => row.sourceRoute === component.sourceRoute) : [];
      candidates = exact.length ? exact : candidates.filter(row => normalized(row.sourceRoute) === normalized(component.sourceRoute));
    }
    if (candidates.length !== 1 && !(entry.source === 'spare' && !duty)) candidates = [];
    const trips = candidates.flatMap(row => row.tripRecords || []);
    if (trips.some(trip => Object.hasOwn(trip, 'tripStatus'))) return compassTripOtp(trips, division, { ...evidence, submissionId });
    // Compass excludes summary-only Vision OTP on dates with confirmed manifests.
    return entry.source === 'vision' && visionDates.has(entry.date) ? compassTripOtp([], division, { ...evidence, expectedCompletedTrips: 0, summaryExcluded: true }) : null;
  };
}

function compactEntry(entry, readOtp) {
  const compact = component => {
    const { tripRecords, ...sourceFields } = component.sourceFields || {};
    return { ...component, ...(component.sourceFields ? { sourceFields } : {}), compassOtp: readOtp(entry, component) };
  };
  return entry.components?.length ? { ...entry, components: entry.components.map(compact) }
    : { ...entry, metrics: compact(entry.metrics || {}) };
}

// Pivit embeds every trip in its duty entry. Reduce those arrays before loading
// the separate confirmed manifests; the sync store still retains the originals.
export function compactPivitOtp(entries, division) {
  const readOtp = compassOtpReader({ division }, { from: '', to: '9999-12-31' });
  return entries.map(entry => entry.source === 'pivit' ? compactEntry(entry, readOtp) : entry);
}

export function compactSnapshotOtp(raw, period) {
  const readOtp = compassOtpReader(raw, period);
  return { ...raw, entries: raw.entries.map(entry => compactEntry(entry, readOtp)),
    tripActivity: (raw.tripActivity || []).map(submission => ({ ...submission, rows: (submission.rows || []).map(row => {
      const { tripRecords, ...rest } = row;
      return { ...rest, hasTripRecords: row.hasTripRecords || !!tripRecords?.length };
    }) })) };
}
