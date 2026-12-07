// A roster entry or planned duty is not evidence of performed service. One
// actual clock is evidence of a reported duty whose other clock may need fixing.
export const hasReportedService = fact => fact.completedTrips > 0 || fact.revenueHours > 0 || fact.serviceHours > 0 || fact.uber?.totalSupplyHours > 0
  || fact.completedTrips == null && !!fact.hasTripData || !!fact.attendance?.actualStartAt || !!fact.attendance?.actualEndAt;

export function hasStatementData(statement) {
  if (typeof statement.hasStatementData === 'boolean') return statement.hasStatementData;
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
