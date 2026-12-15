import { gzip, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

export const SOURCE_RECORD_ENCODING = 'gzip-json-v1';
const MAX_BYTES = 15 * 1024 * 1024;
const compress = promisify(gzip);
const hash = (namespace, json) => createHash('sha256').update(`${namespace}:${json}`).digest('hex');

// Storage encoding only: source JSON, identity hashes and financial evidence
// remain byte-for-byte identical. Keep small records plain when gzip costs more.
export async function encodeSourceRecord(row) {
  if (typeof row.json !== 'string') throw new Error('Source record JSON is unavailable.');
  const input = Buffer.from(row.json);
  if (input.length > MAX_BYTES) throw new Error('Source record exceeds the project storage limit.');
  if (input.length < 1024) return row;
  const compressed = await compress(input, { level: 6 });
  if (compressed.length + 128 >= input.length) return row;
  const { json, ...metadata } = row;
  return { ...metadata, encoding: SOURCE_RECORD_ENCODING, jsonBytes: input.length, jsonGzip: compressed };
}

export function decodeSourceRecord(row) {
  if (!row.encoding && typeof row.json === 'string') return row;
  if (row.encoding !== SOURCE_RECORD_ENCODING || !Number.isSafeInteger(row.jsonBytes) || row.jsonBytes < 0 || row.jsonBytes > MAX_BYTES) throw new Error('The saved source record encoding is invalid.');
  const data = row.jsonGzip?._bsontype === 'Binary' ? row.jsonGzip.value() : row.jsonGzip;
  if (!ArrayBuffer.isView(data)) throw new Error('The saved source record is incomplete.');
  let json;
  try {
    const bytes = gunzipSync(data, { maxOutputLength: MAX_BYTES });
    if (bytes.length !== row.jsonBytes) throw new Error();
    json = bytes.toString('utf8');
    if (hash(row.namespace, json) !== row._id) throw new Error();
  } catch { throw new Error('The saved source record failed its integrity check.'); }
  const { encoding, jsonBytes, jsonGzip, ...metadata } = row;
  return { ...metadata, json };
}
