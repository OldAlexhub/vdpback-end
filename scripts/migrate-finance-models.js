import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { EJSON } from 'bson';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { projectMongoConfig } from '../db/project-mongo-config.js';
import { planFinanceModels, migrateFinanceModels } from '../db/finance-model-migration.js';
dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client, backup;
try {
  const apply = process.argv.includes('--apply'), importsStopped = process.argv.includes('--imports-stopped');
  if (apply && !importsStopped) throw new Error('Stop Finance API/import instances before applying the reviewed model migration.');
  const fingerprintIndex = process.argv.indexOf('--expected-fingerprint');
  const expectedFingerprint = fingerprintIndex >= 0 ? process.argv[fingerprintIndex + 1] : null;
  if (apply && !/^[a-f\d]{64}$/.test(expectedFingerprint || '')) throw new Error('Finance model migration requires --expected-fingerprint from the reviewed preview.');
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-model-migration', maxPoolSize: 1, serverSelectionTimeoutMS: 15000, socketTimeoutMS: 120000, compressors: ['zlib'], zlibCompressionLevel: 1 });
  await client.connect(); const db = client.db(config.databaseName), rows = [];
  for await (const row of db.collection('compass_finance_state').find({}).batchSize(50)) {
    rows.push(row);
    if (rows.length % 100 === 0) console.log(JSON.stringify({ phase: 'reading existing accounting models', records: rows.length }));
  }
  const plan = planFinanceModels(rows), output = new URL('../../output/finance-model-review/', import.meta.url);
  if (apply && plan.sourceFingerprint !== expectedFingerprint) throw new Error('Legacy Finance data changed since the reviewed preview. Review a new preview before applying.');
  await mkdir(output, { recursive: true });
  await writeFile(new URL('migration-preview.json', output), JSON.stringify({ ...plan.preview, sourceFingerprint: plan.sourceFingerprint }, null, 2));
  console.log(JSON.stringify({ mode: apply ? 'guarded migration' : 'preview only', statementsBefore: plan.preview.statementsBefore,
    statementsAfter: plan.preview.statementsAfter, supersededDrafts: plan.preview.supersededDrafts, collections: plan.preview.collections }));
  if (apply) {
    backup = await open(new URL(`legacy-backup-${Date.now()}.jsonl`, output), 'wx', 0o600);
    const result = await migrateFinanceModels(db, plan, { importsStopped,
      backup: async row => { await backup.writeFile(EJSON.stringify(row, null, 0, { relaxed: false }) + '\n'); await backup.sync(); },
      onProgress: progress => console.log(JSON.stringify(progress)) });
    await writeFile(new URL('migration-applied.json', output), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  }
} catch (error) { console.error(/^(Stop Finance|Finance model|Unknown Finance|Duplicate Finance|A statement|A migration|Legacy Finance|Native Finance)/.test(error.message) ? error.message : `Finance model migration did not complete (${error.name}). Existing source databases were not changed.`); process.exitCode = 1; }
finally { await backup?.close(); await client?.close(); }
