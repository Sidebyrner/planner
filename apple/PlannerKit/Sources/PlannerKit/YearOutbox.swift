import Foundation

/// Any JSON value, for changes this version of the app doesn't need to understand.
public enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): if let whole = Int(exactly: v) { try c.encode(whole) } else { try c.encode(v) }
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    static func text(_ value: String?) -> JSONValue { value.map(JSONValue.string) ?? .null }
}

/// One small change to a year plan, in the server's own words (YearChange in src/server/year.ts).
/// Kept as plain JSON, so a queue written by a newer app is still sent whole by an older one.
public struct YearChange: Codable, Hashable, Sendable {
    public var fields: [String: JSONValue]

    public init(fields: [String: JSONValue]) { self.fields = fields }
    public init(from decoder: Decoder) throws { fields = try decoder.singleValueContainer().decode([String: JSONValue].self) }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(fields)
    }

    /// An area's pace from one week to another. `drafted` puts Planner's own level back (undo).
    public static func pace(areaId: String, from: LocalDay, to: LocalDay, level: PaceLevel, drafted: Bool = false) -> YearChange {
        var fields: [String: JSONValue] = [
            "kind": .string("pace"), "areaId": .string(areaId), "from": .string(from.text), "to": .string(to.text), "level": .number(Double(level.rawValue)),
        ]
        if drafted { fields["drafted"] = .bool(true) }
        return YearChange(fields: fields)
    }

    /// A week's one focus: a goal, a few words, or nothing.
    public static func focus(week: LocalDay, itemId: String?, words: String?) -> YearChange {
        YearChange(fields: ["kind": .string("week"), "weekStart": .string(week.text), "focusItemId": .text(itemId), "focus": .text(words)])
    }

    public static func status(itemId: String, _ status: YearItem.Status) -> YearChange {
        YearChange(fields: ["kind": .string("item"), "id": .string(itemId), "status": .string(status.rawValue)])
    }

    public static func showSlots(_ show: Bool) -> YearChange {
        YearChange(fields: ["kind": .string("plan"), "showSlots": .bool(show)])
    }
}

/// A year change waiting for the server.
public struct PendingYearChange: Codable, Hashable, Sendable, Identifiable {
    public var id: UUID
    public var madeAt: Date
    public var year: Int
    public var change: YearChange

    public init(_ change: YearChange, year: Int, id: UUID = UUID(), madeAt: Date = Date()) {
        self.id = id
        self.madeAt = madeAt
        self.year = year
        self.change = change
    }
}

/// How the server took each change, and the plan after them.
public struct YearSaveResult: Decodable, Sendable {
    public struct Outcome: Decodable, Sendable {
        public var ok: Bool
        public var warning: String?
        public var error: String?
        /// It failed on the server's side: worth sending again.
        public var retry: Bool?
    }

    public var results: [Outcome]
    public var year: YearPlan
}

/// The year keeps its own files, so nothing here can disturb the queue every other change uses.
extension PlannerCache {
    /// Changes made to the year offline, oldest first.
    public func loadYearOutbox() -> [PendingYearChange] { load("year-outbox.json") ?? [] }
    func saveYearOutbox(_ outbox: [PendingYearChange]) throws { try save(outbox, "year-outbox.json") }

    /// The last plan seen, with changes made on this device already in it.
    public func loadYear(_ year: Int) -> YearPlan? { load("year-\(year).json") }
    public func saveYear(_ view: YearPlan) throws { try save(view, "year-\(view.year).json") }

    /// When this device last sent each year's dates.
    func loadYearDatesSent() -> [String: Date] { load("year-dates-sent.json") ?? [:] }
    func saveYearDatesSent(_ sent: [String: Date]) throws { try save(sent, "year-dates-sent.json") }
}

extension PlannerAPI {
    public func year(_ year: Int) async throws -> YearPlan {
        try await call("GET", "api/year/\(year)")
    }

    /// Sends changes in order. Each is saved or explained on its own, and sending one twice is safe.
    public func saveYear(_ year: Int, _ changes: [PendingYearChange], now: Date = Date()) async throws -> YearSaveResult {
        struct Body: Encodable { var changes: [YearChange]; var sentAt: Date }
        let list = changes.map { pending in
            var change = pending.change
            // When it was said, so a newer answer given in Claude meanwhile isn't undone.
            change.fields["at"] = .string(PlannerJSON.format(pending.madeAt))
            return change
        }
        return try await call("POST", "api/year/\(year)/changes", body: Body(changes: list, sentAt: now))
    }

    /// An event the year should know about: only its name and days leave the device.
    public struct YearDateEntry: Codable, Hashable, Sendable {
        public var id: String
        public var title: String
        public var startDate: LocalDay
        public var endDate: LocalDay
    }

