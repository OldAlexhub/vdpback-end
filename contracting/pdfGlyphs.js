// Reads a PDF page into exact glyph positions and drawn horizontal rules.
// Contract blanks are sometimes typed underscores and sometimes drawn lines,
// so both have to come out of the same coordinate system.
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const require = createRequire(import.meta.url);
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const asset = (name) => path.join(PDFJS_DIR, name).replaceAll('\\', '/') + '/';

export const openPdf = async (buffer) => {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
    standardFontDataUrl: asset('standard_fonts'),
    cMapUrl: asset('cmaps'),
    cMapPacked: true,
    wasmUrl: asset('wasm'),
  }).promise;
  if (doc.numPages > 100) { await doc.loadingTask.destroy(); throw new Error('PDF exceeds 100 pages.'); }
  return doc;
};

const { OPS } = pdfjs;
const mul = (a, b) => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const PATH_ARGS = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 }; // move, line, cubic, quad, close

function collectSegments(buffer, ctm, out) {
  let i = 0, cur = null, start = null;
  const push = (a, b) => {
    const [x0, y0] = apply(ctm, ...a);
    const [x1, y1] = apply(ctm, ...b);
    out.push({ x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: Math.min(y0, y1), y1: Math.max(y0, y1) });
  };
  while (i < buffer.length) {
    const op = buffer[i++];
    const n = PATH_ARGS[op];
    if (n === undefined) return;
    const a = Array.from(buffer.slice(i, i + n));
    i += n;
    if (op === 0) { cur = a; start = a; }
    else if (op === 1) { if (cur) push(cur, a); cur = a; }
    else if (op === 4) { if (cur && start) push(cur, start); cur = start; }
    else cur = a.slice(-2);
  }
}

/** Returns { width, height, chars, rules } with y measured down from the top. */
export async function readPage(page) {
  const [vx0, vy0, vx1, vy1] = page.view;
  const width = vx1 - vx0;
  const height = vy1 - vy0;
  const ol = await page.getOperatorList();

  const chars = [];
  const segs = [];
  let g = { ctm: [1, 0, 0, 1, -vx0, -vy0], font: null, size: 12, cs: 0, ws: 0, hs: 1, lead: 0, rise: 0 };
  const stack = [];
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = tm;
  const move = (x, y) => { tlm = mul(tlm, [1, 0, 0, 1, x, y]); tm = tlm; };

  for (let i = 0; i < ol.fnArray.length; i++) {
    const a = ol.argsArray[i];
    switch (ol.fnArray[i]) {
      case OPS.save: stack.push({ ...g }); break;
      case OPS.restore: if (stack.length) g = stack.pop(); break;
      case OPS.transform: g.ctm = mul(g.ctm, a); break;
      case OPS.paintFormXObjectBegin: stack.push({ ...g }); if (a?.[0]) g.ctm = mul(g.ctm, a[0]); break;
      case OPS.paintFormXObjectEnd: if (stack.length) g = stack.pop(); break;
      case OPS.beginText: tm = [1, 0, 0, 1, 0, 0]; tlm = tm; break;
      case OPS.setFont: g.font = a[0]; g.size = a[1]; break;
      case OPS.setCharSpacing: g.cs = a[0]; break;
      case OPS.setWordSpacing: g.ws = a[0]; break;
      case OPS.setHScale: g.hs = a[0] / 100; break;
      case OPS.setLeading: g.lead = a[0]; break;
      case OPS.setTextRise: g.rise = a[0]; break;
      case OPS.setTextMatrix: { const m = a.length === 6 ? a : a[0]; tm = Array.from(m); tlm = tm; break; }
      case OPS.moveText: move(a[0], a[1]); break;
      case OPS.setLeadingMoveText: g.lead = a[1]; move(a[0], a[1]); break;
      case OPS.nextLine: move(0, g.lead > 0 ? -g.lead : g.lead); break;
      case OPS.showText: {
        const glyphs = a[0] || [];
        const size = Math.abs(g.size);
        for (const gl of glyphs) {
          if (typeof gl === 'number') { tm = mul(tm, [1, 0, 0, 1, (-gl / 1000) * g.size * g.hs, 0]); continue; }
          if (!gl) continue;
          const w0 = (gl.width / 1000) * g.size * g.hs;
          const m = mul(g.ctm, tm);
          const [x, y] = apply(m, 0, g.rise);
          const [x1] = apply(m, w0, g.rise);
          const s = size * Math.hypot(m[2], m[3]);
          if (gl.unicode) chars.push({ c: gl.unicode, x, x1, y: height - y, s, font: g.font });
          tm = mul(tm, [1, 0, 0, 1, w0 + (g.cs + (gl.isSpace ? g.ws : 0)) * g.hs, 0]);
        }
        break;
      }
      case OPS.constructPath:
        if (a?.[1]?.[0] && a[0] !== OPS.endPath) collectSegments(a[1][0], g.ctm, segs);
        break;
      default:
    }
  }

  const bold = new Set();
  for (const f of new Set(chars.map((c) => c.font))) {
    try { if (/bold/i.test(page.commonObjs.get(f)?.name || '')) bold.add(f); } catch { /* font not resolved */ }
  }
  for (const c of chars) c.bold = bold.has(c.font);

  const flat = segs.filter((s) => s.y1 - s.y0 < 1.5 && s.x1 - s.x0 > 18)
    .map((s) => ({ x0: s.x0, x1: s.x1, y: height - (s.y0 + s.y1) / 2 }));
  const upright = segs.filter((s) => s.x1 - s.x0 < 1.5 && s.y1 - s.y0 > 6)
    .map((s) => ({ x: s.x0, y0: height - s.y1, y1: height - s.y0 }));
  // A thin filled rectangle yields its top and bottom edge; keep one rule.
  const rules = [];
  for (const r of flat.sort((p, q) => p.y - q.y || p.x0 - q.x0)) {
    if (!rules.some((o) => Math.abs(o.y - r.y) < 2 && Math.abs(o.x0 - r.x0) < 2 && Math.abs(o.x1 - r.x1) < 2)) rules.push(r);
  }
  return { width, height, chars, rules, upright };
}
