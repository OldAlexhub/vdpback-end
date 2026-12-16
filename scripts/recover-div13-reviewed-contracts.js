import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import dotenv from 'dotenv';
import { unzipSync } from 'fflate';
import { openMongoFinanceModels } from '../db/mongo-finance-models.js';
import { createDivisionDirectory } from '../db/source-divisions.js';
import { encodeSourceValue, sourceHash } from '../db/source-codec.js';
import { createCalculationRevision, sameScope } from '../domain/calculation-revisions.js';
import { validateCalculationLibrary } from '../domain/calculation-engine.js';
import { reviewedCoreAdditions } from '../domain/reviewed-contract-core.js';
import schedules from '../domain/reviewed-div13-core.json' with { type: 'json' };
import agreements from '../domain/reviewed-div13-agreements.json' with { type: 'json' };

const read = (path, encoding) => readFile(new URL(path, import.meta.url), encoding);
const json = async path => JSON.parse(await read(path, 'utf8'));
function requireEvidence(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'RECOVERY_BLOCKED' });
}
function verifyPdf(entries, filename, expectedHash) {
  const matches = Object.entries(entries).filter(([path]) => basename(path.replaceAll('\\', '/')) === filename);
  requireEvidence(matches.length === 1 && sourceHash(matches[0][1]) === expectedHash, 'An original signed PDF is missing or has changed.');
}

export async function loadReviewedSources() {
  const [scheduleReport, serviceReport, separateAgreement, scheduleZip, serviceZip, truSix] = await Promise.all([
    json('../data/div13-profile-import-report.json'),
    json('../data/div13-service-import-report.json'),
    json('../data/tru-six-service-import-report.json'),
    read('../../Documents/DIV13.zip'),
    read('../../Documents/DIV13%20SERVICE%20AGREEMENTS.zip'),
    read('../../Documents/Tru%20Six%20Mobility,%20LLC.pdf'),
  ]);
  requireEvidence(sourceHash(serviceZip) === serviceReport.archiveSha256
    && [scheduleReport, serviceReport, separateAgreement].every(report => report.mode === 'applied' && report.verifiedAt),
  'Use the verified, applied local contract review reports and their original source documents.');
  const scheduleFiles = unzipSync(scheduleZip, { filter: entry => schedules.some(row => entry.name.endsWith(row.sourceFile)) });
  const serviceFiles = unzipSync(serviceZip, { filter: entry => serviceReport.profiles.some(row => entry.name.endsWith(row.source.filename)) });
  for (const row of schedules) verifyPdf(scheduleFiles, row.sourceFile, row.sourceHash);
  for (const row of serviceReport.profiles) verifyPdf(serviceFiles, row.source.filename, row.source.sha256);
  verifyPdf({ [separateAgreement.source.filename]: truSix }, separateAgreement.source.filename, separateAgreement.source.sha256);
  const applied = (report, profile) => {
    const matches = report.results.filter(row => row.owner.id === profile.owner.id && row.owner.type === profile.owner.type);
    requireEvidence(matches.length === 1 && matches[0].revisionId && matches[0].effectiveFrom === profile.input.effectiveFrom,
      'The applied review must identify exactly one original contract revision for each typed recipient.');
    return matches[0];
  };
  return {
    divisionId: scheduleReport.division.id,
    schedules: scheduleReport.profiles.map(profile => ({ ...profile, original: applied(scheduleReport, profile), documentId: 'div13-provider' })),
    agreements: [...serviceReport.profiles.map(profile => ({ ...profile, original: applied(serviceReport, profile) })),
      { ...separateAgreement, original: applied({ results: [{ owner: separateAgreement.owner, ...separateAgreement.result }] }, separateAgreement) }],
  };
}

