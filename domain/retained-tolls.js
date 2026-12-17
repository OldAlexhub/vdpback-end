// Keep compact, previously imported toll evidence when an endpoint loses older
// history. Current source corrections always win; ownership is checked again.
export function statementTollEvidence(statements) {
  const rows = new Map();
  for (const saved of [...statements].sort((a, b) => (a.updatedAt || a.createdAt || '').localeCompare(b.updatedAt || b.createdAt || '') || a.version - b.version)) {
    for (const row of [...(saved.tollEvidence || []), ...(saved.adjustments || []), ...(saved.financial?.reviewRecords || [])]) {
      if (row.source !== 'SunPass' || row.matchingPolicy !== 'div13_vehicle_v1' || !row.reference || !row.date) continue;
      rows.set(row.id, { ...row, retainedFrom: row.retainedFrom || row.sourceEvidence?.[0]?.retainedFrom || {
        statementId: saved.id, contentHash: saved.contentHash, savedAt: saved.updatedAt || saved.createdAt,
      } });
    }
  }
  return [...rows.values()];
}

export function retainHistoricalTolls(snapshot, raw, evidence = []) {
  if (snapshot.division.code !== 'DIV_13') return raw;
  // Re-submit verified Accounting CSV rows to the same vehicle matcher on
  // every calculation. The SQL request includes their transaction numbers,
  // so even corrections that moved out of this cycle supersede the CSV.
  const current = new Set([...(raw.tolls || []), ...(raw.sunpassTransactions || [])].map(row => String(row.transaction_number || '').trim().toUpperCase()));
  const supplements = [];
  for (const row of evidence) {
    const record = row.sourceEvidence?.[0], file = record?.accountingExport;
    if (!file || file.divisionId !== String(snapshot.division._id || snapshot.division.id)
      || file.from !== snapshot.period.from || file.to !== snapshot.period.to
      || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.line) || file.line < 2
      || !record.transactionNumber || record.transactionNumber !== row.reference || record.transactionDate !== row.date
      || row.date < snapshot.period.from || row.date > snapshot.period.to || current.has(String(row.reference).trim().toUpperCase())) continue;
    supplements.push({ transaction_number: row.reference, date: row.date, transaction_time: record.transactionTime,
      posted_date: record.postedDate, transponder_license_plate: record.transponder, amount: record.reportedAmount,
      accountingExport: file, ingested_at: file.recordedAt });
  }
  if (supplements.length) {
    raw = { ...raw, sunpassTransactions: [...(raw.sunpassTransactions || []), ...supplements] };
    for (const row of supplements) current.add(String(row.transaction_number).trim().toUpperCase());
  }
  const coverage = raw.sunpassCoverage?.find(row => row.feed === 'DWH_LH.sunpass.bronze_sunpass_transactions');
  if (!coverage || raw.feedAvailability?.legacySunpass !== false) return raw;
  const first = coverage.first_transaction_date;
  const incomplete = !first || first > snapshot.period.from;
  const retained = incomplete ? evidence.filter(row => !row.sourceEvidence?.[0]?.accountingExport && row.date >= snapshot.period.from && row.date <= snapshot.period.to
    && (!first || row.date < first) && !current.has(String(row.reference).trim().toUpperCase())).map(row => ({
    transaction_number: row.reference, date: row.date, debit: Number.isSafeInteger(row.amountCents) ? (row.amountCents / 100).toFixed(2) : null,
    candidate_vehicle_ids: row.candidateVehicleIds?.length ? row.candidateVehicleIds : [row.vehicleId].filter(Boolean),
    dailySource: true, review_reason: row.reason === 'The vehicle has no unique provider assignment for this date.' ? null : row.reason || null, created_at: row.sourceUpdatedAt,
    sourceEvidence: row.sourceEvidence?.[0]?.retainedFrom ? row.sourceEvidence[0] : { original: row.sourceEvidence, retainedFrom: row.retainedFrom },
  })) : [];
  return { ...raw, tolls: [...(raw.tolls || []), ...retained], tollCoverage: {
    status: incomplete ? 'partial' : 'available', from: snapshot.period.from, to: snapshot.period.to,
    currentFrom: first || null, retainedCount: retained.length,
    ...(incomplete ? { reason: first ? `SunPass history on the current source starts ${first}. Earlier imported vehicle tolls are retained; the selected period is incomplete.`
      : 'SunPass history is unavailable on the current source. Earlier imported vehicle tolls are retained; the selected period is incomplete.' } : {}),
  } };
}
