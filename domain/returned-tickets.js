import { createHash, randomUUID } from 'node:crypto';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { StatementError } from './provider-statements.js';
import { fuelWeek } from './fuel-rules.js';

const fail = (message, status) => { throw new StatementError(message, status); };
const normalize = s => String(s || '').trim().replace(/\s+/g, ' ').toUpperCase();
const headers = ['PARTNER NAME','DriverName','Date','Trips','Fare To Collect','# Tickets Collected','# PAW Pass Used','# No Pay',
  '$ Ticket Value','$ PAW Pass Value','$ No Pay Value','Cash to be Deducted','Operator Reported Cash','Difference (L-M)'];
const hash = value => createHash('sha256').update(value).digest('hex');

// Read only the export table. Never run macros, resolve links or evaluate workbook formulas.
function xml(bytes, start, text, end) {
  const parser = new SaxesParser();
  parser.on('doctype', () => fail('Document declarations are not supported.'));
  parser.on('opentag', start);
  parser.on('text', text);
  parser.on('closetag', end);
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
}
function cells(bytes) {
  const names = new Set();
  let size = 0;
  const files = unzipSync(bytes, { filter(entry) {
    if (names.has(entry.name) || names.size >= 100 || (size += entry.originalSize) > 6000000 ||
        /vbaProject|worksheets\/sheet(?!1\.xml)/i.test(entry.name)) fail('Use one unmodified .xlsx ticket export per file.');
    names.add(entry.name);
    return ['xl/workbook.xml','xl/sharedStrings.xml','xl/worksheets/sheet1.xml'].includes(entry.name);
  } });
  const strings = [], rows = [];
  let value, reading = false, row, col, type;
  xml(files['xl/workbook.xml'], tag => {
    if (tag.name === 'workbookPr' && /^(true|1)$/.test(tag.attributes.date1904)) fail('Use the standard Excel date system.');
  }, () => {}, () => {});
  if (files['xl/sharedStrings.xml']) xml(files['xl/sharedStrings.xml'], tag => {
    if (tag.name === 'si') value = '';
    reading = tag.name === 't';
  }, s => { if (reading) value += s; }, tag => {
    if (tag.name === 'si') strings.push(value);
    reading = false;
  });
  xml(files['xl/worksheets/sheet1.xml'], ({name, attributes}) => {
    if (name === 'row') row = [];
    if (name === 'c') {
      col = /^([A-N])\d+$/.test(attributes.r) ? attributes.r.charCodeAt(0) - 65 : -1;
      type = attributes.t;
      value = '';
    }
    if (name === 'f' && ![5,8,11,13].includes(col)) fail('Use original ticket values without added formulas.');
    reading = name === 'v' || name === 't';
  }, s => { if (reading) value += s; }, ({name}) => {
    reading = false;
    if (name === 'c' && value !== '') {
      if (col < 0 || row[col] !== undefined) fail('Unexpected or repeated ticket column.');
      row[col] = type === 's' ? strings[Number(value)] : value;
    }
    if (name === 'row' && row.length) rows.push(row);
  });
  return rows;
}
export function readTickets(bytes, cycle) {
  if (!bytes?.length || bytes.length > 600000) fail('Choose a ticket workbook up to 600 KB.');
  let rows;
  try { rows = cells(bytes); } catch (e) {
    if (e instanceof StatementError) throw e;
    fail('Cannot read this ticket workbook. Choose the original Excel export.');
  }
  const header = rows.shift();
  if (!header || headers.some((h,i) => normalize(header[i]) !== normalize(h))) fail('Expected the 14 columns from the returned-ticket export.');
  const footer = rows.at(-1);
  if (footer?.[5] && footer.filter(Boolean).length === 1) {
    rows.pop();
    if (Number(footer[5]) !== rows.reduce((sum,r) => sum + Number(r[5]),0)) fail('The ticket count does not match the footer.');
  }
  if (!rows.length || rows.length > 3000) fail('Choose an export with 1 to 3,000 driver-days.');
  const seen = new Set();
  return rows.map((r,i) => {
    const invalid = detail => fail('Ticket row ' + (i + 2) + ' — ' + detail);
    const partner = normalize(r[0]), driver = normalize(r[1]);
    if (!partner || !driver || partner.length > 160 || driver.length > 160) invalid('check partner and driver.');
    if (!/^\d{5}$/.test(r[2])) invalid('expected a service date.');
    const date = new Date((Number(r[2]) - 25569) * 86400000).toISOString().slice(0,10);
    if (date < cycle.startDate || date > cycle.endDate) invalid(date + ' is outside the chosen cycle.');
    const key = JSON.stringify([partner, driver, date]);
    if (seen.has(key)) invalid('duplicate driver-day.');
    seen.add(key);
    const number = (index, factor = 1) => {
      const raw = r[index], n = Number(raw)*factor;
      if (!/^\d+(\.\d+)?$/.test(raw) || n > 10000000 || Math.abs(n - Math.round(n)) > 1e-6) invalid('check ' + headers[index] + '.');
      return Math.round(n);
    };
    const fare = number(4,100), tickets = number(8,100), passes = number(9,100), noPay = number(10,100);
    const cash = fare - tickets - passes - noPay, reported = number(12,100);
    if (cash < 0 || (r[11] !== undefined && number(11,100) !== cash)) invalid('cash deduction does not reconcile.');
    return { partner, driver, date, trips: number(3), ticketCount: number(5), passCount: number(6), noPayCount: number(7),
      fare, tickets, passes, noPay, cash, reported, difference: reported - cash };
  });
}

