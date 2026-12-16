import test from 'node:test';
import assert from 'node:assert/strict';
import { modelMongo } from './fixtures/model-mongo.js';
import { encodeProjectState } from '../db/project-state-codec.js';
import { financeDocuments, FINANCE_META } from '../db/finance-models.js';
import { openMongoFinanceModels } from '../db/mongo-finance-models.js';
import { planUsersOnlyReset, applyUsersOnlyReset, RESET_IN_PROGRESS } from '../db/finance-users-reset.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';

const config = { uri: 'mongodb://fake/finance_test', sourceUri: 'mongodb://fake/source', sourceDatabaseName: 'source' };
const users = [{ id: 'staff', username: 'accountant', role: 'staff', passwordHash: 'fixture-hash', owner: true, active: true,
  permissions: ['statements.view'], divisionIds: ['division13'], mustChangePassword: false, authVersion: 7, version: 2 },
{ id: 'provider', username: '1234', role: 'provider', passwordHash: 'provider-fixture', active: true, mustChangePassword: true,
  links: [{ divisionId: 'division13', providerId: 'canonical-company' }] }];

function fixture() {
  const fake = modelMongo(), original = fake.db.collection;
  fake.tables.set('compass_finance_state', encodeProjectState({ version: 1, users, statements: [{ id: 'old', status: 'approved' }], calculationRevisions: [{ id: 'manual-hours' }] }));
  for (const name of ['sessions', 'source_records', 'source_feeds', 'source_sync']) fake.tables.set(`compass_finance_${name}`, new Map([['one', { _id: 'one', value: 'discard' }]]));
  fake.db.listCollections = () => ({ async toArray() { return [...fake.tables.keys()].map(name => ({ name, type: 'collection' })); } });
  fake.db.collection = name => ({ ...original(name), async countDocuments() { return fake.tables.get(name)?.size || 0; },
    async drop() { fake.writes.push({ name, kind: 'drop' }); fake.tables.delete(name); } });
  return fake;
}
const options = plan => ({ importsStopped: true, confirmDiscard: true, verifyBackup: async () => structuredClone(plan.users) });

test('users-only reset preserves exact login credentials and access while discarding all other Finance records', async () => {
  const fake = fixture(), password = 'fixture-only-password';
  const staff = [...fake.tables.get('compass_finance_state').values()].find(row => row.key === 'users' && row.position === 0);
  staff.json = JSON.stringify({ ...users[0], passwordHash: await hashPassword(password) });
  const plan = await planUsersOnlyReset(fake.db);
  assert.equal(fake.writes.length, 0);
  assert.equal(plan.preview.users, 2);
  assert.deepEqual(plan.preview.rebuildDivisionCodes, ['DIV_13']);
  let backedUp = false;
  const result = await applyUsersOnlyReset(fake.db, plan, { ...options(plan), verifyBackup: async () => {
    assert.equal(fake.writes.length, 0); backedUp = true; return structuredClone(plan.users);
  }, onProgress: () => assert.ok(backedUp) });
  assert.equal(result.usersPreserved, 2);
  assert.ok(!fake.tables.has('compass_finance_state'));
  assert.ok(!fake.tables.has('compass_finance_sessions'));
  const storage = await openMongoFinanceModels(config, fake);
  assert.deepEqual(await storage.read(), { version: 1, users: plan.users });
  assert.equal(await verifyPassword(password, (await storage.read()).users[0].passwordHash), true);
  assert.deepEqual((await storage.read()).users[1], users[1]);
  assert.equal(fake.tables.get(FINANCE_META).get('schema').resetMode, 'users-only-reset-v1');
});

test('reset refuses missing stop/discard authorization and a missing or mismatched backup before writing', async () => {
  for (const override of [{ importsStopped: false }, { confirmDiscard: false }, { verifyBackup: undefined }, { verifyBackup: async () => [] },
    { verifyBackup: async () => { throw new Error('disk failure'); } }]) {
    const fake = fixture(), plan = await planUsersOnlyReset(fake.db);
    await assert.rejects(applyUsersOnlyReset(fake.db, plan, { ...options(plan), ...override }));
    assert.equal(fake.writes.length, 0);
  }
});

test('account edits after preview prevent reset without touching any collection', async () => {
  const fake = fixture(), plan = await planUsersOnlyReset(fake.db);
  const row = [...fake.tables.get('compass_finance_state').values()].find(row => row.key === 'users' && row.kind === 'item');
  row.json = JSON.stringify({ ...JSON.parse(row.json), authVersion: 99 });
  await assert.rejects(applyUsersOnlyReset(fake.db, plan, options(plan)), /changed/);
  assert.equal(fake.writes.length, 0);
});

test('reset never guesses ownership of an unknown collection or overwrites conflicting native users', async () => {
  const fake = fixture(); fake.tables.set('unrelated_app', new Map());
  await assert.rejects(planUsersOnlyReset(fake.db), /unrecognized/);
  fake.tables.delete('unrelated_app');
  fake.tables.set('compass_finance_users', new Map(financeDocuments('users', [{ ...users[0], passwordHash: 'different' }]).map(row => [row._id, row])));
  await assert.rejects(planUsersOnlyReset(fake.db), /disagree/);
  assert.equal(fake.writes.length, 0);
});

test('a failed collection clear leaves verified native accounts and no active native schema', async () => {
  const fake = fixture(), original = fake.db.collection, plan = await planUsersOnlyReset(fake.db);
  fake.db.collection = name => name === 'compass_finance_source_records' ? { ...original(name), async drop() { throw new Error('drop interrupted'); } } : original(name);
  await assert.rejects(applyUsersOnlyReset(fake.db, plan, options(plan)), /drop interrupted/);
  assert.equal(fake.tables.get('compass_finance_users').size, users.length);
  assert.equal(fake.tables.get(FINANCE_META).get('schema').layout, RESET_IN_PROGRESS);
  await assert.rejects(openMongoFinanceModels(config, fake), error => error.code === 'FINANCE_MIGRATION_REQUIRED');
  assert.ok(fake.tables.has('compass_finance_source_records'));
});
