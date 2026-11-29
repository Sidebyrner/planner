import Foundation
import PlannerKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// What the app, its widget and its share extension share through the App Group: the cached
/// state, the outbox of changes waiting for the server, and the Focus filter's projects.
///
/// Without the App Group (an unsigned simulator build), each falls back to its own storage:
/// everything still works, the widget just can't see the app's cache.
enum SharedStore {
    /// "group.com.sidebyrner.planner" on iOS, "<team>.com.sidebyrner.planner" on the Mac,
    /// filled in from Info.plist at build time.
    static var appGroup: String? {
        let value = Bundle.main.object(forInfoDictionaryKey: "PlannerAppGroup") as? String
        return value?.isEmpty == false && value?.hasPrefix("$(") == false ? value : nil
    }

    static var groupDirectory: URL? {
        guard let appGroup, let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return nil }
        return base.appending(path: "Planner", directoryHint: .isDirectory)
    }

    /// The cache everyone uses. The first time the App Group is there, the app's older
    /// private cache moves into it.
    static func cache() -> PlannerCache {
        if let dir = groupDirectory {
            moveOldCache(to: dir)
            return PlannerCache(directory: dir)
        }
        return (try? PlannerCache.standard()) ?? PlannerCache(directory: FileManager.default.temporaryDirectory.appending(path: "Planner"))
    }

    private static func moveOldCache(to dir: URL) {
        let fm = FileManager.default
        guard !fm.fileExists(atPath: dir.appending(path: "state.json").path()),
              let old = try? PlannerCache.standard().directory, old != dir,
              let names = try? fm.contentsOfDirectory(atPath: old.path())
        else { return }
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        for name in names where name.hasSuffix(".json") {
            try? fm.copyItem(at: old.appending(path: name), to: dir.appending(path: name))
        }
    }

    // MARK: Credentials

    private static var credentialsFile: URL? { groupDirectory?.appending(path: "credentials.json") }

    /// The App Group copy of a credential (see SharedCredentials). Nil without the App Group.
    static func credential(_ account: String) -> String? {
        guard let file = credentialsFile, let data = try? Data(contentsOf: file),
              let all = try? JSONDecoder().decode([String: String].self, from: data) else { return nil }
        return all[account]
    }

    @discardableResult
    static func setCredential(_ value: String?, _ account: String) -> Bool {
        guard let file = credentialsFile else { return false }
        var all = (try? JSONDecoder().decode([String: String].self, from: Data(contentsOf: file))) ?? [:]
        all[account] = value
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            #if os(iOS)
            try JSONEncoder().encode(all).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try JSONEncoder().encode(all).write(to: file, options: .atomic)
            #endif
            return true
        } catch {
            return false
        }
    }

    static var defaults: UserDefaults {
        appGroup.flatMap(UserDefaults.init(suiteName:)) ?? .standard
    }

    // MARK: Focus

    /// Projects a Focus filter limits Planner to; nil when no Focus filter is on.
    struct Focus: Codable, Equatable {
        var projectIDs: Set<String>
        var names: [String]
        var includeUnfiled: Bool

        func shows(_ projectID: String?) -> Bool {
            projectID.map(projectIDs.contains) ?? includeUnfiled
        }
    }

    static var focus: Focus? {
        get { defaults.data(forKey: "focus").flatMap { try? JSONDecoder().decode(Focus.self, from: $0) } }
        set { defaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "focus") }
    }

    // MARK: Sheets asked for from outside the app

    /// Set by a control or intent that opens the app ("quickAdd"); the app opens it and clears it.
    static var pendingSheet: String? {
        get { defaults.string(forKey: "pendingSheet") }
        set { defaults.set(newValue, forKey: "pendingSheet") }
    }

    /// Home and Lock Screen widgets and the controls redraw from the cache.
    static func reloadWidgets() {
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        if #available(iOS 18.0, macOS 26.0, *) {
            ControlCenter.shared.reloadAllControls()
        }
        #endif
    }
}

/// The server, from the saved address and Keychain token.
enum PlannerConnection {
    enum Problem: Error, LocalizedError {
        case notSetUp
        var errorDescription: String? { "Open Planner and connect it to your server first." }
    }

    static func api() throws -> PlannerAPI {
        guard let raw = SharedCredentials.serverURL,
              let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)), url.host() != nil,
              let token = SharedCredentials.token, !token.isEmpty
        else { throw Problem.notSetUp }
        return PlannerAPI(baseURL: url, token: token)
    }
}

