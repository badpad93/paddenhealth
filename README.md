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

Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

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

See `PROGRESS.md` for the milestone log, commands run, and results.
