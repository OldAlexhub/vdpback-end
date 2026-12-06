import { serialize, deserialize } from 'bson';

// Transfer one owned binary buffer instead of cloning complete EJSON object
// trees and JSON strings in both isolates. Preserve BSON identities and dates.
export function workerMessage(value) {
  return new Uint8Array(serialize({ value }, { ignoreUndefined: true }));
}
export const readWorkerMessage = bytes => deserialize(bytes).value;
