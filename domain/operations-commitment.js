import { payeeOwnsFact } from './payees.js';
import { hasReportedService } from './statement-activity.js';

const id = value => value == null ? null : String(value._id || value);
const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const day = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const excluded = row => row.isExtra || ['off', 'removed', 'retired'].includes(row.status) || row.routeType === 'standby';
const identity = row => `${row.date}:${row.dutyId ? `day:${row.dutyId}` : row.runCutId ? `cut:${row.runCutId}` : row.key}`;
const signature = row => JSON.stringify([row.operatorId, row.providerId, row.hours, row.startTime, row.endTime, !!excluded(row)]);
const sourceKey = value => String(value || '').trim().toLowerCase();
const regionCodes = { 2: 'IL', 3: 'TX', 5: 'CA', 6: 'FL', 7: 'MI', 8: 'OH', 10: 'OR', 11: 'GA', 12: 'PA', 13: 'ATX', 14: 'KTX' };

// Unworked deployment duties need dated ownership too. Reuse the existing
// projected Orion histories and exact source links, never today's roster owner.
export function datedOrionOwner(snapshot, input, operatorId, on) {
  if (!input?.available || !input.linksAvailable) return null;
  const divisionId = id(snapshot.division), divisionNumber = Number(snapshot.division.code?.match(/\d+/)?.[0]);
  const sources = (input.operatorLinks || []).filter(link => {
    const profiles = link.profiles.filter(profile => id(profile.divisionId || profile.division) === divisionId);
    const owners = [...new Set(profiles.map(profile => snapshot.operatorAliases?.[id(profile.entityId)] || id(profile.entityId)))];
    return owners.length === 1 && owners[0] === operatorId;
  }).map(link => sourceKey(link.sourceId));
  const latest = new Map();
  for (const row of input.operators || []) {
    if (!sources.includes(sourceKey(row.id)) || !/^\d{4}-\d{2}-\d{2}$/.test(day(row.request_date)) || day(row.request_date) > on || !row.ingestion_date || !Number.isFinite(+new Date(row.ingestion_date))) continue;
    const key = sourceKey(row.id), rank = `${day(row.request_date)}:${new Date(row.ingestion_date).toISOString()}`, previous = latest.get(key);
    if (!previous || rank > previous.rank) latest.set(key, { rank, rows: [row] });
    else if (rank === previous.rank) previous.rows.push(row);
  }
  const rows = [...latest.values()].flatMap(value => value.rows);
  if (!rows.length || rows.some(row => ![sourceKey(snapshot.division.code), sourceKey(`${divisionNumber}-${regionCodes[divisionNumber]}`)].includes(sourceKey(row.divisionID).replace(/\s/g, '')))) return null;
  const providers = [...new Set(rows.map(row => sourceKey(row.providerId)).filter(Boolean))];
  if (providers.length !== 1 || rows.some(row => !row.providerId)) return null;
  const matching = (input.providerLinks || []).filter(link => sourceKey(link.orionId) === providers[0]);
  const owners = [...new Set(matching.flatMap(link => link.profiles || []).filter(profile => id(profile.division || profile.divisionId) === divisionId
    && snapshot.providers.some(provider => provider.id === id(profile.entityId))).map(profile => id(profile.entityId)))];
  if (owners.length > 1) return null;
  return { providerId: owners[0] || `orion:${providers[0]}`, ownershipEvidence: { source: 'Dated Orion operator assignment',
    sourceOperatorIds: [...new Set(rows.map(row => sourceKey(row.id)))], sourceProviderId: providers[0],
    reports: [...new Set(rows.map(row => `${day(row.request_date)} / ${new Date(row.ingestion_date).toISOString()}`))] } };
}

