import Foundation

/// The HTTP layer, so tests can stand in for the network.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, URLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }
}

public enum PlannerAPIError: Error, Equatable, LocalizedError {
    /// The server rejected the device token (or none was set).
    case unauthorized
    /// The server answered with an error; `message` is its `error` field.
    case server(status: Int, message: String)
    /// The server won't take this device's calendars: Google Calendar is connected
    /// (`google_connected`) or another device is the calendar bridge (`other_bridge`).
    case notBridge(code: String, message: String)
    case invalidResponse
    /// Something answered at this address, but it isn't the Planner app (a plain 404).
    case notPlanner

    public var errorDescription: String? {
        switch self {
        case .unauthorized: "The server didn't accept the device token. Check it in Settings."
        case let .server(_, message): message
        case let .notBridge(_, message): message
        case .invalidResponse: "The server sent a response Planner couldn't read."
        case .notPlanner: "That address isn't the Planner app. Check the server address in Settings."
        }
    }
}

/// Client for the Planner server's JSON API (src/server/api.ts).
public struct PlannerAPI: Sendable {
    public var baseURL: URL
    /// The server's DEVICE_TOKEN. Sent as `Authorization: Bearer …`.
    public var token: String?
    private let transport: any HTTPTransport

    public init(baseURL: URL, token: String?, transport: any HTTPTransport = URLSessionTransport()) {
        self.baseURL = baseURL
        self.token = token
        self.transport = transport
    }

    // MARK: Endpoints

    public func health() async throws -> Bool {
        struct Health: Decodable { var ok: Bool }
        return try await call("GET", "healthz", as: Health.self).ok
    }

    public func state() async throws -> AppState {
        try await call("GET", "api/state")
    }

    public func createTask(_ draft: TaskDraft) async throws -> PlannerTask {
        try await call("POST", "api/tasks", body: draft)
    }

    public func updateTask(id: String, _ patch: TaskPatch) async throws -> PlannerTask {
        try await call("PATCH", "api/tasks/\(id)", body: patch)
    }

    public func deleteTask(id: String) async throws {
        _ = try await call("DELETE", "api/tasks/\(id)", as: OK.self)
    }

    /// Adds an entry to a task's activity log. The same `noteId` sent again changes nothing.
    public func addTaskNote(taskId: String, noteId: String, text: String) async throws -> TaskNote {
        struct Body: Encodable { var id: String; var text: String }
        return try await call("POST", "api/tasks/\(taskId)/notes", body: Body(id: noteId, text: text))
    }

    /// A task's activity log, newest first; `before` pages back to older entries.
    public func taskNotes(taskId: String, before: Date? = nil, limit: Int = 50) async throws -> TaskNotePage {
        try await call("GET", "api/tasks/\(taskId)/notes?\(Self.page(before: before, limit: limit))")
    }

    /// A project's journal, newest first; `before` pages back to older entries.
    public func projectEntries(projectId: String, before: Date? = nil, limit: Int = 30) async throws -> ProjectEntryPage {
        try await call("GET", "api/projects/\(projectId)/entries?\(Self.page(before: before, limit: limit))")
    }

    private static func page(before: Date?, limit: Int) -> String {
        let cursor = before.map { "&before=\(PlannerJSON.format($0).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")" } ?? ""
        return "limit=\(limit)\(cursor)"
    }

    public func createEvent(_ draft: EventDraft) async throws -> CalEvent {
        try await call("POST", "api/events", body: draft)
    }

    public func updateEvent(id: String, _ patch: EventPatch) async throws -> CalEvent {
        try await call("PATCH", "api/events/\(id)", body: patch)
    }

    /// Delete an event. For one from the device's calendars, `span: .future` also deletes the
    /// rest of its series.
    public func deleteEvent(id: String, span: DeviceEdit.Span = .this) async throws {
        let query = span == .future ? "?span=future" : ""
        _ = try await call("DELETE", "api/events/\(id)\(query)", as: OK.self)
    }

    /// Show a calendar event as free, for this occurrence or its whole series, or undo it.
    /// It stays on the calendar; other work can be booked over it.
    public func setEventFree(id: String, free: Bool, series: Bool) async throws -> CalEvent {
        struct Body: Encodable { var scope: String; var free: Bool }
        struct Result: Decodable { var event: CalEvent }
        return try await call("POST", "api/events/\(id)/free", body: Body(scope: series ? "series" : "event", free: free), as: Result.self).event
    }

