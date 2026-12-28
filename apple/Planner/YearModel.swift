#if os(macOS)
import Foundation
import Observation
import PlannerKit

/// The year plan on the Mac. What you change shows straight away and is kept on disk, then goes
/// to the server, which sends back the plan with its hours checked. Shared by every window.
@Observable
@MainActor
final class YearModel {
    /// The area and weeks the last change touched, so undo can show what it changed.
    struct Touched: Equatable {
        var areaId: String?
        var weeks: ClosedRange<Int>
        var count: Int
    }

    private(set) var plan: YearPlan?
    /// Weeks painted since the server last worked out the hours.
    private(set) var unchecked: Set<Int> = []
    /// Changes saved on this Mac and not sent yet.
    private(set) var waiting = 0
    private(set) var offline = false
    /// Something worth saying about the last change, or why it couldn't be saved.
    var message: String?
    private(set) var touched: Touched?

    /// The sync engine in use; it's replaced when the server settings change.
    @ObservationIgnored var engine: () -> SyncEngine? = { nil }

    // MARK: Reading

    /// Shows the saved copy at once, then the server's.
    func open(_ year: Int, timeZone: TimeZone = .current) async {
        guard let engine = engine() else { return }
        if plan?.year != year {
            plan = engine.cache.loadYear(year)
            unchecked = []
            touched = nil
            message = nil
        }
        waiting = engine.cache.loadYearOutbox().count
        do {
            if waiting > 0 { note(try await engine.flushYear()) }
            // The calendar's own dates go first, so the plan that comes back has them in it.
            await engine.sendYearDates(year, timeZone: timeZone, maxAge: 600)
            let fresh = try await engine.api.year(year)
            offline = false
            if engine.cache.loadYearOutbox().isEmpty { show(fresh) }
        } catch {
            failed(error)
        }
        waiting = engine.cache.loadYearOutbox().count
    }

    /// A plan that came back with an ordinary sync.
    func received(_ fresh: YearPlan) {
        guard fresh.year == plan?.year, let engine = engine(), engine.cache.loadYearOutbox().isEmpty else { return }
        offline = false
        waiting = 0
        show(fresh)
    }

    func show(_ fresh: YearPlan) {
        plan = fresh
        unchecked = []
        try? engine()?.cache.saveYear(fresh)
    }

    // MARK: Pace

    /// One area's pace in one week, and whether it was set by hand.
    struct Cell: Equatable {
        var level: PaceLevel
        var painted: Bool
    }

    func cells(_ areaId: String, _ weeks: ClosedRange<Int>) -> [Cell] {
        guard let plan, let pace = plan.pace[areaId] else { return [] }
        return weeks.filter { pace.levels.indices.contains($0) && plan.weeks.indices.contains($0) }
            .map { Cell(level: pace.levels[$0], painted: pace.painted.contains(plan.weeks[$0].weekStart)) }
    }

    /// Sets a run of weeks to one pace.
    func paint(_ areaId: String, _ weeks: ClosedRange<Int>, _ level: PaceLevel, undo: UndoManager? = nil) {
        let old = cells(areaId, weeks)
        guard old.count == weeks.count, old.contains(where: { $0.level != level }) else { return }
        put(areaId, from: weeks.lowerBound, old.map { _ in Cell(level: level, painted: true) }, undo: undo)
    }

    private func put(_ areaId: String, from first: Int, _ cells: [Cell], undo: UndoManager?) {
        guard !cells.isEmpty, var plan, var pace = plan.pace[areaId] else { return }
        let weeks = first...(first + cells.count - 1)
        guard plan.weeks.indices.contains(weeks.upperBound), pace.levels.indices.contains(weeks.upperBound) else { return }
        let old = self.cells(areaId, weeks)
        for (week, cell) in zip(weeks, cells) {
            pace.levels[week] = cell.level
            if cell.painted { pace.painted.insert(plan.weeks[week].weekStart) } else { pace.painted.remove(plan.weeks[week].weekStart) }
        }
        plan.pace[areaId] = pace
        plan.started = true
        self.plan = plan
        unchecked.formUnion(weeks)
        touched = Touched(areaId: areaId, weeks: weeks, count: (touched?.count ?? 0) + 1)
        register(undo, plan.year, "Pace Change") { $0.put(areaId, from: first, old, undo: $1) }
        send(Self.runs(cells).map { run in
            .pace(areaId: areaId, from: plan.weeks[first + run.range.lowerBound].weekStart, to: plan.weeks[first + run.range.upperBound].weekStart, level: run.cell.level, drafted: !run.cell.painted)
        })
    }

    /// Neighbouring weeks that are the same, so a long stroke is one change.
    static func runs(_ cells: [Cell]) -> [(range: ClosedRange<Int>, cell: Cell)] {
        var out: [(range: ClosedRange<Int>, cell: Cell)] = []
        for (i, cell) in cells.enumerated() {
            if let last = out.last, last.cell == cell { out[out.count - 1].range = last.range.lowerBound...i } else { out.append((i...i, cell)) }
        }
        return out
    }

