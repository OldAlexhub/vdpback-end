import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseTemplate } from './templateParser.js';
import { BadRequest, applyAnswers, autofill, cleanMark, isMark, requireComplete, shapeData } from './answers.js';
import { buildPdf, contractTerms } from './signedPdf.js';
import { isRetiredDivision, STANDARD_SERVICE_CODES, WORKSPACE_DIVISION_CODES } from '../domain/workspace-scope.js';
import { digitalPages, digitalTemplates, standardTemplate, division13Template, lynxTemplate, fingerprint, reviseWording } from './digitalForms.js';
import { formFields, renderForm, validateImage } from './formLayout.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { createCalculationRevision, RevisionError, validateTermsDate } from '../domain/calculation-revisions.js';
import { currentCalendarDate } from '../domain/pay-cycles.js';
import catalog from '../domain/calculation-catalog.json' with { type: 'json' };
import contractFiles from './bundled-documents.json' with { type: 'json' };
import { effectiveIntroVideo, confirmIntroVideo } from './intro-video.js';
import { selectedContractRoutes } from '../domain/contract-route-options.js';

export const fail = (message, status = 400) => { throw new RevisionError(message, status); };
const text = (value, label, max = 160, required = true) => { if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`Enter ${label} (up to ${max} characters).`); return value.trim(); };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const availableTemplate = (row, division) =>
  !isRetiredDivision(division.code) &&
  (!row.divisionCodes?.length || row.divisionCodes.includes(division.code)) &&
  (!STANDARD_SERVICE_CODES.includes(division.code) || !row.family.startsWith('bundled-') || (row.formHash && standardTemplate(row,division.code))) &&
  (division.code !== 'DIV_6' || (row.formHash && lynxTemplate(row))) &&
  (division.code !== 'DIV_13' || !row.family.startsWith('bundled-') || (row.formHash && division13Template(row)));
export const templateView = ({ file, text: ignoredText, textEdits, publication, ...row }) => row;
export const latestTemplates = (rows, division = null) => {
  const available = division ? rows.filter((row)=>availableTemplate(row,division)) : rows;
  return available.filter((row) => !available.some((next) => next.family === row.family && next.version > row.version));
};
export const scope = (payee) => ({ providerId: payee.type === 'provider' ? payee.id : null, operatorId: payee.type === 'operator' ? payee.id : null });

export async function bundledTemplates(division, existing) {
  if (isRetiredDivision(division.code)) return [];
  if (WORKSPACE_DIVISION_CODES.includes(division.code)) return digitalTemplates(existing, division.code);
  const rows = [...catalog.agreements.map((row) => ({ ...row, branch: 'serviceagreement' })), ...catalog.schedules.filter((row) => row.divisionCodes.includes(division.code)).map((row) => ({ ...row, branch: 'schedulea' }))];
  const added = [];
  for (const row of rows) {
    if (existing.some((item) => item.family === `bundled-${row.id}`)) continue;
    const source = contractFiles.find((item) => item.financeId === row.id);
    const directory = source.packaged ? './templates/' : '../../Documents/Contracting/';
    let bytes;
    try { bytes = await readFile(new URL(`${directory}${source.file}`, import.meta.url)); }
    catch (error) {
      if (error.code === 'ENOENT') fail(`The built-in contract template for ${row.name} is unavailable.`, 503);
      throw error;
    }
    if (hash(bytes) !== source.sha256) fail('A reference PDF has changed and needs review.', 409);
    const parsed = await parseTemplate(bytes, row.source.filename, row.branch);
    added.push({ ...parsed, id: randomUUID(), family: `bundled-${row.id}`, version: 1, name: row.name, filename: row.source.filename, branch: row.branch,
      divisionCodes: row.divisionCodes || [], tuiMode: row.tuiMode, agreementType: row.tuiMode === 'tui' ? 'TUI' : 'STANDARD', financeId: row.id,
      status: parsed.warnings.length ? 'needs_review' : 'ready', sha256: hash(bytes), file: bytes.toString('base64') });
  }
  return added;
}

function currentTemplate(state,division,id) {
  const old = state.templates.find((row) => row.id === id && availableTemplate(row, division));
  if (!old) fail('Template not found.', 404);
  if (!latestTemplates(state.templates,division).some((row) => row.id === id)) fail('This template has a newer version. Refresh before saving.', 409);
  return old;
}

