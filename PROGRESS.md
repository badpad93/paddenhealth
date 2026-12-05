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
