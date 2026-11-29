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
}
