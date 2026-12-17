import reviewed from './reviewed-div13-core.json' with { type: 'json' };
import { plusDays } from './statement-inputs.js';

export function mondayOf(date) {
  return plusDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
}

export const reviewedScheduleRecipient = row => row.recipient || { type: row.ownerType, id: row.ownerId };

export function reviewedScheduleFor(division, payee, date, revisions = []) {
  if (division.code !== 'DIV_13' || !payee) return null;
  const divisionId = String(division._id || division.id);
  const row = reviewed.filter(item => {
    const recipient = reviewedScheduleRecipient(item);
    return recipient.type === payee.type && recipient.id === payee.id && item.effectiveFrom <= date
      && (!recipient.divisionId || recipient.divisionId === divisionId);
  })
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  let signed = row ? { effectiveFrom: row.effectiveFrom, ...structuredClone(row.core), file: row.sourceFile, hash: row.sourceHash } : null;
  // Subsequent reviewed PDFs live on the original typed revision. Ordinary
  // profile edits cannot create signature evidence through free-text notes.
  for (const revision of revisions) {
    const proof = revision.signedScheduleEvidence;
    if (!proof || revision.kind !== 'schedules' || revision.divisionId !== divisionId
      || revision.effectiveFrom > date || revision.effectiveFrom !== proof.signedOn
      || signed && signed.effectiveFrom > revision.effectiveFrom) continue;
    if (payee.type !== proof.recipientType || payee.id !== proof.recipientId
      || (revision.operatorId || null) !== (payee.type === 'operator' ? payee.id : null)
      || (revision.providerId || null) !== (payee.type === 'provider' ? payee.id : null)) continue;
    if (!proof.filename || !/^[a-f0-9]{64}$/.test(proof.sha256) || !Number.isFinite(revision.terms?.contractCore?.weeklyHours)) continue;
    signed = { effectiveFrom: proof.signedOn, ...structuredClone(revision.terms.contractCore),
      file: proof.filename, hash: proof.sha256, revisionId: revision.id };
  }
  return signed;
}

export function division13WeekTarget({ compass, signed, amendment, correction }) {
  // Only a verified handover can supply a linked Monday assignment.
  const comparisonHours = compass.hours ?? compass.linkedAssignment?.hours ?? null;
  const hours = correction?.hours ?? amendment?.weeklyHours ?? comparisonHours;
  const source = Number.isFinite(correction?.hours) ? 'statement_hours_correction' : amendment ? 'contract_amendment' : 'compass_master';
  // A matching applied target must not hide a discrepancy with the signed terms.
  const compareSigned = hours === comparisonHours && Number.isFinite(signed?.weeklyHours);
  const reference = compareSigned ? signed.weeklyHours : hours;
  const differenceHours = Number.isFinite(reference) && Number.isFinite(comparisonHours) ? Math.round((reference - comparisonHours) * 1e6) / 1e6 : null;
  return {
    ...compass, hours, source, historical: Number.isFinite(hours),
    basis: source === 'statement_hours_correction' ? 'Contracted hours entered for this VDP week' : amendment ? 'Dated contracted-hours amendment'
      : 'Compass Monday assignment after scheduled lunch',
    ...(signed ? { signedSchedule: signed } : {}), ...(amendment ? { amendment } : {}), ...(correction ? { correction } : {}),
    reason: Number.isFinite(hours) ? null : compass.reason || 'The dated Compass Monday assignment is unavailable.',
    compassComparison: { status: differenceHours === null ? 'unavailable' : differenceHours === 0 ? 'matching' : 'different',
      differenceBasis: compareSigned ? 'signed' : 'applied',
      hours: comparisonHours, differenceHours, effectiveFrom: compass.from, reason: compass.reason || null, masterRevisions: compass.masterRevisions,
      ...(compass.breakRule ? { breakRule: compass.breakRule } : {}),
      ...(compass.linkedAssignment ? { linkedAssignment: compass.linkedAssignment } : {}),
      ...(compass.relatedOperator ? { relatedOperator: compass.relatedOperator } : {}) },
  };
}
