import crypto from 'node:crypto';
import { config } from './config';

/**
 * A 32-byte base64 key is used as-is. Any other high-entropy secret of at least 32 characters (e.g. one generated
 * by the hosting platform) is hashed to 32 bytes. Changing or losing the key makes stored attachments and tokens unreadable.
 */
function key(): Buffer {
  const raw = config.dataEncryptionKey;
  const k = Buffer.from(raw, 'base64');
  if (k.length === 32 && /^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return k;
  if (raw.length >= 32) return crypto.createHash('sha256').update(raw, 'utf8').digest();
  throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes base64-encoded, or a random secret of at least 32 characters');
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
