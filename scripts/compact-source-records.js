import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { projectMongoConfig } from '../db/project-mongo-config.js';
import { compactSourceRecords } from '../db/compact-source-records.js';
import { SOURCE_RECORD_ENCODING } from '../db/source-record-codec.js';
dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client;
try {
  const args = process.argv.slice(2), apply = args.includes('--apply'), healthIndex = args.indexOf('--health-url'), sizeIndex = args.indexOf('--min-bytes');
  const minBytes = sizeIndex < 0 ? 0 : Number(args[sizeIndex + 1]);
  if (apply) {
    if (healthIndex < 0) throw new Error('Deploy the compatible reader first and supply --health-url https://YOUR-API/api/health.');
    const url = new URL(args[healthIndex + 1]);
    if (url.protocol !== 'https:' || url.pathname !== '/api/health' || url.username || url.password) throw new Error('Use the deployed HTTPS /api/health URL.');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    const health = await response.json();
    if (!response.ok || health.mode !== 'mongodb' || health.sourceRecordEncoding !== SOURCE_RECORD_ENCODING) throw new Error('The deployed reader does not support compressed source records yet.');
  }
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-source-storage-compaction', maxPoolSize: 2, serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const result = await compactSourceRecords(client.db(config.databaseName), { apply, minBytes, onProgress: progress => console.log(JSON.stringify({ mode: apply ? 'compacting' : 'read-only preview', ...progress })) });
  console.log(JSON.stringify({ mode: apply ? 'verified compaction' : 'read-only preview complete', ...result }));
} catch (error) {
  console.error(/^(Deploy the compatible|Use the deployed|The deployed reader|Source compaction verification)/.test(error.message) ? error.message : 'Source compaction did not complete. Existing record identities and history were retained.');
  process.exitCode = 1;
} finally { await client?.close(); }
