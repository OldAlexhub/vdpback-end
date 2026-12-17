import test from 'node:test';
import assert from 'node:assert/strict';
import { auditTollImports } from '../db/source-toll-audit.js';

test('toll discovery checks raw FasTrak imports across both schemas using exact parameterized vehicle identifiers', async () => {
  const queries = [], bindings = [];
  const pool = { request() { return { input(name, type, value) { bindings.push({ name, value }); }, async query(text) {
    queries.push(text); assert.match(text.trim(), /^SELECT/); assert.ok(!/\bbalance\b|start_location|end_location/i.test(text));
    if (text.includes('transponder_number')) return { recordset: [{ transponder_number: '0012345' }] };
    return { recordset: [] };
  } }; } };
  const table = (TABLE_SCHEMA, TABLE_NAME) => ({ TABLE_SCHEMA, TABLE_NAME });
  const catalog = [{ catalog: 'DWH_LH.INFORMATION_SCHEMA.COLUMNS', rows: [table('sunpass', 'bronze_sunpass_transponder'), table('sunpass', 'bronze_sunpass_transactions'),
    table('fastrak', 'bronze_fastrak_transactions'), table('sunpass', 'fastrat_tolls_daily_fastrak_transactions_transaction_csv_report_11_30_2026'),
    table('sunpass', 'fastrat_tolls_daily_fastrak_transactions_transaction_csv_report_10_31_2026_to_11_29_2026'),
    table('samsara', 'brz_tolls_samsara_trip_history'), table('sunpass', 'unreviewed;DROP TABLE x')] }];
  const report = await auditTollImports(pool, { Date: 'date', VarChar: () => 'varchar' }, catalog, {
    period: { from: '2026-11-16', to: '2026-11-29' }, vehiclePlates: ['ABC-123'], vehicleCodes: ['4588'], vehicleTags: ['987654'], vehicleVins: ['VIN-TEST'],
  });
  assert.equal(report.reports.length, 4);
  assert.equal(report.reports.filter(row => row.family === 'FasTrak').length, 3);
  assert.ok(queries.some(text => text.includes('10_31_2026_to_11_29_2026')));
  assert.ok(queries.some(text => text.includes('GROUP BY vin') && text.includes('BETWEEN @from AND @to')));
  assert.ok(queries.every(text => !/\bdriver\b|VIN-TEST/i.test(text)));
  assert.ok(queries.some(text => text.includes('fastrat_tolls_daily_fastrak')));
  assert.ok(queries.some(text => text.includes("'-TX'")));
  assert.ok(queries.every(text => !text.includes('DROP') && !text.includes('ABC123')));
  assert.ok(bindings.some(row => row.value === 'ABC123'));
  assert.equal(report.telemetry[0].containsTollAmounts, false);
  assert.equal(report.postingCoverage, undefined);
});

test('posting coverage counts late reports separately from the matched toll ledger', async () => {
  const queries = [];
  const daily = { date: '2026-11-24', imported: '2026-12-16', transactions: 12, late: 3, max_delay: 5 };
  const pool = { request: () => ({ input() {}, async query(text) {
    queries.push(text);
    return { recordset: text.includes('max_delay') ? [daily] : [] };
  } }) };
  const catalogs = [{ catalog: 'DWH_LH.INFORMATION_SCHEMA.COLUMNS',
    rows: [{ TABLE_SCHEMA: 'sunpass', TABLE_NAME: 'bronze_sunpass_transactions' }] }];
  const report = await auditTollImports(pool, { Date: 'date' }, catalogs, {
    period: { from: '2026-11-16', to: '2026-11-29' }, vehiclePlates: [], vehicleCodes: [], checkPostingCoverage: true,
  });
  assert.deepEqual(report.postingCoverage, [daily]);
  assert.deepEqual(report.reports[0].rows, []);
  const coverage = queries.find(text => text.includes('max_delay'));
  assert.match(coverage, /PARTITION BY transaction_number ORDER BY ingested_at DESC,master_loaded_at DESC/);
  assert.match(coverage, /latest_rank=1 AND \[day\] BETWEEN DATEADD\(day,-7,@from\) AND DATEADD\(day,7,@to\)/);
  assert.doesNotMatch(coverage, /balance|driver|plate|plaza|amount/i);
});
