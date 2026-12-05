const DAY_MS = 24 * 60 * 60 * 1000;
const ANCHOR_DAY = Date.UTC(2025, 11, 1) / DAY_MS;

export const FIRST_SCHEDULE_YEAR = 2026;
export const LAST_SCHEDULE_YEAR = 2100;
export const PAY_CYCLE_POLICY = Object.freeze({
  id: 'vendor-payment-calendar-v1',
  version: 1,
  scope: 'all_divisions',
  sourceDocument: '2026 Vendor Payment Schedule.pdf',
  sourceSha256: '55da210eec48194d4d02255af11192b4279551314efaa85fc33c54302444b06a',
  anchorStartDate: '2025-12-01',
  cycleDays: 14,
  endOffsetDays: 13,
  submissionCloseOffsetDays: 28,
  remittanceOffsetDays: 32,
  holidayAdjustment: 'none',
  remittanceMethod: 'direct_deposit',
});

export function validateScheduleYear(year) {
  if (!Number.isInteger(year) || year < FIRST_SCHEDULE_YEAR || year > LAST_SCHEDULE_YEAR) {
    throw new RangeError(`Schedule year must be between ${FIRST_SCHEDULE_YEAR} and ${LAST_SCHEDULE_YEAR}.`);
  }
  return year;
}

const formatDay = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);

// Calendar-day arithmetic stays in UTC. These are dates, not timestamps or
// local-midnight deadlines, so DST and division time zones cannot shift them.
export function generatePayCycles(year) {
  validateScheduleYear(year);
  const yearStart = Date.UTC(year, 0, 1) / DAY_MS;
  const yearEnd = Date.UTC(year, 11, 31) / DAY_MS;
  const firstIndex = Math.ceil((yearStart - PAY_CYCLE_POLICY.remittanceOffsetDays - ANCHOR_DAY) / PAY_CYCLE_POLICY.cycleDays);
  const cycles = [];

  // Include cycles whose service-through-remittance window touches this year.
  // This preserves the previous-December and next-January rows in the PDF.
  for (let start = ANCHOR_DAY + firstIndex * PAY_CYCLE_POLICY.cycleDays; start <= yearEnd; start += PAY_CYCLE_POLICY.cycleDays) {
    const startDate = formatDay(start);
    cycles.push({
      id: `VDP-${startDate}`,
      ruleId: PAY_CYCLE_POLICY.id,
      startDate,
      endDate: formatDay(start + PAY_CYCLE_POLICY.endOffsetDays),
      submissionCloseDate: formatDay(start + PAY_CYCLE_POLICY.submissionCloseOffsetDays),
      remittanceDate: formatDay(start + PAY_CYCLE_POLICY.remittanceOffsetDays),
    });
  }
  return cycles;
}

export function currentCalendarDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function summarizePayCycles(cycles, asOf) {
  return {
    currentServiceCycle: cycles.find((cycle) => cycle.startDate <= asOf && cycle.endDate >= asOf) || null,
    nextRemittance: cycles.find((cycle) => cycle.remittanceDate >= asOf) || null,
  };
}