function appendTemplate(state,division,old,changes,now,actor,publication) {
  const next = { ...old, ...changes, id:randomUUID(), previousTemplateId:old.id,
    version:Math.max(...state.templates.filter(row=>row.family===old.family).map(row=>row.version))+1,
    divisionCodes:[division.code], createdAt:now.toISOString(),
    publication:{...publication, actorId:actor?.id, by:actor?.displayName || actor?.username} };
  state.templates.push(next);
  return templateView(next);
}

export function editTemplateWording(state,division,id,input,now,actor,preview=false) {
  const old = currentTemplate(state,division,id);
  if (!old.formHash || !input || input.expectedVersion !== old.version || input.formHash !== old.formHash)
    fail('Refresh the digital template before editing.',409);
  const changes = reviseWording(old,input.changes);
  if (preview) {
    const pages = digitalPages({...old,...changes});
    return {formHash:changes.formHash,pages};
  }
  if (input.reviewedHash !== changes.formHash) fail('Review the current wording before publishing.',409);
  return appendTemplate(state,division,old,changes,now,actor,{
    kind:'wording',clauses:input.changes.map(change=>change.id),
    summary:text(input.summary || '', 'a change summary', 250, false),
  });
}

export function reviewTemplate(state, division, id, input, now, actor) {
  const old = currentTemplate(state,division,id);
  if (!Array.isArray(input.fields) || input.fields.length > 400) fail('Include up to 400 document fields.');
  const ids = new Set();
  const fields = input.fields.map((row) => {
    if (!/^f\d{1,4}$/.test(row.id) || ids.has(row.id)) fail('Each field needs a unique field ID.');
    ids.add(row.id);
    if (!/^[a-z0-9_]+(\.[a-z0-9_]+){0,2}$/.test(row.key) || row.key.split('.').some((part) => ['__proto__','constructor','prototype'].includes(part))) fail('Use a safe field data name.');
    if (!['text','number','money','date','time','days','signature','initials'].includes(row.type) || !['staff','contractor','countersigner'].includes(row.fillBy)) fail('Choose a valid field type and person.');
    if (!Number.isInteger(row.page) || row.page < 1 || row.page > old.pageCount || ![row.x,row.y,row.w,row.h].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) || row.x + row.w > 1.001 || row.y + row.h > 1.001) fail('Keep each field inside its PDF page.');
    const sources = ['contract.effectiveDate','contractor.company','contractor.signerName','contractor.title','contractor.date','countersigner.name','countersigner.title','countersigner.date'];
    if (row.source && !sources.includes(row.source)) fail('Choose a supported automatic field.');
    if (row.slots && (!Array.isArray(row.slots) || row.slots.length > 7 || row.slots.some((slot)=>![slot.x,slot.w].every((n)=>Number.isFinite(n)&&n>=0&&n<=1)))) fail('Keep weekday slots inside the page.');
    return { id:row.id,key:row.key,label:text(row.label,'a field label'),type:row.type,fillBy:row.fillBy,required:!!row.required,page:row.page,x:row.x,y:row.y,w:row.w,h:row.h,
      source:row.source || null,...(row.slots?{slots:row.slots.map(({x,w})=>({x,w}))}:{}),...(typeof row.unit==='string'?{unit:row.unit.slice(0,80)}:{}) };
  });
  if (!fields.some((row) => row.type === 'signature' && row.fillBy === 'contractor' && row.required)) fail('Include a required contractor signature field.');
  return appendTemplate(state,division,old,{fields,status:'ready',warnings:[]},now,actor,{kind:'fields'});
}

const mutableDoc = (doc) => ({ ...doc, markModified() {} });
export function log(contract, actor, type, now) { contract.events.push({ at: now.toISOString(), actor, type }); contract.updatedAt = now.toISOString(); contract.version++; }
export function refreshStatus(contract) { if (contract.status !== 'voided') contract.status = contract.documents.every((row) => row.status === 'completed') ? 'completed' : contract.documents.some((row) => row.status === 'awaiting_contractor') ? 'awaiting_contractor' : 'awaiting_countersign'; }
export const locked = (contract, doc, party) => doc.branch === 'schedulea' && contract.documents.some((row) => row.branch === 'serviceagreement' && (party === 'contractor' ? !row.contractor?.signedAt : row.status !== 'completed'));
export function checkVersion(contract, input) { if (input.expectedVersion !== contract.version) fail('The contract changed. Refresh it before continuing.', 409); if (contract.status === 'voided') fail('This contract was withdrawn.', 410); }

