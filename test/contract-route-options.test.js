import test from 'node:test';
import assert from 'node:assert/strict';
import { openContractRouteCount, buildContractRouteOptions, selectedContractRoutes } from '../domain/contract-route-options.js';
import { createWarehouseSource } from '../db/source-warehouse.js';

const assignment = patch => ({ assignmentId: 'cut', route: '309', routeType: 'standard', routeActive: true,
  status: 'unassigned', providerId: null, operatorId: null, daysOfWeek: ['MON', 'TUE', 'WED'], startTime: '06:00', endTime: '18:00', ...patch });
const raw = assignments => ({ division: { type: 'standard', timezone: 'America/Chicago' },
  revision: { _id: 'revision', recordedAt: '2026-12-07T12:00:00Z', assignments } });
const fail = (message, status) => { throw Object.assign(new Error(message), { status }); };

test('Division Needs uses open weekdays, exact overrides and the division time zone', () => {
  const result = buildContractRouteOptions(raw([assignment({
    weekdayTimes: [{ day: 'TUE', startTime: '07:00', endTime: '17:00' }],
    weekdayOverrides: [{ day: 'WED', fields: ['provider'], providerId: 'assigned' }],
  }), assignment({ assignmentId: 'off', status: 'off' }), assignment({ assignmentId: 'assigned', operatorId: 'operator' }),
  assignment({ assignmentId: 'inactive', routeActive: false }), assignment({ assignmentId: 'standby', routeType: 'standby' }),
  assignment({ assignmentId: 'night', route: '310', daysOfWeek: ['FRI'], startTime: '22:00', endTime: '06:00' })]));
  assert.equal(openContractRouteCount(result),2, 'split weekdays count once per route');
  assert.equal(openContractRouteCount(buildContractRouteOptions(raw([assignment({endTime:''})]))),0);
  assert.equal(openContractRouteCount(buildContractRouteOptions(raw([]))),0);
  assert.equal(openContractRouteCount(buildContractRouteOptions({division:raw([]).division})),null);
  assert.equal(openContractRouteCount(null),null);
  assert.equal(result.timezone, 'America/Chicago');
  assert.deepEqual(result.routes.map(row => [row.route, row.days, row.weeklyHours]), [['309', ['MON'], 12], ['309', ['TUE'], 10], ['310', ['FRI'], 8]]);
  const selected = selectedContractRoutes(result, result.routes.map(row => row.id), fail);
  assert.equal(selected.weeklyHours, 30); assert.equal(selected.timezone, 'America/Chicago');
  assert.equal(selected.routes[2].end, '06:00');
  const closed = buildContractRouteOptions(raw([assignment({ providerId: 'new-provider' })]));
  assert.throws(() => selectedContractRoutes(closed, [result.routes[0].id], fail), error => error.status === 409);
});

test('LYNX counts open routes independently of the contracted-hours picker', () => {
  const data = raw([assignment({}), assignment({assignmentId:'assigned',route:'310',operatorId:'operator'}),
    assignment({assignmentId:'standby',route:'STBY-1',routeType:'standby'})]);
  data.division.code = 'DIV_6';
  const options = buildContractRouteOptions(data);
  assert.equal(options.applicable,false);
  assert.equal(openContractRouteCount(options),1);
  data.revision.assignments = [];
  assert.equal(openContractRouteCount(buildContractRouteOptions(data)),0);
});

test('overrides can open selected weekdays; duplicate, overlapping, invalid and foreign selections stay excluded', () => {
  const result = buildContractRouteOptions(raw([assignment({ providerId: 'existing', operatorId: 'operator', status: 'active',
    weekdayOverrides: [{ day: 'TUE', fields: ['provider', 'operator', 'status', 'startTime'], providerId: null, operatorId: null, status: 'unassigned', startTime: '08:00' }] }),
  assignment({ assignmentId: 'overlap', daysOfWeek: ['TUE'], startTime: '10:00', endTime: '16:00' }),
  assignment({ assignmentId: 'invalid', route: '311', startTime: '' })]));
  assert.deepEqual(result.routes[0].days, ['TUE']); assert.equal(result.routes[0].start, '08:00');
  assert.equal(result.routes[2].weeklyHours, null);
  assert.throws(() => selectedContractRoutes(result, [], fail), /Select 1/);
  assert.throws(() => selectedContractRoutes(result, [result.routes[0].id, result.routes[0].id], fail), /Select 1/);
  assert.throws(() => selectedContractRoutes(result, ['other-division'], fail), /no longer open/);
  assert.throws(() => selectedContractRoutes(result, result.routes.slice(0, 2).map(row => row.id), fail), /overlap/);
  assert.throws(() => selectedContractRoutes(result, [result.routes[2].id], fail), /incomplete/);
  assert.throws(() => selectedContractRoutes({ ...result, timezone: '' }, [result.routes[0].id], fail), /time zone/);
  const changed = buildContractRouteOptions(raw([assignment({ startTime: '07:00' })]));
  assert.throws(() => selectedContractRoutes(changed, [result.routes[0].id], fail), /changed/);
});

test('overnight duplicate coverage across the week boundary cannot inflate core hours', () => {
  const result = buildContractRouteOptions(raw([assignment({ daysOfWeek: ['SUN'], startTime: '22:00', endTime: '06:00' }),
    assignment({ assignmentId: 'next', daysOfWeek: ['MON'], startTime: '04:00', endTime: '08:00' })]));
  assert.throws(() => selectedContractRoutes(result, result.routes.map(row => row.id), fail), /overlap/);
  assert.equal(buildContractRouteOptions({ division: { type: 'uber', timezone: 'America/Chicago' } }).applicable, false);
});

test('route facade reads only the latest projected division snapshot and refreshes through project sync', async () => {
  const calls = [], seen = [], divisionId = '000000000000000000000013'; let fresh = 0;
  const source = createWarehouseSource({ uri: 'fixture', databaseName: 'fixture',
    sourceSync: { reader: (name, load) => async query => { seen.push(name); return load(query); }, fresh: async action => { fresh++; return action(); } },
    createClient: () => ({ db: () => ({ collection: name => ({ find: (filter, options) => ({ limit: limit => ({ toArray: async () => {
      calls.push({ name, filter, options, limit }); return name === 'divisions' ? [{ _id: divisionId, type: 'standard', timezone: 'America/Chicago' }] : [{ _id: 'latest', assignments: [] }];
    } }) }) }) }), close: async () => {} }),
  });
  const result = await source.loadContractRoutes(divisionId, true);
  assert.equal(result.revision._id, 'latest'); assert.equal(fresh, 1);
  assert.equal(calls.length, 2); assert.equal(seen.length, 2);
  const query = calls[1]; assert.equal(String(query.filter.division), divisionId); assert.equal(query.filter.ownershipVersion, 1);
  assert.equal(query.limit, 1); assert.deepEqual(query.options.sort, { sequence: -1 });
  assert.equal(query.options.projection['assignments.weekdayOverrides.operatorId'], 1);
  assert.equal(query.options.projection['assignments.route'], 1);
  assert.equal(query.options.projection.changes, undefined);
  await source.close();
});
