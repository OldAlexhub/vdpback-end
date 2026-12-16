// Legacy feed manifests, kept separate from the MongoDB writer for compatible reads.
import { encodeSourceValue, decodeSourceValue, sourceHash } from './source-codec.js';

// Immutable record versions are shared by feeds. A complete feed pointer is
// published only after all its records exist; failed reads never replace it.
export function packSourceResult(namespace, result) {
  const records = new Map();
  const pack = value => {
    if (Array.isArray(value)) return { kind: 'rows', ids: value.map(row => {
      const json = encodeSourceValue(row), id = sourceHash(`${namespace}:${json}`);
      if (Buffer.byteLength(json) > 15 * 1024 * 1024) throw new Error('Source record exceeds the project storage limit.');
      records.set(id, { _id: id, namespace, json }); return id;
    }) };
    if (value && Object.getPrototypeOf(value) === Object.prototype) return { kind: 'object', fields: Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'readAt').map(([key, item]) => [key, pack(item)])) };
    return { kind: 'value', json: encodeSourceValue(value) };
  };
  const shape = pack(result), json = JSON.stringify(shape);
  return { shape, hash: sourceHash(json), records: [...records.values()] };
}
export function unpackSourceResult(shape, records) {
  const byId = new Map(records.map(row => [row._id, row.json]));
  return unpackSourceValues(shape, id => {
    if (!byId.has(id)) throw new Error('The saved source feed is incomplete.');
    return decodeSourceValue(byId.get(id));
  });
}
export function unpackSourceValues(shape, valueFor) {
  const unpack = node => {
    if (node.kind === 'rows') return node.ids.map(valueFor);
    if (node.kind === 'object') return Object.fromEntries(Object.entries(node.fields).map(([key, item]) => [key, unpack(item)]));
    return decodeSourceValue(node.json);
  };
  return unpack(shape);
}
export function sourceRecordIds(shape) {
  if (shape.kind === 'rows') return shape.ids;
  return shape.kind === 'object' ? Object.values(shape.fields).flatMap(sourceRecordIds) : [];
}
