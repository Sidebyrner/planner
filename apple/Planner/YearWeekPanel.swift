#if os(macOS)
import PlannerKit
import SwiftUI

/// The week you've picked: its hours, its one focus, its pace and what's in it.
struct YearWeekPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.undoManager) private var undo
    let plan: YearPlan
    let week: Int
    /// The area picked on the wall, marked in the list.
    var areaId: String?
    var onWeek: (Int) -> Void = { _ in }

    @State private var naming = false
    @State private var words = ""

    var body: some View {
        if plan.weeks.indices.contains(week) {
            let info = plan.weeks[week]
            VStack(alignment: .leading, spacing: 16) {
                header(info)
                hours(info)
                focus(info)
                pace
                inThisWeek(info)
                standOut
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardSurface(cornerRadius: 12)
        }
    }

    private func header(_ info: YearWeek) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            VStack(alignment: .leading, spacing: 1) {
                Text(YearText.week(info.weekStart)).font(.headline)
                if info.weekStart == plan.today.monday { Text("This week").font(.caption).foregroundStyle(.secondary) }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Button { onWeek(week - 1) } label: { Image(systemName: "chevron.left") }
                .disabled(week == 0)
                .accessibilityLabel("Earlier week")
            Button { onWeek(week + 1) } label: { Image(systemName: "chevron.right") }
                .disabled(week == plan.weeks.count - 1)
                .accessibilityLabel("Later week")
        }
        .buttonStyle(.borderless)
    }

    private func hours(_ info: YearWeek) -> some View {
        let stale = model.year.unchecked.contains(week)
        return VStack(alignment: .leading, spacing: 5) {
            Text("\(YearText.hours(info.askedMin)) planned of \(YearText.hours(info.yearMin))").font(.title3.weight(.semibold)).monospacedDigit()
            GeometryReader { geo in
                let share = info.yearMin > 0 ? min(1, CGFloat(info.askedMin) / CGFloat(info.yearMin)) : (info.askedMin > 0 ? 1 : 0)
                Capsule().fill(Color.primary.opacity(0.1))
                Capsule().fill(Color.accentColor).frame(width: geo.size.width * share)
            }
            .frame(height: 6)
            .accessibilityHidden(true)
            Group {
                if stale && model.year.offline {
                    Text("I’ll check this against your hours when you’re back online.")
                } else {
                    if let note = info.note { Text(note).foregroundStyle(.primary) }
                    Text([
                        info.daysOff == 0 ? nil : info.daysOff == 7 ? "The whole week is off." : "\(info.daysOff) \(info.daysOff == 1 ? "day" : "days") off.",
                        info.basis == .calendar ? "From your calendar, with room left for everything else." : "An estimate from your usual week, with room left for everything else.",
                    ].compactMap { $0 }.joined(separator: " "))
                        .foregroundStyle(.secondary)
                }
            }
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
        }
        .opacity(stale && !model.year.offline ? 0.6 : 1)
    }

    private func focus(_ info: YearWeek) -> some View {
        let current = plan.focus(in: info.weekStart)
        return VStack(alignment: .leading, spacing: 4) {
            title("Focus")
            if naming {
                TextField("What’s this week for?", text: $words)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        let said = words.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !said.isEmpty { model.year.setFocus(week, itemId: nil, words: String(said.prefix(200)), undo: undo) }
                        naming = false
                    }
                    .onExitCommand { naming = false }
            } else {
                Menu(current ?? "Nothing picked") {
                    ForEach(plan.goals) { goal in
                        Button(goal.title) { model.year.setFocus(week, itemId: goal.id, words: goal.title, undo: undo) }
                    }
                    Divider()
                    Button("Something Else…") {
                        words = current ?? ""
                        naming = true
                    }
                    Button("A Quiet Week") { model.year.setFocus(week, itemId: nil, words: "A quiet week", undo: undo) }
                    if current != nil { Button("Nothing Picked") { model.year.setFocus(week, itemId: nil, words: nil, undo: undo) } }
                }
                .accessibilityLabel("Focus for this week")
                .accessibilityValue(current ?? "Nothing picked")
            }
        }
        .onChange(of: week) { naming = false }
    }

    private var pace: some View {
        VStack(alignment: .leading, spacing: 4) {
            title("Pace")
            ForEach(plan.areas) { area in
                HStack(spacing: 6) {
                    PaceDots(level: plan.level(area.id, week), color: area.color.yearColor)
                    Text(area.name).lineLimit(1).fontWeight(area.id == areaId ? .semibold : .regular)
                    Spacer(minLength: 4)
                    Picker(area.name, selection: Binding(
                        get: { plan.level(area.id, week) },
                        set: { model.year.paint(area.id, week...week, $0, undo: undo) }
                    )) {
                        ForEach(PaceLevel.allCases, id: \.self) { Text($0.name).tag($0) }
                    }
                    .labelsHidden()
                    .controlSize(.small)
                    .fixedSize()
                }
                .font(.callout)
            }
        }
    }

    @ViewBuilder
    private func inThisWeek(_ info: YearWeek) -> some View {
        let lines = plan.happening(from: info.weekStart, to: info.weekStart.adding(days: 6))
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                title("In this week")
                ForEach(lines) { line in
                    Label { Text(line.words).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: line.symbol).foregroundStyle(.secondary) }
                        .font(.callout)
                }
            }
        }
    }

    @ViewBuilder
    private var standOut: some View {
        if !plan.standOut.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                title("What stands out this year")
                ForEach(plan.standOut.prefix(3), id: \.self) { Text($0).font(.callout).fixedSize(horizontal: false, vertical: true) }
            }
        }
    }

    private func title(_ text: String) -> some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
    }
}

