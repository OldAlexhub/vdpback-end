import { createHash } from 'node:crypto';
import { EJSON } from 'bson';

// Canonical EJSON without constructing three full recursive copies. Keep this
// byte-compatible with existing record hashes and preserve BSON query types.
export function encodeSourceValue(value) {
  return JSON.stringify(value, function (key, item) {
    const original = this[key];
    if (original instanceof Date || original instanceof RegExp || original?._bsontype) return EJSON.serialize(original, { relaxed: false });
    if (typeof item === 'number') return EJSON.serialize(item, { relaxed: false });
    if (item && Object.getPrototypeOf(item) === Object.prototype) return Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]]));
    return item;
  });
}
export const decodeSourceValue = value => EJSON.deserialize(JSON.parse(value), { relaxed: true });

export const sourceHash = value => createHash('sha256').update(value).digest('hex');

// MongoDB's roster identity lookup uses sets of canonical ObjectIds. Cached
// reports sort object keys on disk, so rebuilding a set can change its order.
export function normalizeRosterLinkQuery(namespace, query) {
  const clauses = query?.filter?.$or;
  if (namespace !== 'mongo-warehouse-v1' || query?.collection !== 'rostersourcelinks' || !Array.isArray(clauses) || !clauses.length
    || !clauses.every(clause => ['operator', 'vehicle'].includes(clause.kind)
      && Array.isArray(clause['profiles.entityId']?.$in)
      && clause['profiles.entityId'].$in.every(value => value?._bsontype === 'ObjectId'))) return query;
  return { ...query, filter: { ...query.filter, $or: clauses.map(clause => {
    const entity = clause['profiles.entityId'];
    return { ...clause, 'profiles.entityId': { ...entity, $in: [...entity.$in].sort((a, b) => a.toHexString().localeCompare(b.toHexString())) } };
  }) } };
}
