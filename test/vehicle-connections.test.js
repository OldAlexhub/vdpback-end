import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { createWarehouseService } from '../domain/warehouse-service.js';
const period = { from: '2026-09-28', to: '2026-12-03' };
function fixture() { return {
  division: { _id: 'division', type: 'uber', code: 'DIV_2' }, entries: [], issues: [], routes: [],
  operators: [{ _id: 'operator', name: 'Driver', division: 'division', provider: 'new-provider' }],
  providers: [{ _id: 'old-provider', name: 'Earlier Provider' }, { _id: 'new-provider', name: 'Current Provider' }],
  vehicles: [{ _id: 'vehicle', division: 'division', code: 'Vehicle 1', uberVehicleUuid: 'uuid-vehicle', provider: null }, { _id: 'vehicle-2', division: 'division', code: 'Vehicle 2', uberVehicleUuid: 'uuid-vehicle-2', provider: null }],
  uberDays: [{ _id: 'day', division: 'division', location: 'fleet', serviceDate: '2026-10-06', driverUuid: 'uuid-driver', operator: 'operator', provider: 'old-provider', metrics: { completedTrips: 17 }, evidence: { vehicles: [{ vehicleUuid: 'uuid-vehicle' }, { vehicleUuid: 'uuid-vehicle-2' }] } }],
}; }

test('reported Uber vehicles connect automatically through operators to the historical provider without duplicating trips', () => {
  const raw = fixture(), snapshot = buildWarehouseSnapshot(raw, period);
  assert.equal(snapshot.vehicles[0].providerId, 'old-provider');
  assert.equal(snapshot.vehicles[0].connections[0].operatorId, 'operator');
  assert.equal(snapshot.vehicles[0].connections[0].providerBasis, 'reported');
  assert.equal(snapshot.providers.find((row) => row.id === 'old-provider').vehicleCount, 2);
  assert.equal(snapshot.providers.find((row) => row.id === 'old-provider').summary.completedTrips, 17);
  assert.equal(raw.vehicles[0].provider, null);
});

test('shared vehicle history retains both providers; missing historical provider uses a clearly labelled current operator connection', () => {
  const raw = fixture();
  raw.uberDays.push({ ...raw.uberDays[0], _id: 'later-day', serviceDate: '2026-11-02', provider: 'new-provider' });
  let vehicle = buildWarehouseSnapshot(raw, period).vehicles[0];
  assert.equal(vehicle.providerId, null);
  assert.equal(vehicle.providerName, '2 reported providers');
  assert.equal(vehicle.connections.length, 2);
  assert.equal(vehicle.connections[0].lastReported, '2026-11-02');
  assert.deepEqual(new Set(vehicle.providerIds), new Set(['old-provider', 'new-provider']));
  raw.uberDays = [{ ...raw.uberDays[0], provider: null }];
  vehicle = buildWarehouseSnapshot(raw, period).vehicles[0];
  assert.equal(vehicle.providerId, 'new-provider');
  assert.equal(vehicle.connections[0].providerBasis, 'current_operator');
});

test('new reported connections appear automatically when the warehouse cache refreshes', async () => {
  const raw = fixture(); let clock = 0;
  const service = createWarehouseService({ source: { async loadSnapshot() { return structuredClone(raw); } }, clock: () => clock });
  const first = await service.directory('division', period);
  assert.equal(first.vehicles[0].connections.length, 1);
  raw.uberDays.push({ ...raw.uberDays[0], _id: 'new-day', serviceDate: '2026-12-01', provider: 'new-provider' });
  clock = 31000;
  const next = await service.directory('division', { from: '2026-12-01', to: '2026-12-03' }, period);
  assert.equal(next.vehicles[0].connections.length, 2);
  assert.equal(next.vehicles[0].hasTripData, true);
});
