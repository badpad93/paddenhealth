// Local stand-in for a Vercel deployment of .vercel/output (routes: /api → function, filesystem, SPA fallback).
// With FAKE_SUPABASE=1 it also runs an in-memory Supabase Storage stand-in and records what was uploaded.
// Usage: node scripts/build-vercel.mjs && PORT=3999 DATABASE_URL=... node scripts/vercel-sim.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.vercel/output');
const PORT = Number(process.env.PORT ?? 3999);

if (process.env.FAKE_SUPABASE) {
  const objects = new Map(); const buckets = new Map();
  const KEY = 'fake-service-key';
  const s = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.headers.apikey !== KEY || req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); return res.end('{}'); }
    const u = new URL(req.url, 'http://x'); let m;
    if ((m = u.pathname.match(/^\/storage\/v1\/bucket\/([^/]+)$/)) && req.method === 'GET') {
      if (!buckets.has(m[1])) { res.writeHead(404); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(buckets.get(m[1])));
    }
    if (u.pathname === '/storage/v1/bucket' && req.method === 'POST') { const b = JSON.parse(body); buckets.set(b.id, b); res.writeHead(200); return res.end('{}'); }
    if ((m = u.pathname.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/)) && req.method === 'POST') { objects.set(`${m[1]}/${m[2]}`, body); res.writeHead(200); return res.end('{}'); }
    if ((m = u.pathname.match(/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/)) && req.method === 'GET') {
      const o = objects.get(`${m[1]}/${m[2]}`); if (!o) { res.writeHead(404); return res.end('{}'); }
      res.writeHead(200); return res.end(o);
    }
    if (u.pathname === '/__inspect') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ buckets: [...buckets.values()], objects: [...objects].map(([k, v]) => ({ k, b64: v.toString('base64') })) })); }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { ATTACHMENT_STORAGE: 'supabase', SUPABASE_URL: `http://127.0.0.1:${s.address().port}`, SUPABASE_SERVICE_ROLE_KEY: KEY });
  console.log(`fake Supabase Storage on ${process.env.SUPABASE_URL}`);
}

// Vercel runs migrations at build time; do the same here.
if (!process.env.SKIP_MIGRATIONS) execSync('npx tsx server/src/migrate.ts', { cwd: root, stdio: 'inherit', env: process.env });
const { default: handler } = await import(path.join(out, 'functions/api.func/index.mjs'));
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const api = u.pathname.match(/^\/api(?:\/(.*))?$/);
  if (api) {
    u.searchParams.set('__path', api[1] ?? '');
    req.url = `/api?${u.searchParams}`;   // what the function receives on Vercel
    return handler(req, res);
  }
  let f = path.join(out, 'static', path.normalize(u.pathname));
  if (!f.startsWith(path.join(out, 'static')) || !fs.existsSync(f) || !fs.statSync(f).isFile()) f = path.join(out, 'static/index.html');
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`vercel-sim on http://127.0.0.1:${PORT}`));
