// Division 13 overflow workbook, paratransit KPI and PDC summary.
// Thresholds apply to unrounded ratios. Amounts are monthly, in cents.
export const paratransitKpis = {
  fulfillment: { above: .98, below: .95, incentive: 250000, penalty: -250000 },
  otp: { above: .95, standard: .92, incentive: 250000 },
};

export function kpiAmount(rule, rate) {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) return null;
  if (rate > rule.above) return rule.incentive;
  return rate < rule.below ? rule.penalty : 0;
}
