// Review never changes calculated money or resolves missing source evidence.
// These destinations lead staff back to the existing settings/reporting tools.
import { hasStatementData } from './statement-activity.js';

export function statementReadiness(statement) {
  const gaps = (statement.calculation?.gaps || []).map(gap => ({ ...gap,
    destination: /^(returned_tickets|returned_tickets_overlap|standby_guarantee)$/.test(gap.code) ? 'statements'
      : gap.code === 'orlando_price' ? 'calculation' : /^(contract_assignment|schedule_selection|dated_engine|core_rate|mileage_rate|contract_core|orion_contract_hours|fuel_settings)/.test(gap.code) ? 'contracting'
      : /^(calculation_model|hours_model|contract_review|day_night_scope)/.test(gap.code) ? 'calculation' : 'assets',
    category: /^(calculation_model|service_classification|hours_model|incentive_eligibility|uber_qualification|hour_qualification|day_night_scope|tui_period_scope)/.test(gap.code) ? 'Calculation rule'
      : /^(contract_assignment|schedule_selection|dated_engine|core_rate|contract_core|tui_tier_inputs|fuel_settings)/.test(gap.code) ? 'Contract settings' : 'Reported data',
  }));
  if (!statement.calculation) gaps.push({ code: 'legacy_calculation', message: 'Refresh this historical draft to calculate current source data.', category: 'Reported data', destination: 'statements' });
  const amountCents = statement.calculation?.knownSubtotalCents;
  if (!Number.isSafeInteger(amountCents)) gaps.push({ code: 'net_missing', message: 'A complete statement amount is not available.', category: 'Reported data', destination: 'assets' });
  return { ready: hasStatementData(statement) && gaps.every(gap => gap.severity === 'warning'), amountCents: Number.isSafeInteger(amountCents) ? amountCents : null, gaps };
}

export const statementStream = statement => [statement.division.id, statement.payee?.type || 'provider', statement.payee?.id || statement.provider.id, statement.cycle.id].join(':');
export const statementPayee = statement => statement.payee || { type: 'provider', ...statement.provider };
export function currentStatements(data, divisionId, cycleId) {
  const latest = new Map(), byId = new Map((data.statements || []).map(row => [row.id, row]));
  for (const statement of data.statements || []) if ((!divisionId || statement.division.id === divisionId) && (!cycleId || statement.cycle.id === cycleId)) latest.set(statementStream(statement), statement);
  for (const head of data.statementHeads || []) {
    const statement = byId.get(head.statementId);
    if (statement && (!divisionId || statement.division.id === divisionId) && (!cycleId || statement.cycle.id === cycleId)) latest.set(statementStream(statement), statement);
  }
  return [...latest.values()];
}