/// None to three filled dots, the same everywhere a pace is shown.
struct PaceDots: View {
    let level: PaceLevel
    var color: Color = .accentColor

    var body: some View {
        HStack(spacing: 2) {
            ForEach(1...3, id: \.self) { n in
                Circle()
                    .fill(n <= level.rawValue ? color : Color.primary.opacity(0.12))
                    .frame(width: 6, height: 6)
            }
        }
        .accessibilityElement()
        .accessibilityLabel(level.name)
    }
}

/// Something from the year on some days: time off, a trip, a birthday, a goal starting or ending.
struct YearHappening: Identifiable, Hashable {
    var id: String
    var title: String
    var words: String
    var symbol: String
    var from: LocalDay
    var to: LocalDay
    /// Days taken out of the year's hours.
    var away = false
}

extension YearPlan {
    /// What touches these days, days away first.
    func happening(from: LocalDay, to: LocalDay) -> [YearHappening] {
        var out: [YearHappening] = []
        func add(_ id: String, _ title: String, _ words: String, _ symbol: String, _ a: LocalDay, _ b: LocalDay, away: Bool = false) {
            if a <= to && b >= from { out.append(YearHappening(id: id, title: title, words: words, symbol: symbol, from: a, to: b, away: away)) }
        }
        for item in items where item.status == .thisYear {
            guard let start = item.startDate else { continue }
            let end = item.endDate ?? start
            switch item.kind {
            case .off: add(item.id, item.title, "\(item.title), \(YearText.span(start, end))", "sun.max", start, end, away: true)
            case .adventure: add(item.id, item.title, "\(item.title), \(YearText.span(start, end))", "figure.hiking", start, end)
            case .date: add(item.id, item.title, "\(item.title), \(YearText.span(start, end))", "calendar", start, end, away: end > start)
            case .goal, .big:
                add("\(item.id)-start", item.title, "\(item.title) starts \(YearText.day(start))", "flag", start, start)
                if item.endDate != nil { add("\(item.id)-end", item.title, "\(item.title) wraps up \(YearText.day(end))", "flag.checkered", end, end) }
            case .habit, .other: break
            }
        }
        for date in calendarDates(from: from, to: to) {
            add("date-\(date.id)", date.title, "\(date.title), \(YearText.span(date.startDate, date.endDate))", date.away ? "suitcase" : "calendar", date.startDate, date.endDate, away: date.away)
        }
        return out.sorted { ($0.away ? 0 : 1, $0.from, $0.id) < ($1.away ? 0 : 1, $1.from, $1.id) }
    }
}
#endif
