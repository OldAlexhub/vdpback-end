import { id } from './warehouse-performance.js';
import { prepareSunpassTolls } from './sunpass-tolls.js';
import { prepareFastrakTolls } from './fastrak-tolls.js';
import { datedTollOwner } from './toll-ownership.js';

const key = (value) => String(value || '').trim().toLowerCase();
const nameKey = (value) => key(value).replace(/\s+/g, ' ');
const categories = ['tolls', 'bonuses', 'liquidated_damages', 'other_deductions', 'reimbursements', 'other_expenses'];
const labels = ['Tolls', 'Bonuses', 'Liquidated damages', 'Other deductions', 'Reimbursements', 'Other expenses'];
const timestamp = (value) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : null;

// Parse decimal amounts into cents without floating point summation. Malformed
// amounts stay unknown; missing money never silently becomes zero.
export function moneyCents(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const text = String(value).trim();
  if (!/^[+-]?\d+(?:\.\d{1,2}0*)?$/.test(text)) return null;
  const [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  const amount = Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  return Number.isSafeInteger(amount) ? (text.startsWith('-') ? -amount : amount) : null;
}

function regionMatches(location, division) {
  const value = key(location).toUpperCase();
  if ([division.code, division.name].some((item) => key(item).toUpperCase() === value)) return true;
  const regions = { 2: 'IL', 3: 'TX', 5: 'CA', 6: 'FL', 7: 'MI', 8: 'OH', 10: 'OR', 11: 'GA', 12: 'PA', 13: 'ATX', 14: 'KTX' };
  const match = value.match(/^(\d+)\s*-\s*([A-Z]+)$/);
  return Boolean(match && regions[Number(match[1])] === match[2] && String(division.code).match(/^DIV_(\d+)/)?.[1] === match[1]);
}

export function adjustmentIdentities(snapshot, links) {
  const divisionId = id(snapshot.division);
  const aliases = snapshot.operatorAliases || {};
  const vehicles = snapshot.vehicleAliases || {};
  return links.map((link) => {
    const resolve = link.kind === 'operator' ? (value) => aliases[id(value)] || id(value) : (value) => vehicles[id(value)] || id(value);
    const profiles = [...new Map((link.profiles || []).map((profile) => [`${id(profile.division)}:${resolve(profile.entityId)}`, { divisionId: id(profile.division), entityId: resolve(profile.entityId) }])).values()];
    return { kind: link.kind, sourceId: key(link.orionId), profiles,
      // Ambiguous service/identity links must not duplicate charges across profiles.
      entityId: profiles.length === 1 && profiles[0].divisionId === divisionId ? profiles[0].entityId : null };
  });
}

// Division 13 tolls belong to the matched vehicle, independent of trip clocks
// and driver names in the toll feed. Dated vehicle activity selects the payee.
export function buildVehicleTolls(snapshot, identities, raw, history = snapshot) {
  if (snapshot.division.code !== 'DIV_13') return null;
  const groups = new Map(), rows = [], reviewRecords = [];
  const fleet = new Map(identities.filter(link => link.kind === 'vehicle' && link.entityId).map(link => [key(link.sourceId), link.entityId]));
  const activity = new Map();
  for (const fact of snapshot.facts) for (const vehicleId of new Set([fact.vehicleId, ...(fact.vehicleIds || [])].filter(Boolean))) {
    const key = `${vehicleId}:${fact.date}`;
    if (!activity.has(key)) activity.set(key, []);
    activity.get(key).push(fact);
  }
  for (const toll of raw.tolls || []) {
    if (!toll.transaction_number) continue;
    const row = { ...toll, id: `sunpass:${key(toll.transaction_number)}`, reference: toll.transaction_number,
      amountCents: moneyCents(toll.debit), source: 'SunPass', description: toll.description_plaza || '' };
    if (!groups.has(row.id)) groups.set(row.id, []);
    groups.get(row.id).push(row);
  }
  for (const toll of raw.fastrak || []) {
    const row = { ...toll, id: `fastrak:${toll.row_key}`, amountCents: toll.amount_cents, source: 'FasTrak', description: toll.exit_plaza || '' };
    if (!groups.has(row.id)) groups.set(row.id, []);
    groups.get(row.id).push(row);
  }
  for (const [id, copies] of groups) {
    const amounts = new Set(copies.map(row => row.amountCents)), dates = new Set(copies.map(row => row.date)), first = copies[0];
    if (dates.size === 1 && first.date && (first.date < snapshot.period.from || first.date > snapshot.period.to)) continue;
    const vehicleIds = [...new Set(copies.flatMap(row => [...(row.candidate_vehicle_ids || []), fleet.get(key(row.fleet_id))]).filter(Boolean))];
    const facts = vehicleIds.flatMap(vehicleId => activity.get(`${vehicleId}:${first.date}`) || []);
    const providers = new Set(facts.map(fact => fact.providerId));
    const operators = new Set(facts.map(fact => fact.operatorId));
    const dated = !facts.length && vehicleIds.length === 1 && first.date && dates.size === 1
      ? datedTollOwner(snapshot, history, raw.tollAssignments, vehicleIds[0], first.date) : null;
    if (dated) {
      providers.add(dated.providerId);
      if (dated.operatorId) operators.add(dated.operatorId);
    }
    const providerId = providers.size === 1 && [...providers][0] ? [...providers][0] : null;
    const operatorId = operators.size === 1 && [...operators][0] ? [...operators][0] : null;
    const vehicleNames = [...new Set((snapshot.vehicles || []).filter(row => vehicleIds.includes(row.id)).map(row => row.name))].join(', ');
    const reason = dates.size !== 1 || amounts.size !== 1 ? 'Conflicting amounts or dates for this toll transaction.'
      : !first.date ? 'Toll transaction date is missing.'
        : copies.some(row => row.review_reason) ? [...new Set(copies.map(row => row.review_reason).filter(Boolean))].join(' ')
          : vehicleIds.length !== 1 ? 'The toll does not match one vehicle in this division.'
            : copies.some(row => !row.dailySource && row.division_id && !regionMatches(row.division_id, snapshot.division)) ? 'The toll vehicle division is conflicting.'
              : !Number.isSafeInteger(first.amountCents) ? 'The toll amount is missing or unreadable.'
                : !providerId ? 'The vehicle has no unique provider assignment for this date.' : null;
    const entry = { id, reference: first.reference, date: dates.size === 1 ? first.date : null, category: 'tolls', type: 'Toll',
      amountCents: amounts.size === 1 ? first.amountCents : null, treatment: 'expense', source: first.source,
      description: first.description, vehicleId: vehicleIds.length === 1 ? vehicleIds[0] : null, vehicleNames,
      operatorId, providerId, candidateVehicleIds: vehicleIds, candidateOperatorIds: [...operators].filter(Boolean),
      matchingPolicy: 'div13_vehicle_v1', processed: null, sourceUpdatedAt: timestamp(first.ingested_at || first.created_at),
      sourceEvidence: copies.map(row => row.sourceEvidence || { fleetId: row.fleet_id, transactionTime: row.transaction_time,
        withinTripTime: row.is_within_start_end_time, fleetMatchStatus: row.fleet_match_status, reportedDriver: row.driver }),
      ownershipEvidence: { vehicleId: vehicleIds.length === 1 ? vehicleIds[0] : null, date: first.date, providerId, operatorId,
        ...(dated ? { fleet: dated.fleet } : {}) } };
    if (reason) reviewRecords.push({ ...entry, reason, unconfirmedOperator: !operatorId });
    else rows.push(entry);
  }
  return { rows, reviewRecords };
}

export function buildOperatorAdjustments(snapshot, operatorId, identities, raw, history = snapshot) {
  raw = prepareFastrakTolls(snapshot, identities, prepareSunpassTolls(snapshot, identities, raw));
  const { period, division } = snapshot;
  const vehicleTolls = raw.vehicleTolls || buildVehicleTolls(snapshot, identities, raw, history);
  const providerRows = [];
  const rows = [], orionRecords = [], reviewRecords = [], review = { identity: 0, conflicts: 0, tolls: 0, amounts: 0, periods: 0, uberMissingAmounts: 0 };
  const operators = new Map(identities.filter((link) => link.kind === 'operator').map((link) => [link.sourceId, link]));
  const vehicles = new Map(identities.filter((link) => link.kind === 'vehicle').map((link) => [link.sourceId, link]));
  const inRange = (date) => typeof date === 'string' && date >= period.from && date <= period.to;
  const groups = new Map();
  for (const record of raw.orion || []) {
    if (!record.id) { review.conflicts++; continue; }
    const group = groups.get(key(record.id)) || [];
    group.push(record); groups.set(key(record.id), group);
  }
  for (const versions of groups.values()) {
    const latest = Math.max(...versions.map((record) => new Date(record.ingestion_date || 0).getTime()));
    const candidates = versions.filter((record) => new Date(record.ingestion_date || 0).getTime() === latest);
    const distinct = new Map(candidates.map((record) => [JSON.stringify(record), record]));
    if (distinct.size !== 1) { review.conflicts++; continue; }
    const record = [...distinct.values()][0];
    if (!inRange(record.date) || record.isArchived === true || record.isArchived === 1) continue;
    const components = [['bonus', record.bonusAmount, record.bonusType], ['fine', record.fineAmount, record.fineType], ['expense', record.expenseAmount, record.expenseType]]
      .filter(([, amount, type]) => moneyCents(amount) !== 0 && (amount != null && amount !== '' || type));
    const reference = key(record.referenceOperatorId), direct = key(record.operatorId);
    const identity = operators.get(reference || direct);
    if (!identity || identity.entityId !== operatorId || reference && direct && reference !== direct) { review.identity++; continue; }
    let details;
    try { details = JSON.parse(record.performanceDetails || '[]'); } catch { details = []; }
    const locations = Array.isArray(details) ? [...new Set(details.map((item) => item?.divisionID).filter(Boolean))] : [];
    if (locations.length && !locations.every((location) => regionMatches(location, division))) { review.identity++; continue; }
    orionRecords.push({ id: record.id, date: record.date, type: record.performanceType || 'Performance record',
      description: String(record.commentText || '').slice(0, 4000), processed: record.isProcessed == null ? null : String(record.isProcessed),
      hasAmounts: components.length > 0 });
    for (const [field, amount, type] of components) {
      const text = `${type || ''} ${record.performanceType || ''} ${record.commentText || ''}`;
      // Categories describe existing source entries only; never assess a new LD
      // or calculate money from trip events or amounts mentioned in a comment.
      const category = /\btolls?\b/i.test(text) ? 'tolls' : /\bliquidated damages\b|\bLDs?\b/i.test(text) ? 'liquidated_damages'
        : field === 'fine' ? 'other_deductions' : field === 'expense' ? 'other_expenses'
          : /\breimbursement\b/i.test(`${type} ${record.performanceType}`) ? 'reimbursements' : 'bonuses';
      const amountCents = moneyCents(amount);
      if (amountCents === null) review.amounts++;
      rows.push({ id: `orion:${record.id}:${field}`, reference: record.id, date: record.date, category,
        type: type || record.performanceType || 'Not specified', description: String(record.commentText || '').slice(0, 4000),
        amountCents, treatment: field === 'bonus' ? 'credit' : field === 'fine' ? 'deduction' : 'expense',
        source: 'Orion', processed: record.isProcessed == null ? null : String(record.isProcessed),
        sourceUpdatedAt: timestamp(record.ingestion_date) });
    }
  }
  const tollGroups = new Map();
  for (const toll of vehicleTolls ? [] : raw.tolls || []) {
    const transaction = key(toll.transaction_number);
    if (!transaction || !inRange(toll.date) && !(toll.dailySource && !toll.date)) continue;
    const group = tollGroups.get(transaction) || []; group.push(toll); tollGroups.set(transaction, group);
  }
  for (const [transaction, records] of tollGroups) {
    if (records.every(row => row.unconfirmedOperator)) {
      const vehicles = new Set(records.flatMap(row => row.candidate_vehicle_ids || []));
      const datedOperators = new Set(snapshot.facts.filter(fact => records.some(row => row.date === fact.date)
        && [fact.vehicleId,...(fact.vehicleIds || [])].some(id => vehicles.has(id))).map(fact => fact.operatorId));
      if (datedOperators.size && !datedOperators.has(operatorId)) continue;
    }
    const namedOperators = new Set(records.flatMap(toll => snapshot.operators.filter(operator => nameKey(operator.name) === nameKey(toll.driver)).map(operator => operator.id)));
    // A shared vehicle does not make another named driver's toll this
    // operator's review item. Unidentified/conflicting names remain unresolved.
    if (namedOperators.size === 1 && !namedOperators.has(operatorId)) continue;
    // Joins can repeat a toll for several Samsara trips. Count a transaction
    // once, and only with one corroborated operator/vehicle/day assignment.
    const matched = records.filter((toll) => !toll.review_reason && key(toll.is_within_start_end_time) === 'yes' && key(toll.fleet_match_status) === 'matched');
    const candidates = matched.flatMap((toll) => {
      const vehicleId = vehicles.get(key(toll.fleet_id))?.entityId;
      if (!vehicleId || !regionMatches(toll.division_id, division)) return [];
      const named = snapshot.operators.filter((operator) => nameKey(operator.name) === nameKey(toll.driver));
      if (named.length !== 1) return [];
      return snapshot.facts.some((fact) => fact.date === toll.date && fact.operatorId === named[0].id && (fact.vehicleId === vehicleId || fact.vehicleIds?.includes(vehicleId))) ? [{ toll, operatorId: named[0].id }] : [];
    });
    const assignees = new Set(candidates.map((candidate) => candidate.operatorId));
    const amounts = new Set(records.map((record) => moneyCents(record.debit)));
    const dates = new Set(records.map((record) => record.date));
    if (assignees.size !== 1 || amounts.size !== 1 || dates.size !== 1) {
      review.tolls++;
      const reason = amounts.size !== 1 || dates.size !== 1 ? 'Conflicting amounts or dates for this toll transaction.'
        : records.some(row => row.review_reason) ? [...new Set(records.map(row => row.review_reason).filter(Boolean))].join(' ')
        : records.every(toll => key(toll.is_within_start_end_time) === 'no') ? 'Toll recorded outside the matched trip start and end times.'
          : !matched.length ? 'Toll has no confirmed vehicle match within trip times.'
            : 'Toll driver, division or dated vehicle activity could not be uniquely matched.';
      reviewRecords.push({ id: `sunpass:${transaction}`, reference: records[0].transaction_number, date: dates.size === 1 ? records[0].date : null,
        type: 'Toll transaction', category: 'tolls', treatment: 'expense', amountCents: amounts.size === 1 ? [...amounts][0] : null, reason,
        description: records[0].description_plaza || '', transactionTime: records[0].transaction_time || null,
        unconfirmedOperator: records.some(row => row.unconfirmedOperator), vehicleNames: records[0].vehicleNames || null,
        candidateVehicleIds: [...new Set(records.flatMap(row => row.candidate_vehicle_ids || []))],
        sourceUpdatedAt: timestamp(records[0].created_at), sourceEvidence: records.map(row => row.sourceEvidence).filter(Boolean) });
      continue;
    }
    const { toll, operatorId: owner } = candidates[0];
    if (owner !== operatorId) continue;
    const amountCents = moneyCents(toll.debit);
    if (amountCents === null) review.amounts++;
    rows.push({ id: `sunpass:${transaction}`, reference: toll.transaction_number, date: toll.date, category: 'tolls',
      type: 'Toll transaction', description: toll.description_plaza || '', amountCents, treatment: 'expense',
      source: 'SunPass', processed: null, sourceUpdatedAt: timestamp(toll.created_at), ...(toll.sourceEvidence ? { sourceEvidence: toll.sourceEvidence } : {}) });
  }
  for (const toll of (vehicleTolls ? [] : raw.fastrak || []).filter(row=>inRange(row.date))) {
    const datedOperators=new Set(snapshot.facts.filter(fact=>fact.date===toll.date&&[fact.vehicleId,...(fact.vehicleIds||[])].some(id=>toll.candidate_vehicle_ids?.includes(id))).map(fact=>fact.operatorId));
    if(datedOperators.size&&!datedOperators.has(operatorId))continue;
    review.tolls++;
    reviewRecords.push({id:`fastrak:${toll.row_key}`,reference:toll.reference,date:toll.date,type:'FasTrak toll',category:'tolls',treatment:'expense',
      amountCents:toll.amount_cents,description:toll.exit_plaza||'',reason:toll.review_reason,unconfirmedOperator:true,
      candidateVehicleIds:toll.candidate_vehicle_ids,vehicleNames:toll.vehicleNames,
      sourceUpdatedAt:timestamp(toll.ingested_at||toll.created_at),sourceEvidence:toll.sourceEvidence});
  }
  if (vehicleTolls) {
    rows.push(...vehicleTolls.rows.filter(row => row.operatorId === operatorId));
    providerRows.push(...vehicleTolls.rows.filter(row => !row.operatorId && row.candidateOperatorIds.includes(operatorId)));
    for (const row of vehicleTolls.reviewRecords) {
      if (row.candidateOperatorIds.length && !row.candidateOperatorIds.includes(operatorId)) continue;
      review.tolls++; reviewRecords.push(row);
    }
  }
  const uberGroups = new Map();
  const expectedUberDivision = { DIV_2: 'div2', DIV_3U: 'div3', DIV_12: 'div12' }[division.type === 'uber' ? division.code : ''];
  for (const record of raw.uberTolls || []) {
    if (!expectedUberDivision || key(record.div_id) !== expectedUberDivision || !record.driver_uuid || !record.period_start || !record.period_end || record.period_start > record.period_end) { review.tolls++; continue; }
    const groupKey = `${key(record.div_id)}:${record.cycle_id}:${record.period_start}:${record.period_end}:${key(record.driver_uuid)}`;
    const group = uberGroups.get(groupKey) || []; group.push(record); uberGroups.set(groupKey, group);
  }
  for (const [reference, candidates] of uberGroups) {
    const imported = candidates.map((row) => timestamp(row.ingested_at) || '').sort().at(-1);
    const loaded = candidates.filter((row) => (timestamp(row.ingested_at) || '') === imported).map((row) => timestamp(row.master_loaded_at) || '').sort().at(-1);
    const latest = candidates.filter((row) => (timestamp(row.ingested_at) || '') === imported && (timestamp(row.master_loaded_at) || '') === loaded);
    if (new Set(latest.map((row) => moneyCents(row.amount))).size !== 1) { review.conflicts++; continue; }
    const record = latest[0], amountCents = moneyCents(record.amount);
    if (amountCents === 0) continue;
    // These are period totals: never prorate, repeat per day, or place the
    // entire amount into a partial reporting selection.
    if (record.period_start < period.from || record.period_end > period.to) { review.periods++; continue; }
    const owners = new Set(history.facts.filter((fact) => key(fact.uberDriverUuid) === key(record.driver_uuid) && fact.date >= record.period_start && fact.date <= record.period_end).map((fact) => fact.operatorId));
    if (owners.size !== 1 || !owners.has(operatorId)) { review.identity++; continue; }
    // A driver report with no toll amount is not evidence of a toll refund.
    if (amountCents === null) { review.uberMissingAmounts++; continue; }
    rows.push({ id: `uber-toll-refund:${reference}`, reference: `Uber cycle ${record.cycle_id}`, date: record.period_end,
      periodStart: record.period_start, periodEnd: record.period_end, category: 'tolls', type: 'Reported toll refund',
      description: 'Uber driver report-period refund. This is a recorded credit, not an additional toll charge or calculated payment.',
      amountCents, treatment: 'credit', source: 'Uber', processed: null, sourceUpdatedAt: imported || null });
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  const totals = categories.map((category, index) => {
    const items = rows.filter((row) => row.category === category);
    const unresolved = reviewRecords.filter(row => row.category === category);
    return { category, label: labels[index], count: items.length,
      reviewCount: unresolved.length, reviewAmountCount: unresolved.filter(row => Number.isSafeInteger(row.amountCents)).length,
      reviewAmountCents: unresolved.filter(row => Number.isSafeInteger(row.amountCents)).reduce((sum,row) => sum + row.amountCents,0),
      creditCount: items.filter((row) => row.treatment === 'credit' && row.amountCents !== null).length,
      deductionCount: items.filter((row) => row.treatment === 'deduction' && row.amountCents !== null).length,
      expenseCount: items.filter((row) => row.treatment === 'expense' && row.amountCents !== null).length,
      creditCents: items.filter((row) => row.treatment === 'credit' && row.amountCents !== null).reduce((sum, row) => sum + row.amountCents, 0),
      deductionCents: items.filter((row) => row.treatment === 'deduction' && row.amountCents !== null).reduce((sum, row) => sum + row.amountCents, 0),
      expenseCents: items.filter((row) => row.treatment === 'expense' && row.amountCents !== null).reduce((sum, row) => sum + row.amountCents, 0),
    };
  });
  return { divisionId: id(division), operatorId, period, rows, ...(providerRows.length ? { providerRows } : {}), totals, review, reviewRecords, orionRecords: orionRecords.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
    uberTollSourceAvailable: raw.uberTollSourceAvailable === true,
    ...(raw.sourceNotices?.length ? { sourceNotices: raw.sourceNotices } : {}),
    ...(raw.feedAvailability ? { feedAvailability: raw.feedAvailability } : {}),
    identityLinked: identities.some((link) => link.kind === 'operator' && link.entityId === operatorId),
    refreshedAt: raw.readAt, sourceLatestAt: [...rows,...reviewRecords].map((row) => row.sourceUpdatedAt).filter(Boolean).sort().at(-1) || null };
}
