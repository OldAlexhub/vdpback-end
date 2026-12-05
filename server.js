import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { openProjectDatabase } from './db/project-database.js';
import { createApp } from './app.js';
import { createDivisionDirectory } from './db/source-divisions.js';
import { createWarehouseSource } from './db/source-warehouse.js';
import { createOrionFinanceSource } from './db/source-orion-finance.js';
import { createOrionContractsSource } from './db/source-orion-contracts.js';
import { createContractHoursService } from './domain/contract-hours.js';
import { createWarehouseService } from './domain/warehouse-service.js';
import { createFuelPriceSource } from './db/source-fuel-prices.js';
import { loadIntroVideoConfig } from './contracting/intro-video.js';
import { currentCalendarDate, FIRST_SCHEDULE_YEAR, LAST_SCHEDULE_YEAR } from './domain/pay-cycles.js';
import { startStatementAutomation } from './domain/statement-automation.js';

dotenv.config({ path: fileURLToPath(new URL('.env', import.meta.url)), quiet: true });

async function start() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('This is a local demo. Live database access and production authentication are not configured yet.');
  }
  const database = await openProjectDatabase({ uri: process.env.MONGO_URL_PROJECT_DATABASE });
  await database.seedStaff({
    username: process.env.DEMO_STAFF_USERNAME,
    password: process.env.DEMO_STAFF_PASSWORD,
  });
  const currentYear = Math.max(FIRST_SCHEDULE_YEAR, Number(currentCalendarDate().slice(0, 4)));
  await database.getPayCycleSchedule(currentYear);
  if (currentYear < LAST_SCHEDULE_YEAR) await database.getPayCycleSchedule(currentYear + 1);
  const divisionDirectory = createDivisionDirectory({
    uri: process.env.MONGO_URL_READ_ONLY,
    databaseName: process.env.MONGO_READ_ONLY_DATABASE,
  });
  const warehouseSource = createWarehouseSource({ uri: process.env.MONGO_URL_READ_ONLY, databaseName: process.env.MONGO_READ_ONLY_DATABASE });
  const fuelPrices = createFuelPriceSource();
  const orionContracts = createOrionContractsSource({ env: process.env });
  const warehouse = createWarehouseService({ source: warehouseSource, financeSource: createOrionFinanceSource({ env: process.env }), identitySource: orionContracts, fuelPrices });
  const contractHours = createContractHoursService({ source: warehouseSource, orion: orionContracts });
  // Import the old public .env values once. Settings in the project database
  // control the video after that; changes take effect without a restart.
  if (!await database.getSettings()) await database.initializeSettings(await loadIntroVideoConfig());
  const app = createApp({ database, sessionSecret: process.env.SESSION_SECRET, divisionDirectory, warehouse, contractHours, fuelPrices });
  try {
    const divisions = await divisionDirectory.listDivisions();
    const coreDivision = divisions.find(row => row.code === 'DIV_13');
    if (coreDivision) await database.initializeReviewedContractCore(coreDivision);
    const division = divisions.find((row) => row.code === 'DIV_5');
    if (division) await database.initializeFuelBenchmark(division);
  } catch { console.warn('Reviewed contract/fuel setup is pending source availability. Existing settings are retained.'); }
  const port = Number(process.env.PORT || 4000);
  let stopAutomation = async () => {};
  // Keep the temporary sign-in and development session store on this computer.
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`Compass Finance API: http://127.0.0.1:${port}`);
    console.log('Local demo accounts ready. Source divisions are accessed through the read-only directory.');
    stopAutomation = startStatementAutomation({ automation: app.locals.statementAutomation, database });
    server.once('close', () => { void stopAutomation(); });
  });
  server.on('error', () => {
    console.error('Compass Finance could not start. Check whether the API port is already in use.');
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      const automationStopped = stopAutomation();
      server.close(async () => {
        await automationStopped;
        await divisionDirectory.close();
        await warehouseSource.close();
        process.exit(0);
      });
    });
  }
}

start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
