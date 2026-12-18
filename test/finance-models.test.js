import test from 'node:test';
import assert from 'node:assert/strict';
import { openMongoFinanceModels } from '../db/mongo-finance-models.js';
import { createProjectDatabase } from '../db/project-database.js';
import { encodeProjectState } from '../db/project-state-codec.js';
import { financeDocuments, financeValue, FINANCE_META } from '../db/finance-models.js';
import { planFinanceModels, migrateFinanceModels } from '../db/finance-model-migration.js';
import { createSourceSync } from '../domain/source-sync.js';
import { modelMongo } from './fixtures/model-mongo.js';
import { randomBytes } from 'node:crypto';

const config = { uri:'mongodb://fixture/finance',sourceUri:'mongodb://source/warehouse',sourceDatabaseName:'warehouse' };
const statement = (id, provider='provider') => ({id,version:1,division:{id:'division',code:'DIV_13'},provider:{id:provider,name:provider},payee:{id:provider,type:'provider',name:provider},
  cycle:{id:'cycle'},contentHash:'hash-'+id,weekly:[],operators:[],adjustments:[],financial:{status:'available'},calculation:{knownSubtotalCents:100,gaps:[]},activity:{serviceRecords:1}});

test('native models round-trip supported objects without JSON blobs and reject unmodeled data',()=>{
  const row=financeDocuments('users',[{id:'user',username:'reviewer',role:'staff',permissions:['assets.view']}])[0];
  assert.equal(row.username,'reviewer');assert.equal(row.json,undefined);assert.deepEqual(financeValue(row),{id:'user',username:'reviewer',role:'staff',permissions:['assets.view']});
  assert.throws(()=>financeDocuments('unreviewed',[{id:'x'}]),/Unknown Finance model/);
  assert.throws(()=>financeDocuments('users',[{id:'x'},{id:'x'}]),/Duplicate/);
});

test('native account transactions preserve other models and survive reopen; statements read only the selected body',async()=>{
  const fake=modelMongo(), storage=await openMongoFinanceModels(config,fake), database=createProjectDatabase(storage);
  await database.seedStaff({username:'accounting',password:'fixture-password'});
  const user=await database.findUser('accounting','staff'); assert.equal(user.username,'accounting');
  assert.equal([...fake.tables.get('compass_finance_users').values()][0].passwordHash,user.passwordHash);
  await storage.update(state=>({...state,statements:[statement('one'),statement('two','other')],calculationRevisions:[{id:'hours',kind:'contract_hours',weeklyHours:50}]}),['statements','calculationRevisions']);
  fake.reads.length=0;
  const scoped=await storage.read(['statements'],{ids:['one']},{summary:true});
  assert.deepEqual(scoped.statements.map(row=>row.id),['one']);
  assert.ok(fake.reads.filter(row=>row.name==='compass_finance_statements').every(row=>row.ids.every(id=>id==='one')));
  await storage.update(state=>({...state,users:state.users.map(row=>({...row,displayName:'Accounting'}))}),['users']);
  const reopened=await openMongoFinanceModels(config,fake);
  assert.equal((await reopened.read(['calculationRevisions'])).calculationRevisions[0].weeklyHours,50);
  assert.equal((await reopened.read(['statements'])).statements.length,2);
  await assert.rejects(storage.update(state=>({...state,statements:[]}),['users']),/declared scope/);
  await assert.rejects(storage.update(state=>({...state,statements:[statement('two')]}),['statements'],{ids:['one']}),/selected record scope/);
  assert.equal((await storage.read(['statements'],{ids:['two']})).statements[0].payee.id,'other');
});

test('model startup refuses automatic conversion of legacy users or accounting data',async()=>{
  const fake=modelMongo();fake.tables.set('compass_finance_state',encodeProjectState({version:1,users:[{id:'original'}]}));
  await assert.rejects(openMongoFinanceModels(config,fake),error=>error.code==='FINANCE_MIGRATION_REQUIRED');
  assert.equal(fake.writes.length,0);assert.equal(fake.tables.has(FINANCE_META)&&fake.tables.get(FINANCE_META).size,0);
});

