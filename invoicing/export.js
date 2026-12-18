import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { INVOICE_TEMPLATE, METRIC_FIELDS, InvoiceError } from '../domain/invoicing.js';

// The four-sheet layout is derived from tabs 2–5 of the reviewed Overflow workbook
// (SHA-256 8644b628933b5e023508dd64d12a18bdb2f2d73892272a429f17a31b6930b587).
// Previous invoice bodies keep their original calculation and template reference.
const previousTemplate = 'b8c7040972142af5df147ca20700df5a140a73c5c5173e6a6cb3afb029c720cf';
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const serial = date => date ? (Date.parse(date+'T00:00:00Z')-Date.UTC(1899,11,30))/86400000 : null;
const dollars = cents => cents == null ? null : cents / 100;
const fx = (formula,value) => ({formula,value});
const guarded = (test,formula,value) => fx('IF('+test+','+formula+',"")',value);

function cellValue(attributes, entry) {
  const {formula,value} = entry && typeof entry === 'object' ? entry : {value:entry};
  if (typeof value === 'number' && !Number.isFinite(value)) throw new InvoiceError('Check the invoice numbers before downloading.');
  if (formula) return '<c '+attributes+(value == null ? ' t="str"' : '')+'><f>'+escape(formula)+'</f><v>'+(value ?? '')+'</v></c>';
  if (value == null || value === '') return '<c '+attributes+'/>';
  if (typeof value === 'number') return '<c '+attributes+'><v>'+value+'</v></c>';
  if (value.length > 32767) throw new InvoiceError('An entry exceeds the Excel cell limit of 32,767 characters.');
  return '<c '+attributes+' t="inlineStr"><is><t xml:space="preserve">'+escape(value)+'</t></is></c>';
}

// Change only input values and formula results. The template supplies every
// style, label, merge, row height, drawing, print setting and table header.
function fill(zip, index, values, extraRows = 0) {
  const path = 'xl/worksheets/sheet'+index+'.xml';
  let xml = strFromU8(zip[path]);
  if (extraRows > 0) {
    const last = index === 3 ? 13 : 199;
    const end = last + extraRows;
    const row = xml.match(/<row r="\d+"[^>]*>[^]*?<\/row>/g).at(-1);
    const copies = Array.from({length:extraRows}, (_,offset) =>
      row.replace(/ r="([A-Z]*)\d+"/g, (_,col) => ' r="'+col+(last+offset+1)+'"')).join('');
    xml = xml.replace('</sheetData>', copies+'</sheetData>')
      .replace(/<dimension ref="A1:([A-Z]+)\d+"/, (_,col) => '<dimension ref="A1:'+col+end+'"');
    const table = 'xl/tables/table'+(index-1)+'.xml';
    zip[table] = strToU8(strFromU8(zip[table]).replace(/ref="A1:([GH])\d+"/g, (_,col) => 'ref="A1:'+col+end+'"'));
  }
  const remaining = new Set(Object.keys(values));
  xml = xml.replace(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>[\s\S]*?<\/c>)/g, (cell,ref,attributes) => {
    if (!remaining.delete(ref)) return cell;
    return cellValue('r="'+ref+'"'+attributes.replace(/ t="[^"]+"/,''), values[ref]);
  });
  if (remaining.size) throw new InvoiceError('The invoice template is missing an expected cell.',409);
  zip[path] = strToU8(xml);
}

