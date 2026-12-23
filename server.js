import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { openProjectDatabase } from './db/project-database.js';
import { createApp } from './app.js';
import { createDivisionDirectory } from './db/source-divisions.js';
import { createWarehouseSource } from './db/source-warehouse.js';
import { createSqlWarehouseSource } from './db/source-warehouse-sql.js';
import { sqlSourceNamespace, sqlConfigured } from './db/source-sql.js';
import { createOrionFinanceSource } from './db/source-orion-finance.js';
import { createOrionContractsSource } from './db/source-orion-contracts.js';
import { createContractHoursService } from './domain/contract-hours.js';
import { createWarehouseService } from './domain/warehouse-service.js';
import { orlandoSource, startOrlandoCollector } from './db/orlando-fuel.js';
import { createFuelPriceSource } from './db/source-fuel-prices.js';
import { loadIntroVideoConfig } from './contracting/intro-video.js';
import { currentCalendarDate, FIRST_SCHEDULE_YEAR, LAST_SCHEDULE_YEAR } from './domain/pay-cycles.js';
import { startStatementAutomation } from './domain/statement-automation.js';
import { runtimeConfig } from './runtime-config.js';
import { createSourceSync } from './domain/source-sync.js';
import { createWarehouseCompute } from './domain/warehouse-compute.js';
import { startupStep, startBackgroundServices } from './startup.js';
import { createPivitRecollection } from './domain/pivit-recollection.js';
import { reportingPeriod } from './domain/warehouse-performance.js';
import { createCompassPerformanceSource } from './db/source-compass-performance.js';
import { WORKSPACE_DIVISION_CODES, divisionFeedFilter, scopedDivisionDirectory } from './domain/workspace-scope.js';

dotenv.config({ path: fileURLToPath(new URL('.env', import.meta.url)), quiet: true });
const resources = [];
let closing;
const closeResources = () => closing ||= (async () => { for (const resource of [...resources].reverse()) { try { await resource.close(); } catch {} } })();

