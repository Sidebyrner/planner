import PlannerKit
import SwiftUI
import WidgetKit

// Every widget draws a WidgetSnapshot. It comes from the server when the widget can reach it
// (the token is in the shared Keychain and the App Group) and otherwise from the app's cached
// state, which the app refreshes on every sync. Changes still waiting in the outbox (a tick
// made offline) are laid on top either way.

struct PlannerEntry: TimelineEntry {
    let date: Date
    var snapshot: WidgetSnapshot?
}

enum WidgetLoader {
    /// A short-lived session: a widget has seconds, not a minute, to fetch.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 12
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    static func api() -> PlannerAPI? {
        guard let api = try? PlannerConnection.api() else { return nil }
        return PlannerAPI(baseURL: api.baseURL, token: SharedCredentials.token, transport: URLSessionTransport(session: session))
    }

    static func snapshot(withInbox: Bool = false, now: Date = Date()) async -> WidgetSnapshot? {
        let cache = SharedStore.cache()
        var state: AppState?
        var live = false
        let api = api()
        if let api, let fresh = try? await api.state() {
            var merged = fresh
            for change in cache.loadOutbox() { Outbox.apply(change.kind, to: &merged, now: change.madeAt) }
            state = merged
            live = true
        } else {
            state = cache.loadState()
        }
        guard let state else { return nil }

        var inbox = SharedStore.inboxSummary
        if withInbox, live, state.gmail?.connected == true, let api, let people = try? await api.inbox() {
            inbox = InboxSummary(people: people, now: now)
            SharedStore.inboxSummary = inbox
        }
        let file = cache.directory.appending(path: "state.json")
        let syncedAt = live ? now : (try? FileManager.default.attributesOfItem(atPath: file.path())[.modificationDate]) as? Date
        return WidgetSnapshot.make(state: state, now: now, live: live, syncedAt: syncedAt, focus: SharedStore.focus, inbox: inbox)
    }

    /// One entry now, then one at each block start and end over the next six hours and every
    /// half hour (the progress ring, free time), so the widget moves on without fetching.
    static func entries(_ snapshot: WidgetSnapshot?, now: Date = Date()) -> [PlannerEntry] {
        guard let snapshot else { return [PlannerEntry(date: now, snapshot: nil)] }
        let horizon = now.addingTimeInterval(6 * 3600)
        var dates = Set(snapshot.blocks.flatMap { [$0.start, $0.end] }.filter { $0 > now && $0 < horizon })
        let half = 30 * 60.0
        var mark = Date(timeIntervalSinceReferenceDate: (now.timeIntervalSinceReferenceDate / half).rounded(.up) * half)
        while mark < now.addingTimeInterval(3 * 3600) {
            dates.insert(mark)
            mark = mark.addingTimeInterval(half)
        }
        return ([now] + dates.sorted().prefix(40)).map { PlannerEntry(date: $0, snapshot: snapshot) }
    }

    static var refresh: TimelineReloadPolicy { .after(Date().addingTimeInterval(15 * 60)) }
}

struct SnapshotProvider: TimelineProvider {
    var withInbox = false

    func placeholder(in context: Context) -> PlannerEntry { PlannerEntry(date: .now, snapshot: .sample()) }

    func getSnapshot(in context: Context, completion: @escaping (PlannerEntry) -> Void) {
        if context.isPreview { return completion(PlannerEntry(date: .now, snapshot: .sample())) }
        Task { completion(PlannerEntry(date: .now, snapshot: await WidgetLoader.snapshot(withInbox: withInbox) ?? .sample())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<PlannerEntry>) -> Void) {
        Task {
            let snapshot = await WidgetLoader.snapshot(withInbox: withInbox)
            completion(Timeline(entries: WidgetLoader.entries(snapshot), policy: WidgetLoader.refresh))
        }
    }
}
