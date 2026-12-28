import PlannerKit
import XCTest

/// The source list (Mac, iPad) and the tabs (iPhone) staying in step through the router.
@MainActor
final class NavigationTests: XCTestCase {
    func testTabsAndShortcutsLandOnTheMatchingSourceListRow() {
        let router = Router()
        router.splitLayout = true
        router.go(.tasks)
        XCTAssertEqual(router.selection, .tasks(.all))
        router.go(.projects)
        XCTAssertEqual(router.selection, .projects)
        router.go(.inbox)
        XCTAssertEqual(router.selection, .inbox)
        // The calendar is always beside the list, so it isn't a row of its own.
        router.go(.calendar)
        XCTAssertEqual(router.place, .today)
        XCTAssertEqual(router.selection, .today)
    }

    func testCalendarTabStaysOnCalendarOnIPhone() {
        let router = Router()
        router.splitLayout = false
        router.tap(.inbox)
        router.tap(.calendar)
        XCTAssertEqual(router.place, .calendar)
        router.go(.today)
        router.go(.calendar)
        XCTAssertEqual(router.place, .calendar)
        router.follow(.calendar)
        XCTAssertEqual(router.place, .calendar)
    }

    func testPickingARowKeepsTheTabInStep() {
        let router = Router()
        router.selection = .project("p1")
        XCTAssertEqual(router.place, .projects)
        router.selection = .tasks(.someday)
        XCTAssertEqual(router.place, .tasks)
        // Routines has no tab, so the tab stays where it was.
        router.selection = .routines
        XCTAssertEqual(router.place, .tasks)
    }

    func testTheYearIsARowWithoutATab() {
        let router = Router()
        router.splitLayout = true
        router.go(.projects)
        router.selection = .year
        XCTAssertEqual(router.place, .projects, "the tab stays where it was")
        XCTAssertNil(router.sheet)
        router.go(.today)
        XCTAssertEqual(router.selection, .today)
        // It isn't a routine, so the ⌥⌘ numbers stay with the ones people know.
        XCTAssertFalse(Router.Flow.allCases.map(\.title).contains("Year"))
    }

    func testRoutinesIsARowWithASourceListAndASheetWithout() {
        let split = Router()
        split.splitLayout = true
        split.open(.routines)
        XCTAssertNil(split.sheet)
        XCTAssertEqual(split.selection, .routines)

        let tabs = Router()
        tabs.splitLayout = false
        tabs.open(.routines)
        XCTAssertEqual(tabs.sheet?.id, Router.Sheet.routines.id)
    }

    func testOnlyPlannerTaskLinksCountAsDraggedTasks() {
        let items = [
            PlannerLink.task("abc").url.absoluteString,
            "  \(PlannerLink.task("def").url.absoluteString)\n",
            "https://example.com/post",
            "Buy milk",
            PlannerLink.today.url.absoluteString,
        ]
        XCTAssertEqual(AppModel.taskIds(in: items), ["abc", "def"])
        XCTAssertEqual(AppModel.taskIds(in: ["Buy milk"]), [])
    }

    func testSomedayScopeHoldsOnlyParkedTasks() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")
        let m = AppModel(calendarStore: InMemoryCalendarStore(calendars: []), cache: PlannerCache(directory: dir), offline: true)
        let parked = try task("idea", status: .someday)
        let open = try task("open", status: .todo)
        XCTAssertTrue(m.inScope(parked, .someday))
        XCTAssertFalse(m.inScope(open, .someday))
        XCTAssertFalse(TaskScope.bar.contains(.someday), "iPhone's scope bar keeps its four cells")
    }

    private func task(_ id: String, status: TaskStatus) throws -> PlannerTask {
        try PlannerJSON.decoder().decode(PlannerTask.self, from: Data(#"{"id":"\#(id)","title":"Task \#(id)","notes":"","status":"\#(status.rawValue)","priority":2,"estimateMin":60,"dueAt":null,"createdAt":"2026-11-20T10:00:00.000Z","completedAt":null}"#.utf8))
    }
}
