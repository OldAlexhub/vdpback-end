import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createFuelPriceSource, parseEiaHistory } from '../db/source-fuel-prices.js';
import { fuelSettings, fuelWeek, priceMills, validateFuel } from '../domain/fuel-rules.js';
import { calculateFuel, mileageFuelCents } from '../domain/fuel-calculation.js';
import { calculateStatement } from '../domain/statement-calculation.js';
import { buildStatement, providerStatementData, statementTerms } from '../domain/provider-statements.js';
import { openProjectDatabase } from '../db/project-database.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { createApp } from '../app.js';

const benchmark = 'EMM_EPMR_PTE_SCA_DPG';
const html = (price = '5.387', title = 'California') => `<title>Weekly ${title} Regular All Formulations Retail Gasoline Prices  (Dollars per Gallon)</title><table><tr><td class='B6'>&nbsp;2026-Nov</td>${[['11/02','5.100'],['11/09','5.200'],['11/16',price],['11/23','4.600'],['11/30','4.599']].map(([date, value]) => `<td>${date}&nbsp;</td><td>${value}&nbsp;</td>`).join('')}</tr></table>`;
const division = { id: '000000000000000000000005', code: 'DIV_5', name: 'Division 5', serviceType: 'standard' };
const now = new Date('2026-12-04T17:00:00Z');
const providerId = '00000000000000000000000a', operatorId = 'operator';
const settings = { ...fuelSettings({ id: 'div5-final' }), benchmark };
const fact = (patch = {}) => ({ id: 'f', date: '2026-11-16', operatorId, providerId, vehicleId: 'vehicle', completedTrips: 100, ...patch });
const terms = (fuel = settings) => [{ from: '2026-11-16', through: '2026-11-29', schedule: { id: 'test', revisionId: 'r1', tuiMode: 'non_tui', rules: { model: 'trip' }, rates: [{ role: 'core', label: 'Core', unit: 'trip', amountCents: 2200 }, { role: 'fuel', label: 'Fuel', unit: 'completed trip', amountCents: 125 }], fuel } }];
const feed = (value = '5.387', week = '2026-11-16') => ({ seriesId: benchmark, status: 'available', observations: [{ week, price: value, priceMills: priceMills(value) }], url: 'https://www.eia.gov/', label: 'California regular gasoline', currency: 'USD', unit: 'gallon', method: 'Monday observation for the service week' });
function calc(facts = [fact()], patch = {}) {
  const gaps = [];
  const result = calculateFuel({ facts, terms: terms(), prices: [feed()], adjustments: [], financialAvailable: true, gap: (...args) => gaps.push(args), ...patch });
  return { ...result, gaps };
}

test('EIA parser validates series, unit, dates, precision and conflicting values', () => {
  assert.equal(parseEiaHistory(html(), benchmark)[2].priceMills, 5387);
  for (const text of [html('abc'), html('5.387', 'Florida'), html().replace('Dollars per Gallon', 'Cents per Gallon'), html().replace('11/16', '11/17'), html().replace('<td>11/16', '<td>11/09')]) assert.throws(() => parseEiaHistory(text, benchmark));
  assert.equal(priceMills('3.250'), 3250); assert.equal(priceMills('3.2501'), null);
  assert.equal(fuelWeek('2027-01-03'), '2026-12-28');
});

test('public fuel feed shares in-flight requests, caches six hours and retries outages without stale prices', async () => {
  let calls = 0, clock = 0, fail = false;
  const source = createFuelPriceSource({ clock: () => clock, fetchImpl: async (url, options) => {
    calls++; assert.match(url, /^https:\/\/www.eia.gov\/dnav\/pet\/hist\/LeafHandler/); assert.equal(options.redirect, 'error');
    if (fail) throw new Error('network');
    return { ok: true, text: async () => html() };
  } });
  const [a, b] = await Promise.all([source.load(benchmark, '2026-11-17', '2026-11-29'), source.load(benchmark, '2026-11-16', '2026-11-22')]);
  assert.equal(calls, 1); assert.equal(a.observations.length, 2); assert.equal(b.observations.length, 1);
  a.observations.length = 0;
  assert.equal((await source.load(benchmark, '2026-11-16', '2026-11-22')).observations.length, 1);
  clock += 6 * 3600000; fail = true;
  assert.equal((await source.load(benchmark, '2026-11-16', '2026-11-22')).status, 'unavailable');
  await source.load(benchmark, '2026-11-16', '2026-11-22'); assert.equal(calls, 2);
  clock += 300000; fail = false;
  assert.equal((await source.load(benchmark, '2026-11-16', '2026-11-22')).status, 'available');
  await assert.rejects(source.load('https://other.example', '2026-11-16', '2026-11-22'));
  assert.equal(calls, 3);
});

