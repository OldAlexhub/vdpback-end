// Sustained running-service verification with fake source/project adapters only.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createSourceSync } from '../domain/source-sync.js';
import { createWarehouseCompute } from '../domain/warehouse-compute.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
const feeds = new Map(), records = new Map(); let status = null, loads = 0, calculations = 0;
const store = { getFeed: async id => feeds.get(id), listFeeds: async () => [...feeds.values()],
  async *iterateRecords(ids) { for (const id of new Set(ids)) yield records.get(id); },
  status: async () => status, saveStatus: async value => { status = value; }, failure: async () => {},
  publish: async (feed, packed, previous) => {
    let inserted = 0;
    for (const row of packed.records) if (!records.has(row._id)) { records.set(row._id, row); inserted++; }
    feeds.set(feed._id, { ...feed, shape: packed.shape, hash: packed.hash });
    return { inserted, changed: previous?.hash !== packed.hash };
  } };
const period = { from: '2026-10-01', to: '2026-12-14' }, id = n => n.toString(16).padStart(24, '0');
const worker = createWarehouseCompute();
const source = { loadSnapshot: async division => {
  loads++;
  const providers = Array.from({ length: 54 }, (_, i) => ({ _id: id(10000 + i), name: `Provider ${i}` }));
  const operators = Array.from({ length: 540 }, (_, i) => ({ _id: id(i + 1), division, provider: providers[i % 54]._id, name: `Driver ${i}` }));
  return { division: { _id: division, type: 'standard', code: 'DIV_13' }, providers, operators, vehicles: [], routes: [], issues: [], uberDays: [], entries: [],
    compassPerformance: Array.from({ length: 1200 }, (_, i) => ({ id: id(1000 + i), componentKey: 'duty', divisionId: division,
      date: new Date(Date.UTC(2026, 9, 1 + i % 60)).toISOString().slice(0, 10), source: 'pivit',
      operatorId: operators[i % 540]._id, providerId: providers[i % 54]._id, trips: 10, serviceHours: 8, revenueHours: 8,
      otpOnTimeCount: 9, otpEligibleCount: 10, metrics: {}, hasTripData: true, dutyWindows: [] })) };
} };
let sync = createSourceSync({ store });
const compute = (...args) => { calculations++; return worker.compute(...args); };
let warehouse = createWarehouseService({ source, sourceSync: sync, compute, cacheMs: Infinity });
let peak = process.memoryUsage().rss, peakHeap = 0;
const sample = setInterval(() => { const usage = process.memoryUsage(); peak = Math.max(peak, usage.rss); peakHeap = Math.max(peakHeap, usage.heapUsed); }, 20);
try {
  for (let division = 1; division <= 12; division++) await warehouse.directory(id(100 + division), period);
  await sync.close(); warehouse = null; global.gc?.();
  sync = createSourceSync({ store }); warehouse = createWarehouseService({ source, sourceSync: sync, compute, cacheMs: Infinity });
  const started = performance.now(), latencies = []; let rounds = 0;
  while (performance.now() - started < 65000) {
    const before = performance.now(), result = await warehouse.directory(id(101 + rounds % 12), period);
    latencies.push(performance.now() - before);
    assert.equal(result.providers.reduce((sum, row) => sum + row.summary.completedTrips, 0), 12000);
    assert.equal(result.providers[0].summary.otpPct, .9); rounds++;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(calculations, 12); assert.equal(loads, 12);
  latencies.sort((a, b) => a - b);
  console.log(JSON.stringify({ seconds: 65, savedReportReads: rounds, initialCalculations: calculations, sourceLoads: loads,
    medianMs: Math.round(latencies[Math.floor(latencies.length / 2)]), p95Ms: Math.round(latencies[Math.floor(latencies.length * .95)]),
    peakRssMiB: Math.round(peak / 1048576), peakHeapMiB: Math.round(peakHeap / 1048576) }));
  assert.ok(peak < 400 * 1048576, 'Fixture exceeded the reporting memory budget');
} finally { clearInterval(sample); await sync.close(); await worker.close(); }
