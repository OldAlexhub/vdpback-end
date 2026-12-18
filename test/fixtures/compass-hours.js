// Projected Compass history fixtures, independent of signed and worked hours.
export function compassHistory(hours = 40, options = {}) {
  const { providerId = 'provider', operatorId = 'operator', effectiveAt = '2026-11-15T06:00:00Z',
    timezone = 'America/Chicago', days = ['MON', 'TUE', 'WED', 'THU', 'FRI'], start = '06:00', breakMinutes = 0 } = options;
  const daily = hours / days.length, count = Math.ceil(daily / 12), duration = daily / count;
  const minute = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
  const endMinute = Math.round(minute + duration * 60) % 1440;
  const end = `${String(Math.floor(endMinute / 60)).padStart(2, '0')}:${String(endMinute % 60).padStart(2, '0')}`;
  const providerHours = { availableSince: effectiveAt, entries: [{ id: 'event-1', providerId, effectiveAt, changedAt: effectiveAt,
    weeklyContractedHours: hours - count * days.length * breakMinutes / 60 }] };
  return { master: { providerHours, division: { timezone, type: 'standard' }, routes: [], thresholds: [{ _id: 'threshold-1', effectiveDate: '2026-10-01', breakMinutes }], runCuts: [], plans: [], providers: [], links: [] }, revisions: [{ _id: 'master-1', sequence: 1,
    effectiveAt, recordedAt: effectiveAt, ownershipVersion: 1,
    assignments: Array.from({ length: count }, (_, index) => ({ assignmentId: `cut-${index}`, routeId: `route-${index}`,
      routeType: 'standard', routeActive: true, providerId, operatorId, providerOwnershipEstablished: true,
      daysOfWeek: days, startTime: start, endTime: end, status: 'active' })) }] };
}

export function appendCompassRevision(inputs, hours, effectiveAt, options = {}) {
  const history = compassHistory(hours, { breakMinutes: inputs.master.thresholds[0].breakMinutes, ...options, effectiveAt });
  const next = history.revisions[0];
  inputs.master.providerHours.entries.push(...history.master.providerHours.entries);
  next.sequence = inputs.revisions.length + 1; next._id = `master-${next.sequence}`;
  inputs.revisions.push(next); return inputs;
}
