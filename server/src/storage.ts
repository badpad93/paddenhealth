// Private object storage. Objects are never publicly addressable: downloads go through an
// authenticated, authorization-checked route. Bytes are encrypted at rest with AES-256-GCM.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config';
import { encrypt, decrypt } from './crypto';

export interface ObjectStore {
  put(bytes: Buffer): Promise<string>;   // returns an opaque storage key
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

class EncryptedLocalStore implements ObjectStore {
  constructor(private dir: string) {}
  private file(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('bad storage key');
    return path.join(this.dir, key.slice(0, 2), key);
  }
  async put(bytes: Buffer) {
    const key = crypto.randomBytes(32).toString('hex');
    const f = this.file(key);
    await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
    await fs.writeFile(f, encrypt(bytes), { mode: 0o600 });
    return key;
  }
  async get(key: string) { return decrypt(await fs.readFile(this.file(key))); }
  async delete(key: string) { await fs.rm(this.file(key), { force: true }); }
}

/**
 * Supabase Storage, for hosts without a persistent disk (e.g. Vercel functions). Uses a PRIVATE bucket (created on
 * first use if missing) and the server-only service key; objects are encrypted here before upload, so the storage
 * provider only ever holds ciphertext.
 */
export class SupabaseStore implements ObjectStore {
  private bucketReady: Promise<void> | null = null;
  constructor(private baseUrl: string, private serviceKey: string, private bucket: string, private fetchImpl: typeof fetch = fetch) {}
  private headers(extra: Record<string, string> = {}) {
    return { apikey: this.serviceKey, Authorization: `Bearer ${this.serviceKey}`, ...extra };
  }
  private objectPath(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('bad storage key');
    return `${key.slice(0, 2)}/${key}`;
  }
  private async ensureBucket() {
    this.bucketReady ??= (async () => {
      const r = await this.fetchImpl(`${this.baseUrl}/storage/v1/bucket/${encodeURIComponent(this.bucket)}`, { headers: this.headers() });
      if (r.ok) {
        const b = await r.json() as { public?: boolean };
        if (b.public) throw new Error(`storage bucket "${this.bucket}" is public; make it private`);
        return;
      }
      const c = await this.fetchImpl(`${this.baseUrl}/storage/v1/bucket`, { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false }) });
      if (!c.ok && c.status !== 409) throw new Error(`could not create storage bucket (${c.status})`);
    })().catch((e) => { this.bucketReady = null; throw e; });
    return this.bucketReady;
  }
  async put(bytes: Buffer) {
    await this.ensureBucket();
    const key = crypto.randomBytes(32).toString('hex');
    const r = await this.fetchImpl(`${this.baseUrl}/storage/v1/object/${encodeURIComponent(this.bucket)}/${this.objectPath(key)}`, {
      method: 'POST', headers: this.headers({ 'Content-Type': 'application/octet-stream', 'x-upsert': 'false' }), body: new Uint8Array(encrypt(bytes)),
    });
    if (!r.ok) throw new Error(`storage upload failed (${r.status})`);
    return key;
  }
  async get(key: string) {
    const r = await this.fetchImpl(`${this.baseUrl}/storage/v1/object/authenticated/${encodeURIComponent(this.bucket)}/${this.objectPath(key)}`, { headers: this.headers() });
    if (!r.ok) throw new Error(`storage download failed (${r.status})`);
    return decrypt(Buffer.from(await r.arrayBuffer()));
  }
  async delete(key: string) {
    const r = await this.fetchImpl(`${this.baseUrl}/storage/v1/object/${encodeURIComponent(this.bucket)}`, {
      method: 'DELETE', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: [this.objectPath(key)] }),
    });
    if (!r.ok && r.status !== 404) throw new Error(`storage delete failed (${r.status})`);
  }
}

let store: ObjectStore | null = null;
export function getStore(): ObjectStore {
  if (!store) {
    if (config.storageDriver === 'local') store = new EncryptedLocalStore(path.resolve(config.storageDir));
    else if (config.storageDriver === 'supabase') store = new SupabaseStore(config.supabaseUrl, config.supabaseServiceKey, config.supabaseBucket);
    else throw new Error(`ATTACHMENT_STORAGE=${config.storageDriver} is not supported (use local or supabase)`);
  }
  return store;
}
export function setStore(s: ObjectStore) { store = s; }
