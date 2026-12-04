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

/// A month at a glance. On iPhone: a grid with a dot per event, and the picked day's events listed
/// under it (tap the picked day again, or Open Day, for its timeline). On wider screens each day
/// lists its first few events and a tap opens the day.
struct MonthGrid: View {
    @Environment(AppModel.self) private var model
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let month: Date
    let calendar: Calendar
    var onPickDay: (Date) -> Void
    var onTapEvent: (CalEvent) -> Void = { _ in }
    var onMark: (CalEvent, BlockOutcome?, Bool) -> Void = { _, _, _ in }
    /// +1 for the next month, -1 for the previous.
    var onMoveMonth: (Int) -> Void = { _ in }
    var onNewEvent: (Date) -> Void = { _ in }
    @State private var selected: Date?

    private var compact: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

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

    /// Events by the start of each day they touch, from `start` up to `end`: one pass over the
    /// events instead of one per day. All-day first, then by start time.
    static func byDay(_ events: [CalEvent], from start: Date, to end: Date, calendar: Calendar) -> [Date: [CalEvent]] {
        var days: [Date: [CalEvent]] = [:]
        for event in events where event.startAt < end && event.endAt > start {
            var day = calendar.startOfDay(for: max(event.startAt, start))
            let last = min(event.endAt, end)
            while day < last {
                days[day, default: []].append(event)
                guard let next = calendar.date(byAdding: .day, value: 1, to: day) else { break }
                day = next
            }
        }
        return days.mapValues { $0.sorted { ($0.allDay ? 0 : 1, $0.startAt) < ($1.allDay ? 0 : 1, $1.startAt) } }
    }

    /// The day whose events are listed: the one tapped, else today in this month, else the 1st.
    private var shownDay: Date {
        if let selected { return selected }
        if calendar.isDate(Date(), equalTo: month, toGranularity: .month) { return calendar.startOfDay(for: Date()) }
        return calendar.dateInterval(of: .month, for: month)?.start ?? calendar.startOfDay(for: month)
    }

    var body: some View {
        let weeks = weeks
        let first = weeks.first?.first ?? month
        let end = weeks.last?.last.flatMap { calendar.date(byAdding: .day, value: 1, to: $0) } ?? month
        let byDay = Self.byDay(model.state?.events ?? [], from: first, to: end, calendar: calendar)
        if compact {
            compactBody(weeks, byDay)
        } else {
            fullBody(weeks, byDay)
        }
    }

    // MARK: iPhone

