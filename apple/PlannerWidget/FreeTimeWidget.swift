import PlannerKit
import SwiftUI
import WidgetKit

// Free time: today's open stretches on a bar like the app's "Your day", the total, and what
// fits in the next one.

struct FreeTimeWidgetView: View {
    let entry: PlannerEntry
    let family: WidgetFamily

    var body: some View {
        Group {
            if let s = entry.snapshot {
                if family == .systemMedium {
                    FreeTimeMedium(snapshot: s, date: entry.date)
                } else {
                    FreeTimeSmall(snapshot: s, date: entry.date)
                }
            } else {
                NotConnectedView()
            }
        }
        .plannerBackground(.green, strength: 0.4)
        .widgetURL(PlannerLink.today.url)
    }
}

private func total(_ gaps: [DayMath.Gap]) -> String {
    let minutes = gaps.reduce(0) { $0 + $1.minutes }
    return minutes == 0 ? "None" : Format.duration(minutes / 5 * 5)
}

struct FreeTimeSmall: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let gaps = snapshot.gaps(at: date, minMinutes: 15)
        VStack(alignment: .leading, spacing: 2) {
            WidgetHeader(title: "Free today", symbol: "leaf.fill", color: .green)
            Spacer(minLength: 4)
            Text(total(gaps))
                .font(.system(size: 30, weight: .bold, design: .rounded))
                .minimumScaleFactor(0.7)
                .lineLimit(1)
                .widgetAccentable()
            if let next = gaps.first {
                Text(next.start <= date.addingTimeInterval(300) ? "Free now for \(Format.duration(next.minutes))" : "Next at \(Format.shortClock(next.start))")
                    .font(.w(.caption, .semibold))
                    .lineLimit(1)
                if let fit = snapshot.fits(next.minutes) {
                    Text("Fits: \(fit.title)").font(.w(.caption2)).foregroundStyle(.secondary).lineLimit(2)
                }
            } else {
                Text("Booked until the evening").font(.w(.caption)).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 0)
            DayBar(snapshot: snapshot, date: date).frame(height: 10)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct FreeTimeMedium: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let gaps = snapshot.gaps(at: date, minMinutes: 15)
        VStack(alignment: .leading, spacing: 8) {
            WidgetHeader(title: "Free today", symbol: "leaf.fill", color: .green) {
                Text(total(gaps))
            }
            VStack(spacing: 3) {
                DayBar(snapshot: snapshot, date: date).frame(height: 16)
                DayBarLabels(snapshot: snapshot, date: date)
            }
            Spacer(minLength: 0)
            if gaps.isEmpty {
                Text("No free time left today").font(.w(.subheadline, .semibold)).foregroundStyle(.secondary)
            }
            let picks = snapshot.fits(for: Array(gaps.prefix(2)))
            ForEach(Array(gaps.prefix(2).enumerated()), id: \.element.id) { i, gap in
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2).fill(Color.green).frame(width: 4, height: 28).widgetAccentable()
                    VStack(alignment: .leading, spacing: 0) {
                        Text("\(Format.shortClock(gap.start))–\(Format.shortClock(gap.end))")
                            .font(.w(.subheadline, .semibold))
                            .monospacedDigit()
                        if let fit = picks[i] {
                            Text("Fits \(fit.title) (\(Format.duration(fit.estimate)))").font(.w(.caption)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    Text(Format.duration(gap.minutes)).font(.w(.caption, .bold)).foregroundStyle(.green)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

/// Waking hours as a bar: busy time filled grey (task blocks in their colour), free time green,
/// the past faded, a mark at now.
struct DayBar: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let hours = DayMath.wakingHours(on: date, settings: snapshot.settings)
        let span = hours.end.timeIntervalSince(hours.start)
        GeometryReader { geo in
            let w = geo.size.width
            let x: (Date) -> CGFloat = { CGFloat(min(max(0, $0.timeIntervalSince(hours.start)), span) / span) * w }
            ZStack(alignment: .leading) {
                Capsule().fill(Color.green.opacity(0.35)).widgetAccentable()
                ForEach(snapshot.blocks.filter { Calendar.current.isDate($0.start, inSameDayAs: date) && $0.end > hours.start && $0.start < hours.end }) { block in
                    Rectangle()
                        .fill(block.isTask ? projectTint(block.color) : Color.secondary.opacity(0.55))
                        .frame(width: max(1.5, x(block.end) - x(block.start)))
                        .offset(x: x(block.start))
                }
                // The past.
                Rectangle().fill(Color.widgetBase.opacity(0.6)).frame(width: x(date))
                Capsule().fill(Color.primary).frame(width: 2).offset(x: x(date) - 1).padding(.vertical, -3)
            }
            .clipShape(Capsule())
        }
    }
}

private struct DayBarLabels: View {
    var snapshot: WidgetSnapshot
    var date: Date

    var body: some View {
        let hours = DayMath.wakingHours(on: date, settings: snapshot.settings)
        let span = hours.end.timeIntervalSince(hours.start)
        let marks = stride(from: 9, through: 21, by: 3).compactMap { Calendar.current.date(bySettingHour: $0, minute: 0, second: 0, of: date) }
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                ForEach(marks, id: \.self) { mark in
                    Text(mark.formatted(.dateTime.hour()))
                        .font(.w(.caption2, .medium))
                        .foregroundStyle(.secondary)
                        .fixedSize()
                        .offset(x: CGFloat(mark.timeIntervalSince(hours.start) / span) * geo.size.width - 10)
                }
            }
        }
        .frame(height: 13)
    }
}

struct FreeTimeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "PlannerFreeTime", provider: SnapshotProvider()) { entry in
            FamilyReader { FreeTimeWidgetView(entry: entry, family: $0) }
        }
        .configurationDisplayName("Free Time")
        .description("Today's free stretches and what fits in them.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
