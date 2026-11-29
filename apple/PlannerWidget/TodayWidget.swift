import PlannerKit
import SwiftUI
import WidgetKit

// Today: the rest of the day as a timeline (large), or the next three hours as a strip (medium).

struct TodayWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let s = entry.snapshot {
                if family == .systemMedium {
                    NextHoursStrip(snapshot: s, date: entry.date)
                        .plannerBackground(s.now(at: entry.date).map { projectTint($0.color) }, strength: 0.6)
                } else {
                    TodayTimeline(snapshot: s, date: entry.date)
                        .plannerBackground(s.now(at: entry.date).map { projectTint($0.color) }, strength: 0.6)
                }
            } else {
                NotConnectedView().plannerBackground()
            }
        }
        .widgetURL(PlannerLink.calendar.url)
    }
}

private func freeLabel(_ s: WidgetSnapshot, _ date: Date) -> String {
    let free = s.gaps(at: date, minMinutes: 15).reduce(0) { $0 + $1.minutes }
    return free >= 15 ? "\(Format.duration(free / 5 * 5)) free" : "booked up"
}

// MARK: Large

struct TodayTimeline: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let rest = snapshot.restOfToday(at: date)
        let due = snapshot.dueToday(at: date)
        let rows = due.isEmpty ? 7 : 5
        VStack(alignment: .leading, spacing: 8) {
            WidgetHeader(title: "Today", symbol: "sun.max.fill", color: .orange) {
                Text("\(date.formatted(.dateTime.weekday(.abbreviated).day())) · \(freeLabel(snapshot, date))")
            }
            if rest.isEmpty {
                let tomorrow = snapshot.tomorrow(at: date)
                if tomorrow.isEmpty {
                    WidgetEmpty(symbol: "checkmark.seal.fill", title: "Nothing else today", detail: "Nothing booked tomorrow yet")
                        .frame(maxHeight: due.isEmpty ? .infinity : 120)
                } else {
                    Label("Nothing else today", systemImage: "checkmark.seal.fill")
                        .font(.w(.subheadline, .semibold))
                        .foregroundStyle(.green)
                        .padding(.vertical, 4)
                    Text("TOMORROW")
                        .font(.w(.caption2, .heavy)).tracking(0.5).foregroundStyle(.secondary)
                    VStack(spacing: 4) {
                        ForEach(tomorrow.prefix(rows - 1)) { block in
                            WidgetTimelineRow(block: block, date: date)
                        }
                    }
                }
            } else {
                VStack(spacing: 4) {
                    ForEach(rest.prefix(rows)) { block in
                        WidgetTimelineRow(block: block, date: date)
                    }
                }
                if rest.count > rows {
                    Text("+\(rest.count - rows) more later")
                        .font(.w(.caption2, .medium))
                        .foregroundStyle(.secondary)
                        .padding(.leading, 52)
                }
            }
            Spacer(minLength: 0)
            if !due.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("DUE TODAY")
                            .font(.w(.caption2, .heavy))
                            .tracking(0.5)
                            .foregroundStyle(.secondary)
                        if due.count > 2 {
                            Spacer()
                            Text("+\(due.count - 2)").font(.w(.caption2, .semibold)).foregroundStyle(.secondary)
                        }
                    }
                    ForEach(due.prefix(2)) { item in
                        WidgetTaskRow(item: item, date: date, compact: true)
                    }
                }
                .padding(.top, 8)
                .overlay(alignment: .top) { Rectangle().fill(Color.widgetTrack).frame(height: 1) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

private struct WidgetTimelineRow: View {
    var block: WidgetSnapshot.Block
    var date: Date

    var body: some View {
        let isNow = block.start <= date
        HStack(spacing: 8) {
            Text(Format.shortClock(isNow ? date : block.start))
                .font(.w(.caption, isNow ? .bold : .medium))
                .monospacedDigit()
                .foregroundStyle(isNow ? projectTint(block.color) : .secondary)
                .frame(width: 48, alignment: .trailing)
                .lineLimit(1)
                .minimumScaleFactor(0.65)
            ColorBar(color: block.color, height: isNow ? 38 : 30)
            VStack(alignment: .leading, spacing: 1) {
                Text(block.title)
                    .font(.w(.subheadline, .semibold))
                    .lineLimit(1)
                Group {
                    if isNow, let step = block.step {
                        Text("Next: \(step)")
                    } else {
                        Text(isNow ? block.span(at: date) : "\(Format.duration(block.minutes))\(block.projectName.map { " · \($0)" } ?? "")")
                    }
                }
                .font(.w(.caption))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                if isNow {
                    TimerBar(range: block.start...block.end, color: projectTint(block.color), height: 3)
                        .padding(.top, 4)
                }
            }
            Spacer(minLength: 4)
            if block.actionable && isNow {
                BlockTick(blockID: block.id, color: block.color)
            }
        }
        .padding(.vertical, isNow ? 6 : 2)
        .padding(.trailing, isNow ? 8 : 0)
        .background {
            if isNow {
                RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.widgetRaised)
            }
        }
    }
}

