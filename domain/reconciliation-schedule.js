export const RECONCILIATION_TIME_ZONE = 'America/New_York';
export const RECONCILIATION_TIMES = ['00:00', '18:00'];
export const RECONCILIATION_RETRY_MS = 5 * 60 * 1000;
const hour = new Intl.DateTimeFormat('en-US', { timeZone: RECONCILIATION_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' });

// Both daily boundaries are unambiguous across Eastern daylight-saving changes.
export function reconciliationWindow(time = Date.now()) {
  const value = +new Date(time), floor = Math.floor(value / 3600000) * 3600000;
  let previous, next;
  for (let offset = -25; offset <= 25; offset++) {
    const candidate = floor + offset * 3600000;
    if (!['00', '18'].includes(hour.format(new Date(candidate)))) continue;
    if (candidate <= value) previous = candidate;
    else if (next === undefined) next = candidate;
  }
  return { previous: new Date(previous).toISOString(), next: new Date(next).toISOString() };
}

export function reconciliationSchedule(time = Date.now()) {
  return { timeZone: RECONCILIATION_TIME_ZONE, times: RECONCILIATION_TIMES, nextSyncAt: reconciliationWindow(time).next };
}
