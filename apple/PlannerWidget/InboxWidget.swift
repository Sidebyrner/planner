import PlannerKit
import SwiftUI
import WidgetKit

// Inbox & follow-ups: unread mail and who it's from, replies to tasks you're waiting on, and
// follow-ups that are due.

struct InboxWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let s = entry.snapshot {
                if family == .systemMedium {
                    InboxMedium(snapshot: s, date: entry.date)
                } else {
                    InboxSmall(snapshot: s, date: entry.date)
                }
            } else {
                NotConnectedView()
            }
        }
        .plannerBackground(.blue, strength: 0.5)
        .widgetURL(PlannerLink.inbox.url)
    }
}

/// "2 replies · 1 to chase".
private func followUpLine(_ s: WidgetSnapshot, _ date: Date) -> (text: String, color: Color)? {
    let due = s.followUpsDue(at: date)
    let replies = due.filter(\.replied).count
    let chase = due.count - replies
    var parts: [String] = []
    if replies > 0 { parts.append(replies == 1 ? "1 reply" : "\(replies) replies") }
    if chase > 0 { parts.append("\(chase) to chase") }
    return parts.isEmpty ? nil : (parts.joined(separator: " · "), replies > 0 ? .green : .orange)
}

struct InboxSmall: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            WidgetHeader(title: snapshot.gmailConnected ? "Inbox" : "Follow-ups", symbol: snapshot.gmailConnected ? "tray.fill" : "person.2.fill", color: .blue)
            Spacer(minLength: 4)
            if snapshot.gmailConnected, let inbox = snapshot.inbox {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text("\(inbox.unread)")
                        .font(.system(size: 38, weight: .bold, design: .rounded))
                        .contentTransition(.numericText())
                        .widgetAccentable()
                    Text("unread").font(.w(.caption, .medium)).foregroundStyle(.secondary)
                }
                if let person = inbox.people.first {
                    Text(person.name).font(.w(.caption, .semibold)).lineLimit(1)
                    Text(person.subject).font(.w(.caption2)).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text("Inbox zero").font(.w(.caption, .semibold)).foregroundStyle(.secondary)
                }
            } else {
                let due = snapshot.followUpsDue(at: date)
                Text("\(due.count)")
                    .font(.system(size: 38, weight: .bold, design: .rounded))
                    .widgetAccentable()
                Text(due.isEmpty ? "nothing to chase" : "to follow up")
                    .font(.w(.caption, .medium))
                    .foregroundStyle(.secondary)
            }
            if let line = followUpLine(snapshot, date), snapshot.gmailConnected {
                WidgetChip(text: line.text, color: line.color).padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct InboxMedium: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let due = snapshot.followUpsDue(at: date)
        HStack(alignment: .top, spacing: 14) {
            InboxSmall(snapshot: snapshot, date: date)
                .frame(width: 118)
            VStack(alignment: .leading, spacing: 7) {
                if !due.isEmpty {
                    Text("FOLLOW-UPS")
                        .font(.w(.caption2, .heavy)).tracking(0.5).foregroundStyle(.secondary)
                    ForEach(due.prefix(3)) { item in
                        WaitingRow(item: item, date: date)
                    }
                } else if let people = snapshot.inbox?.people, !people.isEmpty {
                    Text("FROM")
                        .font(.w(.caption2, .heavy)).tracking(0.5).foregroundStyle(.secondary)
                    ForEach(people.prefix(3), id: \.self) { person in
                        HStack(spacing: 8) {
                            WidgetAvatar(name: person.name, color: nil, size: 24)
                            VStack(alignment: .leading, spacing: 0) {
                                Text(person.name).font(.w(.caption, .semibold)).lineLimit(1)
                                Text(person.subject).font(.w(.caption2)).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                            if person.unread > 1 { Text("\(person.unread)").font(.w(.caption2, .bold)).foregroundStyle(.blue) }
                        }
                    }
                } else {
                    WidgetEmpty(symbol: "checkmark.circle.fill", title: "All caught up", detail: snapshot.waiting.isEmpty ? nil : "Waiting on \(snapshot.waiting.count)")
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct InboxWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PlannerInbox", provider: SnapshotProvider(withInbox: true)) { entry in
            FamilyReader { InboxWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Inbox & Follow-ups")
        .description("Unread mail, replies from people you're waiting on, and follow-ups that are due.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
