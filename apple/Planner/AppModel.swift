import Foundation
import Observation
import PlannerKit
#if canImport(UIKit)
import UIKit
#endif

/// Everything the views show and do. Talks to the server through PlannerKit.
@Observable
@MainActor
final class AppModel {
    private enum Keys {
        static let server = "serverURL"
        static let busyCalendars = "busyCalendarIDs"
        static let tokenAccount = "deviceToken"
        static let calendarBridge = "isCalendarBridge"
        static let reminders = "remindersEnabled"
        static let deviceID = "deviceID"
        static let planRange = "planRange"
    }

    /// This install, as the server knows it when it is the calendar bridge.
    private static var deviceIdentity: DeviceIdentity {
        let id = UserDefaults.standard.string(forKey: Keys.deviceID) ?? {
            let new = UUID().uuidString
            UserDefaults.standard.set(new, forKey: Keys.deviceID)
            return new
        }()
        #if os(macOS)
        let name = Host.current().localizedName ?? "Mac"
        #else
        let name = UIDevice.current.name
        #endif
        return DeviceIdentity(id: id, name: name)
    }

    /// Local notifications at block start and follow-up time.
    var remindersEnabled: Bool {
        didSet {
            UserDefaults.standard.set(remindersEnabled, forKey: Keys.reminders)
            Task { await refreshReminders(requestPermission: remindersEnabled) }
        }
    }

    /// The Mac is the bridge by default; the iPhone uses the server only.
    #if os(macOS)
    private static let bridgeByDefault = true
    #else
    private static let bridgeByDefault = false
    #endif

    /// Whether this device mirrors busy time and writes the Planner calendar. See SyncEngine.Options.
    var isCalendarBridge: Bool {
        didSet {
            UserDefaults.standard.set(isCalendarBridge, forKey: Keys.calendarBridge)
            rebuildEngine()
        }
    }

    // MARK: Configuration

    var serverURL: String {
        didSet {
            UserDefaults.standard.set(serverURL, forKey: Keys.server)
            SharedCredentials.serverURL = serverURL
            rebuildEngine()
        }
    }

    var token: String {
        didSet {
            SharedCredentials.token = token
            rebuildEngine()
        }
    }

    /// Calendars that count as busy time. nil = all of them (except Planner's own).
    var busyCalendarIDs: Set<String>? {
        didSet {
            UserDefaults.standard.set(busyCalendarIDs.map { Array($0) }, forKey: Keys.busyCalendars)
            rebuildEngine()
        }
    }

    var isConfigured: Bool { engine != nil }

    // MARK: What the UI shows

    private(set) var state: AppState? { didSet { indexBlocks() } }
    /// Each task's blocks, soonest first, rebuilt when the state changes. Rows ask for a task's
    /// next block several times each; scanning every event for that froze long lists.
    @ObservationIgnored private var blocksByTask: [String: [CalEvent]] = [:]
    /// The Quick blocks each task shares, by task.
    @ObservationIgnored private var quickBlocksByTask: [String: [CalEvent]] = [:]
    /// Finished, sized tasks with their title words, and each task's guessed length: the
    /// guesses compare titles across every finished task, too slow to redo for each row.
    @ObservationIgnored var sizedDone: [(task: PlannerTask, words: Set<String>)]?
    @ObservationIgnored var likelyCache: [String: Int] = [:]
    /// Today's free stretches as of a minute, so every row's "7 AM" chip shares one pass.
    @ObservationIgnored var gapsCache: (minute: Int, gaps: [Gap])?
    /// Each event's project, worked out once per state: the calendar asks for every block on
    /// every draw, and matching mirrored events by title means walking all projects.
    @ObservationIgnored private var eventProjects: [String: Project?] = [:]
    var proposal: ScheduleProposal?
    private(set) var isSyncing = false
    /// When a sync last went through, kept across launches for the "Last synced" note.
    private(set) var lastSyncAt: Date? = UserDefaults.standard.object(forKey: "lastSyncAt") as? Date {
        didSet { UserDefaults.standard.set(lastSyncAt, forKey: "lastSyncAt") }
    }
    /// Why the last sync failed; the UI keeps showing the saved state.
    private(set) var syncError: String?
    /// Why the server wouldn't take this device's calendars (another device is the bridge,
    /// or Google Calendar is connected). Everything else still synced.
    private(set) var bridgeRefusal: SyncEngine.BridgeRefusal?
    /// Changes made while the server couldn't be reached, waiting to be sent.
    private(set) var pendingChanges = 0
    /// A user action that failed. Shown as an alert.
    var actionError: String?
    private(set) var rejectedMoves: [DeviceSyncResult.Rejection] = []
    private(set) var calendarAccess = false
    private(set) var calendars: [CalendarInfo] = []
    private(set) var plannerCalendarID: String?
    /// Gmail, loaded when the Inbox is open.
    let inbox = InboxStore()
    #if os(macOS)
    /// The year plan, loaded when Year is open.
    let year = YearModel()
    #endif

