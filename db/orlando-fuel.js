import { scheduledInstant } from '../domain/tui-hours.js';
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

// This worker owns the only network path. Run after AAA's morning publication
// and catch up on startup, independently of reporting and statement generation.
const morning = date => scheduledInstant(date, '04:00', 'America/New_York');
export function startOrlandoCollector(database, { fetchImpl = fetch, clock = () => new Date(), logger = console } = {}) {
  let stopped = false, timer, running;
  async function collect() {
    const now = clock(), today = currentCalendarDate(now);
    const due = +now < morning(today) ? plusDays(today, -1) : today;
    if (!(await database.readOrlandoFuel(due, due)).length && !stopped) {
      const response = await fetchImpl(url, { redirect:'error', signal:AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('AAA unavailable.');
      const html = await response.text();
      if (html.length > 2000000) throw new Error('Unexpected AAA response.');
      const rows = parseOrlando(html, today);
      const collectedAt = clock().toISOString();
      await database.recordOrlandoFuel(rows.map(row => ({ ...row, collectedAt })));
      if (!rows.some(row => row.date === due)) throw new Error('Today’s price is pending.');
    }
    return morning(plusDays(due, 1));
  }
  function tick() {
    running = collect().catch(() => {
      logger.warn('Orlando fuel collection is pending. Saved prices are retained. Retrying in one hour.');
      return +clock() + 3600000;
    }).then(next => {
      if (stopped) return;
      timer = setTimeout(tick, Math.max(1000, next - clock()));
      timer.unref?.();
    });
  }
  tick();
  return {
    get ready() { return running; },
    async close() { stopped = true; clearTimeout(timer); await running; },
  };
}

// Screens, previews and even a forced statement sync only see committed rows.
export function orlandoSource(database) {
  return { async load(from,to) {
    const observations = await database.readOrlandoFuel(from,to);
    return { seriesId: ORLANDO, source:'AAA', url, label:'AAA Orlando regular', method:'Service date', unit:'gallon', currency:'USD',
      status:observations.length ? 'available' : 'unavailable', observations };
  } };
}
