// Checking answers, filling in what we already know, and shaping them for reporting.

export class BadRequest extends Error {
  constructor(message, fields) { super(message); this.status = 400; this.fields = fields; }
}

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MARKS = ['signature', 'initials'];
export const isMark = (f) => MARKS.includes(f.type);

export const today = () => {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
};

const empty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);

/** Returns a clean value for storage, or throws with a message a person can act on. */
export function cleanValue(field, raw) {
  if (empty(raw)) return null;
  const bad = (why) => { throw new BadRequest(`${field.label}: ${why}`, [field.id]); };
  switch (field.type) {
    case 'number':
    case 'money': {
      const n = Number(String(raw).replace(/[$,\s]/g, ''));
      if (!Number.isFinite(n) || n < 0 || n > 1e7) bad('enter a number, for example 40.');
      return field.type === 'money' ? Math.round(n * 100) / 100 : n;
    }
    case 'date':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw)) || new Date(raw+'T00:00:00Z').toISOString().slice(0,10)!==raw) bad('choose a date.');
      return raw;
    case 'time':
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) bad('choose a time.');
      return raw;
    case 'days': {
      if (!Array.isArray(raw) || raw.some((d) => !DAYS.includes(d))) bad('choose days of the week.');
      return DAYS.filter((d) => raw.includes(d));
    }
    default: {
      const s = String(raw).trim().replace(/\s+/g, ' ');
      if (s.length > 160) bad('keep this under 160 characters.');
      return s || null;
    }
  }
}

/** Applies submitted answers for one party. Fields belonging to anyone else are ignored. */
export function applyAnswers(doc, party, submitted = {}) {
  const values = { ...doc.values };
  for (const f of doc.fields) {
    if (f.fillBy !== party || isMark(f) || !(f.id in submitted)) continue;
    const v = cleanValue(f, submitted[f.id]);
    if (v === null) delete values[f.id]; else values[f.id] = v;
  }
  doc.values = values;
  doc.markModified('values');
}

/** Fills blanks we already know the answer to: names, titles and dates. */
export function autofill(doc, contract, party, signer = {}) {
  const known = {
    'contract.effectiveDate': contract.effectiveDate,
    'contractor.company': contract.contractor.company,
    'contractor.signerName': contract.contractor.signerName,
    'contractor.title': contract.contractor.title,
    'contractor.date': party === 'contractor' ? signer.date : undefined,
    'countersigner.name': signer.name,
    'countersigner.title': signer.title,
    'countersigner.date': party === 'countersigner' ? signer.date : undefined,
  };
  const values = { ...doc.values };
  for (const f of doc.fields) {
    if (f.fillBy !== party || !f.source) continue;
    const v = known[f.source];
    if (!empty(v)) values[f.id] = v;
  }
  doc.values = values;
  doc.markModified('values');
}

export const missing = (doc, party) =>
  doc.fields.filter((f) => f.fillBy === party && f.required && empty(doc.values?.[f.id]));

// A start without its end (or the other way round) would print half a shift.
const halfShifts = (doc) => {
  const byKey = Object.fromEntries(doc.fields.map((f) => [f.key, f]));
  const blank = (f) => empty(doc.values?.[f.id]);
  return doc.fields.filter((f) => {
    const m = f.key.match(/^(incentives\.\d+\.)(start|end)(_2)?$/);
    const other = m && byKey[`${m[1]}${m[2] === 'start' ? 'end' : 'start'}${m[3] || ''}`];
    return other && blank(f) && !blank(other);
  });
};

export function requireComplete(doc, party) {
  const gaps = missing(doc, party);
  if (party === 'staff') gaps.push(...halfShifts(doc).filter((f) => !gaps.includes(f)));
  if (gaps.length) {
    const names = gaps.slice(0, 3).map((f) => f.label).join(', ');
    throw new BadRequest(`Still needed: ${names}${gaps.length > 3 ? ` and ${gaps.length - 3} more` : ''}.`, gaps.map((f) => f.id));
  }
}

/**
 * Turns field answers into named data:
 * { contract_hours_per_week: 50, incentives: [{ number: "12", days: ["Mon"], start: "06:00" }], rates: {...} }
 */
export function shapeData(doc) {
  const out = {};
  const incentives = {};
  for (const f of doc.fields) {
    const v = doc.values?.[f.id];
    if (empty(v)) continue;
    const [head, a, b] = f.key.split('.');
    if (head === 'incentives' && b) (incentives[a] ||= {})[b] = isMark(f) ? true : v;
    else if (isMark(f)) { (out.signed ||= {})[f.key] = v; }
    else if (a) (out[head] ||= {})[a] = v;
    else if (!/_\d+$/.test(f.key) || !(f.key.replace(/_\d+$/, '') in out)) out[f.key] = v;
  }
  const list = Object.keys(incentives).sort((x, y) => x - y).map((k) => incentives[k]);
  if (list.length) out.incentives = list;
  if (doc.rates?.length) out.published_rates = Object.fromEntries(doc.rates.map((r) => [r.label, r.amount]));
  return out;
}

/** A signature image must be a small PNG data URL and nothing else. */
export function cleanMark(mark, label) {
  const image = mark?.image;
  const ok = typeof image === 'string' && image.length < 400_000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(image);
  if (!ok) throw new BadRequest(`Add your ${label} first.`);
  return { image, method: mark.method === 'drawn' ? 'drawn' : 'typed', adoptedAt: new Date() };
}

/* Text as it should appear on the printed page. */
export function printValue(field, v) {
  if (empty(v)) return '';
  if (field.type === 'date') { const [y, m, d] = v.split('-'); return `${Number(m)}/${Number(d)}/${y}`; }
  if (field.type === 'money') return Number(v).toFixed(2);
  if (field.type === 'time') {
    const [h, m] = v.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  }
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}
