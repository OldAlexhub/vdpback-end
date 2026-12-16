import { isDeepStrictEqual } from 'node:util';
import { FINANCE_LAYOUT, FINANCE_META, FINANCE_MODEL_KEYS, financeModel, financeDocuments, financeValue, createFinanceIndexes } from './finance-models.js';
import { encodeSourceValue, sourceHash } from './source-codec.js';

const USERS = financeModel('users').collection;
const LEGACY = 'compass_finance_state';
export const RESET_LAYOUT = 'users-only-reset-v1';
export const RESET_IN_PROGRESS = 'users-only-reset-in-progress';
const knownCollections = new Set([
  ...FINANCE_MODEL_KEYS.map(key => financeModel(key).collection), FINANCE_META,
  LEGACY, 'compass_finance_sessions', 'compass_finance_source_feeds', 'compass_finance_source_records', 'compass_finance_source_sync',
  'compass_finance_cache_feeds', 'compass_finance_cache_bodies', 'compass_finance_cache_status',
  'compass_finance_invoices', 'compass_finance_invoice_index', 'compass_finance_invoice_heads',
]);
export const resetFingerprint = value => sourceHash(encodeSourceValue(value));
const fail = message => { throw Object.assign(new Error(message), { code: 'FINANCE_RESET_BLOCKED' }); };
const sortedUsers = users => [...users].sort((a, b) => String(a.id).localeCompare(String(b.id)));

export function validateResetUsers(users) {
  if (!Array.isArray(users) || !users.length) fail('No accounts were found. Restore the account export before resetting Finance.');
  const ids = new Set(), logins = new Set();
  for (const user of users) {
    if (typeof user.id !== 'string' || !user.id || !['staff', 'provider'].includes(user.role)
      || typeof user.username !== 'string' || !user.username || typeof user.passwordHash !== 'string' || !user.passwordHash) fail('An account is incomplete; no Finance records were changed.');
    const login = `${user.role}:${user.username}`;
    if (ids.has(user.id) || logins.has(login)) fail('Conflicting account identities must be resolved before reset.');
    ids.add(user.id); logins.add(login);
  }
  if (!users.some(user => user.role === 'staff' && user.active !== false)) fail('An active staff account is required before reset.');
  // Also validates reserved native fields and exact BSON-compatible round trips.
  const rows = financeDocuments('users', users);
  if (!isDeepStrictEqual(rows.map(row => financeValue(row)), users)) fail('Account conversion changed a value.');
  return users;
}

export async function readResetUsers(db) {
  const legacyRows = await db.collection(LEGACY).find({ key: 'users', kind: 'item' }).sort({ position: 1 }).toArray();
  const legacy = legacyRows.map(row => JSON.parse(row.json));
  const nativeRows = await db.collection(USERS).find({}).sort({ '__finance.order': 1 }).toArray();
  const native = nativeRows.map(row => financeValue(row));
  if (legacy.length && native.length && !isDeepStrictEqual(sortedUsers(legacy), sortedUsers(native))) fail('Legacy and native accounts disagree; reset stopped without choosing one.');
  return validateResetUsers(native.length ? native : legacy);
}

export async function planUsersOnlyReset(db) {
  const users = await readResetUsers(db);
  const listed = await db.listCollections({}, { nameOnly: false }).toArray();
  const unknown = listed.filter(row => !knownCollections.has(row.name) || (row.type && row.type !== 'collection'));
  if (unknown.length) fail('The project contains an unrecognized collection or view. Review its ownership before reset.');
  const collections = [];
  for (const { name } of listed.sort((a, b) => a.name.localeCompare(b.name))) {
    collections.push({ name, documents: await db.collection(name).countDocuments({}) });
  }
  const sourceFingerprint = resetFingerprint({ users, collections });
  return { users, collections, sourceFingerprint, preview: {
    mode: RESET_LAYOUT, users: users.length,
    roles: Object.fromEntries(['staff', 'provider'].map(role => [role, users.filter(user => user.role === role).length])),
    sourceFingerprint, preserve: [USERS], clear: collections.filter(row => row.name !== USERS),
    rebuildDivisionCodes: ['DIV_13'], sessionsRetained: false,
  } };
}

