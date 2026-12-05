import Foundation
import HealthKit

/// Reads HealthKit incrementally and uploads to the backend.
/// - Backfill: an anchored query from a nil anchor reads all accessible history, page by page. Each page is
///   uploaded as a batch; the anchor advances only after the server acknowledges it, so a backfill resumes
///   where it stopped (re-reads are deduplicated server-side by sample UUID).
/// - Incremental: the same anchored query from the acked anchor returns new samples and deletions.
/// - Background: observer queries + `enableBackgroundDelivery` at the fastest frequency allowed per type.
/// - Launch catch-up and "Sync now" flush the outbox, then query every type.
public final class HealthSyncEngine: @unchecked Sendable {
    let store = HKHealthStore()
    let api: APIClient
    let state: SyncStore
    let deviceId: String
    let pageSize = 2000
    private var observers: [HKObserverQuery] = []

    public init(api: APIClient, state: SyncStore, deviceId: String) { self.api = api; self.state = state; self.deviceId = deviceId }

    public func requestAuthorization() async throws {
        try await store.requestAuthorization(toShare: [], read: HealthKitCoverage.readTypes)
    }

    /// Call from `application(_:didFinishLaunchingWithOptions:)` so observers are registered before HealthKit wakes the app.
    public func startBackgroundDelivery() {
        for t in HealthKitCoverage.all {
            let q = HKObserverQuery(sampleType: t.sampleType, predicate: nil) { [weak self] _, completion, error in
                guard let self, error == nil else { completion(); return }
                Task { await self.sync(type: t); completion() }
            }
            store.execute(q); observers.append(q)
            store.enableBackgroundDelivery(for: t.sampleType, frequency: t.frequency) { _, _ in }
        }
    }

    public func catchUpOnLaunch() async { await syncNow() }

    public func syncNow() async {
        await flushOutbox()
        for t in HealthKitCoverage.all { await sync(type: t) }
        await reportStatus()
    }

    func flushOutbox() async {
        for p in await state.pending {
            do {
                let r = try await api.upload(deviceId: deviceId, batch: p.batch)
                await state.acknowledge(batchId: p.batch.batchId, result: r)
            } catch { break } // offline or server error: keep the batch (same batchId) for the next attempt
        }
    }

    func sync(type t: CoveredType) async {
        if await state.pendingCount(t.identifier) > 0 { await flushOutbox(); if await state.pendingCount(t.identifier) > 0 { return } }
        var anchor = await state.anchor(t.identifier)
        let backfilling = !(await state.state(t.identifier).backfillComplete)
        while true {
            do {
                let (samples, deleted, newAnchor) = try await anchoredPage(t.sampleType, anchor: anchor)
                await state.markChecked(t.identifier)
                if samples.isEmpty && deleted.isEmpty && anchor != nil { return }
                let dtos = samples.compactMap { convert($0, t) }
                let anchorData = newAnchor.flatMap { try? NSKeyedArchiver.archivedData(withRootObject: $0, requiringSecureCoding: true) }
                let done = samples.count < pageSize
                let batch = BatchDTO(batchId: UUID().uuidString, typeIdentifier: t.identifier, anchor: anchorData?.base64EncodedString(),
                                     backfillComplete: backfilling && done, samples: dtos, deletedUuids: deleted.map { $0.uuid.uuidString },
                                     pendingUploads: await state.pending.count)
                await state.enqueue(.init(batch: batch, newAnchor: anchorData))
                await flushOutbox()
                if await state.pendingCount(t.identifier) > 0 { return } // not acknowledged: stop; resume later from the acked anchor
                anchor = newAnchor
                if done { return }
            } catch {
                await state.markChecked(t.identifier, error: (error as NSError).localizedDescription)
                return
            }
        }
    }

    private func anchoredPage(_ type: HKSampleType, anchor: HKQueryAnchor?) async throws -> ([HKSample], [HKDeletedObject], HKQueryAnchor?) {
        try await withCheckedThrowingContinuation { cont in
            let q = HKAnchoredObjectQuery(type: type, predicate: nil, anchor: anchor, limit: pageSize) { _, added, deleted, newAnchor, error in
                if let error { cont.resume(throwing: error) } else { cont.resume(returning: (added ?? [], deleted ?? [], newAnchor)) }
            }
            store.execute(q)
        }
    }

    /// Preserves source, original units, timestamps and the HealthKit UUID.
    func convert(_ s: HKSample, _ t: CoveredType) -> SampleDTO? {
        var dto = SampleDTO(uuid: s.uuid.uuidString, type: t.identifier, kind: nil, value: nil, unit: nil, valueText: nil, payload: nil,
                            start: s.startDate, end: s.endDate, sourceName: s.sourceRevision.source.name, sourceBundle: s.sourceRevision.source.bundleIdentifier)
        switch t.reader {
        case .quantity(let unit):
            guard let q = s as? HKQuantitySample else { return nil }
            dto.kind = "quantity"; dto.value = q.quantity.doubleValue(for: unit); dto.unit = unit.unitString
        case .category:
            guard let c = s as? HKCategorySample else { return nil }
            dto.kind = "category"; dto.valueText = String(c.value)
        case .workout:
            guard let w = s as? HKWorkout else { return nil }
            dto.kind = "workout"; dto.value = w.duration / 60; dto.unit = "min"
            dto.valueText = String(w.workoutActivityType.rawValue)
            var p: [String: JSONValue] = [:]
            if let e = w.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity() { p["activeEnergyKcal"] = .number(e.doubleValue(for: .kilocalorie())) }
            if let d = w.statistics(for: HKQuantityType(.distanceWalkingRunning))?.sumQuantity() { p["distanceKm"] = .number(d.doubleValue(for: .meterUnit(with: .kilo))) }
            dto.payload = p
        case .bloodPressure:
            guard let c = s as? HKCorrelation else { return nil }
            let sys = c.objects(for: HKQuantityType(.bloodPressureSystolic)).first as? HKQuantitySample
            let dia = c.objects(for: HKQuantityType(.bloodPressureDiastolic)).first as? HKQuantitySample
            dto.kind = "record"; dto.unit = "mmHg"
            dto.value = sys?.quantity.doubleValue(for: .millimeterOfMercury())
            dto.payload = ["systolic": sys.map { .number($0.quantity.doubleValue(for: .millimeterOfMercury())) } ?? .null,
                           "diastolic": dia.map { .number($0.quantity.doubleValue(for: .millimeterOfMercury())) } ?? .null]
        case .electrocardiogram:
            guard let e = s as? HKElectrocardiogram else { return nil }
            dto.kind = "record"; dto.valueText = String(e.classification.rawValue)
            dto.value = e.averageHeartRate?.doubleValue(for: HKUnit.count().unitDivided(by: .minute())); dto.unit = "count/min"
        case .stateOfMind:
            guard let m = s as? HKStateOfMind else { return nil }
            dto.kind = "record"; dto.value = m.valence; dto.valueText = String(m.kind.rawValue)
        case .clinical:
            return nil
        }
        return dto
    }

    func reportStatus() async {
        var types: [APIClient.TypeStatus] = []
        for t in HealthKitCoverage.all {
            let s = await state.state(t.identifier)
            types.append(.init(typeIdentifier: t.identifier, checkedAt: s.lastCheckedAt, pendingUploads: await state.pendingCount(t.identifier), error: s.lastError))
        }
        try? await api.reportStatus(deviceId: deviceId, types: types)
    }
}
