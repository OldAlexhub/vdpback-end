// Legacy adapter retained for maintenance and migration verification. New runtime uses mongo-finance-models.
import mongoose from 'mongoose';
import { MongoSessionStore } from '../auth/mongo-session-store.js';
import { projectMongoStartupError } from './mongo-startup-error.js';
import { createMongoSourceSyncStore } from './source-sync-store.js';
import { statementRecordFilter, statementRecordMetadata, STATEMENT_SUMMARY_VERSION } from './project-statement-records.js';

import { projectMongoConfig } from './project-mongo-config.js';
import { encodeProjectState, decodeProjectState } from './project-state-codec.js';
// Preserve the maintenance API for existing local tools.
export { projectMongoConfig } from './project-mongo-config.js';
export { encodeProjectState, decodeProjectState } from './project-state-codec.js';

const META = '__compass_finance_state__';
const options = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };
export async function openMongoProjectState(config, { createClient = (uri, opts) => new mongoose.mongo.MongoClient(uri, opts), initialize = true } = {}) {
  const { uri, databaseName } = projectMongoConfig(config);
  let client, stage = 'connection configuration';
  try {
    client = createClient(uri, { appName: 'CompassFinance-project', maxPoolSize: 10, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 });
    stage = 'connection';
    await client.connect();
    const db = client.db(databaseName), collection = db.collection('compass_finance_state');
    // Initialization is confined to the dedicated project database.
    if (initialize) {
      stage = 'project initialization';
      // An already initialized deployment must not wait for another instance's
      // project write lock merely to perform a no-op initialization update.
      try { if (!await collection.findOne({ _id: META }, { projection: { _id: 1 } })) await collection.updateOne({ _id: META }, { $setOnInsert: { revision: 0 } }, { upsert: true }); }
      catch (error) { if (error.code !== 11000) throw error; }
      stage = 'project index';
      await collection.createIndex({ key: 1 });
    }
    async function transaction(action) {
      const session = client.startSession();
      try { return await session.withTransaction(() => action(session), options); }
      finally { await session.endSession(); }
    }
    async function rowsFor(keys, scope, session, summary = false) {
      const filter = { _id: { $ne: META }, ...(keys ? { key: { $in: [...new Set(['version', 'users', ...keys])] } } : {}) };
      if (!scope) return collection.find(filter, { session }).toArray();
      const rows = await collection.find({ ...filter, $or: [{ key: { $ne: 'statements' } }, { kind: { $ne: 'item' } }] }, { session }).toArray();
      const selected = typeof scope === 'function' ? scope(decodeProjectState(rows)) : scope;
      const hasSummary = { $and: [{ $eq: ['$summaryVersion', STATEMENT_SUMMARY_VERSION] }, { $ifNull: ['$summaryJson', false] }] };
      const statements = await collection.find({ key: 'statements', kind: 'item', ...statementRecordFilter(selected) },
        { session, ...(summary ? { projection: { _id: 1, key: 1, kind: 1, position: 1, hasSummary, json: { $cond: [hasSummary, '$summaryJson', '$json'] } } } : {}) }).toArray();
      return [...rows, ...statements];
    }
    const read = (keys, scope, { summary = false } = {}) => transaction(async session => {
      const rows = await rowsFor(keys, scope, session, summary);
      // Populate disposable queue metadata once for legacy snapshots. The saved
      // JSON, IDs, order and financial history are never changed. Preview-only
      // connections (initialize:false) remain strictly read-only.
      if (initialize && summary && scope) {
        const changes = [];
        for (const row of rows) if (row.key === 'statements' && row.kind === 'item' && !row.hasSummary) {
          const metadata = statementRecordMetadata(JSON.parse(row.json));
          if (metadata.summaryJson) changes.push({ updateOne: { filter: { _id: row._id }, update: { $set: metadata } } });
        }
        if (changes.length) await collection.bulkWrite(changes, { session, ordered: true });
      }
      return decodeProjectState(rows);
    });
    // Verify transaction support at startup (Atlas / replica set required).
    stage = 'transaction read';
    await read(['users']);
    return {
      mode: 'mongodb', read,
      sourceSyncStore: () => createMongoSourceSyncStore(db),
      update: (mutator, keys, scope) => transaction(async session => {
        // Acquire the project write lock before reading. Mongo retries a write
        // conflict against the latest state, preserving cross-instance writes.
        await collection.updateOne({ _id: META }, { $inc: { revision: 1 } }, { session });
        const previous = await rowsFor(keys, scope, session);
        const current = decodeProjectState(previous), next = await mutator(current);
        if (next === current && !scope) return;
        if (keys && Object.keys(next).some(key => !['version', 'users', ...keys].includes(key))) throw new Error('Project update exceeded its declared scope.');
        const encoded = encodeProjectState(next), old = new Map(previous.map(row => [row._id, row]));
        // A scoped save must retain global ordering and cannot replace or delete
        // records belonging to another recipient. The project lock covers this
        // position allocation and the immutable append in the same transaction.
        if (scope) {
          const additions = [...encoded.values()].filter(row => row.key === 'statements' && row.kind === 'item' && !old.has(row._id));
          let position = 0;
          if (additions.length) {
            const last = await collection.find({ key: 'statements', kind: 'item' }, { session, projection: { position: 1 } }).sort({ position: -1 }).limit(1).toArray();
            position = (last[0]?.position ?? -1) + 1;
          }
          for (const row of encoded.values()) if (row.key === 'statements' && row.kind === 'item') row.position = old.get(row._id)?.position ?? position++;
        }
        const changes = [];
        for (const [id, row] of encoded) {
          const before = old.get(id);
          if (!before || before.kind !== row.kind || before.position !== row.position || before.json !== row.json) changes.push({ replaceOne: { filter: { _id: id }, replacement: row, upsert: true } });
          else if (row.statementScope && (before.summaryJson !== row.summaryJson || before.summaryVersion !== row.summaryVersion || JSON.stringify(before.statementScope) !== JSON.stringify(row.statementScope))) {
            changes.push({ updateOne: { filter: { _id: id }, update: { $set: { statementScope: row.statementScope, ...(row.summaryJson ? { summaryJson: row.summaryJson, summaryVersion: row.summaryVersion } : {}) } } } });
          }
        }
        for (const id of old.keys()) if (!encoded.has(id)) changes.push({ deleteOne: { filter: { _id: id } } });
        if (changes.length) await collection.bulkWrite(changes, { session, ordered: true });
      }),
      async sessionStore() {
        const sessions = db.collection('compass_finance_sessions');
        try { await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); }
        catch (error) { throw projectMongoStartupError(error, 'session index'); }
        return new MongoSessionStore(sessions);
      },
      close: () => client.close(),
    };
  } catch (error) {
    await client?.close().catch(() => {});
    throw projectMongoStartupError(error, stage);
  }
}
