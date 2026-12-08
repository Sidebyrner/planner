import Foundation

/// Small JSON files on disk: the last server state (for offline viewing) and
/// the ledger of task blocks the app has written to the Planner calendar.
public struct PlannerCache: Sendable {
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    /// Application Support/Planner
    public static func standard() throws -> PlannerCache {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return PlannerCache(directory: base.appending(path: "Planner", directoryHint: .isDirectory))
    }

    public func loadState() -> AppState? { load("state.json") }
    public func saveState(_ state: AppState) throws { try save(state, "state.json") }

    public func loadLedger() -> BlockLedger { load("ledger.json") ?? BlockLedger() }
    public func saveLedger(_ ledger: BlockLedger) throws { try save(ledger, "ledger.json") }

    /// Device edits made in the calendar (or not), to report on the next sync.
    public func loadEditReport() -> DeviceEditReport { load("edit-report.json") ?? DeviceEditReport() }
    public func saveEditReport(_ report: DeviceEditReport) throws { try save(report, "edit-report.json") }

    /// Changes made offline, oldest first, waiting to be sent.
    public func loadOutbox() -> [PendingChange] { load("outbox.json") ?? [] }
    public func saveOutbox(_ outbox: [PendingChange]) throws { try save(outbox, "outbox.json") }

    /// Adds a change to the outbox on disk. The app, its widget and the share extension all
    /// write here, so each reads the file fresh rather than keeping a copy.
    public func enqueue(_ change: PendingChange) {
        try? saveOutbox(loadOutbox() + [change])
    }

    /// Takes a sent (or refused) change out of the outbox, leaving any added meanwhile.
    public func dequeue(_ id: UUID) {
        try? saveOutbox(loadOutbox().filter { $0.id != id })
    }

    private func load<T: Decodable>(_ name: String) -> T? {
        guard let data = try? Data(contentsOf: directory.appending(path: name)) else { return nil }
        return try? PlannerJSON.decoder().decode(T.self, from: data)
    }

    private func save<T: Encodable>(_ value: T, _ name: String) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data = try PlannerJSON.encoder().encode(value)
        try data.write(to: directory.appending(path: name), options: .atomic)
    }
}

/// Which device event holds each server task block, and where it was when last written.
/// Comparing against this is how the app notices blocks the user moved or deleted.
public struct BlockLedger: Codable, Hashable, Sendable {
    public struct Entry: Codable, Hashable, Sendable {
        public var deviceID: String
        public var start: Date
        public var end: Date
    }

    /// Keyed by the server's event id.
    public var entries: [String: Entry] = [:]

    public init() {}
}
