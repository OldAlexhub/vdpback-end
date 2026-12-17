import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateCore, weeklyContractCore } from '../domain/contract-core.js';
import { dutyTui } from '../domain/tui-hours.js';
import { reviewedCoreAdditions } from '../domain/reviewed-contract-core.js';
import { reviewedScheduleFor } from '../domain/division13-contract-hours.js';
import reviewed from '../domain/reviewed-div13-core.json' with { type: 'json' };
import agreements from '../domain/reviewed-div13-agreements.json' with { type: 'json' };
import { initialCalculationLibrary, calculationEngineView } from '../domain/calculation-engine.js';
import { createCalculationRevision } from '../domain/calculation-revisions.js';
import { openProjectDatabase } from '../db/project-database.js';
import { contractStatus } from '../domain/profile-contracts.js';

const core = { weeklyHours: 57.5, timezone: 'America/Chicago', routes: [{ route: '308', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '06:00', end: '18:00' }] };
const from = '2026-11-16', to = '2026-11-22';

test('reviewed standalone Schedule A evidence follows only its dated Division 13 recipient', () => {
  const division = { code: 'DIV_13', id: 'division' }, payee = { type: 'operator', id: 'individual' };
  const proof = { recipientType: 'operator', recipientId: payee.id, signedOn: from, filename: 'reviewed.pdf', sha256: 'e'.repeat(64) };
  const revision = { id: 'signed', kind: 'schedules', divisionId: division.id, operatorId: payee.id, effectiveFrom: from,
    signedScheduleEvidence: proof, terms: { contractCore: core } };
  const revisions = [revision, { ...revision, id: 'edit', effectiveFrom: to, signedScheduleEvidence: undefined }];
  const found = reviewedScheduleFor(division, payee, to, revisions);
  assert.equal(found.revisionId, revision.id);
  assert.equal(found.hash, proof.sha256);
  assert.equal(found.weeklyHours, core.weeklyHours);
  assert.equal(reviewedScheduleFor(division, payee, '2026-11-15', revisions), null);
  assert.equal(reviewedScheduleFor(division, { ...payee, type: 'provider' }, to, revisions), null);
  assert.equal(reviewedScheduleFor({ ...division, id: 'other' }, payee, to, revisions), null);
  assert.equal(reviewedScheduleFor(division, payee, to, [{ ...revision, providerId: payee.id }]), null);
  assert.equal(reviewedScheduleFor(division, payee, to, [{ ...revision, signedScheduleEvidence: { ...proof, sha256: '' } }]), null);
});
const term = (patch = {}) => ({ from, through: to, schedule: { id: 'schedule', tuiMode: 'tui', contractCore: structuredClone(core) }, ...patch });
const division = { id: '6abd47dbef25333d6b05ca0d', code: 'DIV_13' }, library = initialCalculationLibrary(), now = new Date('2026-12-04T18:00:00Z');

test('signed weekly target stays fixed; dated route amendments are allowed but missing coverage and changed targets are explicit', () => {
  assert.equal(weeklyContractCore([term()], from, to).hours, 57.5);
  const first = term({ through: '2026-11-17' }), later = term({ from: '2026-11-18' });
  later.schedule.contractCore.routes[0].route = '309';
  assert.equal(weeklyContractCore([later, first], from, to).historical, true);
  later.from = '2026-11-19';
  assert.match(weeklyContractCore([first, later], from, to).reason, /full week/);
  later.from = '2026-11-18'; later.schedule.contractCore.weeklyHours = 55;
  assert.match(weeklyContractCore([first, later], from, to).reason, /change within/);
  later.schedule.contractCore = { weeklyHours: 57.5, timezone: '', routes: [] };
  assert.match(weeklyContractCore([first, later], from, to).reason, /route IDs/);
});

