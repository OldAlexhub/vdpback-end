import catalog from './calculation-catalog.json' with { type: 'json' };

// Seed only the reviewed, unchanged Division 13 style. Explicit dated settings
// always win. Calculation code consumes these fields, not document names.
export function tuiSettings(engine) {
  if (engine.tui) return structuredClone(engine.tui);
  const original = catalog.schedules.find((row) => row.id === 'div13-provider');
  const rates = engine.rates || [];
  const amount = (role) => rates.find((row) => row.role === role)?.amountCents;
  const reviewed = engine.id === original.id && engine.source?.sha256 === original.source.sha256 &&
    engine.rules?.model === 'distance' && engine.rules.baseMiles === 5 && engine.rules.flatMiles === 8 &&
    amount('core') === 1690 && amount('middle_band') === 2145 && amount('excess_mile') === 190 && amount('incentive') === 260 &&
    rates.some((row) => row.role === 'reference' && row.unit === 'mile' && row.amountCents === 10);
  return { enabled: engine.tuiMode === 'tui', method: reviewed ? 'distance_bands' : 'rate', tiers: reviewed ? [
    { minPercent: 90, baseCents: 1820, middleCents: 2244, mileCents: 195 },
    { minPercent: 98, baseCents: 1950, middleCents: 2409, mileCents: 200 },
  ] : [] };
}

export const tuiActive = (engine) => engine.tuiMode === 'tui' && engine.tui?.enabled !== false;

export function validateTui(source, rules, rates, fail) {
  if (!source || typeof source.enabled !== 'boolean' || !['rate', 'distance_bands'].includes(source.method) || !Array.isArray(source.tiers)) fail('Choose the TUI setting and tier method.');
  if (source.method === 'rate') {
    if (source.tiers.length) fail('Rate-based TUI does not use mileage tiers.');
    return { enabled: source.enabled, method: source.method, tiers: [] };
  }
  if (rules.model !== 'distance' || source.tiers.length !== 2) fail('Mileage TUI needs a distance engine with two incentive tiers.');
  const base = { baseCents: rates.find((row) => row.role === 'core')?.amountCents,
    middleCents: rates.find((row) => row.role === 'middle_band')?.amountCents, mileCents: rates.find((row) => row.role === 'excess_mile')?.amountCents };
  let previous = base, threshold = 0;
  const tiers = source.tiers.map((row) => {
    if (!row || !Number.isFinite(row.minPercent) || row.minPercent <= threshold || row.minPercent > 100) fail('TUI thresholds must increase and stay between 0 and 100%.');
    const tier = { minPercent: row.minPercent };
    for (const key of ['baseCents', 'middleCents', 'mileCents']) {
      const value = row[key];
      if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > 99999999)) fail('TUI rates must be valid amounts with at most two decimal places, or blank.');
      if (value !== null && previous[key] !== null && previous[key] !== undefined && value < previous[key]) fail('Each TUI tier rate must be at least the preceding tier or base rate.');
      tier[key] = value;
    }
    if (tier.baseCents !== null && tier.middleCents !== null && tier.middleCents < tier.baseCents) fail('The middle-mile fare must be at least the base-mile fare.');
    previous = tier; threshold = tier.minPercent;
    return tier;
  });
  return { enabled: source.enabled, method: source.method, tiers };
}
