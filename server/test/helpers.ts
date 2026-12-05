import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { migrate } from '../src/migrate';
import { getPool } from '../src/db';

export async function freshApp(): Promise<FastifyInstance> {
  await migrate(() => {});
  return buildApp({ logger: false });
}

export async function resetDb() {
  const pool = getPool();
  const { rows } = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'`);
  if (rows.length) await pool.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

/** A signed-in HTTP client that keeps its session cookie, like a browser. */
export class Client {
  cookie = '';
  constructor(private app: FastifyInstance) {}
  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method: method as any, url,
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(method !== 'GET' ? { 'x-fht-csrf': '1' } : {}), ...headers },
      ...(body !== undefined ? { payload: body as any } : {}),
    });
    const sc = res.headers['set-cookie'];
    if (sc) { const s = Array.isArray(sc) ? sc[0] : sc; this.cookie = s.split(';')[0]; }
    let json: any = undefined;
    try { json = res.json(); } catch { /* non-JSON */ }
    return { status: res.statusCode, json, body: res.body, raw: res };
  }
  get(url: string) { return this.req('GET', url); }
  post(url: string, body?: unknown) { return this.req('POST', url, body ?? {}); }
  patch(url: string, body: unknown) { return this.req('PATCH', url, body); }
  put(url: string, body: unknown) { return this.req('PUT', url, body); }
  async ok(p: Promise<{ status: number; json: any; body: string }>) {
    const r = await p;
    if (r.status >= 300) throw new Error(`HTTP ${r.status}: ${r.body}`);
    return r.json;
  }
}

export function multipartBody(field: string, filename: string, contentType: string, content: Buffer) {
  const boundary = '----fhtboundary' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    content, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/**
 * Two fictional households. All names and records are invented for development and tests.
 *  Rivera: Alex (admin), Blake (adult member with login), Casey (managed child)
 *  Okafor: Morgan (admin), Sam (managed child)
 */
export async function seedHouseholds(app: FastifyInstance) {
  const alex = new Client(app), blake = new Client(app), morgan = new Client(app);
  const pw = 'correct-horse-battery';
  await alex.ok(alex.post('/api/auth/register', { email: 'alex@rivera.test', password: pw, displayName: 'Alex Rivera', householdName: 'Rivera family', timeZone: 'America/Chicago' }));
  const casey = await alex.ok(alex.post('/api/profiles', { displayName: 'Casey Rivera', kind: 'managed', birthDate: '2017-04-02' }));
  const blakeP = await alex.ok(alex.post('/api/profiles', { displayName: 'Blake Rivera', kind: 'adult' }));
  const inv = await alex.ok(alex.post(`/api/profiles/${blakeP.id}/invite`));
  await blake.ok(blake.post('/api/auth/accept-invite', { code: inv.code, email: 'blake@rivera.test', password: pw }));
  await morgan.ok(morgan.post('/api/auth/register', { email: 'morgan@okafor.test', password: pw, displayName: 'Morgan Okafor', householdName: 'Okafor family', timeZone: 'America/Los_Angeles' }));
  const sam = await morgan.ok(morgan.post('/api/profiles', { displayName: 'Sam Okafor', kind: 'managed' }));
  const alexMe = await alex.ok(alex.get('/api/me'));
  const morganMe = await morgan.ok(morgan.get('/api/me'));
  return { alex, blake, morgan, ids: { alex: alexMe.profileId, blake: blakeP.id, casey: casey.id, morgan: morganMe.profileId, sam: sam.id } };
}
