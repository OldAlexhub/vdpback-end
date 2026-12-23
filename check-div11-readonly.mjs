import dotenv from 'dotenv';
import {createDivisionDirectory} from './db/source-divisions.js';
import {createWarehouseSource} from './db/source-warehouse.js';
import {createCompassPerformanceSource} from './db/source-compass-performance.js';
dotenv.config({path:new URL('.env',import.meta.url),quiet:true});
const source={uri:process.env.MONGO_URL_READ_ONLY,databaseName:process.env.MONGO_READ_ONLY_DATABASE};
const dir=createDivisionDirectory({...source,divisionCodes:['DIV_11']});
const api=createCompassPerformanceSource(), wh=createWarehouseSource({...source,performanceSource:api});
try{
const [{id}]=await dir.listDivisions();
for(const [from,to] of [['2026-12-14','2026-12-20'],['2026-11-30','2026-12-13'],['2026-11-16','2026-11-29'],['2026-10-01','2026-11-15']]){
 const rows=await api.load(id,{from,to});
 console.log({from,to,count:rows.length,trips:rows.reduce((a,r)=>a+(r.trips||0),0),latest:rows.map(r=>r.date).sort().at(-1),lastTrips:rows.filter(r=>r.trips>0).map(r=>r.date).sort().at(-1)});
 if(rows.some(r=>r.trips>0))break;
}
const s=await wh.loadSnapshot(id,{from:'2026-12-21',to:'2026-12-23'});
console.log({d11Providers:s.providers.length,d11Operators:s.operators.length,d11Entries:s.entries.length,d11Performance:s.compassPerformance?.length});
}catch(e){console.log('Verification incomplete',e.name)}
finally{await dir.close();await wh.close()}
