import PlannerKit
import SwiftUI

struct PlanRow: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    var showProject = true
    var onOpen: () -> Void = {}
    var onBooked: (Date?) -> Void = { _ in }
    @State private var booking = false

    private var project: Project? { model.project(id: task.projectId) }
    private var bookable: Bool { !task.isDone && task.waitingOn == nil && model.nextBlock(for: task) == nil }

    var body: some View {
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
                VStack(alignment: .leading, spacing: 5) {
                    Text(task.title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    // A checklist step can be long, so it gets its own line under the project.
                    if case .step = model.nextStep(for: task) {
                        if showProject, let project { ProjectChip(project: project) }
                        nextStep.font(.subheadline)
                    } else {
                        HStack(spacing: 6) {
                            if showProject, let project { ProjectChip(project: project) }
                            nextStep
                        }
                        .font(.subheadline)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if bookable { bookButton }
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

    @ViewBuilder private var nextStep: some View {
        switch model.nextStep(for: task) {
        case .chase(let who):
            Label("Chase \(who)", systemImage: "arrow.uturn.left").foregroundStyle(.red).lineLimit(1)
        case let .waiting(who, check):
            Label(check.map { "\(who) · check \($0.formatted(.dateTime.weekday(.abbreviated)))" } ?? who, systemImage: "hourglass")
                .foregroundStyle(.secondary).lineLimit(1)
        case .step(let text):
            Label(text, systemImage: "arrow.turn.down.right").foregroundStyle(.primary.opacity(0.8)).lineLimit(2)
        case .booked(let at):
            Label(Format.relative(at), systemImage: "calendar").foregroundStyle(project.tint).lineLimit(1)
        case .takes(let minutes):
            Label("~\(Format.duration(minutes))", systemImage: "clock").foregroundStyle(.secondary).lineLimit(1)
        }
    }

    /// Today's first gap that fits, unless the project keeps its own hours: then the server picks.
    private func slot(_ minutes: Int) -> Date? {
        if let project, !project.windows.isEmpty || project.hostMatch != nil { return nil }
        return model.freeSlotToday(minutes: minutes)
    }

    private var bookButton: some View {
        let minutes = model.likelyMinutes(task)
        let slot = slot(minutes)
        return Button(action: book) {
            VStack(spacing: 0) {
                if booking {
                    ProgressView().controlSize(.small)
                } else {
                    Text("Book").font(.subheadline.weight(.bold))
                    Text(slot.map(Format.shortClock) ?? "next free").font(.caption2.weight(.semibold)).opacity(0.8)
                }
            }
            .foregroundStyle(Color.accentColor)
            .frame(minWidth: 62, minHeight: 44)
            .background(Color.accentColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.accentColor.opacity(0.3), lineWidth: 0.75))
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
