import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { Db } from './db';
import { one } from './db';
import { config } from './config';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, N, r, p, salt, key] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(expected, got);
}

export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

export async function createSession(db: Db, userId: string, client: 'web' | 'ios' = 'web'): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO sessions(token_hash, user_id, expires_at, client) VALUES ($1,$2, now() + ($3 || ' days')::interval, $4)`,
    [sha256(token), userId, String(config.sessionDays), client],
  );
  return token;
}

export async function sessionUser(db: Db, token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const row = await one<{ user_id: string }>(db, `SELECT user_id FROM sessions WHERE token_hash=$1 AND expires_at > now()`, [sha256(token)]);
  return row?.user_id ?? null;
}

export async function destroySession(db: Db, token: string) {
  await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]);
}
