import dotenv from 'dotenv';
import mongoose from 'mongoose';
import {createDivisionDirectory} from './db/source-divisions.js';
import {createWarehouseSource} from './db/source-warehouse.js';
import {createCompassPerformanceSource} from './db/source-compass-performance.js';
import {createSqlWarehouseSource} from './db/source-warehouse-sql.js';
import {projectMongoConfig} from './db/project-mongo-config.js';
import {unpackCurrentResult} from './db/current-source-cache.js';
import {WORKSPACE_DIVISION_CODES as codes} from './domain/workspace-scope.js';
dotenv.config({path:new URL('.env',import.meta.url),quiet:true});
const env=process.env, source={uri:env.MONGO_URL_READ_ONLY,databaseName:env.MONGO_READ_ONLY_DATABASE};
const log=x=>console.log(JSON.stringify(x));
const dir=createDivisionDirectory({...source,divisionCodes:codes});
const api=createCompassPerformanceSource(), warehouse=createWarehouseSource({...source,performanceSource:api});
const sql=createSqlWarehouseSource({env});
const period={from:'2026-12-21',to:'2026-12-23'};
async function project(divs){
 let client;
 try{
 const cfg=projectMongoConfig({uri:env.MONGO_URL_PROJECT_DATABASE,databaseName:env.MONGO_PROJECT_DATABASE,sourceUri:source.uri,sourceDatabaseName:source.databaseName});
 client=new mongoose.mongo.MongoClient(cfg.uri,{retryWrites:false,serverSelectionTimeoutMS:9000,maxPoolSize:2});
 const db=client.db(cfg.databaseName);
 const status=await db.collection('compass_finance_cache_status').findOne({_id:'reconciliation'},{projection:{lastSuccessAt:1,lastReconciledSlot:1,completedAt:1,startedAt:1,running:1,failed:1,checked:1,changed:1},maxTimeMS:7000});
 log({status});
 const feeds=db.collection('compass_finance_cache_feeds');
 const rows=await feeds.find({namespace:/^(compass-performance-|reports-v|sql-rosters-|orion-finance-)/},{projection:{namespace:1,checkedAt:1,changedAt:1,lastError:1,'query.divisionId':1,'query.divisionCode':1,'query.period':1,hash:1,chunkCount:1,jsonBytes:1,encoding:1,compressedBytes:1},maxTimeMS:10000}).limit(10000).toArray();
 log({feeds:rows.length, types:[...new Set(rows.map(r=>r.namespace.split(':')[0]))]});
 const heads=await db.collection('compass_finance_statements').aggregate([{$match:{'division.code':{$in:codes}}},{$group:{_id:'$division.code',count:{$sum:1},cycle:{$max:'$cycle.endDate'},saved:{$max:{$ifNull:['$updatedAt','$createdAt']}}}}],{maxTimeMS:10000}).toArray();
 log({heads});
 for(const {id,code} of divs){
 const list=rows.filter(r=>{const q=Array.isArray(r.query)?r.query[0]:r.query;return q?.divisionId===id||q?.divisionCode===code});
 const latest=prefix=>list.filter(r=>r.namespace.startsWith(prefix)).sort((a,b)=>(b.query?.period?.to||'').localeCompare(a.query?.period?.to||'')||b.checkedAt.localeCompare(a.checkedAt))[0];
 const comp=latest('compass-performance-'),report=latest('reports-v'),roster=latest('sql-rosters-'),finance=latest('orion-finance-');
 let cached;
 if(comp){try{const body=unpackCurrentResult(comp,await db.collection('compass_finance_cache_bodies').find({feedId:comp._id},{maxTimeMS:8000}).limit(17).toArray()).result;cached={records:body.length,trips:body.reduce((a,r)=>a+(r.trips||0),0),last:body.map(r=>r.date).sort().at(-1)}}catch{cached='unverified'}}
 log({saved:code,n:list.length,requested:comp?.query.period,checked:comp?.checkedAt,cached,report:report?.query.period?.to,sql:roster?.checkedAt,finance:finance?.checkedAt,errors:list.filter(x=>x.lastError).length});
 }
 }catch(e){log({project:'unavailable',kind:e.name})}finally{await client?.close()}
}
async function live(divs){
 for(const {code,id} of divs){
 try{const a=await warehouse.loadPublishedActivity(id,period); const rows=a.performance;
 log({live:code,records:rows.length,trips:rows.reduce((a,r)=>a+(r.trips||0),0),last:rows.map(r=>r.date).sort().at(-1),duties:a.duties.length,sources:[...new Set(rows.map(r=>r.source))]})}
 catch(e){log({live:code,failed:e.name})}
 }
}
async function roster(divs){
 for(const {code,id} of divs){
 try{const rows=await sql.loadRoster({kind:'operators',divisionId:id});log({sql:code,operators:new Set(rows.map(r=>r._id)).size,lastImport:rows.map(r=>new Date(r.ingested_at)).filter(x=>isFinite(+x)).sort((a,b)=>b-a)[0]})}
 catch(e){log({sql:code,failed:e.name});if(code===divs[0].code)break}
 }
}
try{const divs=await dir.listDivisions().catch(()=>[]);log({divisions:divs.map(r=>[r.code,r.serviceType,r.active])});await Promise.all([project(divs),live(divs),roster(divs)])}catch(e){log({failed:e.name})}finally{await dir.close();await warehouse.close()}