test('native statement workflow updates one draft, invalidates its review and keeps a released body fixed',async()=>{
  const fake=modelMongo(),storage=await openMongoFinanceModels(config,fake),database=createProjectDatabase(storage),actor={id:'accounting',role:'staff',username:'accounting'};
  await storage.update(state=>({...state,users:[{id:'provider-account',role:'provider',username:'provider',links:[{divisionId:'division',providerId:'provider'}]}]}),['users']);
  const first=await database.saveStatement(statement('input'),actor);
  await database.reviewStatement('division',{statementId:first.id,contentHash:first.contentHash},actor);
  const changed=await database.saveStatement({...statement('input'),contentHash:'changed'},actor);
  assert.equal(changed.id,first.id);assert.equal(fake.tables.get('compass_finance_statements').size,1);
  assert.equal((await database.statementQueue('division','cycle'))[0].review,null);
  const review=await database.reviewStatement('division',{statementId:changed.id,contentHash:changed.contentHash},actor);
  const [release] = await database.releaseStatements('division',[{statementId:changed.id,reviewId:review.id}],actor);
  const next=await database.saveStatement({...statement('input'),contentHash:'after-release'},actor);
  assert.notEqual(next.id,changed.id);
  const newer = await database.saveStatement({...statement('input'),contentHash:'after-release-updated',
    calculation:{knownSubtotalCents:250,gaps:[]}},actor);
  const review2 = await database.reviewStatement('division',{statementId:newer.id,contentHash:newer.contentHash},actor);
  const approval = await database.approveStatement(release.id,[{divisionId:'division',providerId:'provider'}],{id:'provider-account',role:'provider',username:'provider'});
  const [final] = await database.statementQueue('division','cycle');
  assert.equal(final.id,changed.id);
  assert.equal(final.readiness.amountCents,100);
  assert.equal(final.readyForPayment,true);
  await assert.rejects(database.releaseStatements('division',[{statementId:newer.id,reviewId:review2.id}],actor),/ready for payment/);
  await assert.rejects(database.postStatementAdjustment('division',{statementId:newer.id},actor),/ready for payment/);
  await assert.rejects(database.saveStatementHoursCorrection('division',{statementId:newer.id},actor),/ready for payment/);
  const event = await database.reopenStatement('division',release.id,{approvalId:approval.id,reason:'Updated trip records'},actor);
  assert.equal(event.draftId,newer.id);
  const restarted = createProjectDatabase(await openMongoFinanceModels(config,fake));
  const [open] = await restarted.statementQueue('division','cycle');
  assert.equal(open.id,newer.id);
  assert.equal(open.readyForPayment,false);
  assert.equal(open.readiness.amountCents,250);
  assert.equal(open.review,null);
  await assert.rejects(restarted.releaseStatements('division',[{statementId:newer.id,reviewId:review2.id}],actor),/current accounting review/);
  assert.equal(fake.tables.get('compass_finance_statements').size,2);
  assert.deepEqual(await database.getStatement('division',changed.id),changed);
});

test('reviewed migration consolidates unreleased drafts, keeps released bodies and amendments, and backs up before writing',async()=>{
  const old=statement('old'), current={...statement('current'),version:2}, fixed=statement('fixed','fixed-provider');
  const state={version:1,users:[{id:'user',username:'accounting',role:'staff',passwordHash:'test-hash'}],statements:[old,current,fixed],
    statementHeads:[{stream:'division:provider:provider:cycle',statementId:'current'}],statementReleases:[{id:'release',statementId:'fixed'}],calculationRevisions:[{id:'hours',kind:'contract_hours',weeklyHours:50}]};
  const rows=[...encodeProjectState(state).values()],plan=planFinanceModels(rows),fake=modelMongo();fake.tables.set('compass_finance_state',new Map(rows.map(row=>[row._id,row])));
  assert.equal(plan.preview.supersededDrafts,1);assert.deepEqual(plan.after.statements,[current,fixed]);
  const backup=[];await assert.rejects(migrateFinanceModels(fake.db,plan),/Stop Finance/);
  await migrateFinanceModels(fake.db,plan,{importsStopped:true,backup:async row=>{assert.equal(fake.writes.length,0);backup.push(row);}});
  assert.equal(backup.length,rows.length);assert.equal(fake.tables.get('compass_finance_state').size,rows.length);
  const storage=await openMongoFinanceModels(config,fake);assert.deepEqual(await storage.read(),plan.after);
  await assert.rejects(migrateFinanceModels(fake.db,plan,{importsStopped:true,backup:async()=>{}}),/already initialized/);
});

