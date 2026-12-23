import { createHash, randomUUID } from 'node:crypto';
import { RevisionError } from '../domain/calculation-revisions.js';
import { applyClauses, clauseBlocks, layoutClause } from './formClauses.js';
import contractFiles from './bundled-documents.json' with { type: 'json' };
import { STANDARD_SERVICE_CODES } from '../domain/workspace-scope.js';
import serviceStandard2027 from './forms/v1/service-standard-2027.json' with { type: 'json' };
import div3Provider from './forms/v1/div3-provider.json' with { type: 'json' };
import div3OwnerOperator from './forms/v1/div3-owner-operator.json' with { type: 'json' };
import div5Final from './forms/v1/div5-final.json' with { type: 'json' };
import div5Supplied from './forms/v1/div5-supplied.json' with { type: 'json' };
import div7Provider from './forms/v1/div7-provider.json' with { type: 'json' };
import div7Extended from './forms/v1/div7-extended.json' with { type: 'json' };
import div8Provider from './forms/v1/div8-provider.json' with { type: 'json' };
import div10Day from './forms/v1/div10-day.json' with { type: 'json' };
import div10Night from './forms/v1/div10-night.json' with { type: 'json' };
import div11Io from './forms/v1/div11-io.json' with { type: 'json' };
import div11Provider from './forms/v1/div11-provider.json' with { type: 'json' };
import div11Fleet from './forms/v1/div11-fleet.json' with { type: 'json' };
import fuelPolicy from './forms/v1/fuel-policy.json' with { type: 'json' };
import tuiAgreement from './forms/v1/service-tui-2027.json' with { type: 'json' };
import schedule from './forms/v1/div13-provider.json' with { type: 'json' };

import master from './forms/v1/div6-master.json' with { type: 'json' };
import fixed from './forms/v1/div6-fixed.json' with { type: 'json' };
import sbp from './forms/v1/div6-sbp.json' with { type: 'json' };
import standby from './forms/v1/div6-standby.json' with { type: 'json' };

// Forms contain literal language, typography, field definitions and dated table
// cells. Keep old editions registered when publishing a new edition.
export const fingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const current = [tuiAgreement, schedule];
const lynx = [master, fixed, sbp, standby];
export const lynxTemplate = row => lynx.some(({ meta }) => row.family === meta.family &&
  row.financeId === meta.financeId && row.branch === meta.branch && row.tuiMode === 'non_tui');
const schedules = [div3Provider, div3OwnerOperator, div5Final, div5Supplied, div7Provider,
  div7Extended, div8Provider, div10Day, div10Night, div11Io, div11Provider, div11Fleet];
const editions = new Map([...current, ...lynx, ...schedules, serviceStandard2027, fuelPolicy]
  .map(form => [fingerprint(form), form]));

function formsFor(code) {
  if (code === 'DIV_6') return lynx;
  if (code === 'DIV_13') return current;
  if (!STANDARD_SERVICE_CODES.includes(code)) return [];
  const matching = schedules.filter(form => form.meta.divisionCodes.includes(code));
  return [code === 'DIV_5' ? serviceStandard2027 : tuiAgreement, ...matching];
}

// Calculation references use the immutable blank edition. Wording revisions
// and signed copies remain in the recipient's Contracting history.
export function referenceForm(code, id) {
  const forms = formsFor(code);
  if (!forms.length || code === 'DIV_6') return null;
  const form = [...forms, tuiAgreement, serviceStandard2027, fuelPolicy].find(row => row.meta.financeId === id);
  if (!form) return null;
  if (id !== 'fuel-policy' && contractFiles.find(row => row.financeId === id)?.sha256 !== form.meta.sha256)
    throw new RevisionError('Review the source edition before using this digital form.', 409);
  return { ...form.meta, formHash: fingerprint(form) };
}

export const standardTemplate = (row, code) => formsFor(code).some(({meta}) =>
  row.family === meta.family && row.financeId === meta.financeId &&
  row.branch === meta.branch && row.tuiMode === meta.tuiMode);

