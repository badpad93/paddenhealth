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

let store: ObjectStore | null = null;
export function getStore(): ObjectStore {
  if (!store) {
    if (config.storageDriver !== 'local') throw new Error(`ATTACHMENT_STORAGE=${config.storageDriver} is not configured in this build`);
    store = new EncryptedLocalStore(path.resolve(config.storageDir));
  }
  return store;
}
export function setStore(s: ObjectStore) { store = s; }
