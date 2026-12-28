import PlannerKit
import SwiftUI

/// A row of the source list on Mac and iPad.
enum SidebarItem: Hashable {
    case today, inbox
    case tasks(TaskScope)
    /// Every project as a tile.
    case projects
    case project(String)
    /// Tasks with no project.
    case unfiled
    case routines
    /// The year plan. The Mac only.
    case year

    /// Where a tab or a ⌘-number lands.
    init(_ place: Router.Place) {
        switch place {
        case .today, .calendar: self = .today
        case .inbox: self = .inbox
        case .tasks: self = .tasks(.all)
        case .projects: self = .projects
        }
    }

    /// The iPhone tab this row belongs to; nil where there is none (Routines is a sheet there, the year isn't).
    var place: Router.Place? {
        switch self {
        case .today: .today
        case .inbox: .inbox
        case .tasks: .tasks
        case .projects, .project, .unfiled: .projects
        case .routines, .year: nil
        }
    }
}

/// The Mac and iPad sidebar: the app's areas, each task list and every project, one click away.
struct SourceList: View {
    @Environment(Router.self) private var router
    @Environment(AppModel.self) private var model

    var body: some View {
        let open = model.openTasks + model.waitingTasks
        let unfiled = model.summary(for: nil)
        List(selection: Binding<SidebarItem?>(get: { router.selection }, set: { if let item = $0 { router.selection = item } })) {
            Section {
                row(.today, "Today", "sun.max")
                row(.inbox, "Inbox", "tray", count: model.inboxUnread)
                #if os(macOS)
                // Older servers can't plan a year; there the row stays away.
                if model.state?.hasYear == true { row(.year, "Year", "map") }
                #endif
            }
            Section("Tasks") {
                row(.tasks(.all), "All Tasks", "checklist", count: open.count)
                row(.tasks(.unbooked), "Unbooked", "calendar.badge.plus", count: open.filter { model.inScope($0, .unbooked) }.count)
                row(.tasks(.waiting), "Waiting", "hourglass", count: open.filter { model.inScope($0, .waiting) }.count)
                row(.tasks(.someday), "Someday", "moon.zzz", count: model.somedayTasks.count)
            }
            Section("Projects") {
                row(.projects, "All Projects", "square.grid.2x2")
                ForEach(model.projectsByAttention, id: \.project.id) { item in
                    Label {
                        Text(item.project.name)
                    } icon: {
                        if item.project.emoji.isEmpty {
                            Image(systemName: "circle.fill").foregroundStyle(item.project.color.color)
                        } else {
                            Text(item.project.emoji)
                        }
                    }
                    .badge(item.summary.open)
                    .tag(SidebarItem.project(item.project.id))
                    .dropDestination(for: String.self) { items, _ in move(items, to: item.project.id) }
                }
                if unfiled.open + unfiled.waiting.count > 0 {
                    row(.unfiled, "No Project", "tray.full", count: unfiled.open)
                        .dropDestination(for: String.self) { items, _ in move(items, to: nil) }
                }
            }
            Section {
                row(.routines, "Routines", "list.bullet.rectangle.portrait")
            }
        }
        .listStyle(.sidebar)
        .modifier(BottomStatus(status: syncStatus))
        .navigationTitle("Planner")
        #if os(iOS)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { SettingsButton() }
        }
        #endif
    }

    private func row(_ item: SidebarItem, _ title: String, _ symbol: String, count: Int = 0) -> some View {
        Label(title, systemImage: symbol)
            .badge(count)
            .tag(item)
    }

    /// Task rows dragged onto a project move to it. Other text is refused, so it can't land here by mistake.
    private func move(_ items: [String], to projectId: String?) -> Bool {
        guard !AppModel.taskIds(in: items).isEmpty else { return false }
        Task { await model.moveDropped(items, toProject: projectId) }
        return true
    }

    /// Whether syncing is healthy. A status, not a control, so nothing is lost when the window's
    /// bottom edge is off screen.
    private var syncStatus: some View {
        let ok = model.syncError == nil
        return Label(ok ? "Synced" : "Not synced", systemImage: ok ? "checkmark.circle" : "exclamationmark.triangle")
            .font(.caption)
            .foregroundStyle(ok ? Color.secondary : Color.orange)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .help(model.syncError ?? "Everything is saved to your Planner server.")
    }
}

/// Beside the source list: what it selects, with the calendar next to it so anything can be
/// dragged onto a day. The calendar can be hidden for more room.
struct Workspace: View {
    @Environment(Router.self) private var router
    @Environment(AppModel.self) private var model
    @AppStorage(Workspace.calendarKey) private var showCalendar = true

    static let calendarKey = "workspace.calendar"

    /// The year needs the width, so the calendar steps aside while it's open.
    private var calendarShown: Bool { showCalendar && router.selection != .year }

    var body: some View {
        #if os(macOS)
        HSplitView {
            content
                .frame(minWidth: 340, idealWidth: 460, maxWidth: calendarShown ? 700 : .infinity, maxHeight: .infinity)
            if calendarShown {
                CalendarView(paneTitle: true)
                    .frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .syncBanner()
        #else
        HStack(spacing: 0) {
            content
                .frame(maxWidth: calendarShown ? 420 : .infinity)
            if calendarShown {
                Divider()
                NavigationStack {
                    CalendarView(paneTitle: true)
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button { router.open(.addTray) } label: { Label("Add", systemImage: "plus") }
                            }
                        }
                }
            }
        }
        .syncBanner()
        #endif
    }

    /// One stack per selection, so a page opened from a list (a conversation) closes when the
    /// selection moves on.
    private var content: some View {
        NavigationStack {
            screen
                .toolbar {
                    if router.selection != .year {
                        ToolbarItem {
                            Button { withAnimation(.planner) { showCalendar.toggle() } } label: {
                                Label(showCalendar ? "Hide Calendar" : "Show Calendar", systemImage: "calendar")
                            }
                            .help(showCalendar ? "Hide the calendar (⌥⌘K)" : "Show the calendar (⌥⌘K)")
                        }
                    }
                }
        }
        .id(router.selection)
    }

    @ViewBuilder private var screen: some View {
        switch router.selection {
        case .today: TodayView()
        case .inbox: InboxView()
        case .tasks(let scope): TaskListView(fixedScope: scope)
        case .projects: projects
        case .project(let id):
            // A project deleted while its page is open falls back to the tiles.
            if model.state == nil || model.project(id: id) != nil { ProjectDetailView(projectId: id) } else { projects }
        case .unfiled: ProjectDetailView(projectId: nil)
        case .routines: RoutinesView()
        case .year:
            #if os(macOS)
            YearView()
            #else
            TodayView()
            #endif
        }
    }

    private var projects: some View {
        ProjectsHomeView(onOpen: { id in
            router.selection = id == ProjectsHomeView.unfiledID ? .unfiled : .project(id)
        })
    }
}

/// Keeps a line of status readable at the bottom of a list while the rows scroll under it.
private struct BottomStatus<Status: View>: ViewModifier {
    let status: Status

    func body(content: Content) -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            content.safeAreaBar(edge: .bottom, spacing: 0) { status }
        } else {
            content.safeAreaInset(edge: .bottom, spacing: 0) { status.background(.bar) }
        }
    }
}
