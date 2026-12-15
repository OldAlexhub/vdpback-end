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
    table('samsara', 'brz_tolls_samsara_trip_history'), table('sunpass', 'unreviewed;DROP TABLE x')] }];
  const report = await auditTollImports(pool, { Date: 'date', VarChar: () => 'varchar' }, catalog, {
    period: { from: '2026-11-16', to: '2026-11-29' }, vehiclePlates: ['ABC-123'], vehicleCodes: ['4588'], vehicleTags: ['987654'], vehicleVins: ['VIN-TEST'],
  });
  assert.equal(report.reports.length, 3);
  assert.equal(report.reports.filter(row => row.family === 'FasTrak').length, 2);
  assert.ok(queries.some(text => text.includes('fastrat_tolls_daily_fastrak')));
  assert.ok(queries.some(text => text.includes("'-TX'")));
  assert.ok(queries.every(text => !text.includes('DROP') && !text.includes('ABC123')));
  assert.ok(bindings.some(row => row.value === 'ABC123'));
  assert.equal(report.telemetry[0].containsTollAmounts, false);
});
