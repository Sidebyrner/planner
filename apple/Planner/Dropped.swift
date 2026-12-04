import Foundation
import PlannerKit

/// Text and links dragged in from other apps (or sent through the Mac's Services menu), and
/// Planner tasks dragged from Today onto the calendar.
extension AppModel {
    /// Turns each dropped item into a task: a link becomes a 15-minute task carrying it, text is
    /// read like a typed line (so "#tag", "by Friday" and "2h" work). With `start`, each task is
    /// also booked at that time on the calendar, one after another.
    @discardableResult
    func addDropped(_ items: [String], at start: Date? = nil) async -> Int {
        var added = 0
        var cursor = start
        for raw in items {
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            // A Planner task dragged from Today: book that task, don't make a new one.
            if let url = URL(string: text), case .task(let id)? = PlannerLink(url) {
                guard let at = cursor, let task = task(id: id) else { continue }
                let remaining = remainingMinutes(task)
                let minutes = max(remaining > 0 ? remaining : task.estimateMin, 15)
                if await book(task, at: at, minutes: minutes) {
                    added += 1
                    cursor = at.addingTimeInterval(Double(minutes) * 60)
                }
                continue
            }
            if let url = URL(string: text), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme), let host = url.host() {
                let name = host.replacingOccurrences(of: "www.", with: "")
                let path = url.path().split(separator: "/").last.map { " · \($0.replacingOccurrences(of: "-", with: " "))" } ?? ""
                let draft = TaskDraft(title: "Read \(name)\(path)".prefix(200).description, estimateMin: 15, links: [TaskLink(label: name, url: text)])
                guard let task = await createTask(draft) else { continue }
                added += 1
                if let at = cursor, await book(task, at: at, minutes: task.estimateMin) {
                    cursor = at.addingTimeInterval(Double(task.estimateMin) * 60)
                }
            } else if let at = cursor {
                // A time was chosen by where it was dropped, so the line is just the task.
                let lines = text.split(separator: "\n", maxSplits: 1).map(String.init)
                let draft = TaskDraft(title: String(lines[0].prefix(200)), notes: lines.count > 1 ? lines[1] : nil)
                guard let task = await createTask(draft) else { continue }
                added += 1
                if await book(task, at: at, minutes: task.estimateMin) {
                    cursor = at.addingTimeInterval(Double(task.estimateMin) * 60)
                }
            } else {
                // One task per line, each read like the add field.
                for line in text.split(whereSeparator: \.isNewline).prefix(20) {
                    let line = line.trimmingCharacters(in: .whitespaces)
                    if !line.isEmpty, await capture(String(line.prefix(500))) { added += 1 }
                }
            }
        }
        return added
    }

    /// Planner tasks dragged onto a project in the source list move to it (`nil` is No project).
    /// Anything that isn't a task link is left alone. Returns how many moved.
    @discardableResult
    func moveDropped(_ items: [String], toProject projectId: String?) async -> Int {
        var moved = 0
        for id in Self.taskIds(in: items) {
            guard let task = task(id: id), task.projectId != projectId else { continue }
            if await update(task, TaskPatch(projectId: .some(projectId))) { moved += 1 }
        }
        return moved
    }

    /// The tasks among dragged items: `planner://task/<id>` links, as task rows drag them.
    static func taskIds(in items: [String]) -> [String] {
        items.compactMap { raw in
            guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)), case .task(let id)? = PlannerLink(url) else { return nil }
            return id
        }
    }

    /// Whether a task belongs in one of the task list's scopes.
    func inScope(_ task: PlannerTask, _ scope: TaskScope) -> Bool {
        switch scope {
        case .all: true
        case .today: [.overdue, .today].contains(group(for: task))
        case .unbooked: !task.isWaiting && task.waitingOn == nil && nextBlock(for: task) == nil
        case .waiting: task.waitingOn != nil
        case .someday: task.isSomeday
        }
    }
}
