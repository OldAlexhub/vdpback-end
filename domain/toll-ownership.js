import { payeeOwnsFact } from './payees.js';
import { hasReportedService } from './statement-activity.js';

const unit = value => String(value ?? '').trim().toUpperCase();
const plate = value => unit(value).replace(/[^A-Z0-9]/g, '');
const label = value => unit(value).replace(/\s+\(ATX\)$/, '');
const day = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const vehicles = fact => [...new Set([fact.vehicleId, ...(fact.vehicleIds || [])].filter(Boolean))];

// Include a vehicle idle for the entire cycle in the lookup only. The last
// Compass duty on its own cannot assign a toll to a statement.
export function priorTollVehicles(history, payee, from) {
  const latest = new Map();
  for (const fact of history.facts) {
    if (fact.date >= from || !hasReportedService(fact)) continue;
    for (const id of vehicles(fact)) {
      if (!latest.has(id) || latest.get(id).date < fact.date) latest.set(id, fact);
    }
  }
  return [...latest].filter(([, fact]) => payeeOwnsFact(payee, fact)).map(([id]) => id);
}

// Only for a date with no Compass duty. Resolve the typed recipient by its
// canonical IDs on a prior duty, then require uninterrupted Orion fleet
// corroboration through the toll date. Never assign by a roster name alone.
export function datedTollOwner(snapshot, history, assignments, vehicleId, on) {
  if (snapshot.division.code !== 'DIV_13' || !assignments?.length) return null;
  const vehicle = snapshot.vehicles.find(v => v.id === vehicleId);
  if (!vehicle?.name || !plate(vehicle.plate)) return null;
  const facts = history.facts.filter(f => f.date <= on && vehicles(f).includes(vehicleId));
  const last = facts.reduce((d, f) => f.date > d ? f.date : d, '');
  const prior = facts.filter(f => f.date === last);
  if (!last || last >= on || !prior.some(hasReportedService)) return null;
  const owners = (snapshot.payees || []).filter(p => prior.every(f => payeeOwnsFact(p, f)));
  if (owners.length !== 1 || new Set(prior.map(f => f.providerId)).size !== 1) return null;
  const [owner] = owners;
  if (!label(owner.name) || snapshot.payees.some(p => p !== owner && label(p.name) === label(owner.name)
    && (p.type === owner.type || history.facts.some(f => f.date <= on && payeeOwnsFact(p, f) && hasReportedService(f))))) return null;
  if (owner.type === 'operator' && history.facts.some(f => f.operatorId === owner.id && f.date >= last
    && f.date <= on && !payeeOwnsFact(owner, f))) return null;
  if (snapshot.providerHandovers?.some(h => h.operatorId === owner.id && h.effectiveFrom <= on && h.effectiveFrom > last)) return null;
  const sameUnit = r => unit(r.unitID).split(' ')[0] === unit(vehicle.name);
  const dated = assignments.filter(r => day(r.request_date) <= on);
  const ids = new Set(dated.filter(sameUnit).map(r => r.id));
  if (ids.size !== 1) return null;
  const rows = dated.filter(r => ids.has(r.id));
  const start = rows.reduce((d, r) => day(r.request_date) <= last && day(r.request_date) > d ? day(r.request_date) : d, '');
  if (!start) return null;
  const interval = rows.filter(r => day(r.request_date) >= start).sort((a,b) => day(a.request_date).localeCompare(day(b.request_date)));
  if (interval.some(r => !r.id || !sameUnit(r) || !r.ingestion_date || ![false, 0].includes(r.isArchived)
    || !['LL - 11', '13 - ATX', 'DIV_13'].includes(unit(r.divisionID))
    || plate(r.plate) !== plate(vehicle.plate) || label(r.provider) !== label(owner.name))) return null;
  const duty = prior.find(f => hasReportedService(f) && f.dutyId);
  if (!duty) return null;
  return { providerId: duty.providerId, operatorId: owner.type === 'operator' ? owner.id : null,
    fleet: { source: 'Orion fleet and prior Compass duty', fleetId: interval[0].id, dutyId: duty.dutyId, dutyDate: last,
      payeeType: owner.type, payeeId: owner.id, reports: interval.map(r => ({ date: day(r.request_date),
        importedAt: r.ingestion_date, unit: r.unitID, plate: r.plate, owner: r.provider, location: r.divisionID })) } };
}
