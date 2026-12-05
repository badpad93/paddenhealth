import XCTest
@testable import FamilyHealthSync

final class SyncStoreTests: XCTestCase {
    /// The anchor only advances after the server acknowledges a batch; an unacknowledged batch keeps its id for replay.
    func testAnchorAdvancesOnlyAfterAck() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let store = SyncStore(directory: dir)
        let batch = BatchDTO(batchId: "b1", typeIdentifier: "HKQuantityTypeIdentifierHeartRate", anchor: "YQ==", backfillComplete: false, samples: [], deletedUuids: [], pendingUploads: 0)
        await store.enqueue(.init(batch: batch, newAnchor: Data([1])))
        let before = await store.state("HKQuantityTypeIdentifierHeartRate").ackedAnchor
        XCTAssertNil(before)
        let reloaded = SyncStore(directory: dir)
        let pending = await reloaded.pending
        XCTAssertEqual(pending.first?.batch.batchId, "b1")
        await reloaded.acknowledge(batchId: "b1", result: BatchResult(inserted: 0, duplicates: 0, deleted: 0, anchor: "YQ==", replay: false))
        let after = await reloaded.state("HKQuantityTypeIdentifierHeartRate").ackedAnchor
        XCTAssertEqual(after, Data([1]))
    }
}
