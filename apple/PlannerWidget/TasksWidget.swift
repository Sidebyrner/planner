import AppIntents
import PlannerKit
import SwiftUI
import WidgetKit

// Tasks: a checklist you can tick from the Home Screen. Due today and overdue by default; or
// one project, or what you're waiting on, picked when you edit the widget.

enum TaskListChoice: String, AppEnum {
    case today, next, waiting, project

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "List"
    static var caseDisplayRepresentations: [TaskListChoice: DisplayRepresentation] = [
        .today: "Due today",
        .next: "Up next (all open tasks)",
        .waiting: "Waiting on others",
        .project: "One project",
    ]
}

struct TasksWidgetIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Tasks"
    static var description = IntentDescription("Choose which tasks the widget lists.")

    @Parameter(title: "Show", default: .today) var list: TaskListChoice
    @Parameter(title: "Project") var project: ProjectEntity?

    init() {}
    init(list: TaskListChoice, project: ProjectEntity? = nil) {
        self.list = list
        self.project = project
    }

    static var parameterSummary: some ParameterSummary {
        When(\.$list, .equalTo, TaskListChoice.project) {
            Summary("Show \(\.$list): \(\.$project)")
        } otherwise: {
            Summary("Show \(\.$list)")
        }
    }
}

struct TasksEntry: TimelineEntry {
    let date: Date
    var snapshot: WidgetSnapshot?
    var list: TaskListChoice
    var project: ProjectEntity?
}

struct TasksProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> TasksEntry { TasksEntry(date: .now, snapshot: .sample(), list: .today) }

    func snapshot(for configuration: TasksWidgetIntent, in context: Context) async -> TasksEntry {
        let s = context.isPreview ? WidgetSnapshot.sample() : (await WidgetLoader.snapshot() ?? .sample())
        return TasksEntry(date: .now, snapshot: s, list: configuration.list, project: configuration.project)
    }

    func timeline(for configuration: TasksWidgetIntent, in context: Context) async -> Timeline<TasksEntry> {
        let s = await WidgetLoader.snapshot()
        // Due chips and "late" change at midnight and on the hour; nothing else moves on its own.
        let entries = WidgetLoader.entries(s).enumerated().filter { $0.offset == 0 || $0.offset % 2 == 0 }.map {
            TasksEntry(date: $0.element.date, snapshot: s, list: configuration.list, project: configuration.project)
        }
        return Timeline(entries: entries, policy: WidgetLoader.refresh)
    }
}

struct TasksWidgetView: View {
    let entry: TasksEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let s = entry.snapshot {
                TaskListBody(snapshot: s, date: entry.date, list: entry.list, project: entry.project, family: family)
                    .plannerBackground(Color.accentColor, strength: 0.35)
            } else {
                NotConnectedView().plannerBackground()
            }
        }
        .widgetURL(PlannerLink.tasks.url)
    }
}

struct TaskListBody: View {
    var snapshot: WidgetSnapshot
    var date: Date
    var list: TaskListChoice
    var project: ProjectEntity?
    var family: WidgetFamily

    private var items: [WidgetSnapshot.Item] {
        switch list {
        case .today: snapshot.dueToday(at: date)
        case .next: snapshot.open
        case .waiting: snapshot.waiting
        case .project: snapshot.open.filter { $0.projectID == project?.id }
        }
    }

    private var title: String {
        switch list {
        case .today: "Due today"
        case .next: "Up next"
        case .waiting: "Waiting on"
        case .project: project?.name ?? "Project"
        }
    }

    private var symbol: String {
        switch list {
        case .today: "checklist"
        case .next: "list.bullet"
        case .waiting: "person.2.fill"
        case .project: "folder.fill"
        }
    }

