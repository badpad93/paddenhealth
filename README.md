# Family Health Tracker

A private family health tracker: a shared master calendar, individual health records and visits,
and adaptive workout/meal planning. All people and records used in development and tests are fictional.

## Architecture

| Part | Choice |
|---|---|
| Backend | TypeScript, Fastify 5, PostgreSQL 16 (`pg`), plain SQL migrations in `db/migrations` |
| Auth | Server-side sessions: scrypt password hashes (Node `crypto`), random 256-bit session tokens stored only as SHA-256 hashes. Web uses an HttpOnly SameSite=Lax cookie + CSRF header; the iPhone client uses the same session as a Bearer token |
| Authorization | One server module (`server/src/authz.ts`) used by every route: queries, exports, attachments, search, notifications, planner output. Denied records return 404 |
| Web client | React + Vite SPA (`web/`), served by the backend in production |
| Attachments | Private object store behind an interface (`server/src/storage.ts`). Default driver: encrypted local disk (AES-256-GCM). Downloads only via authenticated `/api/attachments/:id` |
| iPhone | Swift HealthKit client in `ios/` talking to the same API |

## Setup

Requirements: Node 22+, PostgreSQL 14+.

```bash
npm install
```

```bash
createdb fht_dev && createdb fht_test
```

```bash
npm run migrate
```

```bash
npm run build && npm start
```

Open http://localhost:3000. For hot-reload development run `npm run dev` and `npm run dev:web` (Vite on :5173 proxies `/api`).

### Environment variables

| Name | Purpose | Default (dev only) |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `postgres://fht:fht@localhost:5432/fht_dev` |
| `TEST_DATABASE_URL` | Database used by `npm test` | `postgres://fht:fht@localhost:5432/fht_test` |
| `E2E_DATABASE_URL` | Throwaway database for `npm run e2e` (schema is dropped) | `postgres://fht:fht@localhost:5432/fht_e2e` |
| `PORT`, `HOST` | Listen address | `3000`, `127.0.0.1` |
| `PUBLIC_ORIGIN` | Public URL of the app | `http://localhost:3000` |
| `COOKIE_SECURE` | `true` behind HTTPS | `false` |
| `SESSION_DAYS` | Session lifetime | `30` |
| `DATA_ENCRYPTION_KEY` | 32-byte base64 key for attachments and stored integration tokens. **Required in production** | dev key |
| `ATTACHMENT_STORAGE` | Storage driver: `local` (encrypted files on disk) or `supabase` (private Supabase Storage bucket) | `local` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_BUCKET` | Supabase Storage settings (server-side only) | bucket `attachments` |
| `DATABASE_SSL`, `DATABASE_CA` | Database TLS: `DATABASE_SSL=require`, or a PEM CA certificate in `DATABASE_CA` to verify the server | off |
| `PG_POOL_MAX` | Database connections per server instance (3 on Vercel) | `10` |
| `ATTACHMENT_DIR` | Directory for encrypted objects | `./data/attachments` |
| `MAX_UPLOAD_BYTES` | Upload limit | 25 MB |
| `MIGRATE_ON_START` | Run migrations at boot | `true` |
| `LOG_LEVEL` | Log level (logs redact credentials, cookies, bodies, query strings and ids) | `info` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client for Calendar sync (server-side only) | unset = live Google disabled |
| `GOOGLE_REDIRECT_URI` | `PUBLIC_ORIGIN` + `/api/integrations/google/callback` | unset |
| `BARCODE_PROVIDER` | `openfoodfacts` or `fixture` | `openfoodfacts` |
| `OPENFOODFACTS_BASE_URL` | Open Food Facts API base | `https://world.openfoodfacts.org` |
| `NODE_ENV` | `production` disables the simulated Google account and requires `DATA_ENCRYPTION_KEY` | unset |

Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

## Deploying (Vercel + Supabase, free tiers)

Everything runs on **Vercel**: the web app as static files and the API as one serverless function at `/api`
(`scripts/build-vercel.mjs`, Build Output API). **Supabase** provides PostgreSQL and a private Storage bucket for
attachments. Files are encrypted on the server before upload, so Supabase only holds ciphertext.

1. **Supabase:** create a project. In *Project Settings → Database → Connection string*, copy the **Session pooler**
   string (host `…pooler.supabase.com`, port **5432**). Don't use the direct connection (Vercel can't reach it) or
   the transaction pooler on port 6543 (the app holds locks across statements). Put your database password in it.
   In *Project Settings → API*, copy the **Project URL** and the **service_role / secret** key.
