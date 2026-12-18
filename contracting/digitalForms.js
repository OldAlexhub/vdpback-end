import { createHash, randomUUID } from 'node:crypto';
import { RevisionError } from '../domain/calculation-revisions.js';
import tuiAgreement from './forms/v1/service-tui-2027.json' with { type: 'json' };
import schedule from './forms/v1/div13-provider.json' with { type: 'json' };

// Forms contain literal language, typography, field definitions and dated table
// cells. Keep old editions registered when publishing a new edition.
export const fingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const current = [tuiAgreement, schedule];
const editions = new Map(current.map(form => [fingerprint(form), form]));

export const division13Template = row => current.some(({meta}) =>
  meta.family === row.family && meta.financeId === row.financeId && meta.branch === row.branch && row.tuiMode === 'tui');

export function digitalPages(row) {
  const form = editions.get(row.formHash);
  if (!form || form.meta.financeId !== row.financeId || form.meta.branch !== row.branch) {
    throw new RevisionError('The original digital agreement version is unavailable.', 409);
  }
  return form.pages;
}

export function digitalTemplates(existing) {
  const added = [];
  for (const form of current) {
    const { meta } = form;
    const family = existing.filter(row => row.family === meta.family);
    const previous = family.filter(row => !row.divisionCodes?.length || row.divisionCodes.includes('DIV_13'))
      .sort((a,b) => b.version - a.version)[0];
    if (previous?.formHash) {
      digitalPages(previous);
      continue;
    }
    // Only carry reviewed field positions across identical source editions.
    if (previous && (previous.sha256 !== meta.sha256 || !division13Template(previous)))
      throw new RevisionError('Review the existing agreement before converting its fields.', 409);
    added.push({ ...structuredClone(meta), divisionCodes: ['DIV_13'], id: randomUUID(),
      formHash: fingerprint(form), version: 1 + Math.max(0, ...family.map(row => row.version)),
      ...(previous && { fields: structuredClone(previous.fields), status: previous.status,
        warnings: previous.warnings || [], previousTemplateId: previous.id }) });
  }
  return added;
}
