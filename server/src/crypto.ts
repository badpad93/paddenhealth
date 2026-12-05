import crypto from 'node:crypto';
import { config } from './config';

function key(): Buffer {
  const k = Buffer.from(config.dataEncryptionKey, 'base64');
  if (k.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return k;
}

/** AES-256-GCM. Layout: iv(12) | tag(16) | ciphertext. */
export function encrypt(plain: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
export function decrypt(blob: Buffer): Buffer {
  const d = crypto.createDecipheriv('aes-256-gcm', key(), blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}
export const encryptString = (s: string) => encrypt(Buffer.from(s, 'utf8')).toString('base64');
export const decryptString = (s: string) => decrypt(Buffer.from(s, 'base64')).toString('utf8');
