import Foundation
@testable import PlannerKit
import XCTest

final class DayMathTests: XCTestCase {
    func testFreeGapsSkipBusyTimeAndShortStretches() {
        let cal = Calendar.current
        let now = cal.date(bySettingHour: 13, minute: 0, second: 0, of: Date())!
        let at = { (h: Int, m: Int) in cal.date(bySettingHour: h, minute: m, second: 0, of: now)! }
        let events = [
            CalEvent(id: "a", title: "A", startAt: at(14, 0), endAt: at(15, 0)),
            CalEvent(id: "b", title: "B", startAt: at(15, 10), endAt: at(16, 0)),
            CalEvent(id: "c", title: "All day", startAt: at(0, 0), endAt: at(23, 59), allDay: true),
        ]
        let gaps = DayMath.freeGaps(events: events, settings: nil, minMinutes: 30, now: now)
        XCTAssertEqual(gaps.first?.start, at(13, 0))
        XCTAssertEqual(gaps.first?.end, at(14, 0))
        XCTAssertFalse(gaps.contains { $0.start == at(15, 0) }, "10 minutes is too short")
        XCTAssertEqual(gaps[1].start, at(16, 0))
    }

    func testFreeGapsLookThroughEventsShownAsFree() {
        let cal = Calendar.current
        let now = cal.date(bySettingHour: 13, minute: 0, second: 0, of: Date())!
        let at = { (h: Int, m: Int) in cal.date(bySettingHour: h, minute: m, second: 0, of: now)! }
        var shift = CalEvent(id: "s", title: "Shift", startAt: at(14, 0), endAt: at(18, 0), source: .device)
        XCTAssertEqual(DayMath.freeGaps(events: [shift], settings: nil, minMinutes: 30, now: now).first?.end, at(14, 0))
        shift.free = true
        XCTAssertNotEqual(DayMath.freeGaps(events: [shift], settings: nil, minMinutes: 30, now: now).first?.end, at(14, 0))
        shift.free = false
        shift.calendarFree = true
        XCTAssertTrue(shift.showsFree)
        var block = CalEvent(id: "b", title: "Block", startAt: at(14, 0), endAt: at(15, 0), taskId: "t")
        block.free = true
        XCTAssertFalse(block.showsFree, "Planner's own blocks always count")
    }

    func testDecodesFreeFlagsAndSendsCalendarFree() throws {
        let json = #"{"id":"e","title":"Shift","startAt":"2026-12-08T15:00:00.000Z","endAt":"2026-12-08T23:00:00.000Z","source":"device","free":true,"calendarFree":false}"#
        let e = try PlannerJSON.decoder().decode(CalEvent.self, from: Data(json.utf8))
        XCTAssertTrue(e.free)
        XCTAssertTrue(e.showsFree)
        let device = DeviceEvent(identifier: "x", calendarID: "c", title: "Shift", start: e.startAt, end: e.endAt, isFree: true)
        let body = String(decoding: try PlannerJSON.encoder().encode(MirroredEvent(device)), as: UTF8.self)
        XCTAssertTrue(body.contains(#""free":true"#))
    }
}
