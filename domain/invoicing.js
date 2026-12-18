import { paratransitKpis, kpiAmount } from './invoice-kpis.js';
import { currentCalendarDate } from './pay-cycles.js';

export class InvoiceError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const INVOICE_TEMPLATE = { id: 'div13-overflow-v2', sha256: 'd4d656a08514a7885a1bcf96a3ac6eb01866a506333e9518717d8663bd46bedf' };
export const BILLING_FIELDS = [
  { key: 'shortTrips', label: 'Trips up to 3 miles', row: 12, metricRow: 2, rate: '26.00', unit: 'trip' },
  { key: 'middleTrips', label: 'Trips over 3 through 8 miles', row: 13, metricRow: 3, rate: '33.00', unit: 'trip' },
  { key: 'longTrips', label: 'Trips over 8 miles', row: 14, metricRow: 4, rate: '33.00', unit: 'trip' },
  { key: 'excessMiles', label: 'Miles beyond 8 on completed trips', row: 15, metricRow: 5, rate: '2.40', unit: 'mile' },
  { key: 'eligibleUnfulfilled', label: 'Billable no-shows, cancellations and missed trips', row: 16, rate: '20.00', unit: 'trip' },
];
export const METRIC_FIELDS = [
  ['offered',7,'Total offered trips','count'], ['accepted',8,'Total accepted trips','count'], ['fulfilled',9,'Total fulfilled trips','count'],
  ['passengers',11,'Passengers transported','count'], ['revenueHours',12,'System utilization hours','decimal'], ['revenueMiles',13,'Revenue miles','decimal'],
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


export function invoicePeriod(month, now = new Date()) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InvoiceError('Choose an invoice month.');
  const from = `${month}-01`, to = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 0)).toISOString().slice(0,10);
  if (from < '2026-10-01' || from > currentCalendarDate(now)) throw new InvoiceError('Choose a month from October 2026 through the current month.');
  return { from, to };
}
export function defaultInvoice(month, now = new Date()) {
  return { month, contractor: 'Big Star Transit, LLC', contractNumber: '500338/ PO# 627444', invoiceNumber: '', invoiceDate: currentCalendarDate(now),
    address: '6060 NC Expressway', address2: 'Dallas, Texas 75206', representative: '', purchaseOrder: '627444', poLine: '',
    rates: Object.fromEntries(BILLING_FIELDS.map(field => [field.key,field.rate])), quantities: {}, metrics: {}, pdcs: {},
    serviceCode: '620', pdcCode: '920', fares: [], incidents: [], faresComplete: false, incidentsComplete: false,
    notes: '', reviewNote: '', reviewed: false };
}

export { buildInvoiceEvidence } from './invoice-evidence.js';

