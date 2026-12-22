export const FUEL_BENCHMARKS = [
  { id: 'EMM_EPMR_PTE_SCA_DPG', label: 'California regular gasoline', title: 'Weekly California Regular All Formulations Retail Gasoline Prices' },
  { id: 'EMM_EPMR_PTE_SFL_DPG', label: 'Florida regular gasoline', title: 'Weekly Florida Regular All Formulations Retail Gasoline Prices' },
];
export const FUEL_CLASSES = ['sedan', 'minivan', 'mini_wav', 'big_wav'];
export const fuelUrl = (seriesId) => `https://www.eia.gov/dnav/pet/hist/LeafHandler.ashx?n=PET&s=${seriesId}&f=W`;
export function fuelSettings(engine) {
  if (engine.fuel) return structuredClone(engine.fuel);
  if (['div5-final', 'div5-supplied'].includes(engine.id)) return { mode: 'mileage', benchmark: '', threshold: '4.600', comparison: 'gt', mpg: { sedan: 19, minivan: 17, mini_wav: 12, big_wav: 7 } };
  if (engine.id === 'div6-sbp') return { mode: 'trip', benchmark: '', threshold: '3.250', comparison: 'gte', mpg: {}, locationRequirement: 'Orlando' };
  return { mode: 'off', benchmark: '', threshold: '', comparison: 'gt', mpg: {} };
}
// Prices retain EIA's thousandths of one dollar; statement money is cents.
export function priceMills(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,3})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
}
export function validateFuel(source, rates, fail) {
  if (!source || !['off', 'fixed', 'trip', 'mileage'].includes(source.mode)) fail('Choose a fuel reimbursement method.');
  if (source.mode === 'off') return fuelSettings({});
  if (source.mode === 'fixed') {
    if (rates.filter(row => row.role === 'fuel' && row.unit === 'completed trip' && Number.isSafeInteger(row.amountCents)).length !== 1) fail('Enter the fixed fuel rate per completed trip.');
    return { mode: 'fixed', benchmark: '', threshold: '', comparison: 'gte', mpg: {} };
  }
  if (source.benchmark !== '' && !FUEL_BENCHMARKS.some((row) => row.id === source.benchmark)) fail('Choose a supported fuel-price benchmark.');
  if (priceMills(source.threshold) === null) fail('Enter a fuel threshold in dollars per gallon with up to three decimal places.');
  if (!['gt', 'gte'].includes(source.comparison)) fail('Choose how the fuel threshold is compared.');
  const mpg = {};
  if (source.mode === 'mileage') for (const key of FUEL_CLASSES) {
    const value = Number(source.mpg?.[key]);
    if (!Number.isInteger(value) || value < 1 || value > 200) fail('Enter whole-number MPG values between 1 and 200 for each vehicle class.');
    mpg[key] = value;
  }
  if (source.mode === 'trip' && rates.filter((row) => row.role === 'fuel' && row.unit === 'completed trip' && Number.isSafeInteger(row.amountCents)).length !== 1) fail('Add one priced Conditional fuel rate per completed trip.');
  return { mode: source.mode, benchmark: source.benchmark, threshold: source.threshold, comparison: source.comparison, mpg };
}
export function fuelWeek(date) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - (value.getUTCDay() + 6) % 7);
  return value.toISOString().slice(0, 10);
}
