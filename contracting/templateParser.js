// Turns a blank contract PDF into structured data: who fills which blank, where it
// sits on the page, the rates it fixes, and the headings people navigate by.
import { openPdf, readPage } from './pdfGlyphs.js';

const round = (n) => Math.round(n * 1e5) / 1e5;
const squash = (s) => s.replace(/\s+/g, ' ').trim();

/* ---------- rows ---------- */

function toRows({ chars, rules, upright, width }) {
  const rows = [];
  for (const ch of [...chars].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.findLast((r) => Math.abs(r.y - ch.y) < 3.2);
    if (row) row.chars.push(ch); else rows.push({ y: ch.y, chars: [ch] });
  }

  const textRows = rows.filter((r) => r.chars.some((c) => c.c.trim()));
  for (const row of textRows) {
    row.chars.sort((a, b) => a.x - b.x);
    row.size = Math.max(...row.chars.filter((c) => c.c.trim()).map((c) => c.s));
  }

  // Drawn rules count as blanks when nothing is written on them (that would be underlining).
  for (const rule of rules) {
    const len = rule.x1 - rule.x0;
    if (len > width * 0.55) continue;
    // Rules that meet an upright line are table borders, not blanks.
    if (upright.some((u) => (Math.abs(u.x - rule.x0) < 3 || Math.abs(u.x - rule.x1) < 3) && rule.y > u.y0 - 3 && rule.y < u.y1 + 3)) continue;
    const written = chars.some((c) => c.c.trim() && c.x1 > rule.x0 + 1 && c.x < rule.x1 - 1 && rule.y - c.y > -1.5 && rule.y - c.y < 4.5);
    if (written) continue;
    let row = textRows.filter((r) => rule.y - r.y > -2 && rule.y - r.y < 5 && r.chars.some((c) => c.c.trim() && c.x1 <= rule.x0 + 3))
      .sort((a, b) => Math.abs(a.y - rule.y) - Math.abs(b.y - rule.y))[0];
    if (!row) {
      row = textRows.find((r) => r.ruleOnly && Math.abs(r.y - rule.y) < 3);
      if (!row) { row = { y: rule.y - 1, chars: [], size: 12, ruleOnly: true }; textRows.push(row); }
    }
    (row.rules ||= []).push(rule);
  }
  textRows.sort((a, b) => a.y - b.y);
  return textRows.map(tokenize);
}

/** Splits a row into text and blank tokens, left to right. */
function tokenize(row) {
  const tokens = [];
  let cur = null;
  const flush = () => { if (cur) tokens.push(cur); cur = null; };
  for (const ch of row.chars) {
    const gap = cur ? ch.x - cur.x1 : 0;
    if (ch.c === '_') {
      if (cur?.kind === 'blank' && gap < 2.5) { cur.x1 = Math.max(cur.x1, ch.x1); cur.n++; }
      else { flush(); cur = { kind: 'blank', x0: ch.x, x1: ch.x1, n: 1 }; }
      continue;
    }
    if (cur?.kind === 'blank') flush();
    if (!cur) { if (!ch.c.trim()) continue; cur = { kind: 'text', x0: ch.x, x1: ch.x1, text: '', bold: ch.bold }; }
    if (cur.text && gap > 14 && ch.c.trim()) { flush(); cur = { kind: 'text', x0: ch.x, x1: ch.x1, text: '', bold: ch.bold }; }
    else if (cur.text && gap > ch.s * 0.18 && !/\s$/.test(cur.text)) cur.text += ' ';
    cur.text += ch.c;
    if (ch.c.trim()) cur.x1 = ch.x1;
  }
  flush();
  for (const r of row.rules || []) tokens.push({ kind: 'blank', x0: r.x0, x1: r.x1, n: 99, ruleY: r.y });
  const kept = tokens
    .filter((t) => (t.kind === 'text' ? squash(t.text) : t.n >= 3))
    .map((t) => (t.kind === 'text' ? { ...t, text: squash(t.text) } : t))
    .sort((a, b) => a.x0 - b.x0);
  const text = squash(kept.map((t) => (t.kind === 'text' ? t.text : '____')).join(' '));
  return { y: row.y, size: row.size, tokens: kept, text, x0: kept[0]?.x0 ?? 0, x1: kept.at(-1)?.x1 ?? 0, bold: kept.every((t) => t.kind === 'blank' || t.bold) };
}

