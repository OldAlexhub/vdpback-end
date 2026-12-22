import { plusDays } from '../domain/statement-inputs.js';
import { currentCalendarDate } from '../domain/pay-cycles.js';
import { createHash } from 'node:crypto';

export const ORLANDO = 'AAA_ORLANDO_REGULAR';
const url = 'https://gasprices.aaa.com/?state=FL';
export function parseOrlando(html, today) {
  const dates = [...html.matchAll(/<p>\s*Price as of (\d{1,2})\/(\d{1,2})\/(\d\d)\s*<\/p>/gi)]
    .map(([,m,d,y]) => '20' + y + '-' + m.padStart(2,'0') + '-' + d.padStart(2,'0'));
  if (!dates.length || dates.some(date => date !== dates[0]) || ![today,plusDays(today,-1)].includes(dates[0])) throw new Error('Check AAA publication date.');
  const parts = html.split(/<h3\b[^>]*>\s*Orlando\s*<\/h3>/i);
  if (parts.length !== 2) throw new Error('Expected one Orlando table.');
  const table = parts[1].split(/<\/table>|<h3\b/i)[0];
  if (!/<th>\s*<\/th>\s*<th>\s*Regular\s*<\/th>/i.test(table)) throw new Error('Check fuel grade.');
  const hash = createHash('sha256').update(table).digest('hex');
  return [['Current',0],['Yesterday',-1],['Week Ago',-7]].map(([label,offset]) => {
    const matches = [...table.matchAll(new RegExp('<td>\\s*'+label+' Avg\\.\\s*</td>\\s*<td>\\s*\\$(\\d{1,2}\\.\\d{2,4})\\s*</td>', 'gi'))];
    if (matches.length !== 1 || !Number(matches[0][1])) throw new Error('Missing Orlando price.');
    return { date:plusDays(dates[0],offset), price:matches[0][1], published:dates[0], hash, label };
  });
}

// This fixed public report has no historical lookup. Collect only explicitly
// dated observations and never use a later comparison to displace a direct quote.
export function orlandoSource(database, fetchImpl = fetch, clock = () => new Date()) {
  let pending, retryAt = 0;
  async function refresh() {
    if (pending) return pending;
    if (+clock() < retryAt) return;
    pending = (async () => {
      const response = await fetchImpl(url,{ redirect:'error', signal:AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('AAA unavailable.');
      const html = await response.text();
      if (html.length > 2000000) throw new Error('Unexpected AAA response.');
      const rows = parseOrlando(html,currentCalendarDate(clock()));
      await database.recordOrlandoFuel(rows);
      retryAt = +clock() + 3600000;
    })().catch(() => { retryAt = +clock() + 300000; }).finally(() => { pending = null; });
    return pending;
  }
  return { refresh, async load(from,to) {
    const observations = await database.readOrlandoFuel(from,to);
    return { seriesId: ORLANDO, source:'AAA', url, label:'AAA Orlando regular', method:'Service date', unit:'gallon', currency:'USD',
      status:observations.length ? 'available' : 'unavailable', observations };
  } };
}
