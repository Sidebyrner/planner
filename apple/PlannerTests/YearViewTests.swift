import PlannerKit
import SwiftUI
import XCTest

/// The sample year the server's tests write: Robin, who doesn't exist, and an invented 2027.
enum SampleYear {
    struct File: Decodable {
        var view: YearPlan
        var today: YearToday
    }

    static func load() throws -> File {
        let url = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "PlannerKit/Tests/PlannerKitTests/Fixtures/year-2027.json")
        return try PlannerJSON.decoder().decode(File.self, from: Data(contentsOf: url))
    }

    /// The same public holidays in three calendars, two of them spelled a little differently.
    static func crowdedCalendar(_ dates: [YearDate]) -> [YearDate] {
        let holidays = [
            ("2026-12-31", "New Year’s Eve"), ("2027-01-01", "New Year’s Day"), ("2027-02-14", "Valentine’s Day"), ("2027-03-17", "St Patrick’s Day"),
            ("2027-03-28", "Easter Sunday"), ("2027-04-01", "April Fool’s Day"), ("2027-04-22", "Earth Day"), ("2027-05-09", "Mother’s Day"),
            ("2027-06-20", "Father’s Day"), ("2027-06-21", "First day of summer"), ("2027-09-06", "Labour Day"), ("2027-10-31", "Halloween"),
            ("2027-11-01", "All Saints’ Day"), ("2027-11-25", "Thanksgiving"), ("2027-12-24", "Christmas Eve"), ("2027-12-25", "Christmas Day"),
        ]
        return dates + (0..<3).flatMap { copy in
            holidays.map { day, title in
                var date = dates[0]
                (date.id, date.title) = ("\(copy)-\(day)", copy == 0 ? title : title.replacingOccurrences(of: "’", with: "'"))
                (date.startDate, date.endDate, date.away) = (LocalDay(day), LocalDay(day), false)
                return date
            }
        }
    }
}

