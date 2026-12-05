// Hosting pieces: Supabase Storage driver (against an in-memory stand-in), Vercel URL mapping, database TLS options.
import { afterEach, describe, expect, it } from 'vitest';
import { SupabaseStore } from '../src/storage';
import { originalUrl } from '../src/vercel';
import { poolConfig } from '../src/db';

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
