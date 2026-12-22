import { randomUUID } from 'node:crypto';
import reviewed from './reviewed-div6.json' with { type: 'json' };
import { documentTerms } from './calculation-revisions.js';

// Structured settings only. The older SBP engine keeps its identity and revision history.
export function withLynxSchedules(library) {
  const base = library.schedules.find(row => row.id === 'div6-sbp');
  if (!base) return library;
  const additions = ['div6-fixed', 'div6-standby'].filter(id => !library.schedules.some(row => row.id === id)).map(id => {
    const fixed = id === 'div6-fixed';
    return { id, origin: 'project', source: null, status: 'template', divisionCodes: ['DIV_6'],
      name: fixed ? 'LYNX · Fixed fuel' : 'LYNX · Conditional fuel and standby',
      tuiMode: 'non_tui', agreementId: 'service-standard-2027', paymentBasis: 'Per completed trip',
      rules: { model: 'trip', baseMiles: 5, flatMiles: 8 },
      rates: [{ label: 'One-way trip', role: 'core', unit: 'trip', amountCents: 2200 },
        { label: fixed ? 'Fixed fuel reimbursement' : 'Conditional fuel reimbursement', role: 'fuel', unit: 'completed trip', amountCents: fixed ? 200 : 125 }],
      fuel: fixed ? { mode: 'fixed', benchmark: '', threshold: '', comparison: 'gte', mpg: {} }
        : { mode: 'trip', benchmark: '', threshold: '3.250', comparison: 'gte', mpg: {}, locationRequirement: 'Orlando' },
      notes: fixed ? ['Fuel is earned per completed trip without a price threshold.']
        : ['Fuel applies at an Orlando average of $3.25 per gallon or higher.',
          'Standby guarantees require full availability. Review refusals, force majeure and additional work separately.'],
      reviewNotes: [] };
  });
  return additions.length ? { ...library, schedules: [...library.schedules, ...additions] } : library;
}

// These are specific signed schedules, never evidence of a signed service agreement.
// Match only the reviewed division and typed canonical recipient. Never seed by name.
export function lynxScheduleRevisions(library, revisions, division, now) {
  if (division.code !== 'DIV_6' || division.id !== reviewed.divisionId) return [];
  const rows = [];
  for (const entry of reviewed.schedules) {
    const { providerId, documentId, effectiveFrom, file, sha256 } = entry;
    const own = revisions.filter(r => r.divisionId === division.id && r.kind === 'schedules' && r.providerId === providerId && !r.operatorId);
    if (own.some(r => r.effectiveFrom <= effectiveFrom || r.sourceHash === sha256)) continue;
    const engine = library.schedules.find(row => row.id === documentId && row.divisionCodes.includes('DIV_6'));
    if (!engine) throw new Error('Missing reviewed LYNX engine.');
    const terms = documentTerms(engine, 'schedules');
    terms.contractReference = file + ' · signed ' + effectiveFrom;
    terms.notes.push('Signed Schedule A SHA-256 ' + sha256);
    if (entry.rateReview) terms.notes.push(entry.rateReview);
    rows.push({ id: randomUUID(), number: own.length + 1, divisionId: division.id, kind: 'schedules', providerId,
      documentId, effectiveFrom, correctionOf: null, sourceHash: sha256, terms,
      reason: 'Signed LYNX Schedule A · ' + effectiveFrom, createdAt: now.toISOString(),
      createdBy: { id: 'reviewed-div6-import', name: 'Compass Finance signed schedule import' } });
  }
  return rows;
}