/// Changes made outside the app's window: widget buttons, Live Activity buttons, controls,
/// Siri, the share sheet. Each shows in the cached state at once (so the widget redraws right),
/// goes to the server if it can, and otherwise waits in the outbox for the app's next sync.
enum PlannerActions {
    /// Run in the app's process after a change (it refreshes the Live Activity and syncs).
    nonisolated(unsafe) static var afterChange: (@MainActor () async -> Void)?

    enum Failure: Error, LocalizedError {
        case noBlock
        case needsConnection
        var errorDescription: String? {
            switch self {
            case .noBlock: "That block isn't on your calendar any more."
            case .needsConnection: "Planner can't reach your server, so it can't move blocks right now."
            }
        }
    }

    /// Marks a block, or keeps the mark for later when the server can't be reached.
    @discardableResult
    static func mark(blockID: String, _ outcome: BlockOutcome?, finish: Bool = false) async throws -> BlockMarkResult? {
        try await send(.markBlock(id: blockID, outcome: outcome, finish: finish))
    }

    /// Adds a task, or keeps it for later when the server can't be reached.
    static func createTask(_ draft: TaskDraft) async throws {
        try await send(.createTask(draft: draft))
    }

    /// Ticks a task off (from a widget), or keeps it for later when the server can't be reached.
    static func completeTask(id: String) async throws {
        try await send(.updateTask(id: id, patch: TaskPatch(status: .done)))
    }

    @discardableResult
    private static func send(_ kind: PendingChange.Kind) async throws -> BlockMarkResult? {
        let cache = SharedStore.cache()
        let change = PendingChange(kind)
        if var state = cache.loadState() {
            Outbox.apply(kind, to: &state)
            try? cache.saveState(state)
        }
        var result: BlockMarkResult?
        do {
            // Anything already waiting goes first, so keep the order: wait in line too.
            guard cache.loadOutbox().isEmpty else { throw URLError(.notConnectedToInternet) }
            result = try await PlannerConnection.api().send(change)
        } catch let error where Outbox.isOffline(error) || error is PlannerConnection.Problem {
            cache.enqueue(change)
        }
        SharedStore.reloadWidgets()
        await afterChange?()
        return result
    }

    /// Moves a block: `start` and `end` as offsets in minutes (+15/+15 pushes it, 0/+15 extends it).
    static func shift(blockID: String, start: Int, end: Int) async throws {
        try await move(blockID: blockID) { block in
            (block.startAt.addingTimeInterval(Double(start) * 60), block.endAt.addingTimeInterval(Double(end) * 60))
        }
    }

    /// Starts a block now, keeping its length.
    static func startNow(blockID: String) async throws {
        try await move(blockID: blockID) { block in
            let now = Date(timeIntervalSinceReferenceDate: (Date().timeIntervalSinceReferenceDate / 60).rounded(.down) * 60)
            return (now, now.addingTimeInterval(block.endAt.timeIntervalSince(block.startAt)))
        }
    }

    private static func move(blockID: String, to times: (CalEvent) -> (Date, Date)) async throws {
        let cache = SharedStore.cache()
        guard var state = cache.loadState(), let i = state.events.firstIndex(where: { $0.id == blockID }) else { throw Failure.noBlock }
        let (start, end) = times(state.events[i])
        do {
            _ = try await PlannerConnection.api().updateEvent(id: blockID, EventPatch(startAt: start, endAt: end))
        } catch let error where Outbox.isOffline(error) {
            throw Failure.needsConnection
        }
        state.events[i].startAt = start
        state.events[i].endAt = end
        try? cache.saveState(state)
        SharedStore.reloadWidgets()
        await afterChange?()
    }

    /// The task block on now (or starting within `soon` minutes), from the cached state.
    static func currentBlock(soon: Int = 0, now: Date = Date()) -> CalEvent? {
        currentBlock(in: SharedStore.cache().loadState(), soon: soon, now: now)
    }

    static func currentBlock(in state: AppState?, soon: Int = 0, now: Date = Date()) -> CalEvent? {
        (state?.events ?? [])
            .filter { $0.isTaskBlock && $0.source == .local && $0.outcome == nil && !$0.allDay }
            .filter { $0.endAt > now && $0.startAt <= now.addingTimeInterval(Double(soon) * 60) }
            .min { $0.startAt < $1.startAt }
    }
}
