import PlannerKit
import SwiftUI
import UniformTypeIdentifiers

/// Day, week (Mac and iPad), month and agenda views. Proposed blocks are dashed;
/// everything Planner owns is coloured by project. Tick a task block to mark it done (and finish
/// its task); right-click or long-press it for Missed and the rest. On the Mac, drag a Planner block to move it.
struct CalendarView: View {
    /// Shows the date as a heading in the pane instead of as the window's title. For the Mac
    /// workspace, where the window is titled by what's beside the calendar.
    var paneTitle = false
    @Environment(Router.self) private var router
    @Environment(AppModel.self) private var model
    @State private var anchor = Date()
    @State private var selectedProposal: ProposedBlock?
    @State private var selectedEvent: CalEvent?
    /// The Plan sheet: nil when closed, else whether it offers the range picker.
    @State private var planSheet: PlanSheetMode?
    @AppStorage("calendarMode") private var storedMode: CalendarMode = Self.defaultMode
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    private static let defaultMode = CalendarMode.day
    /// Seven columns only fit a regular width (iPad, not iPhone).
    private var modes: [CalendarMode] { sizeClass == .regular ? CalendarMode.allCases : [.day, .month, .agenda] }
    #else
    private static let defaultMode = CalendarMode.week
    private var modes: [CalendarMode] { CalendarMode.allCases }
    #endif

    private var mode: CalendarMode { modes.contains(storedMode) ? storedMode : .day }
    private var dayCount: Int { mode == .week ? 7 : 1 }
    /// How many days the agenda lists.
    private let agendaDays = 14

    private var calendar: Calendar {
        var calendar = Calendar.current
        calendar.firstWeekday = 2 // Monday, matching the server's ISO weekdays
        return calendar
    }

    private var days: [Date] {
        let start = dayCount == 7
            ? calendar.dateInterval(of: .weekOfYear, for: anchor)?.start ?? calendar.startOfDay(for: anchor)
            : calendar.startOfDay(for: anchor)
        return (0..<dayCount).compactMap { calendar.date(byAdding: .day, value: $0, to: start) }
    }

    private var title: String {
        if mode == .month { return anchor.formatted(.dateTime.month(.wide).year()) }
        if mode == .agenda { return "From \(calendar.startOfDay(for: anchor).formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated)))" }
        guard let first = days.first, let last = days.last else { return "Calendar" }
        if dayCount == 1 { return first.formatted(.dateTime.weekday(.wide).day().month(.wide)) }
        return "\(first.formatted(.dateTime.day().month(.abbreviated))) – \(last.formatted(.dateTime.day().month(.abbreviated).year()))"
    }

    private var scrollHour: Int {
        let start = model.state?.settings.workStart.split(separator: ":").first.flatMap { Int($0) } ?? 8
        return max(0, start - 1)
    }

