import { orionEligibilityMatchesDivision } from './contract-hours.js';
import { resolveProviderIdentity } from './provider-identity.js';
import { id } from './warehouse-performance.js';

// Current eligibility is a directory aid. Only dated work and that program's
// own terms may establish service, revenue or access to a VDP.
export function dartEligibleProviders(ada, goLink, registrations, eligibilities) {
  const programs = [ada, goLink].map(raw => ({
    division: raw.division, providers: raw.providers.map(row => ({ id: id(row) })), links: raw.links,
  }));
  const matches = [];
  for (const provider of programs[0].providers) {
    const identities = programs.map(program => resolveProviderIdentity(program, provider.id, program.links, registrations));
    const orionId = identities[0]?.orionId;
    if (!orionId || identities[1]?.orionId !== orionId) continue;
    const rows = eligibilities.filter(row => String(row.providerId).trim().toLowerCase() === orionId);
    const latest = Math.max(...rows.map(row => new Date(row.ingestion_date).getTime()));
    if (!Number.isFinite(latest)) continue;
    const current = rows.filter(row => +new Date(row.ingestion_date) === latest);
    // The warehouse can repeat the same eligibility in one import. Count
    // each ID once, and reject conflicting scope even across service labels.
    const scopes = new Map();
    for (const row of current) {
      const codes = programs.filter(({ division }) => orionEligibilityMatchesDivision(row, division));
      const code = codes.length === 1 && row.eligibility_id &&
        (row.isArchived === false || row.isArchived === 0) &&
        !row.eligibility_operator_id && !row.eligibility_fleet_id ? codes[0].division.code : null;
      const previous = scopes.get(row.eligibility_id);
      scopes.set(row.eligibility_id, previous === undefined || previous === code ? code : null);
    }
    const verified = new Set(scopes.values());
    if (!verified.has('DIV_3') || !verified.has('DIV_3GL')) continue;
    matches.push(provider.id);
  }
  return matches;
}
