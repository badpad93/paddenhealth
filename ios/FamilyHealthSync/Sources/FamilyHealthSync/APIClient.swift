import Foundation

/// Talks to the same authenticated backend as the web app. The bearer token lives in the Keychain (see TokenStore).
public struct SampleDTO: Codable, Sendable {
    public var uuid: String; public var type: String; public var kind: String?
    public var value: Double?; public var unit: String?; public var valueText: String?
    public var payload: [String: JSONValue]?
    public var start: Date; public var end: Date; public var sourceName: String?; public var sourceBundle: String?
}

public struct BatchDTO: Codable, Sendable {
    public var batchId: String; public var typeIdentifier: String; public var anchor: String?
    public var backfillComplete: Bool; public var samples: [SampleDTO]; public var deletedUuids: [String]; public var pendingUploads: Int
}

public struct BatchResult: Codable, Sendable { public var inserted: Int; public var duplicates: Int; public var deleted: Int; public var anchor: String?; public var replay: Bool }

public enum JSONValue: Codable, Sendable {
    case string(String), number(Double), bool(Bool), null
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let v = try? c.decode(Double.self) { self = .number(v) } else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) } else { self = .null }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self { case .string(let v): try c.encode(v); case .number(let v): try c.encode(v); case .bool(let v): try c.encode(v); case .null: try c.encodeNil() }
    }
}

public enum APIError: Error { case http(Int), unauthorized, offline }

public final class APIClient: @unchecked Sendable {
    let baseURL: URL
    var token: String?
    private let session: URLSession
    private let encoder: JSONEncoder = { let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601; return e }()
    private let decoder: JSONDecoder = { let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601; return d }()

    public init(baseURL: URL, token: String?, session: URLSession = .shared) { self.baseURL = baseURL; self.token = token; self.session = session }

    public func login(email: String, password: String) async throws -> String {
        struct Body: Encodable { let email: String; let password: String; let client = "ios" }
        struct Resp: Decodable { let token: String }
        let r: Resp = try await send("POST", "/api/auth/login", Body(email: email, password: password))
        token = r.token
        return r.token
    }

    public func visibilityNotice() async throws -> String {
        struct Resp: Decodable { let text: String }
        return (try await send("GET", "/api/devices/visibility-notice", Optional<String>.none) as Resp).text
    }

    /// The server binds the device to the signed-in user's own profile.
    public func registerDevice(name: String, acknowledged: Bool) async throws -> String {
        struct Body: Encodable { let deviceName: String; let adminVisibilityAcknowledged: Bool }
        struct Resp: Decodable { let id: String }
        return (try await send("POST", "/api/devices", Body(deviceName: name, adminVisibilityAcknowledged: acknowledged)) as Resp).id
    }

    public func upload(deviceId: String, batch: BatchDTO) async throws -> BatchResult {
        try await send("POST", "/api/devices/\(deviceId)/batches", batch)
    }

    public struct TypeStatus: Encodable { public var typeIdentifier: String; public var checkedAt: Date?; public var pendingUploads: Int; public var error: String? }
    public func reportStatus(deviceId: String, types: [TypeStatus]) async throws {
        struct Body: Encodable { let types: [TypeStatus] }
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await send("POST", "/api/devices/\(deviceId)/status", Body(types: types))
    }

    private func send<B: Encodable, R: Decodable>(_ method: String, _ path: String, _ body: B?) async throws -> R {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = method
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = try encoder.encode(body); req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let (data, resp): (Data, URLResponse)
        do { (data, resp) = try await session.data(for: req) } catch { throw APIError.offline }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(status) else { throw APIError.http(status) }
        return try decoder.decode(R.self, from: data)
    }
}
