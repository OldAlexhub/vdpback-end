import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generatePayCycles, PAY_CYCLE_POLICY, currentCalendarDate, summarizePayCycles } from '../domain/pay-cycles.js';
import { openProjectDatabase } from '../db/project-database.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/vendor-payment-schedule-2026.json', import.meta.url), 'utf8'));
const datesOnly = ({ startDate, endDate, submissionCloseDate, remittanceDate }) => ({ startDate, endDate, submissionCloseDate, remittanceDate });
const dateMs = (date) => Date.parse(date + 'T00:00:00Z');

async function projectFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'compass-finance-pay-test-'));
  t.after(async () => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
    assert.ok(path.basename(resolved).startsWith('compass-finance-pay-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  return { directory, database: await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory }) };
}

test('all 29 generated 2026 rows exactly match the independently extracted PDF dates', async () => {
  const pdf = await readFile(new URL('../../Documents/2026 Vendor Payment Schedule.pdf', import.meta.url));
  assert.equal(createHash('sha256').update(pdf).digest('hex'), fixture.sourceSha256);
  assert.equal(PAY_CYCLE_POLICY.sourceSha256, fixture.sourceSha256);
  const generated = generatePayCycles(2026);
  assert.equal(generated.length, 29);
  assert.deepEqual(generated.map(datesOnly), fixture.cycles);
});

test('cross-year overlap uses the same cycle IDs instead of restarting the sequence', () => {
  const year2026 = generatePayCycles(2026);
  const year2027 = generatePayCycles(2027);
  assert.equal(year2027[0].startDate, '2026-11-30');
  assert.equal(year2027[0].remittanceDate, '2027-01-01');
  const previousById = new Map(year2026.map(cycle => [cycle.id, cycle]));
  for (const cycle of year2027.filter(cycle => previousById.has(cycle.id))) assert.deepEqual(cycle, previousById.get(cycle.id));
});

test('weekdays and calendar offsets remain exact through leap years, DST, and century boundaries', () => {
  for (const year of [2026, 2027, 2028, 2032, 2099, 2100]) {
    const cycles = generatePayCycles(year);
    for (const [index, cycle] of cycles.entries()) {
      assert.equal(new Date(cycle.startDate).getUTCDay(), 1);
      assert.equal(new Date(cycle.endDate).getUTCDay(), 0);
      assert.equal(new Date(cycle.submissionCloseDate).getUTCDay(), 1);
      assert.equal(new Date(cycle.remittanceDate).getUTCDay(), 5);
      assert.equal((dateMs(cycle.endDate) - dateMs(cycle.startDate)) / 86400000, 13);
      assert.equal((dateMs(cycle.submissionCloseDate) - dateMs(cycle.endDate)) / 86400000, 15);
      assert.equal((dateMs(cycle.remittanceDate) - dateMs(cycle.submissionCloseDate)) / 86400000, 4);
      if (index) assert.equal((dateMs(cycle.startDate) - dateMs(cycles[index - 1].endDate)) / 86400000, 1);
    }
  }
  assert.ok(generatePayCycles(2028).some(cycle => cycle.startDate <= '2028-02-29' && cycle.endDate >= '2028-02-29'));
});

test('holiday dates from the source are preserved without business-day adjustments', () => {
  const cycles = generatePayCycles(2026);
  for (const date of ['2026-06-19', '2026-07-03', '2027-01-01']) assert.ok(cycles.some(cycle => cycle.remittanceDate === date));
  assert.ok(cycles.some(cycle => cycle.submissionCloseDate === '2026-09-07'));
});

test('the current cycle and scheduled next date do not claim that a payment was made', () => {
  const summary = summarizePayCycles(generatePayCycles(2026), '2026-12-03');
  assert.equal(summary.currentServiceCycle.startDate, '2026-11-30');
  assert.equal(summary.currentServiceCycle.endDate, '2026-12-13');
  assert.equal(summary.nextRemittance.remittanceDate, '2026-12-04');
  assert.equal(summarizePayCycles(generatePayCycles(2026), '2026-12-04').nextRemittance.remittanceDate, '2026-12-04');
  assert.equal(currentCalendarDate(new Date('2027-01-01T02:00:00Z')), '2026-12-31');
  for (const year of [2025, 2101, NaN, 2026.5, '2026']) assert.throws(() => generatePayCycles(year), RangeError);
});

test('automatic generation persists once, deduplicates adjacent years, and preserves accounts under concurrent requests', async (t) => {
  const { directory, database } = await projectFixture(t);
  await Promise.all([
    database.seedStaff({ username: 'calendar-staff', password: 'test-only-password' }),
    database.getPayCycleSchedule(2026),
    database.getPayCycleSchedule(2027),
    database.getPayCycleSchedule(2026),
  ]);
  const filename = path.join(directory, 'project-demo.json');
  const stored = JSON.parse(await readFile(filename, 'utf8'));
  assert.equal(stored.users.length, 1);
  assert.equal(stored.users[0].username, 'calendar-staff');
  assert.deepEqual(stored.payCyclePolicy, PAY_CYCLE_POLICY);
  const expectedIds = new Set([...generatePayCycles(2026), ...generatePayCycles(2027)].map(cycle => cycle.id));
  assert.equal(stored.payCycles.length, expectedIds.size);
  assert.equal(new Set(stored.payCycles.map(cycle => cycle.id)).size, stored.payCycles.length);
  assert.ok(stored.payCycles.every(cycle => !Object.hasOwn(cycle, 'divisionId')));
  const before = await stat(filename);
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  const schedule = await reopened.getPayCycleSchedule(2026);
  assert.deepEqual(schedule.cycles.map(datesOnly), fixture.cycles);
  assert.equal((await stat(filename)).mtimeMs, before.mtimeMs);
});

test('conflicting stored dates are reported instead of being silently rewritten', async (t) => {
  const { directory, database } = await projectFixture(t);
  await database.getPayCycleSchedule(2026);
  const filename = path.join(directory, 'project-demo.json');
  const stored = JSON.parse(await readFile(filename, 'utf8'));
  stored.payCycles[0].remittanceDate = '2026-01-03';
  const contents = JSON.stringify(stored);
  await writeFile(filename, contents);
  const reopened = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory: directory });
  await assert.rejects(reopened.getPayCycleSchedule(2026), /Existing dates were not changed/);
  assert.equal(await readFile(filename, 'utf8'), contents);
});