// One-time, explicitly invoked reset of the already validated PROJECT database.
// The caller must stop every old/new API and importer. Never call at startup.
export async function applyUsersOnlyReset(db, plan, { importsStopped = false, confirmDiscard = false, verifyBackup, onProgress = () => {} } = {}) {
  if (!importsStopped || !confirmDiscard || typeof verifyBackup !== 'function') fail('Stop all Finance API/import instances, confirm discarding non-user data, and verify the account backup before reset.');
  const current = await planUsersOnlyReset(db);
  if (current.sourceFingerprint !== plan.sourceFingerprint) fail('Finance accounts or collection counts changed. Create a fresh reset preview.');
  const backup = await verifyBackup();
  if (!isDeepStrictEqual(backup, plan.users)) fail('The durable account backup does not match the accounts being preserved.');

  const target = db.collection(USERS), documents = financeDocuments('users', plan.users);
  const existing = await target.find({}).sort({ '__finance.order': 1 }).toArray();
  if (existing.length) {
    if (!isDeepStrictEqual(existing.map(row => financeValue(row)), plan.users)) fail('Native accounts changed before reset.');
  } else {
    await target.bulkWrite(documents.map(document => ({ insertOne: { document } })), { ordered: true });
  }
  await target.createIndex({ role: 1, username: 1 }, { unique: true,
    partialFilterExpression: { role: { $type: 'string' }, username: { $type: 'string' } } });
  const verified = await target.find({}).sort({ '__finance.order': 1 }).toArray();
  if (!isDeepStrictEqual(verified.map(row => financeValue(row)), plan.users)) fail('Native account verification failed. No other collections were cleared.');
  onProgress({ phase: 'accounts copied and verified', users: verified.length });

  // Check the original accounts again immediately before clearing any data.
  if (!isDeepStrictEqual(await readResetUsers(db), plan.users)) fail('Accounts changed during preparation. Keep the backend stopped.');
  // A persistent incompatible layout prevents startup after an interrupted reset,
  // including the interval after the old state collection has been removed.
  const metadata = db.collection(FINANCE_META);
  await metadata.replaceOne({ _id: 'schema' }, { _id: 'schema', layout: RESET_IN_PROGRESS,
    sourceFingerprint: plan.sourceFingerprint, accountFingerprint: resetFingerprint(plan.users) }, { upsert: true });
  const oldMetadata = await metadata.find({ _id: { $ne: 'schema' } }).toArray();
  if (oldMetadata.length) await metadata.bulkWrite(oldMetadata.map(row => ({ deleteOne: { filter: { _id: row._id } } })), { ordered: true });
  const clear = plan.collections.filter(row => ![USERS, FINANCE_META].includes(row.name));
  for (const row of clear) {
    if (await db.collection(row.name).countDocuments({}) !== row.documents) fail('A Finance collection changed during reset. Keep the backend stopped.');
    await db.collection(row.name).drop();
    onProgress({ phase: 'collection cleared', collection: row.name, documents: row.documents });
  }
  const remaining = await db.listCollections({}, { nameOnly: true }).toArray();
  if (remaining.some(row => ![USERS, FINANCE_META].includes(row.name))) fail('Reset verification found unexpected collections. Keep the backend stopped.');
  if (!isDeepStrictEqual((await target.find({}).sort({ '__finance.order': 1 }).toArray()).map(row => financeValue(row)), plan.users)) fail('Final account verification failed. Keep the backend stopped.');
  await createFinanceIndexes(db, ['users']);
  const activated = await metadata.replaceOne({ _id: 'schema', layout: RESET_IN_PROGRESS }, { _id: 'schema', layout: FINANCE_LAYOUT, keys: ['users'], indexesVersion: 1, revision: 0,
    resetAt: new Date().toISOString(), resetMode: RESET_LAYOUT, accountFingerprint: resetFingerprint(plan.users) });
  if (activated.matchedCount !== 1) fail('Reset activation changed concurrently. Keep the backend stopped.');
  return { layout: FINANCE_LAYOUT, usersPreserved: plan.users.length, clearedCollections: clear.map(row => row.name), rebuildDivisionCodes: ['DIV_13'] };
}
