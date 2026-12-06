// Hosting pieces: Supabase Storage driver (against an in-memory stand-in), Vercel URL mapping, database TLS options.
import { afterEach, describe, expect, it } from 'vitest';
import { SupabaseStore } from '../src/storage';
import { originalUrl } from '../src/vercel';
import { explainDbError, poolConfig } from '../src/db';
import { settingsReport } from '../src/config';

function fakeSupabase(opts: { publicBucket?: boolean } = {}) {
  const objects = new Map<string, Buffer>(); const buckets = new Map<string, any>();
  if (opts.publicBucket) buckets.set('attachments', { id: 'attachments', public: true });
  const calls: string[] = [];
  const f = (async (url: string, init: any = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'; calls.push(`${method} ${u.pathname}`);
    if (init.headers?.apikey !== 'svc' || init.headers?.Authorization !== 'Bearer svc') return new Response('{}', { status: 401 });
    let m;
    if ((m = u.pathname.match(/^\/storage\/v1\/bucket\/(.+)$/))) return buckets.has(m[1]) ? Response.json(buckets.get(m[1])) : new Response('{}', { status: 404 });
    if (u.pathname === '/storage/v1/bucket') { const b = JSON.parse(init.body); buckets.set(b.id, b); return Response.json({}); }
    if ((m = u.pathname.match(/^\/storage\/v1\/object\/authenticated\/(.+)$/))) return objects.has(m[1]) ? new Response(new Uint8Array(objects.get(m[1])!)) : new Response('{}', { status: 404 });
    if (method === 'DELETE') { for (const p of JSON.parse(init.body).prefixes) objects.delete(`attachments/${p}`); return Response.json([]); }
    if ((m = u.pathname.match(/^\/storage\/v1\/object\/(.+)$/))) { objects.set(m[1], Buffer.from(init.body)); return Response.json({}); }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, objects, buckets, calls };
}

describe('Supabase Storage driver', () => {
  it('creates a private bucket once, uploads only ciphertext, reads it back, deletes it', async () => {
    const sb = fakeSupabase();
    const store = new SupabaseStore('https://proj.supabase.test', 'svc', 'attachments', sb.f);
    const k1 = await store.put(Buffer.from('%PDF-1.4 fictional lab result'));
    const k2 = await store.put(Buffer.from('second'));
    expect(sb.buckets.get('attachments')).toMatchObject({ public: false });
    expect(sb.calls.filter((c) => c === 'POST /storage/v1/bucket')).toHaveLength(1);
    const stored = sb.objects.get(`attachments/${k1.slice(0, 2)}/${k1}`)!;
    expect(stored.toString('latin1')).not.toContain('fictional');
    expect((await store.get(k1)).toString()).toBe('%PDF-1.4 fictional lab result');
    await store.delete(k2);
    expect(sb.objects.size).toBe(1);
    await expect(store.get('../etc/passwd')).rejects.toThrow('bad storage key');
  });
  it('refuses to use a public bucket', async () => {
    const sb = fakeSupabase({ publicBucket: true });
    await expect(new SupabaseStore('https://proj.supabase.test', 'svc', 'attachments', sb.f).put(Buffer.from('x'))).rejects.toThrow(/public/);
  });
});

describe('Vercel function URL mapping', () => {
  it('restores the original API path and query', () => {
    expect(originalUrl('/api?__path=me')).toBe('/api/me');
    expect(originalUrl('/api?__path=events&from=2027-01-01T00%3A00%3A00Z&type=meal')).toBe('/api/events?from=2027-01-01T00%3A00%3A00Z&type=meal');
    expect(originalUrl('/api?__path=attachments/abc')).toBe('/api/attachments/abc');
    expect(originalUrl('/api/me?x=1')).toBe('/api/me?x=1');
    expect(originalUrl('/api?__path=')).toBe('/api/');
  });
});

describe('database TLS settings', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('verifies with a CA, or encrypts without verification on request, and drops sslmode from the URL', () => {
    process.env.DATABASE_URL = 'postgres://u:p@pooler.example.test:5432/postgres?sslmode=require';
    process.env.DATABASE_SSL = 'require';
    expect(poolConfig()).toMatchObject({ ssl: { rejectUnauthorized: false }, connectionString: 'postgres://u:p@pooler.example.test:5432/postgres' });
    process.env.DATABASE_CA = '-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----';
    expect(poolConfig().ssl).toEqual({ ca: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----', rejectUnauthorized: true });
    delete process.env.DATABASE_CA; delete process.env.DATABASE_SSL;
    expect(poolConfig().ssl).toBeUndefined();
  });
});

describe('Supabase connection defaults and start-up diagnostics', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('uses the integration POSTGRES_URL, switches the transaction pooler to session mode, and encrypts by default', () => {
    delete process.env.DATABASE_URL; delete process.env.DATABASE_SSL; delete process.env.DATABASE_CA;
    process.env.POSTGRES_URL = 'postgres://postgres.abcd:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x';
    const c = poolConfig();
    expect(c.connectionString).toBe('postgres://postgres.abcd:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres');
    expect(c.ssl).toEqual({ rejectUnauthorized: false });
    process.env.DATABASE_SSL = 'off';
    expect(poolConfig().ssl).toBeUndefined();
  });
  it('never falls back to a local database in production', () => {
    delete process.env.DATABASE_URL; delete process.env.POSTGRES_URL; process.env.NODE_ENV = 'production';
    expect(() => poolConfig()).toThrow('DATABASE_URL is not set');
  });
  it('explains common failures without echoing secrets', () => {
    const cases: [unknown, RegExp][] = [
      [new Error('DATABASE_URL is not set'), /not set/],
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', address: '127.0.0.1' }), /not set/],
      [Object.assign(new Error('getaddrinfo ENOTFOUND db.x'), { code: 'ENOTFOUND', hostname: 'db.x' }), /host not found \(db\.x\)/],
      [Object.assign(new Error('connect ENETUNREACH 2600::1'), { code: 'ENETUNREACH' }), /Session pooler/],
      [Object.assign(new Error('password authentication failed for user "postgres"'), { code: '28P01' }), /password/],
      [new Error('Tenant or user not found'), /postgres\.<project-ref>/],
      [Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }), /DATABASE_SSL=require/],
      [new Error('migration 001_core.sql failed: relation "profiles" already exists'), /"profiles" already exists/],
    ];
    for (const [e, re] of cases) expect(explainDbError(e)).toMatch(re);
    expect(explainDbError(new Error('postgres://u:secret@h/db broke'))).not.toContain('secret');
  });
});

describe('settings report', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('reports which settings are present and which deployment answered, never the values', () => {
    process.env.DATABASE_URL = 'postgres://u:super-secret@h/db'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc-secret';
    process.env.DATA_ENCRYPTION_KEY = '   '; delete process.env.POSTGRES_URL;
    process.env.VERCEL_ENV = 'production'; process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234567';
    const r = settingsReport();
    expect(r.deployment).toEqual({ environment: 'production', commit: 'abcdef1' });
    expect(r.settings).toMatchObject({ DATABASE_URL: true, POSTGRES_URL: false, DATA_ENCRYPTION_KEY: false, SUPABASE_SERVICE_ROLE_KEY: true });
    expect(JSON.stringify(r)).not.toMatch(/secret/);
  });
});