    var body: some View {
        VStack(spacing: 0) {
            if paneTitle {
                Text(title)
                    .font(.title3.weight(.semibold))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .accessibilityAddTraits(.isHeader)
            }
            if let proposal = model.proposal, planSheet == nil {
                ProposalBar(proposal: proposal, onReview: { planSheet = .review })
            }
            switch mode {
            case .month:
                MonthGrid(
                    month: anchor, calendar: calendar,
                    onPickDay: { day in
                        anchor = day
                        storedMode = .day
                    },
                    onTapEvent: { selectedEvent = $0 },
                    onMark: { event, outcome, finish in Task { await model.mark(event, outcome, finish: finish) } },
                    onMoveMonth: { direction in withAnimation(.snappy) { move(direction) } },
                    onNewEvent: { day in
                        router.open(.newEvent(start: calendar.date(byAdding: .hour, value: scrollHour + 1, to: day), minutes: 60))
                    }
                )
            case .agenda:
                AgendaList(
                    start: calendar.startOfDay(for: anchor), days: agendaDays, calendar: calendar,
                    onTapEvent: { selectedEvent = $0 },
                    onMark: { event, outcome, finish in Task { await model.mark(event, outcome, finish: finish) } }
                )
            case .day, .week:
            if mode == .day && dayIsEmpty {
                Label("Nothing booked. \(Self.createHint)", systemImage: "calendar.badge.plus")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity)
                    .background(.bar)
            }
            ScheduleGrid(
                days: days,
                events: model.state?.events ?? [],
                proposed: model.proposal?.blocks ?? [],
                scrollToHour: scrollHour,
                project: { model.project(id: $0) },
                eventProject: { model.projectFor($0) },
                onTapProposed: { selectedProposal = $0 },
                onTapEvent: { selectedEvent = $0 },
                onMark: { event, outcome, finish in Task { await model.mark(event, outcome, finish: finish) } },
                // The Now versions move the block on screen in the same frame as the drop.
                onMove: { event, start in model.moveNow(event, to: start) },
                onResize: { event, end in model.setEndNow(event, end) },
                onCreate: { start, minutes in router.open(.newEvent(start: start, minutes: minutes)) },
                onDropText: { items, start in Task { await model.addDropped(items, at: start) } }
            )
            .daySwipe { direction in withAnimation(.snappy) { move(direction) } }
            }
        }
        .modifier(TitleUnlessInPane(title: title, inPane: paneTitle))
        .toolbar {
            ToolbarItem {
                Picker("View", selection: $storedMode) {
                    ForEach(modes) { Label($0.title, systemImage: $0.symbol).tag($0) }
                }
                #if os(macOS)
                .pickerStyle(.segmented)
                .labelStyle(.titleOnly)
                #else
                .pickerStyle(.menu)
                #endif
                .help("Day, week, month or agenda")
            }
            ToolbarItemGroup {
                Button { move(-1) } label: { Label("Previous", systemImage: "chevron.left") }
                    .keyboardShortcut(.leftArrow, modifiers: .command)
                Button("Today") { anchor = Date() }
                    .keyboardShortcut("t")
                Button { move(1) } label: { Label("Next", systemImage: "chevron.right") }
                    .keyboardShortcut(.rightArrow, modifiers: .command)
                Button {
                    planSheet = .plan
                } label: {
                    Label("Plan", systemImage: "wand.and.stars")
                }
                .keyboardShortcut("p", modifiers: [.command, .shift])
                .help("Plan time for your tasks over the next few days")
                #if os(iOS)
                Button { router.open(.newEvent()) } label: { Label("New Event", systemImage: "calendar.badge.plus") }
                Button { router.open(.blockTime()) } label: { Label("Block Time", systemImage: "clock.badge") }
                #endif
            }
        }
        .confirmationDialog(
            selectedProposal.map { "\($0.title), \(Format.dayTime($0.startAt))–\(Format.time($0.endAt))" } ?? "",
            isPresented: Binding(get: { selectedProposal != nil }, set: { if !$0 { selectedProposal = nil } }),
            titleVisibility: .visible,
            presenting: selectedProposal
        ) { block in
            Button("Book") { Task { await model.book([block]) } }
            Button("Skip") { model.discard(block) }
        } message: { block in
            let names = (block.taskIds ?? []).compactMap { model.task(id: $0)?.title }
            let notes = [
                names.isEmpty ? nil : names.joined(separator: ", "),
                block.late ? "This block ends after the task is due." : nil,
                block.outsideWindow == true ? "The project's own hours were full, so this uses working hours." : nil,
            ].compactMap { $0 }
            if !notes.isEmpty { Text(notes.joined(separator: "\n")) }
        }
        .sheet(item: $selectedEvent) { event in
            EventDetailView(event: event)
        }
        .sheet(item: $planSheet) { mode in
            PlanSheet(choosesRange: mode == .plan)
        }
    }

    enum PlanSheetMode: String, Identifiable {
        /// From the Plan button: choose a range, then plan it.
        case plan
        /// Look over a proposal already on the calendar (from the bar).
        case review
        var id: String { rawValue }
    }

    #if os(macOS)
    private static let createHint = "Drag on the grid to add an event, or Plan to book your tasks."
    #else
    private static let createHint = "Press and hold on the grid to add an event, or Plan to book your tasks."
    #endif

    private var dayIsEmpty: Bool {
        guard let day = days.first, let end = calendar.date(byAdding: .day, value: 1, to: day) else { return false }
        return !(model.state?.events ?? []).contains { $0.startAt < end && $0.endAt > day }
            && !(model.proposal?.blocks ?? []).contains { $0.startAt < end && $0.endAt > day }
    }

    private func move(_ direction: Int) {
        switch mode {
        case .month: anchor = calendar.date(byAdding: .month, value: direction, to: anchor) ?? anchor
        case .agenda: anchor = calendar.date(byAdding: .day, value: direction * agendaDays, to: anchor) ?? anchor
        case .day, .week: anchor = calendar.date(byAdding: .day, value: direction * dayCount, to: anchor) ?? anchor
        }
    }
}

struct ProposalBar: View {
    @Environment(AppModel.self) private var model
    let proposal: ScheduleProposal
    var onReview: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(proposal.blocks.count) proposed \(proposal.blocks.count == 1 ? "block" : "blocks")")
                    .font(.headline)
                Text(proposal.release?.isEmpty == false
                    ? "Moves \(proposal.release!.count) booked \(proposal.release!.count == 1 ? "block" : "blocks") to make room."
                    : "Nothing is booked yet. Tap a dashed block, or review them all.")
                    .font(.caption)
                    .foregroundStyle(proposal.release?.isEmpty == false ? .orange : .secondary)
                    .lineLimit(2)
            }
            Spacer()
            Button("Clear") { model.discardProposal() }
                .help("Remove the suggestions. Your tasks stay as they are.")
            Button("Review", action: onReview)
                .buttonStyle(.borderedProminent)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }
}

