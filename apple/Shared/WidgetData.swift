import Foundation
import PlannerKit

/// The Gmail inbox in brief, saved to the App Group whenever the app loads the Inbox (and by the
/// Inbox widget when it can reach the server), so widgets can show it without asking Gmail.
struct InboxSummary: Codable, Hashable {
    struct Person: Codable, Hashable {
        var name: String
        var subject: String
        var unread: Int
    }

    var unread: Int
    /// People with unread mail, newest first (up to 4).
    var people: [Person]
    /// Threads flagged in Gmail (starred or labelled) that are now tasks.
    var flagged: Int
    var updatedAt: Date

    init(unread: Int, people: [Person], flagged: Int, updatedAt: Date) {
        self.unread = unread
        self.people = people
        self.flagged = flagged
        self.updatedAt = updatedAt
    }

    init(people inbox: [InboxPerson], now: Date = Date()) {
        unread = inbox.reduce(0) { $0 + $1.unread }
        people = inbox
            .filter { $0.unread > 0 }
            .sorted { $0.lastAt > $1.lastAt }
            .prefix(4)
            .map { Person(name: $0.name.isEmpty ? $0.email : $0.name, subject: $0.threads.first?.subject ?? "", unread: $0.unread) }
        flagged = inbox.reduce(0) { $0 + $1.threads.filter(\.isFlagged).count }
        updatedAt = now
    }
}

extension SharedStore {
    private static var inboxFile: URL? { groupDirectory?.appending(path: "inbox-summary.json") }

    static var inboxSummary: InboxSummary? {
        get {
            guard let file = inboxFile, let data = try? Data(contentsOf: file) else { return nil }
            return try? PlannerJSON.decoder().decode(InboxSummary.self, from: data)
        }
        set {
            guard let file = inboxFile else { return }
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let newValue, let data = try? PlannerJSON.encoder().encode(newValue) {
                try? data.write(to: file, options: .atomic)
            } else {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }
}

/// Everything the widgets draw, made once from the state. Times that move (what's on now, the
/// free time left) are worked out for each timeline entry's date, so one snapshot serves the
/// hours ahead without another fetch.
struct WidgetSnapshot: Hashable {
    struct Block: Hashable, Identifiable {
        var id: String
        var title: String
        var start: Date
        var end: Date
        var color: ProjectColor?
        var projectName: String?
        /// A Planner task block.
        var isTask = false
        /// A task block nobody has marked yet: it gets Done, +15 and Start now.
        var actionable = false
        var done = false
        /// The next unticked checklist step of its task.
        var step: String?
        var taskID: String?

        var minutes: Int { Int(end.timeIntervalSince(start) / 60) }
    }

    struct Item: Hashable, Identifiable {
        var id: String
        var title: String
        var due: Date?
        var overdue = false
        var color: ProjectColor?
        var projectID: String?
        var projectName: String?
        var estimate: Int = 0
        var priority: Int = 2
        var waitingOn: String?
        var followUpAt: Date?
        /// They wrote back.
        var replied = false
        var steps: String?
        /// From an email (it opens the thread).
        var fromEmail = false
    }

    var generatedAt: Date
    /// From the server just now, or the app's saved copy.
    var live: Bool
    /// When the app last synced, for "Updated 2h ago" on a stale copy.
    var syncedAt: Date?
    /// Timed events and blocks from now until the end of tomorrow, earliest first.
    var blocks: [Block]
    /// Open tasks, most urgent first.
    var open: [Item]
    /// Tasks waiting on someone, replies first, then by follow-up date.
    var waiting: [Item]
    var doneToday: Int
    /// Blocks kept this week out of those that ended.
    var keptThisWeek: Int
    var blocksThisWeek: Int
    var streak: Int
    var settings: Settings?
    var inbox: InboxSummary?
    var gmailConnected: Bool
    /// The Focus filter's projects, when one is on.
    var focusName: String?
    /// Busy time for the free-time widget (timed, not ignored).
    var busy: [CalEvent]
    var hasProjects: Bool

    // MARK: Moments

    func now(at date: Date) -> Block? {
        blocks.last { $0.start <= date && $0.end > date }
    }

    func upcoming(at date: Date, limit: Int = 4) -> [Block] {
        Array(blocks.filter { $0.start > date }.prefix(limit))
    }

    /// What's next later today (tomorrow's first block isn't "next" tonight).
    func nextToday(at date: Date, calendar: Calendar = .current) -> Block? {
        upcoming(at: date, limit: 1).first.flatMap { calendar.isDate($0.start, inSameDayAs: date) ? $0 : nil }
    }

    /// The rest of today: on now and later today.
    func restOfToday(at date: Date, calendar: Calendar = .current) -> [Block] {
        blocks.filter { $0.end > date && calendar.isDate($0.start, inSameDayAs: date) || ($0.start <= date && $0.end > date) }
    }

    func tomorrow(at date: Date, calendar: Calendar = .current) -> [Block] {
        guard let next = calendar.date(byAdding: .day, value: 1, to: date) else { return [] }
        return blocks.filter { calendar.isDate($0.start, inSameDayAs: next) }
    }

    func gaps(at date: Date, minMinutes: Int = 15) -> [DayMath.Gap] {
        DayMath.freeGaps(events: busy, settings: settings, minMinutes: minMinutes, now: date)
    }

    /// Due by the end of today (overdue first), the checklist widget's default.
    func dueToday(at date: Date, calendar: Calendar = .current) -> [Item] {
        let end = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: date)) ?? date
        return open.filter { ($0.due ?? .distantFuture) < end }
    }

