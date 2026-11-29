import PlannerKit
import SwiftUI
import WidgetKit

// Up next: the block you're in with a live countdown and its next step, or what's coming and
// when. Done, +15 and Start now work from the widget. Also the Lock Screen and StandBy set.

struct UpNextWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let snapshot = entry.snapshot {
                content(snapshot)
            } else {
                NotConnectedView().plannerBackground()
            }
        }
        .widgetURL(PlannerLink.today.url)
    }

    @ViewBuilder
    private func content(_ s: WidgetSnapshot) -> some View {
        let now = s.now(at: entry.date)
        let focus = now ?? s.nextToday(at: entry.date)
        switch family {
        case .systemMedium:
            UpNextMedium(snapshot: s, date: entry.date, current: now, focus: focus)
                .plannerBackground(focus.map { projectTint($0.color) })
        case .accessoryRectangular:
            UpNextRectangular(date: entry.date, current: now, focus: focus).accessoryBackground()
        case .accessoryInline:
            UpNextInline(date: entry.date, current: now, focus: focus).accessoryBackground()
        case .accessoryCircular:
            UpNextCircular(date: entry.date, current: now, focus: focus).accessoryBackground()
        default:
            UpNextSmall(snapshot: s, date: entry.date, current: now, focus: focus)
                .plannerBackground(focus.map { projectTint($0.color) })
        }
    }
}

/// "NOW" or "NEXT · in 25 min" over the title.
private struct MomentLabel: View {
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block

    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(projectTint(focus.color)).frame(width: 6, height: 6)
            Text(current != nil ? "NOW" : "NEXT")
                .font(.w(.caption2, .heavy))
                .tracking(0.5)
                .foregroundStyle(projectTint(focus.color))
            if current == nil {
                Text(focus.start, style: .relative)
                    .font(.w(.caption2, .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .widgetAccentable()
    }
}

/// Minutes left in the block, counting down, with a bar.
private struct Countdown: View {
    var block: WidgetSnapshot.Block
    var large = true

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(timerInterval: block.start...block.end, countsDown: true)
                    .font(large ? .w(.title2, .semibold, design: .rounded) : .w(.title3, .semibold, design: .rounded))
                    .monospacedDigit()
                    .lineLimit(1)
                Spacer(minLength: 2)
                Text("to \(Format.shortClock(block.end))")
                    .font(.w(.caption2, .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .layoutPriority(1)
            }
            TimerBar(range: block.start...block.end, color: projectTint(block.color))
        }
    }
}

struct UpNextSmall: View {
    var snapshot: WidgetSnapshot
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block?

    var body: some View {
        if let focus {
            VStack(alignment: .leading, spacing: 0) {
                MomentLabel(date: date, current: current, focus: focus)
                Text(focus.title)
                    .font(.w(.headline))
                    .lineLimit(current == nil ? 3 : 2)
                    .padding(.top, 4)
                if let step = focus.step {
                    Label(step, systemImage: "circle")
                        .font(.w(.caption))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .labelStyle(StepLabelStyle())
                        .padding(.top, 2)
                } else if current == nil {
                    Text(focus.span(at: date)).font(.w(.caption)).foregroundStyle(.secondary).padding(.top, 2)
                }
                Spacer(minLength: 4)
                if let current {
                    Countdown(block: current, large: false)
                    if current.actionable {
                        HStack(spacing: 6) {
                            PillButton(title: "Done", symbol: "checkmark", intent: CompleteBlockIntent(blockID: current.id), color: projectTint(current.color), filled: true)
                            PillButton(title: "+15", symbol: nil, intent: ExtendBlockIntent(blockID: current.id), color: projectTint(current.color))
                        }
                        .padding(.top, 8)
                    }
                } else if focus.actionable, focus.start.timeIntervalSince(date) < 3 * 3600 {
                    PillButton(title: "Start now", symbol: "play.fill", intent: StartBlockNowIntent(blockID: focus.id), color: projectTint(focus.color), filled: true)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            ClearDay(snapshot: snapshot, date: date)
        }
    }
}

/// Nothing booked for the rest of the day: say so, with tomorrow's first thing.
private struct ClearDay: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            WidgetHeader(title: "Up next", symbol: "sparkles", color: .green)
            Spacer(minLength: 0)
            Text("Nothing else today")
                .font(.w(.headline))
            if let first = snapshot.tomorrow(at: date).first {
                Text("Tomorrow \(Format.shortClock(first.start)) · \(first.title)")
                    .font(.w(.caption))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            } else {
                Text("\(snapshot.open.count) open tasks").font(.w(.caption)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct StepLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) {
            configuration.icon.font(.system(size: 8, weight: .semibold)).foregroundStyle(.tertiary)
            configuration.title
        }
    }
}

struct UpNextMedium: View {
    var snapshot: WidgetSnapshot
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block?

