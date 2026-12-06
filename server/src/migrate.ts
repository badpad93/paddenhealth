import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './db';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');

export interface Migration { name: string; sql: string }
export const migrationsFromDisk = (): Migration[] =>
  fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((name) => ({ name, sql: fs.readFileSync(path.join(dir, name), 'utf8') }));

export async function migrate(log = console.log, migrations: Migration[] = migrationsFromDisk()): Promise<string[]> {
  const pool = getPool();
  const c = await pool.connect();
  const applied: string[] = [];
  try {
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const { name: f, sql } of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await c.query('COMMIT');
        applied.push(f);
        log(`applied ${f}`);
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    c.release();
  }
  return applied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate().then((a) => { console.log(a.length ? `${a.length} migration(s) applied` : 'up to date'); return closePool(); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
