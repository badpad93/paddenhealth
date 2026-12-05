import SwiftUI

/// Shown before connecting: explains that the household admin sees imported data. Connect is disabled until acknowledged.
public struct AdminVisibilityNoticeView: View {
    let notice: String
    let onConnect: () -> Void
    @State private var acknowledged = false
    public init(notice: String, onConnect: @escaping () -> Void) { self.notice = notice; self.onConnect = onConnect }
    public var body: some View {
        Form {
            Section("Who can see your health data") { Text(notice) }
            Section { Toggle("I understand", isOn: $acknowledged) }
            Section { Button("Connect this iPhone", action: onConnect).disabled(!acknowledged) }
        }
    }
}

/// Per-type status. Last checked, latest measurement, pending uploads and errors are shown separately.
public struct SyncStatusRow: View {
    public let label: String; public let lastChecked: Date?; public let latest: Date?; public let pending: Int; public let error: String?; public let received: Int
    public var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.headline)
            Text("Last checked: \(lastChecked.map { $0.formatted() } ?? "never")").font(.caption)
            Text(received == 0 && latest == nil ? "No data received" : "Latest measurement: \(latest.map { $0.formatted() } ?? "—")").font(.caption)
            if pending > 0 { Text("Pending uploads: \(pending)").font(.caption) }
            if let error { Text("Error: \(error)").font(.caption).foregroundStyle(.red) }
        }
    }
}
