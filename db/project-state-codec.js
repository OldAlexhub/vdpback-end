// Legacy JSON layout codec used by migration and compatibility tooling only.
import { createHash } from 'node:crypto';
import { statementRecordMetadata } from './project-statement-records.js';

const empty = () => ({ version: 1, users: [] });

// Each array item is its own document. Statements and contracts never share a
// single growing BSON document. Keep the existing domain model and audit IDs.
export function encodeProjectState(state) {
  if (state.version !== 1 || !Array.isArray(state.users)) throw new Error('Unsupported project data format.');
  const rows = new Map();
  const add = row => {
    if (Buffer.byteLength(row.json || '', 'utf8') > 15 * 1024 * 1024) throw new Error('A project record exceeds the MongoDB document limit. Existing data was retained.');
    if (rows.has(row._id)) throw new Error('Duplicate project record identity. Existing data was retained.');
    rows.set(row._id, row);
  };
  for (const [key, value] of Object.entries(state)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid project data key.');
    if (!Array.isArray(value)) { add({ _id: `root:${key}`, key, kind: 'value', json: JSON.stringify(value) }); continue; }
    add({ _id: `root:${key}`, key, kind: 'array' });
    value.forEach((item, position) => {
      const identity = typeof item?.id === 'string' ? `id:${item.id}` : `position:${position}`;
      add({ _id: createHash('sha256').update(`${key}:${identity}`).digest('hex'), key, kind: 'item', position, json: JSON.stringify(item),
        ...(key === 'statements' ? statementRecordMetadata(item) : {}) });
    });
  }
  return rows;
}
export function decodeProjectState(rows) {
  if (!rows.length) return empty();
  const result = {};
  for (const row of rows.filter(row => row.kind !== 'item')) {
    if (['__proto__', 'constructor', 'prototype'].includes(row.key)) throw new Error('Invalid project data key.');
    result[row.key] = row.kind === 'array' ? [] : JSON.parse(row.json);
  }
  for (const row of rows.filter(row => row.kind === 'item').sort((a, b) => a.position - b.position)) {
    if (!Object.hasOwn(result, row.key) || !Array.isArray(result[row.key])) throw new Error('Invalid project data structure.');
    result[row.key].push(JSON.parse(row.json));
  }
  if (result.version !== 1 || !Array.isArray(result.users)) throw new Error('Unsupported project data format.');
  return result;
}
