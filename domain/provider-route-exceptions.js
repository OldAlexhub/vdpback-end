// Compass resolves each field independently on the service date. A null
// clears only that field. Never publish the division-wide rule history.
export function providerRouteExceptions(data, providerId, period, changes) {
  if (!changes) return null;
  const byRoute = new Map();
  for (const rule of changes) {
    const id = String(rule.route?._id || rule.route);
    if (!byRoute.has(id)) byRoute.set(id, []);
    byRoute.get(id).push(rule);
  }
  for (const rules of byRoute.values()) rules.sort((a,b) => b.effectiveDate.localeCompare(a.effectiveDate));
  const codes = new Map((data.routes || []).map(row => [String(row._id || row.id), row.code]));
  const matches = new Map();
  for (const row of [...data.facts, ...(data.scheduledDuties || [])]) {
    if (row.conflict || row.providerId !== providerId || row.date < period.from || row.date > period.to ||
        ['off','inactive','removed','retired'].includes(row.status || row.attendance?.status)) continue;
    const rules = byRoute.get(row.routeId);
    if (!rules) continue;
    for (const field of ['breakMinutes', 'revenueRatio']) {
      const rule = rules.find(change => change[field] !== undefined && change.effectiveDate <= row.date);
      if (!Number.isFinite(rule?.[field])) continue;
      const key = [row.routeId, field, rule.effectiveDate].join(':');
      if (!matches.has(key)) matches.set(key, { route: codes.get(row.routeId) || row.route, field,
        value: rule[field], effectiveFrom: rule.effectiveDate, dates: new Set(),
        ...(field === 'breakMinutes' && rule.paidBreakMinutes > 0 ? { paidMinutes: rule.paidBreakMinutes } : {}) });
      matches.get(key).dates.add(row.date);
    }
  }
  return [...matches.values()].map(({dates, ...rule}) => ({...rule, dates: [...dates].sort()}))
    .sort((a,b) => b.dates.at(-1).localeCompare(a.dates.at(-1)) || String(a.route).localeCompare(b.route));
}