// Keep published schedules as reference even when no service was reported.
// Only a conflict affecting recorded work can become a VDP issue.
export function publishedSchedules(raw, resolveOperator) {
  if (raw.division.type === 'uber') return [];
  const rows = new Map();
  for (const entry of raw.entries || []) {
    if (id(entry.division) !== id(raw.division)) continue;
    const deployment = entry.deployment || {};
    const assignments = [...(deployment.assignments || [])];
    if (!assignments.length && (deployment.runCutDay || deployment.runCut || known(deployment.scheduledRevenueHours))) assignments.push(deployment);
    for (const component of entry.components || []) {
      const assignment = component.assignment;
      if (assignment && (assignment.runCutDay || assignment.runCut || known(assignment.scheduledRevenueHours))) assignments.push(assignment);
    }
    assignments.forEach((assignment, index) => {
      const row = { key: `${id(entry)}:${index}`, date: day(entry.date), dutyId: id(assignment.runCutDay), runCutId: id(assignment.runCut),
        routeId: id(entry.route), route: deployment.canonicalRoute || entry.sourceRouteCodes?.join(', ') || 'Unreported route', routeType: deployment.routeType,
        operatorId: resolveOperator(assignment.operator), providerId: id(assignment.provider),
        hours: known(assignment.scheduledRevenueHours) ? assignment.scheduledRevenueHours : null,
        serviceHours: known(assignment.scheduledServiceHours) ? assignment.scheduledServiceHours : null,
        startTime: assignment.startTime || null, endTime: assignment.endTime || null,
        isExtra: assignment.isExtra === true, status: assignment.status,
        // A vehicle may belong to a different provider. The explicit published
        // driver/provider assignment still owns this duty; do not block on a
        // descriptive vehicle-provider warning after the source resolved it.
        reason: assignment.provider ? null : 'Published schedule has no provider assignment.',
        source: 'Published operations schedule', entryIds: [id(entry)] };
      const key = identity(row), previous = rows.get(key);
      if (!previous) rows.set(key, { ...row, key, operatorIds: [row.operatorId], providerIds: [row.providerId] });
      else {
        previous.entryIds = [...new Set([...previous.entryIds, ...row.entryIds])];
        previous.operatorIds = [...new Set([...previous.operatorIds, row.operatorId])];
        previous.providerIds = [...new Set([...previous.providerIds, row.providerId])];
        if (signature(previous) !== signature(row)) {
          previous.conflict = true;
          previous.reason = 'Published copies disagree on this duty’s scheduled hours, window or assignment.';
        } else if (row.reason) previous.reason = row.reason;
      }
    });
  }
  return [...rows.values()];
}

// Schedule A V. A regular operator covering an extra route does not acquire
// a standby guarantee. Keep the dated standby schedule separate from TUI.
export function standbyAssignments(snapshot, payee, facts, week) {
  const inWeek = row => row.date >= week.from && row.date <= week.to;
  const active = facts.filter(inWeek);
  const assignments = (snapshot.scheduledDuties || []).filter(row => inWeek(row) && payeeOwnsFact(payee,row)
    && row.routeType === 'standby' && row.operatorId && !row.conflict && !row.isExtra
    && !['removed','off','retired','inactive'].includes(row.status));
  const operators = new Set(active.filter(f => f.operatorId && (f.routeType === 'standby'
    || assignments.some(row => row.operatorId === f.operatorId))).map(f => f.operatorId));
  return [...operators].map(operatorId => {
    // Published schedules are already deduplicated by dated duty. Service
    // hours are the availability commitment, independent of utilization.
    const duties = assignments.filter(row => row.operatorId === operatorId);
    const days = [...new Set(duties.map(row => row.date))].sort();
    const hours = duties.length && duties.every(row => known(row.serviceHours))
      ? Math.round(duties.reduce((sum,row) => sum + row.serviceHours, 0) * 1e6) / 1e6 : null;
    return {operatorId, days, hours, amountCents:null};
  });
}

