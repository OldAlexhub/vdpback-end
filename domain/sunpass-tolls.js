import { createHash } from 'node:crypto';

const key = value => String(value || '').trim().toUpperCase();
const plate = value => key(value).replace(/[^A-Z0-9]/g, '');
const imported = row => [row.ingested_at, row.master_loaded_at].map(value => value && Number.isFinite(+new Date(value)) ? new Date(value).toISOString() : '').join('|');
const clock = value => {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  if (Number(match[2]) > 59 || Number(match[3] || 0) > 59 || hour > (match[4] ? 12 : 23) || match[4] && hour < 1) return null;
  if (match[4]) hour = hour % 12 + (match[4].toUpperCase() === 'PM' ? 12 : 0);
  return `${String(hour).padStart(2,'0')}:${match[2]}:${match[3] || '00'}`;
};

// SunPass account debits are negative, while Finance expense amounts are
// positive. A positive account reversal reduces the expense, never adds a
// second reimbursement. Keep the original amount in the pinned evidence.
export function sunpassExpenseCents(value) {
  if (value == null || typeof value === 'boolean') return null;
  const text = String(value).trim();
  const match = text.match(/^(\()?(-)?\$?((?:\d+|\d{1,3}(?:,\d{3})+))(?:\.(\d{1,2}))?(\))?$/);
  if (!match || Boolean(match[1]) !== Boolean(match[5]) || match[1] && match[2]) return null;
  const cents = Number(match[3].replaceAll(',','')) * 100 + Number((match[4] || '').padEnd(2,'0'));
  return Number.isSafeInteger(cents) ? cents === 0 ? 0 : (match[1] || match[2] ? cents : -cents) : null;
}

