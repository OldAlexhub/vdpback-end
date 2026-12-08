import { createHash } from 'node:crypto';
import { currentCalendarDate } from './pay-cycles.js';

export class InvoiceError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const INVOICE_TEMPLATE = { id: 'div13-overflow-v1', sha256: 'b8c7040972142af5df147ca20700df5a140a73c5c5173e6a6cb3afb029c720cf' };
export const BILLING_FIELDS = [
  { key: 'shortTrips', label: 'Trips up to 3 miles', row: 12, metricRow: 2, rate: '26.00', unit: 'trip' },
  { key: 'middleTrips', label: 'Trips over 3 through 8 miles', row: 13, metricRow: 3, rate: '33.00', unit: 'trip' },
  { key: 'longTrips', label: 'Trips over 8 miles', row: 14, metricRow: 4, rate: '33.00', unit: 'trip' },
  { key: 'excessMiles', label: 'Miles beyond 8 on completed trips', row: 15, metricRow: 5, rate: '2.40', unit: 'mile' },
  { key: 'eligibleUnfulfilled', label: 'Eligible rider / CapMetro-fault unfulfilled trips', row: 16, rate: '20.00', unit: 'trip' },
];
export const METRIC_FIELDS = [
  ['offered',7,'Total offered trips','count'], ['accepted',8,'Total accepted trips','count'], ['fulfilled',9,'Total fulfilled trips','count'],
  ['passengers',11,'Passengers transported','count'], ['revenueHours',12,'Revenue hours','decimal'], ['revenueMiles',13,'Revenue miles','decimal'],
  ['lateTrips',14,'Pickups more than 15 minutes late','count'], ['noRiderFault',16,'No-show / cancelled / missed trips, no rider fault','count'],
  ['satisfaction',17,'Customer satisfaction score','decimal'], ['complaints',18,'Customer complaints','count'], ['compliments',20,'Customer compliments','count'],
  ['accidents',21,'Vehicle accidents','count'], ['lateIncidents',23,'Accidents / incidents reported after 24 hours','count'],
  ['lateDaily',24,'Late daily reporting','count'], ['lateMonthly',25,'Late monthly reporting','count'], ['latePlans',26,'Late corrective action plans','count'],
  ['drivers',38,'Drivers in service','count'], ['terminated',39,'Drivers terminated','count'], ['hired',40,'Drivers hired','count'],
  ['certifiedVehicles',41,'Vehicles certified','count'], ['appearance',42,'Staffing appearance violations','count'],
].map(([key,row,label,type]) => ({key,row,label,type}));
export const PDC_FIELDS = [
  ['fulfillment',10,'Trip fulfillment incentive / PDC'], ['otp',15,'Pickup performance incentive / PDC'],
  ['daily',24,'Late daily reporting PDC'], ['monthly',25,'Late monthly reporting PDC'], ['plans',26,'Corrective action plan PDC'],
].map(([key,row,label]) => ({key,row,label}));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const numeric = v => (typeof v === 'number' || typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v.trim())) && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
const sid = v => v == null ? '' : String(v._id || v);
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);
const round = value => Math.round((value + Number.EPSILON) * 100) / 100;

export function invoicePeriod(month, now = new Date()) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InvoiceError('Choose an invoice month.');
  const from = `${month}-01`, to = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 0)).toISOString().slice(0,10);
  if (from < '2026-10-01' || from > currentCalendarDate(now)) throw new InvoiceError('Choose a month from October 2026 through the current month.');
  return { from, to };
}
export function defaultInvoice(month, now = new Date()) {
  return { month, contractor: 'Big Star Transit, LLC', contractNumber: '500338 / PO 627444', invoiceNumber: '', invoiceDate: currentCalendarDate(now),
    address: '6060 NC Expressway', address2: 'Dallas, Texas 75206', representative: '', purchaseOrder: '627444', poLine: '',
    rates: Object.fromEntries(BILLING_FIELDS.map(field => [field.key,field.rate])), quantities: {}, metrics: {}, pdcs: {},
    serviceCode: '620', pdcCode: '920', fares: [], incidents: [], faresComplete: false, incidentsComplete: false,
    notes: '', reviewNote: '', reviewed: false };
}

