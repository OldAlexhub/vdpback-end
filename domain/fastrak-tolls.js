import { createHash } from 'node:crypto';
import { sunpassExpenseCents } from './sunpass-tolls.js';

const key=value=>String(value||'').trim().toUpperCase();
const token=value=>key(value).replace(/[^A-Z0-9]/g,'');
const states=new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
export const fastrakPlate=value=>{const text=key(value),suffix=text.match(/-([A-Z]{2})$/);return token(suffix&&states.has(suffix[1])?text.slice(0,-3):text);};
const time=value=>{
  const match=String(value||'').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if(!match)return null;
  let hour=Number(match[1]);if(hour>(match[4]?12:23)||match[4]&&hour<1||Number(match[2])>59||Number(match[3]||0)>59)return null;
  if(match[4])hour=hour%12+(match[4].toUpperCase()==='PM'?12:0);
  return `${String(hour).padStart(2,'0')}:${match[2]}:${match[3]||'00'}`;
};
const absent=value=>value==null||String(value).trim()===''||String(value).trim()==='-';
export function fastrakExpenseCents(row){
  const debit=absent(row.debit)?null:sunpassExpenseCents(row.debit),credit=absent(row.credit)?null:sunpassExpenseCents(row.credit);
  if(!absent(row.debit)&&debit===null||!absent(row.credit)&&credit===null||absent(row.debit)&&absent(row.credit))return null;
  const value=-(debit||0)+(credit||0);return Number.isSafeInteger(value)?value:null;
}
const stamp=row=>[row.ingested_at||row.created_at,row.master_loaded_at].map(value=>value&&Number.isFinite(+new Date(value))?new Date(value).toISOString():'').join('|');
const signature=row=>JSON.stringify([row.date,time(row.transaction_time),token(row.toll_tag_plate),key(row.entry_date_time),key(row.entry_plaza),key(row.entry_lane),key(row.exit_plaza),key(row.exit_lane)]);

export function prepareFastrakTolls(snapshot,identities,raw){
  if(raw.fastrakPrepared)return raw;
  const groups=new Map();
  for(const row of [...(raw.fastrak||[]),...(raw.fastrakTransactions||[]).map(row=>({...row,dailySource:true}))]){
    const identity=row.toll_tag_plate&&row.date&&time(row.transaction_time)?signature(row):row.row_key||signature(row);
    groups.set(identity,[...(groups.get(identity)||[]),row]);
  }
  const fastrak=[];
  for(const [identity,versions] of groups){
    const daily=versions.filter(row=>row.dailySource),newest=(daily.length?daily:versions).map(stamp).sort().at(-1);
    const latest=(daily.length?daily:versions).filter(row=>stamp(row)===newest);
    const values=new Set(latest.map(fastrakExpenseCents)),row=latest[0];
    const matchedSources=(raw.tollVehicles||[]).filter(vehicle=>token(vehicle.tollPass)&&token(vehicle.tollPass)===token(row.toll_tag_plate)
      || token(vehicle.plate)&&token(vehicle.plate)===fastrakPlate(row.toll_tag_plate));
    const linkedIds=identities.filter(link=>link.kind==='vehicle'&&link.entityId&&matchedSources.some(vehicle=>key(vehicle.id)===key(link.sourceId))).map(link=>link.entityId);
    const legacyIds=versions.map(item=>identities.find(link=>link.kind==='vehicle'&&key(link.sourceId)===key(item.fleet_id))?.entityId).filter(Boolean);
    const matches=(snapshot.vehicles||[]).filter(vehicle=>token(vehicle.plate)&&token(vehicle.plate)===fastrakPlate(row.toll_tag_plate)||linkedIds.includes(vehicle.id)||legacyIds.includes(vehicle.id));
    const candidateVehicleIds=[...new Set([...matches.map(vehicle=>vehicle.id),...linkedIds,...legacyIds])];
    if(row.dailySource&&!candidateVehicleIds.length)continue;
    const vehicleNames=matches.map(vehicle=>vehicle.name).join(', ');
    const reason=values.size>1?'Conflicting amounts in the latest copies of this FasTrak toll.'
      :values.has(null)?'FasTrak debit or credit amount is missing or unreadable.'
        :candidateVehicleIds.length>1?'The FasTrak plate or toll tag matches conflicting warehouse vehicles.'
          :snapshot.division?.code==='DIV_13'&&candidateVehicleIds.length===1?null
          :`FasTrak toll${time(row.transaction_time)?` at ${time(row.transaction_time)}`:''}${vehicleNames?` for vehicle ${vehicleNames}`:''} has no confirmed driver and trip-time match.`;
    fastrak.push({...row,row_key:createHash('sha256').update(identity).digest('hex').slice(0,24),
      reference:[row.date,time(row.transaction_time),row.toll_tag_plate].filter(Boolean).join(' / ')||row.row_key,
      candidate_vehicle_ids:candidateVehicleIds,vehicleNames,amount_cents:values.size===1?[...values][0]:null,review_reason:reason,
      sourceEvidence:{reportedDebit:row.debit,reportedCredit:row.credit,tagOrPlate:row.toll_tag_plate,transactionTime:row.transaction_time,
        importedAt:row.ingested_at||row.created_at,matchingVehicles:matchedSources.map(vehicle=>({sourceId:vehicle.id,plate:vehicle.plate,tollPass:vehicle.tollPass,reportedAt:vehicle.request_date}))}});
  }
  return {...raw,fastrak,fastrakPrepared:true};
}
