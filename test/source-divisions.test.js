import test from 'node:test';
import assert from 'node:assert/strict';
import { createDivisionDirectory } from '../db/source-divisions.js';

test('the focused directory filters at the source before records are persisted', async () => {
  let seen;
  const directory = createDivisionDirectory({ uri: 'mongodb://unused.example', databaseName: 'source', divisionCodes: ['DIV_13'],
    createClient: () => ({ db: () => ({ collection: () => ({ find: filter => {
      seen = filter;
      return { toArray: async () => [{ _id: 'thirteen', code: 'DIV_13', name: 'Austin' }] };
    } }) }) }) });
  assert.equal((await directory.listDivisions())[0].code, 'DIV_13');
  assert.deepEqual(seen, { code: { $in: ['DIV_13'] } });
});

test('the source facade only reads projected divisions and sees additions on the next read', async () => {
  let documents = [
    { _id: 'ten', code: 'DIV_10', name: 'Division 10', type: 'standard', timezone: 'America/Los_Angeles', active: true, privateField: 'not-for-the-client' },
    { _id: 'two', code: 'DIV_2', name: 'Division 2', type: 'uber', active: false },
  ];
  let clientCreations = 0;
  let reads = 0;
  let closes = 0;
  const directory = createDivisionDirectory({
    uri: 'mongodb://unused.example/source', databaseName: 'explicit_source',
    createClient(uri, options) {
      clientCreations++;
      assert.equal(uri, 'mongodb://unused.example/source');
      assert.equal(options.retryWrites, false);
      assert.equal(options.readPreference, 'primary');
      // This fake intentionally has no mutation, model, or index methods.
      return {
        db(name) {
          assert.equal(name, 'explicit_source');
          return { collection(name) {
            assert.equal(name, 'divisions');
            return { find(filter, options) {
              reads++;
              assert.deepEqual(filter, {});
              assert.deepEqual(options.projection, { _id: 1, code: 1, name: 1, type: 1, timezone: 1, active: 1 });
              assert.equal(options.maxTimeMS, 5000);
              return { async toArray() { return documents; } };
            } };
          } };
        },
        async close() { closes++; },
      };
    },
  });
  const first = await directory.listDivisions();
  assert.deepEqual(first.map(division => division.id), ['two', 'ten']);
  assert.equal(first[0].active, false);
  assert.ok(!JSON.stringify(first).includes('privateField'));
  assert.ok(!JSON.stringify(first).includes('not-for-the-client'));
  documents = [...documents, { _id: 'three', code: 'DIV_3', name: 'Division 3', type: 'standard', active: true }];
  assert.deepEqual((await directory.listDivisions()).map(division => division.id), ['two', 'three', 'ten']);
  assert.equal(reads, 2);
  assert.equal(clientCreations, 1);
  await directory.close();
  assert.equal(closes, 1);
  assert.deepEqual(Object.keys(directory), ['listDivisions', 'close']);
});

test('an explicit source database is required; no fallback to the project store or default test DB', async () => {
  let created = false;
  const createClient = () => { created = true; };
  for (const settings of [{ uri: '' }, { uri: 'mongodb://unused.example', databaseName: '' }]) {
    await assert.rejects(createDivisionDirectory({ ...settings, createClient }).listDivisions(), /not configured/);
  }
  assert.equal(created, false);
});

test('missing optional division fields get readable labels without excluding the record', async () => {
  const directory = createDivisionDirectory({
    uri: 'mongodb://unused.example', databaseName: 'source',
    createClient: () => ({ db: () => ({ collection: () => ({ find: () => ({ toArray: async () => [{ _id: 'new', code: 'DIV_22', name: ' ', type: null }] }) }) }) }),
  });
  assert.deepEqual(await directory.listDivisions(), [{ id: 'new', code: 'DIV_22', name: 'DIV_22', serviceType: 'other', timezone: '', active: true }]);
});
