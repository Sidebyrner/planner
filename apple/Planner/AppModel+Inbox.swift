import Foundation
import PlannerKit

/// The Gmail inbox, fetched on demand (not part of the synced state).
@MainActor
@Observable
final class InboxStore {
    private(set) var people: [InboxPerson] = []
    private(set) var loadedAt: Date?
    private(set) var loading = false
    var error: String?

    var unread: Int { people.reduce(0) { $0 + $1.unread } }

    func load(_ api: PlannerAPI?, force: Bool = false) async {
        guard let api, !loading else { return }
        if !force, let loadedAt, Date().timeIntervalSince(loadedAt) < 30 { return }
        loading = true
        defer { loading = false }
        do {
            people = try await api.inbox()
            loadedAt = Date()
            error = nil
            // For the Inbox widget.
            SharedStore.inboxSummary = InboxSummary(people: people)
            SharedStore.reloadWidgets()
        } catch is CancellationError {
        } catch let error as URLError where error.code == .cancelled {
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Updates the list locally after reading or archiving, so it reacts at once.
    func markRead(_ threadId: String) {
        for i in people.indices {
            if let t = people[i].threads.firstIndex(where: { $0.id == threadId }), people[i].threads[t].unread {
                people[i].threads[t].unread = false
                people[i].unread = max(0, people[i].unread - 1)
            }
        }
    }

    func remove(_ threadId: String) {
        for i in people.indices { people[i].threads.removeAll { $0.id == threadId } }
        people.removeAll { $0.threads.isEmpty }
    }

    func reset() {
        people = []
        loadedAt = nil
    }
}

extension AppModel {
    var gmail: GmailStatus? { state?.gmail }
    var gmailConnected: Bool { state?.gmail?.connected == true }
    var gmailCanReply: Bool { state?.gmail?.canReply == true }
    var inboxUnread: Int { gmailConnected ? inbox.unread : 0 }

    /// Open tasks with this person as the contact: follow-ups and anything made from their mail.
    func tasks(for person: InboxPerson) -> [PlannerTask] {
        person.taskIds.compactMap { task(id: $0) }.filter { !$0.isDone }
    }

    func loadInbox(force: Bool = false) async {
        guard gmailConnected else { return }
        // Not tied to the view's task: when the view restarts it (Gmail turning connected at
        // launch), the restart skips a load already running, so that one has to finish.
        let api = engine?.api
        await Task { await inbox.load(api, force: force) }.value
    }

    func gmailLink() async -> URL? {
        guard let api = engine?.api else { return nil }
        do { return try await api.gmailLink() } catch {
            actionError = error.localizedDescription
            return nil
        }
    }

    func conversation(_ threadId: String) async -> InboxConversation? {
        guard let api = engine?.api else { return nil }
        do { return try await api.thread(id: threadId) } catch {
            inbox.error = error.localizedDescription
            return nil
        }
    }

    func reply(threadId: String, text: String) async -> InboxConversation? {
        guard let api = engine?.api else { return nil }
        do {
            let updated = try await api.reply(threadId: threadId, text: text)
            await sync() // a waiting follow-up may have moved on
            await inbox.load(api, force: true)
            return updated
        } catch {
            inbox.error = error.localizedDescription
            return nil
        }
    }

    func markRead(threadId: String) async {
        inbox.markRead(threadId)
        guard let api = engine?.api else { return }
        try? await api.markRead(threadId: threadId)
    }

    func archive(threadId: String) async {
        inbox.remove(threadId)
        guard let api = engine?.api else { return }
        do { try await api.archive(threadId: threadId) } catch { inbox.error = error.localizedDescription }
    }

    @discardableResult
    func makeTask(threadId: String, kind: PlannerAPI.ThreadTaskKind, fields: PlannerAPI.EmailTaskFields = .init()) async -> PlannerTask? {
        guard let api = engine?.api else { return nil }
        do {
            let task = try await api.makeTask(threadId: threadId, kind: kind, fields: fields)
            await sync()
            await inbox.load(api, force: true)
            return task
        } catch {
            inbox.error = error.localizedDescription
            return nil
        }
    }

    /// Stars or unstars a thread (a starred one becomes a task within a couple of minutes).
    func flag(threadId: String, _ flagged: Bool) async {
        guard let api = engine?.api else { return }
        do {
            try await api.flag(threadId: threadId, flagged: flagged)
            await inbox.load(api, force: true)
        } catch {
            inbox.error = error.localizedDescription
        }
    }

    /// Nothing to do but worth keeping: unstar, file under the keep label, remove its task.
    @discardableResult
    func keep(threadId: String) async -> Bool {
        guard let api = engine?.api else { return false }
        do {
            try await api.keep(threadId: threadId)
            await sync()
            return true
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    /// The person whose inbox thread this is, if it's in the loaded inbox.
    func person(withThread threadId: String) -> InboxPerson? {
        inbox.people.first { $0.threads.contains { $0.id == threadId } }
    }
}

extension AppModel {
    /// The Priority view: someone with a thread Gmail marked Important or you starred, or with a
    /// task waiting on them. Before the server says what's Important, starred and waiting only.
    func isPriority(_ person: InboxPerson) -> Bool {
        person.threads.contains { ($0.important ?? false) || $0.isFlagged }
            || tasks(for: person).contains { $0.waitingOn != nil }
    }
}
