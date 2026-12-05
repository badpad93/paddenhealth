# iPhone HealthKit client (`ios/FamilyHealthSync`)

> **Status: written, not compiled or run in this repository's CI.** The development container has no Swift/Xcode.
> The server side of every behaviour below is tested with a simulated client (`server/test/m3_health.test.ts`).

Swift package used by a thin iOS app target. It signs in with the same backend (`client: "ios"` → bearer token),
shows the admin-visibility notice before registering the phone, and uploads HealthKit data in idempotent batches.

## App target setup (Xcode)
1. New iOS App (iOS 18+), add this package as a local dependency.
2. Signing & Capabilities: **HealthKit** (enable *Background Delivery*). Clinical records are off by default.
3. Info.plist: `NSHealthShareUsageDescription`. No write access is requested.
4. Store the bearer token in the Keychain; set the backend URL (HTTPS only) per build configuration.
5. In `application(_:didFinishLaunchingWithOptions:)`: create `HealthSyncEngine`, call `startBackgroundDelivery()` then `catchUpOnLaunch()`.
   Wire a "Sync now" button to `syncNow()`.

## Behaviour
- Coverage inventory: `HealthKitCoverage.swift` (mirrors `server/src/metrics.ts`, documented in `docs/healthkit-coverage.md`).
- Checkpoints: per type in `SyncStore`; the anchor advances only after the server acknowledges the batch, and the
  server stores the same anchor per person/device/type in the same transaction as the samples.
- Retries: each batch keeps its `batchId` in an on-device outbox until acknowledged; the server returns the original result on replay.
- Deletions: `HKDeletedObject` UUIDs are sent as `deletedUuids`.

## Needs a real iPhone
See "Live verification still required" in `PROGRESS.md`.