    public func putYearDates(_ year: Int, _ dates: [YearDateEntry], device: DeviceIdentity) async throws {
        struct Body: Encodable { var device: DeviceIdentity; var dates: [YearDateEntry] }
        struct Kept: Decodable { var kept: Int }
        _ = try await call("PUT", "api/year/\(year)/dates", body: Body(device: device, dates: dates), as: Kept.self)
    }
}

// MARK: - Syncing the year

extension SyncEngine {
    public struct YearReport: Sendable {
        /// The plan after the changes; nil when there were none to send.
        public var view: YearPlan?
        /// Changes the server refused, with why.
        public var refused: [String] = []
        /// Things worth saying about a goal that was changed: it doesn't fit, or it's still on the calendar.
        public var warnings: [String] = []
    }

    static let maxYearChanges = 200
    static let maxYearDates = 2000

    public func enqueue(_ changes: [PendingYearChange]) {
        try? cache.saveYearOutbox(cache.loadYearOutbox() + changes)
    }

    /// Sends the year changes that are waiting, one batch at a time and never two at once, so
    /// they arrive in the order they were made. Throws when the server can't be reached.
    @discardableResult
    public func flushYear() async throws -> YearReport {
        let before = yearInFlight
        let task = Task { () throws -> YearReport in
            _ = try? await before?.value
            return try await self.performFlushYear()
        }
        yearInFlight = task
        return try await task.value
    }

    private func performFlushYear() async throws -> YearReport {
        var report = YearReport()
        while let year = cache.loadYearOutbox().first?.year {
            let batch = Array(cache.loadYearOutbox().prefix { $0.year == year }.prefix(Self.maxYearChanges))
            var again = Set<UUID>()
            do {
                let saved = try await api.saveYear(year, batch, now: now())
                for (change, outcome) in zip(batch, saved.results) {
                    if outcome.ok {
                        if let warning = outcome.warning, change.change.fields["kind"] == .string("item") { report.warnings.append(warning) }
                    } else if outcome.retry == true {
                        again.insert(change.id)
                    } else {
                        report.refused.append(outcome.error ?? "One change couldn't be saved.")
                    }
                }
                report.view = saved.year
            } catch let PlannerAPIError.server(status, message) where status == 400 || status == 422 {
                // The server can't take this batch at all; keeping it would hold up every later change.
                report.refused.append(message)
            }
            let done = Set(batch.map(\.id)).subtracting(again)
            try? cache.saveYearOutbox(cache.loadYearOutbox().filter { !done.contains($0.id) })
            if !again.isEmpty { break }
        }
        return report
    }

    /// Sends this device's all-day and multi-day events for `year`, past the 60 days every sync
    /// covers, unless it did so within `maxAge`. Quietly does nothing on a device that isn't the
    /// one syncing the calendar.
    @discardableResult
    public func sendYearDates(_ year: Int, timeZone: TimeZone = .current, maxAge: TimeInterval = 86_400) async -> Bool {
        guard options.isCalendarBridge, let device = options.device, calendar.hasAccess else { return false }
        var sent = cache.loadYearDatesSent()
        if let last = sent[String(year)], now().timeIntervalSince(last) < maxAge { return false }
        do {
            try await api.putYearDates(year, yearDates(year, timeZone: timeZone), device: device)
            sent[String(year)] = now()
            try cache.saveYearDatesSent(sent)
            return true
        } catch {
            return false // Google is the source, another device is, or it's offline: next time.
        }
    }

    /// The year's all-day events and anything a day or longer. Leaves out Planner's own calendar,
    /// whose time off is already in the plan, and anything that repeats more than three times.
    func yearDates(_ year: Int, timeZone: TimeZone) -> [PlannerAPI.YearDateEntry] {
        let from = LocalDay(year: year, month: 1, day: 1).monday.date.addingTimeInterval(-86_400)
        let to = LocalDay(year: year, month: 12, day: 31).date.addingTimeInterval(8 * 86_400)
        let plannerID = (try? calendar.plannerCalendarID(create: false)) ?? nil
        let ids = (options.busyCalendarIDs ?? Set(calendar.calendars().map(\.id))).subtracting(plannerID.map { [$0] } ?? [])
        let long = calendar.events(from: from, to: to, in: ids)
            .filter { $0.calendarID != plannerID && ($0.allDay || $0.end.timeIntervalSince($0.start) >= 86_400) }
            .sorted { $0.start < $1.start }
        let times = Dictionary(grouping: long.filter(\.isRecurring), by: \.identifier).mapValues(\.count)
        return long.filter { times[$0.identifier, default: 0] <= 3 }.prefix(Self.maxYearDates).map { event in
            // All-day events are the same day everywhere, kept by the calendar in this device's zone.
            let zone = event.allDay ? TimeZone.current : timeZone
            let first = LocalDay(event.start, in: zone)
            let last = LocalDay(event.end.addingTimeInterval(-1), in: zone)
            return .init(id: String(event.occurrenceID.prefix(500)), title: String(event.title.prefix(500)), startDate: first, endDate: max(first, last))
        }
    }
}
