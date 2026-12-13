import { encodeSourceValue } from '../db/source-codec.js';

const identifier = value => {
  if (value == null || value === '') return null;
  if (typeof value === 'string' && value.startsWith('{')) value = JSON.parse(value);
  const result = String(value?._id || value?.$oid || value);
  if (!/^[a-f\d]{24}$/i.test(result)) throw new Error('Invalid canonical identity.');
  return result.toLowerCase();
};
const date = value => value != null && value !== '' && Number.isFinite(+new Date(value)) ? new Date(value).toISOString() : null;
const flag = value => {
  if (value == null) return undefined;
  if (value === true || value === 1 || /^(true|1)$/i.test(String(value))) return true;
  if (value === false || value === 0 || /^(false|0)$/i.test(String(value))) return false;
  throw new Error('Invalid roster status.');
};

function normalized(kind, row) {
  const provider = identifier(row.provider__id ?? row.provider);
  const record = { _id: identifier(row._id), division: identifier(row.division__id), provider,
    mergedInto: identifier(row.mergedInto), updatedAt: date(row.updatedAt) };
  if (!record._id || !record.division || !record.updatedAt) throw new Error('Incomplete roster revision.');
  const active = flag(row.active); if (active !== undefined) record.active = active;
  const names = kind === 'operators' ? ['name', 'employeeId', 'mobile'] : ['code', 'vin', 'make', 'model', 'plate', 'uberVehicleUuid'];
  for (const name of names) if (row[name] != null) record[name] = String(row[name]);
  if (!(kind === 'operators' ? record.name : record.code)?.trim()) throw new Error('Missing roster label.');
  if (kind === 'operators' && row.eligibilities != null) {
    if (typeof row.eligibilities === 'string' && row.eligibilities.length > 32768) throw new Error('Roster field exceeds read limit.');
    const value = typeof row.eligibilities === 'string' && row.eligibilities.trim().startsWith('[') ? JSON.parse(row.eligibilities) : row.eligibilities;
    if (!Array.isArray(value) && typeof value !== 'string') throw new Error('Invalid roster eligibility.');
    record.eligibilities = value;
  }
  if (kind === 'vehicles' && row.year != null && row.year !== '') {
    if (!Number.isInteger(Number(row.year))) throw new Error('Invalid vehicle year.');
    record.year = Number(row.year);
  }
  return record;
}

// SQL supplies the record only when its revision and ownership agree with the
// canonical Compass identity index. Ties with different values are unresolved;
// missing or stale records are supplied by the existing Mongo facade instead.
export function selectSqlRoster(kind, identities, rows) {
  const byId = new Map();
  for (const row of rows) {
    let key;
    try { key = identifier(row._id); } catch { continue; }
    if (key) {
      if (!byId.has(key)) byId.set(key, []);
      byId.get(key).push(row);
    }
  }
  const selected = new Map();
  for (const identity of identities) {
    try {
      const key = identifier(identity._id), candidates = (byId.get(key) || []).map(row => normalized(kind, row));
      if (!candidates.length || new Set(candidates.map(encodeSourceValue)).size !== 1) continue;
      const record = candidates[0];
      if (record.updatedAt !== date(identity.updatedAt) || record.division !== identifier(identity.division)
        || record.provider !== identifier(identity.provider) || record.mergedInto !== identifier(identity.mergedInto)
        || record.active !== flag(identity.active)) continue;
      selected.set(key, record);
    } catch { /* Retain the canonical record when SQL evidence cannot be used. */ }
  }
  return selected;
}