    /// How the server would read `text`, without saving anything.
    public func previewCapture(_ text: String) async throws -> Captured {
        struct Body: Encodable { var text: String; var preview = true }
        struct Preview: Decodable { var parsed: Captured }
        return try await call("POST", "api/capture", body: Body(text: text), as: Preview.self).parsed
    }

    /// Saves `text` as a task or an event, as the server reads it.
    public func capture(_ text: String) async throws -> CaptureResult {
        struct Body: Encodable { var text: String }
        return try await call("POST", "api/capture", body: Body(text: text))
    }

    /// Blocks for every open task, or only `taskIds` ("plan my top 3").
    /// Preview blocks for open tasks (or just `taskIds`), up to `until` when given.
    public func proposeSchedule(taskIds: [String]? = nil, until: Date? = nil) async throws -> ScheduleProposal {
        struct Body: Encodable { var taskIds: [String]?; var until: Date? }
        if taskIds == nil && until == nil { return try await call("POST", "api/schedule/propose") }
        return try await call("POST", "api/schedule/propose", body: Body(taskIds: taskIds, until: until))
    }

    /// Record how a task block went. `nil` un-marks it (undoing a done). `finish` with
    /// `.done` completes every task in the block, whatever estimate is left.
    public func markBlock(id: String, _ outcome: BlockOutcome?, finish: Bool = false) async throws -> BlockMarkResult {
        struct Body: Encodable { var outcome: String; var finish: Bool? }
        let body = Body(outcome: outcome?.rawValue ?? "clear", finish: finish ? true : nil)
        return try await call("POST", "api/events/\(id)/outcome", body: body)
    }

    /// Books blocks; `release` are blocks to give up first (a make-room proposal's).
    public func applySchedule(_ blocks: [BlockBooking], release: [String] = []) async throws -> [CalEvent] {
        struct Body: Encodable { var blocks: [BlockBooking]; var release: [String]? }
        return try await call("POST", "api/schedule/apply", body: Body(blocks: blocks, release: release.isEmpty ? nil : release))
    }

    /// New time for an urgent task, moving less urgent blocks out of its way. Nothing is booked.
    public func makeRoom(taskId: String) async throws -> ScheduleProposal {
        struct Body: Encodable { var taskId: String }
        return try await call("POST", "api/schedule/make-room", body: Body(taskId: taskId))
    }

    /// How the week containing `week` went (this week when nil).
    public func insights(week: Date? = nil) async throws -> Insights {
        let path = week.map { "api/insights?week=\(PlannerJSON.format($0).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")" } ?? "api/insights"
        return try await call("GET", path)
    }

    /// Records that a routine was finished on `day` (YYYY-MM-DD), for every device.
    public func finishRoutine(_ name: String, day: String) async throws {
        struct Body: Encodable { var day: String }
        _ = try await call("POST", "api/routines/\(name)/done", body: Body(day: day), as: [String: String].self)
    }

    public func projects() async throws -> [Project] {
        try await call("GET", "api/projects")
    }

    /// `patch.name` is required when creating.
    public func createProject(_ patch: ProjectPatch) async throws -> Project {
        try await call("POST", "api/projects", body: patch)
    }

    public func updateProject(id: String, _ patch: ProjectPatch) async throws -> Project {
        try await call("PATCH", "api/projects/\(id)", body: patch)
    }

    public enum ProjectRemoval: String, Decodable, Sendable { case deleted, archived }

    /// Deletes an unused project; archives one that has tasks.
    public func removeProject(id: String) async throws -> ProjectRemoval {
        struct Result: Decodable { var result: ProjectRemoval }
        return try await call("DELETE", "api/projects/\(id)", as: Result.self).result
    }

    public func updateSettings(_ patch: SettingsPatch) async throws -> Settings {
        try await call("PUT", "api/settings", body: patch)
    }

    public func syncDevice(_ request: DeviceSyncRequest) async throws -> DeviceSyncResult {
        try await call("PUT", "api/device/events", body: request)
    }

    // MARK: Plumbing

    // MARK: Gmail inbox

    /// A one-time Google sign-in page for connecting Gmail from the app.
    public func gmailLink() async throws -> URL {
        struct Link: Decodable { var url: URL }
        return try await call("POST", "api/gmail/link", as: Link.self).url
    }

