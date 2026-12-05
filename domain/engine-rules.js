// Legacy references only seed structured engine fields. Calculations use model
// and rate roles, never PDF content, filenames, display labels or document IDs.
import { fuelSettings } from './fuel-rules.js';
import { tuiSettings } from './tui-settings.js';
import { coreSettings } from './contract-core.js';

const presets = {
  'div3-provider': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div3-owner-operator': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div6-sbp': ['trip', 'One-way trip'],
  'div7-provider': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div7-extended': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div8-provider': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div10-day': ['trip', 'Per-trip core guarantee', 'Per-trip top-up incentive'],
  'div10-night': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div11-io': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div11-provider': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div11-fleet': ['hour', 'Core rate guarantee', 'Top-up incentive'],
  'div13-provider': ['distance', 'Per-trip core guarantee', 'Per-trip top-up incentive'],
  'div3-uber': ['online hour', 'Core rate', 'KPI incentive rate'],
  'div14-uber': ['online hour', 'Core rate', 'KPI incentive rate'],
};
export const RATE_ROLES = ['core', 'incentive', 'middle_band', 'excess_mile', 'fuel', 'reference'];
export const ENGINE_MODELS = ['hour', 'trip', 'distance', 'online hour', 'review'];
export function engineFields(engine) {
  const preset = presets[engine.id];
  const roles = preset ? { [preset[1]?.toLowerCase()]: 'core', [preset[2]?.toLowerCase()]: 'incentive',
    ...(engine.id === 'div13-provider' ? { 'core trip fare over 5 through 8 miles': 'middle_band', 'per-mile guarantee': 'excess_mile' } : {}),
    ...(engine.id === 'div6-sbp' ? { 'conditional fuel reimbursement': 'fuel' } : {}) } : {};
  const fields = {
    contractCore: coreSettings(engine),
    fuel: fuelSettings(engine),
    rules: structuredClone(engine.rules || { model: preset?.[0] || 'review', baseMiles: 5, flatMiles: 8 }),
    rates: (engine.rates || []).map((rate) => ({ ...rate, role: rate.role || roles[rate.label.toLowerCase()] || 'reference' })),
  };
  return { ...fields, tui: tuiSettings({ ...engine, ...fields }) };
}
export function validateEngineRules(source, rates, fail) {
  if (!source || !ENGINE_MODELS.includes(source.model)) fail('Choose a calculation method.');
  const rules = { model: source.model, baseMiles: Number(source.baseMiles ?? 5), flatMiles: Number(source.flatMiles ?? 8) };
  if (![rules.baseMiles, rules.flatMiles].every((value) => Number.isFinite(value) && value >= 0 && value <= 10000) || rules.flatMiles <= rules.baseMiles) fail('The second mileage boundary must be greater than the first.');
  if (rates.some((row) => !RATE_ROLES.includes(row.role))) fail('Choose a purpose for every rate.');
  const roles = rates.filter((row) => row.role !== 'reference').map((row) => row.role);
  if (new Set(roles).size !== roles.length) fail('Assign each calculation purpose to only one rate.');
  if (rules.model !== 'review' && !roles.includes('core')) fail('Choose one core rate for this engine.');
  if (rules.model === 'distance' && (!roles.includes('middle_band') || !roles.includes('excess_mile'))) fail('A mileage engine needs its middle-band fare and excess-mile rate.');
  const coreUnit = rules.model === 'distance' ? 'trip' : rules.model;
  for (const rate of rates) {
    const expected = ['core', 'incentive'].includes(rate.role) ? coreUnit : { middle_band: 'trip', excess_mile: 'mile', fuel: 'completed trip' }[rate.role];
    if (rules.model !== 'review' && expected && rate.unit !== expected) fail(`The ${rate.label} rate must use the unit "${expected}".`);
  }
  return rules;
}
