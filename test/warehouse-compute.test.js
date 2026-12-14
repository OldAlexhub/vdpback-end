import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createWarehouseCompute } from '../domain/warehouse-compute.js';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { payeeDirectory } from '../domain/payees.js';
import { providerStatementData } from '../domain/provider-statements.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { initialCalculationLibrary } from '../domain/calculation-engine.js';
import { workerMessage, readWorkerMessage } from '../domain/worker-message.js';

test('worker transport handles inputs larger than the default BSON buffer without corrupting identities', () => {
  const value = { id: new mongoose.mongo.ObjectId(), date: new Date('2026-12-14'), payload: 'x'.repeat(18 * 1024 * 1024) };
  const encoded = workerMessage(value), decoded = readWorkerMessage(encoded);
  assert.equal(decoded.payload.length, value.payload.length);
  assert.equal(decoded.id.toHexString(), value.id.toHexString());
  assert.equal(decoded.date.toISOString(), value.date.toISOString());
  const moved = structuredClone(encoded, { transfer: [encoded.buffer] });
  assert.equal(encoded.byteLength, 0); assert.equal(readWorkerMessage(moved).payload.length, value.payload.length);
});

test('worker calculations preserve BSON identities, alias resolution, totals and gaps', async t => {
  const compute = createWarehouseCompute(); t.after(() => compute.close());
  const id = number => new mongoose.mongo.ObjectId(number.toString(16).padStart(24, '0'));
  const period = { from: '2026-11-16', to: '2026-11-29' };
  const raw = { division: { _id: id(1), code: 'DIV_13', type: 'standard', timezone: 'America/Chicago' },
    operators: [{ _id: id(2), name: 'Operator', division: id(1), provider: id(3) }, { _id: id(4), mergedInto: id(2), division: id(1) }],
    providers: [{ _id: id(3), name: 'Provider' }], vehicles: [], entries: [], uberDays: [], issues: [], routes: [] };
  const direct = payeeDirectory(buildWarehouseSnapshot(raw, period));
  const threaded = await compute.compute('snapshot', { raw, period });
  assert.equal(threaded.division._id.toHexString(), id(1).toHexString());
  assert.equal(threaded.resolveOperator(id(4)), direct.resolveOperator(id(4)));
  assert.deepEqual(threaded.providers, direct.providers); assert.deepEqual(threaded.payees, direct.payees);
  const data = providerStatementData(threaded, String(id(3)), { status: 'available', operators: [] });
  const args = [data, threaded, null, []];
  assert.deepEqual(await compute.compute('statement', args), JSON.parse(JSON.stringify(calculateStatement(...args))));
  const snapshot = { division: { type: 'standard', timezone: 'America/Chicago' }, period,
    providers: [{ id: 'provider', name: 'Provider' }], operators: [{ id: 'operator', name: 'Operator', providerId: 'provider' }], events: [],
    facts: [{ id: 'fact', date: period.from, operatorId: 'operator', providerId: 'provider', source: 'pivit', dutyId: 'duty', completedTrips: 2, revenueHours: 8, serviceHours: 9, otp: { numerator: 2, denominator: 2 } }] };
  const terms = [{ from: period.from, through: period.to, schedule: { ...initialCalculationLibrary().schedules.find(row => row.id === 'div3-provider'), revisionId: 'fixture' } }];
  const financial = { status: 'available', operators: [{ operatorId: 'operator', identityLinked: true, review: {}, rows: [{ id: 'bonus', date: period.from, amountCents: 1000, treatment: 'credit', category: 'bonuses' }] }] };
  const paidArgs = [providerStatementData(snapshot, 'provider', financial), snapshot, null, terms];
  const paid = await compute.compute('statement', paidArgs);
  assert.deepEqual(paid, JSON.parse(JSON.stringify(calculateStatement(...paidArgs))));
  assert.equal(paid.calculation.knownSubtotalCents, 22760);
  await assert.rejects(compute.compute('unknown', {}), /calculation failed/);
});
