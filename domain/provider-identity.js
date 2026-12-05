import { id } from './warehouse-performance.js';

const key = value => String(value ?? '').trim().toLowerCase();
const region = { 2: 'IL', 3: 'TX', 5: 'CA', 6: 'FL', 7: 'MI', 8: 'OH', 10: 'OR', 11: 'GA', 12: 'PA', 13: 'ATX', 14: 'KTX' };
const service = { DIV_3: /^(DART|DARTADA|ADA)$/, DIV_3GL: /^(DARTGL|DARTGOLINK|GOLINK)$/, DIV_3U: /^UBER/, DIV_10: /^TDEV(?:NIGHT)?$/, DIV_10U: /^UBER/ };
const location = value => key(value).replace(/\s/g, '');
const matchesLocation = (value, division) => location(value) === location(division.code)
  || location(value) === location(`${Number(division.code?.match(/\d+/)?.[0])}-${region[Number(division.code?.match(/\d+/)?.[0])]}`);
const inDivision = (profile, divisionId) => !profile.division && !profile.divisionId || id(profile.divisionId || profile.division) === divisionId;

export function providerIdentityLinks(links, divisionId, providerId) {
  return links.filter(link => link.kind === 'provider' && link.profiles?.some(profile => id(profile.entityId) === providerId && inDivision(profile, divisionId)));
}
export const providerRegistrationIds = links => [...new Set(links.map(link => key(link.orionId)).filter(value => /^[a-z0-9._-]{1,100}$/.test(value)))];

function registrationMatch(row, division) {
  if (!row.divisionId) return null;
  if (!matchesLocation(row.divisionId, division)) return false;
  if (!service[division.code]) return true;
  let entries = row.eligibilities;
  try { if (typeof entries === 'string') entries = JSON.parse(entries); } catch { return null; }
  if (!Array.isArray(entries) || !entries.length) return null;
  // Several services may share one registration. Staff still link each division
  // explicitly; this check establishes which ID is valid for this service.
  return entries.some(entry => (!entry.divisionId || matchesLocation(entry.divisionId, division)) &&
    [entry.eligibilityDescription, entry.eligibilityTitle].some(value => service[division.code].test(String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''))));
}

export function resolveProviderIdentity(snapshot, providerId, links, registrations) {
  const provider = snapshot.providers.find(row => row.id === providerId), division = snapshot.division, divisionId = id(division._id || division.id);
  if (!provider) return null;
  const result = (orionId, issue = null, providerNumber = null) => ({ divisionId, divisionCode: division.code, providerId, name: provider.name, orionId, providerNumber, issue });
  const matching = providerIdentityLinks(links, divisionId, providerId), ids = providerRegistrationIds(matching);
  if (!ids.length) return result(null, 'No Orion provider ID is linked to this division yet.');
  if (!Array.isArray(registrations)) return result(null, 'Orion division registrations could not be loaded. Try again shortly.');
  const selected = [], latest = new Map();
  for (const sourceId of ids) {
    const rows = registrations.filter(row => key(row.providerId) === sourceId);
    if (!rows.length || rows.some(row => !row.request_date || !row.ingestion_date || !Number.isFinite(+new Date(row.request_date)) || !Number.isFinite(+new Date(row.ingestion_date)))) {
      return result(null, 'An Orion registration is missing its division or source date. Its division-specific username cannot be established yet.');
    }
    const rank = row => `${new Date(row.request_date).toISOString().slice(0, 10)}:${new Date(row.ingestion_date).toISOString()}`;
    const newest = rows.map(rank).sort().at(-1), current = rows.filter(row => rank(row) === newest), outcomes = current.map(row => registrationMatch(row, division));
    latest.set(sourceId, current);
    if (outcomes.includes(null) || new Set(outcomes).size !== 1) return result(null, 'The latest Orion registration has missing or conflicting division/service information.');
    if (outcomes[0]) selected.push(sourceId);
  }
  if (selected.length !== 1) return result(null, selected.length > 1
    ? `Multiple Orion IDs belong to this provider in ${division.code}. Review those division registrations before creating access.`
    : `No linked Orion registration belongs to ${division.code}.`);
  const chosen = selected[0], members = new Set(snapshot.providers.map(row => row.id));
  if (matching.filter(link => key(link.orionId) === chosen).some(link => link.profiles.some(profile => inDivision(profile, divisionId) && members.has(id(profile.entityId)) && id(profile.entityId) !== providerId))) {
    return result(null, 'This Orion ID links to multiple provider profiles in this division. Review the warehouse identity before creating access.');
  }
  // Orion's UUID is the join key. The human-facing numeric providerNumber is
  // the username; preserve leading zeros and never derive it from the UUID.
  const numbers = [...new Set(latest.get(chosen).map(row => String(row.providerNumber ?? '').trim()))];
  if (numbers.length !== 1 || !/^\d{1,20}$/.test(numbers[0])) return result(chosen,
    'The selected division registration has a missing or conflicting provider number. A numeric username cannot be established yet.');
  return result(chosen, null, numbers[0]);
}