    private func compactBody(_ weeks: [[Date]], _ byDay: [Date: [CalEvent]]) -> some View {
        let day = shownDay
        return VStack(spacing: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(weeks.first ?? [], id: \.self) { d in
                        Text(d.formatted(.dateTime.weekday(.narrow)))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                    }
                }
                .padding(.vertical, 6)
                ForEach(weeks, id: \.self) { week in
                    HStack(spacing: 0) {
                        ForEach(week, id: \.self) { d in dotCell(d, events: byDay[d] ?? [], selected: calendar.isDate(d, inSameDayAs: day)) }
                    }
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 6)
            // Seven columns don't have room for accessibility sizes (dates turned into "…"),
            // so the grid stops growing here, like the system calendar's; the list below still does.
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .contentShape(Rectangle())
            // Sideways for the next or previous month. The grid doesn't scroll, so this can't
            // get in the way of a scroll.
            .gesture(
                DragGesture(minimumDistance: 30).onEnded { value in
                    let dx = value.translation.width
                    guard abs(dx) > 60, abs(dx) > abs(value.translation.height) else { return }
                    onMoveMonth(dx < 0 ? 1 : -1)
                }
            )
            Divider()
            dayList(day, events: byDay[day] ?? [])
        }
        .onChange(of: month) { selected = nil }
        .sensoryFeedback(.selection, trigger: selected)
    }

    private func dotCell(_ day: Date, events: [CalEvent], selected: Bool) -> some View {
        let inMonth = calendar.isDate(day, equalTo: month, toGranularity: .month)
        let today = calendar.isDateInToday(day)
        return Button {
            if selected { onPickDay(day) } else { self.selected = day }
        } label: {
            VStack(spacing: 4) {
                Text(day.formatted(.dateTime.day()))
                    .font(.callout.weight(today || selected ? .semibold : .regular))
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .foregroundStyle(today ? Color.white : selected ? Color.accentColor : inMonth ? Color.primary : Color.secondary.opacity(0.6))
                    .frame(width: 34, height: 34)
                    .background {
                        if today {
                            Circle().fill(Color.accentColor)
                        } else if selected {
                            Circle().fill(Color.accentColor.opacity(0.15))
                        }
                    }
                    .overlay {
                        if today && selected { Circle().strokeBorder(Color.accentColor.opacity(0.35), lineWidth: 3).padding(-4) }
                    }
                HStack(spacing: 3) {
                    ForEach(events.prefix(3)) { e in
                        Circle().fill(tint(e)).frame(width: 5, height: 5)
                    }
                }
                .frame(height: 5)
                .opacity(inMonth ? 1 : 0.5)
            }
            .frame(maxWidth: .infinity, minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label(day, events: events))
        .accessibilityHint(selected ? "Opens the day" : "Shows its events below")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func dayList(_ day: Date, events: [CalEvent]) -> some View {
        List {
            Section {
                if events.isEmpty {
                    HStack {
                        Text("Nothing on this day").foregroundStyle(.secondary)
                        Spacer()
                        Button("New Event") { onNewEvent(day) }
                    }
                } else {
                    ForEach(events) { EventRow(event: $0, onTap: onTapEvent, onMark: onMark) }
                }
            } header: {
                HStack {
                    Text(day.formatted(.dateTime.weekday(.wide).month(.abbreviated).day()))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                    Spacer()
                    Button { onPickDay(day) } label: {
                        HStack(spacing: 2) {
                            Text("Open Day")
                            Image(systemName: "chevron.right").font(.caption.weight(.bold))
                        }
                        .font(.subheadline.weight(.semibold))
                    }
                    .accessibilityHint("Shows the day's timeline")
                }
                .textCase(nil)
            }
        }
        .listStyle(.plain)
        .clearOfDock()
        .animation(.planner, value: day)
    }

    // MARK: Mac and iPad

    private func fullBody(_ weeks: [[Date]], _ byDay: [Date: [CalEvent]]) -> some View {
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
                            cell(day, events: byDay[day] ?? [])
                            if day != week.last { Divider() }
                        }
                    }
                    Divider()
                }
            }
        }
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
        .accessibilityLabel(label(day, events: events))
    }

    private func label(_ day: Date, events: [CalEvent]) -> String {
        "\(day.formatted(.dateTime.weekday(.wide).day().month(.wide))), \(events.isEmpty ? "nothing" : "\(events.count) \(events.count == 1 ? "item" : "items")")"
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
                        ForEach(section.events) { EventRow(event: $0, onTap: onTapEvent, onMark: onMark) }
                    } header: {
                        Text(header(section.day))
                    }
                }
            }
            .clearOfDock()
        }
    }

    private func header(_ day: Date) -> String {
        if calendar.isDateInToday(day) { return "Today" }
        if calendar.isDateInTomorrow(day) { return "Tomorrow" }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }
}

/// One event or task block in a list: the Agenda, and a day under the month. Tick a task block
/// to mark it done; tap the row to open it.
struct EventRow: View {
    @Environment(AppModel.self) private var model
    let event: CalEvent
    var onTap: (CalEvent) -> Void
    var onMark: (CalEvent, BlockOutcome?, Bool) -> Void

    var body: some View {
        let e = event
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
        .onTapGesture { onTap(e) }
    }
}

extension View {
    /// Keeps a calendar scroll view's last rows reachable above the iPhone's add dock and tab
    /// bar. The tab's bottom inset doesn't reach the calendar's scroll views, so without this the
    /// end of the day and the last events sat under the dock.
    func clearOfDock() -> some View { modifier(ClearOfDock()) }
}

private struct ClearOfDock: ViewModifier {
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif

    func body(content: Content) -> some View {
        #if os(iOS)
        content.contentMargins(.bottom, sizeClass == .compact ? ContentView.tabBarRoom : 0, for: .scrollContent)
        #else
        content
        #endif
    }
}