/// A server that answers from closures, holding on to what it was sent.
private final class YearServer: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [[String: Any]] = []
    private var isDown = false
    private var isCancelling = false
    private var plan: YearPlan
    private var refusal: String?

    init(_ plan: YearPlan) { self.plan = plan }

    /// Every change received, in order.
    var changes: [[String: Any]] { lock.withLock { sent } }
    /// Answers as if the request had been called off.
    var cancels: Bool {
        get { lock.withLock { isCancelling } }
        set { lock.withLock { isCancelling = newValue } }
    }
    var down: Bool {
        get { lock.withLock { isDown } }
        set { lock.withLock { isDown = newValue } }
    }

    func answer(with plan: YearPlan, refusing: String? = nil) { lock.withLock { self.plan = plan; refusal = refusing } }

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        if down { throw URLError(.notConnectedToInternet) }
        if cancels { throw URLError(.cancelled) }
        let (plan, refusal) = lock.withLock { (self.plan, self.refusal) }
        let view = String(decoding: try PlannerJSON.encoder().encode(plan), as: UTF8.self)
        var body = view
        if request.httpMethod == "POST" {
            let json = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
            let changes = json?["changes"] as? [[String: Any]] ?? []
            lock.withLock { sent += changes }
            let result = refusal.map { #"{"index":0,"ok":false,"error":"\#($0)"}"# } ?? #"{"index":0,"ok":true}"#
            body = #"{"results":[\#(Array(repeating: result, count: changes.count).joined(separator: ","))],"year":\#(view)}"#
        }
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

/// Painting, undo, and what happens to a change on its way to the server.
@MainActor
final class YearModelTests: XCTestCase {
    private var server: YearServer!
    private var engine: SyncEngine!
    private var model: YearModel!
    private var plan: YearPlan!
    private let undo = UndoManager()

    override func setUp() async throws {
        plan = try SampleYear.load().view
        server = YearServer(plan)
        engine = SyncEngine(
            api: PlannerAPI(baseURL: URL(string: "https://planner.test")!, token: "t", transport: server),
            calendar: InMemoryCalendarStore(calendars: []),
            cache: PlannerCache(directory: FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")),
            options: .init(isCalendarBridge: false, device: DeviceIdentity(id: "mac", name: "Mac"))
        )
        model = YearModel()
        model.engine = { [unowned self] in self.engine }
        undo.groupsByEvent = false
        await model.open(2027)
    }

    private func step(_ body: () -> Void) {
        undo.beginUndoGrouping()
        body()
        undo.endUndoGrouping()
    }

    /// Waits for the sending that a change starts.
    private func settle() async throws {
        for _ in 0..<200 where !engine.cache.loadYearOutbox().isEmpty || !model.unchecked.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
    }

    func testPaintingShowsAtOnceAndGoesOutAsOneChange() async throws {
        let before = model.cells("area-home", 10...14)
        model.paint("area-home", 10...14, .push)
        XCTAssertEqual(model.cells("area-home", 10...14).map(\.level), Array(repeating: .push, count: 5))
        XCTAssertEqual(model.unchecked, Set(10...14), "the hours aren't checked until the server says so")
        XCTAssertEqual(model.touched?.weeks, 10...14)

        var checked: YearPlan = plan
        checked.pace["area-home"]?.levels.replaceSubrange(10...14, with: Array(repeating: .push, count: 5))
        server.answer(with: checked)
        try await settle()
        XCTAssertEqual(server.changes.count, 1)
        XCTAssertEqual(server.changes[0]["from"] as? String, plan.weeks[10].weekStart.text)
        XCTAssertEqual(server.changes[0]["to"] as? String, plan.weeks[14].weekStart.text)
        XCTAssertEqual(server.changes[0]["level"] as? Int, 3)
        XCTAssertEqual(model.unchecked, [])
        XCTAssertNotEqual(before.map(\.level), model.cells("area-home", 10...14).map(\.level))
    }

    func testUndoAndRedoPutBackEachWeekAndWhetherItWasDrafted() async throws {
        // June is painted in the sample and the weeks before it are Planner's draft.
        let from = try XCTUnwrap(plan.weekIndex(of: LocalDay("2027-05-24")))
        let weeks = from...(from + 4)
        let before = model.cells("area-making", weeks)
        XCTAssertTrue(before.contains { $0.painted } && before.contains { !$0.painted }, "a mix, so undo has something to get wrong")

        step { model.paint("area-making", weeks, .off, undo: undo) }
        XCTAssertEqual(undo.undoActionName, "Pace Change")
        step { model.paint("area-body", 3...3, .push, undo: undo) }
        undo.undo()
        XCTAssertEqual(model.cells("area-body", 3...3), [YearModel.Cell(level: plan.level("area-body", 3), painted: false)])
        undo.undo()
        XCTAssertEqual(model.cells("area-making", weeks), before)
        XCTAssertEqual(model.touched?.weeks, weeks, "the page can go to what changed")

        undo.redo()
        XCTAssertEqual(Set(model.cells("area-making", weeks).map(\.level)), [.off])
        undo.undo()
        try await settle()
        let last = server.changes.suffix(YearModel.runs(before).count)
        XCTAssertEqual(last.map { $0["drafted"] as? Bool ?? false }, YearModel.runs(before).map { !$0.cell.painted })
    }

    func testPaintingTheSameThingAgainDoesNothing() async throws {
        let level = plan.level("area-home", 20)
        model.paint("area-home", 20...20, level, undo: undo)
        model.paint("no-such-area", 20...20, .push, undo: undo)
        XCTAssertFalse(undo.canUndo)
        XCTAssertEqual(server.changes.count, 0)
    }

    func testChangesMadeOfflineAreKeptAndShown() async throws {
        server.down = true
        model.paint("area-home", 30...30, .off)
        for _ in 0..<200 where !model.offline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(model.offline)
        XCTAssertEqual(model.waiting, 1)
        XCTAssertNil(model.message, "being offline isn't a mistake to explain")

        // Quit and open again, still offline.
        let next = YearModel()
        next.engine = { [unowned self] in self.engine }
        await next.open(2027)
        XCTAssertEqual(next.plan?.level("area-home", 30), .off)
        XCTAssertEqual(next.waiting, 1)

        server.down = false
        await next.open(2027)
        XCTAssertEqual(next.waiting, 0)
        XCTAssertEqual(server.changes.count, 1)
    }

    func testALoadThatWasCalledOffSaysNothing() async throws {
        server.cancels = true
        await model.open(2027)
        XCTAssertNil(model.message)
        XCTAssertFalse(model.offline)
        XCTAssertEqual(model.plan, plan)
    }

    func testARefusedChangeIsExplainedAndGoesBack() async throws {
        server.answer(with: plan, refusing: "That area isn’t in your year any more.")
        model.paint("area-home", 30...30, .push)
        try await settle()
        XCTAssertEqual(model.message, "That area isn’t in your year any more.")
        XCTAssertEqual(model.plan?.level("area-home", 30), plan.level("area-home", 30))
    }

    func testFocusAndMovingAGoalCanBeUndone() async throws {
        let week = try XCTUnwrap(plan.weekIndex(of: LocalDay("2027-02-01")))
        XCTAssertNil(plan.focus(in: LocalDay("2027-02-01")))
        step { model.setFocus(week, itemId: nil, words: "A quiet week", undo: undo) }
        XCTAssertEqual(model.plan?.focus(in: LocalDay("2027-02-01")), "A quiet week")
        undo.undo()
        XCTAssertNil(model.plan?.focus(in: LocalDay("2027-02-01")))

        let goal = try XCTUnwrap(plan.goals.last)
        step { model.setStatus(goal.id, .later, undo: undo) }
        XCTAssertFalse(model.plan?.goals.contains { $0.id == goal.id } ?? true)
        undo.undo()
        XCTAssertTrue(model.plan?.goals.contains { $0.id == goal.id } ?? false)
        try await settle()
        XCTAssertEqual(server.changes.map { $0["kind"] as? String }, ["week", "week", "item", "item"])
    }

    // MARK: Moving around

    func testArrowKeysMoveAndExtendWithinTheWall() {
        var c = YearCursor()
        c.move(weeks: -1, areas: -1, extend: false, weekCount: 53, areaCount: 4)
        XCTAssertEqual(c, YearCursor(area: 0, week: 0, anchor: 0))
        c.move(weeks: 1, areas: 0, extend: false, weekCount: 53, areaCount: 4)
        c.move(weeks: 1, areas: 0, extend: true, weekCount: 53, areaCount: 4)
        c.move(weeks: 1, areas: 0, extend: true, weekCount: 53, areaCount: 4)
        XCTAssertEqual(c.weeks, 1...3)
        c.move(weeks: 0, areas: 1, extend: false, weekCount: 53, areaCount: 4)
        XCTAssertEqual(c.weeks, 1...3, "another area, the same weeks")
        XCTAssertEqual(c.area, 1)
        c.move(weeks: 100, areas: 9, extend: false, weekCount: 53, areaCount: 4)
        XCTAssertEqual(c, YearCursor(area: 3, week: 52, anchor: 52))
    }

    func testWeeksAndDaysLineUp() {
        let scale = YearScale(first: LocalDay("2026-12-28"), weeks: 53, width: 530)
        XCTAssertEqual(scale.x(LocalDay("2026-12-28")), 0)
        XCTAssertEqual(scale.x(LocalDay("2027-01-04")), 10)
        XCTAssertEqual(scale.span(LocalDay("2027-01-04"), LocalDay("2027-01-10")).width, 10, accuracy: 0.001)
        XCTAssertEqual(scale.index(at: -5), 0)
        XCTAssertEqual(scale.index(at: 9.9), 0)
        XCTAssertEqual(scale.index(at: 10), 1)
        XCTAssertEqual(scale.index(at: 900), 52)
    }

    func testWhichYearOpens() {
        func day(_ y: Int, _ m: Int) -> Date { Calendar.current.date(from: DateComponents(year: y, month: m, day: 10))! }
        XCTAssertEqual(YearView.usualYear(now: day(2026, 12), active: nil), 2027)
        XCTAssertEqual(YearView.usualYear(now: day(2027, 3), active: nil), 2027)
        XCTAssertEqual(YearView.years(now: day(2027, 6), active: 2027), [2027])
        XCTAssertEqual(YearView.years(now: day(2027, 11), active: 2027), [2027, 2028])
    }

    func testWhatHappensInAWeek() {
        let march = plan.happening(from: LocalDay("2027-03-08"), to: LocalDay("2027-03-14"))
        XCTAssertEqual(march.first?.words, "Lisbon with Sam, 6 to 13 March")
        XCTAssertEqual(march.first?.away, true)
        XCTAssertEqual(YearText.week(LocalDay("2026-12-28")), "28 December to 3 January")
        plan.dates = SampleYear.crowdedCalendar(plan.dates)
        let newYear = plan.happening(from: LocalDay("2026-12-28"), to: LocalDay("2027-01-03"))
        XCTAssertEqual(newYear.map(\.title), ["New Year’s Eve", "New Year’s Day"], "in three calendars, shown once")
        XCTAssertEqual(YearText.hours(1770), "29.5 h")
    }
}

/// How far a pretend stroke has got.
@Observable @MainActor
private final class Stroke { var end = 0 }

/// Renders the Year screens to images, light and dark, with real buttons and
/// menus in them. Run with TEST_RUNNER_GALLERY_DIR=<folder> to keep them.
@MainActor
final class YearGalleryTests: XCTestCase {
    private var plan: YearPlan!
    private var model: AppModel!

    override func setUp() async throws {
        plan = try SampleYear.load().view
        model = AppModel(
            calendarStore: InMemoryCalendarStore(calendars: []),
            cache: PlannerCache(directory: FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")), offline: true
        )
    }

    private func image(_ view: some View, _ size: CGSize, dark: Bool) throws -> NSBitmapImageRep {
        let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height).background(Color.pageBackground).environment(model))
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        window.contentView = host
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        window.close()
        return rep
    }

    private func save(_ rep: NSBitmapImageRep, _ name: String) throws {
        let dir = ProcessInfo.processInfo.environment["GALLERY_DIR"].map { URL(filePath: $0) } ?? FileManager.default.temporaryDirectory.appending(path: "PlannerYearGallery")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: dir.appending(path: "\(name).png"))
    }

    private func page(_ mode: YearView.Mode, week: Int, brush: PaceLevel? = nil) -> some View {
        YearPageContent(plan: model.year.plan ?? plan, mode: mode, cursor: .constant(YearCursor(area: 1, week: week, anchor: week)), brush: .constant(brush))
    }

    func testRenderYear() throws {
        let trip = try XCTUnwrap(plan.weekIndex(of: LocalDay("2027-03-08")))
        let full = try XCTUnwrap(plan.weekIndex(of: LocalDay("2027-10-11")))
        for dark in [false, true] {
            let s = dark ? "dark" : "light"
            model.year.show(plan)
            try save(image(page(.year, week: full), CGSize(width: 1180, height: 800), dark: dark), "year-\(s)")
            try save(image(page(.month, week: trip), CGSize(width: 1180, height: 800), dark: dark), "month-\(s)")
            try save(image(page(.week, week: trip), CGSize(width: 1180, height: 800), dark: dark), "week-\(s)")
            try save(image(page(.later, week: trip), CGSize(width: 1180, height: 800), dark: dark), "later-\(s)")
        }
        try save(image(page(.year, week: trip, brush: .push), CGSize(width: 700, height: 1250), dark: false), "year-narrow")

        var crowded: YearPlan = plan
        crowded.dates = SampleYear.crowdedCalendar(plan.dates)
        model.year.show(crowded)
        for dark in [false, true] { try save(image(page(.year, week: 0), CGSize(width: 1180, height: 800), dark: dark), "year-crowded-\(dark ? "dark" : "light")") }

        var fresh: YearPlan = plan
        fresh.started = false
        fresh.items = []
        fresh.dates = []
        fresh.weekNotes = []
        fresh.standOut = []
        model.year.show(fresh)
        try save(image(page(.year, week: 0), CGSize(width: 1180, height: 700), dark: false), "year-new")
        try save(image(page(.later, week: 0), CGSize(width: 1180, height: 700), dark: false), "later-empty")
    }

    /// Eight areas at their widest, redrawn as a stroke moves: it should keep up with the pointer.
    func testPaintingKeepsUpWithThePointer() throws {
        var big: YearPlan = plan
        big.dates = (0..<3).reduce(plan.dates) { dates, _ in SampleYear.crowdedCalendar(dates) }
        for n in 0..<4 {
            var area = plan.areas[n % plan.areas.count]
            area.id = "extra-\(n)"
            big.areas.append(area)
            big.pace[area.id] = plan.pace[plan.areas[n % plan.areas.count].id]
        }
        struct Painting: View {
            let plan: YearPlan
            let stroke: Stroke
            var body: some View {
                var plan = plan
                for week in 0...stroke.end { plan.pace[plan.areas[0].id]?.levels[week] = .push }
                return YearWall(plan: plan, width: 1400, cursor: .constant(YearCursor(week: stroke.end)), brush: .constant(.push))
            }
        }
        let stroke = Stroke()
        let size = CGSize(width: 1400, height: 700)
        let host = NSHostingView(rootView: Painting(plan: big, stroke: stroke).frame(width: size.width, height: size.height))
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.layoutIfNeeded()
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let clock = ContinuousClock()
        let took = clock.measure {
            for week in 1...40 {
                stroke.end = week
                host.layoutSubtreeIfNeeded()
                host.cacheDisplay(in: host.bounds, to: rep)
            }
        }
        window.close()
        let each = Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15
        print("YEAR-PAINT ms per step: \(each / 40)")
        XCTAssertLessThan(each / 40, 250, "drawn in software on a busy machine; usually 15 to 40 ms")
    }
}