    // MARK: Plumbing

    let calendarStore: CalendarStore
    private let cache: PlannerCache
    private(set) var engine: SyncEngine?
    private var started = false

    /// The app's own model. In debug builds, PLANNER_TRY_DIR=<folder> keeps everything in that folder
    /// instead: no Keychain, App Group or calendar. With PLANNER_SERVER_URL and PLANNER_DEVICE_TOKEN
    /// it uses a throwaway server, so the app can be tried with invented data beside the real one.
    static func launch() -> AppModel {
        #if DEBUG
        if let dir = ProcessInfo.processInfo.environment["PLANNER_TRY_DIR"], !dir.isEmpty {
            return AppModel(calendarStore: InMemoryCalendarStore(calendars: []), cache: PlannerCache(directory: URL(filePath: dir)), offline: true)
        }
        #endif
        return AppModel()
    }

    /// `offline` (tests, and `launch` above): no saved server, token or Keychain, so nothing reaches a
    /// server unless the launch environment names one.
    init(calendarStore: CalendarStore? = nil, cache: PlannerCache? = nil, offline: Bool = false) {
        self.calendarStore = calendarStore ?? EventKitCalendarStore()
        // In the App Group, so the widget and share extension see the same state and outbox.
        self.cache = cache ?? SharedStore.cache()
        // The address from this app's defaults, else from the shared copy (a reinstall or a build
        // with another bundle container keeps the Keychain and App Group but not the defaults).
        var savedServer = offline ? "" : UserDefaults.standard.string(forKey: Keys.server) ?? SharedCredentials.serverURL ?? ""
        var storedToken = offline ? "" : SharedCredentials.token ?? ""
        // Keep the shared copy of the address current for Siri and the widget.
        if !offline, let saved = UserDefaults.standard.string(forKey: Keys.server), SharedCredentials.serverURL != saved {
            SharedCredentials.serverURL = saved
        }
        #if DEBUG
        // Simulator screenshots: an unsigned build can't read the Keychain item saved by a signed one,
        // so allow the token from the launch environment. Compiled out of release builds.
        if offline, let injected = ProcessInfo.processInfo.environment["PLANNER_SERVER_URL"] { savedServer = injected }
        if storedToken.isEmpty, let injected = ProcessInfo.processInfo.environment["PLANNER_DEVICE_TOKEN"], !injected.isEmpty {
            storedToken = injected
        }
        #endif
        self.serverURL = savedServer
        self.token = storedToken
        self.busyCalendarIDs = (UserDefaults.standard.array(forKey: Keys.busyCalendars) as? [String]).map(Set.init)
        // Never offline: that calendar is made up and starts empty, which would read as deleting every block.
        self.isCalendarBridge = !offline && UserDefaults.standard.object(forKey: Keys.calendarBridge) as? Bool ?? Self.bridgeByDefault
        self.remindersEnabled = UserDefaults.standard.bool(forKey: Keys.reminders)
        rebuildEngine()
        #if os(macOS)
        year.engine = { [weak self] in self?.engine }
        #endif
        state = engine?.cachedStateWithPending() ?? self.cache.loadState()
        pendingChanges = engine?.outbox.count ?? 0
        refreshCalendarInfo()
    }

