#if os(macOS)
import PlannerKit
import SwiftUI

/// Where you are on the wall: one area, and a week or a run of weeks.
struct YearCursor: Equatable {
    var area = 0
    var week = 0
    /// The other end of a run of weeks.
    var anchor = 0

    var weeks: ClosedRange<Int> { min(week, anchor)...max(week, anchor) }

    mutating func select(area: Int? = nil, week: Int, extend: Bool = false) {
        if let area { self.area = area }
        self.week = week
        if !extend { anchor = week }
    }

    /// An arrow key: left and right by a week, up and down by an area. Shift keeps the other end.
    mutating func move(weeks: Int, areas: Int, extend: Bool, weekCount: Int, areaCount: Int) {
        area = min(max(0, area + areas), max(0, areaCount - 1))
        select(week: min(max(0, week + weeks), max(0, weekCount - 1)), extend: extend || weeks == 0)
    }
}

/// Days to points across the wall, so months, goals and weeks all line up.
struct YearScale: Equatable {
    let first: LocalDay
    let weeks: Int
    let width: CGFloat

    var week: CGFloat { width / CGFloat(max(1, weeks)) }

    func x(_ day: LocalDay) -> CGFloat {
        min(max(0, CGFloat(first.days(to: day)) / 7 * week), width)
    }

    /// Left edge and width of some days, the last one included.
    func span(_ from: LocalDay, _ to: LocalDay) -> (x: CGFloat, width: CGFloat) {
        let start = x(from)
        return (start, max(0, x(to.adding(days: 1)) - start))
    }

    func index(at x: CGFloat) -> Int { min(max(0, Int(x / week)), weeks - 1) }
}

/// The whole year at once: the spots to fill, a row of pace for each area, the hours it adds up
/// to, time off and goals. Click or drag to paint, or use the arrow keys and 0 to 3.
struct YearWall: View {
    let plan: YearPlan
    let width: CGFloat
    var unchecked: Set<Int> = []
    @Binding var cursor: YearCursor
    /// The pace being painted; nil just looks.
    @Binding var brush: PaceLevel?
    var onPaint: (_ areaId: String, _ weeks: ClosedRange<Int>, PaceLevel) -> Void = { _, _, _ in }
    var onShowSlots: (Bool) -> Void = { _ in }

    /// A drag under way. Nothing is saved until it ends.
    @State private var stroke: (area: Int, from: Int, to: Int)?
    @FocusState private var focused: Bool

    static let labels: CGFloat = 96
    static let rowHeight: CGFloat = 32

    private var scale: YearScale {
        YearScale(first: plan.weeks.first?.weekStart ?? LocalDay(year: plan.year, month: 1, day: 1), weeks: plan.weeks.count, width: max(1, width - Self.labels))
    }

    var body: some View {
        let scale = scale
        VStack(alignment: .leading, spacing: 14) {
            slots(scale)
            palette
            VStack(alignment: .leading, spacing: 6) {
                months(scale)
                ForEach(Array(plan.areas.enumerated()), id: \.element.id) { i, area in
                    row(area.name, emoji: area.emoji) { paceRow(i, area, scale) }
                }
                .contentShape(Rectangle())
                row("Hours") {
                    HoursRow(weeks: plan.weeks, unchecked: unchecked)
                        .frame(height: 26)
                        .contentShape(Rectangle())
                        .gesture(look(scale))
                }
                row("Time off") { timeOff(scale) }
                let goals = plan.goals.filter { $0.startDate != nil }
                ForEach(goals) { goal in
                    row(goal.id == goals.first?.id ? "Goals" : "") { goalBar(goal, scale) }
                }
            }
            .background(alignment: .topLeading) { guides(scale) }
        }
        .focusable()
        .focused($focused)
        .focusEffectDisabled() // the outlined week shows it
        .onKeyPress(phases: [.down, .repeat], action: key)
    }

    // MARK: Rows

    private func row(_ title: String, emoji: String = "", @ViewBuilder content: () -> some View) -> some View {
        HStack(spacing: 0) {
            HStack(spacing: 5) {
                if !emoji.isEmpty { Text(emoji).font(.caption) }
                Text(title).font(.callout).lineLimit(1).truncationMode(.tail)
            }
            .foregroundStyle(emoji.isEmpty ? .secondary : .primary)
            .frame(width: Self.labels - 8, alignment: .leading)
            .padding(.trailing, 8)
            .accessibilityHidden(true)
            content()
        }
    }

