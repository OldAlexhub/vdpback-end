import { buildStatement, StatementError, addDays } from './provider-statements.js';
import { supportsHandover } from './payees.js';
import { hasStatementService } from './statement-activity.js';
import { statementTripDetails } from './statement-trip-details.js';

// Only a canonical, non-overlapping warehouse handover can join recipients.
// Names and today's provider assignment alone never establish this connection.
export function transitionInCycle(transition, cycle) {
  return transition && transition.rule === 'sole_operator_new_provider'
    && transition.effectiveFrom > cycle.startDate && transition.effectiveFrom <= cycle.endDate;
}

export function combineTransitionStatements(independent, provider, transition) {
  if (!transitionInCycle(transition, provider.cycle) || !supportsHandover(provider.division) || provider.division.code !== independent.division.code
    || independent.division.id !== provider.division.id || independent.cycle.id !== provider.cycle.id
    || independent.payee?.type !== 'operator' || independent.payee.id !== transition.operatorId
    || provider.payee?.type !== 'provider' || provider.payee.id !== transition.providerId) throw new StatementError('The warehouse transition does not match these statement recipients.', 409);
  if (!hasStatementService(independent) || !hasStatementService(provider)) return null;
  const parts = [independent, provider];
  const lynx = provider.division.code === 'DIV_6';
  if (lynx) {
    if ((independent.returnedTickets?.id || null) !== (provider.returnedTickets?.id || null))
      throw new StatementError('Returned tickets changed between recipients. Recalculate this cycle.', 409);
    for (const part of parts) {
      const outside = date => part === independent ? date >= transition.effectiveFrom : date < transition.effectiveFrom;
      if ([...(part.daily || []), ...(part.calculation?.lines || []), ...(part.returnedTickets?.rows || [])].some(row => outside(row.date)) ||
          part.weekly.some(week => week.standby?.some(item => item.days.some(outside))))
        throw new StatementError('The service or standby dates conflict with the confirmed handover. Verify the assigned duties.',409);
    }
  }
  const money = values => values.every(Number.isSafeInteger) && Number.isSafeInteger(values.reduce((sum, value) => sum + value, 0)) ? values.reduce((sum, value) => sum + value, 0) : null;
  const entries = parts.flatMap(row => row.adjustments || []);
  const trips = parts.flatMap(row => row.calculation?.tripDetails || []);
  if (new Set(entries.map(row => row.id)).size !== entries.length
    || new Set(trips.map(row => `${row.date}:${row.sourceId}`)).size !== trips.length) throw new StatementError('The transition contains overlapping transaction or trip evidence. Previous VDPs were retained.', 409);
  const tripReferences = new Map(statementTripDetails(trips).map(row => [`${row.date}:${row.sourceId}`, row.shortId]));
  const recipientSections = parts.map((row, index) => {
    const { id, version, createdAt, updatedAt, createdBy, updatedBy, contentHash, selection, ...body } = row;
    const servicePeriod = { from: index ? transition.effectiveFrom : row.cycle.startDate, to: index ? row.cycle.endDate : addDays(transition.effectiveFrom, -1) };
    return { ...body, weekly: body.weekly.filter(week => week.from <= servicePeriod.to && week.to >= servicePeriod.from),
      calculation: { ...body.calculation, tripDetails: (body.calculation.tripDetails || []).map(trip => ({ ...trip, shortId: tripReferences.get(`${trip.date}:${trip.sourceId}`) })) }, servicePeriod };
  });
  const sectionGaps = parts.flatMap(row => (row.calculation?.gaps || []).map(gap => ({ ...gap, payee: row.payee,
    message: `${row.payee.name}: ${gap.message}`, records: gap.records?.map(record => ({ ...record, payee: row.payee })) })));
  const groupedGaps = new Map();
  for (const gap of sectionGaps) {
    const previous = groupedGaps.get(gap.code);
    groupedGaps.set(gap.code, previous ? { ...previous, payee: null, message: `${previous.message} ${gap.message}`,
      count: (previous.count || 0) + (gap.count || 0), records: [...(previous.records || []), ...(gap.records || [])] } : gap);
  }
  const gaps = [...groupedGaps.values()];
  const knownSubtotalCents = money(parts.map(row => row.calculation.knownSubtotalCents));
  const totalKeys = [...new Set(parts.flatMap(row => Object.keys(row.totals)))];
  return { ...buildStatement({ division: provider.division, cycle: provider.cycle, terms: provider.terms,
    data: { provider: provider.provider, payee: provider.payee, payeeTransition: transition, recipientSections,
      ...(lynx ? { returnedTickets:{ id:provider.returnedTickets?.id || null },
        summary:{ completedTrips:money(parts.map(row => row.summary?.completedTrips)) } } : {}),
      holidayCalculation: provider.holidayCalculation || independent.holidayCalculation || null,
      activity: { serviceRecords: parts.reduce((sum, row) => sum + (row.activity?.serviceRecords || 0), 0) },
      weekly: recipientSections.flatMap(row => row.weekly.map(week => ({ ...week, payee: row.payee }))),
      adjustments: entries, totals: Object.fromEntries(totalKeys.map(key => [key, money(parts.map(row => row.totals[key]))])),
      financial: { status: parts.every(row => row.financial.status === 'available') ? 'available' : 'unavailable',
        tollCoverage: parts.find(row => row.financial.tollCoverage?.status === 'partial')?.financial.tollCoverage || provider.financial.tollCoverage },
      calculation: { version: 1, policy: 'warehouse_transition_sections_v1', status: gaps.some(gap => gap.severity !== 'warning') || knownSubtotalCents === null ? 'partial' : 'ready',
        knownSubtotalCents, estimatedCoreCents: money(parts.map(row => row.calculation.estimatedCoreCents)),
        earnedIncentiveCents: money(parts.map(row => row.calculation.earnedIncentiveCents)),
        incentiveComplete: parts.every(row => row.calculation.incentiveComplete), gaps,
        lines: parts.flatMap(row => row.calculation.lines.map(line => ({ ...line, payee: row.payee }))) },
    } }), selection: provider.selection };
}