/* ---------- blanks to fields ---------- */

const isBigStar = (t) => /big\s*star\s+transit/i.test(t);
const isContractor = (t) => /^(contractor|provider|subcontractor)\b/i.test(t);

const CONTRACTOR = 'contractor';   // fills while signing
const STAFF = 'staff';             // Big Star fills before sending
const COUNTER = 'countersigner';   // Big Star fills after the contractor signs

/** Context for one blank: words to its left, right and underneath. */
function contextOf(rows, ri, ti) {
  const row = rows[ri];
  const prev = row.tokens[ti - 1];
  const next = row.tokens[ti + 1];
  const b = row.tokens[ti];
  const left = prev?.kind === 'text' ? prev.text : '';
  const right = next?.kind === 'text' ? next.text : '';
  let below = '';
  for (let r = ri + 1; r < rows.length && rows[r].y - row.y < 19; r++) {
    const hit = rows[r].tokens.find((t) => t.kind === 'text' && t.x0 < b.x1 && t.x1 > b.x0);
    if (hit) { below = hit.text; break; }
  }
  return { left, right, below };
}

/** Looks straight up the page for the column heading a signature line sits under. */
function columnParty(rows, ri, blank) {
  for (let r = ri - 1; r >= 0 && rows[ri].y - rows[r].y < 190; r--) {
    for (const t of rows[r].tokens) {
      if (t.kind !== 'text' || Math.abs(t.x0 - blank.x0) > 45) continue;
      if (isBigStar(t.text) && t.text.length < 40) return COUNTER;
      if (isContractor(t.text)) return CONTRACTOR;
    }
  }
  return null;
}

const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const trimLabel = (s) => sentence(squash(s.replace(/^rate:\s*(?=\S)/i, '').replace(/[:$(),.\s]+$/g, '').replace(/^[(),.:\s]+/g, '')));

const rateKey = (label) => 'rates.' + label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