    private func months(_ scale: YearScale) -> some View {
        row("") {
            ZStack(alignment: .topLeading) {
                ForEach(1...12, id: \.self) { month in
                    let start = LocalDay(year: plan.year, month: month, day: 1)
                    Text(YearText.month(month, short: true))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .offset(x: scale.x(start) + 3)
                }
            }
            .frame(width: scale.width, height: 16, alignment: .topLeading)
            .accessibilityHidden(true)
        }
    }

    /// A line at each month and a soft band down the selected weeks, behind every row.
    private func guides(_ scale: YearScale) -> some View {
        Canvas { context, size in
            let weeks = shownWeeks
            let band = CGRect(x: Self.labels + CGFloat(weeks.lowerBound) * scale.week, y: 0, width: CGFloat(weeks.count) * scale.week, height: size.height)
            context.fill(Path(roundedRect: band, cornerRadius: 3), with: .color(.primary.opacity(0.09)))
            for month in 1...12 {
                let x = (Self.labels + scale.x(LocalDay(year: plan.year, month: month, day: 1))).rounded() + 0.5
                context.stroke(Path { $0.move(to: CGPoint(x: x, y: 0)); $0.addLine(to: CGPoint(x: x, y: size.height)) }, with: .color(.primary.opacity(0.12)), lineWidth: 0.5)
            }
            if let now = plan.weekIndex(of: plan.today) {
                let x = Self.labels + (CGFloat(now) + 0.5) * scale.week
                context.fill(Path(ellipseIn: CGRect(x: x - 2.5, y: 15, width: 5, height: 5)), with: .color(.accentColor))
            }
        }
        .accessibilityHidden(true)
    }

    private var shownWeeks: ClosedRange<Int> {
        if let stroke { return min(stroke.from, stroke.to)...max(stroke.from, stroke.to) }
        return cursor.weeks
    }

    private func paceRow(_ i: Int, _ area: YearArea, _ scale: YearScale) -> some View {
        let mine = stroke.map { $0.area == i } ?? (cursor.area == i)
        var levels = plan.pace[area.id]?.levels ?? []
        if let stroke, stroke.area == i, let brush {
            for week in shownWeeks where levels.indices.contains(week) { levels[week] = brush }
        }
        return PaceRow(color: area.color, levels: levels, selected: mine ? shownWeeks : nil, focused: focused)
            .equatable()
            .frame(width: scale.width, height: Self.rowHeight)
            .contentShape(Rectangle())
            .gesture(paint(i, area, scale))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("\(area.name), pace by week")
            .accessibilityChildren { weekElements(i, area) }
    }

    /// VoiceOver reads each area as a row of weeks, each of which can be turned up or down.
    private func weekElements(_ i: Int, _ area: YearArea) -> some View {
        HStack(spacing: 0) {
            ForEach(Array(plan.weeks.enumerated()), id: \.offset) { week, info in
                let level = plan.level(area.id, week)
                Rectangle()
                    .accessibilityElement()
                    .accessibilityLabel("Week of \(YearText.day(info.weekStart))")
                    .accessibilityValue(level.name)
                    .accessibilityHint(info.note ?? "")
                    .accessibilityAdjustableAction { direction in
                        let next = PaceLevel(rawValue: level.rawValue + (direction == .increment ? 1 : -1))
                        cursor.select(area: i, week: week)
                        if let next { onPaint(area.id, week...week, next) }
                    }
            }
        }
    }

