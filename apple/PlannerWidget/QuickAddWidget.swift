import PlannerKit
import SwiftUI
import WidgetKit

// Quick add: one tap to a new task, or straight to voice, a new event or the Inbox.

private struct AddTile: View {
    var title: String
    var symbol: String
    var sheet: String
    var prominent = false

    var body: some View {
        Button(intent: OpenPlannerSheetIntent(sheet)) {
            VStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: prominent ? 22 : 17, weight: .semibold))
                    .frame(height: 24)
                Text(title)
                    .font(.w(.caption, .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(prominent ? Color.onInk : Color.primary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(prominent ? AnyShapeStyle(Color.ink) : AnyShapeStyle(Color.widgetRaised))
            )
            .widgetAccentable(prominent)
        }
        .buttonStyle(.plain)
    }
}

struct QuickAddWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if family == .systemMedium {
                VStack(alignment: .leading, spacing: 8) {
                    WidgetHeader(title: "Add to Planner", symbol: "plus.circle.fill", color: .primary) {
                        if let s = entry.snapshot { Text(summary(s)) }
                    }
                    HStack(spacing: 8) {
                        AddTile(title: "Task", symbol: "plus", sheet: "quickAdd", prominent: true)
                        AddTile(title: "Event", symbol: "calendar.badge.plus", sheet: "event")
                        AddTile(title: "Speak", symbol: "mic.fill", sheet: "voice")
                        AddTile(title: "Inbox", symbol: "tray.fill", sheet: "inbox")
                    }
                }
            } else {
                VStack(spacing: 8) {
                    AddTile(title: "New task", symbol: "plus", sheet: "quickAdd", prominent: true)
                    HStack(spacing: 8) {
                        AddTile(title: "Speak", symbol: "mic.fill", sheet: "voice")
                        AddTile(title: "Event", symbol: "calendar", sheet: "event")
                    }
                    .frame(height: 54)
                }
            }
        }
        .plannerBackground()
    }

    private func summary(_ s: WidgetSnapshot) -> String {
        let free = s.gaps(at: entry.date, minMinutes: 15).first
        return free.map { "Free \(Format.shortClock($0.start))" } ?? "\(s.open.count) open"
    }
}

struct QuickAddWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PlannerQuickAdd", provider: SnapshotProvider()) { entry in
            FamilyReader { QuickAddWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Quick Add")
        .description("Add a task, an event or a voice note in one tap.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
