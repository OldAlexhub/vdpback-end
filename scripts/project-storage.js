// Read-only storage inventory. Does not open, initialize, or index any source.
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { projectMongoConfig } from '../db/project-mongo-config.js';
dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client;
try {
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-storage-read-only', maxPoolSize: 2, serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db(config.databaseName), stats = await db.command({ dbStats: 1, scale: 1 });
  console.log(JSON.stringify({ kind: 'database', documents: stats.objects, dataBytes: stats.dataSize, indexBytes: stats.indexSize, storageBytes: stats.storageSize }));
  for (const name of process.argv.includes('--summary') ? [] : ['compass_finance_state', 'compass_finance_source_records', 'compass_finance_source_feeds', 'compass_finance_source_sync', 'compass_finance_sessions']) {
    const stats = await db.command({ collStats: name, scale: 1 });
    console.log(JSON.stringify({ kind: 'collection', name, count: stats.count, bytes: stats.size, indexBytes: stats.totalIndexSize }));
    if (name === 'compass_finance_state' || name === 'compass_finance_source_records' || name === 'compass_finance_source_feeds') {
      const groups = await db.collection(name).aggregate([
        { $group: { _id: name === 'compass_finance_state' ? '$key' : '$namespace', count: { $sum: 1 }, bytes: { $sum: { $bsonSize: '$$ROOT' } }, largest: { $max: { $bsonSize: '$$ROOT' } } } },
        { $sort: { bytes: -1 } }, { $limit: 30 },
      ], { maxTimeMS: 60000 }).toArray();
      console.log(JSON.stringify({ kind: 'groups', collection: name, groups }));
    }
  }
} catch (error) {
  console.error(JSON.stringify({ error: 'Project storage inspection could not complete.', code: typeof error.code === 'number' ? error.code : null }));
  process.exitCode = 1;
} finally { await client?.close(); }
