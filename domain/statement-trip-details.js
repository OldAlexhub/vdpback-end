import { createHash } from 'node:crypto';

// Short display references are unique inside one statement. Canonical source
// identities remain available internally for reconciliation and corrections.
export function statementTripDetails(rows) {
  const used = new Set();
  return rows.slice().sort((a, b) => `${a.date}:${a.sourceId}`.localeCompare(`${b.date}:${b.sourceId}`)).map(row => {
    if (used.size >= 99999) throw new Error('Too many trips for five-digit statement references.');
    let reference = 1 + createHash('sha256').update(`${row.date}:${row.sourceId}`).digest().readUInt32BE(0) % 99999;
    while (used.has(reference)) reference = reference % 99999 + 1;
    used.add(reference);
    return { ...row, shortId: String(reference).padStart(5, '0') };
  });
}
