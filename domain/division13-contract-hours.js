import reviewed from './reviewed-div13-core.json' with { type: 'json' };
import { plusDays } from './statement-inputs.js';

export function mondayOf(date) {
  return plusDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
}

export const reviewedScheduleRecipient = row => row.recipient || { type: row.ownerType, id: row.ownerId };

export function reviewedScheduleFor(division, payee, date) {
  if (division.code !== 'DIV_13' || !payee) return null;
  const row = reviewed.filter(item => {
    const recipient = reviewedScheduleRecipient(item);
    return recipient.type === payee.type && recipient.id === payee.id && item.effectiveFrom <= date
      && (!recipient.divisionId || recipient.divisionId === String(division._id || division.id));
  })
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  return row ? { effectiveFrom: row.effectiveFrom, ...structuredClone(row.core), file: row.sourceFile, hash: row.sourceHash } : null;
}

export function division13WeekTarget({ compass, signed, amendment, correction }) {
  const hours = correction?.hours ?? amendment?.weeklyHours ?? signed?.weeklyHours ?? compass.hours;
  const source = Number.isFinite(correction?.hours) ? 'statement_hours_correction' : amendment ? 'contract_amendment' : signed ? 'signed_schedule_a' : 'compass_master';
  const comparisonHours = compass.hours ?? compass.linkedAssignment?.hours ?? null;
  const differenceHours = Number.isFinite(hours) && Number.isFinite(comparisonHours) ? Math.round((hours - comparisonHours) * 1e6) / 1e6 : null;
  return {
    ...compass, hours, source, historical: Number.isFinite(hours),
    basis: source === 'statement_hours_correction' ? 'Contracted hours entered for this VDP week' : amendment ? 'Dated contracted-hours amendment'
      : signed ? 'Signed Schedule A contracted hours' : 'Compass Monday assignment after scheduled lunch (no signed hours on record for this week)',
    ...(signed ? { signedSchedule: signed } : {}), ...(amendment ? { amendment } : {}), ...(correction ? { correction } : {}),
    reason: Number.isFinite(hours) ? null : compass.reason || 'Signed contracted hours and a dated Compass assignment are unavailable.',
    compassComparison: { status: differenceHours === null ? 'unavailable' : differenceHours === 0 ? 'matching' : 'different',
      hours: comparisonHours, differenceHours, effectiveFrom: compass.from, reason: compass.reason || null, masterRevisions: compass.masterRevisions,
      ...(compass.breakRule ? { breakRule: compass.breakRule } : {}),
      ...(compass.linkedAssignment ? { linkedAssignment: compass.linkedAssignment } : {}),
      ...(compass.relatedOperator ? { relatedOperator: compass.relatedOperator } : {}) },
  };
}
