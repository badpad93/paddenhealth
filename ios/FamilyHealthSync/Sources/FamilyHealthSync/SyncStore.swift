import Foundation
import HealthKit

/// Durable per-type state on the device: the last anchor the SERVER acknowledged, plus an outbox of
/// batches not yet acknowledged. A batch keeps its batchId across retries so the server can deduplicate.
public actor SyncStore {
    public struct TypeState: Codable, Sendable {
        public var ackedAnchor: Data?          // NSKeyedArchiver-encoded HKQueryAnchor, advanced only after server ack
        public var backfillComplete = false
        public var lastCheckedAt: Date?
        public var latestSampleAt: Date?
        public var lastError: String?
        public var receivedCount = 0
    }
    public struct PendingBatch: Codable, Sendable { public var batch: BatchDTO; public var newAnchor: Data? }

    private var types: [String: TypeState] = [:]
    private var outbox: [PendingBatch] = []
    private let url: URL

    public init(directory: URL) {
        url = directory.appendingPathComponent("health-sync-state.json")
        if let data = try? Data(contentsOf: url), let s = try? JSONDecoder().decode(Snapshot.self, from: data) { types = s.types; outbox = s.outbox }
    }
    private struct Snapshot: Codable { var types: [String: TypeState]; var outbox: [PendingBatch] }
    private func persist() {
        let data = try? JSONEncoder().encode(Snapshot(types: types, outbox: outbox))
        try? data?.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    public func state(_ id: String) -> TypeState { types[id] ?? TypeState() }
    public func anchor(_ id: String) -> HKQueryAnchor? {
        guard let d = types[id]?.ackedAnchor else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: d)
    }
    public func enqueue(_ b: PendingBatch) { outbox.append(b); persist() }
    public var pending: [PendingBatch] { outbox }
    public func pendingCount(_ id: String) -> Int { outbox.filter { $0.batch.typeIdentifier == id }.count }

    /// Called only after the server durably stored the batch.
    public func acknowledge(batchId: String, result: BatchResult) {
        guard let i = outbox.firstIndex(where: { $0.batch.batchId == batchId }) else { return }
        let p = outbox.remove(at: i)
        var s = types[p.batch.typeIdentifier] ?? TypeState()
        s.ackedAnchor = p.newAnchor
        s.backfillComplete = s.backfillComplete || p.batch.backfillComplete
        s.receivedCount += result.inserted
        if let latest = p.batch.samples.map(\.end).max() { s.latestSampleAt = max(latest, s.latestSampleAt ?? .distantPast) }
        s.lastError = nil
        types[p.batch.typeIdentifier] = s
        persist()
    }
    public func markChecked(_ id: String, error: String? = nil) {
        var s = types[id] ?? TypeState(); s.lastCheckedAt = Date(); s.lastError = error; types[id] = s; persist()
    }
}