export async function exportInvoice(invoice) {
  const template = await readFile(new URL('./div13-overflow-v2.xlsx',import.meta.url));
  const hash = createHash('sha256').update(template).digest('hex');
  if (hash !== INVOICE_TEMPLATE.sha256 || ![hash,previousTemplate].includes(invoice.template?.sha256)) {
    throw new InvoiceError('The reviewed invoice template has changed. Restore it before downloading.',409);
  }
  const zip = unzipSync(template), {input,period,derived} = invoice;
  const displayDate = date => { const [y,m,d] = date.split('-'); return Number(m)+'/'+Number(d)+'/'+y; };
  const cover = {C3:input.contractor,C4:input.contractNumber,C5:input.invoiceNumber,
    C6:displayDate(period.from)+' to '+displayDate(period.to),C7:serial(input.invoiceDate),C8:input.address,C9:input.address2,
    D28:input.representative,J12:input.notes,D23:input.pdcCode,
    D40:input.serviceCode,G40:input.purchaseOrder,H40:input.poLine,
    D41:input.pdcCode,G41:input.purchaseOrder,H41:input.poLine};
  const metrics = {H6:input.representative};
  // Coverage qualifies the monthly totals. Preserve each observed value (including zero)
  // exactly as it appeared in the invoice, even with partial source coverage.
  const paratransit = invoice.billingPolicy === 'paratransit-v2';
  // Show the supported incentives on the cover even when other PDCs are
  // awaiting review. In that case the invoice grand total must stay blank.
  const known = invoice.pdcs.filter(p => p.amountCents != null);
  const shownPdc = paratransit && known.length ? known.reduce((sum,p) => sum + p.amountCents, 0) : invoice.pdcCents;
  const incompletePdc = paratransit && invoice.pdcCents == null;
  const partialBilling = invoice.lines.some(line => line.complete === false);
  for (const line of invoice.lines) {
    const {row:r,quantity} = line;
    cover['D'+r] = input.serviceCode;
    cover['G'+r] = dollars(line.rateCents);
    cover['H'+r] = quantity;
    cover['I'+r] = guarded('COUNT(G'+r+':H'+r+')=2','ROUND(G'+r+'*H'+r+',2)',quantity == null ? null : dollars(line.amountCents));
    if (line.metricRow) metrics['C'+line.metricRow] = guarded('ISNUMBER(\'INVOICE COVER\'!H'+r+')', "'INVOICE COVER'!H"+r,quantity);
  }
  // Do not let Excel coerce a missing component into a confirmed zero or a partial total.
  cover.I23 = guarded("ISNUMBER('Metrics, Performance, PDCs'!F36)","'Metrics, Performance, PDCs'!F36",dollars(shownPdc));
  cover.I25 = partialBilling || incompletePdc ? null : guarded('COUNT(I12:I16,I23)=6','SUM(I12:I24)',dollars(invoice.totalCents));
  cover.I40 = partialBilling ? null : guarded('COUNT(I12:I16)=5','SUM(I12:I22)',dollars(invoice.serviceCents));
  cover.I41 = guarded('ISNUMBER(I23)','I23',dollars(shownPdc));
  cover.I46 = partialBilling || incompletePdc ? null : guarded('COUNT(I40:I41)=2','SUM(I39:I45)',dollars(invoice.totalCents));
  for(let r=17;r<=22;r++) cover['I'+r] = guarded('COUNT(G'+r+':H'+r+')=2','G'+r+'*H'+r,null);
  for(let r=42;r<=44;r++) cover['I'+r] = guarded('D'+r+'<>""','SUMIF($D$11:$F$25,$D'+r+',$I$11:$I$24)',null);
  fill(zip,1,cover);

  for (const field of METRIC_FIELDS) {
    const metric = invoice.metrics[field.key];
    metrics['C'+field.row] = metric?.value;
  }
  if (paratransit) {
    metrics.C16 = guarded("ISNUMBER('INVOICE COVER'!H16)", "'INVOICE COVER'!H16", metrics.C16);
    if (metrics.C7 != null) {
      const completed = metrics.C7 - (invoice.metrics.noRiderFault.value ?? 0);
      metrics.C7 = fx(completed + '+SUM(C16)', metrics.C7);
      metrics.C8 = fx('C7', metrics.C8);
      metrics.C9 = fx('C7', metrics.C9);
    }
  }
  for (const pdc of invoice.pdcs) metrics['F'+pdc.row] = dollars(pdc.amountCents);
  // A displayed partial count must not become the denominator or numerator
  // of a full-month performance rate when Excel recalculates the sheet.
  const partialMetrics = new Set(METRIC_FIELDS.filter(field => invoice.metrics[field.key]?.complete === false)
    .map(field => 'C'+field.row));
  // Keep C19 ready for an external passenger count entered directly in Excel.
  if (invoice.metrics.passengers?.basis === 'external report' && metrics.C11 == null) partialMetrics.delete('C11');
  const ratio = (a,b,formula,value) => partialMetrics.has(a) || partialMetrics.has(b) ? null : guarded('AND(ISNUMBER('+a+'),ISNUMBER('+b+'),'+b+'>0)',formula,value);
  Object.assign(metrics,{
    C10:ratio('C9','C7','C9/C7',derived.fulfillment), C15:paratransit ? derived.otp : ratio('C14','C9','1-C14/C9',derived.otp),
    C19:ratio('C18','C11','C18*10000/C11',derived.complaintRate), C22:ratio('C21','C13','C21*10000/C13',derived.accidentRate),
    F36:guarded(paratransit ? 'COUNT(F10,F15,F24:F26)>0' : 'COUNT(F10,F15,F24:F26)=5','SUM(F7:F35)',dollars(shownPdc)),
    C45:guarded('ISNUMBER(FARES!J2)','FARES!J2',invoice.fareQuantity),
    C46:guarded('ISNUMBER(FARES!K2)','FARES!K2',dollars(invoice.fareValueCents)),
  });


  const incidents = {I6:input.representative}, fares = {L6:input.representative};
  input.incidents.forEach((row,i) => {
    const r = i+2;
    for (const [col,value] of Object.entries({A:row.location,B:serial(row.date),C:row.driver,D:row.plate,
      E:row.duty,F:row.ruling,G:row.description})) incidents[col+r] = value;
  });
  fill(zip,3,incidents,input.incidents.length-12);
  const sources = new Map((invoice.evidence?.fares || []).filter(row => row.sourceKey).map(row => [row.sourceKey,row]));
  let incompleteValue = false;
  input.fares.forEach((row,i) => {
    const r = i+2, original = sources.get(row.sourceKey);
    const partial = row.complete === false && (!original || row.value === original.value);
    incompleteValue ||= partial;
    // The template requests a Spare Duty ID. A Pivit route is not a Spare ID.
    const duty = row.sourceKey?.startsWith('pivit-fares:') && (!original || row.duty === original.duty) ? null : row.duty;
    const subtotal = row.tickets == null || row.other == null ? null : row.tickets+row.other;
    for (const [col,value] of Object.entries({A:serial(row.date),B:row.driver,C:row.plate,D:duty,E:row.tickets,F:row.other,
      G:guarded('COUNT(E'+r+':F'+r+')=2','SUM(E'+r+':F'+r+')',subtotal),H:row.value})) fares[col+r] = value;
  });
  const quantity = invoice.fareQuantity, value = incompleteValue ? null : dollars(invoice.fareValueCents);
  fares.J2 = quantity == null ? null : fx('SUM(Fares[Subtotal Quantity of Media])',quantity);
  fares.K2 = value == null ? null : fx('SUM(Fares[Fare Media Value])',value);
  if (incompleteValue) metrics.C46 = guarded('ISNUMBER(FARES!K2)','FARES!K2',null);
  fill(zip,2,metrics);
  fill(zip,4,fares,input.fares.length-198);
  return Buffer.from(zipSync(zip,{level:6}));
}
