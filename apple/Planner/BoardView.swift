import PlannerKit
import SwiftUI

// MARK: - Task board

/// Every task in a column by status. Drag a card to another column, or use its menu.
struct BoardView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var projectId: String?
    @State private var openTask: PlannerTask?
    @State private var askWho: PlannerTask?
    @State private var who = ""
    @State private var target: AppModel.BoardColumn?

    /// Shown inside the Tasks tab: no Close button and no navigation of its own.
    var embedded = false

    init(projectId: String? = nil, embedded: Bool = false) {
        _projectId = State(initialValue: projectId)
        self.embedded = embedded
    }

    var body: some View {
        if embedded {
            columns
        } else {
            NavigationStack {
                columns
                    .navigationTitle("Board")
                    #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                    #endif
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                        ToolbarItem(placement: .primaryAction) {
                            Picker("Project", selection: $projectId) {
                                Text("All projects").tag(String?.none)
                                ForEach(model.liveProjects) { Text($0.label).tag(String?.some($0.id)) }
                            }
                            .pickerStyle(.menu)
                        }
                    }
            }
        }
    }

    private var columns: some View {
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 14) {
                ForEach(AppModel.BoardColumn.allCases) { column in
                    columnView(column)
                }
            }
            .scrollTargetLayout()
            .padding(16)
        }
        // On a phone, a swipe lands on the next column instead of halfway.
        .scrollTargetBehavior(.viewAligned)
        .background(Color.pageBackground)
        .sheet(item: $openTask) { TaskDetailView(task: $0) }
        .alert("Waiting on who?", isPresented: Binding(get: { askWho != nil }, set: { if !$0 { askWho = nil } })) {
            TextField("Name", text: $who)
            Button("Cancel", role: .cancel) { askWho = nil }
            Button("Move") {
                if let task = askWho { Task { await model.move(task, to: .waiting, waitingOn: who) } }
                askWho = nil
            }
        } message: {
            Text("It comes back to To do on its follow-up date.")
        }
    }

    private func columnView(_ column: AppModel.BoardColumn) -> some View {
        let tasks = model.board(column, projectId: projectId)
        let highlighted = target == column
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(column.rawValue, systemImage: column.symbol).font(.headline)
                Spacer()
                Text("\(tasks.count)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 4)
            ScrollView(.vertical) {
                LazyVStack(spacing: 8) {
                    ForEach(tasks) { task in
                        BoardCard(task: task, column: column)
                            .onTapGesture { openTask = task }
                            .draggable(task.id)
                            .contextMenu {
                                ForEach(AppModel.BoardColumn.allCases.filter { $0 != column }) { other in
                                    Button { drop(task, on: other) } label: { Label("Move to \(other.rawValue)", systemImage: other.symbol) }
                                }
                            }
                    }
                    if tasks.isEmpty {
                        Text(column == .done ? "Nothing finished this week yet." : "Drop tasks here.")
                            .font(.caption).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, minHeight: 60)
                    }
                }
            }
        }
        .padding(12)
        .frame(width: 280)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(highlighted ? Color.accentColor.opacity(0.12) : Color.cardBackground, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .dropDestination(for: String.self) { ids, _ in
            for id in ids { if let task = model.task(id: id) { drop(task, on: column) } }
            return true
        } isTargeted: { on in
            target = on ? column : (target == column ? nil : target)
        }
    }

    private func drop(_ task: PlannerTask, on column: AppModel.BoardColumn) {
        if column == .waiting && (task.waitingOn ?? "").isEmpty {
            who = ""
            askWho = task
        } else {
            Task { await model.move(task, to: column) }
        }
    }
}

private struct BoardCard: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    let column: AppModel.BoardColumn

    var body: some View {
        let project = model.project(id: task.projectId)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top) {
                Text(task.title).font(.subheadline.weight(.semibold)).strikethrough(task.isDone).lineLimit(3)
                Spacer(minLength: 4)
                if task.repeats { Image(systemName: "repeat").font(.caption2).foregroundStyle(.secondary) }
            }
            HStack(spacing: 6) {
                if let project { ProjectChip(project: project) }
                switch column {
                case .scheduled:
                    if let block = model.nextBlock(for: task) { Label(Format.relative(block.startAt), systemImage: "calendar") }
                case .waiting:
                    if let who = task.waitingOn { Label(who, systemImage: "person") }
                case .todo:
                    if let who = task.waitingOn {
                        Label("Chase \(who)", systemImage: "arrow.uturn.left").foregroundStyle(.red)
                    } else if let due = task.dueAt {
                        Label(Format.relative(due), systemImage: "flag").foregroundStyle(due < Date() ? .red : .secondary)
                    }
                case .done:
                    if let at = task.completedAt { Label(Format.relative(at), systemImage: "checkmark") }
                }
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            if let progress = task.checklistProgress {
                Label(progress, systemImage: "checklist").font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.pageBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2).fill(project.tint).frame(width: 3).padding(.vertical, 8)
        }
        .contentShape(RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
        .accessibilityHint("Touch and hold to move it to another column")
    }
}

/// A string usable with `.sheet(item:)`.