    var body: some View {
        if focus == nil {
            ClearDay(snapshot: snapshot, date: date)
        } else {
            HStack(alignment: .top, spacing: 14) {
                UpNextSmall(snapshot: snapshot, date: date, current: current, focus: focus)
                    .frame(maxWidth: .infinity)
                VStack(alignment: .leading, spacing: 7) {
                    Text("THEN")
                        .font(.w(.caption2, .heavy))
                        .tracking(0.5)
                        .foregroundStyle(.secondary)
                    let later = snapshot.upcoming(at: date, limit: 4).filter { $0.id != focus?.id }.prefix(3)
                    if later.isEmpty {
                        Text("Free after this").font(.w(.caption)).foregroundStyle(.secondary)
                    }
                    ForEach(Array(later)) { block in
                        HStack(spacing: 7) {
                            ColorBar(color: block.color, height: 28)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(block.title).font(.w(.caption, .semibold)).lineLimit(1)
                                Text(Format.shortClock(block.start)).font(.w(.caption2)).foregroundStyle(.secondary).monospacedDigit()
                            }
                        }
                    }
                    Spacer(minLength: 0)
                    StaleNote(snapshot: snapshot, now: date)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

// MARK: Lock Screen

struct UpNextRectangular: View {
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block?

    var body: some View {
        if let focus {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Image(systemName: current != nil ? "record.circle" : "arrow.forward.circle")
                    Text(current != nil ? "Now · until \(Format.shortClock(focus.end))" : "Next · \(Format.shortClock(focus.start))")
                }
                .font(.w(.caption2, .semibold))
                .widgetAccentable()
                Text(focus.title).font(.w(.headline)).lineLimit(1)
                if let current {
                    TimerBar(range: current.start...current.end, color: .white)
                } else if let step = focus.step {
                    Text(step).font(.w(.caption)).lineLimit(1)
                } else {
                    Text(focus.start, style: .relative).font(.w(.caption))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            VStack(alignment: .leading, spacing: 1) {
                Label("Planner", systemImage: "checklist").font(.w(.caption2, .semibold)).widgetAccentable()
                Text("Nothing else today").font(.w(.headline)).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct UpNextInline: View {
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block?

    var body: some View {
        if let current {
            Text("\(current.title) · until \(Format.shortClock(current.end))")
        } else if let focus {
            Text("Next: \(focus.title) · \(Format.shortClock(focus.start))")
        } else {
            Text("Planner: clear")
        }
    }
}

struct UpNextCircular: View {
    var date: Date
    var current: WidgetSnapshot.Block?
    var focus: WidgetSnapshot.Block?
    @Environment(\.widgetGallery) private var gallery

    var body: some View {
        if let current, gallery {
            let total = current.end.timeIntervalSince(current.start)
            Gauge(value: max(0, current.end.timeIntervalSince(date)), in: 0...max(total, 1)) {
                EmptyView()
            } currentValueLabel: {
                Image(systemName: "timer").font(.system(size: 16, weight: .semibold))
            }
            .gaugeStyle(.accessoryCircularCapacity)
        } else if let current {
            ProgressView(timerInterval: current.start...current.end, countsDown: true) {
                EmptyView()
            } currentValueLabel: {
                Image(systemName: "timer").font(.system(size: 16, weight: .semibold))
            }
            .progressViewStyle(.circular)
            .widgetAccentable()
        } else {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 0) {
                    Image(systemName: focus == nil ? "checkmark" : "arrow.forward").font(.system(size: 11, weight: .bold))
                    Text(focus.map { Format.shortClock($0.start) } ?? "Clear")
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                }
                .padding(4)
            }
            .widgetAccentable()
        }
    }
}

struct UpNextWidget: Widget {
    var body: some WidgetConfiguration {
        // The kind is the old Now & Next widget's, so widgets already placed carry on.
        StaticConfiguration(kind: "PlannerNowNext", provider: SnapshotProvider()) { entry in
            FamilyReader { UpNextWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Up Next")
        .description("The block you're in with a countdown, or what's next. Tick it off or add 15 minutes.")
        #if os(iOS)
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline, .accessoryCircular])
        #else
        .supportedFamilies([.systemSmall, .systemMedium])
        #endif
    }
}

/// Hands the widget family to views that also render outside a widget (the design gallery).
struct FamilyReader<Content: View>: View {
    @Environment(\.widgetFamily) private var family
    @ViewBuilder var content: (WidgetFamily) -> Content

    var body: some View { content(family) }
}
