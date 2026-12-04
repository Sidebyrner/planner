import PlannerKit
import SwiftUI

// A task's activity log, a project's journal, and parking tasks for someday.

extension AppModel {
    /// Parked tasks: ideas and work set aside. Off the open lists, the calendar and the counts.
    var somedayTasks: [PlannerTask] {
        (state?.tasks ?? []).filter { $0.isSomeday && !hiddenByFocus($0) }
            .sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
    }

    /// Parks an open task, or brings a parked one back to the open list.
    @discardableResult
    func setSomeday(_ task: PlannerTask, _ parked: Bool) async -> Bool {
        await update(task, TaskPatch(status: parked ? .someday : .todo))
    }

    /// Adds a dated entry to a task's log. Kept and sent later when the server can't be reached.
    @discardableResult
    func addNote(to task: PlannerTask, _ text: String) async -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        return await send(.addTaskNote(taskId: task.id, noteId: UUID().uuidString.lowercased(), text: text)).ok
    }

    /// The whole log, newest first. Nil when the server can't be reached.
    func notes(for task: PlannerTask) async -> [TaskNote]? {
        try? await engine?.api.taskNotes(taskId: task.id, limit: 100).notes
    }

    /// A project's journal, newest first. Nil when the server can't be reached.
    func journal(for project: Project) async -> [ProjectEntry]? {
        try? await engine?.api.projectEntries(projectId: project.id, limit: 50).entries
    }
}

/// Labels as small capsules, in the project's colour.
struct LabelChips: View {
    let labels: [String]
    var tint: Color = .secondary

    var body: some View {
        HStack(spacing: 6) {
            ForEach(labels, id: \.self) { label in
                Text(label)
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(tint.opacity(0.14), in: Capsule())
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Labels: \(labels.joined(separator: ", "))")
    }
}

/// The dated log under a task's notes: add an entry, read the newest, load the rest.
struct ActivitySection: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    @State private var draft = ""
    @State private var adding = false
    /// The whole log once "Show Earlier" has fetched it.
    @State private var all: [TaskNote]?
    @State private var loading = false

    /// The task as the model has it now, so an entry just added shows without reopening.
    private var live: PlannerTask { model.task(id: task.id) ?? task }

    private var entries: [TaskNote] {
        var seen = Set<String>()
        return (live.activity + (all ?? [])).filter { seen.insert($0.id).inserted }.sorted { $0.at > $1.at }
    }

    var body: some View {
        let entries = entries
        Section {
            HStack(alignment: .center) {
                TextField("Add a note…", text: $draft, axis: .vertical)
                    .lineLimit(1...4)
                    .onSubmit(add)
                Button("Add", action: add)
                    .buttonStyle(.borderless)
                    .disabled(adding || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
            ForEach(entries) { note in
                VStack(alignment: .leading, spacing: 3) {
                    Text(note.text)
                        .textSelection(.enabled)
                    Text("\(note.authorName) · \(note.at.formatted(date: .abbreviated, time: .shortened))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
            }
            if all == nil && live.activityCount > entries.count {
                Button(loading ? "Loading…" : "Show Earlier (\(live.activityCount - entries.count))") { loadAll() }
                    .disabled(loading)
            }
        } header: {
            Text("Activity")
        } footer: {
            Text("A dated record of what happened. Entries are added, never changed, so nothing here is overwritten.")
        }
    }

    private func add() {
        let text = draft
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        adding = true
        Task {
            if await model.addNote(to: task, text) { draft = "" }
            adding = false
        }
    }

    private func loadAll() {
        loading = true
        Task {
            if let notes = await model.notes(for: task) {
                all = notes
            } else {
                model.actionError = "Can't reach the Planner server to load earlier notes."
            }
            loading = false
        }
    }
}

/// A project's journal: one dated entry per check-in or review, newest first.
struct JournalSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: Project
    @State private var all: [ProjectEntry]?
    @State private var loading = false

    var body: some View {
        let entries = all ?? project.journal
        if !entries.isEmpty {
            Section {
                ForEach(entries) { entry in
                    VStack(alignment: .leading, spacing: 3) {
                        // At the largest text sizes the date goes under the label instead of squeezing it.
                        let layout = typeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                            : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
                        layout {
                            Text(entry.label.isEmpty ? "Entry" : entry.label).font(.subheadline.weight(.semibold))
                            if !typeSize.isAccessibilitySize { Spacer() }
                            Text(entry.at.formatted(date: .abbreviated, time: .omitted))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Text(entry.summary)
                            .font(.subheadline)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .combine)
                }
                if all == nil {
                    Button(loading ? "Loading…" : "Show All") { loadAll() }.disabled(loading)
                }
            } header: {
                Text("Journal")
            }
        }
    }

    private func loadAll() {
        loading = true
        Task {
            if let entries = await model.journal(for: project) {
                all = entries
            } else {
                model.actionError = "Can't reach the Planner server to load the journal."
            }
            loading = false
        }
    }
}

/// A parked task: its title, project and labels, with one swipe to bring it back.
struct SomedayRow: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    var showProject = true
    var onOpen: () -> Void = {}

    private var project: Project? { model.project(id: task.projectId) }

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "moon.zzz")
                    .foregroundStyle(.secondary)
                    .imageScale(.large)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(task.title).foregroundStyle(.primary).lineLimit(2)
                    if (showProject && project != nil) || !task.labels.isEmpty {
                        HStack(spacing: 6) {
                            if showProject, let project { ProjectChip(project: project) }
                            if !task.labels.isEmpty { LabelChips(labels: task.labels, tint: project.tint) }
                        }
                        .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.vertical, 2)
        .swipeActions(edge: .leading) {
            Button { Task { await model.setSomeday(task, false) } } label: { Label("Bring Back", systemImage: "arrow.uturn.backward") }.tint(.blue)
        }
        .swipeActions(edge: .trailing) {
            Button { model.taskToDelete = task } label: { Label("Delete", systemImage: "trash") }.tint(.red)
        }
        .contextMenu {
            Button("Open") { onOpen() }
            Button("Bring Back to Tasks") { Task { await model.setSomeday(task, false) } }
            Button("Delete…", role: .destructive) { model.taskToDelete = task }
        }
    }
}

/// A section header that opens and closes its section. A grouped list on iPhone draws no
/// disclosure control for `Section(isExpanded:)`, so the header itself is the button.
struct DisclosureHeader: View {
    let title: String
    let count: Int
    let isExpanded: Bool
    let toggle: () -> Void

    var body: some View {
        Button { withAnimation { toggle() } } label: {
            HStack {
                Text(title)
                Spacer()
                Text("\(count)").monospacedDigit()
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
            }
            .foregroundStyle(Color.secondary)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .textCase(nil)
        .accessibilityLabel("\(title), \(count)")
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
    }
}
