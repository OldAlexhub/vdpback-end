import { sourceHash, encodeSourceValue } from '../db/source-sync-store.js';
import { id } from './warehouse-performance.js';
import { orionEligibilityMatchesDivision, orionLocationMatchesDivision } from './contract-hours.js';

export const ORION_HOURS_POLICY = 'orion_following_monday_v1';
const key = value => String(value ?? '').trim().toLowerCase();
const day = value => {
  const text = value instanceof Date && Number.isFinite(+value) ? value.toISOString().slice(0, 10)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value) ? value.slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().slice(0, 10) === text ? text : null;
};
const stamp = value => value != null && Number.isFinite(+new Date(value)) ? new Date(value).toISOString() : null;
const hours = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100000;
const hash = value => sourceHash(encodeSourceValue(value));
const unique = rows => [...new Map(rows.map(row => [hash(row), row])).values()];

// A change observed on Monday also waits until the next Monday. Weeks already
// in progress never acquire a different target halfway through the week.
export function followingMonday(value) {
  const date = day(value);
  if (!date) return null;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const days = (8 - weekday) % 7 || 7;
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

function latestImport(rows) {
  const rank = rows.map(row => stamp(row.ingestion_date)).sort().at(-1);
  return unique(rows.filter(row => stamp(row.ingestion_date) === rank));
}

export function weeklyOrionHours(input, division, payee, from) {
  const base = { hours: null, historical: false, source: 'orion', policy: ORION_HOURS_POLICY,
    basis: 'Orion provider contracted hours · changes from the following Monday', sourceSnapshots: [] };
  const pending = (reason, checkIncomplete = false) => ({ ...base, reason, ...(checkIncomplete ? { checkIncomplete: true } : {}) });
  if (payee.type !== 'provider' || division.type === 'uber') return pending('Provider Orion hours do not apply to this payee.');
  if (!day(from) || new Date(`${from}T12:00:00Z`).getUTCDay() !== 1) return pending('The Orion target requires a complete Monday-based service week.');
  if (!input?.available) return pending('Orion contracted-hours history is unavailable. The weekly target remains unknown.');
  const divisionId = id(division._id || division.id), owner = id(payee.id), sourceIds = new Set();
  for (const link of input.links || []) {
    if (link.kind !== 'provider') continue;
    const profiles = (link.profiles || []).filter(profile => id(profile.division || profile.divisionId) === divisionId
      && (!input.canonicalProviderIds || input.canonicalProviderIds.includes(id(profile.entityId))));
    if (!profiles.some(profile => id(profile.entityId) === owner)) continue;
    if (!link.orionId || profiles.some(profile => id(profile.entityId) !== owner)) return pending('The Orion provider link is missing or shared with another provider in this division.');
    sourceIds.add(key(link.orionId));
  }
  if (!sourceIds.size) return pending('No exact Orion provider registration is linked to this division.');
  const snapshots = (input.snapshots || []).filter(row => sourceIds.has(key(row.providerId)));
  const eligibilities = (input.eligibilities || []).filter(row => sourceIds.has(key(row.providerId)));
  if ([...snapshots, ...eligibilities].some(row => !day(row.request_date) || !stamp(row.ingestion_date))) return pending('An Orion contracted-hours record has an invalid reporting or import date.');
  const candidates = [];
  for (const sourceId of sourceIds) {
    const available = snapshots.filter(row => key(row.providerId) === sourceId && day(row.request_date) < from);
    const reported = available.map(row => day(row.request_date)).sort().at(-1);
    if (!reported) continue;
    const parents = latestImport(available.filter(row => day(row.request_date) === reported));
    const signatures = new Set(parents.map(row => encodeSourceValue([row.divisionId, row.isArchived, row.eligibility_count])));
    if (signatures.size !== 1) return pending('Conflicting Orion provider snapshots cover this service week.');
    const parent = parents[0];
    if (parent.isArchived === true || parent.isArchived === 1) continue;
    if (parent.isArchived !== false && parent.isArchived !== 0 || !parent.divisionId) return pending('The Orion registration has an unknown division or archived status.');
    if (!orionLocationMatchesDivision(parent.divisionId, division)) continue;
    const all = latestImport(eligibilities.filter(row => key(row.providerId) === sourceId && day(row.request_date) === reported));
    if (parent.eligibility_count === 0) return pending('The selected Orion provider snapshot has no matching eligibility history; an older target cannot be carried past it.');
    if (!Number.isInteger(parent.eligibility_count) || parent.eligibility_count !== all.length
      || all.some(row => stamp(row.ingestion_date) !== stamp(parent.ingestion_date))) return pending('The Orion eligibility import does not match the complete provider snapshot. Retry after the warehouse publishes both.', true);
    if (all.some(row => row.isArchived !== false && row.isArchived !== 0 || !row.eligibility_division_id
      || !row.eligibility_title && !row.eligibility_description)) return pending('Orion eligibility scope or archived status is missing or conflicting.');
    const eligibleIds = new Map();
    for (const row of all) {
      const identity = key(row.eligibility_id);
      if (!identity || eligibleIds.has(identity)) return pending('Conflicting or missing Orion eligibility identities need review.');
      eligibleIds.set(identity, row);
    }
    const relevant = all.filter(row => orionEligibilityMatchesDivision(row, division));
    if (!relevant.length) continue;
    if (relevant.some(row => !row.eligibility_id || row.eligibility_operator_id || row.eligibility_fleet_id
      || row.eligibility_provider_id && key(row.eligibility_provider_id) !== sourceId)) return pending('Orion hours are not uniquely scoped to this provider; operator or vehicle hours cannot be added to its target.');
    if (division.code === 'DIV_10') {
      const scopes = new Set(relevant.flatMap(row => [row.eligibility_title, row.eligibility_description])
        .map(value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(value => /^TDEV(?:NIGHT)?$/.test(value)));
      if (scopes.size !== 1) return pending('Orion daytime and nighttime hours require a confirmed service scope.');
    }
    const byEligibility = new Map();
    for (const row of relevant) {
      if (!hours(row.eligibility_contract_hours)) return pending('Orion contracted hours are missing or invalid; no zero or manual target is substituted.');
      const eligibility = key(row.eligibility_id), previous = byEligibility.get(eligibility);
      if (previous && previous.eligibility_contract_hours !== row.eligibility_contract_hours) return pending('Conflicting amounts exist for the same Orion contracted-hours eligibility.');
      byEligibility.set(eligibility, row);
    }
    const total = Math.round([...byEligibility.values()].reduce((sum, row) => sum + row.eligibility_contract_hours, 0) * 1000000) / 1000000;
    if (!hours(total)) return pending('The Orion weekly hours total exceeds the supported range.');
    candidates.push({ hours: total, effectiveFrom: followingMonday(reported), sourceSnapshots: [{ providerSourceId: sourceId,
      reportedOn: reported, importedAt: stamp(parent.ingestion_date), providerSnapshotHashes: parents.map(hash).sort(),
      eligibilities: [...byEligibility.values()].map(row => ({ id: row.eligibility_id, hours: row.eligibility_contract_hours,
        importedAt: stamp(row.ingestion_date), sourceHash: hash(row) })).sort((a, b) => key(a.id).localeCompare(key(b.id))) }] });
  }
  if (candidates.length !== 1) return pending(candidates.length ? 'Multiple Orion registrations supply this division’s weekly target; ownership needs review.'
    : 'No dated Orion contracted-hours snapshot covers this week. Later hours are not backdated.');
  return { ...base, ...candidates[0], historical: true, reason: null };
}