test('TUI intersects the signed route/day window, operating schedule and actual attendance, removing reported breaks', () => {
  const fact = { id: 'duty', date: from, route: '308', source: 'pivit', operatorId: 'operator', contractCore: core, attendance: {
    scheduledStartTime: '05:00', scheduledEndTime: '20:00', actualStartAt: '2026-11-16T10:00:00Z', actualEndAt: '2026-11-17T03:00:00Z', serviceHoursBasis: 'pivit_pullout_pullin',
    breaks: [{ startAt: '2026-11-16T18:00:00Z', endAt: '2026-11-16T18:30:00Z' }] } };
  const result = dutyTui(fact, 'America/Chicago');
  assert.equal(result.hours, 11.5); assert.equal(result.outsideHours, 5);
  assert.equal(dutyTui({ ...fact, route: '309' }, 'America/Chicago').status, 'excluded');
  assert.equal(dutyTui({ ...fact, route: 'Unreported route' }, 'America/Chicago').status, 'missing');
  assert.equal(dutyTui({ ...fact, date: '2026-11-21' }, 'America/Chicago').status, 'excluded');
  assert.equal(dutyTui({ ...fact, attendance: { ...fact.attendance, scheduledStartTime: '09:00', scheduledEndTime: '16:00' } }, 'America/Chicago').hours, 6.5);
  assert.equal(dutyTui({ ...fact, contractCore: { weeklyHours: null, routes: [] } }, 'America/Chicago').status, 'missing');
  const overnight = { ...fact, contractCore: { ...core, routes: [{ route: '308', days: ['MON'], start: '22:00', end: '06:00' }] }, attendance: {
    ...fact.attendance, scheduledStartTime: '21:00', scheduledEndTime: '07:00', actualStartAt: '2026-11-17T02:00:00Z', actualEndAt: '2026-11-17T13:00:00Z', breaks: [] } };
  assert.equal(dutyTui(overnight, 'America/Chicago').hours, 8);
});

test('core fields validate, persist across TUI disable and preserve earlier dated versions', () => {
  const fail = message => { throw new Error(message); };
  for (const invalid of [{ ...core, weeklyHours: -1 }, { ...core, timezone: 'Unknown/Zone' }, { ...core, routes: [{ ...core.routes[0], days: ['SOMEDAY'] }] }, { ...core, routes: [core.routes[0], core.routes[0]] }]) assert.throws(() => validateCore(invalid, fail));
  const input = { effectiveFrom: '2026-12-04', expectedRevisionId: null, reason: 'Configure target', terms: { name: 'Schedule A', tuiMode: 'tui', notes: '', paymentBasis: 'Trip', rates: [{ label: 'Trip core', role: 'core', unit: 'trip', amount: '16.90' }], contractCore: core } };
  const create = (revisions, input) => createCalculationRevision({ library, revisions, division, documentId: 'div13-provider', input, actor: { id: 'test', displayName: 'Test' }, now });
  const first = create([], input);
  const update = structuredClone(input); delete update.terms.contractCore;
  update.effectiveFrom = '2026-12-07'; update.expectedRevisionId = first.id; update.terms.tui = { enabled: false, method: 'rate', tiers: [] };
  const second = create([first], update);
  assert.deepEqual(second.terms.contractCore, core);
  assert.equal(first.terms.tui.enabled, true); assert.equal(second.terms.tui.enabled, false);
  assert.throws(() => create([], { ...input, effectiveFrom: '2026-10-01' }), /Past dates/);
});

function imports() {
  const unique = [...new Map(reviewed.map(row => [`${row.ownerType}:${row.ownerId}`, row])).values()];
  const schedules = unique.map((row, i) => ({ id: `source-${i}`, number: 1, divisionId: division.id, kind: 'schedules', documentId: 'div13-provider',
    [row.ownerType === 'provider' ? 'providerId' : 'operatorId']: row.ownerId, effectiveFrom: '2026-12-04', reason: `DIV13.zip reviewed Schedule A ${row.proofHash.slice(0, 16)}`,
    terms: { ...structuredClone(library.schedules.find(row => row.id === 'div13-provider')), notes: [`Original PDF SHA-256: ${row.proofHash}`] } }));
  const service = agreements.map((row, i) => ({ id: `service-${i}`, number: 1, divisionId: division.id, kind: 'agreements', documentId: row.documentId,
    [row.ownerType === 'provider' ? 'providerId' : 'operatorId']: row.ownerId, effectiveFrom: '2026-12-04', reason: row.reason,
    terms: { name: 'Reviewed service terms', tuiMode: 'tui', notes: [`Reference SHA-256: ${row.proofHash}. Source review.`] } }));
  return [...schedules, ...service];
}

