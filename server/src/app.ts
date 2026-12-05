import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { getPool } from './db';
import { config } from './config';
import { HttpError } from './errors';
import { Access, loadAccess, loadActor } from './authz';
import { sessionUser } from './auth';
import { registerRoutes } from './routes';

declare module 'fastify' {
  interface FastifyRequest { access?: Access; authVia?: 'cookie' | 'bearer' }
}

export const SESSION_COOKIE = 'fht_session';

export function tokenFrom(req: FastifyRequest): { token?: string; via?: 'cookie' | 'bearer' } {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return { token: h.slice(7), via: 'bearer' };
  const c = req.cookies?.[SESSION_COOKIE];
  return c ? { token: c, via: 'cookie' } : {};
}

export async function requireAccess(req: FastifyRequest): Promise<Access> {
  if (req.access) return req.access;
  const { token, via } = tokenFrom(req);
  const userId = await sessionUser(getPool(), token);
  if (!userId) throw new HttpError(401, 'Sign in required');
  const actor = await loadActor(getPool(), userId);
  if (!actor) throw new HttpError(401, 'No profile for this account');
  req.access = await loadAccess(getPool(), actor);
  req.authVia = via;
  return req.access;
}

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: process.env.LOG_LEVEL ?? 'info',
      // Redacted logs: never log credentials, cookies, bodies or query strings (which may carry health search terms).
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
      serializers: {
        req: (req) => ({ method: req.method, url: (req.url ?? '').split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id') }),
      },
    },
    bodyLimit: 5 * 1024 * 1024,
    trustProxy: true,
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });

  // CSRF defence for cookie sessions: state-changing requests must carry a custom header that
  // cross-site forms cannot set. Bearer-token clients (iPhone) are exempt.
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/') || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    if (req.headers.authorization?.startsWith('Bearer ')) return;
    // Native clients (no session cookie, no Origin header) cannot be driven cross-site; browsers always send Origin on cross-site POSTs.
    const browserish = !!req.cookies?.[SESSION_COOKIE] || !!req.headers.origin;
    if (browserish && req.headers['x-fht-csrf'] !== '1') throw new HttpError(403, 'Missing CSRF header');
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (_req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err: any, req, reply: FastifyReply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, details: err.details });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'Invalid input', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    if (err.code === '22P02') return reply.status(404).send({ error: 'Not found' }); // malformed uuid in a URL
    req.log.error({ err: { message: err.message, code: err.code } }, 'unhandled');
    return reply.status(500).send({ error: 'Internal error' });
  });

  await registerRoutes(app);

  // Serve the built web client if present.
  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