export function createContract(state, division, payee, input, actor, now, introVideoPolicy, contractRoutes) {
  if (state.contracts.some(row => row.division.id === division.id && row.payee.type === payee.type && row.payee.id === payee.id && !['completed','voided'].includes(row.status))) fail('This profile already has a contract awaiting signatures. Open it or withdraw it before preparing another.',409);
  const effectiveDate = validateTermsDate(input.effectiveDate);
  if (effectiveDate < currentCalendarDate(now)) fail('Choose today or a future effective date.');
  const person = input.contractor || {};
  const contractor = { company: text(person.company, 'the legal name'), signerName: text(person.signerName, 'the signer name'), email: text(person.email || '', 'an email', 160, false), title: text(person.title || '', 'a title', 80, false), phone: text(person.phone || '', 'a phone', 40, false) };
  if (contractor.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contractor.email)) fail('Enter a valid email.');
  const contract = { id: randomUUID(), number: `CF-${currentCalendarDate(now).slice(0,4)}-${String(state.contracts.length + 1).padStart(5,'0')}`, token: randomBytes(32).toString('base64url'), division: { id: division.id, code: division.code, name: division.name, serviceType: division.serviceType }, payee: { type: payee.type, id: payee.id, name: payee.name }, contractor, effectiveDate, version: 1, status: 'awaiting_contractor', documents: [], events: [], createdAt: now.toISOString(), updatedAt: now.toISOString() };
  contract.introVideo = effectiveIntroVideo(contract, introVideoPolicy);
  const chosen = input.documents;
  if (!Array.isArray(chosen) || !chosen.length || chosen.length > 2 || new Set(chosen.map((row) => row.branch)).size !== chosen.length) fail('Choose a service agreement, a Schedule A, or both.');
  const view = calculationEngineView(state.library, division, { revisions: state.revisions, on: effectiveDate, today: currentCalendarDate(now), ...scope(payee) });
  for (const selected of [...chosen].sort((a,b) => a.branch === b.branch ? 0 : a.branch === 'serviceagreement' ? -1 : 1)) {
    const template = state.templates.find((row) => row.id === selected.templateId && row.branch === selected.branch && availableTemplate(row,division));
    if (!template || template.status !== 'ready') fail('Choose a reviewed template from this division.');
    if (template.formHash) digitalPages(template);
    const finance = (template.branch === 'schedulea' ? view.schedules : view.agreements).find((row) => row.id === template.financeId);
    if (!finance) fail('This template is not available at the selected effective date.');
    if (!latestTemplates(state.templates,division).some(row=>row.id===template.id)) fail('The template changed. Refresh before preparing the contract.',409);
    if (Object.hasOwn(selected,'expectedRevisionId') && (selected.expectedRevisionId || null) !== (finance.latestRevisionId || null)) fail('Profile terms changed. Refresh before preparing the contract.',409);
    const doc = mutableDoc({ ...templateView(template), id: randomUUID(), templateId: template.id, templateVersion: template.version, sourceSha256: template.sha256, values: {}, status: 'awaiting_contractor', finance: { documentId: finance.id, expectedRevisionId: finance.latestRevisionId, terms: { ...finance, notes: (finance.notes || []).join('\n'), rates: finance.rates?.map((rate) => ({ label: rate.label, unit: rate.unit, role: rate.role, amount: rate.amountCents === null ? '' : (rate.amountCents / 100).toFixed(2) })) } } });
    if (template.textEdits) doc.textEdits = structuredClone(template.textEdits);
    if (selected.terms) {
      // The shared style owns method, arrangement, rate purposes and units.
      // Only structured payee terms enter the package and later revisions.
      const allowed = template.branch === 'schedulea' ? ['rates','tui','contractCore','fuel','uberStandards','notes'] : [];
      for (const field of allowed) if (Object.hasOwn(selected.terms,field)) doc.finance.terms[field] = structuredClone(selected.terms[field]);
      doc.finance.terms.profileContract = true;
    }
    if (template.branch === 'schedulea' && contractRoutes?.applicable) {
      doc.finance.terms.contractCore = selectedContractRoutes(contractRoutes, selected.routeIds, fail);
      doc.finance.routeSelection = { source: 'division_needs', revisionId: contractRoutes.revisionId,
        recordedAt: contractRoutes.recordedAt, routeIds: [...selected.routeIds] };
    }
    // Only amounts may vary here; the selected engine owns the structure.
    if (template.branch === 'schedulea' && selected.amounts !== undefined) {
      if (!Array.isArray(selected.amounts) || selected.amounts.length !== doc.finance.terms.rates.length) fail('Fill the rates for this Schedule A style.');
      doc.finance.terms.rates.forEach((rate,i) => { rate.amount = selected.amounts[i]; });
    }
    if (division.code === 'DIV_6' && template.branch === 'schedulea') {
      const terms = doc.finance.terms;
      const fixed = template.financeId === 'div6-fixed';
      if (terms.rates.length !== 2 || Number(terms.rates.find(row => row.role === 'core')?.amount) !== 22 ||
          Number(terms.rates.find(row => row.role === 'fuel')?.amount) !== (fixed ? 2 : 1.25) ||
          (fixed ? terms.fuel?.mode !== 'fixed' : terms.fuel?.mode !== 'trip' || Number(terms.fuel.threshold) !== 3.25 || terms.fuel.comparison !== 'gte')) {
        fail('The entered rates or fuel rule differ from the selected LYNX signing form.');
      }
    }
    const answers = { ...(selected.values || {}) };
    if (STANDARD_SERVICE_CODES.includes(division.code) && template.branch === 'schedulea') {
      const blank = catalog.schedules.find(row => row.id === template.financeId);
      const rates = doc.finance.terms.rates;
      if (blank && (!Array.isArray(rates) || rates.length !== blank.rates.length || blank.rates.some((rate, i) =>
        rate.amountCents !== null && Number(rates[i]?.amount) !== rate.amountCents / 100))) {
        fail('The rates differ from the printed Schedule A. Review the selected form and rates.');
      }
      if (template.financeId === 'div7-extended') {
        const keys = ['rates.core_rate_guarantee','rates.top_up_incentive','rates.incentive_hourly_rate','rates.bonus_rate'];
        for (const field of doc.fields) {
          const index = keys.indexOf(field.key);
          if (index >= 0) answers[field.id] = rates[index].amount;
        }
      }
    }
    const structuredCore = template.branch === 'schedulea' && (contractRoutes?.applicable || selected.terms?.contractCore);
    if (structuredCore) {
      const core = doc.finance.terms.contractCore;
      for (const field of doc.fields.filter(row=>row.fillBy==='staff')) {
        if (field.key === 'contract_hours_per_week' || field.key === 'ada_hours_per_week' || field.key === 'golink_hours_per_week') {
          // The DART form prints both programs. Only the selected service's
          // route cut supplies hours. The other program has its own assignment.
          const other = (division.code === 'DIV_3GL' && field.key === 'ada_hours_per_week')
            || (division.code === 'DIV_3' && field.key === 'golink_hours_per_week');
          if (!other) answers[field.id] = core.weeklyHours;
        }
        const match = field.key.match(/^incentives\.(\d+)\.(number|days|start|end)$/);
        if (match) {
          const route = core.routes?.[Number(match[1])-1];
          answers[field.id] = !route ? null : match[2] === 'number' ? route.route : match[2] === 'days'
            ? route.days?.map(day=>String(day).slice(0,1).toUpperCase()+String(day).slice(1).toLowerCase()) : route[match[2]];
        }
      }
    }
    for (const field of doc.fields) if (field.source) delete answers[field.id];
    applyAnswers(doc, 'staff', answers); autofill(doc, contract, 'staff'); requireComplete(doc,'staff');
    doc.data = shapeData(doc); delete doc.markModified;
    const entered = doc.fields.filter((row) => !isMark(row) && row.fillBy === 'staff' && !row.source && doc.values[row.id] != null
      && !(structuredCore && (row.key === 'contract_hours_per_week' || /^incentives\.\d+\.(number|days|start|end)$/.test(row.key))))
      .map((row) => `${row.label}: ${Array.isArray(doc.values[row.id]) ? doc.values[row.id].join(', ') : doc.values[row.id]}`);
    doc.finance.terms.notes = [doc.finance.terms.notes,...entered].filter(Boolean).join('\n');
    contract.documents.push(doc);
  }
  const agreement = contract.documents.find((row) => row.branch === 'serviceagreement');
  const schedule = contract.documents.find((row) => row.branch === 'schedulea');
  if (agreement && schedule) {
    if (agreement.tuiMode !== schedule.tuiMode) fail('The service agreement and Schedule A must use the same TUI arrangement.');
    schedule.finance.terms.agreementId = agreement.finance.documentId;
  }
  for (const doc of contract.documents) {
    // Validate before issuing the signing link, without activating any rates.
    const validation = createCalculationRevision({ library: state.library, revisions: state.revisions, division, documentId: doc.finance.documentId, actor, now, input: { ...scope(payee), expectedRevisionId: doc.finance.expectedRevisionId, effectiveFrom: effectiveDate, reason: `Contract ${contract.number}`, terms: doc.finance.terms } });
    doc.finance.terms = { ...validation.terms, notes: validation.terms.notes.join('\n'), ...(validation.terms.rates ? { rates: validation.terms.rates.map((rate) => ({ ...rate, amount: rate.amountCents === null ? '' : (rate.amountCents / 100).toFixed(2) })) } : {}) };
  }
  log(contract, actor.displayName || actor.username, 'prepared', now); state.contracts.push(contract); return staffView(contract);
}

