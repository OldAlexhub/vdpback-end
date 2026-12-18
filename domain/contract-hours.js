import { id } from './warehouse-performance.js';
import { currentCalendarDate } from './pay-cycles.js';
import { publishedProviderHours } from './compass-weekly-hours.js';
import { scheduledInstant } from './tui-hours.js';
import { mondayOf } from './division13-contract-hours.js';

const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const key = (value) => String(value || '').trim().toLowerCase();
const label = (value) => key(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
const nonnegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const round = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const locationByCode = { DIV_2: '2 - IL', DIV_3: '3 - TX', DIV_3GL: '3 - TX', DIV_3U: '3 - TX', DIV_5: '5 - CA', DIV_6: '6 - FL', DIV_7: '7 - MI', DIV_8: '8 - OH', DIV_10: '10 - OR', DIV_10U: '10 - OR', DIV_11: '11 - GA', DIV_12: '12 - PA', DIV_13: '13 - ATX', DIV_14: '14 - KTX' };
const eligibilityByCode = { DIV_2: /^UBER/, DIV_3: /^(DART|DARTADA|ADA)$/, DIV_3GL: /^(DARTGL|DARTGOLINK|GOLINK)$/, DIV_3U: /^UBER/, DIV_5: /^(CCCTA|CENTRALCONTRACOSTATRANSITAUTHORITY)$/, DIV_6: /^LYNX$/, DIV_7: /^DDOT$/, DIV_8: /^COTA$/, DIV_10: /^TDEV(?:NIGHT)?$/, DIV_10U: /^UBER/, DIV_11: /^MARTA$/, DIV_12: /^UBER/, DIV_13: /^(CAPMETRO|METROACCESS)$/, DIV_14: /^UBER/ };

function matchesDivision(row, division) {
  const location = key(row.eligibility_division_id).toUpperCase();
  if (location !== locationByCode[division.code] && location !== division.code) return false;
  return [row.eligibility_title, row.eligibility_description].some((value) => eligibilityByCode[division.code]?.test(label(value)));
}

export { matchesDivision as orionEligibilityMatchesDivision };
export const orionLocationMatchesDivision = (location, division) => [division.code, locationByCode[division.code]]
  .filter(Boolean).some(value => key(value).replace(/\s/g, '') === key(location).replace(/\s/g, ''));

export function buildContractHours(raw, eligibilityRows, asOf) {
  const { division, providers } = raw;
  const master = new Map(), incomplete = new Set(), seen = new Set();
  let unownedAssignments = 0;
  const add = (provider, hours) => { const providerId = id(provider); if (!providerId) { unownedAssignments++; return; } if (hours === null) incomplete.add(providerId); else master.set(providerId, round((master.get(providerId) || 0) + hours)); };
  if (division.type === 'uber') {
    for (const plan of raw.plans) {
      const versions = [...(plan.commitmentVersions || [])].filter((version) => version.effectiveFrom <= asOf).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
      const value = versions[0] || (!(plan.commitmentVersions || []).length ? { hours: plan.contractedWeeklyHours, active: plan.active } : null);
      if (seen.has(id(plan.provider))) { incomplete.add(id(plan.provider)); continue; }
      seen.add(id(plan.provider));
      add(plan.provider, !value ? null : value.active === false ? 0 : nonnegative(value.hours) ? value.hours : null);
    }
  } else if (division.code === 'DIV_13') {
    const cutoff = scheduledInstant(mondayOf(asOf), '00:00', division.timezone);
    for (const provider of providers) {
      const published = publishedProviderHours(raw.providerHours, id(provider), cutoff);
      if (published) add(provider, published.weeklyContractedHours);
    }
  } else {
    const thresholds = [...raw.thresholds].filter((row) => new Date(row.effectiveDate).toISOString().slice(0, 10) <= asOf).sort((a, b) => new Date(b.effectiveDate) - new Date(a.effectiveDate))[0] || division.thresholds;
    const routes = new Map(raw.routes.map((route) => [id(route), route]));
    for (const cut of raw.runCuts) {
      const route = routes.get(id(cut.route));
      if (!route || route.active === false || route.type === 'standby') continue;
      for (const day of [...new Set(cut.daysOfWeek)].filter((value) => days.includes(value))) {
        const row = { ...cut };
        const exception = cut.weekdayOverrides?.find((item) => item.day === day);
        const fields = exception?.fields || [];
        for (const field of ['provider', 'providerOwnershipEstablished', 'startTime', 'endTime', 'status']) if (fields.includes(field)) row[field] = exception[field];
        if (row.status === 'off') continue;
        if (row.providerOwnershipEstablished !== true) { unownedAssignments++; if (row.provider) incomplete.add(id(row.provider)); continue; }
        const times = cut.weekdayTimes?.find((item) => item.day === day);
        const start = fields.includes('startTime') ? row.startTime : times?.startTime || row.startTime;
        const end = fields.includes('endTime') ? row.endTime : times?.endTime || row.endTime;
        let hours = null;
        if ([start, end].every((value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || '')) && nonnegative(thresholds?.breakMinutes) && nonnegative(thresholds?.revenueRatio)) {
          const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
          let elapsed = minutes(end) - minutes(start); if (elapsed <= 0) elapsed += 1440;
          hours = round(Math.max(0, elapsed - thresholds.breakMinutes) / 60 * thresholds.revenueRatio);
        }
        add(row.provider, hours);
      }
    }
  }
  const links = new Map(raw.links.map((link) => [key(link.orionId), [...new Set(link.profiles.map((profile) => id(profile.entityId)))]]));
  const orion = new Map(), unknown = new Set(), conflicts = new Set(), sourceDates = [];
  const latestByProvider = new Map();
  for (const row of eligibilityRows) { const sourceId = key(row.providerId); const time = +new Date(row.ingestion_date); latestByProvider.set(sourceId, Math.max(latestByProvider.get(sourceId) || 0, time)); }
  const groups = new Map();
  for (const row of eligibilityRows) {
    if (+new Date(row.ingestion_date) !== latestByProvider.get(key(row.providerId)) || row.isArchived || !matchesDivision(row, division)) continue;
    const mapped = links.get(key(row.providerId)) || [];
    if (mapped.length !== 1 || !providers.some((provider) => id(provider) === mapped[0])) continue;
    const providerId = mapped[0];
    sourceDates.push(new Date(row.ingestion_date).toISOString());
    if (!row.eligibility_id || row.eligibility_operator_id || row.eligibility_fleet_id) { conflicts.add(providerId); continue; }
    const identity = `${key(row.providerId)}:${key(row.eligibility_id)}`;
    const existing = groups.get(identity);
    if (existing && existing.hours !== row.eligibility_contract_hours) conflicts.add(providerId);
    else groups.set(identity, { providerId, hours: row.eligibility_contract_hours });
  }
  for (const { providerId, hours } of groups.values()) {
    if (!nonnegative(hours)) unknown.add(providerId);
    else orion.set(providerId, round((orion.get(providerId) || 0) + hours));
  }
  const rows = providers.map((provider) => {
    const providerId = id(provider);
    const compassHours = incomplete.has(providerId) ? null : master.get(providerId) ?? null;
    const orionHours = unknown.has(providerId) || conflicts.has(providerId) ? null : orion.get(providerId) ?? null;
    const difference = compassHours !== null && orionHours !== null ? round(compassHours - orionHours) : null;
    const status = conflicts.has(providerId) || incomplete.has(providerId) ? 'review' : difference === null ? 'missing' : difference === 0 ? 'matched' : 'different';
    return { providerId, providerName: provider.name || 'Unnamed provider', compassHours, orionHours, difference, status };
  }).sort((a, b) => a.providerName.localeCompare(b.providerName));
  return { divisionId: id(division), asOf, basis: division.type === 'uber' ? 'Master weekly supply commitment' : division.code === 'DIV_13' ? 'Compass Provider Assignments at the Monday cutoff' : 'Master scheduled system utilization hours per recurring week', rows, unownedAssignments,
    latestOrionImport: sourceDates.sort().at(-1) || null, counts: Object.fromEntries(['matched', 'different', 'missing', 'review'].map((status) => [status, rows.filter((row) => row.status === status).length])) };
}

export function createContractHoursService({ source, orion, now = () => new Date() }) {
  const cache = new Map();
  return { async compare(divisionId) {
    const asOf = currentCalendarDate(now()), cacheKey = `${divisionId}:${asOf}`, time = +now();
    let entry = cache.get(cacheKey);
    if (!entry || time - entry.at > 60000) {
      entry = { at: time };
      entry.promise = (async () => {
        const raw = await source.loadContractHours(divisionId);
        if (!raw) return null;
        const rows = await orion.loadContractHours([...new Set(raw.links.map((link) => key(link.orionId)))]);
        return buildContractHours(raw, rows, asOf);
      })().catch((error) => { if (cache.get(cacheKey) === entry) cache.delete(cacheKey); throw error; });
      cache.set(cacheKey, entry); if (cache.size > 20) cache.delete(cache.keys().next().value);
    }
    return entry.promise;
  } };
}
