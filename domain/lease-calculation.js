import { id } from './warehouse-performance.js';
import { moneyCents } from './operator-adjustments.js';
import { addDays } from './provider-statements.js';
import { payeeOwnsFact } from './payees.js';
import { hasReportedService } from './statement-activity.js';

const key = (value) => String(value ?? '').trim().toLowerCase();
const region = { 2: 'IL', 3: 'TX', 5: 'CA', 6: 'FL', 7: 'MI', 8: 'OH', 10: 'OR', 11: 'GA', 12: 'PA', 13: 'ATX', 14: 'KTX' };
function date(value) {
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === 'string' ? value.slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().slice(0, 10) === text ? text : null;
}
const timestamp = (value) => value && Number.isFinite(+new Date(value)) ? new Date(value).toISOString() : null;
function sameRegion(value, division) {
  const number = Number(division.code?.match(/^DIV_(\d+)/)?.[1]);
  const normalized = key(value).replace(/\s/g, '');
  return normalized === key(division.code) || normalized === key(`${number}-${region[number]}`);
}
function serviceIssue(value, division) {
  if (!['DIV_3', 'DIV_3GL', 'DIV_3U', 'DIV_10', 'DIV_10U'].includes(division.code)) return null;
  let entries = value;
  try { if (typeof entries === 'string') entries = JSON.parse(entries); } catch { return 'The lease has no verified service scope within this location.'; }
  if (!Array.isArray(entries)) return 'The lease has no verified service scope within this location.';
  const patterns = division.code.startsWith('DIV_3') ? { DIV_3: /^(DART|DARTADA|ADA)$/, DIV_3GL: /^(DARTGL|DARTGOLINK|GOLINK)$/, DIV_3U: /^UBER/ } : { DIV_10: /^TDEV(?:NIGHT)?$/, DIV_10U: /^UBER/ };
  const matched = new Set();
  for (const entry of entries) {
    if (entry?.divisionId && !sameRegion(entry.divisionId, division)) continue;
    const labels = (typeof entry === 'string' ? [entry] : [entry.eligibilityDescription, entry.eligibilityTitle]).map((label) => String(label || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
    for (const [code, pattern] of Object.entries(patterns)) if (labels.some((label) => pattern.test(label))) matched.add(code);
  }
  return matched.size === 1 && matched.has(division.code) ? null : 'The Orion lease account covers multiple or unverified services. Its full charge cannot be repeated across division statements.';
}

// Reimports of a source report are corrections, not extra charges. Select the
// newest import of each reporting day before resolving rates and ownership.
function history(records, kind) {
  const byDay = new Map();
  for (const raw of records) {
    const reported = date(raw.request_date), updated = timestamp(raw.ingestion_date);
    if (!reported || !updated) return [{ problem: 'The lease source is missing its reporting date.', reported: '', updated: '' }];
    const row = { reported, updated, sourceId: key(raw.id || raw.providerId), location: raw.divisionId || raw.divisionID,
      amountCents: moneyCents(kind === 'provider' ? raw.leaseRate : raw.leaseAmount),
      providerId: key(raw.providerId), eligibilities: raw.eligibilities,
      start: kind === 'agreement' ? date(raw.leaseStartDate) : null,
      end: kind === 'agreement' && raw.leaseEndDate ? date(raw.leaseEndDate) : null,
      invalidEnd: kind === 'agreement' && !!raw.leaseEndDate && !date(raw.leaseEndDate),
      vehicleCount: kind === 'agreement' && /^\d+$/.test(String(raw.liftleaseVehicleCount)) ? Number(raw.liftleaseVehicleCount) : null };
    const previous = byDay.get(reported);
    if (!previous || previous[0].updated < updated) byDay.set(reported, [row]);
    else if (previous[0].updated === updated) previous.push(row);
  }
  return [...byDay.values()].map((rows) => {
    const signatures = new Set(rows.map(({ updated, vehicleCount, ...row }) => JSON.stringify(row)));
    return signatures.size === 1 ? rows[0] : { ...rows[0], problem: 'Conflicting lease records share the same source reporting date and import.' };
  }).sort((a, b) => a.reported.localeCompare(b.reported));
}
const asOf = (rows, on) => rows.filter((row) => row.reported <= on).at(-1);
function agreementOn(rows, on) {
  // An initial agreement can explicitly start before its first warehouse
  // import. Later same-start rate changes use the recorded source date.
  let row = asOf(rows, on) || rows[0];
  if (!row) return null;
  const datedNew = rows.filter((candidate) => candidate.start > row.start && candidate.start <= on).at(-1);
  if (datedNew) row = datedNew;
  const latestSameStart = rows.filter((candidate) => candidate.start === row.start).at(-1);
  // A reported termination applies to its stated end date, even if imported later.
  return { ...row, end: latestSameStart.end, invalidEnd: latestSameStart.invalidEnd,
    endReportedAt: latestSameStart.reported, endUpdatedAt: latestSameStart.updated };
}
function validAmount(row) { return Number.isSafeInteger(row?.amountCents) && row.amountCents >= 0; }
function linkedIds(links, ownerIds, divisionId, operator = false, members = null) {
  const profilesBySource = new Map();
  for (const link of links || []) {
    // Some source links contain cross-products of identities and locations.
    // Only canonical members of this division can receive its statement.
    const profiles = (link.profiles || []).map((profile) => ({ entityId: id(profile.entityId), divisionId: id(profile.divisionId || profile.division) }))
      .filter((profile) => !members || members.has(profile.entityId));
    const sourceId = key(operator ? link.sourceId : link.orionId);
    if (!sourceId) continue;
    const ids = profilesBySource.get(sourceId) || new Set();
    for (const profile of profiles) if (profile.divisionId === divisionId) ids.add(profile.entityId);
    profilesBySource.set(sourceId, ids);
  }
  const sources = [...profilesBySource.keys()].filter(source => ownerIds.some(owner => profilesBySource.get(source).has(owner)));
  const ambiguous = new Set(sources.filter(source => [...profilesBySource.get(source)].some(entity => !ownerIds.includes(entity))));
  return { sources, ambiguous, profilesBySource };
}

// A registration can link several roster profiles even within Austin. Require
// the same owner on an actual duty, the dated master and Orion operator history.
// A quiet second profile alone is insufficient to assign the whole lease.
function sharedRegistrationEvidence(snapshot, input, payee, week, sourceId, profiles) {
  if (snapshot.division.code !== 'DIV_13' || !week.commitment?.days || !snapshot.providers?.some(p => p.id === payee.id)) return null;
  const service = snapshot.facts.filter(f => f.date >= week.from && f.date <= week.to && hasReportedService(f));
  if (service.some(f => profiles.has(f.providerId) && f.providerId !== payee.id)) return null;
  const duties = service.filter(f => f.providerId === payee.id);
  const operators = [...new Set(duties.map(f => f.operatorId))].sort();
  if (!operators.length || service.some(f => operators.includes(f.operatorId) && f.providerId !== payee.id)) return null;
  const assignments = [];
  for (const operatorId of operators) {
    if (!operatorId || !snapshot.operators?.some(o => o.id === operatorId)) return null;
    const links = linkedIds(input.operatorLinks, [operatorId], id(snapshot.division), true);
    if (links.sources.length !== 1 || links.ambiguous.size) return null;
    const [sourceOperatorId] = links.sources;
    const rows = history((input.operators || []).filter(r => key(r.id) === sourceOperatorId), 'operator');
    const reports = new Set();
    for (let on = week.from; on <= week.to; on = addDays(on, 1)) {
      const row = asOf(rows, on);
      if (!row || row.problem || row.providerId !== sourceId || !sameRegion(row.location, snapshot.division)) return null;
      reports.add(row);
    }
    const duty = duties.find(f => f.operatorId === operatorId && f.dutyId && f.runCutId && f.routeId &&
      week.commitment.days.some(day => day.date === f.date && day.masterRevisionId && day.routes?.some(route =>
        route.assignmentId === f.runCutId && route.routeId === f.routeId && route.operatorId === operatorId && route.providerId === payee.id)));
    if (!duty) return null;
    assignments.push({ operatorId, sourceOperatorId, date: duty.date, dutyId: duty.dutyId, assignmentId: duty.runCutId, routeId: duty.routeId,
      masterRevisionId: week.commitment.days.find(day => day.date === duty.date).masterRevisionId,
      reports: [...reports].map(({ reported, updated, location }) => ({ reported, updated, location })) });
  }
  return { source: 'Compass master and published duty with dated Orion operator assignment', providerId: payee.id, sourceProviderId: sourceId, assignments };
}

export function calculateLeases({ data, snapshot, input, gap }) {
  const payee = data.payee || { type: 'provider', id: data.provider.id }, division = snapshot.division;
  const output = { version: 1, frequency: 'weekly', status: 'pending', complete: false, amountCents: null, rows: [] };
  const pending = (week, code, reason) => {
    output.rows.push({ from: week.from, through: week.to, status: 'pending', amountCents: null, reason });
    gap(code, reason, 'Check the dated Orion lease and assignments for the affected week. Only that weekly charge is excluded.', 1,
      [{ date: week.from, through: week.to, providerId: data.provider.id, providerName: payee.name || data.provider.name, field: 'Weekly lease', reason }]);
  };
  const owners = payee.type === 'operator' ? payee.sourceProviderIds || [] : [payee.id];
  const providerIds = snapshot.providers && new Set(snapshot.providers.map(row => row.id));
  const providerLinks = linkedIds(input?.providerLinks, owners, id(division), false, providerIds);
  const operatorLinks = linkedIds(input?.operatorLinks, [payee.id], id(division), true, snapshot.operators && new Set(snapshot.operators.map((row) => row.id)));
  const handover = payee.type === 'operator' && snapshot.providerHandovers?.find(row =>
    row.ownershipEvidence?.independentFrom && row.operatorId === payee.id && owners.includes(row.ownershipEvidence?.sourceProviderId));
  const companyLinks = handover && linkedIds(input?.handoverProviderLinks, [handover.providerId], id(division), false, providerIds);
  const providerHistory = new Map(providerLinks.sources.map((sourceId) => [sourceId, history((input?.providers || []).filter((row) => key(row.providerId) === sourceId), 'provider')]));
  const agreements = new Map();
  for (const raw of input?.agreements || []) {
    if (!providerLinks.sources.includes(key(raw.providerId))) continue;
    const group = `${key(raw.providerId)}:${key(raw.divisionID)}`;
    agreements.set(group, [...(agreements.get(group) || []), raw]);
  }
  const agreementHistory = [...agreements.values()].map((rows) => history(rows, 'agreement'));
  const operatorHistory = new Map(operatorLinks.sources.map((sourceId) => [sourceId, history((input?.operators || []).filter((row) => key(row.id) === sourceId), 'operator')]));
  const reportedLease = data.adjustments.some((row) => row.treatment === 'deduction' && /\b(lease|leasing|rental)\b/i.test(`${row.type || ''} ${row.description || ''}`));
  for (const week of data.weekly) {
    if (week.handoverDate) {
      pending(week, 'lease_partial_week', 'Ownership changed during this week. Verify the dated lease before applying a weekly charge.');
      continue;
    }
    if (!input?.available) { pending(week, 'lease_source', 'The Orion lease feed or its identity links could not be loaded.'); continue; }
    if (reportedLease) { pending(week, 'lease_reported_deduction', 'A lease deduction is already present in reported adjustments; an additional lease charge is excluded to avoid charging twice.'); continue; }
    const datedFacts = payee.type === 'operator' ? snapshot.facts.filter(fact => fact.operatorId === payee.id
      && fact.date >= week.from && fact.date <= week.to) : [];
    const review = handover?.ownershipEvidence;
    const reviewedLeaseWeek = review && week.from >= review.independentFrom && week.to < handover.effectiveFrom
      && datedFacts.some(hasReportedService)
      && datedFacts.every(fact => payeeOwnsFact(payee, fact) && fact.dutyId && fact.runCutId === review.runCutId && fact.routeId === review.routeId);
    const states = []; let reason = null, code = 'lease_record', ownershipEvidence;
    for (let on = week.from; on <= week.to; on = addDays(on, 1)) {
      let state;
      if (payee.type === 'operator') {
        const candidates = [...operatorHistory.values()].map((rows) => asOf(rows, on)).filter(Boolean);
        if (candidates.some((row) => row.problem)) { reason = candidates.find((row) => row.problem).problem; break; }
        const matching = candidates.filter((row) => sameRegion(row.location, division));
        if (matching.length !== 1 || operatorLinks.ambiguous.has(matching[0]?.sourceId)) { reason = 'A unique dated Orion operator lease amount is not available for this independent operator.'; break; }
        state = matching[0];
        if (!validAmount(state)) { reason = 'The operator lease amount is missing or invalid in Orion.'; break; }
        const formerOwner = providerLinks.sources.includes(state.providerId) && !providerLinks.ambiguous.has(state.providerId);
        // Orion can relabel the operator's unchanged individual lease before
        // the company starts service. Require a full verified independent week
        // and the company's exact Orion link. Provider lease rates stay separate.
        const linkedCompany = reviewedLeaseWeek && companyLinks.sources.includes(state.providerId) && !companyLinks.ambiguous.has(state.providerId);
        if (state.amountCents && !formerOwner && !linkedCompany) { reason = 'The dated Orion operator lease belongs to a different or unresolved provider assignment.'; code = 'lease_ownership'; break; }
        if (state.amountCents && datedFacts.some((fact) => !payeeOwnsFact(payee, fact))) { reason = 'This operator changes payee ownership within the lease week; the individual charge needs an allocation rule.'; code = 'lease_ownership'; break; }
        reason = state.amountCents ? serviceIssue(state.eligibilities, division) : null;
        state = { ...state, source: 'Orion operator lease', basis: 'Dated operator lease amount', active: true,
          ...(linkedCompany && !formerOwner ? { ownershipEvidence: { source: review.source, providerId: handover.providerId,
            operatorId: payee.id, effectiveFrom: handover.effectiveFrom, assignmentId: review.runCutId } } : {}) };
      } else {
        const identities = [...providerHistory.entries()].map(([sourceId, rows]) => ({ sourceId, row: asOf(rows, on) || rows[0] })).filter(({ row }) => row && sameRegion(row.location, division));
        if (!identities.length || identities.some(({ row }) => row.problem)) { reason = 'A unique Orion provider identity in this division could not be established for its lease.'; code = 'lease_identity'; break; }
        const shared = identities.find(({ sourceId }) => providerLinks.ambiguous.has(sourceId));
        if (shared) {
          ownershipEvidence ??= sharedRegistrationEvidence(snapshot, input, payee, week, shared.sourceId, providerLinks.profilesBySource.get(shared.sourceId));
          if (identities.length !== 1 || shared.row.reported > on || ownershipEvidence?.sourceProviderId !== shared.sourceId) {
            reason = 'Several profiles share the Orion lease account. The dated duties, Compass master and Orion assignments do not confirm a single provider for this week.';
            code = 'lease_identity'; break;
          }
        }
        const matching = agreementHistory.filter((rows) => identities.some(({ sourceId }) => sourceId === rows[0]?.providerId));
        if (matching.length !== 1) {
          const zero = identities.length === 1 && asOf(providerHistory.get(identities[0].sourceId), on);
          if (!matching.length && zero && zero.amountCents === 0) state = { ...zero, source: 'Orion provider record', basis: 'Explicit zero lease rate', active: true };
          else { reason = matching.length ? 'Multiple Orion lease accounts match this provider; their amounts cannot be added without a unique lease scope.' : 'Orion has no provider lease total and dated agreement for this payee.'; break; }
        } else {
          const record = agreementOn(matching[0], on);
          if (record.problem || !record.start || record.invalidEnd || record.end && record.end < record.start || !validAmount(record)) { reason = record.problem || 'The provider lease record has a missing or invalid amount or date.'; break; }
          const identity = identities.find(({ sourceId }) => sourceId === record.providerId);
          reason = record.amountCents ? serviceIssue(identity.row.eligibilities, division) : null;
          state = { ...record, source: 'Orion provider lease', basis: 'Provider weekly total; vehicle count is not a multiplier', active: on >= record.start && (!record.end || on <= record.end) };
          state.amountCents = state.active ? record.amountCents : 0;
        }
      }
      if (reason) { code = 'lease_service_scope'; break; }
      states.push(ownershipEvidence ? { ...state, ownershipEvidence } : state);
    }
    if (reason) { pending(week, code, reason); continue; }
    const signatures = new Set(states.map((state) => JSON.stringify([state.sourceId, state.location, state.amountCents, state.active, state.source])));
    if (states.length !== 7 || signatures.size !== 1) { pending(week, 'lease_partial_week', 'The lease starts, ends, changes rate or changes assignment within this week; no partial-week rule is recorded.'); continue; }
    const state = states[0];
    const evidence = [...new Map(states.map((row) => [JSON.stringify(row), row])).values()].map(({ eligibilities, ...row }) => row);
    output.rows.push({ from: week.from, through: week.to, status: state.amountCents ? 'deducted' : 'no_charge', weeklyAmountCents: state.amountCents,
      amountCents: state.amountCents, source: state.source, basis: state.basis, sourceId: state.sourceId,
      leaseStart: state.start, leaseEnd: state.end, vehicleCount: state.vehicleCount, evidence });
  }
  const known = output.rows.filter((row) => Number.isSafeInteger(row.amountCents));
  const amount = known.reduce((sum, row) => sum + row.amountCents, 0);
  if (known.length && !Number.isSafeInteger(amount)) {
    gap('lease_precision', 'The combined lease charge exceeds supported monetary precision.', 'Review the amounts reported in Orion; the lease total is excluded.');
  }
  output.amountCents = known.length && Number.isSafeInteger(amount) ? amount : null;
  output.complete = known.length === output.rows.length && output.amountCents !== null;
  output.status = output.complete ? 'complete' : known.length ? 'partial' : 'pending';
  return output;
}
