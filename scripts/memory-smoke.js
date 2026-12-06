// Fake operations only: load the production module graph without connecting
// to any database, starting the API, or reading environment credentials.
import '../app.js';
import '../db/project-database.js';
import '../db/source-orion-finance.js';
import '../db/source-orion-contracts.js';
import { createWarehouseCompute } from '../domain/warehouse-compute.js';
import { createWarehouseService } from '../domain/warehouse-service.js';

const period = { from: '2026-10-01', to: '2026-12-06' }, id = n => n.toString(16).padStart(24, '0');
const compute = createWarehouseCompute({ jobsPerWorker: 10 });
const source = { async loadSnapshot(division) {
  const operators = Array.from({ length: 20 }, (_, i) => ({ _id: id(i + 1), division, provider: id(90), name: `Operator ${i}` }));
  return { division: { _id: division, type: 'standard', code: 'DIV_13' }, operators, providers: [{ _id: id(90), name: 'Fixture Transit' }], vehicles: [], routes: [], issues: [], uberDays: [],
    entries: Array.from({ length: 1200 }, (_, i) => ({ _id: id(1000 + i), division, date: new Date(Date.UTC(2026, 9, 1 + i % 60)).toISOString().slice(0, 10), source: 'pivit',
      components: [{ sourceRecordKey: `record-${i}`, matchedOperator: id(1 + i % 20), matchedProvider: id(90), completedTrips: 10, otpPct: 99,
        assignment: { operator: id(1 + i % 20), provider: id(90), startTime: '08:00', endTime: '16:00' }, actualOperations: { actualRevenueHours: 8, actualServiceHours: 8 } }] })) };
} };
const warehouse = createWarehouseService({ source, compute: compute.compute, cacheMs: 3600000 });
let peak = process.memoryUsage().rss;
const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
try {
  for (let round = 0; round < 3; round++) for (let division = 1; division <= 12; division++) {
    const result = await warehouse.directory(id(100 + division), period);
    if (result.operators.length !== 20 || result.providers[0].summary.completedTrips !== 12000) throw new Error('Reporting parity failed.');
  }
  console.log(JSON.stringify({ histories: 36, rowsProcessed: 43200, peakRssMiB: Math.round(peak / 1024 / 1024) }));
  if (peak > 400 * 1024 * 1024) throw new Error('Memory regression: fixture workload exceeded 400 MiB.');
} finally { clearInterval(sample); await compute.close(); }
