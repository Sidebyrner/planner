import PlannerKit
import SwiftUI

/// Which tasks the list shows.
enum TaskFilter: Hashable {
    case all
    case none
    case project(String)
}

struct TaskListView: View {
    @Environment(Router.self) private var router
    @Environment(AppModel.self) private var model
    /// Set by the source list (Mac, iPad): the list shows this scope and hides its own scope bar.
    var fixedScope: TaskScope?
    @AppStorage("tasks.mode") private var mode = TasksMode.list
    @State private var pickedScope: TaskScope = .all
    private var scope: TaskScope { fixedScope ?? pickedScope }
    @State private var filter: TaskFilter = .all
    @State private var openTask: PlannerTask?
    @State private var pickingProject = false
    @State private var showDone = false
    @State private var showSomeday = false
    /// The iPhone's add dock, shared by every tab. Nil on Mac and iPad, where the list has its own field.
    @Environment(AddDock.self) private var dock: AddDock?
    /// What's typed in the bottom field: it filters the list and becomes a task on return.
    @State private var ownText = ""
    private var text: String { dock?.text ?? ownText }
    @FocusState private var searching: Bool
    @State private var justBooked: Booked?

    struct Booked: Equatable {
        let taskId: String
        let title: String
        let at: Date?
    }

    private func inProject(_ task: PlannerTask) -> Bool {
        switch filter {
        case .all: true
        case .none: task.projectId == nil
        case .project(let id): task.projectId == id
        }
    }

    /// The words to search for: what's typed, minus #project and @person tags.
    private var searchWords: [String] {
        text.lowercased().split(separator: " ").map(String.init).filter { !$0.hasPrefix("#") && !$0.hasPrefix("@") }
    }

    private func found(_ task: PlannerTask) -> Bool {
        let words = searchWords
        guard !words.isEmpty else { return true }
        let haystack = (task.title + " " + task.notes + " " + (task.waitingOn ?? "") + " " + task.checklist.map(\.text).joined(separator: " ")).lowercased()
        return words.allSatisfy { haystack.contains($0) }
    }

    var body: some View {
        let base = (model.openTasks + model.waitingTasks).filter { inProject($0) && found($0) }
        let counts = Dictionary(uniqueKeysWithValues: TaskScope.allCases.map { s in (s, base.filter { model.inScope($0, s) }.count) })
        let visible = base.filter { model.inScope($0, scope) }

        Group {
            if mode == .board {
                VStack(spacing: 0) {
                    header(counts: counts).padding(.horizontal, 16).padding(.top, 4)
                    BoardView(projectId: filter.projectId, embedded: true)
                        .id(filter)
                }
                .background(Color.pageBackground)
            } else {
                list(visible: visible, counts: counts)
            }
        }
        .navigationTitle(fixedScope.map { $0 == .all ? "Tasks" : $0.rawValue } ?? "Tasks")
        // Text or links dragged in from another app (Mail, Safari, Notes) become tasks.
        .dropDestination(for: String.self) { items, _ in
            Task { await model.addDropped(items) }
            return !items.isEmpty
        }
        // Room for the floating field, so the last rows can scroll clear of it (the iPhone's
        // dock is kept clear by the tab container).
        .safeAreaInset(edge: .bottom, spacing: 0) { Color.clear.frame(height: dock == nil ? 66 : 0) }
        // Drawn on top of the list (an inset alone let taps fall through to the rows below).
        .overlay(alignment: .bottom) {
            VStack(spacing: 8) {
                if let justBooked { bookedToast(justBooked) }
                if dock == nil {
                    TaskSearchBar(text: $ownText, focused: $searching, matches: visible.count)
                }
            }
        }
        .onChange(of: visible.count, initial: true) { _, count in dock?.matches = count }
        .animation(.planner, value: justBooked)
        .sheet(item: $openTask) { TaskDetailView(task: $0) }
        .sheet(isPresented: $pickingProject) { ProjectPicker(filter: $filter) }
        .sensoryFeedback(.selection, trigger: scope)
        #if os(macOS)
        .toolbar {
            ToolbarItem {
                Button { Task { await model.sync() } } label: { Label("Sync", systemImage: "arrow.triangle.2.circlepath") }
                    .help("Sync now (⌘R)")
            }
            AddToolbar()
        }
        #endif
    }

