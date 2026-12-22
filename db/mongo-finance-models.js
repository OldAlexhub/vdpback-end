import mongoose from 'mongoose';
import { isDeepStrictEqual } from 'node:util';
import { projectMongoConfig } from './project-mongo-config.js';
import { projectMongoStartupError } from './mongo-startup-error.js';
import { MongoSessionStore } from '../auth/mongo-session-store.js';
import { createCurrentSourceCache } from './current-source-cache.js';
import { performanceProjection } from '../domain/statement-activity.js';
import { FINANCE_LAYOUT, FINANCE_META, financeModel, financeDocuments, financeValue, financeStatementFilter, createFinanceIndexes } from './finance-models.js';

const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };
const migrationRequired = () => Object.assign(new Error('Finance storage migration is required. Review and run the model migration before starting this build; existing data was not changed.'), { code: 'FINANCE_MIGRATION_REQUIRED' });

// Native documents in named project collections. The domain transaction API is
// retained so authentication, scoped statement writes and audit events commit
// together. The source connection is never passed into this adapter.
export async function openMongoFinanceModels(config, { createClient = (uri, options) => new mongoose.mongo.MongoClient(uri, options), initialize = true, requireExisting = false } = {}) {
  const selected = projectMongoConfig(config); let client, stage = 'connection';
  try {
    client = createClient(selected.uri, { appName: 'CompassFinance-models', maxPoolSize: 8, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, compressors: ['zlib'], zlibCompressionLevel: 1 });
    await client.connect();
    const db = client.db(selected.databaseName), metadata = db.collection(FINANCE_META);
    const schema = await metadata.findOne({ _id: 'schema' });
    if ((schema || requireExisting) && schema?.layout !== FINANCE_LAYOUT) throw migrationRequired();
    if (!schema) {
      if (await db.collection('compass_finance_state').findOne({ _id: { $ne: '__compass_finance_state__' } })) throw migrationRequired();
      if (initialize) {
        stage = 'Finance model indexes'; await createFinanceIndexes(db);
        await metadata.updateOne({ _id: 'schema' }, { $setOnInsert: { layout: FINANCE_LAYOUT, keys: ['users'], indexesVersion: 1, revision: 0 } }, { upsert: true });
      }
    }
    const transaction = async action => {
      const session = client.startSession();
      try { return await session.withTransaction(() => action(session), transactionOptions); }
      finally { await session.endSession(); }
    };
    async function readRows(keys, scope, session, summary = false) {
      const schema = await metadata.findOne({ _id: 'schema' }, { session });
      const selectedKeys = keys ? [...new Set(['users', ...keys.filter(key => key !== 'version')])] : schema?.keys || ['users'];
      const state = { version: 1, users: [] }, stored = new Map();
      const load = async (key, selectedScope) => {
        const model = financeModel(key), filter = { '__finance.key': key, ...(key === 'statements' && selectedScope ? financeStatementFilter(selectedScope) : {}) };
        let rows = await db.collection(model.collection).find(filter, { session,
          ...(summary && key === 'statements' ? { projection: { _id: 1, __finance: 1, ...performanceProjection, 'calculation.additionalServicePolicy': 1, 'recipientSections.calculation.additionalServicePolicy': 1 } } : {}) }).sort({ '__finance.order': 1 }).toArray();
        if (summary && key === 'statements') {
          const missing = rows.filter(row => !row.__finance?.summary).map(row => row._id);
          if (missing.length) {
            const full = new Map((await db.collection(model.collection).find({ _id: { $in: missing } }, { session }).toArray()).map(row => [row._id, row]));
            rows = rows.map(row => full.get(row._id) || row);
          }
        }
        stored.set(key, rows);
        if (rows.length || (schema?.keys || []).includes(key)) state[key] = model.array ? rows.map(row => financeValue(row, summary && key === 'statements')) : rows.length ? financeValue(rows[0]) : null;
      };
      for (const key of selectedKeys.filter(key => key !== 'statements')) await load(key);
      if (selectedKeys.includes('statements')) await load('statements', typeof scope === 'function' ? scope(state) : scope);
      return { state, stored, schema };
    }
    const read = (keys, scope, { summary = false } = {}) => transaction(async session => (await readRows(keys, scope, session, summary)).state);
    stage = 'transaction read'; await read(['users']);
    return {
      mode: 'mongodb', layout: FINANCE_LAYOUT, read,
      sourceSyncStore: () => { if (!initialize) throw new Error('This Finance model connection is read-only.'); return createCurrentSourceCache(db, transaction); },
      update: (mutator, keys, scope) => transaction(async session => {
        if (!initialize) throw new Error('This Finance model connection is read-only.');
        const locked = await metadata.updateOne({ _id: 'schema', layout: FINANCE_LAYOUT }, { $inc: { revision: 1 } }, { session });
        if (locked.matchedCount !== 1) throw migrationRequired();
        const { state: current, stored, schema } = await readRows(keys, scope, session);
        const next = await mutator(current);
        if (next === current) return;
        if (next.version !== 1 || !Array.isArray(next.users)) throw new Error('Invalid Finance state.');
        if (keys && Object.keys(next).some(key => !['version', 'users', ...keys].includes(key))) throw new Error('Project update exceeded its declared scope.');
        const selectedKeys = [...new Set([...Object.keys(current), ...Object.keys(next)])].filter(key => key !== 'version');
        const present = new Set(schema?.keys || ['users']);
        for (const key of selectedKeys) {
          const model = financeModel(key), collection = db.collection(model.collection), old = new Map((stored.get(key) || []).map(row => [row._id, row]));
          const documents = Object.hasOwn(next, key) ? financeDocuments(key, next[key]) : [];
          if (scope && key === 'statements') {
            const newIds = documents.filter(row => !old.has(row._id)).map(row => row._id);
            if (newIds.length && await collection.findOne({ _id: { $in: newIds } }, { session, projection: { _id: 1 } })) throw new Error('A statement update exceeded its selected record scope.');
            const last = newIds.length ? await collection.find({ '__finance.key': key }, { session, projection: { __finance: 1 } }).sort({ '__finance.order': -1 }).limit(1).toArray() : [];
            let position = (last[0]?.__finance.order ?? -1) + 1;
            for (const row of documents) row.__finance.order = old.get(row._id)?.__finance.order ?? position++;
          }
          const wanted = new Set(), operations = [];
          for (const row of documents) {
            wanted.add(row._id);
            if (!isDeepStrictEqual(old.get(row._id), row)) operations.push({ replaceOne: { filter: { _id: row._id }, replacement: row, upsert: true } });
          }
          for (const _id of old.keys()) if (!wanted.has(_id)) operations.push({ deleteOne: { filter: { _id, '__finance.key': key } } });
          if (operations.length) await collection.bulkWrite(operations, { session, ordered: true });
          if (Object.hasOwn(next, key)) present.add(key); else present.delete(key);
        }
        if (!isDeepStrictEqual([...present].sort(), [...(schema?.keys || [])].sort())) await metadata.updateOne({ _id: 'schema' }, { $set: { keys: [...present].sort() } }, { session });
      }),
      async sessionStore() {
        const sessions = db.collection('compass_finance_sessions');
        if (initialize) await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
        return new MongoSessionStore(sessions);
      },
      close: () => client.close(),
    };
  } catch (error) {
    await client?.close().catch(() => {});
    if (error.code === 'FINANCE_MIGRATION_REQUIRED') throw error;
    throw projectMongoStartupError(error, stage);
  }
}
