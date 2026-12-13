export const CORE_DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
export const coreSettings = engine => structuredClone(engine.contractCore || { weeklyHours: null, timezone: '', routes: [] });

export function validateCore(source, fail) {
  if (!source || typeof source !== 'object' || !Array.isArray(source.routes) || source.routes.length > 50) fail('Enter up to 50 contracted route windows.');
  const hours = (value, label) => {
    if (value === '' || value === null || value === undefined) return null;
    if (!known(value) || value > 100000 || Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) fail(`${label} must be hours with up to two decimal places, or blank.`);
    return value;
  };
  const weeklyHours = hours(source.weeklyHours, 'Contracted weekly hours');
  const timezone = typeof source.timezone === 'string' ? source.timezone.trim() : '';
  try { if (timezone) new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { fail('Choose a valid contract timezone.'); }
  const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  const routes = source.routes.map(row => {
    if (!row || typeof row.route !== 'string' || !row.route.trim() || row.route.length > 80) fail('Enter the contracted route or incentive ID.');
    if (!Array.isArray(row.days) || !row.days.length || row.days.some(day => !CORE_DAYS.includes(day)) || new Set(row.days).size !== row.days.length) fail('Select the contracted days for each route.');
    if (!clock(row.start) || !clock(row.end) || row.start === row.end) fail('Enter a valid start and end time for each contracted route.');
    return { route: row.route.trim(), days: CORE_DAYS.filter(day => row.days.includes(day)), start: row.start, end: row.end };
  });
  if (routes.length && !timezone) fail('Enter the contract timezone.');
  if (new Set(routes.map(row => JSON.stringify(row))).size !== routes.length) fail('Remove duplicate contracted route windows.');
  return { weeklyHours, timezone, routes };
}

export function weeklyContractCore(terms, from, to, target = null) {
  const segments = terms.filter(term => term.from <= to && term.through >= from).sort((a, b) => a.from.localeCompare(b.from));
  const active = segments.filter(term => term.schedule.tuiMode === 'tui' && term.schedule.tui?.enabled !== false);
  if (!active.length) return null;
  const settings = active.map(term => coreSettings(term.schedule));
  const first = settings[0];
  let reason = null;
  if (!target && settings.some(value => !(value.weeklyHours > 0))) reason = 'Contracted weekly core hours are not configured in the dated Schedule A.';
  else if (settings.some(value => !value.routes.length || !value.timezone)) reason = 'Contracted route IDs, days, hours or timezone are not configured.';
  else if (!target && new Set(settings.map(value => value.weeklyHours)).size !== 1) reason = 'The contracted core hours change within this week; a weekly allocation rule is needed.';
  else if (active[0].from > from || active.at(-1).through < to || active.length !== segments.length
    || active.some((term, index) => index > 0 && Date.parse(term.from) - Date.parse(active[index - 1].through) > 86400000)) reason = 'The TUI contract does not cover the full week; a partial-week commitment is not established.';
  return { ...(target || {}), hours: target ? target.hours : first.weeklyHours, historical: !reason && (!target || target.historical),
    source: target ? target.source : 'contract', basis: target ? target.basis : 'Contracted core hours · dated Schedule A',
    ...(target?.reason ? { targetReason: target.reason } : {}),
    reason, timezone: first.timezone, routes: first.routes, versions: active.map(term => ({ id: term.schedule.id, revisionId: term.schedule.revisionId, from: term.from, through: term.through })) };
}
