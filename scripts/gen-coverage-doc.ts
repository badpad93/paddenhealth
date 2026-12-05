// Generates docs/healthkit-coverage.md from server/src/metrics.ts.
import fs from 'node:fs';
import { METRICS } from '../server/src/metrics';

const rows = METRICS.map((m) => `| ${m.label} | \`${m.id}\` | ${m.kind} | ${m.unit ?? '—'} | Read (user grants per type) | ${m.historical ? 'Yes — anchored query from nil anchor, paged, resumable' : 'No'} | ${m.incremental === 'anchored' ? 'HKAnchoredObjectQuery (adds + deletions)' : '—'} | ${m.background === 'none' ? 'Not requested' : `\`.${m.background}\` requested`} | ${m.display} | ${m.notes ?? ''} |`);
const doc = `# HealthKit type coverage inventory

Target: **iOS 18 SDK** (re-verify identifiers and background-delivery limits against the SDK you ship with).
Generated from \`server/src/metrics.ts\` by \`npx tsx scripts/gen-coverage-doc.ts\`; the Swift mirror is \`ios/FamilyHealthSync/Sources/FamilyHealthSync/HealthKitCoverage.swift\`.

Availability notes that apply to every row:
- HealthKit is unavailable on iPad models without the Health app and in some regions/MDM configurations; check \`HKHealthStore.isHealthDataAvailable()\`.
- Read authorization status is never revealed by HealthKit: an empty result can mean "denied" or "no data". The app shows **"No data received"** rather than guessing.
- Background delivery frequency is a request; the system may deliver less often (documented caps: steps and some high-volume types hourly).
- Historical import reads everything the user authorized, including data older than the app install.

| Type | Identifier | Kind | Display unit | Permission | Historical import | Incremental reads | Background delivery | Display | Notes |
|---|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

Display legend: **trend** = per-day chart by unit and source; **list** = timeline entries; **summary** = latest value with detail.

Not covered yet: workout routes (HKWorkoutRoute), audiograms, ECG voltage samples, medications (verify availability in the current SDK), clinical records beyond lab results.
`;
fs.writeFileSync('docs/healthkit-coverage.md', doc);
console.log(`wrote docs/healthkit-coverage.md (${METRICS.length} types)`);