    private func list(visible: [PlannerTask], counts: [TaskScope: Int]) -> some View {
        let groups = AppModel.TaskGroup.allCases.map { g in (g, visible.filter { model.group(for: $0) == g }) }.filter { !$0.1.isEmpty }
        let done = scope == .all ? model.doneTasks.filter { inProject($0) && found($0) } : []
        let someday = scope == .all || scope == .someday ? model.somedayTasks.filter { inProject($0) && found($0) } : []
        let somedayOpen = showSomeday || !searchWords.isEmpty || scope == .someday
        return List {
            Section {
                header(counts: counts)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .listRowBackground(Color.clear)
            }

            if groups.isEmpty && !(scope == .someday && !someday.isEmpty) {
                Section {
                    Text(model.state == nil ? "Loading…" : !searchWords.isEmpty ? "Nothing matches. Press return to add it as a task." : emptyText)
                        .foregroundStyle(.secondary)
                }
            }

            ForEach(groups, id: \.0) { group, tasks in
                Section {
                    ForEach(tasks) { task in
                        PlanRow(task: task, showProject: filter == .all, onOpen: { openTask = task }) { at in
                            justBooked = Booked(taskId: task.id, title: task.title, at: at)
                        }
                        .transition(.asymmetric(insertion: .opacity, removal: .move(edge: .trailing).combined(with: .opacity)))
                    }
                } header: {
                    HStack {
                        Text(group.rawValue).foregroundStyle(group == .overdue ? Color.red : Color.secondary)
                        Spacer()
                        Text("\(tasks.count)").monospacedDigit().contentTransition(.numericText())
                    }
                    .font(.subheadline.weight(.semibold))
                    .textCase(nil)
                }
            }

            if !someday.isEmpty {
                Section(isExpanded: Binding(get: { somedayOpen }, set: { showSomeday = $0 })) {
                    ForEach(someday) { task in
                        SomedayRow(task: task, showProject: filter == .all, onOpen: { openTask = task })
                    }
                } header: {
                    DisclosureHeader(title: "Someday", count: someday.count, isExpanded: somedayOpen) {
                        showSomeday.toggle()
                    }
                    .font(.subheadline.weight(.semibold))
                }
            }

            if !done.isEmpty {
                Section(isExpanded: Binding(get: { showDone || !searchWords.isEmpty }, set: { showDone = $0 })) {
                    ForEach(done.prefix(50)) { task in
                        TaskRow(task: task, nextBlock: nil, showProject: filter == .all, onOpen: { openTask = task })
                    }
                } header: {
                    Text("Done (\(done.count))").font(.subheadline.weight(.semibold)).textCase(nil)
                }
            }
        }
        .scrollDismissesKeyboard(.immediately)
        .animation(.planner, value: visible.map(\.id))
        .animation(.planner, value: scope)
        .animation(.planner, value: filter)
        .refreshable { await model.sync() }
    }

    private var emptyText: String {
        switch scope {
        case .all: "Nothing open. Type below to add a task; #tag files it under a project."
        case .today: "Nothing due today."
        case .unbooked: "Everything open has time booked."
        case .waiting: "Not waiting on anyone."
        case .someday: "Nothing parked. Swipe a task or use Move to Someday to set it aside."
        }
    }

    private func header(counts: [TaskScope: Int]) -> some View {
        VStack(spacing: 10) {
            if fixedScope == nil { ScopeBar(scope: $pickedScope, counts: counts) }
            HStack(spacing: 8) {
                projectButton
                Spacer(minLength: 4)
                ModeToggle(mode: $mode)
            }
        }
    }