test('current result caching replaces changed data atomically, reuses unchanged results and survives restart without source reads',async()=>{
  const fake=modelMongo(),storage=await openMongoFinanceModels(config,fake),store=await storage.sourceSyncStore();let calls=0,value=1;
  let sync=createSourceSync({store}),reader=sync.reader('division-data',async()=>{calls++;return [{id:'one',value}];});
  assert.deepEqual(await reader({divisionId:'division'}),[{id:'one',value:1}]);
  for(value=2;value<=5;value++)await sync.fresh(()=>reader({divisionId:'division'}));
  assert.equal(fake.tables.get('compass_finance_cache_feeds').size,1);assert.equal(fake.tables.get('compass_finance_cache_bodies').size,1);
  assert.equal(fake.tables.has('compass_finance_source_records'),false);
  const before=fake.writes.filter(row=>row.name==='compass_finance_cache_bodies').length;value=5;
  await sync.fresh(()=>reader({divisionId:'division'}));assert.equal(fake.writes.filter(row=>row.name==='compass_finance_cache_bodies').length,before);
  sync=createSourceSync({store});reader=sync.reader('division-data',async()=>{throw new Error('must use stored result');});
  assert.deepEqual(await reader({divisionId:'division'}),[{id:'one',value:5}]);assert.equal(calls,6);
});

test('holiday replay can reuse the same saved financial scope after its draft retains a toll', async () => {
  const fake = modelMongo(), storage = await openMongoFinanceModels(config, fake), store = await storage.sourceSyncStore();
  const namespace = 'orion-finance-v5:endpoint-v1:fixture:load';
  const scope = { divisionCode: 'DIV_13', includeLeaseCharges: true, period: { from: '2026-11-16', to: '2026-11-29' }, vehicleIds: ['vehicle'] };
  const original = { sunpassTransactions: [{ transaction_number: 'verified', amount: '2.26' }], orion: [{ bonusAmount: 100 }] };
  const sync = createSourceSync({ store });
  let liveCalls = 0;
  const read = sync.reader(namespace, async () => { liveCalls++; return original; });
  await read([{ ...scope, retainedTransactionIds: [] }]);
  const replay = references => sync.savedOnly(() => read([{ ...scope, retainedTransactionIds: references }]));
  assert.deepEqual(await replay(['verified']), original);
  await assert.rejects(replay(['unverified']), /Stored calculation inputs are incomplete/);
  await assert.rejects(sync.savedOnly(() => read([{ ...scope, vehicleIds: ['other'], retainedTransactionIds: ['verified'] }])), /Stored calculation inputs are incomplete/);
  assert.equal(liveCalls, 1);
});

test('migration stops before any write when backup fails, and rejects changed originals',async()=>{
  const rows=[...encodeProjectState({version:1,users:[{id:'user'}]}).values()],plan=planFinanceModels(rows),fake=modelMongo();
  fake.tables.set('compass_finance_state',new Map(rows.map(row=>[row._id,row])));
  await assert.rejects(migrateFinanceModels(fake.db,plan,{importsStopped:true,backup:async()=>{throw new Error('backup unavailable');}}),/backup unavailable/);
  assert.equal(fake.writes.length,0);
  fake.tables.get('compass_finance_state').get(rows[0]._id).changed=true;
  await assert.rejects(migrateFinanceModels(fake.db,plan,{importsStopped:true,backup:async()=>{}}),/data changed/);
  assert.equal(fake.writes.length,0);
});

test('current cache removes surplus chunks and reads one atomic revision across a concurrent refresh',async()=>{
  const fake=modelMongo(),storage=await openMongoFinanceModels(config,fake),store=await storage.sourceSyncStore();
  let value=randomBytes(4500000).toString('base64');
  const sync=createSourceSync({store}),reader=sync.reader('large-fixture',async()=>({value}));
  await reader({divisionId:'division'});
  const old=(await store.listFeeds())[0];assert.ok(old.chunkCount>1);
  value='small';await sync.fresh(()=>reader({divisionId:'division'}));
  assert.equal(fake.tables.get('compass_finance_cache_bodies').size,1);
  const current=await store.readResult(old);assert.equal(current.result.value,'small');assert.notEqual(current.hash,old.hash);
  const row=[...fake.tables.get('compass_finance_cache_bodies').values()][0];row.hash='corrupt';
  await assert.rejects(store.readResult(old),/changed during the read/);
});

