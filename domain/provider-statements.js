import { STANDARD_SERVICE_CODES } from './workspace-scope.js';
import { createHash } from 'node:crypto';
import { summarizePerformance } from './warehouse-performance.js';
import { calculationEngineView } from './calculation-engine.js';
import { payeeOwnsFact, statementRelatedOperator, supportsHandover } from './payees.js';
import { datedOrionOwner } from './operations-commitment.js';
import { hasReportedService } from './statement-activity.js';
import { reviewedScheduleFor } from './division13-contract-hours.js';
import { effectiveRouteAmendment } from './contract-hours-amendments.js';

export class StatementError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export const addDays = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);

// A batch query serves the provider, but each operator still receives only
// relevant source groups. Keep whole groups so corrected/conflicting copies
// cannot be resurrected by filtering individual versions first.
export function financialRecordsForOperator(raw, data, history, identities, operatorId) {
  const key = (value) => String(value || '').trim().toLowerCase();
  const operatorSources = new Set(identities.filter((link) => link.kind === 'operator' && link.profiles.some((profile) => profile.entityId === operatorId)).map((link) => key(link.sourceId)));
  const usedVehicles = new Set(data.facts.filter((fact) => fact.operatorId === operatorId).flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])]).filter(Boolean));
  const vehicleSources = new Set(identities.filter((link) => link.kind === 'vehicle' && link.profiles.some((profile) => usedVehicles.has(profile.entityId))).map((link) => key(link.sourceId)));
  const orionIds = new Set((raw.orion || []).filter((row) => operatorSources.has(key(row.referenceOperatorId)) || operatorSources.has(key(row.operatorId))).map((row) => key(row.id)));
  const transactions = new Set((raw.tolls || []).filter((row) => vehicleSources.has(key(row.fleet_id)) || row.candidate_vehicle_ids?.some(id => usedVehicles.has(id))).map((row) => key(row.transaction_number)));
  const driverIds = new Set(history.facts.filter((fact) => fact.operatorId === operatorId && fact.uberDriverUuid).map((fact) => key(fact.uberDriverUuid)));
  return { ...raw,
    orion: (raw.orion || []).filter((row) => orionIds.has(key(row.id))),
    tolls: (raw.tolls || []).filter((row) => transactions.has(key(row.transaction_number))),
    fastrak: (raw.fastrak || []).filter((row) => vehicleSources.has(key(row.fleet_id)) || row.candidate_vehicle_ids?.some(id=>usedVehicles.has(id))),
    uberTolls: (raw.uberTolls || []).filter((row) => driverIds.has(key(row.driver_uuid))),
  };
}

// A dated financial entry must belong to exactly one historical provider.
// Today's roster assignment is never evidence of historical ownership.
export function financialProvider(facts, operatorId, row) {
  const dated = facts.filter((fact) => fact.operatorId === operatorId && fact.date >= (row.periodStart || row.date) && fact.date <= (row.periodEnd || row.date));
  const owners = new Set(dated.map((fact) => fact.providerId));
  return owners.size === 1 && !owners.has(null) && !owners.has(undefined) && !owners.has('') ? [...owners][0] : null;
}