export function publicView(contract, introVideoPolicy) {
  return { number: contract.number, status: contract.status, effectiveDate: contract.effectiveDate, version: contract.version, contractor: contract.contractor,
    introVideo: effectiveIntroVideo(contract, introVideoPolicy),
    documents: contract.documents.map((doc) => ({ id: doc.id, formHash: doc.formHash, branch: doc.branch, name: doc.name, status: doc.status, fields: doc.fields, values: doc.values, locked: locked(contract,doc,'contractor'), contractor: doc.contractor && { name: doc.contractor.name, signedAt: doc.contractor.signedAt }, countersigner: doc.countersigner && { name: doc.countersigner.name, signedAt: doc.countersigner.signedAt } })) };
}
export function staffView(contract) { const { documents, ...rest } = contract; return { ...rest, documents: documents.map(({ executedPdf, file, textEdits, ...doc }) => doc) }; }
export function findContract(state, divisionId, id) { const contract = state.contracts.find((row) => row.id === id && row.division.id === divisionId); if (!contract) fail('Contract not found.',404); return contract; }
export function findToken(state, token) { if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail('Invalid signing link.',404); const contract = state.contracts.find((row) => row.token === token); if (!contract) fail('Invalid signing link.',404); if (contract.status === 'voided') fail('This contract was withdrawn.',410); return contract; }

