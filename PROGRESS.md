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
