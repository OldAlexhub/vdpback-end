import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { INVOICE_TEMPLATE, METRIC_FIELDS, InvoiceError } from '../domain/invoicing.js';

const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const col = address => [...address.match(/^[A-Z]+/)[0]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
const serial = date => (Date.parse(`${date}T00:00:00Z`)-Date.UTC(1899,11,30))/86400000;
const fx = (formula,value) => ({formula,value});
const dollars = cents => cents==null?null:cents/100;

// Patch only cells and dependent ranges in the reviewed OOXML template. This
// preserves native print settings, tables, drawings, hidden sheets and styles
// that a workbook reconstruction would lose. Text is always literal XML text.
function sheet(xml,edits,clear=()=>false,templateRow=2) {
  const rows=new Map(),templates=new Map();
  xml.replace(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g,(_,attrs,body='')=>{
    const number=Number(attrs.match(/\br="(\d+)"/)[1]),cells=new Map();
    body.replace(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g,cell=>{
      const ref=cell.match(/\br="([A-Z]+\d+)"/)[1],style=cell.match(/\bs="(\d+)"/)?.[1];
      cells.set(ref,clear(ref)?`<c r="${ref}"${style?` s="${style}"`:''}/>`:cell);
      if(number===templateRow)templates.set(ref.match(/^[A-Z]+/)[0],style);
    });
    rows.set(number,{attrs:attrs.replace(/\s+spans="[^"]*"/,''),cells});
  });
  for(const [ref,entry] of Object.entries(edits)) {
    const number=Number(ref.match(/\d+/)[0]);
    if(!rows.has(number))rows.set(number,{attrs:` r="${number}"`,cells:new Map()});
    const row=rows.get(number),prior=row.cells.get(ref),style=prior?.match(/\bs="(\d+)"/)?.[1] || templates.get(ref.match(/^[A-Z]+/)[0]);
    const formula=entry&&typeof entry==='object'?entry.formula:null,value=formula?entry.value:entry;
    const attrs=`r="${ref}"${style?` s="${style}"`:''}`;
    const cell=formula?`<c ${attrs}${value==null?' t="str"':''}><f>${escape(formula)}</f><v>${value==null?'':value}</v></c>`
      :value==null||value===''?`<c ${attrs}/>`:typeof value==='number'?`<c ${attrs}><v>${value}</v></c>`
        :`<c ${attrs} t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
    row.cells.set(ref,cell);
  }
  const body=[...rows].sort(([a],[b])=>a-b).map(([,row])=>`<row${row.attrs}>${[...row.cells].sort(([a],[b])=>col(a)-col(b)).map(([,v])=>v).join('')}</row>`).join('');
  return xml.replace(/<sheetData>[\s\S]*?<\/sheetData>/,`<sheetData>${body}</sheetData>`)
    .replace(/<dimension ref="([A-Z]+\d+):([A-Z]+)\d+"\/>/,(_,start,end)=>`<dimension ref="${start}:${end}${Math.max(...rows.keys())}"/>`);
}
function applyNumberFormats(zip,requests) {
  const xml=strFromU8(zip['xl/styles.xml']),block=xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  const originals=block[1].match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g),styles=[...originals],lookup=new Map();
  const fontBlock=xml.match(/<fonts\b[^>]*>([\s\S]*?)<\/fonts>/),fonts=fontBlock[1].match(/<font>[\s\S]*?<\/font>/g),fontLookup=new Map();
  for(const [path,formats] of requests) {
    let sheetXml=strFromU8(zip[path]);
    sheetXml=sheetXml.replace(/<c\b([^>]*?)(\/?>)/g,(tag,attrs,end)=>{
      const ref=attrs.match(/\br="([A-Z]+\d+)"/)?.[1],value=formats[ref];
      if(value===undefined)return tag;
      const format=typeof value==='number'?{numberFormat:value}:value;
      const base=Number(attrs.match(/\bs="(\d+)"/)?.[1]||0),key=`${base}:${JSON.stringify(format)}`;
      if(!lookup.has(key)) {
        let clone=originals[base];
        if(format.numberFormat!==undefined)clone=clone.replace(/\bnumFmtId="\d+"/,`numFmtId="${format.numberFormat}"`).replace(/\sapplyNumberFormat="[^"]*"/,'').replace('<xf ','<xf applyNumberFormat="1" ');
        if(format.white) {
          const fontId=Number(clone.match(/\bfontId="(\d+)"/)[1]);
          if(!fontLookup.has(fontId)){fontLookup.set(fontId,fonts.length);fonts.push(fonts[fontId].replace(/<color\b[^>]*\/>/,'<color rgb="FFFFFFFF"/>'));}
          clone=clone.replace(/\bfontId="\d+"/,`fontId="${fontLookup.get(fontId)}"`).replace(/\sapplyFont="[^"]*"/,'').replace('<xf ','<xf applyFont="1" ');
        }
        if(format.wrap) {
          clone=clone.replace(/\sapplyAlignment="[^"]*"/,'').replace('<xf ','<xf applyAlignment="1" ');
          if(clone.includes('<alignment'))clone=clone.replace(/<alignment\b[^>]*\/>/,'<alignment vertical="center" wrapText="1"/>');
          else clone=clone.endsWith('/>')?clone.slice(0,-2)+'><alignment vertical="center" wrapText="1"/></xf>':clone.replace('</xf>','<alignment vertical="center" wrapText="1"/></xf>');
        }
        lookup.set(key,styles.length);styles.push(clone);
      }
      return `<c${attrs.replace(/\ss="\d+"/,'')} s="${lookup.get(key)}"${end}`;
    });
    zip[path]=strToU8(sheetXml);
  }
  zip['xl/styles.xml']=strToU8(xml.replace(block[0],`<cellXfs count="${styles.length}">${styles.join('')}</cellXfs>`).replace(fontBlock[0],`<fonts count="${fonts.length}">${fonts.join('')}</fonts>`));
}
function pruneUnusedStrings(zip) {
  const path='xl/sharedStrings.xml',xml=strFromU8(zip[path]),items=xml.match(/<si>[\s\S]*?<\/si>/g),selected=[],indexes=new Map();let count=0;
  for(const name of Object.keys(zip).filter(name=>/^xl\/worksheets\/sheet\d+\.xml$/.test(name))) {
    zip[name]=strToU8(strFromU8(zip[name]).replace(/<c\b[^>]*\bt="s"[^>]*>[\s\S]*?<\/c>/g,cell=>cell.replace(/<v>(\d+)<\/v>/,(_,old)=>{
      count++;if(!indexes.has(old)){indexes.set(old,selected.length);selected.push(items[Number(old)]);}return `<v>${indexes.get(old)}</v>`;
    })));
  }
  zip[path]=strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${count}" uniqueCount="${selected.length}">${selected.join('')}</sst>`);
}
export async function exportInvoice(invoice) {
  const template=await readFile(new URL('./div13-overflow-template.xlsx',import.meta.url));
  if(createHash('sha256').update(template).digest('hex')!==INVOICE_TEMPLATE.sha256 || invoice.template.sha256!==INVOICE_TEMPLATE.sha256)throw new InvoiceError('The reviewed invoice template has changed. Restore it before exporting.',409);
  const zip=unzipSync(template),input=invoice.input;
  const read=path=>strFromU8(zip[path]),write=(path,text)=>{zip[path]=strToU8(text);};
  const servicePeriod=`${invoice.period.from} to ${invoice.period.to}`;
  const cover={C3:input.contractor,C4:input.contractNumber,C5:input.invoiceNumber,C6:servicePeriod,C7:serial(input.invoiceDate),C8:input.address,C9:input.address2,
    D28:input.representative,D29:null,D30:null,D48:null,D49:null,D50:null,J12:input.notes||null,
    B23:'Operational Incentive/PDCs',D23:input.pdcCode,I23:fx("'Metrics, Performance, PDCs'!F36",dollars(invoice.pdcCents)),
    I25:fx('SUM(I12:I24)',dollars(invoice.totalCents)),B40:'Overflow service',D40:input.serviceCode,G40:input.purchaseOrder,H40:input.poLine,
    I40:fx('SUM(I12:I22)',dollars(invoice.serviceCents)),B41:'Operational Incentive/PDCs',D41:input.pdcCode,G41:input.purchaseOrder,H41:input.poLine,
    I41:fx('I23',dollars(invoice.pdcCents)),I46:fx('SUM(I40:I45)',dollars(invoice.totalCents))};
  const labels=['Trips (0 to 3 miles)','Trips (over 3 to 8 miles)','Trips (over 8 miles)','Miles beyond 8','Eligible unfulfilled trips'];
  invoice.lines.forEach((line,i)=>{const r=line.row;Object.assign(cover,{[`B${r}`]:labels[i],[`D${r}`]:input.serviceCode,[`G${r}`]:dollars(line.rateCents),
    [`H${r}`]:line.metricRow?fx(`'Metrics, Performance, PDCs'!C${line.metricRow}`,line.quantity):line.quantity,
    [`I${r}`]:fx(`IF(AND(ISNUMBER(G${r}),ISNUMBER(H${r})),ROUND(G${r}*H${r},2),"")`,dollars(line.amountCents))});});
  write('xl/worksheets/sheet1.xml',sheet(read('xl/worksheets/sheet1.xml'),cover,ref=>{
    const r=Number(ref.match(/\d+/)[0]);return r>=12&&r<=24||r>=40&&r<=45;
  }));
  const metrics={H2:'Published operations and Compass reports; reviewed entries',H4:serial(invoice.createdAt.slice(0,10)),H6:input.representative};
  for(const line of invoice.lines)if(line.metricRow)metrics[`C${line.metricRow}`]=line.quantity;
  for(const field of METRIC_FIELDS)metrics[`C${field.row}`]=invoice.metrics[field.key].complete===false?null:invoice.metrics[field.key].value;
  for(const pdc of invoice.pdcs)metrics[`F${pdc.row}`]=dollars(pdc.amountCents);
  Object.assign(metrics,{C10:fx('IF(AND(ISNUMBER(C9),ISNUMBER(C7),C7>0),C9/C7,"")',invoice.derived.fulfillment),
    C15:fx('IF(AND(ISNUMBER(C14),ISNUMBER(C9),C9>0),1-C14/C9,"")',invoice.derived.otp),
    C19:fx('IF(AND(ISNUMBER(C18),ISNUMBER(C11),C11>0),C18*10000/C11,"")',invoice.derived.complaintRate),
    C22:fx('IF(AND(ISNUMBER(C21),ISNUMBER(C13),C13>0),C21*10000/C13,"")',invoice.derived.accidentRate),
    F36:fx('SUM(F7:F35)',dollars(invoice.pdcCents)),C45:invoice.fareQuantity==null?null:fx('FARES!J2',invoice.fareQuantity),
    C46:invoice.fareValueCents==null?null:fx('FARES!K2',dollars(invoice.fareValueCents))});
  write('xl/worksheets/sheet2.xml',sheet(read('xl/worksheets/sheet2.xml'),metrics,ref=>/^[CEFG]\d+$/.test(ref)&&ref!=='E36'&&Number(ref.match(/\d+/)[0])>1));
  const incident={E1:'Duty / route reference',I2:input.incidentsComplete?'Reviewed incident log':'Not yet reported',I4:serial(invoice.createdAt.slice(0,10)),I6:input.representative};
  input.incidents.forEach((row,i)=>{const r=i+2;['location','date','driver','plate','duty','ruling','description'].forEach((key,j)=>incident[`${String.fromCharCode(65+j)}${r}`]=key==='date'?serial(row.date):row[key]);});
  write('xl/worksheets/sheet3.xml',sheet(read('xl/worksheets/sheet3.xml'),incident,ref=>/^[A-G]\d+$/.test(ref)&&Number(ref.match(/\d+/)[0])>1));
  const fareEnd=Math.max(2,input.fares.length+1),fares={D1:'Duty / route reference',L2:input.faresComplete?'Reviewed fare collection log':'Not yet reported',L4:serial(invoice.createdAt.slice(0,10)),L6:input.representative,
    J2:invoice.fareQuantity==null?null:fx(`SUM(G2:G${fareEnd})`,invoice.fareQuantity),K2:invoice.fareValueCents==null?null:fx(`SUM(H2:H${fareEnd})`,dollars(invoice.fareValueCents))};
  input.fares.forEach((row,i)=>{const r=i+2;Object.assign(fares,{[`A${r}`]:serial(row.date),[`B${r}`]:row.driver,[`C${r}`]:row.plate,[`D${r}`]:[row.duty,row.media].filter(Boolean).join(' · '),[`E${r}`]:row.tickets,[`F${r}`]:row.other,
    [`G${r}`]:fx(`IF(COUNT(E${r}:F${r})=2,SUM(E${r}:F${r}),"")`,row.tickets==null||row.other==null?null:row.tickets+row.other),[`H${r}`]:row.value});});
  write('xl/worksheets/sheet4.xml',sheet(read('xl/worksheets/sheet4.xml'),fares,ref=>/^[A-H]\d+$/.test(ref)&&Number(ref.match(/\d+/)[0])>1));
  for(const [file,last,letter] of [['table1.xml',Math.max(2,input.incidents.length+1),'G'],['table2.xml',fareEnd,'H']])
    write(`xl/tables/${file}`,read(`xl/tables/${file}`).replace(/ref="A1:[GH]\d+"/g,`ref="A1:${letter}${last}"`).replace('name="Spare Duty ID Number"','name="Duty / route reference"'));
  // Keep the supplied review sheet hidden, replace its unrelated CARTS example.
  const review={C4:input.contractor,C5:input.purchaseOrder,C6:input.invoiceNumber,C7:servicePeriod,A11:'Overflow service',A12:'Service charges',D12:input.serviceCode,I12:fx("'INVOICE COVER'!I40",dollars(invoice.serviceCents)),
    A16:'Total',D16:input.serviceCode,I16:fx('SUM(I12:I15)',dollars(invoice.serviceCents)),A18:'Operational Incentive/PDCs',A19:'Reviewed Incentive/PDCs',D19:input.pdcCode,I19:fx("'INVOICE COVER'!I41",dollars(invoice.pdcCents)),
    A23:'Total',D23:input.pdcCode,I23:fx('SUM(I19:I22)',dollars(invoice.pdcCents)),A33:'Overflow service',D33:input.serviceCode,G33:input.purchaseOrder,H33:input.poLine,I33:fx('I16',dollars(invoice.serviceCents)),
    A34:'Operational Incentive/PDCs',D34:input.pdcCode,G34:input.purchaseOrder,H34:input.poLine,I34:fx('I23',dollars(invoice.pdcCents)),D36:null,D37:null,D38:null};
  write('xl/worksheets/sheet5.xml',sheet(read('xl/worksheets/sheet5.xml'),review,ref=>{
    const r=Number(ref.match(/\d+/)[0]);return r>=12&&r<=16||r>=19&&r<=23||r>=33&&r<=34||['C4','C5','C6','C7','D36','D37','D38'].includes(ref);
  }));
  delete zip['xl/calcChain.xml'];
  write('xl/_rels/workbook.xml.rels',read('xl/_rels/workbook.xml.rels').replace(/<Relationship\b[^>]*Type="[^"]*\/calcChain"[^>]*\/>/g,''));
  write('[Content_Types].xml',read('[Content_Types].xml').replace(/<Override\b[^>]*PartName="\/xl\/calcChain.xml"[^>]*\/>/g,''));
  write('xl/workbook.xml',read('xl/workbook.xml').replace(/<calcPr\b[^>]*\/>/,'<calcPr calcId="191028" fullCalcOnLoad="1" forceFullCalc="1"/>'));
  const metricFormats=Object.fromEntries(METRIC_FIELDS.map(field=>[`C${field.row}`,field.type==='count'?3:4]));
  Object.assign(metricFormats,{C2:3,C3:3,C4:3,C5:4,C45:3});
  const headers=letters=>Object.fromEntries([...letters].map(letter=>[`${letter}1`,{white:true,wrap:true}]));
  applyNumberFormats(zip,[['xl/worksheets/sheet1.xml',{H12:3,H13:3,H14:3,H15:4,H16:3,J12:{wrap:true}}],['xl/worksheets/sheet2.xml',metricFormats],
    ['xl/worksheets/sheet3.xml',{...headers('ABCDEFG'),...Object.fromEntries(input.incidents.map((_,i)=>[`G${i+2}`,{wrap:true}]))}],
    ['xl/worksheets/sheet4.xml',{...headers('ABCDEFGH'),...Object.fromEntries(input.fares.map((row,i)=>row.media?[`D${i+2}`,{wrap:true}]:null).filter(Boolean))}]]);
  for(const path of ['xl/worksheets/sheet3.xml','xl/worksheets/sheet4.xml'])write(path,read(path).replace(/<row r="1"([^>]*)>/,(_,attrs)=>`<row r="1"${attrs.replace(/\s(?:ht|customHeight)="[^"]*"/g,'')} ht="32" customHeight="1">`));
  // Extend row height only where entered descriptions/notes need it.
  const heights=(path,items,columnWidth)=>{let xml=read(path);for(const [row,value] of items){const height=Math.max(15,Math.ceil(value.length/columnWidth)*15);xml=xml.replace(new RegExp(`<row r="${row}"([^>]*)>`),(_,attrs)=>`<row r="${row}"${attrs.replace(/\s(?:ht|customHeight)="[^"]*"/g,'')} ht="${height}" customHeight="1">`);}write(path,xml);};
  if(input.notes)heights('xl/worksheets/sheet1.xml',[[12,input.notes]],30);
  heights('xl/worksheets/sheet3.xml',input.incidents.map((row,i)=>[i+2,row.description]),110);
  heights('xl/worksheets/sheet4.xml',input.fares.map((row,i)=>row.media?[i+2,`${row.duty} ${row.media}`]:null).filter(Boolean),30);
  pruneUnusedStrings(zip);
  return Buffer.from(zipSync(zip,{level:6}));
}