test('Orlando remains unconfigured and rules reject unsupported inputs', () => {
  assert.equal(fuelSettings({ id: 'div6-sbp' }).benchmark, '');
  const fail = (message) => { throw new Error(message); };
  for (const patch of [{ benchmark: 'Orlando' }, { threshold: '-1' }, { threshold: '' }, { mpg: { ...settings.mpg, sedan: 0 } }, { comparison: 'unknown' }]) assert.throws(() => validateFuel({ ...settings, ...patch }, [], fail));
  assert.deepEqual(validateFuel(settings, [], fail), settings);
  assert.throws(() => validateFuel({ ...settings, mode: 'trip' }, [], fail), /priced/);
});

test('mileage formula preserves price thousandths and rounds duty amounts in cents', () => {
  assert.equal(mileageFuelCents(190, 19, 787), 787); // ten gallons, $0.787 excess
  assert.equal(mileageFuelCents(100, 17, 787), 463);
  assert.equal(mileageFuelCents(null, 19, 787), null);
  const result = calc([fact({ fuelMileage: { verified: true, id: 'logged-duty', miles: 190, vehicleClass: 'sedan' } })]);
  assert.equal(result.amountCents, 787); assert.equal(result.missingRecords, 0);
  assert.equal(result.rows[0].price, '5.387'); assert.equal(result.rows[0].revisionId, 'r1');
});

test('missing mileage, vehicle class and repeated evidence cannot generate reimbursement', () => {
  const result = calc(); assert.equal(result.amountCents, null); assert.equal(result.gaps[0][0], 'fuel_mileage');
  const evidence = { verified: true, id: 'logged-duty', miles: 190, vehicleClass: 'sedan' };
  const repeated = calc([fact({ fuelMileage: evidence }), fact({ id: 'second', fuelMileage: evidence })]);
  assert.equal(repeated.amountCents, 787); assert.equal(repeated.missingRecords, 1);
  assert.equal(calc([fact({ fuelMileage: { ...evidence, vehicleClass: 'unknown' } })]).amountCents, null);
});

test('below or at mileage baseline is zero; an unavailable exact week is never zero or carried forward', () => {
  for (const price of ['4.600', '4.599']) assert.equal(calc(undefined, { prices: [feed(price)] }).amountCents, 0);
  const result = calc(undefined, { prices: [feed('5.387', '2026-11-09')] });
  assert.equal(result.amountCents, null); assert.equal(result.gaps[0][0], 'fuel_price');
});

test('per-trip threshold includes equality only for at-least rules and follows dated version changes', () => {
  const fuel = { ...settings, mode: 'trip', threshold: '3.250', comparison: 'gte' };
  assert.equal(calc(undefined, { terms: terms(fuel), prices: [feed('3.250')] }).amountCents, 12500);
  assert.equal(calc(undefined, { terms: terms({ ...fuel, comparison: 'gt' }), prices: [feed('3.250')] }).amountCents, 0);
  const segments = terms(fuel); segments[0].through = '2026-11-17';
  segments.push({ ...terms({ ...fuel, threshold: '6.000' })[0], from: '2026-11-18', schedule: { ...terms({ ...fuel, threshold: '6.000' })[0].schedule, revisionId: 'r2' } });
  const result = calc([fact(), fact({ date: '2026-11-18' })], { terms: segments });
  assert.equal(result.amountCents, 12500); assert.deepEqual(result.rows.map((row) => row.revisionId), ['r1', 'r2']);
});