// MARK: Medium

/// The next three hours as a strip: blocks as coloured tiles, free time as the empty track.
struct NextHoursStrip: View {
    var snapshot: WidgetSnapshot
    var date: Date
    private let span: TimeInterval = 3 * 3600

    var body: some View {
        let end = date.addingTimeInterval(span)
        let blocks = snapshot.blocks.filter { $0.end > date && $0.start < end }
        let now = snapshot.now(at: date)
        let next = snapshot.nextToday(at: date)
        VStack(alignment: .leading, spacing: 8) {
            WidgetHeader(title: "Next 3 hours", symbol: "clock.fill", color: .orange) {
                Text(freeLabel(snapshot, date))
            }
            GeometryReader { geo in
                let width = geo.size.width
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.widgetTrack)
                    ForEach(blocks) { block in
                        let x0 = max(0, block.start.timeIntervalSince(date)) / span * width
                        let x1 = min(span, block.end.timeIntervalSince(date)) / span * width
                        let w = max(4, x1 - x0 - 2)
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(projectTint(block.color).gradient)
                            .overlay(alignment: .leading) {
                                if w > 46 {
                                    Text(block.title)
                                        .font(.w(.caption2, .bold))
                                        .foregroundStyle(block.color?.inkOnFill ?? .white)
                                        .lineLimit(2)
                                        .padding(.horizontal, 6)
                                }
                            }
                            .frame(width: w, height: 40)
                            .offset(x: x0 + 1)
                            .widgetAccentable()
                    }
                    // Now.
                    Capsule().fill(Color.primary).frame(width: 2.5, height: 48).offset(x: -1, y: -4)
                }
                .frame(height: 40)
            }
            .frame(height: 40)
            HourTicks(date: date, span: span)
            Spacer(minLength: 0)
            if let line = now ?? next {
                HStack(spacing: 8) {
                    ColorBar(color: line.color, height: 26)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(line.title).font(.w(.subheadline, .semibold)).lineLimit(1)
                        Text(now != nil ? line.span(at: date) : "\(Format.shortClock(line.start)) · in \(Self.minutes(until: line.start, from: date))")
                            .font(.w(.caption)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if line.actionable {
                        if now != nil {
                            BlockTick(blockID: line.id, color: line.color)
                        } else {
                            PillButton(title: "Start", symbol: "play.fill", intent: StartBlockNowIntent(blockID: line.id), color: projectTint(line.color))
                        }
                    }
                }
            } else {
                Text("Free for the next three hours").font(.w(.subheadline, .semibold)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    static func minutes(until start: Date, from date: Date) -> String {
        Format.duration(max(1, Int(start.timeIntervalSince(date) / 60)))
    }
}

/// "3 PM · 4 PM · 5 PM" under the strip, each at its place.
private struct HourTicks: View {
    var date: Date
    var span: TimeInterval

    var body: some View {
        GeometryReader { geo in
            let calendar = Calendar.current
            let first = calendar.nextDate(after: date, matching: DateComponents(minute: 0), matchingPolicy: .nextTime) ?? date
            let hours = (0..<3).map { first.addingTimeInterval(Double($0) * 3600) }.filter { $0.timeIntervalSince(date) < span - 900 }
            ZStack(alignment: .topLeading) {
                ForEach(hours, id: \.self) { hour in
                    Text(Format.shortClock(hour))
                        .font(.w(.caption2, .medium))
                        .foregroundStyle(.secondary)
                        .fixedSize()
                        .offset(x: hour.timeIntervalSince(date) / span * geo.size.width - 8)
                }
            }
        }
        .frame(height: 13)
    }
}

struct TodayWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PlannerToday", provider: SnapshotProvider()) { entry in
            FamilyReader { TodayWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Today")
        .description("The rest of your day as a timeline, or the next three hours at a glance.")
        .supportedFamilies([.systemMedium, .systemLarge])
    }
}