function detectFields(pages) {
  const fields = [];
  const seen = {};
  const uniq = (key) => { seen[key] = (seen[key] || 0) + 1; return seen[key] === 1 ? key : `${key}_${seen[key]}`; };
  const state = { incentive: 0, time: 0, block: null, pendingParty: null, blocks: 0 };

  const add = (page, rowY, blank, f) => {
    const lift = f.type === 'signature' ? 24 : f.type === 'initials' ? 17 : 13.5;
    const base = blank.ruleY ?? rowY + 2;
    const field = {
      id: `f${fields.length + 1}`,
      key: uniq(f.key),
      label: f.label, type: f.type, fillBy: f.fillBy,
      required: f.required ?? true, group: f.group, source: f.source || null,
      page: page.number,
      x: round(blank.x0 / page.width), y: round((base - lift) / page.height),
      w: round((blank.x1 - blank.x0) / page.width), h: round(lift / page.height),
    };
    if (f.slots) field.slots = f.slots.map((s) => ({ x: round(s.x0 / page.width), w: round((s.x1 - s.x0) / page.width) }));
    if (f.unit) field.unit = f.unit;
    fields.push(field);
  };

  const signer = (party) => (party === COUNTER
    ? { name: 'countersigner.name', title: 'countersigner.title', date: 'countersigner.date', who: 'Big Star' }
    : { name: 'contractor.signerName', title: 'contractor.title', date: 'contractor.date', who: 'Contractor' });

  for (const page of pages) {
    const { rows } = page;
    state.block = null;

    rows.forEach((row, ri) => {
      const t = row.text;
      if (isBigStar(t) && t.length < 42) state.pendingParty = COUNTER;
      else if (/^(exhibit|schedule|additional terms)\b/i.test(t) && t.length < 60) state.pendingParty = null;

      const blanks = row.tokens.filter((k) => k.kind === 'blank');

      // "Core Rate Guarantee   $" with no amount printed after the sign is a rate left open.
      row.tokens.forEach((tok, ti) => {
        if (tok.kind !== 'text' || !/\$$/.test(tok.text)) return;
        const next = row.tokens[ti + 1];
        if (next ? next.kind === 'blank' || /^[\d.$]/.test(next.text) : t.length > 60) return;
        const first = row.tokens[0];
        const tier = first !== tok && /^\d[\d.]*%?\s*[-–]/.test(first.text || '') ? first.text : null;
        const label = tier ? `Top up at ${tier.replace(/\s*[-–]\s*/, '–')}` : trimLabel(row.tokens.slice(0, ti + 1).map((k) => k.text || '').join(' ')) || 'Rate';
        add(page, row.y, { x0: tok.x1 + 1, x1: next ? next.x0 - 1 : tok.x1 + 72 }, {
          key: rateKey(label), label, type: 'money', fillBy: STAFF, group: 'Rates', unit: '$',
        });
      });
      if (!blanks.length) return;

      // Week days: a run of blanks separated by commas is one answer, not six.
      if (blanks.length >= 5 && row.tokens.every((k) => k.kind === 'blank' || /^(,|week days:?|incentive (hours|number):?)$/i.test(k.text))) {
        const n = state.incentive || (state.incentive = 1);
        add(page, row.y, { x0: blanks[0].x0, x1: blanks.at(-1).x1 }, {
          key: `incentives.${n}.days`, label: 'Week days', type: 'days', fillBy: STAFF, required: n === 1, group: `Incentive ${n}`, slots: blanks,
        });
        return;
      }

      row.tokens.forEach((blank, ti) => {
        if (blank.kind !== 'blank') return;
        const { left, right, below } = contextOf(rows, ri, ti);
        const before = squash(row.tokens.slice(0, ti).map((k) => (k.kind === 'text' ? k.text : '____')).join(' '));
        const prevRow = rows[ri - 1]?.text || '';
        const nextRow = rows[ri + 1]?.text || '';
        const around = squash(`${prevRow} ${t} ${nextRow}`);
        const put = (f) => add(page, row.y, blank, f);
        const office = (key, label, type = 'initials', group = 'Office review') =>
          put({ key, label, type, fillBy: COUNTER, required: false, group, source: type === 'initials' ? null : undefined });

        /* Incentive schedule */
        if (/incentive number:?$/i.test(left) || (/^$/.test(left) && /REVIEWED$/i.test(right) && ti === 0)) {
          state.incentive += 1; state.time = 0;
          const n = state.incentive;
          return put({ key: `incentives.${n}.number`, label: 'Incentive number', type: 'text', fillBy: STAFF, required: n === 1, group: `Incentive ${n}` });
        }
        if (/reviewed:?$/i.test(left)) {
          const n = state.incentive;
          const rowHasIncentive = n && /incentive|____.*reviewed/i.test(t) && !/^(qc|ns)?\s*reviewed/i.test(t);
          return rowHasIncentive
            ? office(`incentives.${n}.reviewed`, 'Reviewed', 'initials', `Incentive ${n}`)
            : office('qc_reviewed', 'QC reviewed');
        }
        if (/deployed:?$/i.test(left) || /^active date$/i.test(below)) {
          return office(state.incentive ? `incentives.${state.incentive}.deployed` : 'deployed', 'Deployed (active date)', 'date', state.incentive ? `Incentive ${state.incentive}` : 'Office review');
        }
        if (/^to$/i.test(right) || /^to$/i.test(left) || /^(start|end)$/i.test(below)) {
          const n = state.incentive || 1;
          const part = ['start', 'end', 'start_2', 'end_2'][state.time++] || `time_${state.time}`;
          const second = part.endsWith('_2');
          return put({
            key: `incentives.${n}.${part}`, label: `${/start/.test(part) ? 'Start' : 'End'}${second ? ' (second shift)' : ''}`,
            type: 'time', fillBy: STAFF, required: n === 1 && !second, group: `Incentive ${n}`,
          });
        }

        /* Signature blocks */
        const sigLabel = /^(by|signed|signature):?$/i.test(left) || /^signature$/i.test(below);
        if (sigLabel) {
          let party = /^signature$/i.test(below) ? columnParty(rows, ri, blank) : null;
          if (!party) party = state.pendingParty || CONTRACTOR;
          state.pendingParty = null;
          state.block = party;
          const who = signer(party).who;
          return put({ key: `signature_${party}`, label: `${who} signature`, type: 'signature', fillBy: party, group: `${who} signature` });
        }
        const party = /^name$/i.test(below) ? columnParty(rows, ri, blank) || CONTRACTOR : state.block || state.pendingParty || CONTRACTOR;
        const s = signer(party);
        if (/^name:?$/i.test(left) || /^name$/i.test(below)) return put({ key: `signer_name_${party}`, label: `${s.who} name`, type: 'text', fillBy: party, group: `${s.who} signature`, source: s.name });
        if (/^title:?$/i.test(left)) return put({ key: `signer_title_${party}`, label: `${s.who} title`, type: 'text', fillBy: party, group: `${s.who} signature`, source: s.title });
        if (/^date:?$/i.test(left)) return put({ key: `signed_date_${party}`, label: `${s.who} date signed`, type: 'date', fillBy: party, group: `${s.who} signature`, source: s.date });
        if (/^provider:?$/i.test(left)) return put({ key: 'contractor_name', label: 'Provider', type: 'text', fillBy: CONTRACTOR, group: 'Parties', source: 'contractor.company' });
        if (/^:$/.test(right) && !left) { state.pendingParty = null; state.block = CONTRACTOR; return put({ key: 'contractor_name', label: 'Contractor', type: 'text', fillBy: CONTRACTOR, group: 'Parties', source: 'contractor.company' }); }

        /* Initials: "____ / ____", "Initials: ____", "Compliance ____", "Approval ____" */
        if (/^____ ?\/ ?____$/.test(t)) {
          const p = ti === 0 ? CONTRACTOR : COUNTER;
          return put({ key: `initials_${p}`, label: `${signer(p).who} initials`, type: 'initials', fillBy: p, group: `${signer(p).who} signature` });
        }
        if (/\binitials?:?$/i.test(left)) {
          const p = /big\s*star|company/i.test(left) ? COUNTER : CONTRACTOR;
          return put({ key: `initials_${p}`, label: `${signer(p).who} initials`, type: 'initials', fillBy: p, group: `${signer(p).who} signature` });
        }
        if (/(compliance|approval|approved( by)?):?$/i.test(left) && left.length < 30) {
          const label = trimLabel(left);
          return office(label.toLowerCase().replace(/\W+/g, '_'), label);
        }

        /* Parties and dates in the opening paragraph */
        if (/effective date/i.test(right) || /entered into as of$/i.test(left) || (ti === 0 && /entered into as of$/i.test(prevRow))) {
          return put({ key: 'effective_date', label: 'Effective date', type: 'date', fillBy: STAFF, group: 'Parties', source: 'contract.effectiveDate' });
        }
        if (/^,? ?an? (independent )?(contractor|provider)/i.test(right) || (/, ?and$/i.test(left) && /contractor|provider/i.test(`${right} ${nextRow}`.slice(0, 48)))) {
          return put({ key: 'contractor_name', label: 'Contractor', type: 'text', fillBy: STAFF, group: 'Parties', source: 'contractor.company' });
        }

        /* Commercial terms */
        if (/\$$/.test(left)) {
          const base = trimLabel(before.split('____').at(-1).replace(/\$$/, '')) || 'Rate';
          const label = /^rate$/i.test(base) ? 'Hourly rate' : base;
          const phase = rows.slice(Math.max(0, ri - 1), ri).find((r) => /start up|full scale/i.test(r.text));
          const prefix = phase ? (/start/i.test(phase.text) ? 'Start-up ' : 'Full-scale ') : '';
          state.phase = prefix;
          return put({ key: rateKey(prefix + label), label: sentence((prefix + label).trim().replace(/^(\S+) H/, '$1 h')), type: 'money', fillBy: STAFF, group: 'Rates', unit: '$' });
        }
        if (/\(.*date\)|\(full scale/i.test(right)) {
          return put({ key: /full/i.test(right) ? 'full_scale_date' : 'start_up_date', label: /full/i.test(right) ? 'Full scale no later than' : 'Start-up date', type: 'date', fillBy: STAFF, group: 'Contract terms' });
        }
        const hours = /hours per week|weekly supply hours/i.test(`${right} ${nextRow.slice(0, 30)}`);
        if (hours || /total of$/i.test(left)) {
          const words = `${before} ${/____/.test(before) ? '' : prevRow}`;
          const program = /go\s*link/i.test(before.split('____').at(-1)) ? 'GoLink' : /\bADA\b/.test(before.split('____').at(-1) || words) ? 'ADA' : /go\s*link/i.test(t) && ti === 1 ? 'GoLink' : '';
          const supply = /supply hours/i.test(right);
          const label = supply ? `${state.phase || ''}Weekly supply hours`.replace(/ W/, ' w') : `${program ? program + ' hours' : 'Contract hours'} per week`;
          return put({ key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_'), label, type: 'number', fillBy: STAFF, group: 'Contract terms', unit: 'hrs/week', required: !/and\/or/i.test(around) });
        }
        if (/^(units|vehicles)\b/i.test(right)) {
          const what = /^vehicles/i.test(right) ? 'Vehicles' : 'Units';
          const inOp = /in operation/i.test(right);
          const label = inOp ? `${state.phase || ''}Units in operation`.replace(/ U/, ' u') : `${what} to operate`;
          return put({ key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_'), label, type: 'number', fillBy: STAFF, group: 'Contract terms' });
        }

        /* Anything else: label it from the nearest words so a new kind of document still works. */
        const near = left && left.length < 48 ? left : below && below.length < 40 ? below : right && right.length < 40 ? right : (left || right).split(' ').slice(left ? -5 : 0, left ? undefined : 5).join(' ');
        const label = trimLabel(near) || `Field ${fields.length + 1}`;
        const type = /\bdate\b/i.test(near) ? 'date' : /\b(hours|number of|quantity|units|vehicles)\b/i.test(near) ? 'number' : /\btime\b/i.test(near) ? 'time' : 'text';
        return put({ key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48) || 'field', label, type, fillBy: STAFF, required: false, group: 'Other fields' });
      });
    });
  }
  return fields;
}

/* ---------- facts printed in the document ---------- */

function detectSections(pages) {
  const out = [];
  for (const p of pages) {
    for (const r of p.rows) {
      const push = (title, level) => out.push({ title: squash(title).replace(/[:.]$/, ''), level, page: p.number, y: round(r.y / p.height) });
      const centered = Math.abs((r.x0 + r.x1) / 2 - p.width / 2) < 14;
      let m;
      if (centered && r.bold && /^[A-Z0-9 ,&'–-]{6,70}$/.test(r.text) && !/^(BIG STAR|IN WITNESS|RATES)/.test(r.text)) push(r.text, 1);
      else if ((m = r.text.match(/^(\d{1,2})\.\s+([A-Z][^.:]{2,60})[.:]/)) || (m = r.text.match(/^([IVX]{1,5})\.\s+([A-Z][^:]{2,50}):?/))) push(`${m[1]}. ${m[2]}`, 2);
    }
  }
  return out.filter((s, i) => !i || s.title !== out[i - 1].title);
}

function detectRates(pages, kind) {
  if (kind !== 'schedulea') return { rates: [], tiers: [] };
  let start = pages.findLastIndex((p) => p.rows.some((r) => /^schedule a$/i.test(r.text) || /^schedule a\b.{0,20}$/i.test(r.text)));
  if (start < 0) start = 0;
  const rates = [];
  const tiers = [];
  for (const p of pages.slice(start)) {
    for (let i = 0; i < p.rows.length; i++) {
      const r = p.rows[i];
      let m = r.text.match(/^(\d[\d.]*%?\s*[-–]\s*\d[\d.]*%|\d[\d.]*%(?:\s+and below)?)\s+((?:An?|Core|Not|Paid)\b.+)$/i);
      if (m) { tiers.push({ range: m[1].replace(/\s*[-–]\s*/, ' – '), payment: m[2] }); continue; }
      if (rates.length > 9 || r.text.length > 92 || /____|example|liquidated|=|per occurrence|replacement|fee of/i.test(r.text)) continue;
      m = r.text.match(/\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})(?!\d)/g);
      if (m?.length !== 1 || i > 34) continue;
      const amount = Number(m[0].replace(/[$,\s]/g, ''));
      let label = r.text.replace(/\$\s?[\d.,]+/, ' ');
      if (/\b(for|of|below|over|rate of)\s*$/i.test(label.split(' ').slice(0, -1).join(' ')) || /[a-z]\.\s/i.test(label)) continue;
      if (/\d\.\d/.test(label)) continue; // a chart row, not a rate
      label = trimLabel(label).replace(/^([^:]{3,24}):\s+per\b/i, '$1 per');
      const above = p.rows[i - 1]?.text || '';
      if (/^per trip rate$/i.test(label) && above.length < 46) label = trimLabel(above);
      if (label && label.split(' ').length <= 14 && !rates.some((x) => x.label === label && x.amount === amount)) rates.push({ label, amount });
    }
  }
  return { rates, tiers };
}

function detectPlace(pages, kind) {
  if (kind !== 'schedulea') return null;
  for (const p of pages.toReversed()) {
    const i = p.rows.findIndex((r) => /^performance metrics and/i.test(r.text));
    if (i < 0) continue;
    const t = p.rows[i + 1]?.text || '';
    if (!t || t.length > 70 || /^(rate|[IVX]+\.)/i.test(t)) return null;
    const m = t.match(/^([A-Z][A-Za-z .]+?,\s*[A-Z]{2})\b\s*(.*)$/);
    return m ? { location: m[1], client: m[2] || null } : /^[A-Z][a-z]+ Texas$/.test(t) ? { location: t.replace(' ', ', '), client: null } : { location: null, client: t };
  }
  return null;
}

/* ---------- facts in the file name ---------- */

export function describeFile(filename, kind) {
  const base = squash(filename.replace(/\.pdf$/i, '').replace(/\.xlsx?$/i, '').replace(/_/g, ' '));
  const division = base.match(/\bDIV\.?\s*(\d{1,3})/i)?.[1];
  const year = base.match(/\b(20\d{2})\b/)?.[1];
  const tui = /\bTUI\b/i.test(base);
  let variant = base
    .replace(/\bDIV\.?\s*\d{1,3}/i, '').replace(/\b20\d{2}\b/g, '').replace(/\bschedule a\b/i, '').replace(/\brates?\b/i, '')
    .replace(/\bTUI\b/i, '').replace(/\baddendum to .*/i, 'Addendum').replace(/\bMASTER\b/i, '').replace(/\bcontract for transportation services\b/i, '');
  variant = squash(variant)
    .replace(/DayService/i, 'Day service').replace(/NightService/i, 'Night service').replace(/UberWAV/i, 'Uber WAV')
    .replace(/\bPROVIDER\b/, 'Provider').replace(/\bXTNDED\b/i, 'extended').replace(/\bW Fleet\b/i, 'with fleet')
    .replace(/\bOWNER OP\b/i, 'Owner operator').replace(/^IO$/, 'Independent operator').replace(/\bFINAL\b/, 'Final').replace(/^Addendum$/, 'Addendum');
  if (kind === 'serviceagreement') variant = squash(`${tui ? 'Top Up Incentive' : 'Standard'} ${variant}`);
  return {
    division: kind === 'schedulea' && division ? Number(division) : null,
    year: year ? Number(year) : null,
    agreementType: tui ? 'TUI' : 'STANDARD',
    variant: variant || 'Standard rates',
  };
}

/* ---------- entry point ---------- */

export async function parseTemplate(buffer, filename, kind) {
  const doc = await openPdf(buffer);
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const raw = await readPage(page);
    pages.push({ number: n, width: raw.width, height: raw.height, rows: toRows(raw) });
    page.cleanup();
  }
  await doc.loadingTask.destroy();

  const info = describeFile(filename, kind);
  if (kind === 'schedulea') {
    // Footers read "DIV10 UBER WAV ADDENDUM 2024" and fill in what the file name leaves out.
    const foot = pages.flatMap((p) => p.rows).map((r) => r.text.match(/^DIV\s?(\d{1,3})\b.*?(20\d{2})?$/i)).find(Boolean);
    if (!info.division && foot) info.division = Number(foot[1]);
    if (!info.year && foot?.[2]) info.year = Number(foot[2]);
  }
  const fields = detectFields(pages);
  const text = pages.map((p) => p.rows.map((r) => r.text).join('\n'));

  const warnings = [];
  if (text.join('').length < 200) warnings.push('This looks like a scan. No text could be read, so fields must be placed by hand.');
  if (kind === 'schedulea' && !info.division) warnings.push('No division number was found in the file name or footer.');
  if (!fields.some((f) => f.type === 'signature' && f.fillBy === CONTRACTOR)) warnings.push('No contractor signature line was found.');

  return {
    ...info, ...detectPlace(pages, kind), ...detectRates(pages, kind),
    pageCount: pages.length, pageSizes: pages.map(({ width, height }) => ({ width, height })),
    fields, sections: detectSections(pages), text, warnings,
  };
}
