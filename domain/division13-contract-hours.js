import reviewed from './reviewed-div13-core.json' with { type: 'json' };
import { plusDays } from './statement-inputs.js';

export function mondayOf(date) {
  return plusDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
}

export function reviewedScheduleFor(division, payee, date) {
  if (division.code !== 'DIV_13' || !payee) return null;
  const row = reviewed.filter(item => item.ownerType === payee.type && item.ownerId === payee.id && item.effectiveFrom <= date)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  return row ? { effectiveFrom: row.effectiveFrom, ...structuredClone(row.core), file: row.sourceFile, hash: row.sourceHash } : null;
}

export function division13WeekTarget({ compass, signed, amendment, correction }) {
  const hours = correction?.hours ?? amendment?.weeklyHours ?? signed?.weeklyHours ?? compass.hours;
  const source = Number.isFinite(correction?.hours) ? 'statement_hours_correction' : amendment ? 'contract_amendment' : signed ? 'signed_schedule_a' : 'compass_master';
  const differenceHours = Number.isFinite(hours) && Number.isFinite(compass.hours) ? Math.round((hours - compass.hours) * 1e6) / 1e6 : null;
  return {
    ...compass, hours, source, historical: Number.isFinite(hours),
    basis: source === 'statement_hours_correction' ? 'Contracted hours entered for this VDP week' : amendment ? 'Dated contracted-hours amendment'
      : signed ? 'Signed Schedule A contracted hours' : 'Compass Monday assignment (no signed hours on record for this week)',
    ...(signed ? { signedSchedule: signed } : {}), ...(amendment ? { amendment } : {}), ...(correction ? { correction } : {}),
    reason: Number.isFinite(hours) ? null : compass.reason || 'Signed contracted hours and a dated Compass assignment are unavailable.',
    compassComparison: { status: differenceHours === null ? 'unavailable' : differenceHours === 0 ? 'matching' : 'different',
      hours: compass.hours, differenceHours, effectiveFrom: compass.from, reason: compass.reason || null, masterRevisions: compass.masterRevisions,
      ...(compass.relatedOperator ? { relatedOperator: compass.relatedOperator } : {}) },
  };
}
