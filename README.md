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
| `ATTACHMENT_STORAGE` | Storage driver (`local`) | `local` |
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

## Deploying (Render + Vercel)

The app needs a running API server and a PostgreSQL database; Vercel alone only serves the web pages.
The API runs on **Render** (`render.yaml`); the Vercel site forwards `/api/*` to it (`vercel.json`).

1. **Render:** Dashboard → **New → Blueprint** → choose this repository. It creates the `paddenhealth-api` web
   service (Starter plan, 1 GB disk for encrypted attachments) and the `paddenhealth-db` Postgres database.
   When asked, set `PUBLIC_ORIGIN` to the address people will open (your Vercel URL, e.g. `https://paddenhealth.vercel.app`).
   Leave the Google variables empty for now. Migrations run automatically when the service starts.
2. **Check the API:** open `https://<your-render-service>.onrender.com/api/health`; it should show `{"ok":true}`.
   If Render gave the service a different address than `paddenhealth-api.onrender.com`, put that address in
   `vercel.json` (the `/api/:path*` rewrite).
3. **Vercel:** redeploy. Opening the Vercel URL now shows the sign-in page; create your household there.
4. **Back up `DATA_ENCRYPTION_KEY`** (Render → service → Environment). Render generates it once; without it,
   uploaded files and stored Google tokens cannot be decrypted.

The Render service also serves the web app itself, so `https://<your-render-service>.onrender.com` works on its own.
Costs: the Starter web service and the basic Postgres plan are paid Render plans (the free plans sleep, can't keep a disk,
and free databases expire).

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
- **Barcodes.** Default provider is Open Food Facts (no key). `BARCODE_PROVIDER=fixture` uses fictional test barcodes
  (`0000000000017` found, `0000000000999` unknown).
- **iPhone / HealthKit.** See `ios/README.md`. The phone signs in with `client: "ios"` and shows who in the household can
  see the data before it connects.
- **Spreadsheets / Apple Health export.** Profile page → *Import*; templates are downloadable there.

## Milestone status

See `PROGRESS.md` for the milestone log, exact commands and results, and the **Handoff checklist**
(implemented / fixture-tested / live-verified) with the steps still needed against live services.