// Published duty snapshots already contain the date's schedule and thresholds.
// Never rebuild them from today's master or reject them for a later audit start.
export function operationsCommitment(snapshot, inputs, payee, from, to, ownershipInput = null) {
  const includeAdditionalService = snapshot.division.code === 'DIV_13';
  const excludedHere = row => excluded({ ...row, isExtra: includeAdditionalService ? false : row.isExtra });
  const inWeek = row => row.date >= from && row.date <= to;
  const resolveOperator = value => snapshot.operatorAliases?.[id(value)] || id(value);
  const all = snapshot.scheduledDuties || [];
  const rows = all.filter(inWeek).map(row => ({ ...row }));
  const facts = snapshot.facts.filter(row => inWeek(row) && hasReportedService(row));
  const reported = facts.filter(row => payeeOwnsFact(payee, row));
  const matchesReportedDuty = row => reported.some(fact => fact.date === row.date && (fact.dutyId && row.dutyId ? fact.dutyId === row.dutyId
    : fact.runCutId && row.runCutId ? fact.runCutId === row.runCutId && fact.operatorId === row.operatorId : fact.operatorId === row.operatorId && fact.routeId === row.routeId));
  const relevant = row => payeeOwnsFact(payee, row) || (row.conflict && (payee.type === 'operator'
    ? row.operatorIds.includes(payee.id) && row.providerIds.some(provider => payee.sourceProviderIds.includes(provider))
    : row.providerIds.includes(payee.id)));
  const potentialOwner = row => {
    if (row.providerId) return relevant(row);
    if (!row.operatorId) return false;
    if (payee.type === 'operator') return row.operatorId === payee.id;
    // These candidates only flag an unresolved assignment. They never attribute
    // historical hours using today's provider or a different day's activity.
    return snapshot.operators.some(operator => operator.id === row.operatorId && operator.providerId === payee.id)
      || all.some(duty => duty.operatorId === row.operatorId && duty.providerId === payee.id);
  };
  for (const duty of inputs?.scheduledDays || []) {
    const date = day(duty.date);
    if (date < from || date > to || id(duty.division) !== id(snapshot.division)) continue;
    const actual = duty.actualReconciliation;
    const baseline = actual ? actual.baseline || {} : duty;
    const operatorId = resolveOperator(baseline.operator || actual?.operator || duty.operator);
    if (rows.some(row => row.date === date && (row.dutyId === id(duty)
      || row.runCutId && row.runCutId === id(duty.runCut) && row.operatorId === operatorId))) continue;
    const datedProviders = [...new Set(facts.filter(fact => fact.date === date && fact.operatorId === operatorId).map(fact => fact.providerId).filter(Boolean))];
    const ownership = datedOrionOwner(snapshot, ownershipInput, operatorId, date);
    const reconciledProvider = !actual?.operator || resolveOperator(actual.operator) === operatorId ? id(actual?.provider) : null;
    const providerId = reconciledProvider || (datedProviders.length === 1 ? datedProviders[0] : ownership?.providerId || null);
    // Unused/unassigned slots do not become an individual payee's obligation.
    if (!operatorId && !providerId) continue;
    const row = { key: `${date}:day:${id(duty)}`, date, dutyId: id(duty), runCutId: id(duty.runCut), routeId: id(duty.route),
      route: snapshot.routes?.find(route => id(route) === id(duty.route))?.code || 'Unreported route',
      routeType: inputs?.master?.routes?.find(route => id(route) === id(duty.route))?.type,
      operatorId, providerId, ...(ownership && providerId === ownership.providerId ? { ownershipEvidence: ownership.ownershipEvidence } : {}), hours: known(baseline.revenueHours) ? baseline.revenueHours : null,
      serviceHours: known(baseline.serviceHours) ? baseline.serviceHours : null,
      startTime: baseline.startTime || actual?.scheduledStartTime || null, endTime: baseline.endTime || actual?.scheduledEndTime || null,
      isExtra: duty.isExtra === true, status: baseline.status, source: 'Dated deployment schedule', entryIds: [],
      reason: providerId ? null : 'Dated provider assignment is missing for this scheduled duty.',
      closed: (duty.disposition === 'closed_suspended' || /cancelled|canceled/.test(actual?.dutyStatus || ''))
        && !actual?.actualStartAt && !actual?.actualEndAt && !(actual?.actualServiceHours > 0) && !(actual?.actualRevenueHours > 0) };
    if (potentialOwner(row)) rows.push(row);
  }
  const selected = rows.filter(row => (!excludedHere(row) || row.conflict) && (relevant(row) || potentialOwner(row)));
  const issues = [];
  const issue = (row, reason, blocksAttendance = true) => issues.push({ date: row.date, dutyId: row.dutyId, route: row.route, blocksAttendance,
    operatorId: row.operatorId, operatorName: snapshot.operators.find(operator => operator.id === row.operatorId)?.name || 'Unassigned operator', reason });
  for (const row of selected) {
    row.operatorName = snapshot.operators.find(operator => operator.id === row.operatorId)?.name || 'Unassigned operator';
    if (matchesReportedDuty(row)) {
      if (row.reason) issue(row, row.reason);
      else if (!known(row.hours)) issue(row, 'Scheduled system utilization hours are missing from this duty.', false);
    }
  }
  for (const fact of facts.filter(fact => payeeOwnsFact(payee, fact) && (includeAdditionalService || !fact.attendance?.isExtra) && fact.attendance?.status !== 'off')) {
    const matching = selected.filter(row => row.date === fact.date && (fact.dutyId && row.dutyId ? row.dutyId === fact.dutyId
      : fact.runCutId && row.runCutId ? fact.runCutId === row.runCutId && fact.operatorId === row.operatorId : row.operatorId === fact.operatorId && row.routeId === fact.routeId));
    if (matching.some(row => row.providerId !== fact.providerId || row.operatorId !== fact.operatorId)) issue(fact, 'The operation and scheduled duty have different operator/provider assignments.');
  }
  const usable = selected.filter(row => !row.reason && known(row.hours));
  const missingAttendance = selected.filter(row => !row.reason).filter(row => !facts.some(fact => fact.date === row.date && fact.operatorId === row.operatorId
    && (fact.dutyId && row.dutyId ? fact.dutyId === row.dutyId : fact.runCutId && row.runCutId ? fact.runCutId === row.runCutId : fact.routeId === row.routeId)));
  return { hours: usable.length ? Math.round(usable.reduce((sum, row) => sum + row.hours, 0) * 1e6) / 1e6 : null,
    historical: selected.length > 0 && selected.every(row => !row.reason && known(row.hours)) && !issues.length, attendanceComplete: !issues.some(row => row.blocksAttendance), basis: 'Dated operations scheduled system utilization hours', source: 'operations',
    rows: selected, issues, missingAttendance };
}
