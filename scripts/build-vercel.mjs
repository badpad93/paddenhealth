// Vercel build (Build Output API v3): static web app + the API bundled into one Node function.
// Runs database migrations first when DATABASE_URL is set (skip with SKIP_MIGRATIONS=1).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.vercel/output');
const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });

if ((process.env.DATABASE_URL || process.env.POSTGRES_URL) && !process.env.SKIP_MIGRATIONS) {
  console.log('Running database migrations…');
  // A failure here doesn't stop the deploy: the function retries on start-up and reports the reason at /api/health.
  try { run('npx tsx server/src/migrate.ts'); } catch { console.warn('Migrations failed during the build; they will be retried when the server starts.'); }
} else {
  console.log('DATABASE_URL not set (or SKIP_MIGRATIONS): skipping migrations.');
}

run('npx vite build --config web/vite.config.ts');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'static'), { recursive: true });
fs.cpSync(path.join(root, 'web/dist'), path.join(out, 'static'), { recursive: true });

const fn = path.join(out, 'functions/api.func');
fs.mkdirSync(fn, { recursive: true });
await build({
  entryPoints: [path.join(root, 'server/src/vercel.ts')],
  outfile: path.join(fn, 'index.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', sourcemap: false, legalComments: 'none',
  external: ['pg-native'],
  define: { __MIGRATIONS__: JSON.stringify(fs.readdirSync(path.join(root, 'db/migrations')).filter((f) => f.endsWith('.sql')).sort()
    .map((name) => ({ name, sql: fs.readFileSync(path.join(root, 'db/migrations', name), 'utf8') }))) },
  // CommonJS dependencies inside an ESM bundle need require/__dirname.
  banner: { js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import __p from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __p.dirname(__filename);" },
  logLevel: 'warning',
});
fs.writeFileSync(path.join(fn, '.vc-config.json'), JSON.stringify({
  runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, maxDuration: 60,
}, null, 2));

fs.writeFileSync(path.join(out, 'config.json'), JSON.stringify({
  version: 3,
  routes: [
    { src: '^/api(?:/(.*))?$', dest: '/api?__path=$1' },
    { handle: 'filesystem' },
    { src: '^/(.*)$', dest: '/index.html' },
  ],
}, null, 2));
const size = (fs.statSync(path.join(fn, 'index.mjs')).size / 1e6).toFixed(1);
console.log(`Vercel output ready: static web app + api function (${size} MB)`);
