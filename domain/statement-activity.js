import { usesServiceQueue } from './workspace-scope.js';

// Only these published metrics are needed to list saved and in-progress VDPs.
// Older native records can project them without loading the full statement.
const fields = ['completedTrips', 'missingTripRecords', 'revenueHours', 'missingHourRecords',
  'otpPct', 'otpOnTime', 'otpEligible', 'otpMissingRecords', 'otpEstimated', 'otpCoverage.complete'];
export const performanceProjection = Object.fromEntries(fields.flatMap(field => [
  ['summary.' + field, 1], ['recipientSections.summary.' + field, 1],
]));

export function statementPerformance(statement) {
  if (!usesServiceQueue(statement.division?.code)) return {};
  if (statement.performance) return { performance: statement.performance };
  const sections = statement.recipientSections?.length ? statement.recipientSections : [statement];
  const parts = sections.map(section => section.summary || {});
  const sum = field => {
    const values = parts.map(part => part[field]).filter(Number.isFinite);
    return values.length ? values.reduce((a,b) => a+b, 0) : null;
  };
  const eligible = sum('otpEligible'), onTime = sum('otpOnTime');
  return { performance: {
    completedTrips: sum('completedTrips') ?? statement.summary?.completedTrips ?? null,
    partialTrips: parts.some(s => s.completedTrips == null || s.missingTripRecords > 0),
    revenueHours: sum('revenueHours'),
    partialHours: parts.some(s => s.revenueHours == null || s.missingHourRecords > 0),
    otpPct: parts.length === 1 ? parts[0].otpPct ?? null
      : eligible > 0 && onTime != null && parts.every(s => !s.otpEligible || s.otpOnTime != null) ? onTime / eligible : null,
    partialOtp: parts.some(s => s.otpCoverage?.complete === false || s.otpMissingRecords > 0 || s.otpEstimated || s.otpPct == null),
    ...(sections.length > 1 && sections.every(s => s.payee?.type && s.payee.id)
      ? { recipients: sections.map(s => s.payee.type + ':' + s.payee.id) } : {}),
  } };
}

// A roster entry or planned duty is not evidence of performed service. One
// actual clock is evidence of a reported duty whose other clock may need fixing.
export const hasReportedService = fact => fact.completedTrips > 0 || fact.revenueHours > 0 || fact.serviceHours > 0 || fact.uber?.totalSupplyHours > 0
  || fact.completedTrips == null && !!fact.hasTripData || !!fact.attendance?.actualStartAt || !!fact.attendance?.actualEndAt;

// Legacy untyped records cannot establish which side of a LYNX handover
// owned the service. Keep them available under the historical queue rule.
export const requiresService = statement => statement.division.code === 'DIV_13'
  || usesServiceQueue(statement.division.code) && ['provider','operator'].includes(statement.payee?.type);

// Queue eligibility is separate from financial data: Division 13 does not show
// an unreleased lease/adjustment-only draft. Keep incomplete reported service.
export function hasStatementService(statement) {
  if (statement.division?.code === 'DIV_6' && statement.weekly?.some(week => week.standby?.length)) return true;
  if (typeof statement.hasStatementService === 'boolean') return statement.hasStatementService;
  if (statement.activity && Number.isInteger(statement.activity.serviceRecords)) return statement.activity.serviceRecords > 0;
  if (hasReportedService(statement.summary || {}) || statement.calculation?.lines?.some(row => row.quantity > 0)
    || statement.calculation?.tui?.hours > 0 || statement.calculation?.tui?.rows?.some(row => row.actualStartAt || row.actualEndAt)
    || [...(statement.operators || []), ...(statement.daily || [])].some(row => hasReportedService(row.summary || {}) || row.hours?.hours > 0 || row.tui?.hours > 0)) return true;
  if (statement.summary && ('completedTrips' in statement.summary || 'daysReported' in statement.summary)
    || statement.calculation?.status === 'no_activity' || statement.calculation?.gaps?.some(row => row.code === 'no_activity')) return false;
  // Old formats without activity evidence remain available for accounting
  // review; an absent field is not proof that no service took place.
  return true;
}

export function hasStatementData(statement) {
  if (typeof statement.hasStatementData === 'boolean') return statement.hasStatementData;
  if (statement.returnedTickets && statement.weekly?.some(week => week.standby?.length)) return true;
  if (statement.activity?.serviceRecords > 0 || statement.summary?.completedTrips > 0
    || statement.calculation?.lines?.some(row => row.quantity > 0)
    || statement.calculation?.tui?.rows?.some(row => row.actualStartAt || row.actualEndAt)) return true;
  if (statement.adjustments?.length || statement.financial?.ownershipRecords?.length || statement.financial?.reviewRecords?.length || statement.financial?.sourceReview > 0
    || statement.calculation?.lease?.amountCents > 0 || statement.calculation?.earnings?.totals?.some(row => row.records > 0)) return true;
  if (statement.activity) return false;
  // Older snapshots did not store activity coverage. An explicit no-activity
  // result is known empty; leave other historical formats available for review.
  return !(statement.calculation?.gaps || []).some(row => row.code === 'no_activity');
}
