import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { EJSON } from 'bson';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { projectMongoConfig } from '../db/project-mongo-config.js';
import { createDivisionDirectory } from '../db/source-divisions.js';
import { planPausedDivisionCleanup, applyPausedDivisionCleanup } from '../db/paused-division-cleanup.js';
import { WORKSPACE_DIVISION_CODES } from '../domain/workspace-scope.js';

dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client, directory, backup, stage = 'configuration';
try {
  const apply = process.argv.includes('--apply'), importsStopped = process.argv.includes('--imports-stopped');
  if (apply && !importsStopped) throw new Error('Stop all Finance API instances and imports before applying cleanup with --imports-stopped. Start only the reviewed Division 13 build afterward.');
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-paused-division-cleanup', maxPoolSize: 2, serverSelectionTimeoutMS: 15000, socketTimeoutMS: 120000,
    compressors: ['zlib'], zlibCompressionLevel: 1 });
  stage = 'project connection';
  await client.connect();
  directory = createDivisionDirectory({ uri: process.env.MONGO_URL_READ_ONLY, databaseName: process.env.MONGO_READ_ONLY_DATABASE });
  stage = 'canonical division directory';
  const divisions = await directory.listDivisions();
  stage = 'source cleanup preview';
  const plan = await planPausedDivisionCleanup(client.db(config.databaseName), { divisions, enabledCodes: WORKSPACE_DIVISION_CODES,
    onProgress: summary => console.log(JSON.stringify({ mode: 'read-only preview', ...summary })) });
  const output = new URL('../../output/division13-cleanup/', import.meta.url);
  await mkdir(output, { recursive: true });
  await writeFile(new URL('preview.json', output), JSON.stringify(plan, null, 2));
  if (apply) {
    backup = await open(new URL(`backup-${Date.now()}.jsonl`, output), 'wx');
    const result = await applyPausedDivisionCleanup(client.db(config.databaseName), plan, { importsStopped,
      onProgress: progress => { stage = progress.phase; console.log(JSON.stringify({ mode: 'guarded cleanup', ...progress })); },
      backup: async row => { await backup.writeFile(EJSON.stringify(row) + '\n'); await backup.sync(); } });
    await writeFile(new URL('applied.json', output), JSON.stringify({ ...result, at: new Date().toISOString(), preview: plan.summary }, null, 2));
    console.log(JSON.stringify({ mode: 'verified cleanup', ...result }));
  } else console.log(JSON.stringify({ mode: 'preview only; no records deleted', ...plan.summary }));
} catch (error) {
  console.error(/^(Stop all Finance|Source feeds changed|Cleanup candidate changed|Cleanup verification)/.test(error.message) ? error.message : `Paused-division cleanup did not complete during ${stage} (${error.name}). Check the preview and backup before retrying.`);
  process.exitCode = 1;
} finally { await backup?.close(); await directory?.close(); await client?.close(); }