/// Details for any event: what it is, its project, the tasks in a Quick block, and what you can do with it.
struct EventDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let event: CalEvent
    @State private var openTask: PlannerTask?
    @State private var askDelete = false
    @State private var removing = false

    var body: some View {
        let project = model.project(id: event.projectId)
        let tasks = model.tasks(for: event)
        NavigationStack {
            Form {
                Section {
                    LabeledContent("When", value: event.allDay ? Format.relative(event.startAt) : "\(Format.dayTime(event.startAt))–\(Format.time(event.endAt))")
                    if let project { LabeledContent("Project") { ProjectChip(project: project) } }
                    LabeledContent("From", value: source)
                }
                if !tasks.isEmpty {
                    Section(event.isBatch ? "Tasks in this block" : "Task") {
                        ForEach(tasks) { task in
                            TaskRow(task: task, nextBlock: nil, showProject: false, onOpen: { openTask = task })
                        }
                    }
                }
                if event.isTaskBlock && event.source == .local {
                    BlockOutcomeSection(event: model.event(id: event.id) ?? event)
                }
                if !event.isTaskBlock && !event.allDay && !event.ignored {
                    ShowAsFreeSection(event: model.event(id: event.id) ?? event)
                }
                if !event.notes.isEmpty {
                    Section("Notes") { Text(event.notes) }
                }
                Section {
                    Button(event.isTaskBlock ? "Remove Block" : "Delete Event", role: .destructive) {
                        if event.repeats { askDelete = true } else { remove(.this) }
                    }
                    .disabled(removing)
                } footer: {
                    Text(editFooter)
                }
            }
            .formStyle(.grouped)
            .navigationTitle(event.title)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(item: $openTask) { TaskDetailView(task: $0) }
            .confirmationDialog("Delete “\(event.title)”?", isPresented: $askDelete, titleVisibility: .visible) {
                Button("Delete This Event Only", role: .destructive) { remove(.this) }
                Button("Delete All Future Events", role: .destructive) { remove(.future) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This event repeats.")
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 360)
        #endif
    }

    private func remove(_ span: DeviceEdit.Span) {
        removing = true
        Task {
            await model.removeBlock(event, span: span)
            removing = false
            dismiss()
        }
    }

    private var editFooter: String {
        #if os(macOS)
        let move = "Drag it on the grid to move it, or drag its bottom edge to change the length."
        #else
        let move = "Press and hold it on the calendar, then drag to move it. Drag its bottom edge to change the length."
        #endif
        guard event.isFromDevice else { return move }
        let applied = model.isCalendarBridge
            ? "Changes are made in your calendar on this device."
            : "Changes are made in your calendar the next time your Mac syncs."
        return event.allDay ? "Move all-day events in the Calendar app. \(applied)" : "\(move) \(applied)"
    }

    private var source: String {
        switch event.source {
        case .local: event.isTaskBlock ? "Planner (task block)" : "Planner"
        case .device: "Your calendars"
        case .google: "Google Calendar"
        }
    }
}

/// A straight line down the middle of its frame, for a dashed edge.
private struct VerticalLine: Shape {
    func path(in rect: CGRect) -> Path {
        Path { p in
            p.move(to: CGPoint(x: rect.midX, y: rect.minY))
            p.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        }
    }
}

/// Busy or free for planning: a free event stays on the calendar (and is still its
/// project's own time), but other tasks can be booked over it.
private struct ShowAsFreeSection: View {
    @Environment(AppModel.self) private var model
    let event: CalEvent
    @State private var working = false
    @State private var askScope = false

    var body: some View {
        Section {
            Toggle(isOn: Binding(get: { event.showsFree }, set: change)) {
                Label("Show as Free", systemImage: "calendar.badge.checkmark")
            }
            .disabled(working || event.calendarFree)
        } header: {
            Text("Planning")
        } footer: {
            Text(footer)
        }
        .confirmationDialog("Show as free", isPresented: $askScope, titleVisibility: .visible) {
            Button("This Event Only") { set(true, series: false) }
            Button("All Events in the Series") { set(true, series: true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This event repeats.")
        }
    }

    private var footer: String {
        if event.calendarFree { return "Your calendar shows this event as free. Change it to Busy there to block the time." }
        return event.showsFree
            ? "Tasks can be planned during this event. It stays on your calendar."
            : "Turn on to let other tasks be planned during this event. It stays on your calendar."
    }

    private func change(_ on: Bool) {
        if on && event.repeats { askScope = true } else { set(on, series: false) }
    }

    private func set(_ on: Bool, series: Bool) {
        working = true
        Task {
            await model.setFree(event, on, series: series)
            working = false
        }
    }
}

/// Done, Done for now, Missed, or take the mark back, for one task block.
private struct BlockOutcomeSection: View {
    @Environment(AppModel.self) private var model
    let event: CalEvent
    @State private var working = false

    var body: some View {
        Section {
            if let outcome = event.outcome {
                Label(outcome == .done ? "Marked done" : "Marked missed", systemImage: outcome == .done ? "checkmark.circle.fill" : "arrow.uturn.backward.circle")
                    .foregroundStyle(outcome == .done ? .green : .orange)
                Button("Undo") { mark(nil) }
            } else {
                Button { mark(.done, finish: true) } label: {
                    Label(event.isBatch ? "Done: finish all its tasks" : "Done: task finished", systemImage: "checkmark.circle")
                }
                if !event.isBatch {
                    Button { mark(.done) } label: { Label("Done for now: count the time", systemImage: "clock.badge.checkmark") }
                }
                Button { mark(.missed) } label: { Label("Missed: find new time", systemImage: "arrow.uturn.backward.circle") }
            }
        } header: {
            Text("How it went")
        } footer: {
            if event.outcome == nil && !event.isBatch {
                Text("Done for now takes the block's time off the estimate and keeps the task open.")
            }
        }
        .disabled(working)
    }

    private func mark(_ outcome: BlockOutcome?, finish: Bool = false) {
        working = true
        Task {
            await model.mark(event, outcome, finish: finish)
            working = false
        }
    }
}

// MARK: - Grid

private struct GridItemModel: Identifiable {
    enum Kind { case event(CalEvent), proposed(ProposedBlock) }
    let kind: Kind
    let start: Date
    let end: Date

    var id: String {
        switch kind {
        case .event(let e): "e:\(e.id)"
        case .proposed(let p): "p:\(p.id)"
        }
    }
}

private struct PlacedItem: Identifiable {
    let item: GridItemModel
    let lane: Int
    let lanes: Int
    var id: String { item.id }
}

struct ScheduleGrid: View {
    let days: [Date]
    let events: [CalEvent]
    let proposed: [ProposedBlock]
    let scrollToHour: Int
    var project: (String?) -> Project? = { _ in nil }
    /// An event's project, including mirrored events matched by title.
    var eventProject: (CalEvent) -> Project? = { _ in nil }
    var onTapProposed: (ProposedBlock) -> Void
    var onTapEvent: (CalEvent) -> Void
    /// (block, outcome or nil to un-mark, finish its tasks)
    var onMark: (CalEvent, BlockOutcome?, Bool) -> Void = { _, _, _ in }
    var onMove: (CalEvent, Date) -> Void = { _, _ in }
    /// (event, new end) after dragging its bottom edge.
    var onResize: (CalEvent, Date) -> Void = { _, _ in }
    /// (start, minutes) after dragging out a new event on empty space.
    var onCreate: (Date, Int) -> Void = { _, _ in }
    /// Text or links dragged in from another app, dropped at a time: tasks booked there.
    var onDropText: ([String], Date) -> Void = { _, _ in }

    /// Grow with the text size, so larger labels still fit inside an hour.
    @ScaledMetric(relativeTo: .caption) private var hourAtNormal: CGFloat = 52
    /// Pinch to zoom: how tall an hour is relative to normal, saved, and while pinching.
    @AppStorage("calendar.zoom") private var savedZoom = 1.0
    @State private var liveZoom: Double?
    private var zoom: Double { ZoomMath.clamp(liveZoom ?? savedZoom) }
    private var hourHeight: CGFloat { hourAtNormal * CGFloat(zoom) }
    @ScaledMetric(relativeTo: .caption2) private var gutter: CGFloat = 52

    var body: some View {
        VStack(spacing: 0) {
            if days.count > 1 { header }
            allDayRow
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    HStack(alignment: .top, spacing: 0) {
                        hourLabels
                        ForEach(Array(days.enumerated()), id: \.element) { index, day in
                            DayColumn(
                                day: day,
                                items: items(on: day),
                                hourHeight: hourHeight,
                                project: project,
                                eventProject: eventProject,
                                onTapProposed: onTapProposed,
                                onTapEvent: onTapEvent,
                                onMark: onMark,
                                onResize: onResize,
                                onCreate: onCreate,
                                onDropText: onDropText,
                                onDrop: { event, dayOffset, minutes in
                                    let target = Calendar.current.date(byAdding: .day, value: dayOffset, to: event.startAt) ?? event.startAt
                                    onMove(event, target.addingTimeInterval(Double(minutes) * 60))
                                },
                                columnIndex: index,
                                columnCount: days.count
                            )
                            if day != days.last { Divider() }
                        }
                    }
                    .frame(height: hourHeight * 24)
                    // Drags are measured here, not on the block being dragged: the block moves
                    // as it's dragged, and measuring against itself made it shake.
                    .coordinateSpace(.named(DayColumn.space))
                }
                .clearOfDock()
                .modifier(PinchZoom(hourAtNormal: hourAtNormal, saved: savedZoom, live: $liveZoom) { savedZoom = $0 })
                .onAppear { proxy.scrollTo(scrollToHour, anchor: .top) }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: gutter, height: 1)
            ForEach(days, id: \.self) { day in
                VStack(spacing: 0) {
                    Text(day.formatted(.dateTime.weekday(.abbreviated)))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(day.formatted(.dateTime.day()))
                        .font(.title3.weight(Calendar.current.isDateInToday(day) ? .bold : .regular))
                        .foregroundStyle(Calendar.current.isDateInToday(day) ? Color.accentColor : .primary)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .padding(.vertical, 6)
    }

    @ViewBuilder
    private var allDayRow: some View {
        let allDay = days.map { day in events.filter { $0.allDay && overlaps($0.startAt, $0.endAt, day) } }
        if allDay.contains(where: { !$0.isEmpty }) {
            HStack(alignment: .top, spacing: 0) {
                Text("all-day")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .frame(width: gutter)
                ForEach(days.indices, id: \.self) { index in
                    VStack(spacing: 2) {
                        ForEach(allDay[index]) { event in
                            Text(event.title)
                                .font(.caption)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 4)
                                .background((eventProject(event)?.color.color ?? .gray).opacity(0.2), in: RoundedRectangle(cornerRadius: 4))
                                .onTapGesture { onTapEvent(event) }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 2)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var hourLabels: some View {
        VStack(spacing: 0) {
            ForEach(0..<24, id: \.self) { hour in
                // Zoomed out, every other hour, so the labels don't crowd.
                Text(zoom < 0.7 && hour % 2 == 1 ? "" : hourLabel(hour))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .frame(width: gutter, height: hourHeight, alignment: .topTrailing)
                    .padding(.trailing, 6)
                    .padding(.top, 2)
                    .id(hour)
            }
        }
        .frame(width: gutter)
    }

    private func hourLabel(_ hour: Int) -> String {
        guard hour > 0, let date = Calendar.current.date(bySettingHour: hour, minute: 0, second: 0, of: Date()) else { return "" }
        return date.formatted(.dateTime.hour())
    }

    private func overlaps(_ start: Date, _ end: Date, _ day: Date) -> Bool {
        let dayEnd = Calendar.current.date(byAdding: .day, value: 1, to: day) ?? day
        return start < dayEnd && end > day
    }

    private func items(on day: Date) -> [PlacedItem] {
        let dayEnd = Calendar.current.date(byAdding: .day, value: 1, to: day) ?? day
        var items: [GridItemModel] = events
            .filter { !$0.allDay && $0.startAt < dayEnd && $0.endAt > day }
            .map { GridItemModel(kind: .event($0), start: max($0.startAt, day), end: min($0.endAt, dayEnd)) }
        items += proposed
            .filter { $0.startAt < dayEnd && $0.endAt > day }
            .map { GridItemModel(kind: .proposed($0), start: max($0.startAt, day), end: min($0.endAt, dayEnd)) }
        return Self.layout(items)
    }

    /// Side-by-side lanes for overlapping items.
    private static func layout(_ items: [GridItemModel]) -> [PlacedItem] {
        var result: [PlacedItem] = []
        var cluster: [(GridItemModel, Int)] = []
        var laneEnds: [Date] = []
        var clusterEnd = Date.distantPast

        func flush() {
            let lanes = max(laneEnds.count, 1)
            result += cluster.map { PlacedItem(item: $0.0, lane: $0.1, lanes: lanes) }
            cluster = []
            laneEnds = []
        }

        for item in items.sorted(by: { ($0.start, $0.end) < ($1.start, $1.end) }) {
            if item.start >= clusterEnd { flush() }
            if let lane = laneEnds.firstIndex(where: { $0 <= item.start }) {
                laneEnds[lane] = item.end
                cluster.append((item, lane))
            } else {
                laneEnds.append(item.end)
                cluster.append((item, laneEnds.count - 1))
            }
            clusterEnd = max(clusterEnd, item.end)
        }
        flush()
        return result
    }
}

private struct DayColumn: View {
    let day: Date
    let items: [PlacedItem]
    let hourHeight: CGFloat
    let project: (String?) -> Project?
    let eventProject: (CalEvent) -> Project?
    var onTapProposed: (ProposedBlock) -> Void
    var onTapEvent: (CalEvent) -> Void
    var onMark: (CalEvent, BlockOutcome?, Bool) -> Void
    var onResize: (CalEvent, Date) -> Void
    var onCreate: (Date, Int) -> Void
    var onDropText: ([String], Date) -> Void
    /// (event, days moved, minutes moved within the day)
    var onDrop: (CalEvent, Int, Int) -> Void
    let columnIndex: Int
    let columnCount: Int

    /// The coordinate space (the whole grid) drags are measured in.
    static let space = "dayGrid"

    /// A block being moved: which item, and the whole days and 15-minute steps it has moved.
    @State private var dragging: Shift?
    /// A bottom edge being dragged: which item, and how many minutes added (or taken off).
    @State private var resizing: (id: String, minutes: Int)?
    /// A new event being dragged out on empty space, as minutes from midnight.
    @State private var creating: (from: Int, to: Int)?
    /// Where a task or text dragged over the column would land, as minutes from midnight.
    @State private var dropAt: Int?

    struct Shift: Equatable {
        var id: String
        var days: Int
        var minutes: Int
    }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                VStack(spacing: 0) {
                    ForEach(0..<24, id: \.self) { _ in
                        Rectangle()
                            .fill(.clear)
                            .frame(height: hourHeight)
                            .overlay(alignment: .top) { Divider().opacity(0.6) }
                    }
                }
                .contentShape(Rectangle())
                .holdToDrag(createGesture, space: Self.space, minimumDuration: 0.4) { d in
                    switch d.phase {
                    case .began, .changed: creating = (minutes(at: d.startLocal.y), minutes(at: d.local.y))
                    case .ended: finishCreating()
                    case .cancelled: creating = nil
                    }
                }
                .onDrop(of: TimeDrop.types, delegate: TimeDrop(hover: $dropAt, minutesAt: minutes(at:)) { items, minutes in
                    let start = Calendar.current.date(byAdding: .minute, value: minutes, to: day) ?? day
                    onDropText(items, start)
                })
                .accessibilityHidden(true)
                if let dropAt { dropMarker(at: dropAt, width: geo.size.width) }
                if let creating {
                    let from = min(creating.from, creating.to), to = max(creating.from, creating.to)
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color.accentColor.opacity(0.18))
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.accentColor, lineWidth: 1.5))
                        .overlay(alignment: .topLeading) {
                            Text("New event · \(Format.duration(max(to - from, 15)))").font(.caption2.weight(.semibold)).padding(4)
                        }
                        .frame(width: max(geo.size.width - 4, 0), height: CGFloat(max(to - from, 15)) / 60 * hourHeight)
                        .offset(x: 2, y: CGFloat(from) / 60 * hourHeight)
                        .allowsHitTesting(false)
                }
                if Calendar.current.isDateInToday(day) { nowLine }
                ForEach(items) { placed in
                    let width = (geo.size.width - 4) / CGFloat(placed.lanes)
                    let shift = dragging?.id == placed.id ? dragging : nil
                    let offset = CGSize(
                        width: CGFloat(shift?.days ?? 0) * geo.size.width,
                        height: CGFloat(shift?.minutes ?? 0) / 60 * hourHeight
                    )
                    let added = resizing?.id == placed.id ? resizing!.minutes : 0
                    let h = max(height(placed.item) + CGFloat(added) / 60 * hourHeight, 18)
                    block(placed.item, columnWidth: geo.size.width, roomForCheck: h >= 24 && width >= 90, shift: shift, added: added)
                        .frame(width: max(width - 2, 0), height: h)
                        .shadow(color: .black.opacity(shift != nil ? 0.18 : 0), radius: 6, y: 3)
                        .offset(x: 2 + CGFloat(placed.lane) * width + offset.width, y: y(placed.item.start) + offset.height)
                        .zIndex(shift != nil ? 1 : 0)
                }
            }
            // No animation while dragging: easing between steps made the block trail the pointer.
            // On drop the offset goes back to zero in the same frame the block moves to its new
            // time, so it stays put.
        }
        .frame(maxWidth: .infinity)
        .zIndex(dragging != nil ? 1 : 0)
        .onChange(of: items.map(\.id)) { dropAt = nil }
        .sensoryFeedback(.selection, trigger: dragging)
        .sensoryFeedback(.selection, trigger: resizing?.minutes)
    }

    /// A line and time where a dragged task or text will land.
    private func dropMarker(at minutes: Int, width: CGFloat) -> some View {
        let start = Calendar.current.date(byAdding: .minute, value: minutes, to: day) ?? day
        return ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 6)
                .fill(Color.accentColor.opacity(0.12))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3])))
                .frame(width: max(width - 4, 0), height: hourHeight / 2)
            Text(Format.time(start))
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(.white)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(Color.accentColor, in: Capsule())
                .padding(4)
        }
        .offset(x: 2, y: CGFloat(minutes) / 60 * hourHeight)
        .allowsHitTesting(false)
    }

    private var nowLine: some View {
        Rectangle()
            .fill(.red)
            .frame(height: 1.5)
            .offset(y: y(Date()))
    }

    private func y(_ date: Date) -> CGFloat {
        CGFloat(date.timeIntervalSince(day) / 3600) * hourHeight
    }

    private func height(_ item: GridItemModel) -> CGFloat {
        CGFloat(item.end.timeIntervalSince(item.start) / 3600) * hourHeight
    }

    /// Minutes from midnight at height `y`, in 15-minute steps.
    private func minutes(at y: CGFloat) -> Int {
        min(max(Int((y / hourHeight * 60 / 15).rounded()) * 15, 0), 24 * 60)
    }

    private func finishCreating() {
        guard let creating else { return }
        self.creating = nil
        let from = min(creating.from, creating.to), to = max(creating.from, creating.to)
        let start = Calendar.current.date(byAdding: .minute, value: from, to: day) ?? day
        // A press with no drag makes the usual one-hour event.
        onCreate(start, to == from ? 60 : max(to - from, 15))
    }

    /// Drag on empty space (Mac) or press and hold then drag (iPhone) to make an event there.
    private var createGesture: some Gesture {
        #if os(macOS)
        DragGesture(minimumDistance: 4, coordinateSpace: .local)
            .onChanged { value in creating = (minutes(at: value.startLocation.y), minutes(at: value.location.y)) }
            .onEnded { _ in finishCreating() }
        #else
        LongPressGesture(minimumDuration: 0.4)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                if case .second(true, let drag?) = value {
                    creating = (minutes(at: drag.startLocation.y), minutes(at: drag.location.y))
                }
            }
            .onEnded { _ in finishCreating() }
        #endif
    }

    /// Drag the bottom edge of a Planner event to change its length, in 15-minute steps.
    private func resizeHandle(_ e: CalEvent, id: String) -> some View {
        Color.clear
            .frame(height: 8)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
            #if os(macOS)
            .onHover { inside in inside ? NSCursor.resizeUpDown.push() : NSCursor.pop() }
            #endif
            .holdToDrag(
                DragGesture(minimumDistance: 2, coordinateSpace: .named(Self.space))
                    .onChanged { value in stretch(e, id: id, by: value.translation.height) }
                    .onEnded { _ in finishStretching(e) },
                space: Self.space, minimumDuration: 0.25, highPriority: true
            ) { d in
                switch d.phase {
                case .began, .changed: stretch(e, id: id, by: d.translation.height)
                case .ended: finishStretching(e)
                case .cancelled: resizing = nil
                }
            }
            .accessibilityHidden(true)
    }

    private func stretch(_ e: CalEvent, id: String, by height: CGFloat) {
        let length = Int(e.endAt.timeIntervalSince(e.startAt) / 60)
        let delta = Int((height / hourHeight * 60 / 15).rounded()) * 15
        let minutes = max(delta, 15 - length)
        if resizing?.id != id || resizing?.minutes != minutes { resizing = (id, minutes) }
    }

    private func finishStretching(_ e: CalEvent) {
        guard let r = resizing else { return }
        resizing = nil
        if r.minutes != 0 { onResize(e, e.endAt.addingTimeInterval(Double(r.minutes) * 60)) }
    }

    /// iOS 18 and later move blocks with a UIKit hold, which a long-press menu on the same block
    /// would fight; there the marks live in the checkbox and the event sheet instead.
    private static var holdMovesBlocks: Bool {
        #if os(iOS)
        if #available(iOS 18.0, *) { return true }
        #endif
        return false
    }

    /// Mac: drag right away. iPhone: press and hold first, so scrolling still works.
    private func moveGesture(_ e: CalEvent, columnWidth: CGFloat) -> some Gesture {
        #if os(macOS)
        DragGesture(minimumDistance: 4, coordinateSpace: .named(Self.space))
            .onChanged { value in track(e, value.translation, columnWidth) }
            .onEnded { value in drop(e, value.translation, columnWidth) }
        #else
        LongPressGesture(minimumDuration: 0.35)
            .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .named(Self.space)))
            .onChanged { value in
                if case .second(true, let drag?) = value { track(e, drag.translation, columnWidth) }
            }
            .onEnded { value in
                if case .second(true, let drag?) = value { drop(e, drag.translation, columnWidth) } else { dragging = nil }
            }
        #endif
    }

    private func track(_ e: CalEvent, _ translation: CGSize, _ columnWidth: CGFloat) {
        let s = snapped(translation, columnWidth: columnWidth)
        let shift = Shift(id: "e:\(e.id)", days: s.days, minutes: s.minutes)
        // Only when it lands on a new step, so the view isn't rebuilt on every pixel.
        if shift != dragging { dragging = shift }
    }

    private func drop(_ e: CalEvent, _ translation: CGSize, _ columnWidth: CGFloat) {
        let s = snapped(translation, columnWidth: columnWidth)
        dragging = nil
        if s.days != 0 || s.minutes != 0 { onDrop(e, s.days, s.minutes) }
    }

    /// Whole days and 15-minute steps a drag of `translation` amounts to.
    private func snapped(_ translation: CGSize, columnWidth: CGFloat) -> (days: Int, minutes: Int) {
        let days = columnWidth > 0 ? Int((translation.width / columnWidth).rounded()) : 0
        let clampedDays = min(max(days, -columnIndex), columnCount - 1 - columnIndex)
        let minutes = Int((translation.height / hourHeight * 60 / 15).rounded()) * 15
        return (clampedDays, minutes)
    }

    @ViewBuilder
    private func block(_ item: GridItemModel, columnWidth: CGFloat, roomForCheck: Bool, shift: Shift? = nil, added: Int = 0) -> some View {
        switch item.kind {
        case .proposed(let p):
            let tint = project(p.projectId).tint
            label(p.title, start: p.startAt, end: p.endAt, caption: p.late ? "Proposed · late" : p.outsideWindow == true ? "Proposed · outside its hours" : "Proposed")
                .background((p.late ? Color.orange : tint).opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .strokeBorder(p.late ? Color.orange : tint, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3]))
                )
                .contentShape(Rectangle())
                .onTapGesture { onTapProposed(p) }
                .accessibilityAddTraits(.isButton)
        case .event(let e):
            let proj = eventProject(e)
            let tint: Color = e.isTaskBlock ? proj.tint : (proj?.color.color ?? (e.source == .device ? .gray : .purple))
            let checkable = e.isTaskBlock && e.source == .local
            let movable = !e.allDay
            let past = e.endAt <= Date()
            let caption = [
                e.isBatch ? "Quick block" : e.isTaskBlock ? proj?.label ?? "Task block" : nil,
                e.showsFree ? "Free" : nil,
                e.outcome == .missed ? "Missed" : nil,
                checkable && past && e.outcome == nil ? "Did it happen?" : nil,
            ].compactMap { $0 }
            let view = HStack(alignment: .top, spacing: 0) {
                if checkable && roomForCheck { checkbox(e, tint: tint) }
                // While it's being moved or stretched, show the time it will have.
                let moved = shift.map { Calendar.current.date(byAdding: .day, value: $0.days, to: e.startAt)?.addingTimeInterval(Double($0.minutes) * 60) ?? e.startAt } ?? e.startAt
                let end = moved.addingTimeInterval(e.endAt.timeIntervalSince(e.startAt) + Double(added) * 60)
                label(e.title, start: moved, end: end, caption: caption.isEmpty ? nil : caption.joined(separator: " · "), struck: e.outcome == .done)
            }
                .background(tint.opacity(e.isTaskBlock ? 0.28 : e.showsFree ? 0.07 : 0.16), in: RoundedRectangle(cornerRadius: 6))
                .overlay(alignment: .leading) {
                    // Shown as free: a dashed edge instead of a solid one, so tasks over it read as allowed.
                    if e.showsFree {
                        VerticalLine().stroke(tint, style: StrokeStyle(lineWidth: 3, dash: [5, 4])).frame(width: 3)
                    } else {
                        Rectangle().fill(tint).frame(width: 3).clipShape(RoundedRectangle(cornerRadius: 1.5))
                    }
                }
                .overlay {
                    if e.outcome == .missed { RoundedRectangle(cornerRadius: 6).strokeBorder(Color.orange, lineWidth: 1.5) }
                }
                .opacity(e.outcome == .done ? 0.55 : checkable && past && e.outcome == nil ? 0.8 : 1)
                .contentShape(Rectangle())
                .onTapGesture { onTapEvent(e) }
                .modifier(MenuIf(on: checkable && !(movable && Self.holdMovesBlocks)) { markMenu(e) })
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(accessibilityLabel(e, project: proj, caption: caption))
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { onTapEvent(e) }
                .accessibilityActions { if checkable { markMenu(e) } }
            if movable {
                view
                    .overlay(alignment: .bottom) { if roomForCheck { resizeHandle(e, id: "e:\(e.id)") } }
                    .holdToDrag(moveGesture(e, columnWidth: columnWidth), space: Self.space) { d in
                        switch d.phase {
                        case .began, .changed: track(e, d.translation, columnWidth)
                        case .ended: drop(e, d.translation, columnWidth)
                        case .cancelled: dragging = nil
                        }
                    }
                    #if os(macOS)
                    .help("Drag to move, or drag the bottom edge to change the length")
                    #endif
            } else {
                view
            }
        }
    }

    /// Tick to mark the block done and finish its task(s); tick again to take it back.
    private func checkbox(_ e: CalEvent, tint: Color) -> some View {
        let done = e.outcome == .done
        return Button { onMark(e, done ? nil : .done, true) } label: {
            Image(systemName: done ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(done ? Color.green : tint)
                .frame(width: 22, height: 20)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, 3)
        .padding(.top, 1)
        .help(done ? "Mark not done" : "Mark done")
    }

    @ViewBuilder
    private func markMenu(_ e: CalEvent) -> some View {
        if e.outcome == .done {
            Button { onMark(e, nil, false) } label: { Label("Mark Not Done", systemImage: "circle") }
        } else {
            Button { onMark(e, .done, true) } label: { Label(e.isBatch ? "Done: Finish All Tasks" : "Done: Task Finished", systemImage: "checkmark.circle") }
            if !e.isBatch {
                Button { onMark(e, .done, false) } label: { Label("Done for Now", systemImage: "clock.badge.checkmark") }
            }
        }
        if e.outcome == .missed {
            Button { onMark(e, nil, false) } label: { Label("Clear Missed", systemImage: "xmark.circle") }
        } else if e.outcome == nil {
            Button { onMark(e, .missed, false) } label: { Label("Missed: Find New Time", systemImage: "arrow.uturn.backward.circle") }
        }
    }

    private func accessibilityLabel(_ e: CalEvent, project: Project?, caption: [String]) -> String {
        var parts = [e.title, "\(Format.time(e.startAt)) to \(Format.time(e.endAt))"]
        if let name = project?.label { parts.append(name) }
        if e.outcome == .done { parts.append("Done") }
        parts += caption.filter { $0 != project?.label }
        return parts.joined(separator: ", ")
    }

    private func label(_ title: String, start: Date, end: Date, caption: String?, struck: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.caption.weight(.semibold)).strikethrough(struck).lineLimit(2)
            // Zoomed far out, the title alone, so short blocks stay readable.
            if hourHeight >= 38 {
                Text([Format.time(start) + "–" + Format.time(end), caption].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

/// A context menu only when there's one to show: an empty one still claims the long press.
private struct MenuIf<Menu: View>: ViewModifier {
    let on: Bool
    @ViewBuilder let menu: () -> Menu

    func body(content: Content) -> some View {
        if on { content.contextMenu { menu() } } else { content }
    }
}

/// Text, links and Planner tasks dragged onto a day column. Tracks where they'd land so the
/// column can show it, and hands over what was dropped with the time, in 15-minute steps.
private struct TimeDrop: DropDelegate {
    static let types: [UTType] = [.plainText, .url]

    @Binding var hover: Int?
    let minutesAt: (CGFloat) -> Int
    let onDrop: ([String], Int) -> Void

    /// Starts no later than 23:45.
    private func minutes(_ info: DropInfo) -> Int { min(minutesAt(info.location.y), 24 * 60 - 15) }

    func validateDrop(info: DropInfo) -> Bool { info.hasItemsConforming(to: Self.types) }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        let m = minutes(info)
        if hover != m { hover = m }
        return DropProposal(operation: .copy)
    }

    func dropExited(info: DropInfo) { hover = nil }

    func performDrop(info: DropInfo) -> Bool {
        let at = minutes(info)
        hover = nil
        // The Mac can send one more drag update after the drop, which put the marker back
        // and left it there. Clear it again once the drag session has finished.
        let hover = $hover
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { hover.wrappedValue = nil }
        let providers = info.itemProviders(for: Self.types)
        guard !providers.isEmpty else { return false }
        Task { @MainActor in
            var items: [String] = []
            for provider in providers {
                if let text = await Self.load(String.self, from: provider) {
                    items.append(text)
                } else if let url = await Self.load(URL.self, from: provider) {
                    items.append(url.absoluteString)
                }
            }
            if !items.isEmpty { onDrop(items, at) }
        }
        return true
    }

    private static func load<T: Transferable & Sendable>(_ type: T.Type, from provider: NSItemProvider) async -> T? {
        return await withCheckedContinuation { continuation in
            _ = provider.loadTransferable(type: type) { continuation.resume(returning: try? $0.get()) }
        }
    }
}

/// The calendar's date as the navigation title, unless the pane shows it itself.
private struct TitleUnlessInPane: ViewModifier {
    let title: String
    let inPane: Bool
    func body(content: Content) -> some View {
        if inPane { content } else { content.navigationTitle(title) }
    }
}
