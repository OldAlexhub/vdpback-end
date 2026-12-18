// Render versioned digital forms on demand. Earlier PDF-based packages retain their original layout.
import crypto from 'node:crypto';
import { PDFDocument, PDFName, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { printValue } from './answers.js';
import { renderForm, formFields } from './formLayout.js';
import { FUEL_BENCHMARKS } from '../domain/fuel-rules.js';

const INK = rgb(0.05, 0.09, 0.32);
const BLACK = rgb(0.016, 0.027, 0.027);
const GREY = rgb(0.36, 0.36, 0.4);
const PURPLE = rgb(0.443, 0.255, 0.553);

// The built-in PDF fonts only cover Western European characters.
const safe = (font, text) => [...String(text)].map((c) => {
  try { font.encodeText(c); return c; } catch { return '?'; }
}).join('');

function fitText(page, font, text, box, { max = 11, min = 5, align = 'left', color = INK } = {}) {
  const t = safe(font, text);
  let size = max;
  while (size > min && font.widthOfTextAtSize(t, size) > box.w - 2) size -= 0.25;
  const w = font.widthOfTextAtSize(t, size);
  const x = align === 'center' ? box.x + Math.max(1, (box.w - w) / 2) : box.x + 2;
  page.drawText(t, { x, y: box.y + 2.6, size, font, color });
}

export async function buildPdf(original, doc, contract, { record = false } = {}) {
  const pdf = doc.formHash ? await renderForm(doc) : await PDFDocument.load(original, { updateMetadata: false });

  // SignNow leaves an empty certificate field behind. Writing on the page would make it show as broken.
  pdf.catalog.delete(PDFName.of('AcroForm'));
  for (const p of pdf.getPages()) {
    const annots = p.node.Annots();
    if (!annots) continue;
    const keep = annots.asArray().filter((ref) => {
      const a = pdf.context.lookup(ref);
      return a?.get?.(PDFName.of('Subtype')) !== PDFName.of('Widget');
    });
    p.node.set(PDFName.of('Annots'), pdf.context.obj(keep));
  }

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pages = pdf.getPages();
  const images = new Map();
  const embed = async (dataUrl) => {
    if (!images.has(dataUrl)) images.set(dataUrl, await pdf.embedPng(dataUrl));
    return images.get(dataUrl);
  };

  for (const f of formFields(doc)) {
    const page = pages[f.page - 1];
    if (!page) continue;
    const { width: W, height: H } = page.getSize();
    const box = { x: f.x * W, w: f.w * W, h: f.h * H, y: H - (f.y + f.h) * H };
    if (f.image) {
      const img = await embed(f.image);
      const k = Math.min(box.w / img.width, (box.h + 3) / img.height);
      const w = img.width * k;
      page.drawImage(img, { x: box.x + (f.type === 'initials' ? (box.w - w) / 2 : 3), y: box.y + 0.5, width: w, height: img.height * k });
    } else {
      fitText(page, font, f.text, box, { max: f.type === 'days' ? 9.5 : 10.5, align: ['number', 'time','days'].includes(f.type) ? 'center' : 'left' });
    }
  }
  if (doc.finance) addTerms(pdf, { font, bold, doc, contract });
  if (record) addRecord(pdf, { font, bold, doc, contract });
  pdf.setTitle(`${contract.number} ${doc.variant} ${doc.branch === 'schedulea' ? 'Schedule A' : 'Service Agreement'}`);
  pdf.setProducer('Compass Finance');
  const bytes = Buffer.from(await pdf.save());
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function addTerms(pdf, { font, bold, doc, contract }) {
  let page, y;
  const start = () => { page = pdf.addPage([612,792]); y = 735; page.drawText('Entered contract terms', { x: 48, y, size: 20, font: bold }); y -= 30; };
  start();
  const line = (value, strong = false) => {
    const words = safe(font,value).split(/\s+/); let text = '';
    const draw = () => { if (y < 55) start(); page.drawText(text,{x:48,y,size:10,font:strong ? bold : font}); y -= 16; };
    for (const word of words) { if (font.widthOfTextAtSize(`${text} ${word}`,10) > 510 && text) { draw(); text = ''; } text += (text ? ' ' : '') + word; }
    if (text) draw();
  };
  for (const item of contractTerms(doc,contract)) line(item.text,item.strong);
}

export function contractTerms(doc,contract) {
  const lines = [];
  const line = (text,strong=false) => lines.push({text,strong});
  line(`${contract.number} | ${contract.contractor.company}`,true);
  line(`Effective: ${contract.effectiveDate} | ${doc.name}`);
  line('These payee-specific terms accompany the reference document and are included in the electronic signature.');
  const terms = doc.finance.terms;
  if (terms.rates) {
    const method = { hour:'System utilization hours',trip:'Completed trips',distance:'Trip mileage bands','online hour':'Uber online hours',review:'Requires configuration' }[terms.rules?.model] || terms.paymentBasis;
    line(`Payment basis: ${method}. ${terms.tuiMode === 'tui' ? 'TUI' : 'Non-TUI'}.`,true);
    line('The rates below are the entered rates for this contract, including any differences from the printed reference rates.');
    for (const rate of terms.rates.filter(rate => !(terms.tui?.method === 'distance_bands' && (rate.role === 'incentive' || rate.role === 'reference' && /top.?up/i.test(rate.label))))) {
      line(`${rate.label}: ${rate.amount === '' ? 'Not specified' : `$${Number(rate.amount).toFixed(2)}`} / ${rate.unit}`);
    }
    if (terms.rules?.model === 'distance') line(`Base fare through ${terms.rules.baseMiles} miles; middle fare through ${terms.rules.flatMiles} miles.`);
    if (terms.tuiMode === 'tui') {
      line(`TUI: ${terms.tui?.enabled === false ? 'Disabled' : 'Enabled'}.`,true);
      if (terms.tui?.method === 'distance_bands') for (const tier of terms.tui.tiers || []) {
        const fare = cents => Number.isSafeInteger(cents) ? `$${(cents/100).toFixed(2)}` : 'Not specified';
        line(`${tier.minPercent}% TUI: base fare ${fare(tier.baseCents)}; middle-mile fare ${fare(tier.middleCents)}; excess-mile rate ${fare(tier.mileCents)}.`);
      }
      line('TUI counts only actual logged-in time inside the scheduled window.');
    }
    if (terms.contractCore?.weeklyHours != null) line(`Contracted core hours: ${terms.contractCore.weeklyHours} per week. Timezone: ${terms.contractCore.timezone || 'Not specified'}.`,true);
    for (const route of terms.contractCore?.routes || []) line(`Route / incentive ${route.route}: ${route.days.join(', ')}; ${route.start} - ${route.end}.`);
    if (terms.fuel && terms.fuel.mode !== 'off') line(`Fuel: ${terms.fuel.mode === 'trip' ? 'Per completed trip' : 'In-service mileage'}; benchmark ${FUEL_BENCHMARKS.find((row)=>row.id===terms.fuel.benchmark)?.label || 'not specified'}; price ${terms.fuel.comparison === 'gte' ? 'at or above' : 'above'} ${terms.fuel.threshold || 'not specified'} USD/gallon. MPG: ${Object.entries(terms.fuel.mpg || {}).map(([k,v])=>`${k.replaceAll('_',' ')} ${v}`).join(', ')}`);
    for (const rule of terms.uberStandards || []) line(`${rule.label}: ${rule.requirement}`);
  }
  for (const note of String(terms.notes || '').split('\n').filter(Boolean)) line(note);
  return lines;
}

function addRecord(pdf, { font, bold, doc, contract }) {
  const page = pdf.addPage([612, 792]);
  const L = 56;
  let y = 724;
  const text = (t, x, size, f = font, color = BLACK) => page.drawText(safe(f, t), { x, y, size, font: f, color });
  const line = () => page.drawLine({ start: { x: L, y }, end: { x: 556, y }, thickness: 0.6, color: rgb(0.8, 0.8, 0.83) });
  const when = (d) => (d ? new Date(d).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'long', timeZone: 'America/New_York' }) : 'Not signed');

  text(doc.formHash ? 'Certificate of Electronic Signing' : 'Signing record', L, 22, bold);
  y -= 20; text(`Contract ${contract.number}`, L, 10.5, font, GREY);
  y -= 22; line();

  const pair = (k, v) => { y -= 19; text(k, L, 9.5, font, GREY); fitText(page, font, v, { x: L + 128, w: 372, y: y - 2.6 }, { max: 10, color: BLACK }); };
  pair('Document', `${doc.branch === 'schedulea' ? `Schedule A, Division ${doc.division ?? '-'}` : 'Service Agreement'}, ${doc.variant}`);
  if (doc.formHash) {
    pair('Digital form', doc.name + ' (version ' + doc.templateVersion + ')');
    pair('Form SHA-256', doc.formHash);
    pair('Signed data SHA-256', doc.signedDataHash || 'Awaiting countersignature');
  } else {
    pair('Source file', `${doc.filename} (version ${doc.templateVersion})`);
    pair('Source SHA-256', doc.sourceSha256);
  }
  pair('Contractor', contract.contractor.company);
  pair('Effective date', printValue({ type: 'date' }, contract.effectiveDate));
  if (contract.presentedAt) pair('Presentation', `Played to the end, ${when(contract.presentedAt)}`);
  if (contract.consentAt) pair('E-signature consent', `${contract.contractor.signerName}, ${when(contract.consentAt)}`);

  for (const [role, label] of [['contractor', 'Contractor'], ['countersigner', 'Big Star Transit, LLC']]) {
    const p = doc[role];
    y -= 34; text(label, L, 13, bold, PURPLE);
    y -= 9; line();
    if (!p?.signedAt) { pair('Status', 'Not signed'); continue; }
    pair('Name', p.name || '-');
    if (p.title) pair('Title', p.title);
    pair(p.signature ? 'Signed' : 'Approved', when(p.signedAt));
    if (p.signature?.method) pair('Signature', p.signature.method === 'drawn' ? 'Drawn by hand' : 'Typed and adopted');
    const count = (type) => doc.fields.filter((f) => f.fillBy === role && f.type === type && doc.values?.[f.id]).length;
    const marks = [[count('signature'), 'signature'], [count('initials'), 'initial']].filter(([n]) => n).map(([n, w]) => `${n} ${w}${n > 1 ? 's' : ''}`);
    if (marks.length) pair('Placed', marks.join(', '));
    if (!doc.formHash && p.ip) pair('IP address', p.ip);
    if (!doc.formHash && p.userAgent) pair('Device', p.userAgent.slice(0, 150));
  }
}
