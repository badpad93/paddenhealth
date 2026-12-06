// Vercel serverless entry: the whole Fastify API as one function at /api. The web app is served as static files.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';
import { migrate, type Migration } from './migrate';
import { explainDbError } from './db';
import { settingsReport } from './config';

// The SQL migrations are embedded at build time (scripts/build-vercel.mjs), so a cold start can bring an empty
// or older database up to date even if the build ran without database access.
declare const __MIGRATIONS__: Migration[];

process.env.NODE_ENV ||= 'production';
process.env.PG_POOL_MAX ||= '3';            // many small instances share the database's connection limit

let ready: Promise<FastifyInstance> | null = null;
let lastStartupError = '';

/** Requests reach this function as /api?__path=<rest> (see the routes in scripts/build-vercel.mjs); restore /api/<rest>. */
export function originalUrl(url: string): string {
  const u = new URL(url, 'http://x');
  if (u.pathname.startsWith('/api/')) return url;
  const rest = u.searchParams.get('__path');
  if (u.pathname !== '/api' || rest === null) return url;
  u.searchParams.delete('__path');
  const q = u.searchParams.toString();
  return `/api/${rest.replace(/^\/+/, '')}${q ? `?${q}` : ''}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  ready ??= (async () => {
    const app = await buildApp();
    if (typeof __MIGRATIONS__ !== 'undefined' && process.env.MIGRATE_ON_START !== 'false') await migrate((m) => app.log.info(m), __MIGRATIONS__);
    await app.ready();
    return app;
  })().catch((e) => { ready = null; lastStartupError = explainDbError(e); console.error('startup failed:', (e as Error).message); throw e; });
  let app: FastifyInstance;
  try { app = await ready; }
  catch {
    res.statusCode = 503; res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: `Server is misconfigured: ${lastStartupError}`, reason: lastStartupError, ...settingsReport() }));
    return;
  }
  req.url = originalUrl(req.url ?? '/api');
  app.server.emit('request', req, res);
}