    private func rebuildEngine() {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), ["http", "https"].contains(url.scheme?.lowercased()), url.host() != nil,
              !token.isEmpty
        else {
            engine = nil
            return
        }
        engine = SyncEngine(
            api: PlannerAPI(baseURL: url, token: token),
            calendar: calendarStore,
            cache: cache,
            options: .init(isCalendarBridge: isCalendarBridge, busyCalendarIDs: busyCalendarIDs, device: Self.deviceIdentity)
        )
        bridgeRefusal = nil
    }

    private func refreshCalendarInfo() {
        calendarAccess = calendarStore.hasAccess
        calendars = calendarAccess ? calendarStore.calendars() : []
        plannerCalendarID = calendarAccess ? (try? calendarStore.plannerCalendarID(create: false)) ?? nil : nil
    }

    // MARK: Sync

    func start() async {
        if !started {
            started = true
            if calendarStore is EventKitCalendarStore, isCalendarBridge, !calendarStore.hasAccess, isConfigured {
                _ = try? await calendarStore.requestAccess()
            }
        }
        await sync()
    }

    func sync() async {
        guard let engine else { return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            let report = try await engine.sync()
            if let state = report.state { self.state = state }
            #if os(macOS)
            if let plan = report.year { year.received(plan) }
            #endif
            // A server nobody has confirmed a time zone on plans in UTC. Adopt this device's,
            // the same way the web app does on first visit.
            if let settings = report.state?.settings, !settings.timezoneConfirmed {
                _ = try? await engine.api.updateSettings(SettingsPatch(timezone: TimeZone.current.identifier, timezoneConfirmed: true))
                if let fresh = try? await engine.api.state() { self.state = fresh }
            }
            rejectedMoves = report.rejected
            bridgeRefusal = report.bridgeRefusal
            pendingChanges = engine.outbox.count
            if !report.changesRefused.isEmpty {
                actionError = "Some changes made offline couldn't be saved: \(report.changesRefused.joined(separator: " "))"
            }
            lastSyncAt = Date()
            await refreshReminders(requestPermission: false)
            syncError = nil
            suggestedServer = nil
        } catch PlannerAPIError.notPlanner {
            pendingChanges = engine.outbox.count
            syncError = PlannerAPIError.notPlanner.localizedDescription
            if suggestedServer == nil { suggestedServer = await alternativeServer() }
        } catch {
            pendingChanges = engine.outbox.count
            syncError = Outbox.isOffline(error) ? "Can't reach the Planner server. Changes you make are kept and sent when it's back." : error.localizedDescription
        }
        refreshCalendarInfo()
        publish()
    }

    /// Widgets, controls and the Live Activity follow the state the app shows.
    func publish() {
        if let done = state?.routinesDone { Router.Flow.syncedDays.merge(done) { a, b in max(a, b) } }
        if Router.Flow.onDone == nil {
            Router.Flow.onDone = { [weak self] name, day in
                Task { try? await self?.engine?.api.finishRoutine(name, day: day) }
            }
        }
        if let state { try? cache.saveState(state) }
        SharedStore.reloadWidgets()
        #if os(iOS)
        LiveActivities.update(block: PlannerActions.currentBlock(in: state, soon: 10), model: self)
        #endif
    }

    /// Changes made outside this window (widget, Live Activity, Siri): show them, then sync.
    func reloadFromCache() async {
        if let cached = engine?.cachedStateWithPending() { state = cached }
        pendingChanges = engine?.outbox.count ?? 0
        await sync()
    }

    /// Make this device the calendar bridge in place of the one the server has.
    func takeOverCalendarBridge() async {
        engine?.takeOverNextSync = true
        await sync()
    }

    /// Leave calendar syncing to the other device (or to Google).
    func stopBeingCalendarBridge() {
        isCalendarBridge = false
        Task { await sync() }
    }

    /// Sync unless one went through in the last `seconds` (several windows each run a timer).
    func syncIfStale(olderThan seconds: TimeInterval) async {
        guard Date().timeIntervalSince(lastSyncAt ?? .distantPast) > seconds else { return }
        await sync()
    }

    /// Apple Calendar changed. Our own writes also land here, so skip the echo
    /// that arrives right after a sync.
    func calendarChanged() {
        guard !isSyncing, Date().timeIntervalSince(lastSyncAt ?? .distantPast) > 5 else { return }
        Task { await sync() }
    }

    func requestCalendarAccess() async {
        do {
            _ = try await calendarStore.requestAccess()
        } catch {
            actionError = error.localizedDescription
        }
        refreshCalendarInfo()
        await sync()
    }

    // MARK: The year

    /// "Today is for: Raised beds · 1 h at 7 PM." Only while it's about today: a copy saved
    /// yesterday would name yesterday's work.
    func yearLine(now: Date = Date()) -> String? { Self.yearLine(state?.year, syncedAt: lastSyncAt, now: now) }

    static func yearLine(_ year: YearToday?, syncedAt: Date?, now: Date) -> String? {
        guard let syncedAt, Calendar.current.isDate(syncedAt, inSameDayAs: now) else { return nil }
        return year?.today
    }

    /// Time booked for this year's goals on a day, with the goal's name when it's known.
    func yearBlocks(on day: LocalDay) -> [(event: CalEvent, goal: String?)] {
        guard let state else { return [] }
        let zone = TimeZone(identifier: state.settings.timezone) ?? .current
        let goals = Dictionary(state.tasks.compactMap { task in task.goalId.map { (task.id, $0) } }, uniquingKeysWith: { a, _ in a })
        return state.events
            .filter { !$0.allDay && $0.allTaskIds.contains { goals[$0] != nil } && LocalDay($0.startAt, in: zone) == day }
            .sorted { $0.startAt < $1.startAt }
            .map { event in
                let id = event.allTaskIds.lazy.compactMap { goals[$0] }.first
                #if os(macOS)
                return (event, year.plan?.items.first { $0.id == id }?.title)
                #else
                return (event, nil)
                #endif
            }
    }

    // MARK: Actions

    /// Shows a change straight away, before the server confirms it; the sync after the
    /// action replaces it. Returns the state to put back if the action fails.
    func showBeforeSync(_ change: (inout AppState) -> Void) -> AppState? {
        guard var next = state else { return nil }
        let saved = state
        change(&next)
        state = next
        publish()
        return saved
    }

    func restore(_ saved: AppState?) {
        if let saved { state = saved }
    }

    /// Makes a change that can wait for the server: shown straight away, sent now if the
    /// server can be reached, otherwise kept (on disk) and sent by the next sync. Anything
    /// already waiting goes first, so changes arrive in the order they were made.
    @discardableResult
    func send(_ kind: PendingChange.Kind) async -> (ok: Bool, marked: BlockMarkResult?) {
        guard let engine else {
            actionError = "Add the server address and device token in Settings."
            return (false, nil)
        }
        let change = PendingChange(kind)
        let saved = showBeforeSync { Outbox.apply(kind, to: &$0) }
        if !engine.outbox.isEmpty {
            engine.enqueue(change)
            pendingChanges = engine.outbox.count
            await sync()
            return (true, nil)
        }
        do {
            let marked = try await engine.api.send(change)
            await sync()
            return (true, marked)
        } catch where Outbox.isOffline(error) {
            engine.enqueue(change)
            pendingChanges = engine.outbox.count
            syncError = "Can't reach the Planner server. Changes you make are kept and sent when it's back."
            return (true, nil)
        } catch {
            restore(saved)
            actionError = error.localizedDescription
            return (false, nil)
        }
    }

    /// Runs `work` against the server, then syncs so the calendar follows.
    @discardableResult
    func perform(_ work: (PlannerAPI) async throws -> Void) async -> Bool {
        guard let api = engine?.api else {
            actionError = "Add the server address and device token in Settings."
            return false
        }
        do {
            try await work(api)
            await sync()
            return true
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    func preview(_ text: String) async -> Captured? {
        try? await engine?.api.previewCapture(text)
    }

    func capture(_ text: String) async -> Bool {
        await send(.capture(text: text)).ok
    }

    func toggleDone(_ task: PlannerTask) async {
        await send(.updateTask(id: task.id, patch: TaskPatch(status: task.isDone ? .todo : .done)))
    }

    // MARK: Focus

    /// Projects a Focus filter (Settings > Focus > Planner) limits the lists to, if one is on.
    private(set) var focus: SharedStore.Focus? = SharedStore.focus

    func refreshFocus() {
        let current = SharedStore.focus
        if current != focus { focus = current }
    }

    /// A task block or task the Focus filter hides.
    func hiddenByFocus(_ task: PlannerTask) -> Bool {
        guard let focus else { return false }
        return !focus.shows(task.projectId)
    }

    /// A task someone asked to delete, waiting for them to confirm (see ContentView).
    var taskToDelete: PlannerTask?

    func delete(_ task: PlannerTask) async {
        await send(.deleteTask(id: task.id))
    }

    /// Delete a block or event. For one from the device's calendars the server hands the
    /// deletion to the calendar bridge; on the bridge itself, the sync `perform` runs makes it now.
    func removeBlock(_ event: CalEvent, span: DeviceEdit.Span = .this) async {
        await perform { try await $0.deleteEvent(id: event.id, span: span) }
    }

    /// Show a calendar event as free (other work can be booked over it), for this one or
    /// every event in its series. Showing it as busy again clears both, so nothing lingers.
    @discardableResult
    func setFree(_ event: CalEvent, _ free: Bool, series: Bool) async -> Bool {
        await perform { api in
            if free {
                _ = try await api.setEventFree(id: event.id, free: true, series: series)
            } else {
                if event.repeats { _ = try await api.setEventFree(id: event.id, free: false, series: true) }
                _ = try await api.setEventFree(id: event.id, free: false, series: false)
            }
        }
    }

    /// What to plan: everything open, only what fits today, or chosen tasks.
    enum PlanScope: Equatable {
        case all
        case today
        case through(Date)
        case tasks([String])
    }

    /// How far ahead the Plan button plans.
    enum PlanRange: String, CaseIterable, Identifiable {
        case today, threeDays, week

        var id: String { rawValue }
        var title: String {
            switch self {
            case .today: "Today"
            case .threeDays: "Next 3 Days"
            case .week: "This Week"
            }
        }

        /// The end of the range: midnight after today, after the third day, or after the seventh.
        func until(from now: Date = Date(), calendar: Calendar = .current) -> Date {
            let days = switch self { case .today: 1; case .threeDays: 3; case .week: 7 }
            return calendar.date(byAdding: .day, value: days, to: calendar.startOfDay(for: now)) ?? now
        }
    }

    /// The range the Plan sheet uses, kept between launches.
    var planRange: PlanRange = PlanRange(rawValue: UserDefaults.standard.string(forKey: Keys.planRange) ?? "") ?? .threeDays {
        didSet { UserDefaults.standard.set(planRange.rawValue, forKey: Keys.planRange) }
    }

    /// The one way the app asks for a plan. Nothing is booked; errors show as an alert and
    /// return nil. `.today` and `.through` only plan up to their end.
    func requestPlan(_ scope: PlanScope) async -> ScheduleProposal? {
        guard let api = engine?.api else { return nil }
        do {
            let proposal: ScheduleProposal = switch scope {
            case .tasks(let ids): try await api.proposeSchedule(taskIds: ids)
            case .today: try await api.proposeSchedule(until: PlanRange.today.until())
            case .through(let until): try await api.proposeSchedule(until: until)
            case .all: try await api.proposeSchedule()
            }
            if proposal.blocks.isEmpty {
                actionError = switch scope {
                case .today where proposal.unscheduled.isEmpty && (proposal.deferred ?? 0) > 0: "No free working time left today."
                case _ where proposal.unscheduled.isEmpty && (proposal.deferred ?? 0) > 0: "No free working time left in this range."
                case _ where proposal.unscheduled.isEmpty: "Nothing to plan: every open task already has time booked."
                default: "No free time left in the planning window for: \(proposal.unscheduled.map(\.title).joined(separator: ", "))."
                }
            }
            return proposal
        } catch {
            actionError = error.localizedDescription
            return nil
        }
    }

    /// Plan `range` for the Plan sheet. Shows nothing on the calendar when nothing fits.
    func plan(_ range: PlanRange) async {
        guard let proposal = await requestPlan(.through(range.until())) else { return }
        self.proposal = proposal.blocks.isEmpty ? nil : proposal
    }

    func book(_ blocks: [ProposedBlock]) async {
        guard !blocks.isEmpty else { return }
        let ids = Set(blocks.map(\.id))
        // A make-room proposal gives up some booked blocks first; only the first booking does that.
        let release = proposal?.release?.map(\.eventId) ?? []
        if await perform({ _ = try await $0.applySchedule(blocks.map(BlockBooking.init), release: release) }) {
            proposal?.release = nil
            discard(where: { ids.contains($0.id) })
        }
    }

    func discard(_ block: ProposedBlock) {
        discard(where: { $0.id == block.id })
    }

    func discardProposal() {
        proposal = nil
    }

    private func discard(where shouldRemove: (ProposedBlock) -> Bool) {
        proposal?.blocks.removeAll(where: shouldRemove)
        if proposal?.blocks.isEmpty == true { proposal = nil }
    }

    func saveSettings(_ patch: SettingsPatch) async {
        await perform { _ = try await $0.updateSettings(patch) }
    }

    // MARK: Derived

    var openTasks: [PlannerTask] {
        // Waiting tasks have their own list. A repeating task in its lead time (a bill not due
        // for weeks) stays out of sight.
        (state?.tasks ?? []).filter { $0.status == .todo && !$0.isUpcoming() && !hiddenByFocus($0) }.sorted { a, b in
            switch (a.dueAt, b.dueAt) {
            case let (x?, y?) where x != y: return x < y
            case (.some, nil): return true
            case (nil, .some): return false
            default: return a.priority != b.priority ? a.priority > b.priority : a.createdAt < b.createdAt
            }
        }
    }

    var doneTasks: [PlannerTask] {
        (state?.tasks ?? []).filter(\.isDone).sorted { ($0.completedAt ?? $0.createdAt) > ($1.completedAt ?? $1.createdAt) }
    }

    func nextBlock(for task: PlannerTask) -> CalEvent? {
        let now = Date()
        return blocksByTask[task.id]?.first { $0.endAt > now }
    }

    private func indexBlocks() {
        var mine: [String: [CalEvent]] = [:], quick: [String: [CalEvent]] = [:]
        for event in state?.events ?? [] {
            if let id = event.taskId { mine[id, default: []].append(event) }
            for id in event.taskIds { quick[id, default: []].append(event) }
        }
        blocksByTask = mine.mapValues { $0.sorted { $0.startAt < $1.startAt } }
        quickBlocksByTask = quick
        sizedDone = nil
        likelyCache = [:]
        gapsCache = nil
        eventProjects = [:]
    }

    func task(id: String?) -> PlannerTask? {
        guard let id else { return nil }
        return state?.tasks.first { $0.id == id }
    }

    // MARK: Connection

    /// Set when the saved address answers but isn't the Planner app and the :8443 address is.
    private(set) var suggestedServer: String?

    var serverHost: String? {
        URL(string: serverURL.trimmingCharacters(in: .whitespacesAndNewlines))?.host()
    }

    func useSuggestedServer() {
        guard let suggestion = suggestedServer else { return }
        serverURL = suggestion
        suggestedServer = nil
        Task { await sync() }
    }

    /// Checks the address and token, fixing a missing :8443 on the way. Returns a problem to show, or nil.
    func connect() async -> String? {
        guard let api = engine?.api else { return "Enter an https:// address and the device token." }
        do {
            guard try await api.health() else { return "The server answered but isn't healthy." }
            _ = try await api.state()
        } catch PlannerAPIError.notPlanner {
            if let fixed = await alternativeServer() {
                serverURL = fixed
                suggestedServer = nil
                return await connect()
            }
            return PlannerAPIError.notPlanner.localizedDescription
        } catch {
            return error.localizedDescription
        }
        await start()
        return nil
    }

    /// With Tailscale Funnel, :443 serves only /mcp and the app is on :8443. Try that.
    private func alternativeServer() async -> String? {
        guard var parts = URLComponents(string: serverURL.trimmingCharacters(in: .whitespacesAndNewlines)), parts.port == nil else { return nil }
        parts.port = 8443
        parts.path = ""
        guard let url = parts.url else { return nil }
        let probe = PlannerAPI(baseURL: url, token: token)
        return (try? await probe.health()) == true ? url.absoluteString : nil
    }

    // MARK: Projects

    /// The project an event belongs to: its own, or for a mirrored event the project whose
    /// host text it contains or whose name it starts with ("Rosie's shift" → Rosie's).
    func projectFor(_ event: CalEvent) -> Project? {
        let key = "\(event.id)|\(event.title)|\(event.projectId ?? "")"
        if let known = eventProjects[key] { return known }
        let found = findProject(for: event)
        eventProjects[key] = found
        return found
    }

    private func findProject(for event: CalEvent) -> Project? {
        if let p = project(id: event.projectId) { return p }
        guard event.source != .local else { return nil }
        let title = event.title.lowercased()
        return liveProjects.first { p in
            if let match = p.hostMatch?.lowercased(), !match.isEmpty, title.contains(match) { return true }
            return title.hasPrefix(p.name.lowercased())
        }
    }

    var projects: [Project] { (state?.projects ?? []).sorted { ($0.sortOrder, $0.name) < ($1.sortOrder, $1.name) } }
    var liveProjects: [Project] { projects.filter { !$0.archived } }

    func project(id: String?) -> Project? {
        guard let id else { return nil }
        return state?.projects.first { $0.id == id }
    }

    /// The event as the latest state has it (a sheet opened on an older copy).
    func event(id: String) -> CalEvent? {
        state?.events.first { $0.id == id }
    }

    @discardableResult
    func saveProject(id: String?, _ patch: ProjectPatch) async -> Bool {
        await perform { api in
            if let id { _ = try await api.updateProject(id: id, patch) } else { _ = try await api.createProject(patch) }
        }
    }

    func removeProject(_ project: Project) async {
        await perform { _ = try await $0.removeProject(id: project.id) }
    }

    // MARK: Task edits

    @discardableResult
    func update(_ task: PlannerTask, _ patch: TaskPatch) async -> Bool {
        await send(.updateTask(id: task.id, patch: patch)).ok
    }

    func toggleStep(_ item: ChecklistItem, of task: PlannerTask) async {
        let checklist = task.checklist.map { $0.id == item.id ? ChecklistItem(id: $0.id, text: $0.text, done: !$0.done) : $0 }
        await update(task, TaskPatch(checklist: checklist))
    }

    /// Move a Planner event or block to a new start, keeping its length.
    func move(_ event: CalEvent, to start: Date) async {
        await moveNow(event, to: start).value
    }

    /// Moves it on screen at once, in the caller's transaction (so a dropped block never jumps
    /// back while the server saves), then saves. Puts it back if saving fails.
    @discardableResult
    func moveNow(_ event: CalEvent, to start: Date) -> Task<Void, Never> {
        guard !(event.isFromDevice && event.allDay) else { return Task {} }
        let end = start.addingTimeInterval(event.endAt.timeIntervalSince(event.startAt))
        let undo = applyLocally(event.id) { $0.startAt = start; $0.endAt = end }
        return Task {
            if !(await perform { _ = try await $0.updateEvent(id: event.id, EventPatch(startAt: start, endAt: end)) }) { undo() }
        }
    }

    /// Change when an event ends (dragging its bottom edge), keeping at least 15 minutes.
    func setEnd(_ event: CalEvent, _ end: Date) async {
        await setEndNow(event, end).value
    }

    /// Like `moveNow`, for the end time.
    @discardableResult
    func setEndNow(_ event: CalEvent, _ end: Date) -> Task<Void, Never> {
        guard !(event.isFromDevice && event.allDay) else { return Task {} }
        let end = max(end, event.startAt.addingTimeInterval(15 * 60))
        let undo = applyLocally(event.id) { $0.endAt = end }
        return Task {
            if !(await perform { _ = try await $0.updateEvent(id: event.id, EventPatch(endAt: end)) }) { undo() }
        }
    }

    /// Changes an event in the local state straight away. Returns a way to put it back.
    private func applyLocally(_ id: String, _ change: (inout CalEvent) -> Void) -> () -> Void {
        guard let index = state?.events.firstIndex(where: { $0.id == id }), var event = state?.events[index] else { return {} }
        let old = event
        change(&event)
        state?.events[index] = event
        return { [weak self] in
            guard let i = self?.state?.events.firstIndex(where: { $0.id == id }) else { return }
            self?.state?.events[i] = old
        }
    }

    var waitingTasks: [PlannerTask] {
        (state?.tasks ?? []).filter { $0.isWaiting && !hiddenByFocus($0) }.sorted { ($0.followUpAt ?? .distantFuture) < ($1.followUpAt ?? .distantFuture) }
    }

    func tasks(for event: CalEvent) -> [PlannerTask] {
        event.allTaskIds.compactMap { task(id: $0) }
    }

    // MARK: Today: gaps, quick add, swipe actions

    typealias Gap = DayMath.Gap

    /// Free stretches of at least `minMinutes` between now and the end of today's waking hours
    /// (07:00 to the later of 22:00 and your working-hours end). All-day events don't count.
    func todayGaps(minMinutes: Int = 30, now: Date = Date()) -> [Gap] {
        DayMath.freeGaps(events: state?.events ?? [], settings: state?.settings, minMinutes: minMinutes, now: now)
    }

    /// Minutes of a task not yet covered by a future block (a Quick block covers its tasks entirely).
    func remainingMinutes(_ task: PlannerTask, now: Date = Date()) -> Int {
        if quickBlocksByTask[task.id]?.contains(where: { $0.endAt > now }) == true { return 0 }
        let booked = (blocksByTask[task.id] ?? []).filter { $0.endAt > now }.reduce(0.0) { $0 + $1.endAt.timeIntervalSince(max($1.startAt, now)) / 60 }
        return max(0, task.estimateMin - Int(booked))
    }

    /// Open tasks that fit in a gap, most urgent first.
    func suggestions(for gap: Gap, limit: Int = 2) -> [PlannerTask] {
        openTasks
            .map { ($0, remainingMinutes($0)) }
            .filter { $0.1 > 0 && $0.1 <= gap.minutes }
            .sorted { a, b in
                let da = a.0.dueAt ?? .distantFuture, db = b.0.dueAt ?? .distantFuture
                return da != db ? da < db : a.0.priority > b.0.priority
            }
            .prefix(limit)
            .map(\.0)
    }

    /// Books a block for an existing task.
    @discardableResult
    func book(_ task: PlannerTask, at start: Date, minutes: Int) async -> Bool {
        await perform { _ = try await $0.applySchedule([BlockBooking(taskId: task.id, startAt: start, endAt: start.addingTimeInterval(Double(minutes) * 60))]) }
    }

    /// New task with its block in one go.
    @discardableResult
    func addTaskBlock(title: String, projectId: String?, at start: Date, minutes: Int) async -> Bool {
        await perform { api in
            let task = try await api.createTask(TaskDraft(title: title, estimateMin: max(5, minutes), projectId: projectId))
            _ = try await api.applySchedule([BlockBooking(taskId: task.id, startAt: start, endAt: start.addingTimeInterval(Double(minutes) * 60))])
        }
    }

    @discardableResult
    func addEvent(title: String, projectId: String?, at start: Date, minutes: Int) async -> Bool {
        await perform { _ = try await $0.createEvent(EventDraft(title: title, startAt: start, endAt: start.addingTimeInterval(Double(minutes) * 60), projectId: projectId)) }
    }

    func push(_ event: CalEvent, minutes: Int) async {
        await move(event, to: event.startAt.addingTimeInterval(Double(minutes) * 60))
    }

    func moveToTomorrow(_ event: CalEvent) async {
        guard let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: event.startAt) else { return }
        await move(event, to: tomorrow)
    }


    // MARK: Plan the rest of today

    /// Proposed blocks that start before midnight, shown inline on Today.
    var todayProposal: [ProposedBlock] = []

    func planRestOfToday() async {
        guard let proposal = await requestPlan(.today) else { return }
        todayProposal = proposal.blocks
    }

    func bookToday(_ blocks: [ProposedBlock]) async {
        let ids = Set(blocks.map(\.id))
        if await perform({ _ = try await $0.applySchedule(blocks.map(BlockBooking.init)) }) {
            todayProposal.removeAll { ids.contains($0.id) }
        }
    }

    func skipToday(_ block: ProposedBlock) {
        todayProposal.removeAll { $0.id == block.id }
    }

    // MARK: Voice

    /// Saves a spoken (or typed) line and returns what was created, for the confirmation and Undo.
    func captureForVoice(_ text: String) async -> CaptureResult? {
        guard let api = engine?.api else {
            actionError = "Connect Planner to your server first."
            return nil
        }
        do {
            let result = try await api.capture(text)
            await sync()
            return result
        } catch {
            actionError = error.localizedDescription
            return nil
        }
    }

    func undo(_ result: CaptureResult) async {
        await perform { api in
            if let task = result.task { try await api.deleteTask(id: task.id) }
            if let event = result.event { try await api.deleteEvent(id: event.id) }
            // A #tag that created a project just now: remove it again (it has no other tasks yet).
            if let project = result.project { _ = try? await api.removeProject(id: project.id) }
        }
    }

    // MARK: Today

    /// Today's timed events and blocks, in order.
    var todayEvents: [CalEvent] {
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: Date())
        let end = calendar.date(byAdding: .day, value: 1, to: start) ?? start
        return (state?.events ?? []).filter { !$0.allDay && $0.startAt < end && $0.endAt > start }.sorted { $0.startAt < $1.startAt }
    }

    var currentEvent: CalEvent? {
        let now = Date()
        return todayEvents.last { $0.startAt <= now && $0.endAt > now }
    }

    var nextEvent: CalEvent? {
        let now = Date()
        return todayEvents.first { $0.startAt > now } ?? (state?.events ?? []).filter { !$0.allDay && $0.startAt > now }.min { $0.startAt < $1.startAt }
    }

    var dueToday: [PlannerTask] {
        let end = Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.startOfDay(for: Date())) ?? Date()
        return openTasks.filter { ($0.dueAt ?? .distantFuture) < end }
    }

    var followUpsDue: [PlannerTask] { openTasks.filter { $0.waitingOn != nil } }

    // MARK: Reminders

    func refreshReminders(requestPermission: Bool) async {
        guard remindersEnabled, let state else {
            await Reminders.clear()
            return
        }
        if requestPermission, !(await Reminders.requestPermission()) {
            actionError = "Notifications are turned off for Planner. Allow them in System Settings to get reminders."
            return
        }
        await Reminders.schedule(events: state.events, tasks: state.tasks, projects: state.projects)
    }
}
