import Foundation

/// A change made while the server couldn't be reached. Kept on disk (see `PlannerCache`)
/// and sent, in order, at the start of the next sync.
public struct PendingChange: Codable, Hashable, Sendable, Identifiable {
    public enum Kind: Codable, Hashable, Sendable {
        case updateTask(id: String, patch: TaskPatch)
        case deleteTask(id: String)
        /// `outcome` nil un-marks the block.
        case markBlock(id: String, outcome: BlockOutcome?, finish: Bool)
        /// A typed or spoken line, read by the server once it arrives.
        case capture(text: String)
        /// A task with its fields set already (from the share sheet, a dropped link).
        case createTask(draft: TaskDraft)
        /// An entry for a task's activity log. `noteId` is made here, so sending it twice adds it once.
        case addTaskNote(taskId: String, noteId: String, text: String)
    }

    public var id: UUID
    public var madeAt: Date
    public var kind: Kind

    public init(_ kind: Kind, id: UUID = UUID(), madeAt: Date = Date()) {
        self.id = id
        self.madeAt = madeAt
        self.kind = kind
    }
}

public enum Outbox {
    /// Errors that mean "couldn't reach the server", as opposed to the server saying no.
    /// Only these keep a change for later.
    public static func isOffline(_ error: Error) -> Bool {
        guard let error = error as? URLError else { return false }
        return [
            .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotConnectToHost,
            .cannotFindHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff, .secureConnectionFailed,
        ].contains(error.code)
    }

    /// Shows a change in `state` straight away, the way the server will apply it. The next
    /// successful sync replaces the state with the server's, so this only has to be close.
    public static func apply(_ kind: PendingChange.Kind, to state: inout AppState, now: Date = Date()) {
        switch kind {
        case let .updateTask(id, patch):
            guard let i = state.tasks.firstIndex(where: { $0.id == id }) else { return }
            let wasOpen = state.tasks[i].status == .todo
            patch.apply(to: &state.tasks[i], now: now)
            // Finishing or handing off gives the time still ahead back, as the server does.
            if wasOpen && state.tasks[i].status != .todo {
                state.events.removeAll { $0.taskId == id && $0.startAt > now }
            }
        case let .deleteTask(id):
            state.tasks.removeAll { $0.id == id }
            state.events.removeAll { $0.taskId == id }
        case let .markBlock(id, outcome, finish):
            guard let i = state.events.firstIndex(where: { $0.id == id }) else { return }
            let block = state.events[i]
            state.events[i].outcome = outcome
            guard outcome == .done, finish || block.isBatch else { return }
            for taskID in block.allTaskIds {
                if let j = state.tasks.firstIndex(where: { $0.id == taskID }) {
                    state.tasks[j].status = .done
                    state.tasks[j].completedAt = now
                }
            }
        case let .addTaskNote(taskId, noteId, text):
            guard let i = state.tasks.firstIndex(where: { $0.id == taskId }),
                  !state.tasks[i].activity.contains(where: { $0.id == noteId }) else { return }
            state.tasks[i].activity.insert(TaskNote(id: noteId, taskId: taskId, at: now, author: "user", text: text), at: 0)
            state.tasks[i].activityCount += 1
        case .capture, .createTask:
            break // New tasks get their id from the server; they show up after the next sync.
        }
    }
}

extension TaskPatch {
    func apply(to task: inout PlannerTask, now: Date) {
        if let title { task.title = title }
        if let notes { task.notes = notes }
        if let status {
            if status == .done && task.status != .done { task.completedAt = now }
            if status != .done { task.completedAt = nil }
            task.status = status
        }
        if let priority { task.priority = priority }
        if let estimateMin { task.estimateMin = estimateMin }
        if let dueAt { task.dueAt = dueAt }
        if let projectId { task.projectId = projectId }
        if let checklist { task.checklist = checklist }
        if let waitingOn { task.waitingOn = waitingOn }
        if let followUpAt { task.followUpAt = followUpAt }
        if let links { task.links = links }
        if let contact { task.contact = contact }
        if let recurrence { task.recurrence = recurrence }
        if let labels { task.labels = labels }
    }
}

extension PlannerAPI {
    /// Sends one change. For a block, returns what marking it did (including new time for missed work).
    @discardableResult
    public func send(_ change: PendingChange) async throws -> BlockMarkResult? {
        switch change.kind {
        case let .updateTask(id, patch):
            _ = try await updateTask(id: id, patch)
        case let .deleteTask(id):
            try await deleteTask(id: id)
        case let .markBlock(id, outcome, finish):
            return try await markBlock(id: id, outcome, finish: finish)
        case let .capture(text):
            _ = try await capture(text)
        case let .createTask(draft):
            _ = try await createTask(draft)
        case let .addTaskNote(taskId, noteId, text):
            _ = try await addTaskNote(taskId: taskId, noteId: noteId, text: text)
        }
        return nil
    }
}