    var body: some View {
        let items = items
        let rows = family == .systemLarge ? 7 : 3
        let overdue = items.filter(\.overdue).count
        VStack(alignment: .leading, spacing: family == .systemLarge ? 9 : 7) {
            WidgetHeader(title: title, symbol: symbol) {
                if overdue > 0 && list != .waiting {
                    Text("\(overdue) late").foregroundStyle(Color.overdue)
                } else if !items.isEmpty {
                    Text("\(items.count)")
                }
            }
            if items.isEmpty {
                WidgetEmpty(
                    symbol: list == .waiting ? "hands.clap.fill" : "checkmark.circle.fill",
                    title: list == .waiting ? "Not waiting on anyone" : "All clear",
                    detail: list == .today ? emptyDetail : nil
                )
            } else {
                ForEach(items.prefix(rows)) { item in
                    if list == .waiting {
                        WaitingRow(item: item, date: date)
                    } else {
                        WidgetTaskRow(item: item, date: date, compact: family != .systemLarge, showProject: list != .project)
                    }
                }
                if list == .today, family == .systemLarge, items.count < rows - 1 {
                    let later = snapshot.open.filter { o in !items.contains { $0.id == o.id } }.prefix(rows - items.count - 1)
                    if !later.isEmpty {
                        Text("LATER")
                            .font(.w(.caption2, .heavy)).tracking(0.5).foregroundStyle(.secondary)
                            .padding(.top, 2)
                        ForEach(Array(later)) { item in
                            WidgetTaskRow(item: item, date: date, compact: true)
                        }
                    }
                }
                Spacer(minLength: 0)
                if items.count > rows {
                    Text("+\(items.count - rows) more")
                        .font(.w(.caption2, .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.leading, 30)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var emptyDetail: String? {
        let next = snapshot.open.first { $0.due != nil }
        return next?.due.map { "Next due \(Format.relative($0))" } ?? (snapshot.open.isEmpty ? nil : "\(snapshot.open.count) open, none due")
    }
}

/// A tickable task: the round tick, title, project and due chip. Tapping the title opens it.
struct WidgetTaskRow: View {
    var item: WidgetSnapshot.Item
    var date: Date
    var compact = false
    var showProject = true

    var body: some View {
        HStack(spacing: 10) {
            TaskTick(taskID: item.id, color: item.color, size: compact ? 19 : 21)
            WidgetLink(destination: PlannerLink.task(item.id).url) {
                HStack(spacing: 6) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 4) {
                            if item.priority >= 3 {
                                Image(systemName: "exclamationmark").font(.system(size: 10, weight: .heavy)).foregroundStyle(Color.overdue)
                            }
                            if item.fromEmail {
                                Image(systemName: "envelope.fill").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
                            }
                            Text(item.title)
                                .font(.w(.subheadline, .medium))
                                .lineLimit(1)
                        }
                        if !compact, let line = subtitle {
                            Text(line).font(.w(.caption2)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    DueChip(item: item, now: date)
                }
            }
        }
    }

    private var subtitle: String? {
        let parts = [showProject ? item.projectName : nil, item.steps.map { "\($0) steps" }, item.estimate > 0 && item.due != nil ? Format.duration(item.estimate) : nil].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// Someone you're waiting on: who, what, and whether they replied or it's time to chase.
struct WaitingRow: View {
    var item: WidgetSnapshot.Item
    var date: Date

    var body: some View {
        WidgetLink(destination: PlannerLink.task(item.id).url) {
            HStack(spacing: 10) {
                WidgetAvatar(name: item.waitingOn ?? "?", color: item.color)
                VStack(alignment: .leading, spacing: 0) {
                    Text(item.waitingOn ?? "Someone").font(.w(.subheadline, .semibold)).lineLimit(1)
                    Text(item.title).font(.w(.caption)).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 4)
                if item.replied {
                    WidgetChip(text: "Replied", color: .green)
                } else if let follow = item.followUpAt {
                    WidgetChip(text: follow <= date ? "Chase" : Self.short(follow, now: date), color: follow <= date ? .orange : .secondary)
                }
            }
        }
    }
}

extension WaitingRow {
    /// "4 PM", "Tmrw", "Fri", "Dec 3".
    static func short(_ date: Date, now: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return Format.shortClock(date) }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) { return "Tmrw" }
        if date.timeIntervalSince(now) < 6 * 86400 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

struct WidgetChip: View {
    var text: String
    var color: Color

    var body: some View {
        Text(text)
            .font(.w(.caption2, .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(color.opacity(0.13)))
            .lineLimit(1)
    }
}

/// Initials in a tinted circle.
struct WidgetAvatar: View {
    var name: String
    var color: ProjectColor?
    var size: CGFloat = 26

    var body: some View {
        let initials = name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased()
        Text(initials.isEmpty ? "?" : initials)
            .font(.system(size: size * 0.4, weight: .bold, design: .rounded))
            .foregroundStyle(projectTint(color))
            .frame(width: size, height: size)
            .background(Circle().fill(projectTint(color).opacity(0.16)))
            .widgetAccentable()
    }
}

struct TasksWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "PlannerTasks", intent: TasksWidgetIntent.self, provider: TasksProvider()) { entry in
            FamilyReader { TasksWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Tasks")
        .description("Tick tasks off from the Home Screen: due today, a project, or who you're waiting on.")
        .supportedFamilies([.systemMedium, .systemLarge])
    }
}
