import { StandardFontEmbedder, StandardFonts } from '@cantoo/pdf-lib';
import { RevisionError } from '../domain/calculation-revisions.js';

const fonts = Object.fromEntries(Object.entries({
  serif: StandardFonts.TimesRoman, serifBold: StandardFonts.TimesRomanBold,
  sans: StandardFonts.Helvetica, sansBold: StandardFonts.HelveticaBold,
}).map(([name, font]) => [name, StandardFontEmbedder.for(font)]));
const left = run => run.words[0];
const right = run => run.words.at(-2) + run.words.at(-1);
const normalized = text => text.trim().replace(/\s+/g, ' ');

// Identify paragraphs against the immutable original, never against rewrapped
// lines. The same paragraph keeps its identity through subsequent publications.
export function clauseBlocks(page, number, fields) {
  const blocks = [];
  const reserved = fields.filter(field => field.page === number);
  for (const [index,run] of page.runs.entries()) {
    if (!fonts[run.font] || /_{2,}/.test(run.text) || !/[a-zA-Z]/.test(run.text)) continue;
    if (reserved.some(field => run.y >= field.y*page.height && run.y-run.size < (field.y+field.h)*page.height
      && left(run) < (field.x+field.w)*page.width && right(run) > field.x*page.width)) continue;
    const last = blocks.at(-1), prev = page.runs[index-1];
    if (last && last.end === index && prev.font === run.font && prev.size === run.size &&
        run.y-prev.y > run.size && run.y-prev.y < run.size*1.4 &&
        left(run) <= left(prev)+1 && left(run) >= left(prev)-40 && right(prev)-left(prev) > 210) {
      last.end++;
    } else blocks.push({ id:number+'-'+index, page:number, start:index, end:index+1 });
  }
  return blocks.map(block => {
    const runs = page.runs.slice(block.start,block.end);
    return {...block, text:normalized(runs.map(run=>run.text).join(' '))};
  }).filter(block => block.text.length >= 16 && /[a-z]/.test(block.text));
}

// Preserve each line's original horizontal bounds and baseline so edits cannot
// push another paragraph, a table, or a signature onto a different page.
export function layoutClause(page, block, value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8000)
    throw new RevisionError('Enter the revised clause, up to 8,000 characters.');
  const text = normalized(value);
  const slots = page.runs.slice(block.start,block.end);
  const font = fonts[slots[0].font];
  const words = text.split(' ');
  if ([...text].some(char=>!font.encoding.canEncodeUnicodeCodePoint(char.codePointAt(0)))) {
    throw new RevisionError('This wording includes a character the printed font cannot display.');
  }
  const widths = words.map(word => [...word].reduce((sum,char)=>sum+font.widthOfTextAtSize(char,1),0));
  const size = slots[0].size;
  for (let pt=size; pt>=size*0.82; pt-=0.25) {
    const runs = [];
    let i=0;
    for (const slot of slots) {
      if (i === words.length) break;
      const first=i, coords=[];
      let x=left(slot);
      while (i<words.length && x+widths[i]*pt <= right(slot)+0.01) {
        coords.push(x,widths[i]*pt);
        x+=widths[i]*pt+font.widthOfTextAtSize(' ',pt);
        i++;
      }
      if (first===i) break;
      runs.push({text:words.slice(first,i).join(' '),font:slot.font,size:pt,y:slot.y,words:coords});
    }
    if (i===words.length) return {...block,text,runs};
  }
  throw new RevisionError('This wording exceeds the available space. Shorten it to keep the surrounding text and signature fields in place.');
}

export function applyClauses(pages, edits) {
  return pages.map((page,index) => {
    const changes = edits.filter(edit => edit.page === index+1).sort((a,b)=>b.start-a.start);
    if (!changes.length) return page;
    const runs = [...page.runs];
    let rules = page.rules;
    for (const edit of changes) {
      const previous = runs.splice(edit.start,edit.end-edit.start,...edit.runs);
      // Remove obsolete word underlines within replaced text only. Grid lines
      // and blank answer lines must stay in their original positions.
      rules = rules.filter(([x1,y1,x2,y2]) => y1!==y2 || !previous.some(run =>
        y1>run.y && y1-run.y<=2 && x1>=left(run)-1 && x2<=right(run)+1));
    }
    return {...page,runs,rules};
  });
}
