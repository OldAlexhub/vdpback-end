import test from 'node:test';
import assert from 'node:assert/strict';
import { statementTripDetails } from '../domain/statement-trip-details.js';

test('five-digit display references are collision-free and deterministic across input order', () => {
  const rows = Array.from({ length: 2500 }, (_, index) => ({ date: '2026-11-16', sourceId: `long-canonical-trip-${index}`, coreCents: 1690 }));
  const detailed = statementTripDetails(rows);
  assert.equal(new Set(detailed.map(row => row.shortId)).size, rows.length);
  assert.ok(detailed.every(row => /^\d{5}$/.test(row.shortId) && row.sourceId.startsWith('long-canonical-trip-')));
  assert.deepEqual(statementTripDetails(rows.reverse()), detailed);
});
