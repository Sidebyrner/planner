import PlannerKit
import SwiftUI

struct ContentView: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router
    #if os(iOS)
    @State private var keyboardUp = false
    /// The add field docked above the tab bar, shared by every tab.
    @State private var dock = AddDock()
    @FocusState private var dockFocused: Bool
    /// Regular on iPad (full screen or a wide split): sidebar plus calendar, like the Mac.
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif

    var body: some View {
        @Bindable var model = model
        Group {
            if !model.isConfigured {
                NavigationStack {
                    SettingsView(onboarding: true)
                }
            } else {
                main
            }
        }
        .routerSheets()
        // Held back while a routine or add sheet is open: presenting it would close that sheet.
        // Routines show their errors inline instead.
        .confirmationDialog(
            model.taskToDelete.map { "Delete “\($0.title)”?" } ?? "",
            isPresented: Binding(get: { model.taskToDelete != nil }, set: { if !$0 { model.taskToDelete = nil } }),
            titleVisibility: .visible,
            presenting: model.taskToDelete
        ) { task in
            Button("Delete Task", role: .destructive) { Task { await model.delete(task) } }
        } message: { _ in
            Text("Its booked time comes off the calendar too. This can't be undone.")
        }
        .alert("Planner", isPresented: Binding(get: { model.actionError != nil && router.sheet == nil }, set: { if !$0 { model.actionError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.actionError ?? "")
        }
    }

    @ViewBuilder
    private var main: some View {
        #if os(macOS)
        split
        #else
        if sizeClass == .regular {
            split.onAppear { router.splitLayout = true }
        } else {
            tabs.onAppear { router.splitLayout = false }
        }
        #endif
    }

    /// Mac and wide iPad: the source list, then what it selects with the calendar beside it.
    private var split: some View {
        NavigationSplitView {
            SourceList()
                .navigationSplitViewColumnWidth(min: 190, ideal: 220, max: 300)
        } detail: {
            Workspace()
        }
    }

    #if os(iOS)
    @ViewBuilder
    private var tabs: some View {
        @Bindable var router = router
        @Bindable var dock = dock
        // The system tab bar can't make one tab stand out, so the tabs keep their state in a
        // TabView with its bar hidden and our own bar sits along the bottom.
        TabView(selection: $router.place) {
            tab(.inbox) { InboxView() }
            tab(.calendar) { CalendarView() }
            tab(.today) { TodayView() }
            tab(.tasks) { TaskListView() }
            tab(.projects) { ProjectsHomeView() }
        }
        // The add dock, then the tab bar. Inside a conversation both step aside for its reply
        // field; with the keyboard up the bar hides and the dock rides above the keyboard.
        .overlay(alignment: .bottom) {
            if !router.chromeHidden {
                VStack(spacing: Self.dockGap) {
                    TaskSearchBar(text: $dock.text, focused: $dockFocused, matches: dock.matches, docked: true)
                    if !keyboardUp {
                        PlannerTabBar()
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        // After the overlay, so the dock's field sees it too (a project page sets it).
        .environment(dock)
        .animation(.planner, value: keyboardUp)
        .animation(.planner, value: router.chromeHidden)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .onAppear {
            // Settings left the tab bar; `-PlannerTab settings` still opens it.
            if UserDefaults.standard.string(forKey: "PlannerTab") == "settings" { router.open(.settings) }
        }
    }
    #endif
}

#if os(iOS)
extension ContentView {
    /// Room the add dock takes (its 50-point field and the space under it).
    static let dockRoom: CGFloat = 62
    /// Room the add dock and tab bar take, kept clear inside each tab so lists sit above them.
    static let tabBarRoom: CGFloat = dockRoom + dockGap + 66
    /// Space between the dock and the bar, so the raised Today disc clears the dock.
    static let dockGap: CGFloat = 20

    private func tab<V: View>(_ place: Router.Place, @ViewBuilder content: () -> V) -> some View {
        NavigationStack {
            content()
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) { SettingsButton() }
                }
                .syncBanner()
        }
        // On the stack, so pushed pages (a project, a conversation) keep clear of the bar too.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Color.clear.frame(height: router.chromeHidden ? 0 : keyboardUp ? Self.dockRoom : Self.tabBarRoom)
        }
        // Tapping the tab again rebuilds its stack: back to the first page, scrolled to the top.
        .id(router.resets[place, default: 0])
        .toolbar(.hidden, for: .tabBar)
        .tag(place)
    }
}

/// The bottom bar: Inbox · Calendar · Today · Tasks · Projects, each named under its icon, with
/// Today raised in the middle as the app's home. Tapping the tab you're on takes it back to its
/// first page.
struct PlannerTabBar: View {
    @Environment(Router.self) private var router
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            item(.inbox, badge: model.inboxUnread)
            item(.calendar)
            today
            item(.tasks)
            item(.projects)
        }
        .padding(.horizontal, 8)
        .frame(height: 64)
        .background { barBackground }
        .padding(.horizontal, 18)
        .padding(.bottom, 2)
        .animation(reduceMotion ? nil : .planner, value: router.place)
        .sensoryFeedback(.selection, trigger: router.place)
    }

    @ViewBuilder private var barBackground: some View {
        let shape = Capsule(style: .continuous)
        if #available(iOS 26.0, *) {
            Color.clear.glassEffect(.regular, in: shape)
                .shadow(color: .black.opacity(0.1), radius: 14, y: 4)
        } else {
            shape.fill(.regularMaterial)
                .overlay(shape.strokeBorder(Color.cardBorder, lineWidth: 0.75))
                .shadow(color: .black.opacity(0.12), radius: 16, y: 4)
        }
    }

    /// Switches straight away, like the system tab bar: animating the switch made every
    /// incoming page fade and settle, which read as lag. Only the bar's highlight animates.
    private func tap(_ place: Router.Place) {
        router.tap(place)
    }

    private func item(_ place: Router.Place, badge: Int = 0) -> some View {
        let on = router.place == place
        return Button { tap(place) } label: {
            VStack(spacing: 5) {
                Image(systemName: place.symbol)
                    .font(.system(size: 22, weight: on ? .semibold : .regular))
                    .symbolVariant(on ? .fill : .none)
                    .frame(height: 26)
                    .overlay(alignment: .topTrailing) {
                        if badge > 0 {
                            Text(badge > 99 ? "99+" : "\(badge)")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 5)
                                .frame(minWidth: 18, minHeight: 18)
                                .background(Color.red, in: Capsule())
                                .offset(x: 10, y: -6)
                                .contentTransition(.numericText())
                        }
                    }
                name(place.title, on: on)
            }
            .foregroundStyle(on ? Color.accentColor : Color.primary.opacity(0.55))
            .frame(maxWidth: .infinity, minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(scale: 0.88))
        .accessibilityLabel(place.title)
        // The bar keeps a fixed size; with large text, press and hold shows the name big
        // (the Large Content Viewer, as in Apple's own tab bars).
        .accessibilityShowsLargeContentViewer { Label(place.title, systemImage: place.symbol) }
        .accessibilityValue(badge > 0 ? "\(badge) unread" : "")
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityHint(on ? "Back to the first page" : "")
    }

    /// The tab's name under its icon. Fixed size, like the system tab bar's: the Large Content
    /// Viewer shows it big.
    private func name(_ title: String, on: Bool) -> some View {
        Text(title)
            .font(.system(size: 10, weight: on ? .semibold : .medium))
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .dynamicTypeSize(.large)
    }

    /// Today: a raised ink disc in the middle slot, its name lined up with the others.
    private var today: some View {
        let on = router.place == .today
        return Button { tap(.today) } label: {
            VStack(spacing: 5) {
                // The disc rises from where the other icons sit, above the bar's top edge.
                Color.clear.frame(height: 26).overlay(alignment: .bottom) {
                    Image(systemName: "sun.max.fill")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(Color.onInk)
                        .symbolEffect(.bounce, value: on)
                        .frame(width: 52, height: 52)
                        .background(Color.ink, in: Circle())
                        .overlay(Circle().strokeBorder(Color.accentColor, lineWidth: on ? 2.5 : 0).padding(-4))
                        .shadow(color: .black.opacity(0.25), radius: 8, y: 4)
                        .scaleEffect(on ? 1.04 : 1)
                }
                name("Today", on: on)
                    .foregroundStyle(on ? Color.accentColor : Color.primary.opacity(0.55))
            }
            .frame(maxWidth: .infinity, minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(scale: 0.9))
        .accessibilityShowsLargeContentViewer { Label("Today", systemImage: "sun.max.fill") }
        .accessibilityLabel("Today")
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
    }
}
#endif