    /// Open tasks with a block today or due today, plus what's done: the day's ring.
    func plannedToday(at date: Date, calendar: Calendar = .current) -> Int {
        let blocked = Set(blocks.filter { $0.isTask && !$0.done && calendar.isDate($0.start, inSameDayAs: date) }.compactMap(\.taskID))
        let due = Set(dueToday(at: date, calendar: calendar).map(\.id))
        return doneToday + blocked.union(due).count
    }

    /// Replies to read and follow-ups due by now.
    func followUpsDue(at date: Date) -> [Item] {
        waiting.filter { $0.replied || ($0.followUpAt ?? .distantFuture) <= date }
    }

    /// The first open task that fits in `minutes`.
    func fits(_ minutes: Int, excluding: Set<String> = []) -> Item? {
        open.first { $0.estimate > 0 && $0.estimate <= minutes && $0.waitingOn == nil && !excluding.contains($0.id) }
    }

    /// A different task for each gap, in order.
    func fits(for gaps: [DayMath.Gap]) -> [Item?] {
        var used = Set<String>()
        return gaps.map { gap in
            let pick = fits(gap.minutes, excluding: used)
            if let pick { used.insert(pick.id) }
            return pick
        }
    }

    // MARK: Making one

    static func make(
        state: AppState, now: Date = Date(), live: Bool, syncedAt: Date? = nil,
        focus: SharedStore.Focus? = nil, inbox: InboxSummary? = nil, calendar: Calendar = .current
    ) -> WidgetSnapshot {
        let projects = Dictionary(state.projects.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let tasks = Dictionary(state.tasks.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        func project(for e: CalEvent) -> Project? {
            if let id = e.projectId ?? e.taskId.flatMap({ tasks[$0]?.projectId }), let p = projects[id] { return p }
            let title = e.title.lowercased()
            return state.projects.first { p in
                !p.archived && ((p.hostMatch.map { !$0.isEmpty && title.contains($0.lowercased()) } ?? false) || title.hasPrefix(p.name.lowercased()))
            }
        }
        let shows: (String?) -> Bool = { focus?.shows($0) ?? true }

        let startOfToday = calendar.startOfDay(for: now)
        let endOfTomorrow = calendar.date(byAdding: .day, value: 2, to: startOfToday) ?? now
        let timed = state.events.filter { !$0.allDay && !$0.ignored }
        let blocks = timed
            .filter { $0.endAt > startOfToday && $0.startAt < endOfTomorrow }
            .sorted { $0.startAt < $1.startAt }
            .compactMap { e -> Block? in
                let p = project(for: e)
                if e.isTaskBlock, !shows(p?.id) { return nil }
                let task = e.taskId.flatMap { tasks[$0] }
                return Block(
                    id: e.id, title: e.title, start: e.startAt, end: e.endAt, color: p?.color, projectName: p?.label,
                    isTask: e.isTaskBlock, actionable: e.isTaskBlock && e.source == .local && e.outcome == nil,
                    done: e.outcome == .done, step: task?.checklist.first { !$0.done }?.text, taskID: e.taskId
                )
            }

        func item(_ t: PlannerTask) -> Item {
            let p = t.projectId.flatMap { projects[$0] }
            let done = t.checklist.filter(\.done).count
            return Item(
                id: t.id, title: t.title, due: t.dueAt, overdue: (t.dueAt ?? .distantFuture) < now,
                color: p?.color, projectID: p?.id, projectName: p?.label, estimate: t.estimateMin, priority: t.priority,
                waitingOn: t.waitingOn, followUpAt: t.followUpAt, replied: t.hasReply,
                steps: t.checklist.isEmpty ? nil : "\(done)/\(t.checklist.count)",
                fromEmail: t.source == "gmail"
            )
        }
        let heldProjects = Set(state.projects.filter { $0.windowStrict && $0.windows.isEmpty && ($0.hostMatch ?? "").isEmpty }.map(\.id))
        let open = state.tasks
            .filter { $0.status == .todo && !$0.isUpcoming(now: now) && shows($0.projectId) }
            .filter { t in t.dueAt != nil || !(t.projectId.map(heldProjects.contains) ?? false) }
            .sorted { a, b in
                let da = a.dueAt ?? .distantFuture, db = b.dueAt ?? .distantFuture
                if da != db { return da < db }
                if a.priority != b.priority { return a.priority > b.priority }
                return a.createdAt > b.createdAt
            }
            .prefix(60)
            .map(item)
        let waiting = state.tasks
            .filter { $0.isWaiting && shows($0.projectId) }
            .sorted { a, b in
                if a.hasReply != b.hasReply { return a.hasReply }
                return (a.followUpAt ?? .distantFuture) < (b.followUpAt ?? .distantFuture)
            }
            .prefix(30)
            .map(item)

        var week = Calendar(identifier: .iso8601)
        week.timeZone = calendar.timeZone
        let weekStart = week.dateInterval(of: .weekOfYear, for: now)?.start ?? startOfToday
        let endedBlocks = state.events.filter { $0.isTaskBlock && $0.source == .local && $0.startAt >= weekStart && $0.endAt <= now }

        return WidgetSnapshot(
            generatedAt: now, live: live, syncedAt: syncedAt,
            blocks: blocks, open: open, waiting: waiting,
            doneToday: state.tasks.filter { $0.isDone && ($0.completedAt.map { calendar.isDate($0, inSameDayAs: now) } ?? false) }.count,
            keptThisWeek: endedBlocks.filter { $0.outcome == .done }.count,
            blocksThisWeek: endedBlocks.count,
            streak: DayMath.streak(tasks: state.tasks, now: now, calendar: calendar),
            settings: state.settings,
            inbox: inbox,
            gmailConnected: state.gmail?.connected ?? false,
            focusName: focus.map { $0.names.joined(separator: ", ") },
            busy: timed.filter { $0.endAt > now && $0.startAt < endOfTomorrow },
            hasProjects: !state.projects.isEmpty
        )
    }
}
