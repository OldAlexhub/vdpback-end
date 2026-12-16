// One-time retirement of superseded finance query pointers, never source records.
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { serialize, deserialize, calculateObjectSize } from 'bson';
import { gzipSync, gunzipSync } from 'node:zlib';
import { writeFile, readFile } from 'node:fs/promises';
import { projectMongoConfig } from '../db/project-mongo-config.js';
dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client;
try {
  const args = process.argv.slice(2), apply = args.includes('--apply'), backupIndex = args.indexOf('--backup');
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-retire-legacy-cache-pointers', maxPoolSize: 2, serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db(config.databaseName), feeds = db.collection('compass_finance_source_feeds');
  const referenced = new Set((await feeds.find({}, { projection: { dependencies: 1 } }).toArray()).flatMap(row => Object.keys(row.dependencies || {})));
  const namespaces = /^(orion-finance-v[12]:load|orion-finance-v3:endpoint-v1:[a-f0-9]{20}:load)$/;
  const candidates = (await feeds.find({ namespace: namespaces }).toArray()).filter(row => !referenced.has(row._id));
  const summary = { mode: apply ? 'apply' : 'read-only preview', pointers: candidates.length, bytes: candidates.reduce((sum, row) => sum + calculateObjectSize(row), 0), namespaces: [...new Set(candidates.map(row => row.namespace))] };
  console.log(JSON.stringify(summary));
  if (apply) {
    if (backupIndex < 0 || !args[backupIndex + 1]) throw new Error('Supply a new --backup file before retiring cache pointers.');
    const backup = serialize({ version: 1, database: config.databaseName, collection: 'compass_finance_source_feeds', records: candidates });
    await writeFile(args[backupIndex + 1], gzipSync(backup), { flag: 'wx' });
    const saved = gunzipSync(await readFile(args[backupIndex + 1]));
    if (!saved.equals(backup) || deserialize(saved).records.length !== candidates.length) throw new Error('Cache pointer backup verification failed.');
    // Current production registers v4 only. Still refuse if a report began
    // depending on a legacy pointer between preview and removal.
    const currentReferences = new Set((await feeds.find({}, { projection: { dependencies: 1 } }).toArray()).flatMap(row => Object.keys(row.dependencies || {})));
    const selected = candidates.filter(row => !currentReferences.has(row._id));
    let deleted = 0;
    for (let i = 0; i < selected.length; i += 100) {
      const result = await feeds.bulkWrite(selected.slice(i, i + 100).map(row => ({ deleteOne: { filter: { _id: row._id, namespace: row.namespace, hash: row.hash, checkedAt: row.checkedAt } } })), { ordered: false });
      deleted += result.deletedCount;
    }
    console.log(JSON.stringify({ retiredCachePointers: deleted, backupVerified: true, sourceRecordsDeleted: 0 }));
  }
} catch (error) {
  console.error(/^(Supply a new|Cache pointer backup)/.test(error.message) ? error.message : 'Legacy cache retirement did not complete; no source records or accounting records were targeted.');
  process.exitCode = 1;
} finally { await client?.close(); }
