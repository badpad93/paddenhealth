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
