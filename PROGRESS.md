# Progress record

## Repository inventory (start)
- Repository contained only a one-line `README.md` and an initial commit. Nothing to reuse; built from scratch.
- Toolchain in the dev container: Node 22, npm 10, PostgreSQL 16, Chromium + Playwright. **No Swift/Xcode** (iPhone client cannot be compiled or run here).

## Milestone 1 — accounts, permissions, profiles, master calendar, filters, linked visits
Shipped:
- Sign-in accounts separate from profiles; adult members (invite codes) and managed child profiles without login.
- Grants by person × category (calendar, availability, visits, medications, measurements, fitness, nutrition, `*`) × view/edit. Admin sees all.
- Events with stable IDs, participant list and separate clinical subject; Fixed/Flexible with same-day / week / custom windows.
- Master calendar with independent multi-select Person and Type filters (any person AND any type; empty = all permitted; shared event once); saved views.
- Recurrence (RRULE expanded in the event's time zone) with one-occurrence exceptions and series edits.
- Appointment creates a linked visit under the patient. Questions, notes, diagnoses, instructions, referrals, orders, results, prescriptions (proposed until confirmed), tasks with owner/due date, original-document attachments, follow-ups.
- Free/busy endpoint returning opaque busy blocks for events the viewer cannot see.
- Server-side permission checks for direct URLs, search, exports (CSV/JSON), attachment downloads, notifications. Medication reminder titles redacted without medication access. Audit log for downloads/exports.
- Cancelling an event preserves the visit.

Commands and results:
- `npm run migrate` → applied `001_core.sql`
- `npx tsc -p .` → pass
- `npm test` → 9/9 pass (`server/test/m1_access.test.ts`)
- `npm run build && npm run e2e` → 6/6 browser steps pass (register → managed child → appointment → Person/Type filters → visit question survives reload → patient history)

Bug found by e2e: `rrule` ESM/CJS interop failed under plain Node (passed under vitest). Fixed in `server/src/time.ts`.

## Milestone 2 — Google Calendar two-way sync + recurrence
Shipped:
- `GoogleCalendarApi` adapter with a real REST/OAuth client (`GoogleHttpApi`, **unverified live**) and a labeled in-memory **fixture** (`FakeGoogleCalendar`) reproducing sync tokens, paging, recurring instances, etags/If-Match, client-supplied ids and injected failures.
- Only selected calendars sync; read-only calendars are never written. Per-calendar default person and type; event-level type/participant changes in the tracker are never overwritten (sync touches scheduling fields only).
- Durable mapping `calendar_links` (calendar, external event, recurring occurrence) with a three-way merge base. Compatible concurrent edits merge; incompatible ones become `sync_conflicts` shown in Integrations with keep-tracker / use-Google choices.
- Retry safety: per-item transactions, sync token advanced only after all pages are durably processed, deterministic Google ids for inserts (409 → adopt), own-echo suppression (no feedback loops).
- Per-event destination calendar and discreet external title (default "Busy"); notes, location, diagnoses, attachments and medication details never sent.
- Google cancellation preserves the linked visit (status → cancelled).
- Schedule-overlap conflicts computed over each person's full calendar regardless of current filters; shown as a banner in the calendar.
- Durable change history (`change_sets`/`change_records`) for sync runs; Change history page.

Commands and results:
- `npm run migrate` → applied `002_calendar_sync.sql`
- `npm test` → 16/16 pass (adds `server/test/m2_sync.test.ts`, 7 tests incl. "move one Friday shift in Google")
- `npm run build && npm run e2e` → 7/7 pass (adds simulated-account connect + Sync now)

Bugs found and fixed: compatible merge left the link marked clean so the local rename never pushed; e2e runner left orphaned servers.
Live-account verification still required: OAuth consent/refresh, real sync tokens and 410 handling, instance ids of real recurring events, push-notification channels (not implemented; sync is on demand).

## Milestone 3 — HealthKit and spreadsheet ingestion
Shipped:
- HealthKit coverage inventory (39 types) as code (`server/src/metrics.ts`), Swift mirror, and generated doc `docs/healthkit-coverage.md` (availability, permission, historical import, incremental reads, background frequency, display).
- Device connections require acknowledging the admin-visibility notice and are bound to the signed-in owner's profile; batch payloads cannot redirect data to another person.
- Idempotent batch ingest (`POST /api/devices/:id/batches`): samples, deletions and the per-person/device/type checkpoint anchor commit in one transaction; replays return the original result; re-read samples dedupe by HealthKit UUID.
- Status per type: last checked, latest measurement, pending uploads, errors, backfill state, and "No data received"; simulated vs device badge.
- Manual entry, measurement edits, CSV/XLSX/Apple Health `export.xml` import with downloadable templates, column/unit/date-format mapping, preview, row-level errors, duplicate review (keep genuine same-value readings), exact re-import detection (identity, source id or full content), HealthKit-overlap detection, batch undo that keeps later edits, CSV/XLSX export in template layout.
- Trends by person, metric, unit, source and date range (per-day aggregates, chart with hover + table view).
- Swift package `ios/FamilyHealthSync`: anchored-query readers for quantities/categories/workouts/blood pressure/ECG/state of mind, resumable backfill, observer queries + background delivery, launch catch-up, Sync now, on-device outbox with stable batch ids, admin-notice and status views, one XCTest. **Not compiled here (no Swift toolchain).**

Commands and results:
- `npm run migrate` → applied `003_health_data.sql`
- `npm test` → 21/21 pass (adds `server/test/m3_health.test.ts`: disconnect mid-import + replay, owner binding, deletions, status, CSV/XLSX/Apple export)
- `npm run build && npm run e2e` → 8/8 pass (adds CSV import with duplicate review + trend)
- `npx tsx scripts/gen-coverage-doc.ts` → docs regenerated

Bug found and fixed: CSRF guard blocked the iPhone's cookieless login; it now applies to cookie-bearing or browser (Origin) requests.
Blocked here: building/running the Swift client; background delivery timing; HealthKit authorization UI. Apple export must be uploaded unzipped (`export.xml`).

## Milestone 4 — food lookup, meal assignment, goals, intake
Shipped:
- Foods with nutrition per defined serving (size, unit, optional grams); missing nutrients stored and summed as **unknown** (totals carry a `partial` flag), never zero.
- Barcode lookup: household cache first (provider hits, household corrections, known-unknown barcodes), then provider. Open Food Facts adapter (**unverified live**) and a labeled fixture provider. Manual label entry for unknown barcodes; edits to scanned foods become household corrections.
- Food search; CSV food import with row errors and template.
- Recipes with yields (ingredients in servings or grams); reusable meals.
- Meal assignment: a meal is one calendar event shared by its eaters; per-person, per-occurrence portion multipliers and ingredient overrides (remove/set/add); à la carte items without a recipe; allergy/avoid warnings.
- Intake tracked separately from the plan; "log as eaten" is idempotent; manual intake entries.
- Grocery list aggregated across every assigned portion and override in a date range (servings, display units, grams).
- Goals: several active per person, one primary (DB-enforced); baseline, target, deadline, availability, equipment, preferences, constraints.

Commands and results:
- `npm run migrate` → applied `004_food_goals.sql`
- `npm test` → 26/26 pass (adds `server/test/m4_food.test.ts`: tacos for two with a changed portion + separate snack → per-person intake 908 / 544 kcal, combined grocery list, recipe unchanged)
- `npm run build && npm run e2e` → 9/9 pass (adds foods → recipe → plan for two → portion change → grocery list)
Not done: camera barcode scanning in the browser (codes are typed; the iPhone app can scan), provider text search beyond the household catalog.

## Milestone 5 — adaptive replanning and undo
Shipped:
- Weekly plan generation from the person's **primary** goal (`POST /api/planner/generate`): sessions spread over available days inside the goal's availability windows, a recovery session, optional meals (skips recipes that hit allergies/avoids, never plans over a day that already has a meal such as a locked one) and a Sunday meal-prep block. Planner items are Flexible with a same-day (default) or week window in the person's local calendar. Generating an already-planned week is refused.
- Replanning (`server/src/planner.ts`) runs after every Google sync that changed something, after manual event create/edit, and on "Replan now". It checks the **full** calendar of every participant (all types, ignoring view filters), moves only future, flexible, unlocked, not-completed, not-manually-overridden planner items, keeps them inside their window and availability, preserves duration, and never touches fixed events, history, locked meals, clinician instructions or medication schedules. A sync with no relevant change makes no plan change.
- Each revision is a `planner` change set with trigger, reason, and per-item old/new times plus why (e.g. "Shift now overlaps").
- No valid slot → a visible planner conflict with choices (skip, keep the overlap, shorter session, or move outside the window when one exists); the item is not silently pushed out of its window. Calendar shows these above the overlap banner.
- One-tap undo (`POST /api/planner/changes/:id/undo`): restored items become manual overrides so later syncs/replans leave them alone; if an item was edited after the planner change, the edit is kept and reported as an undo conflict.
- UI: Plan section on each profile (generate, replan, change log with reasons, undo); planner decisions on the calendar; History page undo uses the same endpoint.

Commands and results:
- `npm run migrate` → applied `005_planner.sql`
- `npm test` → 29/29 pass (adds `server/test/m5_planner.test.ts`: Friday shift moved in the Google fixture → workout moves 17:00→20:00 same day; filling the last slot → conflict with choices, visible in a workouts-only view; undo → back to 17:00; next sync with a real change leaves it there and still reports the overlap; undo-vs-newer-edit; skip choice; allergy-aware meal plan around a locked meal)
- `npm run build && npm run e2e` → 10/10 pass (adds goal → generate week → change log → undo)
Limits: placement is a greedy nearest-slot search in 15-minute steps (no optimisation across sessions); replanning of recurring planner series is not supported (the planner creates single events).

## Milestone 6 — full visit flow and medications
Shipped:
- Medications per person (`server/src/medications.ts`, migration `006_medications.sql`): name, strength, form, clinician instructions verbatim, prescriber, pharmacy, refills, supply, status.
- Effective-dated schedule revisions: a change takes effect from a date and closes the previous revision the day before; past revisions and their reminders are never rewritten. A revision on or before the current one is refused (409).
- Reminders: one fixed, locked, recurring `medication` event per time of day, bounded by the revision dates (UNTIL in the person's zone). Viewers without medications access see "Medication reminder" only; the planner never moves them.
- Refills (next due date, remaining refills) appear in notifications for people the viewer may see; stop closes the schedule and ends reminders after the stop date.
- History of every start, change, refill, stop and applied prescription, linked back to the source visit.
- Prescriptions recorded at a visit stay `proposed` until a person confirms them through `POST /api/visit-items/:id/apply` (start / change / stop), which needs both visits-edit and medications-edit on the patient; a retry returns the first result; dismissed proposals can't be applied; setting `applied` any other way is refused.
- Visit attachments can be linked to a specific item (`?itemId=`), e.g. a result PDF uploaded days after the visit; the item must belong to the same visit.
- Search and a medications JSON export are permission-filtered like the other exports.
- UI: Medications section on each profile (list, schedule table, history, change schedule, refill, stop, add); on the visit page "Review & apply to medication list" / Dismiss for prescriptions, "Attach to" an item when uploading, file links under the item.
- Not implemented on purpose: caregiver dose logging (still a proposal awaiting household confirmation; the UI says so).

Commands and results:
- `npm run migrate` → applied `006_medications.sql`
- `npm test` → 33/33 pass (adds `server/test/m6_visits_meds.test.ts`: visit synced to Google fixture, rescheduled there → visit time updated, title kept, no duplicate; diagnosis/instruction/proposed prescription/order/task; result + PDF attached later; follow-up for the same patient only; original visit found from Casey's history with follow-up link and file; Alex (attending) has no clinical history entry; Google cancel keeps the visit records; Blake/other household get 404s; prescription apply + retry; reminders at 08:00/20:00 Chicago; generic title for calendar-only viewer; effective-dated revision, refill, stop; change/stop via visit)
- `npm run build && npm run e2e` → 11/11 pass (adds prescription confirm → result attached to its item → follow-up → back to original → medication on profile)

## Handoff checklist

Legend: **I** implemented · **F** exercised by automated tests against fixtures/simulations · **L** verified against the live service/device. Nothing in this repository is **L** yet.

| Area | I | F | L | Notes |
|---|---|---|---|---|
| Accounts, sessions, invitations, adult vs managed profiles | ✓ | ✓ | n/a | |
| Grants by person/category/view-edit; server-side checks on queries, exports, attachments, search, notifications, planner | ✓ | ✓ | n/a | 404 for denied records, incl. direct URLs |
| Master calendar, Person/Type filters, saved views, availability-only for private overlaps | ✓ | ✓ | n/a | |
| Visits: items with clinician/family origin, tasks, attachments (encrypted at rest), follow-ups, patient history | ✓ | ✓ | n/a | |
| Medications: schedules, revisions, reminders, refills, history, confirm-to-apply | ✓ | ✓ | n/a | |
| Google Calendar two-way sync, recurrence, discreet titles, conflicts | ✓ | ✓ fixture | ✗ | `GoogleHttpApi` never called against Google |
| Google OAuth connect/refresh | ✓ | ✗ | ✗ | needs client credentials |
| HealthKit iPhone client | ✓ written | server side only | ✗ | Swift not compiled here |
| Apple Health export / CSV / XLSX import & export | ✓ | ✓ | n/a | |
| Barcode lookup (Open Food Facts) | ✓ | ✓ fixture provider | ✗ | |
| Foods, recipes, meal portions, intake, grocery list, goals | ✓ | ✓ | n/a | |
| Planner generation, replanning, conflicts, undo | ✓ | ✓ | n/a | triggered by fixture sync in tests |
| Caregiver dose logging | ✗ | ✗ | ✗ | pending household decision |

### Live verification still required
1. Google: create an OAuth client (Calendar API enabled), set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` (= `PUBLIC_ORIGIN` + `/api/integrations/google/callback`); connect, select a writable calendar, then repeat the milestone 2/5/6 journeys: move one Friday instance of a recurring shift, edit concurrently on both sides, cancel an event, confirm discreet titles and no duplicates after repeated syncs, token refresh after expiry, 410 full resync.
2. Open Food Facts: look up a few real barcodes (found, unknown, partial nutrients); confirm rate limiting and the cache.
3. iPhone: build `ios/FamilyHealthSync` in an app target on a real device; authorize types, run backfill, kill the app mid-upload and relaunch (outbox replay), turn off network, delete a sample in Health, confirm background delivery cadence and the "No data received" state.
4. Deployment: HTTPS termination with `COOKIE_SECURE=true`, a real `DATA_ENCRYPTION_KEY`, database encryption at rest and backups, and log review to confirm redaction.

### Known limits
- Sync is on demand ("Sync now" / API); no Google push channels or scheduled background job yet.
- Planner uses greedy nearest-slot placement; planner items are single events, not series.
- Browser barcode scanning is typed input; notifications are an in-app list (no email/push).

## Deployment fix — Vercel showed a blank page
Cause: only the web front end was deployed to Vercel; `vercel.json` sent `/api/*` to a placeholder host, so every API call failed and the app never left its loading state.
Changes: `render.yaml` Blueprint (API web service + Postgres + disk), `vercel.json` now forwards to `paddenhealth-api.onrender.com`, `/api/health` checks the database, `tsx` moved to runtime dependencies (Render installs in production mode), encryption key accepts a platform-generated secret, and the web app shows a "can't connect to the server" message with Try again instead of a blank page.
Checks: production-mode start against a fresh database with a generated key → health ok, Secure session cookie, encrypted attachment round-trip, simulated Google disabled; blank-page reproduced and fixed with a local Vercel-style server; `npm test` 33/33; `npm run e2e` 11/11.
Not verified: the actual Render and Vercel deployments (no access from the development environment).

## Hosting switch — Vercel + Supabase instead of Render
Reason: avoid paying for Render. The API now runs as one Vercel serverless function; Supabase provides Postgres (session pooler) and a private Storage bucket.
Changes: `scripts/build-vercel.mjs` (migrations when `DATABASE_URL` is set → Vite build → esbuild bundle of `server/src/vercel.ts` → `.vercel/output` with routes `/api/*` → function, filesystem, SPA fallback); `vercel.json` uses it; `SupabaseStore` (private bucket, created on first use, refuses a public bucket, uploads ciphertext only); `DATABASE_SSL`/`DATABASE_CA`/`PG_POOL_MAX`; `render.yaml` removed; `scripts/vercel-sim.mjs` serves the build output locally with an in-memory Supabase Storage stand-in.
Checks: `npm test` → 37/37 (adds `server/test/deploy.test.ts`); `E2E_TARGET=vercel npm run e2e` → 11/11 through the bundled function with uploads going to the Storage stand-in; `npm run e2e` → 11/11 (regular server unchanged).
Not verified: a real Vercel deployment (Vercel's own CLI could not be run here; the PR preview build is the first real check), real Supabase pooler/TLS and Storage API.

## Fix — sign-up "Internal error" on Vercel
Cause (reproduced locally): the database tables did not exist. Migrations ran only at build time when `DATABASE_URL` was available to the build; a deployment built before the variables were added reaches an empty database. `/api/health` still said ok because it only checked the connection.
Changes: the migrations are embedded in the Vercel function and applied on cold start (advisory-locked, idempotent; `MIGRATE_ON_START=false` disables); `/api/health` returns 503 with `database tables have not been created` or `database unreachable`.
Checks: empty database + build without migrations → sign-up succeeds, 6 migrations recorded; with start-up migrations disabled the health check reports the missing tables; `npm test` 37/37; `npm run e2e` 11/11; `E2E_TARGET=vercel npm run e2e` 11/11.

## Fix — 503 "Server is starting or misconfigured" after PR #5
The function's start-up (database connection + migrations) failed and the reason was only in the function logs.
Changes: start-up failures and `/api/health` now give a plain, secret-free reason (DATABASE_URL missing, password rejected, host not found/unreachable, Supabase user format, TLS, existing table in the way, migration error); `POSTGRES_URL` from the Vercel–Supabase integration is accepted; Supabase's transaction pooler port 6543 is switched to the session pooler 5432; TLS defaults to `require` for Supabase hosts; production never falls back to a local database; a failed build-time migration no longer fails the deploy (retried at start-up).
Checks: through the Vercel build output — no DATABASE_URL, wrong password, pre-existing `profiles` table, unknown host each return the matching message; integration-style `POSTGRES_URL` on an empty database starts and serves requests. `npm test` 40/40; `npm run e2e` 11/11; `E2E_TARGET=vercel npm run e2e` 11/11.

## Camera barcode scanning
- Food page: **Scan with camera** opens the rear camera, reads EAN-13/EAN-8/UPC-A/UPC-E, checks the check digit, fills in the number and looks it up. Uses the browser's BarcodeDetector where available (Chrome on Android), else ZXing loaded on demand (iPhone Safari, desktop). Clear messages for blocked/missing/busy camera.
- Barcodes are stored canonically: a valid 12-digit UPC-A becomes its 13-digit EAN-13 (leading 0). Migration 007 converts existing foods and cache rows (a household correction wins if both forms were cached).
- Tests: check-digit/UPC-E unit tests; API test that the 12- and 13-digit forms find the same food; e2e journey with a fake camera that shows a generated EAN-13 (`scripts/barcode-video.mjs`), on both the server and the Vercel build.
- UNVERIFIED: real phones and real Open Food Facts lookups (no camera or outside network in CI).