/// A compact pill above the tab bar when the last sync failed or the server put a block back.
struct SyncBanner: View {
    @Environment(AppModel.self) private var model
    @State private var expanded = false

    var body: some View {
        if let error = model.syncError {
            pill(
                systemImage: "wifi.exclamationmark",
                title: model.pendingChanges > 0
                    ? "Not synced · \(model.pendingChanges) \(model.pendingChanges == 1 ? "change" : "changes") waiting"
                    : "Not synced",
                detail: [error, model.lastSyncAt.map { "Last synced \(Format.relative($0))." }].compactMap { $0 }.joined(separator: " "),
                action: model.suggestedServer != nil ? ("Use :8443", useSuggestion) : ("Retry", retry)
            )
        } else if let refusal = model.bridgeRefusal {
            pill(
                systemImage: "calendar.badge.exclamationmark",
                title: refusal.code == "google_connected" ? "Calendar comes from Google" : "Another device syncs your calendars",
                detail: refusal.message,
                action: refusal.code == "other_bridge" ? ("Use This Device", takeOver) : ("Turn Off Here", stopBridging)
            )
        } else if !model.rejectedMoves.isEmpty {
            pill(
                systemImage: "arrow.uturn.backward",
                title: "Planner put \(model.rejectedMoves.count == 1 ? "a block" : "\(model.rejectedMoves.count) blocks") back",
                detail: model.rejectedMoves.map(\.reason).joined(separator: " "),
                action: nil
            )
        }
    }

    private func useSuggestion() {
        model.useSuggestedServer()
    }

    private func takeOver() {
        Task { await model.takeOverCalendarBridge() }
    }

    private func stopBridging() {
        model.stopBeingCalendarBridge()
    }

    private func retry() {
        Task { await model.sync() }
    }

    private func pill(systemImage: String, title: String, detail: String, action: (String, () -> Void)?) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: systemImage).foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.subheadline.weight(.semibold))
                if expanded {
                    Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 4)
            if let action {
                Button(action.0, action: action.1)
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.orange.opacity(0.35)))
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
        .contentShape(Rectangle())
        .onTapGesture { withAnimation { expanded.toggle() } }
        .accessibilityElement(children: .combine)
        .accessibilityHint("Shows the details")
    }
}

extension View {
    /// Puts the sync status pill along the bottom edge, out of the way of titles.
    func syncBanner() -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) { SyncBanner() }
    }
}

#Preview {
    ContentView()
        .environment(AppModel(calendarStore: InMemoryCalendarStore()))
        .environment(Router())
}