export async function signDocument(state, contract, docId, party, input, actor, now, request, introVideoPolicy) {
  checkVersion(contract,input);
  const original = contract.documents.find((row) => row.id === docId), doc = original && mutableDoc(original);
  if (!doc || doc.status !== (party === 'contractor' ? 'awaiting_contractor' : 'awaiting_countersign')) fail('This document is not awaiting this signature.');
  if (locked(contract,doc,party)) fail('Complete the service agreement first.');
  if (input.consent !== true) fail('Confirm your electronic signature to continue.');
  const video = party === 'contractor' ? confirmIntroVideo(contract, introVideoPolicy, input.introVideo, now) : null;
  const name = text(input.name, 'your full name');
  if (party === 'contractor' && name !== contract.contractor.signerName) fail('Use the signer name shown on the contract.');
  const title = text(input.title || '', 'a title', 80, false);
  if (party === 'contractor') {
    if (contract.documents.some((row)=>row.contractor?.signedAt) && title !== contract.contractor.title) fail('The signer title is fixed after the first signature.');
    contract.contractor.title = title;
  }
  applyAnswers(doc,party,input.values || {}); autofill(doc,contract,party,{name,title,date:currentCalendarDate(now)});
  const signature = cleanMark(input.signature,'signature'), initials = cleanMark(input.initials,'initials');
  if (doc.formHash) {
    digitalPages(doc);
    await validateImage(signature);
    await validateImage(initials);
  }
  const marks = doc.fields.filter((row) => row.fillBy === party && isMark(row) && (row.required || (Array.isArray(input.placed) && input.placed.includes(row.id))));
  for (const field of marks) doc.values[field.id] = now.toISOString();
  requireComplete(doc,party);
  doc[party] = { name, title, signature, ...(marks.some((row)=>row.type==='initials')?{initials}:{}), signedAt: now.toISOString(), ip: request.ip, userAgent: (request.get('user-agent') || '').slice(0,300) };
  if (party === 'contractor') { contract.consentAt ||= now.toISOString(); doc.status = 'awaiting_countersign'; }
  else { doc.status = 'completed'; doc.completedAt = now.toISOString(); }
  doc.data = shapeData(doc); delete doc.markModified; Object.assign(original,doc);
  if (original.formHash) {
    if (party === 'countersigner') original.signedDataHash = signedDataHash(contract,original);
  } else {
    const pdf = await documentPdf(state,contract,original);
    if (party === 'countersigner') { original.executedPdf = pdf.toString('base64'); original.executedSha256 = hash(pdf); }
  }
  if (video && !contract.introVideo?.completedAt) contract.introVideo = video;
  refreshStatus(contract); log(contract,name,party === 'contractor' ? 'signed' : 'countersigned',now);
  if (contract.status === 'completed') applyToProfile(state,contract,actor,now);
  return party === 'contractor' ? publicView(contract, introVideoPolicy) : staffView(contract);
}

