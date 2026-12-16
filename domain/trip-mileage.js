import { id } from './warehouse-performance.js';

const distance = value => {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
};

// Build once per calculation; only the selected period's projected records are
// indexed. Dated ledger ownership wins; today's roster is never a fallback.
export function createMileageReader(inputs, snapshot = {}) {
  const canonical = value => snapshot.operatorAliases?.[id(value)] || id(value);
  const batches = (inputs?.pivitDays || []).map(batch => {
    const raw = new Map(), owners = new Map();
    for (const trip of batch.trips || []) {
      const key = String(trip.tripNumber);
      raw.set(key, [...(raw.get(key) || []), trip]);
    }
    for (const row of batch.publishedLedgerRows || []) for (const trip of row.tripRecords || []) {
      const key = String(trip.sourceTripId);
      const owner = JSON.stringify([canonical(row.operator), id(row.provider), id(row.runCutDay) || row.sourceDutyId || null, trip.tripStatus]);
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key).add(owner);
    }
    return { batch, raw, owners };
  });
  return fact => {
    if (fact.source !== 'pivit') return { trips: [], reason: 'Trip mileage is not included in this service report.' };
    const matches = [], candidates = batches.filter(({ batch }) => batch.serviceDate === fact.date);
    let reason = candidates.length ? 'No published trip list matches this dated duty, operator and provider.' : 'The trip report for this date is unavailable.';
    for (const { batch, raw, owners } of candidates) {
      const ledger = (batch.publishedLedgerRows || []).filter(row => {
        const sameDuty = fact.dutyId && id(row.runCutDay) ? fact.dutyId === id(row.runCutDay)
          : !!fact.sourceDutyId && String(row.sourceDutyId) === String(fact.sourceDutyId);
        const sourceProvider = id(row.provider);
        const ownership = fact.reviewedOwnership;
        const reviewedSource = ownership && fact.dutyId && fact.dutyId === id(row.runCutDay)
          && ownership.operatorId === fact.operatorId && ownership.sourceProviderId === fact.providerId
          && ownership.providerId === sourceProvider && fact.publishedProviderId === sourceProvider;
        return sameDuty && canonical(row.operator) === fact.operatorId && (sourceProvider === fact.providerId || reviewedSource);
      });
      for (const duty of ledger) for (const trip of duty.tripRecords || []) {
        if (trip.tripStatus !== 'performed') continue;
        const tripId = String(trip.sourceTripId || '');
        const values = raw.get(tripId) || [];
        const pinned = Object.hasOwn(trip, 'googleCalculatedMileage');
        const miles = pinned ? distance(trip.googleCalculatedMileage) : values.length && new Set(values.map(row => distance(row.googleCalculatedMileage))).size === 1 ? distance(values[0].googleCalculatedMileage) : null;
        let problem = null;
        if (!tripId) problem = 'The completed trip has no trip number.';
        else if (owners.get(tripId)?.size > 1) problem = 'This trip has conflicting dated operator, provider, duty or completion records.';
        else if (!batch.publishedAt || !pinned && (batch.publicationWarning || !batch.collectedAt || +new Date(batch.collectedAt) > +new Date(batch.publishedAt))) problem = 'The collected trip has not been reconciled to the published report.';
        else if (!pinned && new Set(values.map(row => distance(row.googleCalculatedMileage))).size > 1) problem = 'Copies of this trip report different mileage values.';
        else if (miles === null) problem = 'Mileage is not supplied for this completed trip.';
        matches.push({ id: tripId, miles: problem ? null : miles, reason: problem,
          pickupAt: trip.actualPickupAt || null, dropoffAt: trip.actualDropoffAt || null,
          evidence: { batchId: id(batch), publishedAt: batch.publishedAt, field: 'googleCalculatedMileage', pinned,
            ...(fact.reviewedOwnership ? { publishedProviderId: id(duty.provider), bookedProviderId: fact.providerId } : {}) } });
      }
    }
    const grouped = new Map();
    for (const trip of matches) grouped.set(trip.id, [...(grouped.get(trip.id) || []), trip]);
    const trips = [...grouped.values()].map(rows => new Set(rows.map(row => JSON.stringify([row.miles, row.reason]))).size === 1 ? rows[0]
      : { ...rows[0], miles: null, reason: 'Published copies of this trip conflict.' });
    return { trips, reason: trips.length ? null : reason };
  };
}