export function invoiceInputWithEvidence(input, evidence) {
  return { ...input, fares: evidence.fares || [], incidents: evidence.incidents || [] };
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
function validateRows(rows,kind,period,download) {
  const limit = download ? 1048575 : 2000; // Excel reserves the first row for column headers.
  if(!Array.isArray(rows)||rows.length>limit)throw new InvoiceError(`Use at most ${limit.toLocaleString('en-US')} ${kind} rows.`);
  const seen=new Set();
  return rows.map((row,i)=>{
    if(!row || typeof row!=='object')throw new InvoiceError(`Invalid ${kind} row.`);
    const date=text(row.date,'Date',10);
    if((date || !download) && (!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||date<period.from||date>period.to))throw new InvoiceError(`${kind} row ${i+1} needs a date in the invoice month.`);
    const result={date,driver:text(row.driver,'Driver'),plate:text(row.plate,'Plate',50),duty:text(row.duty,'Duty',100)};
    if(row.sourceKey)result.sourceKey=text(row.sourceKey,'Source record',300);
    if(kind==='fares') {
      result.tickets=amount(row.tickets,'fare ticket quantity',{integer:true}); result.other=amount(row.other,'other fare media quantity',{integer:true});
      result.value=amount(row.value,'fare media value');
      const key=JSON.stringify([date,result.driver,result.plate,result.duty,result.sourceKey||'']);
      if(seen.has(key))throw new InvoiceError('Duplicate fare duty. Combine the quantities in one row.'); seen.add(key);
    } else Object.assign(result,{location:text(row.location,'Location',1000),ruling:text(row.ruling,'Ruling',100),description:text(row.description,'Description',50000)});
    return result;
  });
}
export function calculateInvoice(input,evidence,now=new Date(),{download=false}={}) {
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
    const complete=override!==null||evidence.fieldCoverage?.[field.key]?.complete!==false;
    normalized.rates[field.key]=rate;normalized.quantities[field.key]=override;
    if(override!==null)manual.push(field.label);
    const rateCents=rate===null?null:Math.round(rate*100),amountCents=rateCents===null||quantity===null?null:Math.round(rateCents*quantity+Number.EPSILON);
    if(amountCents!==null&&!Number.isSafeInteger(amountCents))throw new InvoiceError(`${field.label} amount is too large.`);
    lines.push({...field,rateCents,quantity,amountCents,complete,basis:override!==null?'manual':'warehouse'});
    if(rate===null||quantity===null)gaps.push(`${field.label}: enter ${rate===null?'rate':''}${rate===null&&quantity===null?' and ':''}${quantity===null?'quantity':''}.`);
    else if(!complete)gaps.push(`${field.label}: the imported quantity covers ${evidence.fieldCoverage[field.key].known} of ${evidence.fieldCoverage[field.key].total} trips. Resolve the source detail or enter the reviewed month total.`);
  }
  const eligible = lines.find(line => line.key === 'eligibleUnfulfilled');
  const completed = evidence.fieldCoverage?.completedTrips?.complete ? evidence.coverage.completedTrips : null;
  const counted = evidence.metrics?.fulfilled == null ? null : evidence.coverage.completedTrips + (eligible.quantity ?? 0);
  const linked = { offered: counted, accepted: counted, fulfilled: counted, noRiderFault: eligible.quantity };
  for(const field of METRIC_FIELDS){
    if (Object.hasOwn(linked, field.key)) {
      normalized.metrics[field.key] = null;
      metrics[field.key] = { value: linked[field.key], complete: field.key === 'noRiderFault' ? eligible.complete : completed !== null, basis: 'calculated' };
      continue;
    }
    const override=amount(input.metrics?.[field.key],field.label,{integer:field.type==='count'});
    if (field.key === 'passengers') {
      normalized.metrics.passengers = override;
      metrics.passengers = { value: override, complete: override !== null, basis: 'external report' };
      if (override !== null) manual.push(field.label);
      continue;
    }
    normalized.metrics[field.key]=override;metrics[field.key]={value:override??evidence.metrics?.[field.key]??null,complete:override!==null||evidence.fieldCoverage?.[field.key]?.complete!==false,basis:override!==null?'manual':'warehouse'};
    if(override!==null)manual.push(field.label);
  }
  const published = evidence.performance?.otp;
  const fulfillment = completed !== null && counted > 0 ? linked.fulfilled / linked.offered : null;
  const otp = published?.complete && !published.estimated && published.denominator > 0 ? published.numerator / published.denominator : null;
  const automatic = { fulfillment, otp };
  const pdcs=PDC_FIELDS.map(field=>{
    if (Object.hasOwn(automatic, field.key)) {
      normalized.pdcs[field.key] = null;
      const amountCents = kpiAmount(paratransitKpis[field.key], automatic[field.key]);
      if (amountCents === null) gaps.push(`${field.label} needs complete Compass performance data.`);
      return { ...field, amountCents, basis: 'calculated' };
    }
    const value=amount(input.pdcs?.[field.key],field.label,{signed:true});
    normalized.pdcs[field.key]=value;
    if(value===null)gaps.push(`${field.label}: enter the reviewed amount, including zero when none applies.`);
    return {...field,amountCents:value===null?null:Math.round(value*100)};
  });
  normalized.fares=validateRows(input.fares||[],'fares',period,download);normalized.incidents=validateRows(input.incidents||[],'incidents',period,download);
  for(const kind of ['fares','incidents']) for(const row of normalized[kind]) {
    const original=(evidence[kind]||[]).find(r=>r.sourceKey===row.sourceKey);
    if(original) {
      for(const key of kind==='fares'?['media','reportedCollections','amountRecords','expectedTrips','complete']:['eventType','reference','revision']) if(original[key]!==undefined)row[key]=original[key];
      if(Object.keys(row).some(key=>['date','driver','plate','duty','tickets','other','value','location','ruling','description'].includes(key) && (row[key]??'')!==(original[key]??'')))manual.push(`${kind} correction`);
    } else manual.push(`${kind} entry`);
  }
  for(const kind of ['fares','incidents']) if((evidence[kind]||[]).some(row=>!normalized[kind].some(saved=>saved.sourceKey===row.sourceKey)))manual.push(`${kind} source row omitted`);
  const fareQuantity=normalized.faresComplete&&normalized.fares.every(r=>r.tickets!==null&&r.other!==null)?normalized.fares.reduce((n,r)=>n+r.tickets+r.other,0):null;
  const fareValueCents=normalized.faresComplete&&normalized.fares.every(r=>r.value!==null)?normalized.fares.reduce((n,r)=>n+Math.round(r.value*100),0):null;
  for(const [key,label] of [['contractor','Contractor'],['contractNumber','Contract / PO'],['invoiceNumber','Invoice ID'],['invoiceDate','Invoice date'],['address','Remittance address'],['representative','Contractor representative'],['serviceCode','Service accounting code'],['pdcCode','PDC accounting code']])if(!normalized[key])gaps.push(`${label} is required.`);
  if(!normalized.reviewed)gaps.push('Review the invoice rates, quantities, period coverage and manual entries.');
  if(period.to>=currentCalendarDate(now))gaps.push('The service month is still in progress. Refresh and review after month-end.');
  if(manual.length&&!normalized.reviewNote)gaps.push('Add a review note or report reference for manual figures.');
  const values=key=>metrics[key]?.complete===false?null:metrics[key]?.value;
  if(values('lateTrips')!==null&&completed!==null&&values('lateTrips')>completed)gaps.push('Late trips cannot exceed completed trips.');
  const bandTotal=lines.slice(0,3).every(l=>l.quantity!==null&&l.complete)?lines.slice(0,3).reduce((n,l)=>n+l.quantity,0):null;
  if(completed!==null&&bandTotal!==null&&bandTotal!==completed)gaps.push('The three mileage-band trip counts must equal completed trips.');
  const ratio=(a,b,m=1)=>a!=null&&b>0?a/b*m:null;
  const derived={fulfillment,otp,
    complaintRate:ratio(values('complaints'),values('passengers'),10000),accidentRate:ratio(values('accidents'),values('revenueMiles'),10000)};
  const serviceCents=lines.every(l=>l.amountCents!==null&&l.complete)?lines.reduce((n,l)=>n+l.amountCents,0):null;
  const pdcCents=pdcs.every(p=>p.amountCents!==null)?pdcs.reduce((n,p)=>n+p.amountCents,0):null;
  for(const value of [serviceCents,pdcCents,serviceCents===null||pdcCents===null?null:serviceCents+pdcCents])if(value!==null&&!Number.isSafeInteger(value))throw new InvoiceError('Invoice total is too large.');
  return {billingPolicy:"paratransit-v2",input:normalized,period,lines,metrics,pdcs,derived,fareQuantity,fareValueCents,serviceCents,pdcCents,totalCents:serviceCents===null||pdcCents===null?null:serviceCents+pdcCents,
    gaps,ready:gaps.length===0,missingMetrics:METRIC_FIELDS.filter(f=>metrics[f.key].value===null||metrics[f.key].complete===false).map(f=>f.label),template:INVOICE_TEMPLATE};
}