// Only published Pivit ledger rows reconciled to canonical dated facts qualify.
// Raw collections can enrich older publications only when they are not newer
// than that publication. No current-roster ownership or source writes occur.
export function buildInvoiceEvidence(snapshot, batches) {
  const facts = snapshot.facts.filter(f => f.source === 'pivit');
  const candidates = [], issues = [], publications = [], reportedStatuses = new Map();
  const canonical = v => snapshot.operatorAliases?.[sid(v)] || sid(v);
  const factTrips = new Map();
  for (const batch of batches) {
    if (!batch.publishedAt || batch.serviceDate < snapshot.period.from || batch.serviceDate > snapshot.period.to) continue;
    publications.push({ id: sid(batch), date: batch.serviceDate, publishedAt: batch.publishedAt });
    const raw = new Map();
    for (const t of batch.trips || []) { const key = String(t.tripNumber); raw.set(key,[...(raw.get(key)||[]),t]); }
    const rawSafe = !batch.publicationWarning && batch.collectedAt && +new Date(batch.collectedAt) <= +new Date(batch.publishedAt);
    for (const row of batch.publishedLedgerRows || []) {
      for (const trip of row.tripRecords || []) if (trip.sourceTripId) {
        const key=`${batch.serviceDate}:${trip.sourceTripId}`;
        if(!reportedStatuses.has(key))reportedStatuses.set(key,new Set());
        reportedStatuses.get(key).add(trip.tripStatus);
      }
      const matches = facts.filter(f => f.date === batch.serviceDate && f.operatorId === canonical(row.operator) && f.providerId === sid(row.provider)
        && (f.dutyId && row.runCutDay ? f.dutyId === sid(row.runCutDay) : f.sourceDutyId && f.sourceDutyId === row.sourceDutyId));
      if (matches.length !== 1) {
        // Pivit legitimately retains unassigned cancellations/no-shows without
        // a performed-duty KPI. They do not invalidate completed trip totals.
        if (row.tripRecords?.some(trip=>trip.tripStatus==='performed')) issues.push({date:batch.serviceDate,field:'Published duty',message:'Completed trip records do not have a unique canonical duty.'});
        continue;
      }
      const fact = matches[0];
      for (const t of row.tripRecords || []) {
        if (!t.sourceTripId) { issues.push({date:fact.date,field:'Trip number',message:'A published trip has no stable number.'}); continue; }
        const copies=raw.get(String(t.sourceTripId))||[], one=copies.length && new Set(copies.map(t=>JSON.stringify(t))).size===1 ? copies[0] : null;
        const field=(pinned,original) => Object.hasOwn(t,pinned) ? t[pinned] : rawSafe && one ? one[original] : null;
        const trip={ id:`${fact.date}:${t.sourceTripId}`, reference:String(t.sourceTripId), date:fact.date, factId:fact.id, operatorId:fact.operatorId,
          providerId:fact.providerId, dutyId:fact.dutyId || fact.sourceDutyId, route:fact.route, status:t.tripStatus,
          miles:numeric(field('googleCalculatedMileage','googleCalculatedMileage')), passengers:numeric(field('passengerCount','numPassengers')),
          scheduledPickupAt:field('scheduledPickupAt','scheduledPUTime') || null, actualPickupAt:field('actualPickupAt','arriveAtPickupTime') || null,
          acceptedAt:rawSafe && one ? one.tripAcceptTime || null : null, publicationId:sid(batch) };
        candidates.push(trip);
        if(!factTrips.has(fact.id))factTrips.set(fact.id,new Set());
        if(t.tripStatus==='performed')factTrips.get(fact.id).add(trip.id);
      }
    }
  }
  for(const [key,statuses] of reportedStatuses)if(statuses.size>1)issues.push({date:key.slice(0,10),reference:key.slice(11),field:'Conflicting trip',message:'Published copies disagree on trip status.'});
  const grouped=new Map();
  for(const trip of candidates) grouped.set(trip.id,[...(grouped.get(trip.id)||[]),trip]);
  const trips=[];
  for(const copies of grouped.values()) {
    if(new Set(copies.map(({publicationId,...t})=>JSON.stringify(t))).size!==1) issues.push({date:copies[0].date,reference:copies[0].reference,field:'Conflicting trip',message:'Published copies disagree on duty, status, mileage or passenger data.'});
    else trips.push(copies[0]);
  }
  const completed=trips.filter(t=>t.status==='performed');
  const mismatched=facts.filter(f=>f.completedTrips==null || f.completedTrips !== (factTrips.get(f.id)?.size || 0));
  for(const f of mismatched) issues.push({date:f.date,reference:f.sourceDutyId||f.dutyId,field:'Completed trips',message:'Published trip detail does not reconcile to the duty total.'});
  const otherTrips=snapshot.facts.filter(f=>f.source!=='pivit').reduce((n,f)=>n+(f.completedTrips||0),0);
  const complete=facts.length>0 && !issues.length;
  const quantities={}, metrics={}, notes={};
  if(complete && completed.every(t=>t.miles!==null)) {
    quantities.shortTrips=completed.filter(t=>t.miles<=3).length;
    quantities.middleTrips=completed.filter(t=>t.miles>3 && t.miles<=8).length;
    quantities.longTrips=completed.filter(t=>t.miles>8).length;
    quantities.excessMiles=round(completed.reduce((n,t)=>n+Math.max(0,t.miles-8),0));
    metrics.revenueMiles=round(sum(completed,'miles'));
  } else notes.mileage='Completed Pivit trips need complete, reconciled Google mileage for invoice bands.';
  if(complete) {
    metrics.fulfilled=completed.length;
    if(trips.length && trips.every(t=>Number.isFinite(Date.parse(t.acceptedAt)))) metrics.accepted=trips.length;
    if(completed.every(t=>t.passengers!==null)) metrics.passengers=sum(completed,'passengers');
    if(completed.every(t=>Number.isFinite(Date.parse(t.scheduledPickupAt)) && Number.isFinite(Date.parse(t.actualPickupAt))))
      metrics.lateTrips=completed.filter(t=>(Date.parse(t.actualPickupAt)-Date.parse(t.scheduledPickupAt))>900000).length;
    metrics.drivers=new Set(completed.map(t=>t.operatorId).filter(Boolean)).size;
    if(facts.every(f=>numeric(f.revenueHours)!==null)) metrics.revenueHours=round(sum(facts,'revenueHours'));
  }
  notes.revenueHours='Published Pivit duty revenue hours. Review against the invoice reporting definition.';
  notes.eligibleUnfulfilled='Pivit statuses do not establish rider / CapMetro fault or billable eligibility. Enter the reviewed eligible count.';
  notes.accepted='An acceptance timestamp is supporting evidence; missing timestamps do not establish rejected or unaccepted trips.';
  const result={status:'available',period:snapshot.period,quantities:otherTrips?{}:quantities,metrics:otherTrips?{}:metrics,
    pivitFigures:{quantities,metrics},notes,issues,publications,trips,
    coverage:{publishedDays:new Set(publications.map(p=>p.date)).size,completedTrips:completed.length,tripRecords:trips.length,
      milesKnown:completed.filter(t=>t.miles!==null).length,passengersKnown:completed.filter(t=>t.passengers!==null).length,
      acceptedTimestamps:trips.filter(t=>t.acceptedAt).length,cancelled:publications.length?[...reportedStatuses.values()].filter(s=>s.size===1&&s.has('cancelled')).length:null,
      noShows:publications.length?[...reportedStatuses.values()].filter(s=>s.size===1&&s.has('no_show')).length:null,otherSourceTrips:otherTrips}};
  return {...result,hash:hash(result)};
}