async function start() {
  const runtime = runtimeConfig();
  const database = await startupStep('Finance database', () => openProjectDatabase({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE, enabledDivisionCodes: WORKSPACE_DIVISION_CODES }));
  resources.push(database);
  await startupStep('staff account', () => database.seedStaff({
    username: process.env.ADMIN_USERNAME || process.env.DEMO_STAFF_USERNAME,
    password: process.env.ADMIN_PASSWORD || process.env.DEMO_STAFF_PASSWORD,
  }));
  const currentYear = Math.max(FIRST_SCHEDULE_YEAR, Number(currentCalendarDate().slice(0, 4)));
  await startupStep('statement calendar', async () => {
    await database.getPayCycleSchedule(currentYear);
    if (currentYear < LAST_SCHEDULE_YEAR) await database.getPayCycleSchedule(currentYear + 1);
  });
  let reconcileReports = async () => {};
  const sourceSync = database.sourceSyncStore ? createSourceSync({ store: await startupStep('project sync storage', () => database.sourceSyncStore()),
    reconcileFilter: async () => divisionFeedFilter(await divisionDirectory.listDivisions()), onReconciled: () => reconcileReports() }) : null;
  const sourceDirectory = createDivisionDirectory({
    uri: process.env.MONGO_URL_READ_ONLY,
    databaseName: process.env.MONGO_READ_ONLY_DATABASE,
    divisionCodes: WORKSPACE_DIVISION_CODES,
  });
  const enabledDirectory = sourceSync ? sourceSync.wrap(`mongo-divisions-v2:${WORKSPACE_DIVISION_CODES.join(',')}`, sourceDirectory, ['listDivisions']) : sourceDirectory;
  const divisionDirectory = scopedDivisionDirectory(enabledDirectory, WORKSPACE_DIVISION_CODES);
  const rawSqlRoster = sqlConfigured(process.env) ? createSqlWarehouseSource({ env: process.env }) : null;
  const sqlRoster = rawSqlRoster && (sourceSync ? sourceSync.wrap(sqlSourceNamespace(process.env, 'sql-rosters-v1'), rawSqlRoster, ['loadRoster'], { lane: 'sql' }) : rawSqlRoster);
  const performanceSource = createCompassPerformanceSource({ sourceSync });
  const warehouseSource = createWarehouseSource({ uri: process.env.MONGO_URL_READ_ONLY, databaseName: process.env.MONGO_READ_ONLY_DATABASE, sourceSync, sqlRoster, performanceSource });
  resources.push(divisionDirectory, warehouseSource);
  const fuelPrices = { ...createFuelPriceSource(), orlando: orlandoSource(database) };
  const rawContracts = createOrionContractsSource({ env: process.env });
  const rawFinance = createOrionFinanceSource({ env: process.env });
  const orionContracts = sourceSync ? sourceSync.wrap(sqlSourceNamespace(process.env, 'orion-contracts-v1'), rawContracts, ['loadProviderRegistrations', 'loadContractHours', 'loadContractHourHistory'], { lane: 'sql' }) : rawContracts;
  const financeSource = sourceSync ? sourceSync.wrap(sqlSourceNamespace(process.env, 'orion-finance-v5'), rawFinance, ['load'], { lane: 'sql' }) : rawFinance;
  const computation = createWarehouseCompute(); resources.push(computation);
  if (sourceSync) resources.push(sourceSync);
  const warehouse = createWarehouseService({ source: warehouseSource, financeSource, identitySource: orionContracts, fuelPrices,
    retainedTolls: (divisionId, payee, period, vehicleIds) => database.getStatementTollEvidence(divisionId, payee, period, vehicleIds),
    compute: computation.compute, sourceSync, reportNamespace: sqlSourceNamespace(process.env, `reports-v2:${performanceSource?.namespace || 'warehouse'}`),
    ...(sourceSync ? { sourceVersion: sourceSync.version, isFreshRead: sourceSync.isFresh, cacheMs: Infinity } : {}) });
  const contractHours = createContractHoursService({ source: warehouseSource, orion: orionContracts });
  // Import the old public .env values once. Settings in the project database
  // control the video after that; changes take effect without a restart.
  await startupStep('project settings', async () => {
    if (!await database.getSettings()) await database.initializeSettings(await loadIntroVideoConfig());
  });
  const sessionStore = database.sessionStore ? await startupStep('login sessions', () => database.sessionStore()) : undefined;
  const pivitRecollection = createPivitRecollection();
  const app = createApp({ database, sessionSecret: process.env.SESSION_SECRET, sessionStore, ...runtime, divisionDirectory, warehouse, contractHours, fuelPrices, sourceSync, pivitRecollection, enabledDivisionCodes: WORKSPACE_DIVISION_CODES });
  reconcileReports = async () => {
    let failed = false;
    for (const division of await divisionDirectory.listDivisions()) {
      try {
        warehouse.refresh(division.id);
        const period = reportingPeriod({}, new Date(), division.serviceType);
        await warehouse.directory(division.id, period, period);
        if (division.code === 'DIV_13') await warehouse.invoicing(division.id, { from: period.to.slice(0, 7) + '-01', to: period.to });
      } catch { failed = true; }
    }
    await app.locals.statementAutomation.tick();
    if (failed) throw new Error('Some reports could not be reconciled.');
  };
  const initializeDivisionDefaults = async () => {
    const divisions = await divisionDirectory.listDivisions();
    const coreDivision = divisions.find(row => row.code === 'DIV_13');
    if (coreDivision) await database.initializeReviewedContractCore(coreDivision);
    const lynx = divisions.find(row => row.code === 'DIV_6');
    if (lynx) await database.initializeReviewedContractCore(lynx);
    const division = divisions.find((row) => row.code === 'DIV_5');
    if (division) await database.initializeFuelBenchmark(division);
  };
  const { port, host } = runtime;
  let stopAutomation = async () => {};
  const server = app.listen(port, host, () => {
    console.log(`Compass Finance API listening on ${host}:${port} (${database.mode}).`);
    if (WORKSPACE_DIVISION_CODES.includes('DIV_6')) resources.push(startOrlandoCollector(database));
    const background = startBackgroundServices({ initialize: initializeDivisionDefaults, start: () => {
      sourceSync?.start();
      return startStatementAutomation({ automation: app.locals.statementAutomation, database });
    } });
    stopAutomation = () => background.close();
    server.once('close', () => { void stopAutomation(); });
  });
  server.on('error', async () => {
    console.error('Compass Finance could not start. Check whether the API port is already in use.');
    await stopAutomation();
    await closeResources();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      const automationStopped = stopAutomation();
      server.close(async () => {
        await automationStopped;
        await closeResources();
        process.exit(0);
      });
    });
  }
}

start().catch(async (error) => {
  await closeResources();
  const safe = /^(Finance storage migration is required|PORT must|Production requires|Set SESSION_SECRET|PUBLIC_API_URL|Set PUBLIC_API_URL|Set MONGO_URL_PROJECT_DATABASE|Choose a dedicated|The project connection|Cannot open the project|Set ADMIN_USERNAME|Cannot read the local demo)/.test(error.message);
  console.error(safe ? error.message : 'Compass Finance startup failed. Check the project database access and required environment settings.');
  process.exitCode = 1;
});