    public func inbox() async throws -> [InboxPerson] {
        struct Inbox: Decodable { var people: [InboxPerson] }
        return try await call("GET", "api/inbox", as: Inbox.self).people
    }

    public func thread(id: String) async throws -> InboxConversation {
        try await call("GET", "api/inbox/threads/\(id)")
    }

    public func reply(threadId: String, text: String) async throws -> InboxConversation {
        struct Body: Encodable { var text: String }
        return try await call("POST", "api/inbox/threads/\(threadId)/reply", body: Body(text: text))
    }

    public func markRead(threadId: String) async throws {
        _ = try await call("POST", "api/inbox/threads/\(threadId)/read", as: OK.self)
    }

    public func archive(threadId: String) async throws {
        _ = try await call("POST", "api/inbox/threads/\(threadId)/archive", as: OK.self)
    }

    public enum ThreadTaskKind: String, Encodable, Sendable { case task, followup }

    /// What a task made from an email can carry; anything nil comes from the email itself.
    public struct EmailTaskFields: Encodable, Hashable, Sendable {
        public var title: String?
        public var notes: String?
        public var dueAt: Date?
        public var estimateMin: Int?
        public var priority: Int?
        public var projectId: String?

        public init(title: String? = nil, notes: String? = nil, dueAt: Date? = nil, estimateMin: Int? = nil, priority: Int? = nil, projectId: String? = nil) {
            self.title = title
            self.notes = notes
            self.dueAt = dueAt
            self.estimateMin = estimateMin
            self.priority = priority
            self.projectId = projectId
        }
    }

    /// A task from an email thread, linked back to it (the email stays in the inbox).
    public func makeTask(threadId: String, kind: ThreadTaskKind, fields: EmailTaskFields = EmailTaskFields()) async throws -> PlannerTask {
        struct Body: Encodable {
            var kind: ThreadTaskKind
            var fields: EmailTaskFields
            func encode(to encoder: Encoder) throws {
                try fields.encode(to: encoder)
                var c = encoder.container(keyedBy: Key.self)
                try c.encode(kind, forKey: .kind)
            }
            enum Key: String, CodingKey { case kind }
        }
        return try await call("POST", "api/inbox/threads/\(threadId)/task", body: Body(kind: kind, fields: fields))
    }

    /// Worth keeping, not a task: unstar, file under the keep label, remove its task.
    public func keep(threadId: String) async throws {
        _ = try await call("POST", "api/inbox/threads/\(threadId)/keep", as: OK.self)
    }

    /// Stars (or unstars) a thread in Gmail. A starred thread becomes a task.
    public func flag(threadId: String, flagged: Bool) async throws {
        struct Body: Encodable { var flagged: Bool }
        _ = try await call("POST", "api/inbox/threads/\(threadId)/flag", body: Body(flagged: flagged), as: OK.self)
    }

    private struct OK: Decodable {}
    private struct ErrorBody: Decodable {
        var error: String
        var code: String?
    }

    private func call<Response: Decodable>(
        _ method: String,
        _ path: String,
        body: (any Encodable)? = nil,
        as _: Response.Type = Response.self
    ) async throws -> Response {
        // "api/insights?week=…": the query goes on as a query, not as part of the path.
        let parts = path.split(separator: "?", maxSplits: 1).map(String.init)
        var url = baseURL.appending(path: parts[0])
        if parts.count > 1, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.percentEncodedQuery = parts[1]
            url = components.url ?? url
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try PlannerJSON.encoder().encode(body)
        }

        let (data, response) = try await transport.send(request)
        guard let http = response as? HTTPURLResponse else { throw PlannerAPIError.invalidResponse }
        if http.statusCode == 401 { throw PlannerAPIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            let errorBody = try? JSONDecoder().decode(ErrorBody.self, from: data)
            let serverMessage = errorBody?.error
            if let code = errorBody?.code, ["google_connected", "other_bridge"].contains(code), let serverMessage {
                throw PlannerAPIError.notBridge(code: code, message: serverMessage)
            }
            // Planner's own 404s ("No task with id …") carry a message; a bare one means a wrong address.
            if http.statusCode == 404 && serverMessage == nil { throw PlannerAPIError.notPlanner }
            let message = serverMessage ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw PlannerAPIError.server(status: http.statusCode, message: message)
        }
        do {
            return try PlannerJSON.decoder().decode(Response.self, from: data)
        } catch {
            throw PlannerAPIError.invalidResponse
        }
    }
}
