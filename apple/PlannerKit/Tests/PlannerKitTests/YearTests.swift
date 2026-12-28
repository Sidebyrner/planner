import XCTest
@testable import PlannerKit

/// The year plan: reading what the server sends, keeping changes until they arrive, and sending
/// the rest of the year's dates. The fixture is written by the server's own tests (test/year-fixture.test.ts).
@MainActor
final class YearTests: XCTestCase {
    struct Sample: Decodable {
        var view: YearPlan
        var today: YearToday
    }

    static let fixture = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/year-2027.json")

    var current = date("2026-12-28T15:00:00Z")
    var stub: StubTransport!
    var calendar: InMemoryCalendarStore!
    var dir: URL!

    override func setUp() async throws {
        stub = StubTransport()
        calendar = InMemoryCalendarStore(calendars: [CalendarInfo(id: "home", title: "Home", source: "iCloud"), CalendarInfo(id: "work", title: "Work", source: "iCloud")])
        dir = FileManager.default.temporaryDirectory.appending(path: "PlannerKitTests-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: dir)
    }

    func sample() throws -> Sample {
        try PlannerJSON.decoder().decode(Sample.self, from: Data(contentsOf: Self.fixture))
    }

    func engine(bridge: Bool = true) -> SyncEngine {
        SyncEngine(
            api: PlannerAPI(baseURL: URL(string: "https://planner.test")!, token: "t", transport: stub),
            calendar: calendar, cache: PlannerCache(directory: dir),
            options: .init(isCalendarBridge: bridge, device: DeviceIdentity(id: "mac", name: "Mac")),
            now: { [unowned self] in self.current }
        )
    }

    /// Answers every change with `outcome`, and the plan.
    func serverSaves(_ outcome: String = #"{"index":0,"ok":true}"#) throws {
        let view = String(decoding: try PlannerJSON.encoder().encode(try sample().view), as: UTF8.self)
        stub.on("POST", "/api/year/2027/changes") { request in
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let results = Array(repeating: outcome, count: (body["changes"] as! [Any]).count).joined(separator: ",")
            return (200, #"{"results":[\#(results)],"year":\#(view)}"#)
        }
    }

    // MARK: Reading

    func testReadsTheYearTheServerSends() throws {
        let view = try sample().view
        XCTAssertEqual(view.weeks.count, 53)
        XCTAssertEqual(view.weeks.first?.weekStart, LocalDay("2026-12-28"))
        XCTAssertEqual(view.areas.map(\.name), ["Home", "Making", "Body", "People"])
        for area in view.areas { XCTAssertEqual(view.pace[area.id]?.levels.count, 53) }
        XCTAssertEqual(view.goals.map(\.title), ["Walk a long trail over a weekend", "Learn to sail", "Pottery fair stall", "Plant the raised beds"])
        XCTAssertEqual(view.level("area-making", try XCTUnwrap(view.weekIndex(of: LocalDay("2027-06-09")))), .push)
        XCTAssertEqual(view.focus(in: LocalDay("2027-01-04")), "Pottery fair stall")
        XCTAssertEqual(view.dates.map(\.away), [false, true])
        XCTAssertEqual(view.weeks.filter { !$0.fits }.map(\.weekStart), [LocalDay("2027-10-11")])
        XCTAssertLessThanOrEqual(view.standOut.count, 3)
    }

    func testADateInSeveralCalendarsIsShownOnce() throws {
        func date(_ id: String, _ title: String, _ start: String, _ end: String? = nil, away: Bool = false, counts: String? = nil) -> YearDate {
            var d = view.dates[0]
            (d.id, d.title, d.startDate, d.endDate, d.away, d.counts) = (id, title, LocalDay(start), LocalDay(end ?? start), away, counts)
            return d
        }
        var view = try sample().view
        view.dates = [
            date("a1", "New Year’s Day", "2027-01-01"), date("b1", "New Year's Day", "2027-01-01"), date("c1", "NEW YEARS DAY", "2027-01-01"),
            date("a2", "New Year’s Day", "2027-12-31"),
            date("a3", "Lake cabin", "2027-07-02", "2027-07-05"), date("b3", "Lake Cabin", "2027-07-02", "2027-07-05", away: true),
            date("a4", "Lake cabin", "2027-07-02", "2027-07-04"),
            date("a5", "🎉", "2027-05-01"), date("b5", "🎂", "2027-05-01"),
            date("a6", "Bin day", "2027-05-03", counts: "hide"),
        ]
        XCTAssertEqual(view.calendarDates().map(\.id), ["a1", "a2", "b3", "a4", "a5", "b5"], "the copy that takes days off wins")
        XCTAssertEqual(view.calendarDates(from: LocalDay("2027-07-05"), to: LocalDay("2027-07-11")).map(\.id), ["b3"])

        // Time off you put on the calendar comes back as a date too.
        let rest = try XCTUnwrap(view.items.first { $0.kind == .off && $0.status == .thisYear })
        view.dates = [date("own", rest.title, try XCTUnwrap(rest.startDate).text, rest.endDate?.text, away: true)]
        XCTAssertEqual(view.calendarDates(), [])
    }

    func testAnUnknownKindOrColourDoesNotLoseTheYear() throws {
        var json = try String(contentsOf: Self.fixture, encoding: .utf8)
        json = json.replacingOccurrences(of: #""kind": "habit""#, with: #""kind": "ritual""#).replacingOccurrences(of: #""color": "rose""#, with: #""color": "tartan""#)
        let view = try PlannerJSON.decoder().decode(Sample.self, from: Data(json.utf8)).view
        XCTAssertEqual(view.items.first { $0.id.hasPrefix("habit") }?.kind, .other)
        XCTAssertEqual(view.areas.last?.color, .slate)
    }

    func testStateKnowsWhetherTheServerPlansYears() throws {
        func state(_ extra: String) throws -> AppState {
            let json = Fixture.state.trimmingCharacters(in: .whitespacesAndNewlines).dropLast() + extra + "}"
            return try PlannerJSON.decoder().decode(AppState.self, from: Data(json.utf8))
        }
        let older = try state("")
        XCTAssertFalse(older.hasYear)
        let none = try state(#", "year": null"#)
        XCTAssertTrue(none.hasYear)
        XCTAssertNil(none.year)
        let planned = try state(#", "year": {"year":2027,"today":"Today is for: Raised beds · 1 h at 7 PM.","focus":null,"goals":[],"card":null,"somethingNew":[1]}"#)
        XCTAssertEqual(planned.year?.today, "Today is for: Raised beds · 1 h at 7 PM.")
        // A year this app can't read never costs the tasks and calendar.
        XCTAssertEqual(try state(#", "year": {"shape":"different"}"#).tasks.count, 1)

        // The saved copy remembers both, for opening offline.
        let cache = PlannerCache(directory: dir)
        for s in [older, none, planned] {
            try cache.saveState(s)
            XCTAssertEqual(cache.loadState(), s)
        }
    }

    func testDaySums() {
        XCTAssertEqual(LocalDay("2027-01-01").monday, LocalDay("2026-12-28"))
        XCTAssertEqual(LocalDay("2027-01-03").monday, LocalDay("2026-12-28"))
        XCTAssertEqual(LocalDay("2027-03-14").adding(days: 1), LocalDay("2027-03-15"), "a clock change isn't a day")
        XCTAssertEqual(LocalDay("2027-01-01").days(to: LocalDay("2027-12-31")), 364)
        XCTAssertEqual(LocalDay(date("2027-01-01T03:00:00Z"), in: TimeZone(identifier: "America/New_York")!), LocalDay("2026-12-31"))
    }

    // MARK: Changes that wait

    func testChangesMadeOfflineSurviveARelaunchAndGoOutInOrder() async throws {
        stub.on("POST", "/api/year/2027/changes") { _ in throw URLError(.notConnectedToInternet) }
        let first = engine()
        first.enqueue([PendingYearChange(.pace(areaId: "area-home", from: LocalDay("2027-02-01"), to: LocalDay("2027-02-15"), level: .push), year: 2027, madeAt: current)])
        first.enqueue([PendingYearChange(.showSlots(false), year: 2027, madeAt: current.addingTimeInterval(5))])
        do {
            try await first.flushYear()
            XCTFail("offline should throw")
        } catch {}

        // A new launch reads the queue from disk.
        let second = engine()
        XCTAssertEqual(second.cache.loadYearOutbox().count, 2)
        try serverSaves()
        let report = try await second.flushYear()
        XCTAssertEqual(report.view?.year, 2027)
        XCTAssertEqual(report.refused, [])
        XCTAssertTrue(second.cache.loadYearOutbox().isEmpty)

        let sent = try stub.lastBody("POST", "/api/year/2027/changes")
        let changes = sent["changes"] as! [[String: Any]]
        XCTAssertEqual(changes.map { $0["kind"] as? String }, ["pace", "plan"])
        XCTAssertEqual(changes[0]["level"] as? Int, 3)
        XCTAssertEqual(changes[0]["at"] as? String, "2026-12-28T15:00:00.000Z")
        XCTAssertNil(changes[0]["drafted"])
        XCTAssertEqual(sent["sentAt"] as? String, "2026-12-28T15:00:00.000Z")
    }

    func testARefusedChangeIsExplainedAndNeverBlocksTheRest() async throws {
        try serverSaves(#"{"index":0,"ok":false,"error":"No area with id gone."}"#)
        let e = engine()
        e.enqueue([PendingYearChange(.pace(areaId: "gone", from: LocalDay("2027-02-01"), to: LocalDay("2027-02-01"), level: .slow), year: 2027)])
        let report = try await e.flushYear()
        XCTAssertEqual(report.refused, ["No area with id gone."])
        XCTAssertTrue(e.cache.loadYearOutbox().isEmpty)

        // One that failed on the server's side is kept for next time, without trying forever.
        try serverSaves(#"{"index":0,"ok":false,"error":"Try it again.","retry":true}"#)
        e.enqueue([PendingYearChange(.showSlots(true), year: 2027)])
        _ = try await e.flushYear()
        XCTAssertEqual(e.cache.loadYearOutbox().count, 1)
    }

    func testAChangeFromANewerAppIsKeptAndSentWhole() async throws {
        let cache = PlannerCache(directory: dir)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let json = #"[{"id":"\#(UUID().uuidString)","madeAt":"2027-01-02T10:00:00.000Z","year":2027,"change":{"kind":"answer","key":"energy","value":{"words":["a",1.5,null,true]}}}]"#
        try Data(json.utf8).write(to: dir.appending(path: "year-outbox.json"))
        XCTAssertEqual(cache.loadYearOutbox().count, 1)
        try serverSaves()
        try await engine().flushYear()
        let change = (try stub.lastBody("POST", "/api/year/2027/changes")["changes"] as! [[String: Any]])[0]
        XCTAssertEqual(change["key"] as? String, "energy")
        XCTAssertEqual((change["value"] as? [String: Any])?["words"] as? NSArray, ["a", 1.5, NSNull(), true])
    }

    func testAnOrdinarySyncSendsWaitingYearChangesAndIsNotStoppedByThem() async throws {
        stub.on("GET", "/api/state") { _ in (200, Fixture.state) }
        try serverSaves()
        let e = engine(bridge: false)
        e.enqueue([PendingYearChange(.showSlots(false), year: 2027)])
        let report = try await e.sync()
        XCTAssertEqual(report.year?.year, 2027)
        XCTAssertNotNil(report.state)

        stub.on("POST", "/api/year/2027/changes") { _ in (500, #"{"error":"broken"}"#) }
        e.enqueue([PendingYearChange(.showSlots(true), year: 2027)])
        let second = try await e.sync()
        XCTAssertNotNil(second.state, "trouble with the year doesn't stop the rest")
        XCTAssertEqual(e.cache.loadYearOutbox().count, 1)
    }

    // MARK: Dates

    func testSendsOnlyWholeDaysAndLongEventsAndNeverPlannersOwn() async throws {
        stub.on("PUT", "/api/year/2027/dates") { _ in (200, #"{"kept":2,"removed":0}"#) }
        var local = Calendar(identifier: .gregorian)
        local.timeZone = .current
        func day(_ m: Int, _ d: Int, _ h: Int = 0) -> Date { local.date(from: DateComponents(year: 2027, month: m, day: d, hour: h))! }
        let planner = try calendar.plannerCalendarID(create: true)!
        calendar.items = [
            DeviceEvent(identifier: "trip", calendarID: "home", title: "Lisbon with Sam", start: day(8, 6), end: day(8, 14), allDay: true),
            DeviceEvent(identifier: "camp", calendarID: "home", title: "Camping", start: day(9, 3, 17), end: day(9, 5, 12)),
            DeviceEvent(identifier: "shift", calendarID: "work", title: "Garden centre", start: day(9, 7, 9), end: day(9, 7, 17)),
            DeviceEvent(identifier: "off", calendarID: planner, title: "Time off", start: day(5, 17), end: day(5, 24), allDay: true),
            DeviceEvent(identifier: "old", calendarID: "home", title: "Last year", start: day(1, 1).addingTimeInterval(-60 * 86_400), end: day(1, 1).addingTimeInterval(-59 * 86_400), allDay: true),
        ] + (0..<5).map { DeviceEvent(identifier: "bins", calendarID: "home", title: "Bins", start: day(3, 1 + $0 * 7), end: day(3, 2 + $0 * 7), allDay: true, isRecurring: true) }

        let e = engine()
        let sent = await e.sendYearDates(2027)
        XCTAssertTrue(sent)
        let body = try stub.lastBody("PUT", "/api/year/2027/dates")
        let dates = body["dates"] as! [[String: String]]
        XCTAssertEqual(dates.map { $0["title"] }, ["Lisbon with Sam", "Camping"])
        XCTAssertEqual(dates[0]["startDate"], "2027-08-06")
        XCTAssertEqual(dates[0]["endDate"], "2027-08-13")
        XCTAssertEqual(dates[1]["endDate"], "2027-09-05")
        XCTAssertEqual(Set(dates[0].keys), ["id", "title", "startDate", "endDate"], "no notes or places")

        // Once a day, unless asked.
        let again = await e.sendYearDates(2027)
        XCTAssertFalse(again)
        current = current.addingTimeInterval(90_000)
        let nextDay = await e.sendYearDates(2027)
        XCTAssertTrue(nextDay)
        let forced = await e.sendYearDates(2027, maxAge: 0)
        XCTAssertTrue(forced)
        // A device that isn't the calendar bridge stays out of it.
        let other = await engine(bridge: false).sendYearDates(2027, maxAge: 0)
        XCTAssertFalse(other)
    }
}
