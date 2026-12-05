// Central configuration. Only variable NAMES are documented in the README; values come from the environment.
function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable ${name}`);
  }
  return v;
}

export const config = {
  get databaseUrl() { return env('DATABASE_URL', 'postgres://fht:fht@localhost:5432/fht_dev'); },
  get port() { return Number(env('PORT', '3000')); },
  get publicOrigin() { return env('PUBLIC_ORIGIN', 'http://localhost:3000'); },
  get cookieSecure() { return env('COOKIE_SECURE', 'false') === 'true'; },
  get sessionDays() { return Number(env('SESSION_DAYS', '30')); },
  // Attachment storage: 'local' (encrypted files on disk) — the adapter interface admits S3-compatible stores.
  get storageDriver() { return env('ATTACHMENT_STORAGE', 'local'); },
  get storageDir() { return env('ATTACHMENT_DIR', './data/attachments'); },
  // 32-byte key, base64. Encrypts attachment bytes at rest and integration tokens in the DB.
  get dataEncryptionKey() {
    return env('DATA_ENCRYPTION_KEY', process.env.NODE_ENV === 'production' ? undefined : 'ZGV2LW9ubHkta2V5LWRvLW5vdC11c2UtaW4tcHJvZCE=');
  },
  get maxUploadBytes() { return Number(env('MAX_UPLOAD_BYTES', String(25 * 1024 * 1024))); },
  get googleClientId() { return process.env.GOOGLE_CLIENT_ID ?? ''; },
  get googleClientSecret() { return process.env.GOOGLE_CLIENT_SECRET ?? ''; },
  get googleRedirectUri() { return process.env.GOOGLE_REDIRECT_URI ?? ''; },
  get barcodeProvider() { return env('BARCODE_PROVIDER', 'openfoodfacts'); },
  get openFoodFactsBaseUrl() { return env('OPENFOODFACTS_BASE_URL', 'https://world.openfoodfacts.org'); },
};
