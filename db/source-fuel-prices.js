import { FUEL_BENCHMARKS, fuelUrl, priceMills, fuelWeek } from '../domain/fuel-rules.js';

// EIA's public weekly history tables need no API key. Only fixed, reviewed
// gasoline series are reachable; no caller-supplied URLs or HTML is exposed.
export function parseEiaHistory(html, seriesId) {
  const benchmark = FUEL_BENCHMARKS.find((row) => row.id === seriesId);
  const title = html.match(/<title>\s*([^<]+)<\/title>/i)?.[1].replace(/\s+/g, ' ').trim();
  if (!benchmark || title !== `${benchmark.title} (Dollars per Gallon)`) throw new Error('Unexpected EIA series or units.');
  const rows = new Map();
  const clean = (value) => value.replace(/&nbsp;|&#160;/g, ' ').trim();
  for (const match of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...match[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => clean(cell[1]));
    const yearMonth = cells[0]?.match(/^(\d{4})-([A-Z][a-z]{2})$/);
    if (!yearMonth) continue;
    if (cells.length !== 11) throw new Error('Unexpected EIA table layout.');
    const month = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(yearMonth[2]) + 1;
    for (let index = 1; index < cells.length; index += 2) {
      if (!cells[index] || !cells[index + 1] || /^(NA|--|W)$/.test(cells[index + 1])) continue;
      if (!/^\d{2}\/\d{2}$/.test(cells[index])) throw new Error('Unexpected EIA observation date.');
      const date = `${yearMonth[1]}-${cells[index].replace('/', '-')}`;
      const mills = priceMills(cells[index + 1]);
      if (mills === null || Number(date.slice(5, 7)) !== month || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || fuelWeek(date) !== date) throw new Error('Invalid EIA observation.');
      if (rows.has(date) && rows.get(date).priceMills !== mills) throw new Error('Conflicting EIA observations.');
      rows.set(date, { week: date, price: cells[index + 1], priceMills: mills });
    }
  }
  if (!rows.size) throw new Error('EIA history unavailable.');
  return [...rows.values()].sort((a, b) => a.week.localeCompare(b.week));
}

export function createFuelPriceSource({ fetchImpl = fetch, clock = Date.now } = {}) {
  const cache = new Map();
  async function series(seriesId) {
    if (!FUEL_BENCHMARKS.some((row) => row.id === seriesId)) throw new Error('Unsupported fuel benchmark.');
    let entry = cache.get(seriesId);
    if (entry && clock() < entry.expires) return entry.promise;
    entry = { expires: Infinity };
    entry.promise = (async () => {
      try {
        const response = await fetchImpl(fuelUrl(seriesId), { signal: AbortSignal.timeout(12000), redirect: 'error' });
        if (!response.ok) throw new Error('EIA unavailable.');
        const html = await response.text();
        if (html.length > 2000000) throw new Error('Unexpected EIA response size.');
        const observations = parseEiaHistory(html, seriesId);
        entry.expires = clock() + 6 * 60 * 60 * 1000;
        return { status: 'available', observations };
      } catch {
        // Retry failures after five minutes, without substituting a stale price.
        entry.expires = clock() + 5 * 60 * 1000;
        return { status: 'unavailable', observations: [] };
      }
    })();
    cache.set(seriesId, entry);
    return entry.promise;
  }
  return Object.freeze({ async load(seriesId, from, to) {
    const result = await series(seriesId), benchmark = FUEL_BENCHMARKS.find((row) => row.id === seriesId);
    return { ...result, seriesId, label: benchmark.label, source: 'U.S. Energy Information Administration', url: fuelUrl(seriesId),
      currency: 'USD', unit: 'gallon', method: 'Monday observation for the service week',
      observations: result.observations.filter((row) => row.week >= fuelWeek(from) && row.week <= fuelWeek(to)).map((row) => ({ ...row })) };
  } });
}
