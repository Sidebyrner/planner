import PlannerKit
import XCTest

@MainActor
final class AddAndInboxTests: XCTestCase {
    private func model(_ tasks: [PlannerTask]) throws -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appending(path: "PlannerTests-\(UUID().uuidString)")
        let m = AppModel(calendarStore: InMemoryCalendarStore(calendars: []), cache: PlannerCache(directory: dir), offline: true)
        let base = """
        {"tasks":[],"events":[],"settings":{"timezone":"UTC","timezoneConfirmed":true,"workStart":"09:00","workEnd":"17:00","workDays":[1,2,3,4,5],"maxBlockMin":120,"horizonDays":14},
         "google":{"configured":false,"connected":false,"lastSyncAt":null,"error":null}}
        """
        var s = try PlannerJSON.decoder().decode(AppState.self, from: Data(base.utf8))
        s.tasks = tasks
        m.restore(s)
        return m
    }

    private func task(_ id: String, _ title: String, status: TaskStatus = .todo, waitingOn: String? = nil) throws -> PlannerTask {
        let waiting = waitingOn.map { #","waitingOn":"\#($0)""# } ?? ""
        return try PlannerJSON.decoder().decode(PlannerTask.self, from: Data(#"{"id":"\#(id)","title":"\#(title)","notes":"","status":"\#(status.rawValue)","priority":2,"estimateMin":30,"dueAt":null,"createdAt":"2026-11-20T10:00:00.000Z","completedAt":null\#(waiting)}"#.utf8))
    }

    private func thread(important: Bool? = nil, flagged: Bool? = nil) throws -> InboxThread {
        var json = #"{"id":"\#(UUID().uuidString)","subject":"Hi","snippet":"","lastAt":"2026-12-01T10:00:00.000Z","unread":false,"messageCount":1"#
        if let important { json += #","important":\#(important)"# }
        if let flagged { json += #","flagged":\#(flagged)"# }
        return try PlannerJSON.decoder().decode(InboxThread.self, from: Data((json + "}").utf8))
    }

    private func person(_ threads: [InboxThread], tasks: [String] = []) throws -> InboxPerson {
        var p = try PlannerJSON.decoder().decode(InboxPerson.self, from: Data(#"{"email":"sam@example.com","name":"Sam","lastAt":"2026-12-01T10:00:00.000Z","unread":0,"threads":[],"taskIds":[]}"#.utf8))
        p.threads = threads
        p.taskIds = tasks
        return p
    }

    func testPriorityKeepsImportantStarredAndWaitingPeople() throws {
        let m = try model([try task("w", "Hear back on quote", status: .waiting, waitingOn: "Sam"), try task("t", "Plain task")])
        XCTAssertTrue(m.isPriority(try person([try thread(important: true)])), "Gmail Important")
        XCTAssertTrue(m.isPriority(try person([try thread(flagged: true)])), "starred")
        XCTAssertTrue(m.isPriority(try person([try thread()], tasks: ["w"])), "waiting on them")
        XCTAssertFalse(m.isPriority(try person([try thread(important: false)], tasks: ["t"])), "an ordinary task isn't priority")
        XCTAssertFalse(m.isPriority(try person([try thread()])), "an older server without the field falls back to starred + waiting")
    }

    func testSearchIgnoresProjectAndPersonWords() {
        XCTAssertEqual(AppModel.searchWords("Call Dana #rosies @sam"), ["call", "dana"])
    }

    func testMatchingTasksFindsOpenAndWaitingWork() throws {
        let m = try model([
            try task("a", "Restock bar napkins"),
            try task("b", "Napkin order follow-up", status: .waiting, waitingOn: "Vendor"),
            try task("c", "Old napkin idea", status: .done),
            try task("d", "Taxes"),
        ])
        XCTAssertEqual(Set(m.matchingTasks("napkin").map(\.id)), ["a", "b"])
        XCTAssertEqual(m.matchingTasks("napkin #rosies", limit: 1).count, 1)
        XCTAssertEqual(m.matchingTasks("#rosies"), [], "only a tag typed: nothing to search for")
    }

    func testTheDockFilesWhatsAddedOnAProjectPageUnderIt() throws {
        let project = try PlannerJSON.decoder().decode(Project.self, from: Data(#"{"id":"p","name":"Rosie's","tag":"rosies","color":"amber","emoji":"","archived":false,"sortOrder":0,"windows":[],"windowStrict":false}"#.utf8))
        XCTAssertEqual(AddDock.captureLine(" Restock napkins 10m ", project: project), "Restock napkins 10m #rosies")
        XCTAssertEqual(AddDock.captureLine("Call Dana #home", project: project), "Call Dana #home", "a #project typed wins")
        XCTAssertEqual(AddDock.captureLine("Call Dana", project: nil), "Call Dana")
        XCTAssertEqual(AddDock.captureLine("  ", project: project), "")
    }

    func testLengthGuessesComeFromSimilarFinishedTasksAndFollowNewData() throws {
        func sized(_ id: String, _ title: String, _ minutes: Int) throws -> PlannerTask {
            var t = try task(id, title, status: .done)
            t.estimateMin = minutes
            return t
        }
        let fresh = try task("n", "Invoice the Salud client") // on the default 30
        let m = try model([fresh, try sized("a", "Invoice Rosie's", 20), try sized("b", "Invoice Freddy", 20)])
        XCTAssertEqual(m.likelyMinutes(fresh), 20, "two finished invoices took 20")
        XCTAssertEqual(m.likelyMinutes(fresh), 20, "asked again: same answer from memory")
        m.restore(try model([fresh]).state)
        XCTAssertEqual(m.likelyMinutes(fresh), 15, "with no history it falls back to the title (an invoice)")
    }
}
