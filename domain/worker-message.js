import { serialize, deserialize, calculateObjectSize } from 'bson';

// Transfer one owned binary buffer instead of cloning complete EJSON object
// trees and JSON strings in both isolates. Preserve BSON identities and dates.
export function workerMessage(value) {
  const document = { value };
  const bytes = serialize(document, { ignoreUndefined: true, minInternalBufferSize: calculateObjectSize(document, { ignoreUndefined: true }) });
  // Large BSON results own their buffer already. Do not copy them a second time.
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes);
}
export const readWorkerMessage = bytes => deserialize(bytes).value;
