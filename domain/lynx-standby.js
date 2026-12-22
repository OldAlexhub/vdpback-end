import { createHash, randomUUID } from 'node:crypto';
import { scheduledInstant } from './tui-hours.js';
import { plusDays } from './statement-inputs.js';
import { weeklyCompassHours } from './compass-weekly-hours.js';
import { StatementError } from './provider-statements.js';
import { statementStream } from './statement-readiness.js';

const latest = (rows, key) => rows?.findLast(row => row.key === key);
export function standbyCurrent(statement, rows) {
  return statement.division.code !== 'DIV_6' || (statement.weekly || []).every(week =>
    (week.standby || []).every(row => (latest(rows,row.key)?.id || null) === (row.reviewId || null)));
}
export function reviewStandby(data, divisionId, input, actor, now) {
  const draft = data.statements?.find(row => row.id === input.statementId && row.division.id === divisionId);
  if (!draft || draft.division.code !== 'DIV_6' || draft.status !== 'draft' || draft.contentHash !== input.contentHash ||
      data.statementReleases?.some(row => row.statementId === draft.id) ||
      !data.statementHeads?.some(row => row.stream === statementStream(draft) && row.statementId === draft.id) ||
      !standbyCurrent(draft,data.standbyReviews)) throw new StatementError('Reopen the current unreleased draft before recording availability.',409);
  const item = draft.weekly.flatMap(week => week.standby || []).find(row => row.key === input.key);
  if (!item || !item.eligible || !['available','forfeited','force_majeure'].includes(input.status) ||
      typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 500) throw new StatementError('Choose the standby result and enter the supporting reference.');
  const days = input.status === 'force_majeure' ? input.days : [];
  if (!Array.isArray(days) || new Set(days).size !== days.length || days.some(date => !item.days.includes(date))) throw new StatementError('Choose only available assigned dates.');
  return { id:randomUUID(), divisionId, cycleId:draft.cycle.id, key:item.key, previousId:item.reviewId, statementId:draft.id,
    status:input.status, days, reason:input.reason.trim(), at:now.toISOString(), by:actor.id };
}

export function lynxStandby(snapshot, inputs, payee, facts, week, terms, gap) {
  const master = weeklyCompassHours(inputs,snapshot.division,payee,week.from,week.to,snapshot.operatorAliases,true);
  const actual = facts.filter(f => f.date >= week.from && f.date <= week.to);
  const assignments = master.days.flatMap(day => day.routes.map(route => ({ ...route,date:day.date })));
  if (!master.masterRevisions.length && actual.length && terms.some(t => t.schedule.id === 'div6-standby')) {
    gap('standby_master',master.reason,'Check the dated Compass master standby assignments.');
  }
  if (actual.some(f => f.routeType === 'standby' && !assignments.some(a => a.operatorId === f.operatorId && a.date === f.date)))
    gap('standby_conflict','Reported standby duty differs from the Compass master.','Verify dated operator ownership and the assignment.');
  return [...new Set(assignments.map(a => a.operatorId))].map(operatorId => {
    const routes = assignments.filter(a => a.operatorId === operatorId);
    const days = [...new Set(routes.map(r => r.date))];
    const hours = routes.reduce((sum,r) => sum + r.scheduledHours,0);
    const schedules = days.map(date => terms.find(t => t.from <= date && t.through >= date)?.schedule);
    const schedule = schedules[0];
    const rate = schedule?.rates.find(r => r.role === 'core' && r.unit === 'trip')?.amountCents;
    const eligible = schedule?.id === 'div6-standby' && schedule.scope === payee.type && Number.isSafeInteger(rate) && rate > 0
      && schedules.every(s => s?.revisionId === schedule.revisionId) && days.length === routes.length
      && !(snapshot.facts || []).some(f => f.operatorId === operatorId && routes.some(r => r.date === f.date && r.providerId !== f.providerId));
    const last = routes.at(-1);
    const end = scheduledInstant(last.endTime < last.startTime ? plusDays(last.date,1) : last.date, last.endTime, master.timezone);
    const key = createHash('sha256').update(JSON.stringify([String(snapshot.division.id || snapshot.division._id),payee.type,payee.id,
      week.from,operatorId,master.masterRevisions,routes,schedule?.revisionId,rate])).digest('hex');
    const review = latest(inputs?.lynx?.standbyReviews,key);
    const status = eligible && review ? review.status : 'pending';
    const amountCents = eligible ? Math.round(hours * rate) : null;
    const guaranteed = status === 'available' ? amountCents : status === 'force_majeure'
      ? Math.round(amountCents * review.days.length / days.length) : null;
    const operatorName = snapshot.operators.find(o => o.id === operatorId)?.name || 'Unknown operator';
    if (status === 'pending') gap('standby_guarantee','Standby eligibility requires review.',
      'Confirm availability or forfeiture for each assigned operator.',1,[{ date:week.from,operatorId,operatorName,
        reason: eligible ? 'Confirm availability for the entire assignment.' : 'Verify signed standby terms, dated ownership and non-overlapping assignments.' }]);
    return { key, operatorId, operatorName, hours, days, routes, endAt:new Date(end).toISOString(), revisionId:schedule?.revisionId, master:master.masterRevisions[0], eligible, rateCents:rate,
      potentialCents:amountCents, amountCents:guaranteed, status, reviewId:review?.id || null,
      ...(status === 'force_majeure' ? { availableDays:review.days } : {}) };
  });
}

// Only work after completing the weekly assignment is additional. Preserve
// all trip counts for reporting and fuel, even when the guarantee replaces trip earnings.
export function applyStandby(weeks, lines) {
  for (const week of weeks) for (const entry of week.standby || []) {
    if (entry.status === 'forfeited') continue;
    const last = entry.days.at(-1);
    for (const line of lines) {
      if (line.operatorId !== entry.operatorId || line.date < week.from || line.date > last) continue;
      if (line.date === last && Date.parse(line.actualStartAt) >= Date.parse(entry.endAt)) {
        line.basis = 'Additional trips after standby completion';
        continue;
      }
      line.tripReferenceCents = line.amountCents;
      line.amountCents = entry.amountCents === null ? null : 0;
      line.basis = 'Covered by standby assignment';
    }
    if (entry.amountCents === null) continue;
    const days = entry.availableDays || entry.days;
    let assigned = 0;
    days.forEach((date,i) => {
      const route = entry.routes.find(r => r.date === date);
      const amountCents = i === days.length - 1 ? entry.amountCents - assigned :
        Math.round(entry.availableDays ? entry.amountCents / days.length : route.scheduledHours * entry.rateCents);
      assigned += amountCents;
      lines.push({ date, operatorId:entry.operatorId, scheduleId:'div6-standby', revisionId:entry.revisionId,
        quantity:entry.availableDays ? entry.hours / entry.days.length : route.scheduledHours, unit:'standby hour', amountCents, rateCents:entry.rateCents,
        mileageCents:0, missingMiles:0, earnedIncentiveCents:0, basis:'One signed trip unit per standby hour' });
    });
  }
}
