import XCTest
@testable import PlannerKit

@MainActor
final class OutboxTests: XCTestCase {
    var stub: StubTransport!
    var cacheDir: URL!

    override func setUp() async throws {
        stub = StubTransport()
        stub.on("GET", "/api/state") { _ in (200, Fixture.state) }
        cacheDir = FileManager.default.temporaryDirectory.appending(path: "OutboxTests-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: cacheDir)
    }

    func makeEngine() -> SyncEngine {
        SyncEngine(
            api: PlannerAPI(baseURL: URL(string: "https://planner.test")!, token: "t", transport: stub),
            calendar: InMemoryCalendarStore(calendars: []),
            cache: PlannerCache(directory: cacheDir),
            options: .init(isCalendarBridge: false)
        )
    }

    func testTaskPatchSurvivesTheTripToDiskIncludingClearedFields() throws {
        let patch = TaskPatch(status: .waiting, dueAt: .some(nil), followUpAt: .some(date("2026-11-25T09:00:00Z")))
        let data = try PlannerJSON.encoder().encode(PendingChange(.updateTask(id: "t1", patch: patch)))
        let back = try PlannerJSON.decoder().decode(PendingChange.self, from: data)
        guard case let .updateTask(id, decoded) = back.kind else { return XCTFail("wrong kind") }
        XCTAssertEqual(id, "t1")
        XCTAssertEqual(decoded, patch)
        XCTAssertEqual(decoded.dueAt, .some(nil))
        XCTAssertNil(decoded.projectId)
    }

    func testANoteAddedOfflineShowsAtOnceAndIsSentOnceWithItsOwnId() async throws {
        var bodies: [[String: Any]] = []
        stub.on("POST", "/api/tasks/t1/notes") { request in
            bodies.append((try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: Any] ?? [:])
            return (200, #"{"id":"n-1","taskId":"t1","at":"2026-12-03T15:00:00.000Z","author":"user","text":"Rep says Thursday"}"#)
        }
        let kind = PendingChange.Kind.addTaskNote(taskId: "t1", noteId: "n-1", text: "Rep says Thursday")
        var state = try PlannerJSON.decoder().decode(AppState.self, from: Data(Fixture.state.utf8))
        let before = state.tasks.first { $0.id == "t1" }!.activityCount
        Outbox.apply(kind, to: &state, now: date("2026-12-03T15:00:00Z"))
        Outbox.apply(kind, to: &state, now: date("2026-12-03T15:00:00Z"))
        let task = state.tasks.first { $0.id == "t1" }!
        XCTAssertEqual(task.activity.first?.text, "Rep says Thursday")
        XCTAssertEqual(task.activity.first?.authorName, "You")
        XCTAssertEqual(task.activityCount, before + 1, "shown once, however often it is applied")

        // It survives the trip to disk, and goes out with the id made on the device.
        let change = try PlannerJSON.decoder().decode(PendingChange.self, from: PlannerJSON.encoder().encode(PendingChange(kind)))
        XCTAssertEqual(change.kind, kind)
        let engine = makeEngine()
        engine.enqueue(change)
        let report = try await engine.sync()
        XCTAssertEqual(report.changesSent, 1)
        XCTAssertEqual(bodies.count, 1)
        XCTAssertEqual(bodies.first?["id"] as? String, "n-1")
        XCTAssertEqual(bodies.first?["text"] as? String, "Rep says Thursday")
    }

    func testParkingATaskGivesItsFutureBlocksBack() throws {
        var state = try PlannerJSON.decoder().decode(AppState.self, from: Data(Fixture.state.utf8))
        let now = date("2020-01-01T00:00:00Z")
        Outbox.apply(.updateTask(id: "t1", patch: TaskPatch(status: .someday)), to: &state, now: now)
        XCTAssertEqual(state.tasks.first { $0.id == "t1" }?.status, .someday)
        XCTAssertNil(state.tasks.first { $0.id == "t1" }?.completedAt)
        XCTAssertFalse(state.events.contains { $0.taskId == "t1" && $0.startAt > now })
    }

    func testKeepsChangesInOrderWhileOfflineThenSendsThem() async throws {
        var online = false
        var sent: [String] = []
        stub.on("PATCH", "/api/tasks/t1") { request in
            guard online else { throw URLError(.notConnectedToInternet) }
            sent.append(String(data: request.httpBody ?? Data(), encoding: .utf8) ?? "")
            return (200, Fixture.task)
        }
        stub.on("POST", "/api/capture") { _ in
            guard online else { throw URLError(.notConnectedToInternet) }
            sent.append("capture")
            return (200, #"{"parsed":{"kind":"task","title":"Buy milk","priority":2},"task":\#(Fixture.task)}"#)
        }
        let engine = makeEngine()
        engine.enqueue(PendingChange(.updateTask(id: "t1", patch: TaskPatch(status: .done))))
        engine.enqueue(PendingChange(.capture(text: "Buy milk")))

        do {
            _ = try await engine.sync()
            XCTFail("expected the sync to fail offline")
        } catch {
            XCTAssertTrue(Outbox.isOffline(error))
        }
        XCTAssertEqual(engine.outbox.count, 2)
        // It survives a restart.
        XCTAssertEqual(makeEngine().outbox.count, 2)

        online = true
        let report = try await engine.sync()
        XCTAssertEqual(report.changesSent, 2)
        XCTAssertEqual(sent.count, 2)
        XCTAssertTrue(sent[0].contains("done"))
        XCTAssertEqual(sent[1], "capture")
        XCTAssertTrue(engine.outbox.isEmpty)
        XCTAssertTrue(makeEngine().outbox.isEmpty)
    }

    func testDropsAChangeTheServerRefusesAndCarriesOn() async throws {
        stub.on("DELETE", "/api/tasks/gone") { _ in (404, #"{"error":"No task with id gone"}"#) }
        stub.on("PATCH", "/api/tasks/t1") { _ in (200, Fixture.task) }
        let engine = makeEngine()
        engine.enqueue(PendingChange(.deleteTask(id: "gone")))
        engine.enqueue(PendingChange(.updateTask(id: "t1", patch: TaskPatch(title: "Renamed"))))

        let report = try await engine.sync()
        XCTAssertEqual(report.changesRefused, ["No task with id gone"])
        XCTAssertEqual(report.changesSent, 1)
        XCTAssertTrue(engine.outbox.isEmpty)
    }

    func testAppliesChangesLocallyTheWayTheServerWill() throws {
        var state = try PlannerJSON.decoder().decode(AppState.self, from: Data(Fixture.state.utf8))
        let task = try XCTUnwrap(state.tasks.first)
        let now = date("2026-11-23T12:00:00Z")
        state.events = [
            try PlannerJSON.decoder().decode(CalEvent.self, from: Data(Fixture.block(id: "past", taskId: task.id, start: "2026-11-23T09:00:00Z", end: "2026-11-23T10:00:00Z").utf8)),
            try PlannerJSON.decoder().decode(CalEvent.self, from: Data(Fixture.block(id: "later", taskId: task.id, start: "2026-11-23T15:00:00Z", end: "2026-11-23T16:00:00Z").utf8)),
        ]

        Outbox.apply(.updateTask(id: task.id, patch: TaskPatch(status: .done)), to: &state, now: now)
        XCTAssertEqual(state.tasks.first?.status, .done)
        XCTAssertEqual(state.events.map(\.id), ["past"]) // time ahead is given back

        Outbox.apply(.markBlock(id: "past", outcome: .done, finish: false), to: &state, now: now)
        XCTAssertEqual(state.events.first?.outcome, .done)

        Outbox.apply(.deleteTask(id: task.id), to: &state, now: now)
        XCTAssertTrue(state.tasks.isEmpty)
        XCTAssertTrue(state.events.isEmpty)
    }
}
