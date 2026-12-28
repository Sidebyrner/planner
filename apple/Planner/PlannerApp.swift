import EventKit
import SwiftUI

@main
struct PlannerApp: App {
    static let mainWindowID = "main"

    @State private var model = AppModel.launch()
    #if os(macOS)
    /// For Settings, which isn't one of the planner windows.
    @State private var settingsRouter = Router()
    #endif

    var body: some Scene {
        WindowGroup(id: Self.mainWindowID) {
            PlannerWindow()
                .environment(model)
        }
        .commands { PlannerCommands(model: model) }
        #if os(macOS)
        .defaultSize(width: 1180, height: 760)
        #endif

        #if os(macOS)
        SwiftUI.Settings {
            NavigationStack {
                SettingsView()
            }
            .environment(model)
            .environment(settingsRouter)
            .frame(width: 520, height: 640)
        }

        MenuBarExtra("Planner", systemImage: "checklist") {
            MenuBarView()
                .environment(model)
        }
        .menuBarExtraStyle(.window)

        Window("Quick Add", id: "capture") {
            QuickCaptureWindow()
                .environment(model)
        }
        .windowResizability(.contentSize)
        .windowStyle(.hiddenTitleBar)
        .defaultPosition(.top)
        #endif
    }
}

/// One Planner window. Each has its own router, so what's open in one (a section, a sheet)
/// doesn't change the others.
struct PlannerWindow: View {
    @Environment(AppModel.self) private var model
    @State private var router = Router()
    /// A connect link waiting for "Connect to …?".
    @State private var pendingConnect: (server: String, token: String)?
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    var body: some View {
        ContentView()
            .environment(router)
            .focusedSceneValue(\.router, router)
            // Sync on launch, when the app comes back to the front, and every five minutes
            // while it stays there. Several windows share one sync (see AppModel.syncIfStale).
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                await model.start()
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(300))
                    if Task.isCancelled { break }
                    await model.syncIfStale(olderThan: 240)
                }
            }
            // Back in front: pick up what changed outside the app and any sheet a control asked for.
            .onChange(of: scenePhase, initial: true) { _, phase in
                guard phase == .active else { return }
                model.refreshFocus()
                if let sheet = SharedStore.pendingSheet {
                    SharedStore.pendingSheet = nil
                    switch sheet {
                    case "voice": router.open(.voice)
                    case "event": router.open(.newEvent())
                    case "inbox": router.go(.inbox)
                    default: router.open(.newTask)
                    }
                }
            }
            .onAppear {
                // Widget and Live Activity buttons that run in the app show up straight away.
                PlannerActions.afterChange = { [weak model] in
                    model?.refreshFocus()
                    await model?.reloadFromCache()
                }
                NotificationHandler.shared.attach(model: model, router: router)
                #if os(macOS)
                ServicesProvider.register(model: model)
                let open = openWindow
                GlobalHotKey.shared.register {
                    NSApp.activate(ignoringOtherApps: true)
                    open(id: "capture")
                }
                #endif
            }
            .onReceive(NotificationCenter.default.publisher(for: .EKEventStoreChanged)) { _ in
                model.calendarChanged()
            }
            .onOpenURL { url in
                guard let link = PlannerLink(url) else { return }
                if case let .connect(server, token) = link {
                    pendingConnect = (server, token)
                } else {
                    router.follow(link)
                }
            }
            .alert(
                "Connect to \(pendingConnect.flatMap { URL(string: $0.server)?.host() } ?? "this server")?",
                isPresented: Binding(get: { pendingConnect != nil }, set: { if !$0 { pendingConnect = nil } })
            ) {
                Button("Connect") {
                    guard let pending = pendingConnect else { return }
                    model.serverURL = pending.server
                    model.token = pending.token
                    pendingConnect = nil
                    Task {
                        if let problem = await model.connect() { model.actionError = problem }
                    }
                }
                Button("Cancel", role: .cancel) { pendingConnect = nil }
            } message: {
                Text(model.token.isEmpty
                     ? "Planner will save this device's token and sync with the server."
                     : "This replaces the server address and token saved on this device.")
            }
    }
}

/// Menu-bar commands (Mac) and keyboard shortcuts (Mac and iPad) for adding and the routines.
struct PlannerCommands: Commands {
    let model: AppModel
    /// The front window's router; nil when no Planner window is focused (the commands do nothing).
    @FocusedValue(\.router) private var router
    #if os(macOS)
    @AppStorage(Workspace.calendarKey) private var showCalendar = true
    #endif

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Task") { router?.open(.newTask) }
                .keyboardShortcut("n")
            Button("New Event") { router?.open(.newEvent()) }
                .keyboardShortcut("n", modifiers: [.command, .shift])
            Button("Block Time") { router?.open(.blockTime()) }
                .keyboardShortcut("b", modifiers: [.command, .option])
            Button("Add by Voice") { router?.open(.voice) }
                .keyboardShortcut("v", modifiers: [.command, .option])
            Divider()
            Button("Sync Now") { Task { await model.sync() } }
                .keyboardShortcut("r")
        }
        #if os(macOS)
        CommandGroup(before: .sidebar) {
            ForEach(Array(Router.Place.sidebar.enumerated()), id: \.element) { i, place in
                Button(place.title) { router?.go(place) }
                    .keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: .command)
            }
            Button("Routines") { router?.selection = .routines }
                .keyboardShortcut("5", modifiers: .command)
            Button("Year") { router?.selection = .year }
                .keyboardShortcut("6", modifiers: .command)
                .disabled(model.state?.hasYear != true)
            Divider()
            Button(showCalendar ? "Hide Calendar" : "Show Calendar") { showCalendar.toggle() }
                .keyboardShortcut("k", modifiers: [.command, .option])
                .disabled(router?.selection == .year) // no calendar beside the year
            Divider()
        }
        #endif
        CommandMenu("Routines") {
            ForEach(Array(Router.Flow.allCases.enumerated()), id: \.element) { i, flow in
                Button(flow.title) { router?.open(.flow(flow)) }
                    .keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: [.command, .option])
            }
        }
    }
}

/// The router of the window in front, so menu commands act on that window only.
struct FocusedRouterKey: FocusedValueKey {
    typealias Value = Router
}

extension FocusedValues {
    var router: Router? {
        get { self[FocusedRouterKey.self] }
        set { self[FocusedRouterKey.self] = newValue }
    }
}