export function applyToProfile(state, contract, actor, now) {
  if (contract.profileSync?.status === 'applied') return;
  const revisions = [...state.revisions], effectiveFrom = [contract.effectiveDate, currentCalendarDate(now)].sort().at(-1);
  try {
    const added = [];
    for (const doc of contract.documents) {
      const terms = { ...doc.finance.terms, contractReference: contract.number };
      const version = createCalculationRevision({ library: state.library, revisions, division: contract.division, documentId: doc.finance.documentId, actor, now, input: { ...scope(contract.payee), expectedRevisionId: doc.finance.expectedRevisionId, effectiveFrom, reason: `Completed contract ${contract.number}`, terms } });
      revisions.push(version); added.push(version.id);
    }
    state.revisions = revisions;
    contract.profileSync = { status: 'applied', effectiveFrom, revisionIds: added, at: now.toISOString() };
  } catch (error) { if (!(error instanceof RevisionError)) throw error; contract.profileSync = { status: 'needs_review', message: error.status === 409 ? 'Profile terms changed while this contract was being signed. Review the completed contract against the current profile terms.' : error.message }; }
}

function signedDataHash(contract, doc) {
  // Exclude changing package status, later document signatures and download times.
  return fingerprint([contract.id,contract.number,contract.division.id,contract.payee.type,contract.payee.id,
    contract.effectiveDate,contract.contractor.company,contract.consentAt,doc.id,doc.templateId,doc.templateVersion,
    doc.formHash,doc.fields,doc.values,doc.finance,doc.contractor,doc.countersigner,doc.completedAt]);
}

function verifyDigitalDocument(contract,doc) {
  if (doc.status === 'completed' && doc.signedDataHash !== signedDataHash(contract,doc))
    fail('The signed document data has changed. Contact Contracting.',409);
}

export function documentForm(contract,doc) {
  verifyDigitalDocument(contract,doc);
  return {pages:digitalPages(doc),fields:formFields(doc),terms:contractTerms(doc,contract)};
}

export async function templatePdf(template) {
  if (template.formHash) return Buffer.from(await (await renderForm(template)).save());
  return Buffer.from(template.file,'base64');
}

export async function documentPdf(state, contract, doc) {
  if (doc.executedPdf) return Buffer.from(doc.executedPdf,'base64');
  if (doc.formHash) {
    verifyDigitalDocument(contract,doc);
    return (await buildPdf(null,doc,contract,{record:!!doc.contractor?.signedAt})).bytes;
  }
  const template = state.templates.find((row) => row.id === doc.templateId);
  if (!template) fail('The pinned PDF is unavailable.',404);
  return (await buildPdf(Buffer.from(template.file,'base64'),doc,contract,{record:!!doc.contractor?.signedAt})).bytes;
}

export const requestError = (error) => ({ status: error instanceof RevisionError || error instanceof BadRequest ? error.status : 503, message: error instanceof RevisionError || error instanceof BadRequest ? error.message : 'Contracting is temporarily unavailable. Existing records were retained.' });
