import {
  PDFDocument, PngEmbedder, StandardFonts, beginText, endText, setFontAndSize, setTextMatrix, showText, rgb,
} from '@cantoo/pdf-lib';
import { digitalPages } from './digitalForms.js';
import { BadRequest, isMark, printValue } from './answers.js';

// Check at signing time that a captured mark can be printed later, without
// needing to build a PDF in the signing transaction.
export async function validateImage(mark) {
  const bytes = Buffer.from(mark.image.split(',')[1], 'base64');
  if (bytes.length < 33 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 4000000)
    throw new BadRequest('Use a smaller signature or initials image.');
  try { await PngEmbedder.for(bytes); }
  catch { throw new BadRequest('The signature or initials could not be read. Please sign again.'); }
}

// The browser and the print renderer share the same field values and coordinates.
export function formFields(doc) {
  const placed = [];
  for (const field of doc.fields) {
    const value = doc.values?.[field.id];
    if (value == null || value === '') continue;
    const {page, x, y, w, h, type} = field;
    const box = {page, x, y, w, h, type};
    if (isMark(field)) {
      const image = doc[field.fillBy]?.[type]?.image;
      if (image) placed.push({...box, image});
    } else if (type === 'days' && field.slots?.length) {
      const slots = field.slots;
      const parts = value.length <= slots.length ? value :
        [...value.slice(0, slots.length - 1), value.slice(slots.length - 1).join('/')];
      parts.forEach((text, i) => placed.push({...box, ...slots[i], text}));
    } else placed.push({...box, text:printValue(field, value)});
  }
  return placed;
}

function drawCalendar(page, calendar, fonts) {
  const x = calendar.x, top = page.getHeight() - calendar.y;
  const columns = [0,117,223,331,444];
  const header = top - 60, bottom = header - 16 * calendar.rows.length;
  const line = (x1,y1,x2,y2,gray) => page.drawLine({
    start:{x:x+x1,y:y1}, end:{x:x+x2,y:y2}, color:rgb(gray,gray,gray), thickness:0.5,
  });
  for (const offset of columns) {
    line(offset,top,offset,header,0.2);
    line(offset,header,offset,bottom,0.8);
  }
  line(0,top,444,top,0.2);
  line(0,header,444,header,0.2);
  calendar.columns.forEach((label,i) => {
    const split = label.lastIndexOf(' ', label.includes('(Pay)') ? label.indexOf('(') : label.length);
    [label.slice(0,split), label.slice(split+1)].forEach((text,j) => {
      const width = fonts.sansBold.widthOfTextAtSize(text,11);
      page.drawText(text,{x:x+(columns[i]+columns[i+1]-width)/2,y:top-25-18*j,font:fonts.sansBold,size:11});
    });
  });
  calendar.rows.forEach((row,i) => {
    const y = header - 16 * (i+1);
    line(0,y,444,y,0.8);
    row.forEach((text,j) => page.drawText(text, {x:x+columns[j+1]-3-fonts.serif.widthOfTextAtSize(text,12),
      y:y+4, font:fonts.serif, size:12}));
  });
}

export async function renderForm(doc) {
  const pdf = await PDFDocument.create();
  const fonts = {};
  for (const [key, style] of Object.entries({serif:StandardFonts.TimesRoman,serifBold:StandardFonts.TimesRomanBold,
    sans:StandardFonts.Helvetica,sansBold:StandardFonts.HelveticaBold,mono:StandardFonts.Courier})) {
    fonts[key] = await pdf.embedFont(style);
  }
  for (const {width,height,runs,rules,calendar} of digitalPages(doc)) {
    const page = pdf.addPage([width,height]);
    const names = new Map();
    for (const [key, font] of Object.entries(fonts)) names.set(key,page.node.newFontDictionary(key,font.ref));
    for (const [x1,y1,x2,y2,thickness] of rules) {
      page.drawLine({start:{x:x1,y:height-y1},end:{x:x2,y:height-y2},thickness});
    }
    if (calendar) drawCalendar(page,calendar,fonts);
    for (const {text,font,size,y,words} of runs) {
      if (text === '▪') {
        page.drawRectangle({x:words[0],y:height-y+2,width:3,height:3});
        continue;
      }
      const face = fonts[font];
      const ops = [beginText(),setFontAndSize(names.get(font),size)];
      // Word positions retain justified spacing, including blanks for signatures.
      text.split(/\s+/).forEach((word,i) => {
        // showText emits unkerned glyphs. Match their summed advance to the original width.
        const advance = [...word].reduce((w,c) => w + face.widthOfTextAtSize(c,size),0);
        const scale = words[i*2+1] / advance;
        ops.push(setTextMatrix(scale,0,0,1,words[i*2],height-y),showText(face.encodeText(word)));
      });
      page.pushOperators(...ops,endText());
    }
  }
  return pdf;
}
