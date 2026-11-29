import AppIntents
import PlannerKit
import SwiftUI
import WidgetKit

// The look every Planner widget shares: a small-caps header, project colour bars, round ticks,
// and a soft wash of the moment's colour over a plain card.

extension Font {
    /// A text style that follows Dynamic Type on iPhone and iPad, and the iPhone's point sizes on
    /// the Mac (whose text styles run smaller), so a widget looks the same on both.
    static func w(_ style: Font.TextStyle, _ weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
        #if os(iOS)
        return .system(style, design: design, weight: weight)
        #else
        let size: CGFloat = switch style {
        case .largeTitle: 34
        case .title: 28
        case .title2: 22
        case .title3: 20
        case .headline, .body: 17
        case .callout: 16
        case .subheadline: 15
        case .footnote: 13
        case .caption: 12
        default: 11
        }
        return .system(size: size, weight: style == .headline && weight == .regular ? .semibold : weight, design: design)
        #endif
    }
}

extension Color {
    /// The card under every widget.
    static let widgetBase = Color(light: .white, dark: Color(red: 0.11, green: 0.11, blue: 0.125))
    /// Hairlines and empty tracks.
    static let widgetTrack = Color(light: Color.black.opacity(0.07), dark: Color.white.opacity(0.1))
    /// Rows that stand out (the block on now).
    static let widgetRaised = Color(light: Color.black.opacity(0.045), dark: Color.white.opacity(0.07))
    static let overdue = Color(light: Color(red: 0.86, green: 0.2, blue: 0.18), dark: Color(red: 1, green: 0.42, blue: 0.38))
}

func projectTint(_ color: ProjectColor?) -> Color { color?.color ?? .accentColor }

/// True while rendering the design gallery (tests), where there's no widget container.
private struct GalleryKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var widgetGallery: Bool {
        get { self[GalleryKey.self] }
        set { self[GalleryKey.self] = newValue }
    }
}

/// The plain card, washed with `tint` from the top corner.
struct WidgetBackground: View {
    var tint: Color?
    var strength: Double = 1

    var body: some View {
        ZStack {
            Color.widgetBase
            if let tint {
                LinearGradient(
                    colors: [tint.opacity(0.2 * strength), tint.opacity(0.06 * strength), .clear],
                    startPoint: .topLeading, endPoint: .bottomTrailing
                )
            }
        }
    }
}

extension View {
    /// The widget's background: the container background in a real widget, a padded card in the gallery.
    func plannerBackground(_ tint: Color? = nil, strength: Double = 1) -> some View {
        modifier(PlannerBackground(tint: tint, strength: strength))
    }
}

extension View {
    /// Lock Screen widgets: the system draws their background, but iOS 17 still wants one declared.
    func accessoryBackground() -> some View { modifier(AccessoryBackground()) }
}

private struct AccessoryBackground: ViewModifier {
    @Environment(\.widgetGallery) private var gallery

    func body(content: Content) -> some View {
        if gallery {
            content
        } else {
            content.containerBackground(for: .widget) { Color.clear }
        }
    }
}

private struct PlannerBackground: ViewModifier {
    var tint: Color?
    var strength: Double
    @Environment(\.widgetGallery) private var gallery

    func body(content: Content) -> some View {
        if gallery {
            content
                .padding(16)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(WidgetBackground(tint: tint, strength: strength))
        } else {
            content.containerBackground(for: .widget) { WidgetBackground(tint: tint, strength: strength) }
        }
    }
}

/// "TODAY · SUN 29" in small caps with a symbol, and an optional note on the right.
struct WidgetHeader<Trailing: View>: View {
    var title: String
    var symbol: String
    var color: Color = .accentColor
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.w(.caption2, .bold))
            Text(title.uppercased())
                .font(.w(.caption2, .heavy))
                .tracking(0.5)
                .lineLimit(1)
            Spacer(minLength: 4)
            trailing
                .font(.w(.caption2, .semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .foregroundStyle(color)
        .widgetAccentable()
    }
}

extension WidgetHeader where Trailing == EmptyView {
    init(title: String, symbol: String, color: Color = .accentColor) {
        self.init(title: title, symbol: symbol, color: color) { EmptyView() }
    }
}

/// The project colour bar beside a row.
struct ColorBar: View {
    var color: ProjectColor?
    var height: CGFloat? = nil

    var body: some View {
        RoundedRectangle(cornerRadius: 2, style: .continuous)
            .fill(projectTint(color))
            .frame(width: 4, height: height)
            .widgetAccentable()
    }
}

/// The round tick on a task row; tapping it finishes the task without opening the app.
struct TaskTick: View {
    var taskID: String
    var color: ProjectColor?
    var size: CGFloat = 20

    var body: some View {
        Button(intent: TickTaskIntent(taskID: taskID)) {
            ZStack {
                Circle()
                    .strokeBorder(projectTint(color), lineWidth: 1.8)
                Circle()
                    .fill(projectTint(color).opacity(0.12))
                    .padding(2)
            }
            .frame(width: size, height: size)
            .contentShape(Circle().inset(by: -6))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Complete")
    }
}

/// Done on the block you're in (it finishes the task too).
struct BlockTick: View {
    var blockID: String
    var color: ProjectColor?
    var size: CGFloat = 22