test('reported reimbursement credits and financial outages block an additional calculated credit', () => {
  const trip = terms({ ...settings, mode: 'trip' });
  const adjustment = { operatorId, treatment: 'credit', type: 'Fuel reimbursement', amountCents: 500 };
  assert.equal(calc(undefined, { terms: trip, adjustments: [adjustment] }).amountCents, null);
  assert.equal(calc(undefined, { terms: trip, financialAvailable: false }).amountCents, null);
  assert.equal(calc(undefined, { terms: trip, adjustments: [{ ...adjustment, operatorId: 'other' }] }).amountCents, 12500);
});

test('statement includes calculated fuel once and pins source evidence in its content hash', () => {
  const facts = [fact({ otp: { numerator: 0, denominator: 0 }, revenueHours: 8, serviceHours: 8 })];
  const snapshot = { division: { type: 'standard' }, period: { from: '2026-11-16', to: '2026-11-29' }, providers: [{ id: providerId, name: 'Provider' }], operators: [{ id: operatorId, name: 'Operator' }], facts, events: [] };
  const data = providerStatementData(snapshot, providerId, { status: 'available', operators: [{ operatorId, identityLinked: true, review: {}, rows: [] }] });
  const selected = terms({ ...settings, mode: 'trip' });
  const calculated = calculateStatement(data, snapshot, {}, selected, [feed()]);
  assert.equal(calculated.calculation.knownSubtotalCents, 232500);
  const statement = buildStatement({ division, cycle: { id: 'cycle' }, terms: selected, data: calculated });
  assert.equal(statement.calculation.fuel.rows[0].price, '5.387');
  assert.equal(buildStatement({ division, cycle: { id: 'cycle' }, terms: selected, data: calculated }).contentHash, statement.contentHash);
  const revised = calculateStatement(data, snapshot, {}, selected, [feed('5.388')]);
  assert.notEqual(buildStatement({ division, cycle: { id: 'cycle' }, terms: selected, data: revised }).contentHash, statement.contentHash);
});

test('approved Division 5 benchmark appends once, preserves history and persists through reload', async (t) => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'compass-fuel-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory });
  const library = await database.getCalculationLibrary();
  const old = statementTerms(library, [], division, { startDate: '2026-11-16', endDate: '2026-11-29' }, 'div5-final');
  const saved = await database.saveStatement({ contentHash: 'unchanged', division, provider: { id: providerId }, cycle: { id: 'past' }, terms: old }, { id: 'staff', username: 'Staff' }, now);
  await Promise.all([database.initializeFuelBenchmark(division, now), database.initializeFuelBenchmark(division, now)]);
  const revisions = await database.getCalculationRevisions(); assert.equal(revisions.length, 2);
  assert.deepEqual(statementTerms(library, revisions, division, { startDate: '2026-11-16', endDate: '2026-11-29' }, 'div5-final'), old);
  const view = calculationEngineView(library, division, { revisions, on: '2026-12-04' });
  assert.ok(view.schedules.every((row) => row.fuel.benchmark === benchmark));
  const reload = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory });
  assert.deepEqual(await reload.getStatement(division.id, saved.id), saved);
  await reload.initializeFuelBenchmark(division, new Date('2026-12-05T17:00:00Z'));
  assert.equal((await reload.getCalculationRevisions()).length, 2);
});

test('fuel price endpoint requires staff, validates dates, restricts series and checks division access', async (t) => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'compass-fuel-api-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const database = await openProjectDatabase({ uri: 'demo://compass-finance', dataDirectory });
  await database.seedStaff({ username: 'teststaff', password: 'test-password' });
  let calls = 0;
  const server = createApp({ database, sessionSecret: 'test-secret-with-at-least-32-characters', divisionDirectory: { listDivisions: async () => [division] }, fuelPrices: { load: async () => { calls++; return feed(); } }, now: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = `/api/staff/divisions/${division.id}/calculation-engine/fuel-prices?benchmark=${benchmark}&from=2026-11-16&to=2026-11-29`;
  assert.equal((await fetch(base + route)).status, 401);
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'teststaff', password: 'test-password', role: 'staff' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(base + route, { headers })).status, 200);
  for (const url of [route.replace(benchmark, 'bad'), route.replace('2026-11-16', '2026-02-30'), route.replace('2026-11-29', '2028-01-01')]) assert.equal((await fetch(base + url, { headers })).status, 400);
  assert.equal((await fetch(base + route.replace(division.id, '000000000000000000000099'), { headers })).status, 404);
  assert.equal(calls, 1);
});
