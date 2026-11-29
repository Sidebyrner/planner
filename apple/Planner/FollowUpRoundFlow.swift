import PlannerKit
import SwiftUI

// MARK: - Follow-up round

/// One follow-up at a time: chase them, mark it come through, or come back later.
struct FollowUpRoundFlow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var nudging: String?
    @State private var queue: [String] = []
    @State private var index = 0
    @State private var handled = 0
    @State private var started = false

    private var current: PlannerTask? { index < queue.count ? model.task(id: queue[index]) : nil }

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                if !queue.isEmpty {
                    ProgressView(value: Double(min(index, queue.count)), total: Double(queue.count))
                        .accessibilityLabel("\(min(index, queue.count)) of \(queue.count) done")
                }
                if let task = current {
                    card(task)
                    Spacer(minLength: 0)
                    actions(task)
                } else {
                    Spacer()
                    Image(systemName: "checkmark.seal.fill").font(.system(size: 56)).foregroundStyle(.green)
                    Text(queue.isEmpty ? "Nobody to chase right now." : "Round done. \(handled) handled.")
                        .font(.title2.weight(.semibold))
                    let waiting = model.people.reduce(0) { $0 + $1.pending.count }
                    if waiting > 0 {
                        Text("Still waiting on \(waiting) thing\(waiting == 1 ? "" : "s"); they'll come back on their follow-up dates.")
                            .foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    Spacer()
                    Button("Done") {
                        if !queue.isEmpty { Router.Flow.followUps.markDone() }
                        dismiss()
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large)
                }
            }
            .padding(20)
            .background(Color.pageBackground)
            .navigationTitle(queue.isEmpty ? "Follow-ups" : "Follow-up \(min(index + 1, queue.count)) of \(queue.count)")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .sheet(item: Binding(get: { nudging.map(IdentifiedString.init) }, set: { nudging = $0?.id })) { item in
                NudgeSheet(taskId: item.id) {
                    // Sent: count it and move to the next person once the sheet closes.
                    handled += 1
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                        nudging = nil
                        withAnimation(.planner) { index += 1 }
                    }
                }
            }
            .onAppear {
                guard !started else { return }
                started = true
                queue = model.people.flatMap { $0.due.map(\.id) }
            }
        }
    }

    private func card(_ task: PlannerTask) -> some View {
        let person = model.people.first { $0.id == (task.waitingOn ?? "").lowercased() }
        let contact = task.contact ?? person?.contact
        return Card {
            HStack(spacing: 12) {
                Text(String((task.waitingOn ?? "?").prefix(1)).uppercased())
                    .font(.title2.weight(.bold)).foregroundStyle(.white)
                    .frame(width: 52, height: 52)
                    .background(Color.indigo.gradient, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text(task.waitingOn ?? "Someone").font(.title3.weight(.semibold))
                    if let p = model.project(id: task.projectId) { ProjectChip(project: p) }
                }
                Spacer()
            }
            Text(task.title).font(.title2.weight(.bold))
            if task.hasReply, let at = task.repliedAt {
                Label("Replied \(Format.relative(at))", systemImage: "envelope.open.fill")
                    .font(.headline)
                    .foregroundStyle(.green)
                if let snippet = task.replySnippet, !snippet.isEmpty { ReplyQuote(text: snippet) }
            }
            Text([
                "Waiting since \(task.createdAt.formatted(.dateTime.month().day()))",
                task.followUpAt.map { "follow-up was \(Format.relative($0))" },
            ].compactMap { $0 }.joined(separator: " · "))
                .font(.callout).foregroundStyle(.secondary)
            if !task.notes.isEmpty { Text(task.notes).font(.callout) }
            ForEach(task.links) { link in
                if let url = link.destination {
                    Link(destination: url) { Label(link.label, systemImage: TaskLinkIcon.name(for: url)) }
                }
            }
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                Text("Draft").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Text(Nudge.text(for: task)).font(.callout).italic()
                Button { nudging = task.id } label: {
                    Label(contact?.phone != nil || contact?.email != nil ? "Edit & Send Nudge" : "Edit & Copy Nudge", systemImage: "paperplane.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.indigo)
                .controlSize(.large)
            }
        }
    }

    private func actions(_ task: PlannerTask) -> some View {
        VStack(spacing: 10) {
            Button { act { await model.gotIt(task) } } label: {
                Label("They came through", systemImage: "checkmark.circle.fill").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).tint(.green)
            HStack {
                Button { act { await model.snooze(task, days: 2) } } label: { Text("Chased · 2 days").frame(maxWidth: .infinity) }
                Button { act { await model.snooze(task, days: 7) } } label: { Text("Chased · a week").frame(maxWidth: .infinity) }
            }
            .buttonStyle(.bordered)
            Button("Skip for now") { withAnimation { index += 1 } }
                .buttonStyle(.borderless)
        }
        .controlSize(.large)
    }

    private func act(_ work: @escaping () async -> Void) {
        Task {
            await work()
            handled += 1
            withAnimation { index += 1 }
        }
    }
}
