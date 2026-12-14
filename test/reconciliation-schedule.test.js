import test from 'node:test';
import assert from 'node:assert/strict';
import { reconciliationWindow } from '../domain/reconciliation-schedule.js';

test('Eastern reconciliation uses 6 p.m. and midnight, including daylight-saving changes', () => {
  for (const [now, previous, next] of [
    ['2026-12-14T22:59:59Z', '2026-12-14T05:00:00.000Z', '2026-12-14T23:00:00.000Z'],
    ['2026-12-14T23:00:00Z', '2026-12-14T23:00:00.000Z', '2026-12-15T05:00:00.000Z'],
    ['2026-12-15T05:00:00Z', '2026-12-15T05:00:00.000Z', '2026-12-15T23:00:00.000Z'],
    ['2026-07-14T22:00:00Z', '2026-07-14T22:00:00.000Z', '2026-07-15T04:00:00.000Z'],
    ['2026-03-08T05:00:00Z', '2026-03-08T05:00:00.000Z', '2026-03-08T22:00:00.000Z'],
    ['2026-11-01T04:00:00Z', '2026-11-01T04:00:00.000Z', '2026-11-01T23:00:00.000Z'],
  ]) assert.deepEqual(reconciliationWindow(now), { previous, next });
});