export function providerStatementData(data, providerId, financial = { status: 'unavailable', operators: [] }, selectedPayee = null, ownershipInput = null) {
  const provider = selectedPayee || data.providers.find((row) => row.id === providerId);
  if (!provider) return null;
  const payee = selectedPayee || { type: 'provider', id: providerId, name: provider.name };
  const facts = data.facts.filter((row) => payeeOwnsFact(payee, row));
  const events = data.events.filter((row) => payeeOwnsFact(payee, row));
  const summaryFor = (from, to) => summarizePerformance(facts.filter((row) => row.date >= from && row.date <= to), events.filter((row) => row.date >= from && row.date <= to));
  const operators = data.operators.filter((operator) => facts.some((row) => row.operatorId === operator.id) || events.some((row) => row.operatorId === operator.id)).map((operator) => ({
    id: operator.id, name: operator.name,
    summary: summarizePerformance(facts.filter((row) => row.operatorId === operator.id), events.filter((row) => row.operatorId === operator.id)),
  }));
  const daily = [...new Set([...facts, ...events].map((row) => row.date))].sort().map((date) => ({ date, summary: summaryFor(date, date) }));
  const transition = supportsHandover(data.division) && data.providerHandovers?.find(row =>
    (payee.type === 'operator' ? row.operatorId === payee.id : row.providerId === payee.id)
    && row.effectiveFrom > data.period.from && row.effectiveFrom <= data.period.to
    && data.facts.some(fact => fact.date < row.effectiveFrom && fact.operatorId === row.operatorId
      && row.sourceProviderIds?.includes(fact.providerId) && hasReportedService(fact))
    && data.facts.some(fact => fact.date >= row.effectiveFrom && fact.providerId === row.providerId
      && fact.operatorId === row.operatorId && hasReportedService(fact)));
  const weekly = [0, 7].map((offset) => {
    const from = addDays(data.period.from, offset), to = addDays(from, 6);
    const split = data.division?.code === 'DIV_6' && transition && transition.effectiveFrom > from && transition.effectiveFrom <= to;
    const disputed = data.division?.code === 'DIV_6' && data.providerHandovers?.find(link =>
      (payee.type === 'operator' ? link.operatorId === payee.id : link.providerId === payee.id)
      && link.ownershipEvidence?.publishedExceptions?.some(row => row.date >= from && row.date <= to
        && data.facts.some(fact => fact.providerId === link.providerId && fact.date === row.date && fact.dutyId === row.dutyId)));
    return { from, to, ...(split || disputed ? { handoverDate:(disputed || transition).effectiveFrom } : {}),
      summary: summaryFor(from, to), contractedHours: null, qualifyingHours: null, attainment: null, tier: null };
  }).filter(week => !transition || (payee.type === 'operator' ? week.from < transition.effectiveFrom : week.to >= transition.effectiveFrom));
  let ownershipReview = 0, sourceReview = 0;
  const candidates = [], ownershipRecords = [], reviewRecords = new Map();
  for (const row of financial.fleetTolls || []) {
    const fleet = row.ownershipEvidence?.fleet;
    if (data.division.code !== 'DIV_13' || row.treatment !== 'expense' || row.category !== 'tolls'
      || fleet?.payeeType !== payee.type || fleet.payeeId !== payee.id || !payeeOwnsFact(payee, row)) continue;
    candidates.push({ ...row, operatorName: row.operatorId ? data.operators.find(o => o.id === row.operatorId)?.name || null : null });
  }
  for (const result of financial.operators) {
    sourceReview += Object.values(result.review || {}).reduce((total, count) => total + (Number.isInteger(count) ? count : 0), 0);
    const operatorName = data.operators.find(item => item.id === result.operatorId)?.name || 'Operator';
    for (const row of result.reviewRecords || []) {
      if (row.candidateVehicleIds?.length) {
        const possibleActivity = data.facts.filter(fact => fact.date === row.date && [fact.vehicleId,...(fact.vehicleIds || [])].some(id => row.candidateVehicleIds.includes(id)));
        if (possibleActivity.length && !possibleActivity.some(fact => payeeOwnsFact(payee,fact))) { sourceReview--; continue; }
      }
      if (reviewRecords.has(row.id)) sourceReview--;
      else reviewRecords.set(row.id, { ...row, operatorId: result.operatorId, operatorName });
    }
    for (const row of result.providerRows || []) {
      if (row.matchingPolicy === 'div13_vehicle_v1' && payee.type === 'provider' && row.providerId === providerId) candidates.push({ ...row, operatorId: null, operatorName: null });
      else if (row.matchingPolicy === 'div13_vehicle_v1' && payee.type === 'operator' && row.candidateOperatorIds.includes(payee.id) && !reviewRecords.has(row.id)) {
        sourceReview++;
        reviewRecords.set(row.id, { ...row, reason: 'This shared vehicle toll cannot be assigned to one independent operator.', unconfirmedOperator: true });
      }
    }
    for (const row of result.rows) {
      const vehicleMatched = row.matchingPolicy === 'div13_vehicle_v1';
      const ownershipFacts = vehicleMatched ? data.facts.filter(fact => fact.vehicleId === row.vehicleId || fact.vehicleIds?.includes(row.vehicleId)) : data.facts;
      const dated = ownershipFacts.filter(fact => fact.operatorId === result.operatorId && fact.date >= (row.periodStart || row.date) && fact.date <= (row.periodEnd || row.date));
      // Posting dates may fall on a non-working day. Only a point-date Orion
      // entry can use its dated operator history; never infer from today's
      // roster, override conflicting duty ownership, or split period credits.
      const historical = payee.type === 'provider' && !dated.length && row.source === 'Orion' && !row.periodStart && !row.periodEnd
        ? datedOrionOwner(data, ownershipInput, result.operatorId, row.date) : null;
      const owner = financialProvider(ownershipFacts, result.operatorId, row) || (data.providers.some(provider => provider.id === historical?.providerId) ? historical.providerId : null);
      const unresolved = () => {
        ownershipReview++;
        ownershipRecords.push({ ...row, operatorId: result.operatorId, operatorName,
          reason: dated.length ? 'Conflicting provider assignments cover this adjustment date or report period.' : 'No dated provider assignment could be confirmed for this adjustment date.' });
      };
      if (payee.type === 'operator') {
        if (result.operatorId !== payee.id) continue;
        // A confirmed later company owns its dated entries. They are neither
        // independent-operator charges nor unresolved ownership on that section.
        if (owner && dated.length && dated.every(fact => !payeeOwnsFact(payee, fact))) continue;
        if (!dated.length || !dated.every((fact) => payeeOwnsFact(payee, fact))) { unresolved(); continue; }
      } else {
        if (!owner) { unresolved(); continue; }
        if (owner !== providerId) continue;
      }
      candidates.push({ ...row, operatorId: result.operatorId, operatorName,
        ...(historical ? { ownershipEvidence: historical.ownershipEvidence } : {}) });
    }
  }
  const grouped = new Map();
  for (const row of candidates) grouped.set(row.id, [...(grouped.get(row.id) || []), row]);
  const adjustments = [];
  for (const rows of grouped.values()) {
    // The same transaction must never be credited to two operators.
    if (new Set(rows.map((row) => JSON.stringify(row))).size !== 1) { ownershipReview++; continue; }
    adjustments.push(rows[0]);
  }
  adjustments.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const sum = (predicate) => {
    if (financial.status !== 'available') return null;
    const rows = adjustments.filter(predicate);
    if (rows.some((row) => !Number.isSafeInteger(row.amountCents))) return null;
    const value = rows.reduce((total, row) => total + row.amountCents, 0);
    return Number.isSafeInteger(value) ? value : null;
  };
  return {
    provider: { id: provider.id, name: provider.name }, ...(selectedPayee ? { payee: { type: payee.type, id: payee.id, name: payee.name,
      ...(payee.type === 'operator' ? { sourceProviderIds: [...new Set([...(payee.sourceProviderIds || []), ...facts.map((row) => row.providerId)])].sort() } : {}) } } : {}), summary: summarizePerformance(facts, events), operators, daily, weekly, adjustments,
    financial: { status: financial.status, ...(financial.tollCoverage ? { tollCoverage: financial.tollCoverage } : {}), ownershipReview, sourceReview, ownershipRecords, reviewRecords: [...reviewRecords.values()],
      ...(financial.operators.some(row => row.sourceNotices?.length) ? { sourceNotices: [...new Set(financial.operators.flatMap(row => row.sourceNotices || []))] } : {}),
      uberTollSourceAvailable: financial.operators.some((row) => row.uberTollSourceAvailable),
      missingIdentity: financial.operators.filter((row) => !row.identityLinked && [...(row.rows || []), ...(row.reviewRecords || [])].some(entry => entry.matchingPolicy !== 'div13_vehicle_v1')).length },
    totals: { grossCents: null, creditsCents: sum((row) => row.treatment === 'credit'),
      deductionsCents: sum((row) => row.treatment === 'deduction'), tollExpensesCents: financial.tollCoverage?.status === 'partial' && !adjustments.some(row => row.category === 'tolls' && row.treatment === 'expense') ? null : sum((row) => row.category === 'tolls' && row.treatment === 'expense'),
      otherExpensesCents: sum((row) => row.category !== 'tolls' && row.treatment === 'expense'), leaseCents: null, netCents: null },
    unassignedActivity: facts.filter((row) => hasReportedService(row) && !operators.some((operator) => operator.id === row.operatorId)).length,
  };
}

