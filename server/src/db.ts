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
/** Connection settings. With TLS configured explicitly, any sslmode in the URL is dropped so it cannot override it. */
export function poolConfig(): pg.PoolConfig {
  let connectionString = config.databaseUrl;
  let ssl: pg.PoolConfig['ssl'] = undefined;
  if (config.databaseCa) ssl = { ca: config.databaseCa.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  else if (config.databaseSsl === 'require') ssl = { rejectUnauthorized: false };
  if (ssl) {
    const u = new URL(connectionString);
    for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl']) u.searchParams.delete(k);
    connectionString = u.toString();
  }
  return { connectionString, ssl, max: config.poolMax, idleTimeoutMillis: 10_000 };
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
