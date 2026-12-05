// Uber Fleet reports: rejected offers already include expirations. Do not add
// expiredOffers again. Ratios use matched numerator/denominator driver-days.
export const UBER_FIELDS = ['totalSupplyHours', 'onTripHours', 'enrouteHours', 'openHours', 'unavailableHours', 'coreSupplyHours',
  'accepts', 'declinedOffers', 'cancels', 'completedWavTrips', 'completedNonWavTrips', 'completedUnclassifiedTrips'];
const known = (value) => Number.isFinite(value) && value >= 0;
export function summarizeUber(facts) {
  const rows = facts.filter((row) => row.source === 'uber');
  const values = {}, missingInputs = {};
  for (const field of UBER_FIELDS) {
    const available = rows.filter((row) => known(row.uber?.[field]));
    values[field] = available.length ? available.reduce((sum, row) => sum + row.uber[field], 0) : null;
    missingInputs[field] = rows.length - available.length;
  }
  for (const [key, fields, numerator, denominator] of [
    ['acceptanceRate', ['accepts', 'declinedOffers'], (m) => m.accepts, (m) => m.accepts + m.declinedOffers],
    ['cancellationRate', ['cancels', 'accepts'], (m) => m.cancels, (m) => m.accepts],
    ['vehicleUtilization', ['enrouteHours', 'onTripHours', 'totalSupplyHours'], (m) => m.enrouteHours + m.onTripHours, (m) => m.totalSupplyHours],
  ]) {
    const eligible = rows.filter((row) => fields.every((field) => known(row.uber?.[field])) && numerator(row.uber) <= denominator(row.uber) + 0.000001);
    const total = eligible.reduce((sum, row) => sum + denominator(row.uber), 0);
    values[key] = total > 0 ? Math.min(1, eligible.reduce((sum, row) => sum + numerator(row.uber), 0) / total) : null;
    missingInputs[key] = rows.length - eligible.length;
  }
  return { ...values, records: rows.length, missingInputs, incompleteRecords: rows.filter((row) => row.provisional).length,
    basis: 'Reported Uber driver-days; online hours are not certified contract-qualifying hours.' };
}