// Pin every effective version within the cycle, including agreement revisions.
// Provider settings take precedence; a saved assignment is not proof of a signed contract.
export function statementTerms(library, revisions, division, cycle, scheduleId, providerId = null, operatorId = null) {
  if (scheduleId && !library.schedules.some((row) => row.id === scheduleId && row.divisionCodes.includes(division.code))) throw new StatementError('Choose an engine from this division.');
  // A blank Schedule A (including a sole variant) is only a reference.
  // A typed recipient needs a dated assignment to use it for service.
  const assignedOnly = division.code === 'DIV_6' || ((providerId || operatorId) && STANDARD_SERVICE_CODES.includes(division.code));
  const segments = [];
  for (let date = cycle.startDate; date <= cycle.endDate; date = addDays(date, 1)) {
    const view = calculationEngineView(library, division, { revisions, on: date, providerId, operatorId });
    const selectedId = view.activeEngineId || (!assignedOnly && (scheduleId || (view.schedules.length === 1 && view.schedules[0].id)));
    if (!selectedId) continue;
    const schedule = view.schedules.find((row) => row.id === selectedId);
    if (!schedule) continue; // A new engine must never apply before its start date.
    const agreement = view.agreements.find((row) => row.id === schedule.agreementId);
    const original = (id) => division.code === 'DIV_6' ? null : [...library.schedules, ...library.agreements].find((row) => row.id === id).source;
    const payee = { type: operatorId ? 'operator' : 'provider', id: operatorId || providerId };
    const reviewed = reviewedScheduleFor(division, payee, date, revisions);
    const revision = schedule.selectedRevision;
    const completed = division.code === 'DIV_13' && (operatorId ? revision.operatorId === operatorId : providerId && revision.providerId === providerId)
      && revision.reason?.startsWith('Completed contract ') && Number.isFinite(schedule.contractCore?.weeklyHours)
      ? { ...schedule.contractCore, effectiveFrom: revision.effectiveFrom, file: schedule.contractReference, revisionId: revision.id } : null;
    const signedSchedule = completed && (!reviewed || completed.effectiveFrom >= reviewed.effectiveFrom) ? completed : reviewed;
    const routes = division.code === 'DIV_13' && providerId && !operatorId
      ? effectiveRouteAmendment(revisions, division.id, providerId, date) : null;
    const key = [schedule.id, revision.id, agreement.id, agreement.selectedRevision.id, signedSchedule?.hash || signedSchedule?.revisionId,
      ...(routes ? [routes.id] : []), ...(schedule.rateAmendmentId ? ['rates', schedule.rateAmendmentId] : [])].join(':');
    if (segments.at(-1)?.key === key) { segments.at(-1).through = date; continue; }
    segments.push({ key, from: date, through: date,
      schedule: { id: schedule.id, revisionId: schedule.selectedRevision.id, name: schedule.name, tuiMode: schedule.tuiMode,
        rules: schedule.rules, fuel: schedule.fuel, tui: schedule.tui,
        ...(routes ? { routeAmendmentId: routes.id } : {}),
        ...(schedule.rateAmendmentId ? { rateAmendmentId: schedule.rateAmendmentId } : {}),
        contractCore: routes ? { weeklyHours: schedule.contractCore?.weeklyHours ?? null, timezone: routes.routeSchedule.timezone, routes: structuredClone(routes.routeSchedule.routes) }
          : signedSchedule && !schedule.contractCore?.routes?.length
          ? { weeklyHours: signedSchedule.weeklyHours, timezone: signedSchedule.timezone, routes: signedSchedule.routes } : schedule.contractCore,
        ...(signedSchedule ? { signedSchedule } : {}), scope: revision.operatorId ? 'operator' : revision.providerId ? 'provider' : 'division', providerId: revision.providerId || null,
        ...(schedule.selectedRevision.operatorId ? { operatorId: schedule.selectedRevision.operatorId } : {}),
        ...(schedule.selectedRevision.handover ? { handover: structuredClone(schedule.selectedRevision.handover) } : {}),
        contractReference: schedule.contractReference,
        rates: schedule.rates, paymentBasis: schedule.paymentBasis, notes: schedule.notes, reviewNotes: schedule.reviewNotes,
        uberStandards: schedule.uberStandards, source: original(schedule.id) },
      agreement: { id: agreement.id, revisionId: agreement.selectedRevision.id, name: agreement.name, notes: agreement.notes, contractReference: agreement.contractReference, source: original(agreement.id), scope: agreement.selectedRevision.operatorId ? 'operator' : agreement.selectedRevision.providerId ? 'provider' : 'division',
        ...(agreement.selectedRevision.handover ? { handover: structuredClone(agreement.selectedRevision.handover) } : {}) },
    });
  }
  return segments;
}

