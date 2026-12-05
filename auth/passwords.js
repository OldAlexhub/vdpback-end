import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(password, salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const [algorithm, salt, encodedKey] = (storedHash || '').split(':');
  if (algorithm !== 'scrypt' || !salt || !/^[a-f0-9]{128}$/.test(encodedKey || '')) {
    return false;
  }
  const expected = Buffer.from(encodedKey, 'hex');
  const actual = await deriveKey(password, salt, expected.length);
  return timingSafeEqual(expected, actual);
}