export const division13Template = row => current.some(({meta}) =>
  meta.family === row.family && meta.financeId === row.financeId && meta.branch === row.branch && row.tuiMode === 'tui');

function originalForm(row) {
  const form = editions.get(row.baseFormHash || row.formHash);
  const hash = row.baseFormHash ? fingerprint([row.baseFormHash,row.textEdits]) : row.formHash;
  if (!form || hash !== row.formHash || (!row.baseFormHash && row.textEdits) ||
      form.meta.financeId !== row.financeId || form.meta.branch !== row.branch) {
    throw new RevisionError('The original digital agreement version is unavailable.', 409);
  }
  return form;
}

export function digitalPages(row) {
  const {pages} = originalForm(row);
  return row.textEdits ? applyClauses(pages,row.textEdits) : pages;
}

export function templateClauses(row) {
  return originalForm(row).pages.flatMap((page,i) => clauseBlocks(page,i+1,row.fields)
    .map(({id,page:number,text,start,end}) => ({
      id,page:number,text:row.textEdits?.find(edit=>edit.id===id)?.text || text,
      boxes:page.runs.slice(start,end).map(({words,y,size}) =>
        [words[0],y-size,words.at(-2)+words.at(-1)-words[0],size*1.15]),
    })));
}

// A version holds its complete set of replacements, independent of later
// versions, the browser's fonts and any subsequent layout algorithm changes.
export function reviseWording(row, changes) {
  if (!Array.isArray(changes) || !changes.length || changes.length>100)
    throw new RevisionError('Choose between 1 and 100 clauses to revise.');
  const form = originalForm(row);
  const edits = new Map((row.textEdits || []).map(edit=>[edit.id,edit]));
  const blocks = new Map(form.pages.flatMap((page,i)=>clauseBlocks(page,i+1,row.fields)).map(block=>[block.id,block]));
  const seen = new Set();
  for (const change of changes) {
    const block = blocks.get(change?.id);
    if (!block || seen.has(block.id)) throw new RevisionError('Choose an editable clause from this version.');
    seen.add(block.id);
    const edit = layoutClause(form.pages[block.page-1],block,change.text);
    if (edit.text === (edits.get(block.id)?.text || block.text)) throw new RevisionError('Change the clause wording before publishing.');
    if (edit.text === block.text) edits.delete(block.id);
    else edits.set(block.id,edit);
  }
  const baseFormHash = row.baseFormHash || row.formHash;
  const textEdits = [...edits.values()].sort((a,b)=>a.page-b.page || a.start-b.start);
  return textEdits.length ? {baseFormHash,textEdits,formHash:fingerprint([baseFormHash,textEdits])}
    : {baseFormHash:undefined,textEdits:undefined,formHash:baseFormHash};
}

export function digitalTemplates(existing, code = 'DIV_13') {
  const added = [];
  for (const form of formsFor(code)) {
    const { meta } = form;
    const family = existing.filter(row => row.family === meta.family);
    const previous = family.filter(row => !row.divisionCodes?.length || row.divisionCodes.includes(code))
      .sort((a,b) => b.version - a.version)[0];
    if (previous?.formHash) {
      digitalPages(previous);
      continue;
    }
    // Only carry reviewed field positions across identical source editions.
    if (code !== 'DIV_6' && previous && (previous.sha256 !== meta.sha256 || !standardTemplate(previous, code)))
      throw new RevisionError('Review the existing agreement before converting its fields.', 409);
    added.push({ ...structuredClone(meta), divisionCodes: [code], id: randomUUID(),
      formHash: fingerprint(form), version: 1 + Math.max(0, ...family.map(row => row.version)),
      ...(previous && code !== 'DIV_6' && { fields: structuredClone(previous.fields), status: previous.status,
        warnings: previous.warnings || [], previousTemplateId: previous.id }) });
  }
  return added;
}
