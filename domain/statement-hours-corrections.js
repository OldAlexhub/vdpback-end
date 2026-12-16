import { randomUUID } from 'node:crypto';

export function activeStatementHours(rows = [], divisionId, cycleId, payee) {
  const byWeek = new Map();
  for (const row of rows) if (row.divisionId === divisionId && row.cycleId === cycleId
    && row.payeeType === payee.type && row.payeeId === payee.id) byWeek.set(row.weekFrom, row);
  return [...byWeek.values()].sort((a, b) => a.weekFrom.localeCompare(b.weekFrom));
}

export function statementHoursAreCurrent(statement, rows) {
  if (statement.division.code !== 'DIV_13') return true;
  return (statement.recipientSections || [statement]).every(section => {
    const payee = section.payee || { type: 'provider', id: section.provider.id };
    const latest = activeStatementHours(rows, statement.division.id, statement.cycle.id, payee);
    return (section.weekly || []).every(week =>
      (latest.find(row => row.weekFrom === week.from)?.id || null) === (week.commitment?.correction?.id || null));
  });
}

export function createStatementHoursCorrection(input, data, divisionId, actor, now, fail) {
  const allowed = ['statementId', 'contentHash', 'payeeType', 'payeeId', 'weekFrom', 'hours', 'reason', 'expectedCorrectionId'];
  if (!input || Object.keys(input).some(key => !allowed.includes(key))) fail('Enter only a VDP week, contracted hours and a reason.');
  const statement = data.statements?.find(row => row.id === input.statementId && row.division.id === divisionId);
  if (!statement || statement.division.code !== 'DIV_13') fail('Choose a current Division 13 VDP draft.', 404);
  const stream = `${divisionId}:${statement.payee?.type || 'provider'}:${statement.payee?.id || statement.provider.id}:${statement.cycle.id}`;
  if (statement.status !== 'draft' || data.statementReleases?.some(row => row.statementId === statement.id)
    || !data.statementHeads?.some(row => row.stream === stream && row.statementId === statement.id) || statement.contentHash !== input.contentHash) {
    fail('This VDP is fixed or has changed. Reopen the current draft before editing hours.', 409);
  }
  const section = (statement.recipientSections || [statement]).find(row => (row.payee?.type || 'provider') === input.payeeType
    && (row.payee?.id || row.provider.id) === input.payeeId);
  if (!section?.weekly?.some(week => week.from === input.weekFrom)) fail('Choose a week in this recipient’s section.');
  const hours = input.hours;
  if (hours !== null && (!Number.isFinite(hours) || hours < 0 || hours > 100000 || Math.abs(hours * 100 - Math.round(hours * 100)) > 1e-7)) {
    fail('Enter hours from 0 to 100,000 with up to two decimal places, or clear the correction.');
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 500) fail('Enter a reason of 1 to 500 characters.');
  const latest = activeStatementHours(data.statementHoursCorrections, divisionId, statement.cycle.id, { type: input.payeeType, id: input.payeeId })
    .find(row => row.weekFrom === input.weekFrom);
  if ((latest?.id || null) !== input.expectedCorrectionId) fail('Someone corrected these hours. Reopen the current draft before editing.', 409);
  return { id: randomUUID(), statementId: statement.id, divisionId, cycleId: statement.cycle.id,
    payeeType: input.payeeType, payeeId: input.payeeId, weekFrom: input.weekFrom, hours, reason,
    previousHours: section.weekly.find(week => week.from === input.weekFrom)?.holiday?.originalHours ?? section.weekly.find(week => week.from === input.weekFrom)?.contractedHours ?? null,
    correctionOf: latest?.id || null, createdAt: now.toISOString(), createdBy: { id: actor.id, name: actor.displayName || actor.username } };
}
