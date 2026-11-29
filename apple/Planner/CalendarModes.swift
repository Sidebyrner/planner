import PlannerKit
import SwiftUI

/// How the calendar shows time. The iPhone has no week grid (seven columns don't fit).
enum CalendarMode: String, CaseIterable, Identifiable {
    case day, week, month, agenda

    var id: String { rawValue }
    var title: String { rawValue.capitalized }
    var symbol: String {
        switch self {
        case .day: "calendar.day.timeline.left"
        case .week: "calendar"
        case .month: "calendar.badge.clock"
        case .agenda: "list.bullet.rectangle"
        }
    }
}

// MARK: - Month

/// A month at a glance: each day lists its first few events and blocks. Pick a day to open it.
struct MonthGrid: View {
    @Environment(AppModel.self) private var model
    let month: Date
    let calendar: Calendar
    var onPickDay: (Date) -> Void

    private var weeks: [[Date]] {
        guard let interval = calendar.dateInterval(of: .month, for: month),
              let first = calendar.dateInterval(of: .weekOfYear, for: interval.start)?.start
        else { return [] }
        var weeks: [[Date]] = []
        var day = first
        while day < interval.end {
            weeks.append((0..<7).compactMap { calendar.date(byAdding: .day, value: $0, to: day) })
            day = calendar.date(byAdding: .day, value: 7, to: day) ?? interval.end
        }
        return weeks
    }

    var body: some View {
        let events = model.state?.events ?? []
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(weeks.first ?? [], id: \.self) { day in
                    Text(day.formatted(.dateTime.weekday(.abbreviated)))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(.vertical, 6)
            Divider()
            VStack(spacing: 0) {
                ForEach(weeks, id: \.self) { week in
                    HStack(spacing: 0) {
                        ForEach(week, id: \.self) { day in
                            cell(day, events: on(day, events))
                            if day != week.last { Divider() }
                        }
                    }
                    Divider()
                }
            }
        }
    }

    private func on(_ day: Date, _ events: [CalEvent]) -> [CalEvent] {
        let end = calendar.date(byAdding: .day, value: 1, to: day) ?? day
        return events
            .filter { $0.startAt < end && $0.endAt > day }
            .sorted { ($0.allDay ? 0 : 1, $0.startAt) < ($1.allDay ? 0 : 1, $1.startAt) }
    }

    private func cell(_ day: Date, events: [CalEvent]) -> some View {
        let inMonth = calendar.isDate(day, equalTo: month, toGranularity: .month)
        let today = calendar.isDateInToday(day)
        return Button { onPickDay(day) } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(day.formatted(.dateTime.day()))
                    .font(.callout.weight(today ? .bold : .regular))
                    .foregroundStyle(today ? Color.white : inMonth ? .primary : .secondary)
                    .frame(minWidth: 24, minHeight: 24)
                    .background(today ? Color.accentColor : .clear, in: Circle())
                ForEach(events.prefix(3)) { e in
                    HStack(spacing: 3) {
                        Circle().fill(tint(e)).frame(width: 6, height: 6)
                        Text(e.title)
                            .font(.caption2)
                            .strikethrough(e.outcome == .done)
                            .lineLimit(1)
                    }
                    .foregroundStyle(e.outcome == .done ? .secondary : .primary)
                }
                if events.count > 3 {
                    Text("+\(events.count - 3) more").font(.caption2).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(4)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .opacity(inMonth ? 1 : 0.55)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(day.formatted(.dateTime.weekday(.wide).day().month(.wide))), \(events.isEmpty ? "nothing" : "\(events.count) \(events.count == 1 ? "item" : "items")")")
    }

    private func tint(_ e: CalEvent) -> Color {
        let project = model.projectFor(e)
        return e.isTaskBlock ? project.tint : project?.color.color ?? (e.source == .device ? .gray : .purple)
    }
}

// MARK: - Agenda

/// What's coming, day by day: events and task blocks as a list you can tick off.
struct AgendaList: View {
    @Environment(AppModel.self) private var model
    let start: Date
    let days: Int
    let calendar: Calendar
    var onTapEvent: (CalEvent) -> Void
    var onMark: (CalEvent, BlockOutcome?, Bool) -> Void

    private var sections: [(day: Date, events: [CalEvent])] {
        let events = model.state?.events ?? []
        return (0..<days).compactMap { offset in
            guard let day = calendar.date(byAdding: .day, value: offset, to: start),
                  let end = calendar.date(byAdding: .day, value: 1, to: day) else { return nil }
            let items = events
                .filter { $0.startAt < end && $0.endAt > day }
                .sorted { ($0.allDay ? 0 : 1, $0.startAt) < ($1.allDay ? 0 : 1, $1.startAt) }
            return items.isEmpty ? nil : (day, items)
        }
    }

    var body: some View {
        let sections = sections
        if sections.isEmpty {
            ContentUnavailableView(
                "Nothing on the calendar",
                systemImage: "calendar",
                description: Text("No events or task blocks in the next \(days) days. Plan your tasks to book time for them.")
            )
        } else {
            List {
                ForEach(sections, id: \.day) { section in
                    Section {
                        ForEach(section.events) { row($0) }
                    } header: {
                        Text(header(section.day))
                    }
                }
            }
        }
    }

    private func header(_ day: Date) -> String {
        if calendar.isDateInToday(day) { return "Today" }
        if calendar.isDateInTomorrow(day) { return "Tomorrow" }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }

    private func row(_ e: CalEvent) -> some View {
        let project = model.projectFor(e)
        let checkable = e.isTaskBlock && e.source == .local
        return HStack(spacing: 10) {
            if checkable {
                Button { onMark(e, e.outcome == .done ? nil : .done, true) } label: {
                    Image(systemName: e.outcome == .done ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .foregroundStyle(e.outcome == .done ? Color.green : project.tint)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(e.outcome == .done ? "Mark \(e.title) not done" : "Mark \(e.title) done")
            } else {
                RoundedRectangle(cornerRadius: 2)
                    .fill(project?.color.color ?? (e.source == .device ? .gray : .purple))
                    .frame(width: 4, height: 30)
                    .padding(.horizontal, 7)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(e.title)
                    .strikethrough(e.outcome == .done)
                    .foregroundStyle(e.outcome == .done ? .secondary : .primary)
                Text([
                    e.allDay ? "All day" : "\(Format.time(e.startAt))–\(Format.time(e.endAt))",
                    e.isBatch ? "Quick block" : e.isTaskBlock ? project?.label : nil,
                    e.outcome == .missed ? "Missed" : nil,
                ].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(e.outcome == .missed ? .orange : .secondary)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { onTapEvent(e) }
    }
}
