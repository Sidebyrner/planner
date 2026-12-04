import PlannerKit
import SwiftUI

struct PlanRow: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    var showProject = true
    var onOpen: () -> Void = {}
    var onBooked: (Date?) -> Void = { _ in }
    @State private var booking = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var project: Project? { model.project(id: task.projectId) }
    /// At accessibility text sizes the time chip moves under the text, so titles and due dates
    /// get the full width instead of being cut off.
    private var stacked: Bool { typeSize.isAccessibilitySize }
    private var bookable: Bool { !task.isDone && task.waitingOn == nil && model.nextBlock(for: task) == nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            line
            // Under the title, lined up with it, at accessibility sizes.
            if bookable && stacked { bookButton.padding(.leading, 42) }
        }
        .padding(.vertical, 4)
        .swipeActions(edge: .leading) {
            Button { Task { await model.toggleDone(task) } } label: { Label("Done", systemImage: "checkmark") }.tint(.green)
        }
        .swipeActions(edge: .trailing) {
            Button { model.taskToDelete = task } label: { Label("Delete", systemImage: "trash") }.tint(.red)
            if !task.isDone {
                Button { Task { await model.setSomeday(task, true) } } label: { Label("Someday", systemImage: "moon.zzz") }.tint(.indigo)
            }
        }
        .contextMenu {
            Button("Open") { onOpen() }
            Button("Mark as Done") { Task { await model.toggleDone(task) } }
            if bookable { Button("Book Next Free Time") { book() } }
            if !task.isDone { Button("Move to Someday") { Task { await model.setSomeday(task, true) } } }
            Button("Delete…", role: .destructive) { model.taskToDelete = task }
        }
        .taskDraggable(task)
    }

    /// The ring, the title and meta, and the time chip beside them at ordinary sizes.
    private var line: some View {
        HStack(alignment: .center, spacing: 12) {
            Button { Task { await model.toggleDone(task) } } label: {
                Image(systemName: task.isDone ? "checkmark.circle.fill" : task.isWaiting ? "hourglass.circle" : "circle")
                    .font(.title2)
                    .foregroundStyle(task.isDone ? Color.green : project.tint.opacity(0.9))
                    .contentTransition(.symbolEffect(.replace))
                    .symbolEffect(.bounce, value: task.isDone)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(scale: 0.8))
            .disabled(task.isWaiting)
            .sensoryFeedback(.success, trigger: task.isDone) { _, done in done }
            .accessibilityLabel(task.isDone ? "Mark as not done" : "Mark as done")

            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(task.title)
                        .font(.body.weight(urgent ? .semibold : .regular))
                        .foregroundStyle(.primary)
                        .lineLimit(stacked ? 4 : 2)
                        .fixedSize(horizontal: false, vertical: true)
                    // Chip and meta share a line when they fit; otherwise the chip goes above so the
                    // due date is never the part cut off.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            if showProject, let project { ProjectChip(project: project) }
                            meta.lineLimit(1).fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            if showProject, let project { ProjectChip(project: project) }
                            meta.lineLimit(stacked ? 3 : 1)
                        }
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    // A checklist step can be long, so it gets its own line.
                    if case .step(let text) = model.nextStep(for: task) {
                        Label(text, systemImage: "arrow.turn.down.right")
                            .labelStyle(TightLabel())
                            .font(.subheadline)
                            .foregroundStyle(.primary.opacity(0.75))
                            .lineLimit(2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if bookable && !stacked { bookButton }
        }
    }

    /// Due today, overdue, or due within the week: the only times a due date needs colour.
    private enum Due { case overdue, today, soon(Date), later(Date) }

    private var due: Due? {
        guard let at = task.dueAt, !task.isDone else { return nil }
        let calendar = Calendar.current
        if at < Date() { return .overdue }
        if calendar.isDateInToday(at) { return .today }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: Date()), to: calendar.startOfDay(for: at)).day ?? 99
        return days < 7 ? .soon(at) : .later(at)
    }

    /// High priority or due by today: the title goes semibold so the eye lands there first.
    private var urgent: Bool {
        if task.priority >= 3 { return true }
        switch due { case .overdue, .today: return true; default: return false }
    }

    /// One line, secondary: how long or when it's booked (or who it waits on), then when it's due.
    private var meta: Text {
        var parts: [Text] = []
        switch model.nextStep(for: task) {
        case .chase(let who):
            parts.append(Text("Chase \(who)").foregroundStyle(.red))
        case let .waiting(who, check):
            parts.append(Text(Image(systemName: "hourglass")) + Text(" \(check.map { "\(who), check \($0.formatted(.dateTime.weekday(.abbreviated)))" } ?? who)"))
        case .booked(let at):
            parts.append(Text(Image(systemName: "calendar")) + Text(" \(Format.relative(at))").foregroundStyle(project.tint))
        case .takes(let minutes):
            parts.append(Text("~\(Format.duration(minutes))"))
        case .step:
            parts.append(Text("~\(Format.duration(model.likelyMinutes(task)))"))
        }
        switch due {
        case .overdue: parts.append(Text("Overdue").foregroundStyle(.red))
        case .today: parts.append(Text("Due today").foregroundStyle(.orange))
        case .soon(let at): parts.append(Text("Due \(at.formatted(.dateTime.weekday(.abbreviated)))"))
        case .later(let at): parts.append(Text("Due \(at.formatted(.dateTime.month(.abbreviated).day()))"))
        case nil: break
        }
        return parts.dropFirst().reduce(parts[0]) { $0 + Text(" · ") + $1 }
    }

    /// Today's first gap that fits, unless the project keeps its own hours: then the server picks.
    private func slot(_ minutes: Int) -> Date? {
        if let project, !project.windows.isEmpty || project.hostMatch != nil { return nil }
        return model.freeSlotToday(minutes: minutes)
    }

    private var bookButton: some View {
        let minutes = model.likelyMinutes(task)
        let slot = slot(minutes)
        // One line in one font: the time it would book, or "Next free" when the server picks.
        return Button(action: book) {
            HStack(spacing: 4) {
                if booking {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "calendar.badge.plus")
                    Text(slot.map(Format.shortClock) ?? "Next free")
                }
            }
            .font(.subheadline.weight(.semibold).monospacedDigit())
            .foregroundStyle(Color.accentColor)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 10)
            .frame(minWidth: 56, minHeight: 32)
            .background(Color.accentColor.opacity(0.12), in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(scale: 0.9))
        .disabled(booking)
        .accessibilityLabel(slot.map { "Book \(Format.duration(minutes)) at \(Format.shortClock($0))" } ?? "Book the next free time")
    }

    private func book() {
        let minutes = model.likelyMinutes(task)
        let slot = slot(minutes)
        booking = true
        Task {
            // A guessed length becomes the task's estimate, so the server books the same.
            if minutes != task.estimateMin { _ = await model.update(task, TaskPatch(estimateMin: minutes)) }
            let ok: Bool
            if let slot {
                ok = await model.book(task, at: slot, minutes: minutes)
            } else {
                ok = await model.scheduleNextFree(task)
            }
            booking = false
            if ok { onBooked(slot ?? model.task(id: task.id).flatMap { model.nextBlock(for: $0)?.startAt }) }
        }
    }
}