    // MARK: Everything else

    /// The one thing a week is for: a goal, a few words, or nothing.
    func setFocus(_ week: Int, itemId: String?, words: String?, undo: UndoManager? = nil) {
        guard var plan, plan.weeks.indices.contains(week) else { return }
        let start = plan.weeks[week].weekStart
        let old = plan.weekNotes.first { $0.weekStart == start }
        let words = words ?? plan.items.first { $0.id == itemId }?.title
        guard old?.focus != words || old?.focusItemId != itemId else { return }
        plan.weekNotes.removeAll { $0.weekStart == start }
        plan.weekNotes.append(.init(weekStart: start, focusItemId: itemId, focus: words))
        plan.started = true
        self.plan = plan
        touched = Touched(areaId: nil, weeks: week...week, count: (touched?.count ?? 0) + 1)
        register(undo, plan.year, "Focus") { $0.setFocus(week, itemId: old?.focusItemId, words: old?.focus, undo: $1) }
        send([.focus(week: start, itemId: itemId, words: words)])
    }

    /// Moves something between this year, maybe, later and not this year.
    func setStatus(_ itemId: String, _ status: YearItem.Status, undo: UndoManager? = nil) {
        guard var plan, let i = plan.items.firstIndex(where: { $0.id == itemId }), plan.items[i].status != status else { return }
        let old = plan.items[i].status
        plan.items[i].status = status
        self.plan = plan
        register(undo, plan.year, "Move") { $0.setStatus(itemId, old, undo: $1) }
        send([.status(itemId: itemId, status)])
    }

    /// Shows or hides the big thing, the adventures and the habits.
    func setShowSlots(_ show: Bool) {
        guard var plan, plan.plan.showSlots != show else { return }
        plan.plan.showSlots = show
        self.plan = plan
        send([.showSlots(show)])
    }

    // MARK: Saving

    private func register(_ undo: UndoManager?, _ year: Int, _ name: String, _ back: @escaping @MainActor (YearModel, UndoManager?) -> Void) {
        guard let undo else { return }
        undo.registerUndo(withTarget: self) { [weak undo] model in
            MainActor.assumeIsolated {
                guard model.plan?.year == year else { return } // another year is open now
                back(model, undo)
            }
        }
        undo.setActionName(name)
    }

    private func send(_ changes: [YearChange]) {
        guard let engine = engine(), let plan else { return }
        message = nil
        engine.enqueue(changes.map { PendingYearChange($0, year: plan.year) })
        try? engine.cache.saveYear(plan)
        waiting = engine.cache.loadYearOutbox().count
        Task { await flush() }
    }

    func flush() async {
        guard let engine = engine() else { return }
        do {
            let report = try await engine.flushYear()
            offline = false
            note(report)
            // Anything painted while that was on its way is still to come back, with its own answer.
            if let fresh = report.view, fresh.year == plan?.year, engine.cache.loadYearOutbox().isEmpty { show(fresh) }
        } catch {
            failed(error)
        }
        waiting = engine.cache.loadYearOutbox().count
    }

    private func note(_ report: SyncEngine.YearReport) {
        let said = report.refused + report.warnings
        if !said.isEmpty { message = said.joined(separator: " ") }
    }

    private func failed(_ error: Error) {
        // Another load took over, or the page closed: nothing went wrong.
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
        offline = Outbox.isOffline(error)
        if !offline { message = error.localizedDescription }
    }
}

/// The words and sums the year's screens share. Days are written the way the server writes them.
enum YearText {
    private static func written(_ day: LocalDay, _ template: String) -> String {
        let f = DateFormatter()
        f.calendar = LocalDay.calendar
        f.timeZone = LocalDay.calendar.timeZone
        f.dateFormat = template
        return f.string(from: day.date)
    }

    static func day(_ day: LocalDay) -> String { written(day, "d MMMM") }
    static func weekday(_ day: LocalDay) -> String { written(day, "EEEE") }
    static func month(_ number: Int, short: Bool = false) -> String {
        let f = DateFormatter()
        return ((short ? f.shortMonthSymbols : f.monthSymbols) ?? [])[max(0, min(11, number - 1))]
    }

    /// "6 to 13 March", "28 December to 3 January", "2 February".
    static func span(_ from: LocalDay, _ to: LocalDay) -> String {
        if from == to { return day(from) }
        return from.month == to.month && from.text.prefix(4) == to.text.prefix(4) ? "\(from.dayOfMonth) to \(day(to))" : "\(day(from)) to \(day(to))"
    }

    static func week(_ start: LocalDay) -> String { span(start, start.adding(days: 6)) }

    /// "27 h", "29.5 h", "none".
    static func hours(_ minutes: Int) -> String {
        guard minutes > 0 else { return "0 h" }
        return "\((Double(minutes) / 60).formatted(.number.precision(.fractionLength(0...1)))) h"
    }
}
#endif