export function planRecovery(state, division, sources, now) {
  requireEvidence(division.code === 'DIV_13' && division.id === sources.divisionId,
    'The source division does not match the signed contract review.');
  const { calculationLibrary: library, calculationRevisions: revisions = [] } = state;
  requireEvidence(library && Array.isArray(revisions), 'The target must have an initialized Finance calculation library.');
  validateCalculationLibrary(library);
  const reviewedProofs = [
    ...schedules.filter(row => row.sourceHash === row.proofHash).map(row => ({
      ...row, documentId: 'div13-provider', reason: `DIV13.zip reviewed Schedule A ${row.proofHash.slice(0, 16)}`,
    })),
    ...agreements,
  ];
  const earlierImports = [...sources.schedules, ...sources.agreements].map(profile => {
    const { owner, input, original, source, documentId } = profile;
    requireEvidence(['operator', 'provider'].includes(owner.type) && /^[a-f\d]{24}$/.test(owner.id)
      && (input.providerId || null) === (owner.type === 'provider' ? owner.id : null)
      && (input.operatorId || null) === (owner.type === 'operator' ? owner.id : null)
      && reviewedProofs.some(row => row.ownerType === owner.type && row.ownerId === owner.id
        && row.proofHash === source.sha256 && row.documentId === documentId && row.reason === input.reason),
    'A reviewed source does not match the exact typed recipient and proof recorded for Division 13.');
    // Validate the transcribed terms against the original review's date. The
    // resulting recovery revisions below record the real time of this run.
    const originalDay = new Date(`${input.effectiveFrom}T16:00:00Z`);
    const version = createCalculationRevision({ library, revisions: [], division, documentId,
      input: { ...input, expectedRevisionId: null }, actor: { id: 'signed-source-review' }, now: originalDay });
    return { ...version, id: original.revisionId };
  });
  const reviewed = reviewedCoreAdditions(library, earlierImports, division, now);
  requireEvidence(reviewed.length === schedules.length + agreements.length, 'The verified source review did not reconstruct every expected dated contract.');
  // Only the separately reviewed execution dates are made effective.
  const recovered = reviewed.map(({ id, number, createdAt, createdBy, sourceRevisionId, ...row }) =>
    ({ ...row, reviewedImportRevisionId: sourceRevisionId }));
  const additions = recovered.filter(row => {
    const stream = revisions.filter(record => record.divisionId === division.id && record.kind === row.kind
      && sameScope(record, row.providerId, row.operatorId || null));
    const matches = stream.filter(record => record.migrationKey === row.migrationKey);
    requireEvidence(matches.length <= 1, 'More than one restored record exists for a source contract.');
    if (matches.length) {
      requireEvidence(matches[0].effectiveFrom === row.effectiveFrom && matches[0].documentId === row.documentId
        && isDeepStrictEqual(matches[0].terms, row.terms), 'Saved contract terms differ from the reviewed recovery.');
      return false;
    }
    requireEvidence(!stream.some(record => record.effectiveFrom === row.effectiveFrom
      || record.effectiveFrom < row.effectiveFrom && !recovered.some(item => item.migrationKey === record.migrationKey)),
    'A saved contract overlaps a source recovery date. Review that recipient before applying.');
    return true;
  });
  return { additions, fingerprint: sourceHash(encodeSourceValue({ division: division.id, revisions, additions })) };
}

const keys = ['calculationLibrary', 'calculationRevisions'];
export async function applyRecovery(project, division, sources, now, expected) {
  await project.update(current => {
    const next = planRecovery(current, division, sources, now);
    requireEvidence(next.fingerprint === expected, 'The contract recovery preview changed. Review the current plan before applying.');
    const revisions = [...(current.calculationRevisions || [])];
    for (const row of next.additions) {
      const prior = revisions.filter(item => item.divisionId === division.id && item.kind === row.kind
        && sameScope(item, row.providerId, row.operatorId || null)
        && (row.kind === 'schedules' || item.documentId === row.documentId));
      revisions.push({ ...row, id: randomUUID(), number: prior.length + 1, createdAt: now.toISOString(),
        createdBy: { id: 'reviewed-contract-recovery', name: 'Compass Finance signed source recovery' } });
    }
    return next.additions.length ? { ...current, calculationRevisions: revisions } : current;
  }, keys);
  requireEvidence(planRecovery(await project.read(keys), division, sources, now).additions.length === 0,
    'The signed contract recovery could not be verified after saving.');
}

async function main() {
  dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
  const env = process.env;
  const source = createDivisionDirectory({ uri: env.MONGO_URL_READ_ONLY, databaseName: env.MONGO_READ_ONLY_DATABASE, divisionCodes: ['DIV_13'] });
  let project;
  let stage = 'source verification';
  try {
    const apply = process.argv.includes('--apply');
    const fingerprintFlag = process.argv.indexOf('--expected-fingerprint');
    const expected = fingerprintFlag >= 0 ? process.argv[fingerprintFlag + 1] : null;
    requireEvidence(!apply || /^[a-f\d]{64}$/.test(expected || ''), 'Apply requires --expected-fingerprint from the approved preview.');
    const [sources, divisions] = await Promise.all([loadReviewedSources(), source.listDivisions()]);
    requireEvidence(divisions.length === 1 && divisions[0].id === sources.divisionId, 'The source division does not match the signed contract review.');
    const division = divisions[0];
    stage = 'Finance project preview';
    project = await openMongoFinanceModels({ uri: env.MONGO_URL_PROJECT_DATABASE, databaseName: env.MONGO_PROJECT_DATABASE,
      sourceUri: env.MONGO_URL_READ_ONLY, sourceDatabaseName: env.MONGO_READ_ONLY_DATABASE }, { initialize: apply, requireExisting: true });
    const now = new Date();
    const plan = planRecovery(await project.read(keys), division, sources, now);
    if (apply) {
      stage = 'Finance contract recovery';
      await applyRecovery(project, division, sources, now, expected);
    }
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'read-only preview', division: division.code,
      schedules: plan.additions.filter(row => row.kind === 'schedules').length,
      agreements: plan.additions.filter(row => row.kind === 'agreements').length, fingerprint: plan.fingerprint }, null, 2));
  } catch (error) {
    console.error(error.code === 'RECOVERY_BLOCKED' ? error.message : `Finance recovery stopped during ${stage} (${error.name}).`);
    process.exitCode = 1;
  } finally {
    await Promise.allSettled([project?.close(), source.close()]);
  }
}

if (import.meta.main) await main();
