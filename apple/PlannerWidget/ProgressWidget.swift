import PlannerKit
import SwiftUI
import WidgetKit

// Progress: today's done ring, the streak, and blocks kept this week. Also a Lock Screen ring.

struct ProgressRing: View {
    var done: Int
    var planned: Int
    var color: Color = .green
    var lineWidth: CGFloat = 8

    var body: some View {
        let fraction = planned == 0 ? (done > 0 ? 1 : 0) : min(1, Double(done) / Double(planned))
        ZStack {
            Circle().stroke(Color.widgetTrack, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: fraction)
                .stroke(color.gradient, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .widgetAccentable()
        }
    }
}

struct ProgressWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let s = entry.snapshot {
                let planned = s.plannedToday(at: entry.date)
                switch family {
                case .accessoryCircular:
                    ProgressCircular(snapshot: s, planned: planned).accessoryBackground()
                case .accessoryRectangular:
                    ProgressRectangular(snapshot: s, planned: planned).accessoryBackground()
                default:
                    ProgressSmall(snapshot: s, date: entry.date, planned: planned)
                        .plannerBackground(.green, strength: 0.45)
                }
            } else {
                NotConnectedView().plannerBackground()
            }
        }
        .widgetURL(PlannerLink.today.url)
    }
}

struct ProgressCircular: View {
    var snapshot: WidgetSnapshot
    var planned: Int

    var body: some View {
        Gauge(value: Double(min(snapshot.doneToday, max(planned, 1))), in: 0...Double(max(planned, 1))) {
            Image(systemName: "checkmark")
        } currentValueLabel: {
            Text("\(snapshot.doneToday)").font(.system(size: 18, weight: .bold, design: .rounded))
        }
        .gaugeStyle(.accessoryCircularCapacity)
        .widgetAccentable()
    }
}

struct ProgressRectangular: View {
    var snapshot: WidgetSnapshot
    var planned: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(snapshot.streak > 1 ? "Today · \(snapshot.streak)-day streak" : "Today", systemImage: "checkmark.circle")
                .font(.w(.caption2, .semibold))
                .widgetAccentable()
            Text("\(snapshot.doneToday) of \(max(planned, snapshot.doneToday)) done").font(.w(.headline)).lineLimit(1)
            CountBar(value: snapshot.doneToday, total: planned)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ProgressSmall: View {
    var snapshot: WidgetSnapshot
    var date: Date
    var planned: Int

    var body: some View {
        let total = max(planned, snapshot.doneToday)
        VStack(alignment: .leading, spacing: 0) {
            WidgetHeader(title: "Progress", symbol: "chart.bar.fill", color: .green)
            Spacer(minLength: 6)
            HStack(alignment: .center, spacing: 12) {
                ZStack {
                    ProgressRing(done: snapshot.doneToday, planned: total, lineWidth: 9)
                    VStack(spacing: -2) {
                        Text("\(snapshot.doneToday)")
                            .font(.system(size: 24, weight: .bold, design: .rounded))
                            .contentTransition(.numericText())
                        Text("of \(total)").font(.w(.caption2, .medium)).foregroundStyle(.secondary)
                    }
                }
                .frame(width: 70, height: 70)
                VStack(alignment: .leading, spacing: 8) {
                    Stat(value: snapshot.streak == 0 ? "–" : "\(snapshot.streak)", label: snapshot.streak == 1 ? "day" : "days", symbol: "flame.fill", color: .orange)
                    Stat(value: "\(snapshot.keptThisWeek)", label: "kept", symbol: "calendar.badge.checkmark", color: .accentColor)
                }
            }
            Spacer(minLength: 6)
            Text(caption)
                .font(.w(.caption2, .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var caption: String {
        let left = max(0, planned - snapshot.doneToday)
        if planned > 0 && left == 0 { return "Day's list done" }
        if left > 0 { return "\(left) left today" }
        return snapshot.blocksThisWeek > 0 ? "\(snapshot.keptThisWeek) of \(snapshot.blocksThisWeek) blocks this week" : "Nothing planned yet"
    }
}

private struct Stat: View {
    var value: String
    var label: String
    var symbol: String
    var color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 3) {
                Image(systemName: symbol).font(.system(size: 11, weight: .bold)).foregroundStyle(color).widgetAccentable()
                Text(value).font(.system(size: 17, weight: .bold, design: .rounded))
            }
            Text(label).font(.w(.caption2)).foregroundStyle(.secondary)
        }
    }
}

struct ProgressWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PlannerProgress", provider: SnapshotProvider()) { entry in
            FamilyReader { ProgressWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Progress")
        .description("Today's tasks done, your streak and the blocks you've kept this week.")
        #if os(iOS)
        .supportedFamilies([.systemSmall, .accessoryCircular, .accessoryRectangular])
        #else
        .supportedFamilies([.systemSmall])
        #endif
    }
}