/// Pick which project's tasks to show: big coloured rows that are easy to tell apart.

/// A task row that says what to do: the title, its project, one next step, and Book.
struct TaskRow: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    let nextBlock: CalEvent?
    var showProject = true
    var onOpen: () -> Void = {}

    private var project: Project? { model.project(id: task.projectId) }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if task.isWaiting {
                Image(systemName: "hourglass")
                    .foregroundStyle(.secondary)
                    .imageScale(.large)
                    .accessibilityHidden(true)
            } else {
                Button {
                    Task { await model.toggleDone(task) }
                } label: {
                    Image(systemName: task.isDone ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(task.isDone ? Color.green : project.tint.opacity(0.85))
                        .imageScale(.large)
                        .fontWeight(.semibold)
                        .contentTransition(.symbolEffect(.replace))
                        .symbolEffect(.bounce, value: task.isDone)
                        .frame(minWidth: 30, minHeight: 30)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.pressable(scale: 0.8))
                .sensoryFeedback(.success, trigger: task.isDone) { _, done in done }
                .accessibilityLabel(task.isDone ? "Mark as not done" : "Mark as done")
            }

            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 4) {
                        Text(task.title)
                            .strikethrough(task.isDone)
                            .foregroundStyle(task.isDone ? Color.secondary : Color.primary)
                        if task.repeats {
                            Image(systemName: "repeat")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityLabel(task.recurrence?.summary ?? "Repeats")
                        }
                    }
                    details
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.vertical, 2)
        .overlay(alignment: .leading) {
            if project != nil && !task.isDone {
                Rectangle().fill(project.tint).frame(width: 3).offset(x: -10)
            }
        }
        .contextMenu {
            Button("Open") { onOpen() }
            if !task.isWaiting {
                Button(task.isDone ? "Mark as Not Done" : "Mark as Done") { Task { await model.toggleDone(task) } }
            }
            Button("Delete…", role: .destructive) { model.taskToDelete = task }
        }
        .taskDraggable(task)
    }

    private var details: some View {
        HStack(spacing: 8) {
            if showProject, let project { ProjectChip(project: project) }
            if task.isWaiting {
                Text([task.waitingOn.map { "Waiting on \($0)" }, task.followUpAt.map { "follow up \(Format.relative($0))" }].compactMap { $0 }.joined(separator: " · "))
            } else if let who = task.waitingOn, !task.isDone {
                Label("Follow up with \(who)", systemImage: "arrow.uturn.left").foregroundStyle(.red)
            }
            if !task.isWaiting {
                if let due = task.dueAt {
                    Label(Format.relative(due), systemImage: "flag")
                        .foregroundStyle(!task.isDone && due < Date() ? Color.red : Color.secondary)
                }
                Label(Format.duration(task.estimateMin), systemImage: "hourglass")
            }
            if let progress = task.checklistProgress {
                Label(progress, systemImage: "checklist")
            }
            if !task.links.isEmpty {
                Label("\(task.links.count)", systemImage: "link")
                    .accessibilityLabel("\(task.links.count) link\(task.links.count == 1 ? "" : "s")")
            }
            if let priority = Format.priority(task.priority) {
                Text(priority).foregroundStyle(task.priority >= 3 ? Color.orange : Color.secondary)
            }
            if let block = nextBlock {
                Label(Format.relative(block.startAt), systemImage: "calendar").foregroundStyle(project.tint)
            }
        }
        .labelStyle(.titleAndIcon)
        .lineLimit(1)
    }
}

/// Type a task or event in plain language. The server shows how it reads it before saving.

extension View {
    /// Lets a task row be dragged onto the calendar (to book it) or onto a project in the source
    /// list (to file it). Mac and iPad only: on iPhone there is nowhere to drop it.
    @ViewBuilder func taskDraggable(_ task: PlannerTask) -> some View {
        #if os(macOS)
        draggable(PlannerLink.task(task.id).url.absoluteString)
        #else
        if UIDevice.current.userInterfaceIdiom == .pad {
            draggable(PlannerLink.task(task.id).url.absoluteString)
        } else {
            self
        }
        #endif
    }
}

/// Icon and title with less space between them than the system's default.
struct TightLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            configuration.icon
            configuration.title
        }
    }
}