export const latestTickets = (rows, divisionId, cycleId) => rows?.findLast(r => r.divisionId === divisionId && r.cycleId === cycleId) || null;
export const currentTickets = (statement, rows) => statement.division.code !== 'DIV_6' ||
  (statement.returnedTickets?.id || null) === (latestTickets(rows, statement.division.id, statement.cycle.id)?.id || null);

export function ticketRevision(previous, division, cycle, input, actor, now) {
  if (division.code !== 'DIV_6' || !Array.isArray(input.files) || ![1,2].includes(input.files.length)) fail('Choose one or two Division 6 ticket exports.');
  if (input.expectedId !== (previous?.id || null)) fail('Ticket data changed. Reopen the upload.',409);
  const weeks = new Map();
  for (const encoded of input.files) {
    if (typeof encoded !== 'string' || !/^[a-zA-Z0-9+/]+=*$/.test(encoded)) fail('Choose an Excel workbook.');
    const bytes = Buffer.from(encoded, 'base64'), sha256 = hash(bytes);
    const rows = readTickets(bytes, cycle);
    for (const week of new Set(rows.map(r => fuelWeek(r.date)))) {
      if (weeks.has(week)) fail('Both files contain the same service week.');
      weeks.set(week, { week, sha256, rows: rows.filter(r => fuelWeek(r.date) === week) });
    }
  }
  for (const old of previous?.weeks || []) if (!weeks.has(old.week)) weeks.set(old.week, old);
  const next = [...weeks.values()].sort((a,b) => a.week.localeCompare(b.week));
  if (JSON.stringify(next) === JSON.stringify(previous?.weeks)) return previous;
  return { id: randomUUID(), divisionId: division.id, cycleId: cycle.id, previousId: previous?.id || null,
    weeks: next, at: now.toISOString(), by: { id: actor.id, name: actor.displayName || actor.username } };
}

export function ticketDeductions(upload, snapshot, payee, facts, gap) {
  const days = new Map(), rows = [], issues = [];
  for (const f of facts) {
    if (!f.completedTrips) continue;
    const key = f.operatorId + ':' + f.date;
    const day = days.get(key) || { date:f.date, operatorId:f.operatorId, trips:0 };
    day.trips += f.completedTrips;
    days.set(key,day);
  }
  const owner = normalize(payee.name);
  const roster = payee.type === 'operator' ? snapshot.operators : snapshot.providers;
  const unique = roster.filter(p => normalize(p.name) === owner).length === 1;
  const source = upload?.weeks.flatMap(w => w.rows).filter(r => r.partner === owner) || [];
  const used = new Set();
  for (const day of days.values()) {
    const operator = snapshot.operators.find(op => op.id === day.operatorId);
    const driver = normalize(operator?.name);
    const matches = source.filter(r => r.date === day.date && r.driver === driver);
    const duplicates = snapshot.operators.filter(op => normalize(op.name) === driver && days.has(op.id + ':' + day.date));
    if (!unique || !operator || duplicates.length !== 1 || matches.length !== 1 || matches[0].trips !== day.trips) {
      issues.push({ ...day, operatorName:operator?.name, reason:'Match one partner, driver, date and completed trip count.' });
      continue;
    }
    used.add(matches[0]);
    rows.push({ ...matches[0], operatorId:day.operatorId });
  }
  for (const row of source) if (!used.has(row)) issues.push({ date:row.date, operatorName:row.driver, reason:'Ticket row has no unique matching service.' });
  if (issues.length) gap('returned_tickets','Returned tickets need reconciliation.','Check both weeks against the reported driver-days.',issues.length,issues);
  const totals = Object.fromEntries(['fare','tickets','passes','noPay','cash','reported','difference'].map(k =>
    [k, rows.length ? rows.reduce((sum,r) => sum+r[k],0) : null]));
  return { id: upload?.id || null, weeks: upload?.weeks.map(({week,sha256}) => ({week,sha256})) || [], rows, totals, complete: !issues.length };
}
