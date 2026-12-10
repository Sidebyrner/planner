import XCTest
@testable import PlannerKit

final class PlannerAPITests: XCTestCase {
    let base = URL(string: "https://planner.example.ts.net")!

    func testDecodesStateAndSendsBearerToken() async throws {
        let stub = StubTransport()
        stub.on("GET", "/api/state") { _ in (200, Fixture.state) }
        let api = PlannerAPI(baseURL: base, token: "secret-token", transport: stub)

        let state = try await api.state()

        XCTAssertEqual(stub.requests.first?.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        XCTAssertEqual(state.tasks.first?.title, "Write report")
        XCTAssertEqual(state.tasks.first?.status, .todo)
        XCTAssertEqual(state.tasks.first?.dueAt, date("2026-11-25T17:00:00Z"))
        XCTAssertNil(state.tasks.first?.completedAt)
        XCTAssertEqual(state.events.first?.source, .device)
        XCTAssertEqual(state.events.first?.isFromDevice, true)
        XCTAssertEqual(state.settings.workDays, [1, 2, 3, 4, 5])
        XCTAssertNil(state.google.lastSyncAt)
    }

    func testParsesDatesWithAndWithoutMilliseconds() {
        XCTAssertEqual(PlannerJSON.parseDate("2026-11-23T13:00:00.000Z"), PlannerJSON.parseDate("2026-11-23T13:00:00Z"))
        XCTAssertNotNil(PlannerJSON.parseDate("2026-11-23T13:00:00.250Z"))
        XCTAssertNil(PlannerJSON.parseDate("next tuesday"))
        XCTAssertEqual(PlannerJSON.format(date("2026-11-23T13:00:00Z")), "2026-11-23T13:00:00.000Z")
    }

    func testUnauthorizedIsItsOwnError() async {
        let stub = StubTransport()
        stub.on("GET", "/api/state") { _ in (401, #"{"error":"Sign in to continue."}"#) }
        let api = PlannerAPI(baseURL: base, token: "wrong", transport: stub)

        do {
            _ = try await api.state()
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? PlannerAPIError, .unauthorized)
        }
    }

    func testBare404MeansTheAddressIsWrong() async {
        let stub = StubTransport()
        stub.on("GET", "/api/state") { _ in (404, "404 page not found") }
        stub.on("DELETE", "/api/tasks/gone") { _ in (404, #"{"error":"No task with id gone"}"#) }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)

        do {
            _ = try await api.state()
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? PlannerAPIError, .notPlanner)
        }
        do {
            try await api.deleteTask(id: "gone")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? PlannerAPIError, .server(status: 404, message: "No task with id gone"))
        }
    }

    func testServerErrorCarriesTheServerMessage() async {
        let stub = StubTransport()
        stub.on("POST", "/api/tasks") { _ in (400, #"{"error":"title: Too small"}"#) }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)

        do {
            _ = try await api.createTask(TaskDraft(title: " "))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? PlannerAPIError, .server(status: 400, message: "title: Too small"))
            XCTAssertEqual(error.localizedDescription, "title: Too small")
        }
    }

    func testTaskPatchSendsOnlySetFieldsAndNullToClearDueDate() throws {
        let clear = try JSONSerialization.jsonObject(with: PlannerJSON.encoder().encode(TaskPatch(dueAt: .some(nil)))) as! [String: Any]
        XCTAssertEqual(clear.count, 1)
        XCTAssertTrue(clear["dueAt"] is NSNull)

        let done = try JSONSerialization.jsonObject(with: PlannerJSON.encoder().encode(TaskPatch(status: .done))) as! [String: Any]
        XCTAssertEqual(done as NSDictionary, ["status": "done"])
    }

    func testCapturePreviewAndSave() async throws {
        let stub = StubTransport()
        let parsed = #"{"kind":"task","title":"Call Sam","priority":2,"estimateMin":15,"dueAt":"2026-11-24T17:00:00.000Z","startAt":null,"endAt":null}"#
        stub.on("POST", "/api/capture") { request in
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            if body["preview"] as? Bool == true { return (200, #"{"parsed":\#(parsed)}"#) }
            return (200, #"{"parsed":\#(parsed),"task":{"id":"t2","title":"Call Sam","notes":"","status":"todo","priority":2,"estimateMin":15,"dueAt":"2026-11-24T17:00:00.000Z","createdAt":"2026-11-23T12:00:00.000Z","completedAt":null}}"#)
        }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)

        let preview = try await api.previewCapture("call Sam tomorrow 15m")
        XCTAssertEqual(preview.kind, .task)
        XCTAssertEqual(preview.estimateMin, 15)
        XCTAssertEqual(try stub.lastBody("POST", "/api/capture")["preview"] as? Bool, true)

        let saved = try await api.capture("call Sam tomorrow 15m")
        XCTAssertEqual(saved.task?.id, "t2")
        XCTAssertNil(saved.event)
        XCTAssertNil(try stub.lastBody("POST", "/api/capture")["preview"])
    }

    func testApplyScheduleSendsAcceptedBlocks() async throws {
        let stub = StubTransport()
        stub.on("POST", "/api/schedule/apply") { _ in
            (200, "[" + Fixture.block(start: "2026-11-23T13:00:00.000Z", end: "2026-11-23T14:30:00.000Z") + "]")
        }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)
        let proposed = ProposedBlock(taskId: "t1", title: "Write report", startAt: date("2026-11-23T13:00:00Z"), endAt: date("2026-11-23T14:30:00Z"), late: false)

        let created = try await api.applySchedule([BlockBooking(proposed)])

        XCTAssertEqual(created.map(\.taskId), ["t1"])
        let blocks = try stub.lastBody("POST", "/api/schedule/apply")["blocks"] as! [[String: Any]]
        XCTAssertEqual(blocks.first?["taskId"] as? String, "t1")
        XCTAssertEqual(blocks.first?["startAt"] as? String, "2026-11-23T13:00:00.000Z")
    }

    func testMarkBlockSendsFinishAndClear() async throws {
        let stub = StubTransport()
        let block = Fixture.block(start: "2026-11-23T13:00:00Z", end: "2026-11-23T14:00:00Z")
        stub.on("POST", "/api/events/b1/outcome") { _ in (200, #"{"block":\#(block),"tasks":[],"replan":null}"#) }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)

        _ = try await api.markBlock(id: "b1", .done, finish: true)
        var body = try stub.lastBody("POST", "/api/events/b1/outcome")
        XCTAssertEqual(body["outcome"] as? String, "done")
        XCTAssertEqual(body["finish"] as? Bool, true)

        _ = try await api.markBlock(id: "b1", nil)
        body = try stub.lastBody("POST", "/api/events/b1/outcome")
        XCTAssertEqual(body["outcome"] as? String, "clear")
        XCTAssertNil(body["finish"])
    }

    func testInsightsAndMakeRoom() async throws {
        let stub = StubTransport()
        stub.on("GET", "/api/insights") { request in
            XCTAssertEqual(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first?.name, "week")
            return (200, #"{"weekStart":"2026-11-23","days":[],"total":4,"lastWeekTotal":1,"minutesDone":200,"byProject":[],"blocksKept":4,"blocksMissed":0,"withDue":0,"onTime":0,"carriedOver":0,"streak":1,"estimates":[{"projectId":"p","name":"Kitchen","tasks":4,"estimatedMin":120,"actualMin":200,"ratio":1.67,"typicalMin":50}],"tips":["Tasks in Kitchen take about 1.67× your estimate."]}"#)
        }
        stub.on("POST", "/api/schedule/make-room") { _ in
            (200, #"{"blocks":[],"unscheduled":[{"taskId":"t2","title":"Paint","remainingMin":60,"reason":"Waits for “Buy paint”."}],"release":[{"eventId":"e1","title":"Tidy","from":{"startAt":"2026-11-24T14:00:00.000Z","endAt":"2026-11-24T15:00:00.000Z"}}],"warnings":["Over your limit."]}"#)
        }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)
        let insights = try await api.insights(week: date("2026-11-24T12:00:00Z"))
        XCTAssertEqual(insights.estimates.first?.typicalMin, 50)
        let room = try await api.makeRoom(taskId: "t1")
        XCTAssertEqual(room.release?.first?.eventId, "e1")
        XCTAssertEqual(room.unscheduled.first?.reason, "Waits for “Buy paint”.")
        XCTAssertEqual(room.warnings, ["Over your limit."])
    }

    func testMakeTaskFromEmailSendsFieldsAndKind() async throws {
        let stub = StubTransport()
        stub.on("POST", "/api/inbox/threads/t1/task") { _ in (200, Fixture.task) }
        stub.on("POST", "/api/inbox/threads/t1/flag") { _ in (200, #"{"ok":true}"#) }
        let api = PlannerAPI(baseURL: base, token: "t", transport: stub)
        _ = try await api.makeTask(threadId: "t1", kind: .task, fields: .init(title: "Send quote", estimateMin: 15, projectId: "p1"))
        let body = try stub.lastBody("POST", "/api/inbox/threads/t1/task")
        XCTAssertEqual(body["kind"] as? String, "task")
        XCTAssertEqual(body["title"] as? String, "Send quote")
        XCTAssertEqual(body["estimateMin"] as? Int, 15)
        XCTAssertEqual(body["projectId"] as? String, "p1")
        XCTAssertNil(body["dueAt"])
        try await api.flag(threadId: "t1", flagged: true)
        XCTAssertEqual(try stub.lastBody("POST", "/api/inbox/threads/t1/flag")["flagged"] as? Bool, true)

        let thread = try PlannerJSON.decoder().decode(InboxThread.self, from: Data(#"{"id":"t1","subject":"Quote","snippet":"","lastAt":"2026-11-23T12:00:00.000Z","unread":false,"messageCount":1,"flagged":true,"taskId":"x","lastFromMe":false}"#.utf8))
        XCTAssertTrue(thread.isFlagged)
        XCTAssertEqual(thread.taskId, "x")
        let old = try PlannerJSON.decoder().decode(InboxThread.self, from: Data(#"{"id":"t1","subject":"Quote","snippet":"","lastAt":"2026-11-23T12:00:00.000Z","unread":false,"messageCount":1}"#.utf8))
        XCTAssertFalse(old.isFlagged)
    }
}
