// Vercel serverless entry: the whole Fastify API as one function at /api. The web app is served as static files.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';

process.env.NODE_ENV ||= 'production';
process.env.PG_POOL_MAX ||= '3';            // many small instances share the database's connection limit

let ready: Promise<FastifyInstance> | null = null;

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
  ready ??= buildApp().then(async (a) => { await a.ready(); return a; }).catch((e) => { ready = null; throw e; });
  let app: FastifyInstance;
  try { app = await ready; }
  catch {
    res.statusCode = 503; res.setHeader('content-type', 'application/json'); res.end('{"error":"Server is starting or misconfigured"}');
    return;
  }
  req.url = originalUrl(req.url ?? '/api');
  app.server.emit('request', req, res);
}
