import PlannerKit
import XCTest

@MainActor
final class AppModelTests: XCTestCase {
    private func model() -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")
        return AppModel(calendarStore: InMemoryCalendarStore(calendars: []), cache: PlannerCache(directory: dir), offline: true)
    }

    private func state(tasks: [PlannerTask], events: [CalEvent]) throws -> AppState {
        let base = """
        {"tasks":[],"events":[],"settings":{"timezone":"UTC","timezoneConfirmed":true,"workStart":"09:00","workEnd":"17:00","workDays":[1,2,3,4,5],"maxBlockMin":120,"horizonDays":14},
         "google":{"configured":false,"connected":false,"lastSyncAt":null,"error":null}}
        """
        var s = try PlannerJSON.decoder().decode(AppState.self, from: Data(base.utf8))
        s.tasks = tasks
        s.events = events
        return s
    }

    private func task(_ id: String, status: TaskStatus = .todo) throws -> PlannerTask {
        try PlannerJSON.decoder().decode(PlannerTask.self, from: Data(#"{"id":"\#(id)","title":"Task \#(id)","notes":"","status":"\#(status.rawValue)","priority":2,"estimateMin":60,"dueAt":null,"createdAt":"2026-11-20T10:00:00.000Z","completedAt":null}"#.utf8))
    }

    private func block(_ id: String, task: String, start: Date, minutes: Int, outcome: String? = nil) throws -> CalEvent {
        let f = { PlannerJSON.format($0) }
        let json = #"{"id":"\#(id)","title":"Block","notes":"","startAt":"\#(f(start))","endAt":"\#(f(start.addingTimeInterval(Double(minutes) * 60)))","allDay":false,"taskId":"\#(task)","googleId":null,"externalId":null,"source":"local","outcome":\#(outcome.map { "\"\($0)\"" } ?? "null")}"#
        return try PlannerJSON.decoder().decode(CalEvent.self, from: Data(json.utf8))
    }

    func testBlocksToReviewAreRecentUnmarkedBlocksWithOpenWork() throws {
        let m = model()
        let now = Date()
        m.restore(try state(
            tasks: [try task("open"), try task("done", status: .done)],
            events: [
                try block("ended", task: "open", start: now.addingTimeInterval(-3 * 3600), minutes: 60),
                try block("marked", task: "open", start: now.addingTimeInterval(-5 * 3600), minutes: 60, outcome: "done"),
                try block("finished-task", task: "done", start: now.addingTimeInterval(-4 * 3600), minutes: 60),
                try block("ahead", task: "open", start: now.addingTimeInterval(3600), minutes: 60),
                try block("old", task: "open", start: now.addingTimeInterval(-5 * 86_400), minutes: 60),
            ]
        ))
        XCTAssertEqual(m.blocksToReview(now: now).map(\.id), ["ended"])
    }

    func testNextBlockIsTheSoonestUnfinishedOneAndFollowsNewState() throws {
        let m = model()
        let now = Date()
        m.restore(try state(tasks: [try task("t")], events: [
            try block("later", task: "t", start: now.addingTimeInterval(5 * 3600), minutes: 60),
            try block("past", task: "t", start: now.addingTimeInterval(-5 * 3600), minutes: 60),
            try block("soon", task: "t", start: now.addingTimeInterval(3600), minutes: 30),
        ]))
        let t = try task("t")
        XCTAssertEqual(m.nextBlock(for: t)?.id, "soon")
        XCTAssertEqual(m.remainingMinutes(t), 0, "90 booked minutes cover the 60 estimated")
        m.restore(try state(tasks: [t], events: []))
        XCTAssertNil(m.nextBlock(for: t), "the index is rebuilt when the state changes")
        XCTAssertEqual(m.remainingMinutes(t), 60)
    }

    func testParkedTasksStayOffTheOpenListsAndTheBoard() throws {
        let m = model()
        m.restore(try state(tasks: [try task("open"), try task("idea", status: .someday), try task("held", status: .waiting)], events: []))
        XCTAssertEqual(m.openTasks.map(\.id), ["open"])
        XCTAssertEqual(m.somedayTasks.map(\.id), ["idea"])
        XCTAssertEqual(m.overdue.map(\.id), [])
        for column in AppModel.BoardColumn.allCases {
            XCTAssertFalse(m.board(column).contains { $0.id == "idea" }, "parked task shown under \(column.rawValue)")
        }
    }

    func testMorningSuggestsPlanningTheDayFirst() {
        let morning = Calendar.current.date(bySettingHour: 8, minute: 0, second: 0, of: Date())!
        UserDefaults.standard.removeObject(forKey: "routine.planDay.lastDone")
        Router.Flow.syncedDays = [:]
        XCTAssertEqual(Router.Flow.forNow(now: morning, review: 2, chase: 0).first, .planDay)
    }

    func testARoutineFinishedOnAnotherDeviceCountsAsDone() {
        let now = Date()
        Router.Flow.syncedDays = ["wrapUp": Router.Flow.ymd(now)]
        XCTAssertTrue(Router.Flow.wrapUp.isDone(now: now))
        Router.Flow.syncedDays = [:]
    }

    func testServerInsightsBecomeTheWeekShownWithItsTips() throws {
        let m = model()
        let json = #"{"weekStart":"2026-11-23","days":[{"date":"2026-11-23","count":2}],"total":2,"lastWeekTotal":1,"minutesDone":90,"byProject":[{"projectId":null,"name":null,"count":2,"minutes":90,"kept":1,"missed":0}],"blocksKept":1,"blocksMissed":0,"withDue":0,"onTime":0,"carriedOver":0,"streak":3,"estimates":[{"projectId":null,"name":null,"tasks":3,"estimatedMin":90,"actualMin":150,"ratio":1.67,"typicalMin":50}],"tips":["Server tip."]}"#
        let server = try PlannerJSON.decoder().decode(Insights.self, from: Data(json.utf8))
        let week = WeekInsights(server, model: m)
        XCTAssertEqual(week.total, 2)
        XCTAssertEqual(week.change, 1)
        XCTAssertEqual(week.estimates.first?.typicalMin, 50)
        XCTAssertEqual(week.worthNoticing, ["Server tip."])
        XCTAssertEqual(Calendar.current.component(.day, from: week.weekStart), 23)
    }

    func testShowingAChangeBeforeTheServerConfirmsCanBeUndone() throws {
        let m = model()
        m.restore(try state(tasks: [try task("t1")], events: []))
        let saved = m.showBeforeSync { Outbox.apply(.updateTask(id: "t1", patch: TaskPatch(status: .done)), to: &$0) }
        XCTAssertEqual(m.state?.tasks.first?.status, .done)
        m.restore(saved)
        XCTAssertEqual(m.state?.tasks.first?.status, .todo)
    }

    func testTodaysYearLineIsOnlyShownOnTheDayItWasMade() throws {
        let year = try SampleYear.load().today
        let now = Date()
        XCTAssertFalse(year.today.isEmpty)
        XCTAssertEqual(AppModel.yearLine(year, syncedAt: now, now: now), year.today)
        XCTAssertNil(AppModel.yearLine(year, syncedAt: nil, now: now))
        XCTAssertNil(AppModel.yearLine(year, syncedAt: now.addingTimeInterval(-86_400), now: now), "yesterday's line names yesterday's work")
        XCTAssertNil(AppModel.yearLine(nil, syncedAt: now, now: now))
    }

    func testTimeBookedForAGoalIsFoundByDay() throws {
        let m = model()
        var paint = try task("paint")
        paint.goalId = "goal-1"
        let evening = try XCTUnwrap(PlannerJSON.parseDate("2027-03-02T19:00:00.000Z"))
        m.restore(try state(tasks: [paint, try task("chores")], events: [
            try block("b1", task: "paint", start: evening, minutes: 60),
            try block("b2", task: "chores", start: evening, minutes: 60),
        ]))
        XCTAssertEqual(m.yearBlocks(on: LocalDay("2027-03-02")).map(\.event.id), ["b1"])
        XCTAssertEqual(m.yearBlocks(on: LocalDay("2027-03-03")).count, 0)
    }
}
