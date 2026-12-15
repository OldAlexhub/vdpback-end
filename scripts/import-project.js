import dotenv from 'dotenv';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openMongoFinanceModels } from '../db/mongo-finance-models.js';
import { importProjectState, importSummary } from '../db/import-project-state.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
let storage;
try {
  const args = process.argv.slice(2), fileIndex = args.indexOf('--file');
  if (fileIndex < 0 || !args[fileIndex + 1]) throw new Error('Usage: npm run migrate:project -- --file data/project-demo.json [--apply]');
  const source = JSON.parse(await readFile(args[fileIndex + 1], 'utf8'));
  const apply = args.includes('--apply');
  storage = await openMongoFinanceModels({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE }, { initialize: apply });
  console.log(JSON.stringify({ mode: apply ? 'import' : 'read-only preview', local: importSummary(source), cloud: importSummary(await storage.read()) }));
  if (apply) { await importProjectState(storage, source); console.log('Import verified. Existing IDs, password hashes, terms and history were preserved. The local file was not changed.'); }
  else console.log('No data changed. Add --apply to import into an empty project database.');
} catch (error) {
  // Native driver errors may contain topology or credentials. Print only our
  // controlled messages; never output records, passwords or connection URLs.
  console.error(/^(Usage:|The cloud project|Project import|Cannot open|Set MONGO|Choose a dedicated|The project connection|Duplicate project|Unsupported project|A project record)/.test(error.message) ? error.message : 'Project import could not complete. Check the file and project database access.');
  process.exitCode = 1;
} finally { await storage?.close(); }
