import PlannerKit
import XCTest

@MainActor
final class CalendarTests: XCTestCase {
    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }

    private func date(_ s: String) -> Date { ISO8601DateFormatter().date(from: s)! }

    private func event(_ id: String, _ title: String = "Event", start: String, end: String, allDay: Bool = false, source: String = "local", projectId: String? = nil) throws -> CalEvent {
        let project = projectId.map { #""\#($0)""# } ?? "null"
        let json = #"{"id":"\#(id)","title":"\#(title)","notes":"","startAt":"\#(start)","endAt":"\#(end)","allDay":\#(allDay),"taskId":null,"googleId":null,"externalId":null,"source":"\#(source)","projectId":\#(project)}"#
        return try PlannerJSON.decoder().decode(CalEvent.self, from: Data(json.utf8))
    }

    func testMonthGroupsEachEventUnderEveryDayItTouches() throws {
        let trip = try event("trip", start: "2026-12-03T17:00:00Z", end: "2026-12-05T04:00:00Z")
        let lunch = try event("lunch", start: "2026-12-04T12:00:00Z", end: "2026-12-04T13:00:00Z")
        let holiday = try event("holiday", start: "2026-12-04T00:00:00Z", end: "2026-12-05T00:00:00Z", allDay: true)
        let outside = try event("outside", start: "2027-02-01T09:00:00Z", end: "2027-02-01T10:00:00Z")
        let days = MonthGrid.byDay([lunch, trip, holiday, outside], from: date("2026-11-30T00:00:00Z"), to: date("2027-01-04T00:00:00Z"), calendar: calendar)
        XCTAssertEqual(days[date("2026-12-03T00:00:00Z")]?.map(\.id), ["trip"])
        XCTAssertEqual(days[date("2026-12-04T00:00:00Z")]?.map(\.id), ["holiday", "trip", "lunch"], "all-day first, then by start")
        XCTAssertEqual(days[date("2026-12-05T00:00:00Z")]?.map(\.id), ["trip"], "an event running past midnight shows the next day too")
        XCTAssertNil(days[date("2026-12-06T00:00:00Z")], "days with nothing are left out")
        XCTAssertFalse(days.values.joined().contains { $0.id == "outside" })
    }

    func testZoomKeepsTheHourUnderTheFingersInPlace() {
        // Content 1248 tall (52 an hour), scrolled to 400, fingers 300 down the screen, zoom 2x.
        let offset = ZoomMath.offset(old: 400, anchor: 300, ratio: 2, contentHeight: 2496, viewport: 700)
        XCTAssertEqual((offset + 300) / 2, 400 + 300, accuracy: 0.001, "the content point under the fingers stays under them")
        XCTAssertEqual(ZoomMath.offset(old: 10, anchor: 50, ratio: 0.5, contentHeight: 624, viewport: 700), 0, "never above the top")
        XCTAssertEqual(ZoomMath.offset(old: 1000, anchor: 600, ratio: 2, contentHeight: 2496, viewport: 700), 2496 - 700, "never past the end")
        XCTAssertEqual(ZoomMath.clamp(5), 2.5)
        XCTAssertEqual(ZoomMath.clamp(0.1), 0.5)
    }

    func testEventProjectsAreRememberedAndFollowNewState() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")
        let m = AppModel(calendarStore: InMemoryCalendarStore(calendars: []), cache: PlannerCache(directory: dir), offline: true)
        func state(projectName: String) throws -> AppState {
            let json = """
            {"tasks":[],"events":[],"projects":[{"id":"p","name":"\(projectName)","tag":"p","color":"amber","emoji":"","archived":false,"sortOrder":0,"windows":[],"windowStrict":false}],
             "settings":{"timezone":"UTC","timezoneConfirmed":true,"workStart":"09:00","workEnd":"17:00","workDays":[1,2,3,4,5],"maxBlockMin":120,"horizonDays":14},
             "google":{"configured":false,"connected":false,"lastSyncAt":null,"error":null}}
            """
            return try PlannerJSON.decoder().decode(AppState.self, from: Data(json.utf8))
        }
        let shift = try event("s", "Rosie's shift", start: "2026-12-04T15:50:00Z", end: "2026-12-05T00:30:00Z", source: "device")
        let own = try event("o", start: "2026-12-04T09:00:00Z", end: "2026-12-04T10:00:00Z", projectId: "p")
        m.restore(try state(projectName: "Rosie's"))
        XCTAssertEqual(m.projectFor(shift)?.id, "p", "a mirrored event matched by title")
        XCTAssertEqual(m.projectFor(own)?.id, "p")
        XCTAssertEqual(m.projectFor(shift)?.id, "p", "asked again: same answer")
        m.restore(try state(projectName: "Salud"))
        XCTAssertNil(m.projectFor(shift), "renamed project: the remembered match is dropped")
    }
}