2. **Vercel → Project → Settings → Environment Variables** (Production, plus Preview if you want previews to work):

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | the Session pooler connection string |
   | `DATABASE_SSL` | `require` (or set `DATABASE_CA` to Supabase's CA certificate from *Database → SSL* to verify the server) |
   | `DATA_ENCRYPTION_KEY` | output of `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`; **keep a copy** |
   | `ATTACHMENT_STORAGE` | `supabase` |
   | `SUPABASE_URL` | the Project URL |
   | `SUPABASE_SERVICE_ROLE_KEY` | the service_role / secret key (server-side only; never put it in the web app) |
   | `COOKIE_SECURE` | `true` |
   | `PUBLIC_ORIGIN` | your site address, e.g. `https://paddenhealth.vercel.app` |

   If you connected Supabase through Vercel's integration, its `POSTGRES_URL` is used when `DATABASE_URL` is absent
   (switched to the session pooler automatically). For Supabase hosts TLS defaults to `require`.
   Don't set `NODE_ENV`; the function sets it. Optional: `SUPABASE_BUCKET` (default `attachments`, created private
   on first upload), and the `GOOGLE_*` variables later.
3. **Redeploy** (Deployments → ⋯ → Redeploy). The build runs the database migrations, then builds the app and API.
4. Open `https://<your-site>/api/health`: `{"ok":true}` means the API reaches the database; otherwise `reason`
   says what to fix (missing `DATABASE_URL`, wrong password, unreachable host, an existing table in the way, …).
   It also lists which settings the server can see (`true`/`false` only, never values) and which deployment
   answered (`production`/`preview` and the commit), to spot a variable that isn't reaching the live site. Then open the site
   and create your household.

Limits on Vercel's free plan: uploads up to about 4.5 MB per file, and each request must finish within 60 seconds,
so very large spreadsheet imports or long Google syncs may need splitting. Losing or changing `DATA_ENCRYPTION_KEY`
makes stored attachments and Google tokens unreadable.

Check the Vercel build locally: `node scripts/build-vercel.mjs`. Run the browser journeys against that build, with
Supabase Storage faked: `E2E_TARGET=vercel npm run e2e`.

## Tests

```bash
npm test
```

```bash
npm run build && npm run e2e
```

`npm test` runs the API/service suite against `fht_test`. `npm run e2e` starts the real server on port 3999 against
`fht_e2e` and drives Chromium through Playwright (Playwright must be resolvable; in this dev container it is preinstalled).

## First appointment workflow

1. Sign up with **New household** (you become the admin).
2. **People & sharing → Add person**, choose *Managed profile*, e.g. "Casey".
3. **Calendar → New event**: type *Appointment*, patient Casey, add provider; tick yourself under *Attending*. Save — this opens the linked visit.
4. Back in **Calendar**, tick Person = Casey and Type = Appointment: the visit is shown.
5. Open it, add a question, reload: the question is still there. Casey's page lists it under *Clinical history*.

Continue the visit: add a *Prescription* item and use **Review & apply to medication list** (nothing reaches the
medication list until you confirm); add a *Result* and upload its PDF with **Attach to** set to that result;
**Schedule follow-up** links a new visit to this one, and both appear in the patient's clinical history.

## Configuring integrations

- **Google Calendar.** In Google Cloud, enable the Calendar API and create an OAuth web client whose redirect URI is
  `<PUBLIC_ORIGIN>/api/integrations/google/callback`. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`
  and restart. In **Integrations**, connect, tick the calendars to sync, pick the default person and type for each, then
  **Sync now**. Only selected calendars sync; only owner/writer calendars accept tracker events; only scheduling fields
  and the discreet title are sent. Without credentials (and outside production) **Connect simulated account** uses
  the in-memory fixture so the whole flow can be tried.
- **Barcodes.** On the Food page, **Scan with camera** reads EAN-13, EAN-8, UPC-A and UPC-E codes on the device (the browser's own barcode reader where it has one, otherwise the bundled ZXing decoder, loaded only when needed); video never leaves the phone. The camera needs HTTPS (or localhost). UPC-A codes are stored in their 13-digit form so typed and scanned numbers match. Default provider is Open Food Facts (no key). `BARCODE_PROVIDER=fixture` uses fictional test barcodes
  (`0000000000017` found, `0000000000999` unknown).
- **iPhone / HealthKit.** See `ios/README.md`. The phone signs in with `client: "ios"` and shows who in the household can
  see the data before it connects.
- **Spreadsheets / Apple Health export.** Profile page → *Import*; templates are downloadable there.

## Milestone status

See `PROGRESS.md` for the milestone log, exact commands and results, and the **Handoff checklist**
(implemented / fixture-tested / live-verified) with the steps still needed against live services.