export function buildStatement({ division, cycle, data, terms }) {
  const relatedOperator = statementRelatedOperator({ division, ...data });
  const content = { schemaVersion: data.calculation ? 2 : 1, status: 'draft', currency: 'USD',
    division: { id: division.id, code: division.code, name: division.name, serviceType: division.serviceType },
    cycle, ...data, terms, ...(relatedOperator ? { relatedOperator } : {}),
    pending: data.calculation ? data.calculation.gaps.map((gap) => gap.message) : [
      'Service income and net payment await confirmed provider contract assignment, billable activity and incentive eligibility.',
      'Vehicle lease deductions have not been configured.',
      ...(!terms.length ? ['Select a Schedule A reference to include the applicable dated terms.'] : []),
      ...(data.financial.status !== 'available' ? ['Financial source unavailable. Adjustment totals are pending.'] : []),
      ...(data.financial.ownershipReview ? [`${data.financial.ownershipReview} financial entries need historical provider attribution and are excluded.`] : []),
      ...(data.financial.sourceReview || data.financial.missingIdentity ? ['Some financial records need source or identity review. Only verified entries are included.'] : []),
      ...(division.serviceType === 'uber' && !data.financial.uberTollSourceAvailable ? ['A dedicated Uber toll-refund feed is not available for this selection.'] : []),
    ],
  };
  return { ...content, contentHash: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}