    @ViewBuilder private var projectButton: some View {
        let project: Project? = filter.projectId.flatMap { model.project(id: $0) }
        HStack(spacing: 0) {
            Button { pickingProject = true } label: {
                HStack(spacing: 6) {
                    if let project {
                        Text(project.emoji.isEmpty ? "●" : project.emoji)
                        Text(project.name).fontWeight(.semibold).lineLimit(1)
                    } else if filter == .none {
                        Image(systemName: "tray")
                        Text("No project").fontWeight(.semibold)
                    } else {
                        Image(systemName: "square.grid.2x2")
                        Text("All projects")
                    }
                    Image(systemName: "chevron.down").font(.caption.weight(.bold)).opacity(0.6)
                }
                .padding(.leading, 12)
                .padding(.trailing, filter == .all ? 12 : 6)
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)
            if filter != .all {
                Button { withAnimation(.planner) { filter = .all } } label: {
                    Image(systemName: "xmark.circle.fill").padding(.trailing, 10).padding(.vertical, 8)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Show all projects")
            }
        }
        .font(.subheadline)
        .foregroundStyle(project != nil ? project!.color.color : Color.primary)
        .background((project?.color.color ?? Color.secondary).opacity(project != nil ? 0.16 : 0.1), in: Capsule())
        .overlay(Capsule().strokeBorder((project?.color.color ?? Color.secondary).opacity(0.3), lineWidth: 0.75))
        .accessibilityLabel(project.map { "Project: \($0.name)" } ?? "Choose a project")
    }

    private func bookedToast(_ booked: Booked) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "calendar.badge.checkmark").foregroundStyle(.green)
            VStack(alignment: .leading, spacing: 1) {
                Text(booked.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(booked.at.map { "Booked \(Format.relative($0))" } ?? "Booked the next free time").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button("Undo") {
                justBooked = nil
                if let task = model.task(id: booked.taskId), let block = model.nextBlock(for: task) {
                    Task { await model.removeBlock(block) }
                }
            }
            .font(.subheadline.weight(.semibold))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .glassSurface(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .padding(.horizontal, 16)
        .transition(.move(edge: .bottom).combined(with: .opacity))
        .task(id: booked) {
            try? await Task.sleep(for: .seconds(6))
            if justBooked == booked { justBooked = nil }
        }
    }
}

enum TasksMode: String {
    case list, board
}

enum TaskScope: String, CaseIterable, Identifiable {
    case all = "All", today = "Today", unbooked = "Unbooked", waiting = "Waiting"
    /// Parked tasks. Its own row in the source list; on iPhone they are a group under All.
    case someday = "Someday"
    var id: String { rawValue }

    /// The scopes in the list's own bar.
    static let bar: [TaskScope] = [.all, .today, .unbooked, .waiting]
}

extension TaskFilter {
    var projectId: String? { if case .project(let id) = self { id } else { nil } }
}

/// Four fixed scopes with counts, in one row.
private struct ScopeBar: View {
    @Binding var scope: TaskScope
    let counts: [TaskScope: Int]
    @Namespace private var selection

    var body: some View {
        HStack(spacing: 4) {
            ForEach(TaskScope.bar) { s in
                let on = scope == s
                Button { withAnimation(.planner) { scope = s } } label: {
                    VStack(spacing: 1) {
                        Text("\(counts[s] ?? 0)")
                            .font(.headline.monospacedDigit())
                            .foregroundStyle(s == .today && (counts[s] ?? 0) > 0 && !on ? Color.red : Color.primary)
                            .contentTransition(.numericText())
                        Text(s.rawValue).font(.caption.weight(on ? .semibold : .medium)).foregroundStyle(on ? Color.primary : Color.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background {
                        if on {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(Color.cardBackground)
                                .shadow(color: .black.opacity(0.1), radius: 4, y: 1)
                                .matchedGeometryEffect(id: "scope", in: selection)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(s.rawValue), \(counts[s] ?? 0)")
                .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            }
        }
        .padding(4)
        .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
    }
}

/// List or Board.
private struct ModeToggle: View {
    @Binding var mode: TasksMode

    var body: some View {
        HStack(spacing: 2) {
            button(.list, "list.bullet", "List")
            button(.board, "rectangle.split.3x1", "Board")
        }
        .padding(3)
        .background(Color.secondary.opacity(0.12), in: Capsule())
    }

    private func button(_ m: TasksMode, _ symbol: String, _ label: String) -> some View {
        Button { withAnimation(.planner) { mode = m } } label: {
            Image(systemName: symbol)
                .font(.subheadline.weight(.semibold))
                .frame(width: 38, height: 30)
                .foregroundStyle(mode == m ? Color.primary : Color.secondary)
                .background(mode == m ? Color.cardBackground : Color.clear, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(mode == m ? [.isButton, .isSelected] : .isButton)
    }
}
