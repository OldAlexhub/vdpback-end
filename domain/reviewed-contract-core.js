import { lynxScheduleRevisions } from './division6.js';
import { randomUUID } from 'node:crypto';
import reviewed from './reviewed-div13-core.json' with { type: 'json' };
import agreements from './reviewed-div13-agreements.json' with { type: 'json' };
import { engineFields } from './engine-rules.js';
import { validateCore } from './contract-core.js';
import { reviewedScheduleRecipient } from './division13-contract-hours.js';

// User approved execution-date applicability on 2026-12-04. This narrow import
// appends structured copies of already reviewed profile terms. It cannot relax
// the ordinary API's date protections or mutate an existing revision/statement.
export function reviewedCoreAdditions(library, revisions, division, now = new Date()) {
  if (division.code === 'DIV_6') return lynxScheduleRevisions(library, revisions, division, now);
  if (division.code !== 'DIV_13' || now < new Date('2026-12-04T05:00:00Z')) return [];
  const additions = [];
  const schedule = library.schedules.find(row => row.id === 'div13-provider');
  if (!schedule) return [];
  const scopes = new Map();
  for (const record of [...reviewed].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))) {
    const recipient = reviewedScheduleRecipient(record);
    if (recipient.divisionId && recipient.divisionId !== division.id) continue;
    const scope = (type, id) => row => row.divisionId === division.id && row.kind === 'schedules'
      && (type === 'operator' ? row.operatorId === id && !row.providerId : row.providerId === id && !row.operatorId);
    const same = scope(recipient.type, recipient.id);
    const own = revisions.filter(same);
    const original = revisions.filter(scope(record.ownerType, record.ownerId)).find(row => row.documentId === schedule.id && row.reason === `DIV13.zip reviewed Schedule A ${record.proofHash.slice(0, 16)}`
      && row.terms.notes?.some(note => note === `Original PDF SHA-256: ${record.proofHash}`));
    if (!original) continue;
    const key = `reviewed-core:${recipient.type}:${recipient.id}:${record.sourceHash}:${record.effectiveFrom}`;
    if ([...revisions, ...additions].some(row => row.migrationKey === key)) continue;
    // Never displace a separately entered historical contract or engine.
    if (own.some(row => !row.migrationKey && row.id !== original.id && row.effectiveFrom <= record.effectiveFrom)) continue;
    const core = validateCore(record.core, message => { throw new Error(message); });
    const originalTerms = structuredClone(original.terms);
    const fields = engineFields({ ...schedule, ...originalTerms });
    const terms = { ...originalTerms, ...fields, contractCore: core,
      contractReference: `${record.sourceFile}; executed ${record.effectiveFrom}`,
      notes: [
        `Structured Schedule A terms from the supplied signed contract, executed ${record.effectiveFrom}.`,
        `Contracted core hours per week: ${core.weeklyHours}; ${recipient.type === 'provider' ? 'provider total' : 'individual operator'}.`,
        ...core.routes.map(row => `Incentive ${row.route}: ${row.days.join(', ')} ${row.start}-${row.end}, ${core.timezone}.`),
        ...originalTerms.notes.filter(note => /^(TUI:|Printed tier table|Printed prose|Schedule A references:|Standby guarantee)/.test(note)),
        `Source: ${record.sourceFile}`, `Source PDF SHA-256: ${record.sourceHash}`,
        'Execution-date applicability approved by the user on 2026-12-04. Existing versions and saved statements are retained.',
      ] };
    additions.push({ id: randomUUID(), number: own.length + additions.filter(same).length + 1, divisionId: division.id,
      documentId: schedule.id, kind: 'schedules', providerId: recipient.type === 'provider' ? recipient.id : null,
      ...(recipient.type === 'operator' ? { operatorId: recipient.id } : {}), effectiveFrom: record.effectiveFrom,
      terms, migrationKey: key, sourceRevisionId: original.id, correctionOf: null,
      reason: 'Apply reviewed contracted core hours and route windows from signed execution date', createdAt: now.toISOString(),
      createdBy: { id: 'reviewed-contract-core-import', name: 'Compass Finance reviewed contract import' } });
    // A source imported under the old typed recipient cannot justify renewing
    // that recipient's later signed rate settings.
    const proof = reviewed.find(row => row.sourceHash === record.proofHash);
    if (proof && reviewedScheduleRecipient(proof).id === recipient.id) scopes.set(`${recipient.type}:${recipient.id}`, { record, same });
  }
  // The December 4 import remains in history. Append an enriched copy at each
  // later version boundary, preserving its own rates, activation and amendments.
  for (const { record, same } of scopes.values()) {
    const dates = new Map(revisions.filter(same).filter(row => !row.migrationKey && row.documentId === schedule.id && row.effectiveFrom >= record.effectiveFrom).map(row => [row.effectiveFrom, row]));
    for (const row of dates.values()) {
      if (row.terms.contractCore) continue;
      if (!row.terms.notes?.some(note => note === `Original PDF SHA-256: ${record.proofHash}`)) continue;
      const key = `reviewed-core-enrichment:${row.id}`;
      if ([...revisions, ...additions].some(value => value.migrationKey === key)) continue;
      additions.push({ ...structuredClone(row), id: randomUUID(), number: revisions.filter(same).length + additions.filter(same).length + 1,
        terms: { ...structuredClone(row.terms), ...engineFields({ ...schedule, ...row.terms }), contractCore: structuredClone(record.core) },
        correctionOf: row.id, migrationKey: key, sourceRevisionId: row.id, createdAt: now.toISOString(),
        reason: 'Structure the previously supplied contract core hours and route windows; retain this version’s other terms',
        createdBy: { id: 'reviewed-contract-core-import', name: 'Compass Finance reviewed contract import' } });
    }
  }
  for (const record of agreements) {
    if (!library.agreements.some(row => row.id === record.documentId)) continue;
    const own = revisions.filter(row => row.divisionId === division.id && row.kind === 'agreements' && row.documentId === record.documentId
      && (record.ownerType === 'operator' ? row.operatorId === record.ownerId && !row.providerId : row.providerId === record.ownerId && !row.operatorId));
    const original = own.find(row => row.reason === record.reason && row.terms.notes?.some(note => note.startsWith(`Reference SHA-256: ${record.proofHash}.`)));
    const key = `reviewed-agreement-execution:${record.ownerType}:${record.ownerId}:${record.proofHash}`;
    if (!original || own.some(row => row.migrationKey === key || row.effectiveFrom <= record.effectiveFrom)) continue;
    additions.push({ ...structuredClone(original), id: randomUUID(), number: own.length + 1, effectiveFrom: record.effectiveFrom,
      terms: { ...structuredClone(original.terms), notes: [...original.terms.notes, `Execution-date applicability (${record.effectiveFrom}) approved by the user on 2026-12-04. Existing versions and saved statements are retained.`] },
      migrationKey: key, sourceRevisionId: original.id, correctionOf: null, createdAt: now.toISOString(),
      reason: 'Apply the previously reviewed service terms from the signed execution date',
      createdBy: { id: 'reviewed-contract-core-import', name: 'Compass Finance reviewed contract import' } });
  }
  return additions;
}
