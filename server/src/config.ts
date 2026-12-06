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
  // DATABASE_URL, or POSTGRES_URL as set by the Vercel–Supabase integration. Production never falls back to localhost.
  get databaseUrl() {
    const v = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (v) return v;
    if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is not set');
    return 'postgres://fht:fht@localhost:5432/fht_dev';
  },
  get port() { return Number(env('PORT', '3000')); },
  get publicOrigin() { return env('PUBLIC_ORIGIN', 'http://localhost:3000'); },
  get cookieSecure() { return env('COOKIE_SECURE', 'false') === 'true'; },
  get sessionDays() { return Number(env('SESSION_DAYS', '30')); },
  // Attachment storage: 'local' (encrypted files on disk) — the adapter interface admits S3-compatible stores.
  get storageDriver() { return env('ATTACHMENT_STORAGE', 'local'); },
  // Supabase Storage (ATTACHMENT_STORAGE=supabase): a PRIVATE bucket; the service key stays on the server.
  get supabaseUrl() { return env('SUPABASE_URL').replace(/\/+$/, ''); },
  get supabaseServiceKey() { return env('SUPABASE_SERVICE_ROLE_KEY'); },
  get supabaseBucket() { return env('SUPABASE_BUCKET', 'attachments'); },
  // Database TLS: DATABASE_CA (PEM certificate) verifies the server; DATABASE_SSL=require encrypts without verifying.
  get databaseCa() { return process.env.DATABASE_CA ?? ''; },
  get databaseSsl() { return process.env.DATABASE_SSL ?? ''; },
  get poolMax() { return Number(env('PG_POOL_MAX', '10')); },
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

// Settings whose PRESENCE (never value) the health check reports, to diagnose hosting configuration.
const REPORTED_SETTINGS = ['DATABASE_URL', 'POSTGRES_URL', 'DATABASE_SSL', 'DATABASE_CA', 'DATA_ENCRYPTION_KEY', 'ATTACHMENT_STORAGE',
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET', 'COOKIE_SECURE', 'PUBLIC_ORIGIN',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI'] as const;

/** Which settings are set (true/false only) and which deployment is answering. Contains no values. */
export function settingsReport() {
  const set = (k: string) => typeof process.env[k] === 'string' && process.env[k]!.trim() !== '';
  return {
    deployment: {
      environment: process.env.VERCEL_ENV ?? null,             // production | preview | development (Vercel)
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    },
    settings: Object.fromEntries(REPORTED_SETTINGS.map((k) => [k, set(k)])),
  };
}