test('approved historical import appends exact payee versions, preserves amendments and is idempotent', () => {
  const revisions = imports(), before = structuredClone(revisions);
  const john = reviewed.find(row => row.name === 'John Riley');
  const additions = reviewedCoreAdditions(library, revisions, division, now);
  assert.equal(additions.length, 32); // 12 signed Schedule As + 9 enriched boundaries + 11 agreements.
  const company = reviewed.find(row => row.recipient);
  assert.ok(additions.some(row => row.providerId === company.recipient.id && row.effectiveFrom === company.effectiveFrom));
  assert.ok(!additions.some(row => row.operatorId === company.ownerId && row.terms.contractReference?.startsWith(company.sourceFile)));
  assert.deepEqual(revisions, before);
  assert.deepEqual(reviewedCoreAdditions(library, [...revisions, ...additions], division, now), []);
  const owner = { type: 'operator', id: john.ownerId, hasOperations: true };
  assert.equal(contractStatus(library, revisions, division, owner, '2026-12-04').code, 'contract_core_needed');
  assert.equal(contractStatus(library, [...revisions, ...additions], division, owner, '2026-12-04').code, 'configured');
  assert.equal(contractStatus(library, revisions, division, { ...owner, hasOperations: false }, '2026-12-04').code, 'not_required');
  const view = date => calculationEngineView(library, division, { revisions: [...revisions, ...additions], on: date, operatorId: john.ownerId });
  assert.equal(view('2026-10-29').schedules.find(row => row.id === 'div13-provider').contractCore.weeklyHours, null);
  assert.equal(view('2026-10-30').schedules.find(row => row.id === 'div13-provider').contractCore.weeklyHours, 57.5);
  assert.equal(view('2026-12-04').schedules.find(row => row.id === 'div13-provider').contractCore.weeklyHours, 57.5);
  const melinio = additions.filter(row => row.providerId === '6abfa718eb26af3a76eea951' && row.kind === 'schedules');
  assert.deepEqual(melinio.find(row => row.effectiveFrom === '2026-10-01').terms.contractCore.routes.map(row => row.route), ['304', '305', '306', '307', '308']);
  assert.deepEqual(melinio.find(row => row.effectiveFrom === '2026-11-17').terms.contractCore.routes.map(row => row.route), ['304', '305', '306', '307', '309']);
  assert.deepEqual(reviewedCoreAdditions(library, revisions, { ...division, code: 'DIV_3' }, now), []);
  assert.deepEqual(reviewedCoreAdditions(library, revisions.map(row => ({ ...row, reason: 'Unreviewed settings' })), division, now), []);
  const custom = { ...revisions.find(row => row.operatorId === john.ownerId && row.kind === 'schedules'), id: 'custom', reason: 'Other historical terms', effectiveFrom: '2026-10-01' };
  assert.ok(!reviewedCoreAdditions(library, [...revisions, custom], division, now).some(row => row.operatorId === john.ownerId && row.kind === 'schedules'));
});

test('startup applies the append-only migration once in a temporary project store without changing saved statements', async t => {
  const prefix = path.join(os.tmpdir(), 'compass-contract-core-'), directory = await mkdtemp(prefix);
  assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = { version: 1, users: [], calculationLibrary: library, calculationRevisions: imports(), providerStatements: [{ id: 'saved', amount: 12345, terms: 'original' }] };
  await writeFile(path.join(directory, 'project-demo.json'), JSON.stringify(fixture));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  assert.equal(await database.initializeReviewedContractCore(division, now), 32);
  assert.equal(await database.initializeReviewedContractCore(division, now), 0);
  const after = JSON.parse(await readFile(path.join(directory, 'project-demo.json'), 'utf8'));
  assert.deepEqual(after.providerStatements, fixture.providerStatements);
  assert.deepEqual(after.calculationRevisions.slice(0, fixture.calculationRevisions.length), fixture.calculationRevisions);
});
