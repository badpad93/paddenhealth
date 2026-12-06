import pg from 'pg';
import { config } from './config';

// Return DATE columns as plain 'YYYY-MM-DD' strings (no local-time shifting).
pg.types.setTypeParser(1082, (v) => v);
// NUMERIC as JS number (health values are well within double precision).
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool | pg.PoolClient;

let pool: pg.Pool | null = null;
export function getPool(): pg.Pool {
  if (!pool) pool = new pg.Pool(poolConfig());
  return pool;
}
const isSupabase = (host: string) => /\.supabase\.(co|com)$/i.test(host);

/**
 * Connection settings.
 * - Supabase's transaction pooler (port 6543) is switched to its session pooler (port 5432) on the same host:
 *   the app holds session-level locks, which the transaction pooler cannot keep.
 * - TLS: DATABASE_CA verifies the server; DATABASE_SSL=require (the default for Supabase hosts) encrypts without
 *   verifying, since Supabase's certificate is not from a public CA. DATABASE_SSL=off disables it.
 *   When TLS is set here, any sslmode in the URL is dropped so it cannot override it.
 */
export function poolConfig(): pg.PoolConfig {
  const u = new URL(config.databaseUrl);
  if (/\.pooler\.supabase\.com$/i.test(u.hostname) && u.port === '6543') u.port = '5432';
  u.searchParams.delete('supa');            // Vercel–Supabase integration hint, not a Postgres option
  u.searchParams.delete('pgbouncer');
  const mode = config.databaseSsl || (isSupabase(u.hostname) ? 'require' : 'off');
  let ssl: pg.PoolConfig['ssl'] = undefined;
  if (config.databaseCa) ssl = { ca: config.databaseCa.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  else if (mode === 'require') ssl = { rejectUnauthorized: false };
  if (ssl) for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl']) u.searchParams.delete(k);
  return { connectionString: u.toString(), ssl, max: config.poolMax, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000 };
}

/**
 * A plain-language reason for a start-up/database failure. Shown on the health check and the start-up error,
 * so it must never contain secrets: it uses error codes and the server's own message, never the connection string.
 */
export function explainDbError(e: unknown): string {
  const err = e as { code?: string; message?: string; address?: string; hostname?: string };
  const msg = err?.message ?? String(e);
  const code = err?.code ?? '';
  if (/DATABASE_URL is not set/.test(msg)) return 'DATABASE_URL is not set in the hosting environment variables';
  if (code === 'ECONNREFUSED' && /127\.0\.0\.1|::1|localhost/.test(`${err.address ?? ''}${msg}`)) return 'DATABASE_URL is not set (the server tried a local database)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `database host not found (${err.hostname ?? 'check the host in DATABASE_URL'})`;
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT' || /timeout/i.test(msg))
    return "can't reach the database; for Supabase use the Session pooler connection string (…pooler.supabase.com:5432), not the direct connection";
  if (code === '28P01' || /password authentication failed/i.test(msg)) return 'the database rejected the password in DATABASE_URL (special characters must be URL-encoded, e.g. @ as %40)';
  if (/tenant or user not found/i.test(msg)) return 'Supabase did not recognise the user in DATABASE_URL; it must look like postgres.<project-ref>, as in the Session pooler string';
  if (/certificate|self[- ]signed|UNABLE_TO_VERIFY/i.test(`${code} ${msg}`)) return 'database TLS certificate check failed; set DATABASE_SSL=require';
  if (code === '3D000') return 'the database named in DATABASE_URL does not exist';
  if (/migration .* failed: relation "([^"]+)" already exists/.test(msg)) {
    const t = msg.match(/relation "([^"]+)" already exists/)![1];
    return `database setup failed: a table named "${t}" already exists (likely from another app or a Supabase starter); use an empty Supabase project`;
  }
  if (/^migration /.test(msg)) return `database setup failed: ${msg.replace(/^migration (\S+) failed: /, '$1: ')}`;
  return 'the server could not start; see the function logs for details';
}

export async function closePool() {
  if (pool) { await pool.end(); pool = null; }
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function one<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await db.query(sql, params);
  return (r.rows[0] as T) ?? null;
}
export async function many<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query(sql, params);
  return r.rows as T[];
}