    var body: some View {
        Button(intent: CompleteBlockIntent(blockID: blockID)) {
            Image(systemName: "checkmark")
                .font(.system(size: size * 0.48, weight: .bold))
                .foregroundStyle(projectTint(color).opacity(0.95))
                .frame(width: size, height: size)
                .background(Circle().fill(projectTint(color).opacity(0.16)))
                .overlay(Circle().strokeBorder(projectTint(color), lineWidth: 1.6))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Done with this block")
    }
}

/// A capsule action button ("Done", "+15", "Start now").
struct PillButton<I: AppIntent>: View {
    var title: String
    var symbol: String?
    var intent: I
    var color: Color = .accentColor
    var filled = false

    var body: some View {
        Button(intent: intent) {
            HStack(spacing: 3) {
                if let symbol { Image(systemName: symbol).font(.system(size: 10, weight: .bold)) }
                Text(title).font(.w(.caption, .semibold))
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .foregroundStyle(filled ? Color.white : color)
            .background(Capsule().fill(filled ? color : color.opacity(0.14)))
        }
        .buttonStyle(.plain)
    }
}

/// Due chip: red when overdue, otherwise the time or day.
struct DueChip: View {
    var item: WidgetSnapshot.Item
    var now: Date

    var body: some View {
        if let due = item.due {
            Text(label(due))
                .font(.w(.caption2, .semibold))
                .foregroundStyle(item.overdue ? Color.overdue : .secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(item.overdue ? Color.overdue.opacity(0.12) : Color.widgetTrack))
        } else if item.estimate > 0 {
            Text(Format.duration(item.estimate))
                .font(.w(.caption2, .medium))
                .foregroundStyle(.secondary)
        }
    }

    private func label(_ due: Date) -> String {
        let calendar = Calendar.current
        if item.overdue {
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: due), to: calendar.startOfDay(for: now)).day ?? 0
            return days <= 0 ? "Late" : days == 1 ? "Yesterday" : "\(days)d late"
        }
        if calendar.isDate(due, inSameDayAs: now) { return Format.shortClock(due) }
        if calendar.isDateInTomorrow(due) { return "Tmrw" }
        return due.formatted(.dateTime.weekday(.abbreviated))
    }
}

/// When there's nothing to show.
struct WidgetEmpty: View {
    var symbol: String
    var title: String
    var detail: String?
    var color: Color = .green

    var body: some View {
        VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(color)
                .widgetAccentable()
            Text(title).font(.w(.subheadline, .semibold))
            if let detail {
                Text(detail).font(.w(.caption)).foregroundStyle(.secondary).multilineTextAlignment(.center).lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Shown when the widget has neither the server nor a saved copy.
struct NotConnectedView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: "link.badge.plus")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(Color.accentColor)
            Text("Connect Planner").font(.w(.subheadline, .semibold))
            Text("Open the app and add your server.").font(.w(.caption)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

/// "Updated 2h ago" when the widget is drawing an old saved copy.
struct StaleNote: View {
    var snapshot: WidgetSnapshot
    var now: Date

    var body: some View {
        if !snapshot.live, let synced = snapshot.syncedAt, now.timeIntervalSince(synced) > 3600 {
            Label("Updated \(synced.formatted(.relative(presentation: .named)))", systemImage: "icloud.slash")
                .font(.w(.caption2))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }
}

extension WidgetSnapshot.Block {
    /// "until 3:30" on now, "2:30–3:30" later.
    func span(at now: Date) -> String {
        start <= now ? "until \(Format.shortClock(end))" : "\(Format.shortClock(start))–\(Format.shortClock(end))"
    }
}

// MARK: Live pieces with a still stand-in for the design gallery (ImageRenderer can't draw them)

/// A tap target that opens a `planner://` link (medium and large widgets).
struct WidgetLink<Content: View>: View {
    var destination: URL
    @ViewBuilder var content: Content
    @Environment(\.widgetGallery) private var gallery

    var body: some View {
        if gallery { content } else { Link(destination: destination) { content } }
    }
}

/// A bar filling as the block goes by.
struct TimerBar: View {
    var range: ClosedRange<Date>
    var color: Color
    var height: CGFloat = 4
    @Environment(\.widgetGallery) private var gallery

    var body: some View {
        if gallery {
            let total = range.upperBound.timeIntervalSince(range.lowerBound)
            let done = total > 0 ? min(1, max(0, Date().timeIntervalSince(range.lowerBound) / total)) : 0
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.widgetTrack)
                    Capsule().fill(color).frame(width: geo.size.width * done)
                }
            }
            .frame(height: height)
        } else {
            ProgressView(timerInterval: range, countsDown: false) { EmptyView() } currentValueLabel: { EmptyView() }
                .progressViewStyle(.linear)
                .tint(color)
                .widgetAccentable()
        }
    }
}

/// Lock Screen bar for a count (a linear capacity gauge in the widget).
struct CountBar: View {
    var value: Int
    var total: Int
    @Environment(\.widgetGallery) private var gallery

    var body: some View {
        let t = Double(max(total, 1)), v = Double(min(value, max(total, 1)))
        if gallery {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.25))
                    Capsule().fill(Color.white).frame(width: geo.size.width * v / t)
                }
            }
            .frame(height: 5)
        } else {
            Gauge(value: v, in: 0...t) { EmptyView() }.gaugeStyle(.accessoryLinearCapacity)
        }
    }
}
