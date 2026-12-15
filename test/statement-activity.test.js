import test from 'node:test';
import assert from 'node:assert/strict';
import { hasStatementService } from '../domain/statement-activity.js';
import { statementRecordMetadata } from '../db/project-statement-records.js';
import { createProjectDatabase } from '../db/project-database.js';
import { statementStream } from '../domain/statement-readiness.js';

const division = { id: 'div13', code: 'DIV_13' }, cycle = { id: 'VDP-2026-11-16' };
const draft = (id, service = 0, code = 'DIV_13') => ({ id, version: 1, createdAt: '2026-12-01', contentHash: id,
  division: { ...division, code }, cycle, provider: { id, name: id }, activity: { serviceRecords: service },
  summary: { completedTrips: service }, calculation: { knownSubtotalCents: -52000, lease: { amountCents: 52000 }, gaps: [] } });

test('reported hours and incomplete actual clocks count as service, planned targets and charges do not', () => {
  assert.equal(hasStatementService(draft('idle')), false);
  assert.equal(hasStatementService({ summary: { completedTrips: 0 }, calculation: { tui: { rows: [{ actualStartAt: '2026-11-16T12:00:00Z' }] } } }), true);
  assert.equal(hasStatementService({ summary: { completedTrips: 0 }, operators: [{ hours: { hours: 3 } }] }), true);
  assert.equal(hasStatementService({ summary: { completedTrips: 0 }, weekly: [{ contractedHours: 40 }], adjustments: [{ amountCents: 100 }] }), false);
  assert.equal(hasStatementService({ calculation: { knownSubtotalCents: 100, gaps: [] } }), true, 'unknown legacy coverage is not confirmed empty');
  for (const service of [0, 1]) {
    const full = draft('payee', service), summary = JSON.parse(statementRecordMetadata(full).summaryJson);
    assert.equal(hasStatementService(summary), hasStatementService(full));
    assert.equal('operators' in summary, false, 'queue reads stay compact');
  }
});

test('Division 13 hides financial-only provider and operator drafts, but preserves releases and other divisions', async () => {
  const empty = draft('idle'), reviewed = draft('reviewed'), working = draft('working', 1);
  const operator = { ...draft('operator'), payee: { type: 'operator', id: 'operator', name: 'Operator' } };
  const otherDivision = draft('other', 0, 'DIV_6');
  const released = draft('released'), newEmpty = { ...released, id: 'new-empty', version: 2, contentHash: 'new-empty' };
  const state = { statements: [empty, reviewed, working, operator, otherDivision, released, newEmpty],
    statementReviews: [{ id: 'review', statementId: reviewed.id, contentHash: reviewed.contentHash }],
    statementHeads: [{ stream: statementStream(newEmpty), statementId: newEmpty.id }],
    statementReleases: [{ id: 'release', stream: statementStream(released), statementId: released.id }],
    statementApprovals: [{ id: 'approval', releaseId: 'release' }] };
  const before = JSON.stringify(state);
  const database = createProjectDatabase({ mode: 'fixture', read: async () => structuredClone(state), update: async () => { throw new Error('No queue writes'); } });
  const queue = await database.statementQueue(division.id, cycle.id);
  assert.deepEqual(queue.map(row => row.id).sort(), ['other', 'released', 'working']);
  assert.equal(queue.find(row => row.id === 'released').status, 'approved');
  assert.equal(JSON.stringify(state), before);
  assert.equal((await database.getStatement(division.id, empty.id)).calculation.lease.amountCents, 52000);
});