export function prepareSunpassTolls(snapshot, identities, raw) {
  if (raw.sunpassPrepared || !raw.sunpassTransactions?.length) return raw;
  const vehicleOnly = snapshot.division.code === 'DIV_13';
  const legacy = raw.tolls || [], groups = new Map(), registrations = new Map();
  const platesFor = vehicle => [vehicle.plate,...(raw.tollVehicles||[]).filter(row=>identities.some(link=>link.kind==='vehicle'&&link.entityId===vehicle.id&&key(link.sourceId)===key(row.id))).map(row=>row.plate)].map(plate).filter(Boolean);
  for (const row of raw.sunpassTransponders || []) {
    const number = key(row.transponder_number);
    if (number) registrations.set(number,[...(registrations.get(number) || []),row]);
  }
  for (const row of raw.sunpassTransactions) {
    const number = key(row.transaction_number) || `MISSING-${createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0,16)}`;
    groups.set(number,[...(groups.get(number) || []),row]);
  }
  // New imports supersede legacy copies, including corrections that move a
  // transaction outside this period or vehicle scope.
  const tolls = legacy.filter(row => !groups.has(key(row.transaction_number)));
  for (const [number, versions] of groups) {
    const newest = versions.map(imported).sort().at(-1);
    const latest = versions.filter(row => imported(row) === newest);
    const signatures = new Set(latest.map(row => JSON.stringify([row.date,...(vehicleOnly ? [] : [clock(row.transaction_time)]),key(row.transponder_license_plate),sunpassExpenseCents(row.amount)])));
    for (const row of latest) {
      if (row.date && (row.date < snapshot.period.from || row.date > snapshot.period.to)) continue;
      const reference = key(row.transponder_license_plate), register = registrations.get(reference) || [];
      const mappingVariants = new Set(register.map(item => `${plate(item.associated_plate)}|${key(item.friendly_name)}`));
      const matches = (snapshot.vehicles || []).filter(vehicle => platesFor(vehicle).includes(plate(reference))
        || register.some(item => plate(item.associated_plate) && platesFor(vehicle).includes(plate(item.associated_plate))
          || key(item.friendly_name) && key(item.friendly_name) === key(vehicle.name)));
      const original = legacy.filter(item => key(item.transaction_number) === number);
      const legacyVehicles = original.map(item => identities.find(link => link.kind === 'vehicle' && key(link.sourceId) === key(item.fleet_id))?.entityId).filter(Boolean);
      const candidateVehicleIds = [...new Set([...matches.map(vehicle => vehicle.id),...legacyVehicles])];
      if (!candidateVehicleIds.length) continue;
      const evidence = { transactionNumber: row.transaction_number || null, reportedAmount: row.amount, transponder: row.transponder_license_plate,
        ...(row.accountingExport ? { accountingExport: row.accountingExport } : {}),
        transactionDate: row.date, transactionTime: row.transaction_time, postedDate: row.posted_date,
        importedAt: row.ingested_at, loadedAt: row.master_loaded_at,
        registrations: register.map(item => ({ transponder: item.transponder_number, plate: item.associated_plate, unit: item.friendly_name, observedAt: item.ingested_at })) };
      const amountCents = sunpassExpenseCents(row.amount);
      let reason = !row.transaction_number ? 'Toll transaction number is missing.' : !row.date ? 'Toll transaction date is missing or invalid.'
        : !vehicleOnly && !clock(row.transaction_time) ? 'Toll transaction time is missing or invalid.' : signatures.size > 1 ? 'Conflicting values in the latest import of this toll transaction.'
          : amountCents === null ? `Toll amount cannot be read: ${String(row.amount ?? 'not reported').slice(0,80)}.` : null;
      const confirmed = !reason ? original.filter(item => item.date === row.date && clock(item.transaction_time) === clock(row.transaction_time)
        && key(item.transponder_license_plate) === reference && key(item.is_within_start_end_time) === 'YES' && key(item.fleet_match_status) === 'MATCHED') : [];
      if (!vehicleOnly && confirmed.length) {
        for (const item of confirmed) tolls.push({ ...item, debit: (amountCents / 100).toFixed(2), description_plaza: row.descrption_plaza || item.description_plaza,
          created_at: row.ingested_at, dailySource: true, sourceEvidence: evidence });
        continue;
      }
      if (!reason && (candidateVehicleIds.length !== 1 || mappingVariants.size > 1)) reason = 'The transponder or plate is linked to conflicting vehicles; a dated vehicle assignment is needed.';
      if (!reason && row.accountingExport && (candidateVehicleIds[0] !== row.accountingExport.vehicleId
        || !register.some(item => key(item.friendly_name) === key(row.accountingExport.unit)
          && plate(item.associated_plate) === plate(row.accountingExport.plate)))) {
        reason = 'The Accounting export and warehouse registration no longer identify the same vehicle.';
      }
      const linked = identities.filter(link => link.kind === 'vehicle' && link.entityId && candidateVehicleIds.includes(link.entityId));
      if (!vehicleOnly && !reason && !linked.length) reason = 'The toll vehicle does not have a unique warehouse identity in this division.';
      const vehicleNames = [...new Set(matches.map(vehicle => vehicle.name))].join(', ');
      if (!vehicleOnly && !reason) reason = `Toll at ${clock(row.transaction_time)}${vehicleNames ? ` for vehicle ${vehicleNames}` : ''} has no confirmed driver and trip-time match.`;
      tolls.push({ transaction_number: row.transaction_number || number, date: row.date, transaction_time: clock(row.transaction_time),
        fleet_id: linked[0]?.sourceId || null, candidate_vehicle_ids: candidateVehicleIds, driver: null,
        debit: amountCents === null ? null : (amountCents / 100).toFixed(2), description_plaza: row.descrption_plaza || '',
        is_within_start_end_time: null, fleet_match_status: null, created_at: row.ingested_at,
        review_reason: reason, dailySource: true, sourceEvidence: evidence, unconfirmedOperator: true, vehicleNames });
    }
  }
  return { ...raw, tolls, sunpassPrepared: true };
}