    private func timeOff(_ scale: YearScale) -> some View {
        let off = plan.items.filter { $0.kind == .off && $0.status == .thisYear && $0.startDate != nil }
        let dates = plan.calendarDates()
        let away = dates.filter(\.away)
        let days = off.map { ($0.startDate!, $0.endDate ?? $0.startDate!) } + away.map { ($0.startDate, $0.endDate) }
        // Holidays and birthdays stay in the background: one small dot for a week that has any.
        let others = Dictionary(grouping: dates.filter { date in
            !date.away && !days.contains { $0.0 <= date.startDate && date.startDate <= $0.1 }
        }) { min(max(0, scale.first.days(to: $0.startDate) / 7), scale.weeks - 1) }
        return ZStack(alignment: .topLeading) {
            if off.isEmpty && dates.isEmpty { Text("Nothing here yet").font(.caption).foregroundStyle(.tertiary).padding(.leading, 7).padding(.top, 3) }
            ForEach(others.keys.sorted(), id: \.self) { week in
                let words = others[week]!.map { "\($0.title), \(YearText.span($0.startDate, $0.endDate))" }
                Circle().fill(.tertiary).frame(width: 4, height: 4)
                    .frame(width: scale.week, height: 20)
                    .contentShape(Rectangle())
                    .help(words.joined(separator: "\n"))
                    .offset(x: CGFloat(week) * scale.week)
                    .accessibilityElement()
                    .accessibilityLabel(words.joined(separator: "; "))
            }
            ForEach(off) { item in
                mark(item.title, "sun.max.fill", from: item.startDate!, to: item.endDate ?? item.startDate!, scale, tint: .teal)
            }
            ForEach(away) { date in
                mark(date.title, "suitcase.fill", from: date.startDate, to: date.endDate, scale, tint: .teal)
            }
        }
        .frame(width: scale.width, height: 20, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Time off and dates")
    }

    private func mark(_ title: String, _ symbol: String, from: LocalDay, to: LocalDay, _ scale: YearScale, tint: Color) -> some View {
        let span = scale.span(from, to)
        let wide = max(18, span.width)
        return Image(systemName: symbol)
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(tint)
            .frame(width: wide, height: 20)
            .background(tint.opacity(0.22), in: RoundedRectangle(cornerRadius: 5))
            .help("\(title), \(YearText.span(from, to))")
            .offset(x: min(span.x - (wide - span.width) / 2, scale.width - wide))
            .accessibilityElement()
            .accessibilityLabel("\(title), \(YearText.span(from, to))")
    }

    private func goalBar(_ goal: YearItem, _ scale: YearScale) -> some View {
        let color = plan.areas.first { $0.id == goal.areaId }?.color.yearColor ?? .accentColor
        let span = scale.span(goal.startDate!, goal.endDate ?? goal.startDate!)
        let fit = plan.goalFits.first { $0.id == goal.id }
        let words = [
            "\(goal.title), \(YearText.span(goal.startDate!, goal.endDate ?? goal.startDate!)).",
            goal.finishLine.isEmpty ? nil : "Done when: \(goal.finishLine)",
            fit.map { "Needs about \(YearText.hours($0.needMin)). The pace here gives it \(YearText.hours($0.haveMin))." },
        ].compactMap { $0 }.joined(separator: " ")
        // A bar near the end of the year has its name to the left of its end instead.
        let late = scale.width - span.x < 170
        return ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 5)
                .fill(color.opacity(0.25))
                .overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 1.5).fill(color).frame(width: 3).padding(.vertical, 3).padding(.leading, 2) }
                .frame(width: max(8, span.width), height: 22)
                .offset(x: min(span.x, scale.width - 8))
            Text(goal.title)
                .font(.caption.weight(.medium))
                .lineLimit(1)
                .padding(.horizontal, 9)
                .frame(width: late ? span.x + span.width : scale.width - span.x, height: 22, alignment: late ? .trailing : .leading)
                .offset(x: late ? 0 : span.x)
        }
        .frame(width: scale.width, height: 22, alignment: .topLeading)
        .help(words)
        .accessibilityElement()
        .accessibilityLabel(words)
    }

    // MARK: The spots to fill

    @ViewBuilder
    private func slots(_ scale: YearScale) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text("One big thing, six small adventures, four habits").font(.callout).foregroundStyle(.secondary)
                Spacer()
                Button(plan.plan.showSlots ? "Hide" : "Show") { onShowSlots(!plan.plan.showSlots) }
                    .buttonStyle(.link)
                    .accessibilityLabel(plan.plan.showSlots ? "Hide the big thing, adventures and habits" : "Show the big thing, adventures and habits")
            }
            if plan.plan.showSlots {
                let big = plan.items.first { $0.kind == .big && $0.status == .thisYear }
                row("Big thing") { spots(1, scale) { _ in big } }
                row("Adventures") { spots(6, scale) { n in slot(.adventure, "\(n)") } }
                row("Habits") { spots(4, scale) { n in slot(.habit, "q\(n)") } }
            }
        }
    }

    private func slot(_ kind: YearItem.Kind, _ name: String) -> YearItem? {
        plan.items.first { $0.kind == kind && $0.status == .thisYear && $0.slot == name }
    }

    /// `count` equal parts of the year, each filled or still open.
    private func spots(_ count: Int, _ scale: YearScale, item: @escaping (Int) -> YearItem?) -> some View {
        let months = 12 / count
        return ZStack(alignment: .topLeading) {
            ForEach(1...count, id: \.self) { n in
                let from = LocalDay(year: plan.year, month: (n - 1) * months + 1, day: 1)
                let last = n * months == 12 ? LocalDay(year: plan.year, month: 12, day: 31) : LocalDay(year: plan.year, month: n * months + 1, day: 1).adding(days: -1)
                let span = scale.span(from, last)
                let item = item(n)
                let when = count == 1 ? "This year" : "\(YearText.month(from.month)) to \(YearText.month(last.month))"
                Text(item?.title ?? "Open")
                    .font(.caption)
                    .foregroundStyle(item == nil ? .tertiary : .primary)
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .frame(width: max(1, span.width - 4), height: 22, alignment: .leading)
                    .background {
                        let shape = RoundedRectangle(cornerRadius: 6)
                        if item == nil {
                            shape.strokeBorder(Color.primary.opacity(0.16), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                        } else {
                            shape.fill(Color.accentColor.opacity(0.14))
                        }
                    }
                    .help(item.map { [$0.title, $0.why].filter { !$0.isEmpty }.joined(separator: ". ") } ?? "\(when): still open, and that's fine.")
                    .offset(x: span.x + 2)
                    .accessibilityLabel("\(when): \(item?.title ?? "open")")
            }
        }
        .frame(width: scale.width, height: 22, alignment: .topLeading)
    }

    // MARK: Painting

    private var palette: some View {
        HStack(spacing: 12) {
            Picker("Pace to paint", selection: $brush) {
                Text("Look").tag(PaceLevel?.none)
                ForEach(PaceLevel.allCases, id: \.self) { level in
                    Text(level == .off ? "Off" : "\(level.name) \(String(repeating: "●", count: level.rawValue))").tag(PaceLevel?.some(level))
                        .accessibilityLabel(level.name)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            Text(brush == nil ? "Click a week, then press 0 to 3 to set its pace." : "Click or drag across the weeks. Press Esc to stop.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func paint(_ i: Int, _ area: YearArea, _ scale: YearScale) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                let from = scale.index(at: value.startLocation.x), to = scale.index(at: value.location.x)
                if stroke?.area != i || stroke?.from != from || stroke?.to != to { stroke = (i, from, to) }
                if !focused { focused = true }
            }
            .onEnded { value in
                let from = scale.index(at: value.startLocation.x), to = scale.index(at: value.location.x)
                stroke = nil
                cursor = YearCursor(area: i, week: to, anchor: from)
                if let brush { onPaint(area.id, cursor.weeks, brush) }
            }
    }

    /// Choosing a week from a row that isn't painted on.
    private func look(_ scale: YearScale) -> some Gesture {
        DragGesture(minimumDistance: 0).onChanged { value in
            cursor.select(week: scale.index(at: value.location.x))
            if !focused { focused = true }
        }
    }

    private func key(_ press: KeyPress) -> KeyPress.Result {
        guard press.modifiers.isDisjoint(with: [.command, .option, .control]), !plan.areas.isEmpty else { return .ignored }
        let extend = press.modifiers.contains(.shift)
        func move(_ weeks: Int, _ areas: Int) -> KeyPress.Result {
            cursor.move(weeks: weeks, areas: areas, extend: extend, weekCount: plan.weeks.count, areaCount: plan.areas.count)
            return .handled
        }
        switch press.key {
        case .leftArrow: return move(-1, 0)
        case .rightArrow: return move(1, 0)
        case .upArrow: return move(0, -1)
        case .downArrow: return move(0, 1)
        case .escape:
            guard brush != nil else { return .ignored }
            brush = nil
            return .handled
        default:
            guard let digit = Int(press.characters), let level = PaceLevel(rawValue: digit), plan.areas.indices.contains(cursor.area) else { return .ignored }
            onPaint(plan.areas[cursor.area].id, cursor.weeks, level)
            return .handled
        }
    }
}

extension ProjectColor {
    /// An area's colour on the year pages. Nothing there is red, so rose turns to mauve.
    var yearColor: Color {
        self == .rose ? Color(light: Color(red: 0.72, green: 0.42, blue: 0.63), dark: Color(red: 0.80, green: 0.52, blue: 0.72)) : color
    }
}

/// One area's year, drawn in a single pass: shade and dots both say how hard it's going, so it
/// never depends on colour alone.
struct PaceRow: View, Equatable {
    let color: ProjectColor
    let levels: [PaceLevel]
    let selected: ClosedRange<Int>?
    let focused: Bool

    nonisolated static func == (a: PaceRow, b: PaceRow) -> Bool {
        a.color == b.color && a.levels == b.levels && a.selected == b.selected && a.focused == b.focused
    }

    nonisolated static func shade(_ level: PaceLevel) -> Double { [0.07, 0.2, 0.42, 0.85][level.rawValue] }

    var body: some View {
        Canvas { context, size in
            guard !levels.isEmpty else { return }
            let week = size.width / CGFloat(levels.count)
            let gap: CGFloat = 1.5
            let dot = min(4.5, week - gap - 3)
            for (i, level) in levels.enumerated() {
                let cell = CGRect(x: CGFloat(i) * week + gap / 2, y: 1, width: week - gap, height: size.height - 2)
                context.fill(Path(roundedRect: cell, cornerRadius: 2.5), with: .color(level == .off ? .primary.opacity(Self.shade(.off)) : color.yearColor.opacity(Self.shade(level))))
                let ink = level == .push ? color.inkOnFill : Color.primary.opacity(0.75)
                for n in 0..<level.rawValue {
                    let y = cell.maxY - 5 - dot - CGFloat(n) * (dot + 3)
                    context.fill(Path(ellipseIn: CGRect(x: cell.midX - dot / 2, y: y, width: dot, height: dot)), with: .color(ink))
                }
            }
            if let selected, selected.upperBound < levels.count {
                let box = CGRect(x: CGFloat(selected.lowerBound) * week, y: 0, width: CGFloat(selected.count) * week, height: size.height).insetBy(dx: 0.5, dy: 0.5)
                context.stroke(Path(roundedRect: box, cornerRadius: 3.5), with: .color(focused ? .accentColor : .secondary), lineWidth: 2)
            }
        }
    }
}

/// What the pace asks for each week (filled) against what the year can use (the line).
struct HoursRow: View {
    let weeks: [YearWeek]
    let unchecked: Set<Int>

    var body: some View {
        Canvas { context, size in
            guard !weeks.isEmpty else { return }
            let week = size.width / CGFloat(weeks.count)
            let most = CGFloat(max(1, weeks.map { max($0.yearMin, $0.askedMin) }.max() ?? 1))
            let tall = size.height - 6
            for (i, w) in weeks.enumerated() {
                let x = CGFloat(i) * week
                let asked = CGFloat(w.askedMin) / most * tall, room = CGFloat(w.yearMin) / most * tall
                context.fill(Path(CGRect(x: x + 1, y: size.height - asked, width: week - 2, height: asked)), with: .color(.primary.opacity(unchecked.contains(i) ? 0.12 : 0.3)))
                let line = Path { $0.move(to: CGPoint(x: x, y: size.height - room)); $0.addLine(to: CGPoint(x: x + week, y: size.height - room)) }
                context.stroke(line, with: .color(.primary.opacity(0.55)), lineWidth: 1)
                if !w.fits && !unchecked.contains(i) {
                    // A small diamond: worth a look, not an alarm.
                    let c = CGPoint(x: x + week / 2, y: 3)
                    context.fill(Path { p in
                        p.move(to: CGPoint(x: c.x, y: c.y - 3)); p.addLine(to: CGPoint(x: c.x + 3, y: c.y)); p.addLine(to: CGPoint(x: c.x, y: c.y + 3)); p.addLine(to: CGPoint(x: c.x - 3, y: c.y))
                        p.closeSubpath()
                    }, with: .color(.primary.opacity(0.8)))
                }
            }
        }
        .help("Filled: what your pace asks for. Line: what the year can use. A diamond marks a week that’s too full.")
        .accessibilityElement()
        .accessibilityLabel("Hours by week")
        .accessibilityValue({
            let full = weeks.filter { !$0.fits }.count
            return full == 0 ? "Every week has room" : "\(full) \(full == 1 ? "week is" : "weeks are") too full"
        }())
    }
}
#endif