function text(value,label,max=200) {
  if(value==null)return '';
  if(typeof value!=='string'||value.length>max||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value))throw new InvoiceError(`${label} must be text up to ${max} characters.`);
  return value.trim();
}
function amount(value,label,{signed=false,integer=false}={}) {
  if(value==null||value==='')return null;
  if(!['string','number'].includes(typeof value)|| !new RegExp(`^${signed?'-?':''}\\d+(?:\\.\\d{1,2})?$`).test(String(value)))throw new InvoiceError(`Enter a valid ${label}${integer?' (whole number)':''}.`);
  const n=Number(value);
  if(Math.abs(n)>100000000 || integer&&!Number.isInteger(n))throw new InvoiceError(`Enter a valid ${label}.`);
  return n;
}
function validateRows(rows,kind,period) {
  if(!Array.isArray(rows)||rows.length>2000)throw new InvoiceError(`Use at most 2,000 ${kind} rows.`);
  const seen=new Set();
  return rows.map((row,i)=>{
    if(!row || typeof row!=='object')throw new InvoiceError(`Invalid ${kind} row.`);
    const date=text(row.date,'Date',10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||date<period.from||date>period.to)throw new InvoiceError(`${kind} row ${i+1} needs a date in the invoice month.`);
    const result={date,driver:text(row.driver,'Driver'),plate:text(row.plate,'Plate',50),duty:text(row.duty,'Duty',100)};
    if(kind==='fares') {
      result.tickets=amount(row.tickets,'fare ticket quantity',{integer:true}); result.other=amount(row.other,'other fare media quantity',{integer:true});
      result.value=amount(row.value,'fare media value');
      const key=JSON.stringify([date,result.driver,result.plate,result.duty]);
      if(seen.has(key))throw new InvoiceError('Duplicate fare duty. Combine the quantities in one row.'); seen.add(key);
    } else Object.assign(result,{location:text(row.location,'Location',300),ruling:text(row.ruling,'Ruling',100),description:text(row.description,'Description',2000)});
    return result;
  });
}
export function calculateInvoice(input,evidence,now=new Date()) {
  if(!input || typeof input!=='object')throw new InvoiceError('Enter invoice details.');
  const period=invoicePeriod(input.month,now), normalized={month:input.month};
  for(const key of ['contractor','contractNumber','invoiceNumber','invoiceDate','address','address2','representative','purchaseOrder','poLine','serviceCode','pdcCode']) normalized[key]=text(input[key],key);
  if(normalized.invoiceDate && (!/^\d{4}-\d{2}-\d{2}$/.test(normalized.invoiceDate)||!Number.isFinite(Date.parse(normalized.invoiceDate))||new Date(normalized.invoiceDate).toISOString().slice(0,10)!==normalized.invoiceDate))throw new InvoiceError('Enter a valid invoice date.');
  normalized.notes=text(input.notes,'Notes',2000); normalized.reviewNote=text(input.reviewNote,'Review note',2000);
  normalized.reviewed=input.reviewed===true; normalized.faresComplete=input.faresComplete===true; normalized.incidentsComplete=input.incidentsComplete===true;
  normalized.rates={};normalized.quantities={};normalized.metrics={};normalized.pdcs={};
  const lines=[],metrics={},gaps=[],manual=[];
  for(const field of BILLING_FIELDS){
    const rate=amount(input.rates?.[field.key],`${field.label} rate`),override=amount(input.quantities?.[field.key],`${field.label} quantity`,{integer:field.unit==='trip'});
    const quantity=override??evidence.quantities?.[field.key]??null;
    normalized.rates[field.key]=rate;normalized.quantities[field.key]=override;
    if(override!==null)manual.push(field.label);
    const rateCents=rate===null?null:Math.round(rate*100),amountCents=rateCents===null||quantity===null?null:Math.round(rateCents*quantity+Number.EPSILON);
    if(amountCents!==null&&!Number.isSafeInteger(amountCents))throw new InvoiceError(`${field.label} amount is too large.`);
    lines.push({...field,rateCents,quantity,amountCents,basis:override!==null?'manual':'pivit'});
    if(rate===null||quantity===null)gaps.push(`${field.label}: enter ${rate===null?'rate':''}${rate===null&&quantity===null?' and ':''}${quantity===null?'quantity':''}.`);
  }
  for(const field of METRIC_FIELDS){
    const override=amount(input.metrics?.[field.key],field.label,{integer:field.type==='count'});
    normalized.metrics[field.key]=override;metrics[field.key]={value:override??evidence.metrics?.[field.key]??null,basis:override!==null?'manual':'pivit'};
    if(override!==null)manual.push(field.label);
  }
  const pdcs=PDC_FIELDS.map(field=>{const value=amount(input.pdcs?.[field.key],field.label,{signed:true});normalized.pdcs[field.key]=value;
    if(value===null)gaps.push(`${field.label}: enter the reviewed amount, including zero when none applies.`);
    return {...field,amountCents:value===null?null:Math.round(value*100)};});
  normalized.fares=validateRows(input.fares||[],'fares',period);normalized.incidents=validateRows(input.incidents||[],'incidents',period);
  const fareQuantity=normalized.faresComplete&&normalized.fares.every(r=>r.tickets!==null&&r.other!==null)?normalized.fares.reduce((n,r)=>n+r.tickets+r.other,0):null;
  const fareValueCents=normalized.faresComplete&&normalized.fares.every(r=>r.value!==null)?normalized.fares.reduce((n,r)=>n+Math.round(r.value*100),0):null;
  for(const [key,label] of [['contractor','Contractor'],['contractNumber','Contract / PO'],['invoiceNumber','Invoice ID'],['invoiceDate','Invoice date'],['address','Remittance address'],['representative','Contractor representative'],['serviceCode','Service accounting code'],['pdcCode','PDC accounting code']])if(!normalized[key])gaps.push(`${label} is required.`);
  if(!normalized.reviewed)gaps.push('Review the invoice rates, quantities, period coverage and manual entries before export.');
  if(period.to>=currentCalendarDate(now))gaps.push('The service month is still in progress. Save a draft, then refresh and review after month-end before exporting.');
  if(manual.length&&!normalized.reviewNote)gaps.push('Add a review note or report reference for manual figures.');
  const values=key=>metrics[key]?.value;
  if(values('fulfilled')!==null&&values('offered')!==null&&values('fulfilled')>values('offered'))gaps.push('Fulfilled trips cannot exceed offered trips.');
  if(values('lateTrips')!==null&&values('fulfilled')!==null&&values('lateTrips')>values('fulfilled'))gaps.push('Late trips cannot exceed fulfilled trips.');
  const bandTotal=lines.slice(0,3).every(l=>l.quantity!==null)?lines.slice(0,3).reduce((n,l)=>n+l.quantity,0):null;
  if(values('fulfilled')!==null&&bandTotal!==null&&bandTotal!==values('fulfilled'))gaps.push('The three mileage-band trip counts must equal fulfilled trips.');
  const ratio=(a,b,m=1)=>a!=null&&b>0?a/b*m:null;
  const derived={fulfillment:ratio(values('fulfilled'),values('offered')),otp:values('lateTrips')!=null&&values('fulfilled')>0?1-values('lateTrips')/values('fulfilled'):null,
    complaintRate:ratio(values('complaints'),values('passengers'),10000),accidentRate:ratio(values('accidents'),values('revenueMiles'),10000)};
  const serviceCents=lines.every(l=>l.amountCents!==null)?lines.reduce((n,l)=>n+l.amountCents,0):null;
  const pdcCents=pdcs.every(p=>p.amountCents!==null)?pdcs.reduce((n,p)=>n+p.amountCents,0):null;
  for(const value of [serviceCents,pdcCents,serviceCents===null||pdcCents===null?null:serviceCents+pdcCents])if(value!==null&&!Number.isSafeInteger(value))throw new InvoiceError('Invoice total is too large.');
  return {input:normalized,period,lines,metrics,pdcs,derived,fareQuantity,fareValueCents,serviceCents,pdcCents,totalCents:serviceCents===null||pdcCents===null?null:serviceCents+pdcCents,
    gaps,ready:gaps.length===0,missingMetrics:METRIC_FIELDS.filter(f=>metrics[f.key].value===null).map(f=>f.label),template:INVOICE_TEMPLATE};
}