test('summary reads preserve Compass mismatch notices in consolidated recipient sections',async()=>{
  const fake=modelMongo(),storage=await openMongoFinanceModels(config,fake),database=createProjectDatabase(storage);
  const draft=statement('joined');draft.recipientSections=[{...statement('section'),weekly:[{from:'2026-11-23',commitment:{compassComparison:{status:'different'}}}]}];
  await storage.update(state=>({...state,statements:[draft],statementHeads:[{stream:'division:provider:provider:cycle',statementId:'joined'}]}),['statements','statementHeads']);
  const queue=await database.statementQueue('division','cycle');assert.equal(queue[0].compassHoursReview,true);
  assert.equal((await storage.read(['statements'],{ids:['joined']},{summary:true})).statements[0].recipientSections[0].weekly[0].commitment.compassComparison.status,'different');
});

test('the queue distinguishes waiting for an assignment from an actual hours difference', async () => {
  const fake = modelMongo(), storage = await openMongoFinanceModels(config, fake), database = createProjectDatabase(storage);
  const statements = ['awaiting_assignment', 'unavailable', 'matching', 'different'].map(status => ({
    ...statement(status, status), weekly: [{ from: '2026-11-23', commitment: { compassComparison: { status } } }],
  }));
  await storage.update(state => ({ ...state, statements, statementHeads: statements.map(row => ({
    stream: `division:provider:${row.id}:cycle`, statementId: row.id,
  })) }), ['statements', 'statementHeads']);
  const queue = await database.statementQueue('division', 'cycle');
  assert.equal(queue.length, 4);
  assert.deepEqual(queue.filter(row => row.compassHoursReview).map(row => row.id), ['different']);
});

test('older summary metadata retains the draft incentive policy without rewriting the statement',()=>{
  const old = statement('old');
  old.calculation.additionalServicePolicy='div13_core_first_v1';
  const [row]=financeDocuments('statements',[old]);
  delete row.__finance.summary.calculation.additionalServicePolicy;
  assert.equal(financeValue(row,true).calculation.additionalServicePolicy,'div13_core_first_v1');
  assert.deepEqual(financeValue(row),old);
});

test('a staff adjustment and its audit record survive reopening without clearing missing source data', async () => {
  const fake = modelMongo(), storage = await openMongoFinanceModels(config,fake);
  const draft = { ...statement('one'), status:'draft', cycle:{id:'cycle',startDate:'2026-11-16',endDate:'2026-11-29'},
    totals:{creditsCents:null,deductionsCents:null},financial:{status:'unavailable'},
    calculation:{knownSubtotalCents:null,gaps:[{code:'financial_unavailable'}]} };
  await storage.update(state => ({...state, statements:[draft,statement('two','other')],
    statementHeads:[{stream:'division:provider:provider:cycle',statementId:draft.id}]}),['statements','statementHeads']);
  const input = {statementId:draft.id,contentHash:draft.contentHash,payeeType:'provider',payeeId:'provider',
    kind:'credit',date:'2026-11-24',amountCents:875,description:'Parking reimbursement'};
  await createProjectDatabase(storage).postStatementAdjustment('division',input,{id:'staff',username:'Accounting'});
  const reopened = createProjectDatabase(await openMongoFinanceModels(config,fake));
  const [entry] = await reopened.getStatementAdjustments('division','cycle');
  const persisted = await reopened.getStatement('division',draft.id);
  assert.equal(entry.createdBy.id,'staff');
  assert.deepEqual(persisted.adjustmentIds,[entry.id]);
  assert.equal(persisted.adjustments[0].amountCents,875);
  assert.deepEqual(persisted.calculation,draft.calculation);
  assert.equal(persisted.totals.creditsCents,null);
  assert.deepEqual(await reopened.getStatement('division','two'),statement('two','other'));
});
