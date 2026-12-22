import { fuelSettings, fuelWeek, priceMills } from './fuel-rules.js';
import { engineFields } from './engine-rules.js';

const sum = (values) => {
  const known = values.filter(Number.isSafeInteger);
  const result = known.reduce((a, b) => a + b, 0);
  return known.length && Number.isSafeInteger(result) ? result : null;
};
export function mileageFuelCents(miles, mpg, excessMills) {
  if (!Number.isFinite(miles) || miles < 0 || !Number.isSafeInteger(Math.round(miles * 1000)) || !Number.isInteger(mpg) || mpg <= 0 || !Number.isSafeInteger(excessMills) || excessMills < 0) return null;
  const denominator = BigInt(mpg) * 10000n;
  const value = Number((BigInt(Math.round(miles * 1000)) * BigInt(excessMills) + denominator / 2n) / denominator);
  return Number.isSafeInteger(value) ? value : null;
}

export function calculateFuel({ facts, terms, prices = [], adjustments = [], financialAvailable, gap }) {
  const rows = [], seenEvidence = new Set();
  for (const fact of facts) {
    const schedule = terms.find((row) => row.from <= fact.date && row.through >= fact.date)?.schedule;
    if (!schedule) continue;
    const settings = fuelSettings(schedule);
    const orlando = settings.mode === 'trip' && ['div6-standby','div6-sbp'].includes(schedule.id) &&
      !settings.benchmark && prices.some(feed => feed.seriesId === 'AAA_ORLANDO_REGULAR');
    if (orlando) settings.benchmark = 'AAA_ORLANDO_REGULAR';
    if (settings.mode === 'off') continue;
    const week = fuelWeek(fact.date), feed = prices.find((row) => row.seriesId === settings.benchmark);
    const observation = feed?.status === 'available' ? feed.observations.find((row) => orlando ? row.date === fact.date : row.week === week) : null;
    const row = { date: fact.date, week, operatorId: fact.operatorId, vehicleId: fact.vehicleId || null,
      scheduleId: schedule.id, revisionId: schedule.revisionId, mode: settings.mode,
      threshold: settings.threshold, comparison: settings.comparison, benchmark: settings.benchmark,
      price: observation?.price || null, priceMills: observation?.priceMills ?? null,
      source: feed ? { seriesId: feed.seriesId, label: feed.label, url: feed.url, method: feed.method, unit: feed.unit, currency: feed.currency } : null,
      amountCents: null, quantity: null, mpg: null, status: 'pending', reason: '' };
    const missing = (code, reason, action) => { row.reason = reason; gap(code, reason, action); };
    rows.push(row);
    if (orlando) {
      row.observation = observation || null;
      if (!observation || !/^\d{1,2}\.\d{2,4}$/.test(observation.price) || priceMills(settings.threshold) === null) {
        missing('orlando_price','AAA Orlando regular is unavailable for some service dates.','Check the dated Orlando observations. No statewide price is used.');
        continue;
      }
      const actual = Math.round(Number(observation.price) * 10000);
      const threshold = priceMills(settings.threshold) * 10;
      if (actual < threshold || actual === threshold && settings.comparison === 'gt') {
        row.amountCents = 0; row.status = 'below_threshold'; row.reason = 'No supplement at this price.'; continue;
      }
    } else if (settings.mode !== 'fixed') {
      if (!settings.benchmark) { missing('fuel_benchmark', settings.locationRequirement === 'Orlando' ? 'Orlando fuel-price benchmark is not configured.' : 'The fuel-price benchmark is not configured.', 'Confirm the contract index in Calculation Engine. A statewide price is not an Orlando price.'); continue; }
      if (!observation) { missing('fuel_price', `No verified fuel price is available for the week of ${week}.`, 'The public feed refreshes automatically. Missing weeks are never filled with today\'s price or a different week.'); continue; }
      const threshold = priceMills(settings.threshold);
      if (threshold === null || observation.priceMills !== priceMills(observation.price)) { missing('fuel_rule', 'Fuel settings or price precision need review.', 'Check the fuel threshold and the published price.'); continue; }
      const qualifies = settings.comparison === 'gte' ? observation.priceMills >= threshold : observation.priceMills > threshold;
      if (!qualifies || settings.mode === 'mileage' && observation.priceMills === threshold) { row.amountCents = 0; row.status = 'below_threshold'; row.reason = 'No supplement at this price.'; continue; }
    }
    const credits = adjustments.filter((entry) => entry.treatment === 'credit' && entry.operatorId === fact.operatorId &&
      (/\bfuel\b|\bgas(?:oline)?\b/i.test(`${entry.type} ${entry.description}`) || entry.category === 'reimbursements'));
    // Orion credits do not reliably identify which service week they cover.
    // Preserve the recorded credit once and flag the potential overlap.
    if (!financialAvailable || credits.length) { missing('fuel_credit_review', !financialAvailable ? 'Fuel reimbursement needs the adjustment feed to check for existing credits.' : 'A reported fuel or reimbursement credit may cover this operator\'s fuel supplement.', 'Reconcile the existing credit before adding calculated fuel. Reported credits remain included once.'); continue; }
    if (['trip','fixed'].includes(settings.mode)) {
      const rate = engineFields(schedule).rates.filter((item) => item.role === 'fuel');
      if (rate.length !== 1 || rate[0].unit !== 'completed trip' || !Number.isSafeInteger(rate[0].amountCents) || !Number.isSafeInteger(fact.completedTrips) || fact.completedTrips < 0) { missing('fuel_trip_units', 'Fuel needs a priced per-trip rate and completed trip count.', 'Set the Conditional fuel rate and check reported completed trips.'); continue; }
      row.quantity = fact.completedTrips; row.rateCents = rate[0].amountCents;
      row.amountCents = rate[0].amountCents * fact.completedTrips;
    } else {
      // Only reconciled in-service odometer mileage qualifies. Trip distances,
      // current vehicle models and planned miles cannot stand in for this.
      const threshold = priceMills(settings.threshold);
      const evidence = fact.fuelMileage;
      if (!evidence?.verified || !evidence.id || !fact.vehicleId || !Number.isFinite(evidence.miles) || evidence.miles < 0 || !settings.mpg[evidence.vehicleClass] || seenEvidence.has(evidence.id)) {
        missing('fuel_mileage', 'Fuel surcharge needs verified in-service miles and dated vehicle class.', 'Supply the logged in-service mileage and sedan / minivan / Mini WAV / Big WAV classification through the existing warehouse. Trip mileage is not substituted.'); continue;
      }
      seenEvidence.add(evidence.id);
      row.quantity = evidence.miles; row.mpg = settings.mpg[evidence.vehicleClass]; row.vehicleClass = evidence.vehicleClass; row.evidenceId = evidence.id;
      row.amountCents = mileageFuelCents(evidence.miles, row.mpg, observation.priceMills - threshold);
    }
    if (!Number.isSafeInteger(row.amountCents)) { row.amountCents = null; missing('fuel_precision', 'Fuel calculation exceeds supported monetary precision.', 'Review mileage, trip count and rates.'); }
    else { row.status = 'calculated'; row.reason = settings.mode !== 'mileage' ? 'Completed trips × fuel rate' : 'In-service miles ÷ MPG × price above baseline'; }
  }
  // Group duty-level evidence to a concise operator/week/rate/vehicle-class view.
  const grouped = new Map();
  for (const row of rows) {
    const key = [row.benchmark === 'AAA_ORLANDO_REGULAR' ? row.date : row.week, row.operatorId, row.scheduleId, row.revisionId, row.vehicleClass, row.status, row.reason].join(':');
    const previous = grouped.get(key);
    if (!previous) grouped.set(key, { ...row, dates: [row.date], evidenceIds: row.evidenceId ? [row.evidenceId] : [], records: 1 });
    else {
      previous.records++; previous.dates = [...new Set([...previous.dates, row.date])];
      if (row.evidenceId) previous.evidenceIds.push(row.evidenceId);
      previous.amountCents = sum([previous.amountCents, row.amountCents]);
      if (Number.isFinite(row.quantity)) previous.quantity = (previous.quantity || 0) + row.quantity;
    }
  }
  return { amountCents: sum(rows.map((row) => row.amountCents)), missingRecords: rows.filter((row) => row.amountCents === null).length,
    rows: [...grouped.values()], daily: rows.map(({ date, operatorId, amountCents }) => ({ date, operatorId, amountCents })),
    rounding: 'Nearest cent per reported duty; in-service miles to three decimal places.' };
}
