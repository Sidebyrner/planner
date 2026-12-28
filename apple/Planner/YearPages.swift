#if os(macOS)
import PlannerKit
import SwiftUI

/// One month, a row a week: its days, what's on them, and each area's pace.
struct YearMonth: View {
    let plan: YearPlan
    @Binding var cursor: YearCursor

    /// The month most of the picked week is in.
    private var month: Int {
        guard plan.weeks.indices.contains(cursor.week) else { return 1 }
        let middle = plan.weeks[cursor.week].weekStart.adding(days: 3)
        return middle.text < "\(plan.year)" ? 1 : middle.text > "\(plan.year)-12-31" ? 12 : middle.month
    }

    var body: some View {
        let month = month
        let first = LocalDay(year: plan.year, month: month, day: 1)
        let last = month == 12 ? LocalDay(year: plan.year, month: 12, day: 31) : LocalDay(year: plan.year, month: month + 1, day: 1).adding(days: -1)
        let weeks = plan.weeks.indices.filter { plan.weeks[$0].weekStart <= last && plan.weeks[$0].weekStart.adding(days: 6) >= first }
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(YearText.month(month)).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                Button { go(month - 1) } label: { Image(systemName: "chevron.left") }.disabled(month == 1).accessibilityLabel("Earlier month")
                Button { go(month + 1) } label: { Image(systemName: "chevron.right") }.disabled(month == 12).accessibilityLabel("Later month")
            }
            .buttonStyle(.borderless)
            Grid(alignment: .topLeading, horizontalSpacing: 4, verticalSpacing: 4) {
                GridRow {
                    ForEach(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun", "Pace"], id: \.self) {
                        Text($0).font(.caption.weight(.semibold)).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                ForEach(weeks, id: \.self) { week in weekRow(week, month: month) }
            }
        }
    }

    /// To the first week that belongs to that month.
    private func go(_ month: Int) {
        let middle = LocalDay(year: plan.year, month: month, day: 4)
        if let week = plan.weekIndex(of: middle) { cursor.select(week: week) }
    }

    private func weekRow(_ week: Int, month: Int) -> some View {
        let start = plan.weeks[week].weekStart
        let on = plan.happening(from: start, to: start.adding(days: 6))
        return GridRow {
            ForEach(0..<7, id: \.self) { n in
                let day = start.adding(days: n)
                dayCell(day, on.filter { $0.from <= day && $0.to >= day }, faded: day.month != month)
            }
            VStack(alignment: .leading, spacing: 3) {
                ForEach(plan.areas) { area in
                    HStack(spacing: 5) {
                        PaceDots(level: plan.level(area.id, week), color: area.color.yearColor)
                        Text(area.name).font(.caption).lineLimit(1)
                    }
                }
                if let focus = plan.focus(in: start) { Text(focus).font(.caption.weight(.semibold)).lineLimit(2) }
            }
            .padding(6)
            .frame(maxWidth: .infinity, minHeight: 78, alignment: .topLeading)
        }
        .background(cursor.week == week ? Color.primary.opacity(0.06) : .clear, in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .onTapGesture { cursor.select(week: week) }
    }

    private func dayCell(_ day: LocalDay, _ on: [YearHappening], faded: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("\(day.dayOfMonth)")
                .font(.caption.weight(day == plan.today ? .bold : .regular))
                .foregroundStyle(day == plan.today ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
            ForEach(on.prefix(2)) { thing in
                Label(thing.title, systemImage: thing.symbol)
                    .labelStyle(.titleOnly)
                    .font(.caption2)
                    .lineLimit(2)
                    .help(thing.words)
            }
            if on.count > 2 { Text("and \(on.count - 2) more").font(.caption2).foregroundStyle(.secondary) }
        }
        .padding(6)
        .frame(maxWidth: .infinity, minHeight: 78, alignment: .topLeading)
        .background(on.contains(where: \.away) ? AnyShapeStyle(Color.teal.opacity(0.2)) : AnyShapeStyle(Color.primary.opacity(0.035)), in: RoundedRectangle(cornerRadius: 6))
        .opacity(faded ? 0.45 : 1)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(([YearText.day(day)] + on.map(\.words)).joined(separator: ", "))
    }
}

/// One week, a line a day: what's on it from the year, and the time booked for your goals.
struct YearWeekDays: View {
    @Environment(AppModel.self) private var model
    let plan: YearPlan
    let week: Int

    var body: some View {
        if plan.weeks.indices.contains(week) {
            let start = plan.weeks[week].weekStart
            VStack(alignment: .leading, spacing: 0) {
                Text("Week of \(YearText.day(start))").font(.title2.weight(.semibold)).padding(.bottom, 10).accessibilityAddTraits(.isHeader)
                ForEach(0..<7, id: \.self) { n in
                    let day = start.adding(days: n)
                    if n > 0 { Divider() }
                    dayRow(day)
                }
            }
        }
    }

    private func dayRow(_ day: LocalDay) -> some View {
        let on = plan.happening(from: day, to: day)
        let booked = model.yearBlocks(on: day)
        return HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(YearText.weekday(day)).font(.callout.weight(.medium))
                Text(YearText.day(day)).font(.caption).foregroundStyle(.secondary)
            }
            .frame(width: 110, alignment: .leading)
            VStack(alignment: .leading, spacing: 5) {
                ForEach(on) { Label($0.words, systemImage: $0.symbol).font(.callout) }
                ForEach(booked, id: \.event.id) { block in
                    Label {
                        Text("\(Format.time(block.event.startAt)) to \(Format.time(block.event.endAt))  \(block.event.title)")
                            + Text(block.goal.map { "  for \($0)" } ?? "").foregroundStyle(.secondary)
                    } icon: {
                        Image(systemName: "clock")
                    }
                    .font(.callout)
                }
                if on.isEmpty && booked.isEmpty { Text("Nothing from your year").font(.callout).foregroundStyle(.tertiary) }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 9)
        .accessibilityElement(children: .combine)
    }
}

/// This year's goals, and everything that's waiting. Nothing here is lost or owed.
struct YearLater: View {
    @Environment(AppModel.self) private var model
    @Environment(\.undoManager) private var undo
    let plan: YearPlan

    /// Three goals to start with, the same as the questions ask for.
    static let mostGoals = 3

    var body: some View {
        let goals = plan.items.filter { $0.kind == .goal }
        let now = goals.filter { $0.status == .thisYear }
        VStack(alignment: .leading, spacing: 20) {
            section("This year", now, empty: "No goals yet, and that’s allowed.", full: now.count >= Self.mostGoals)
            section("Still to sort", goals.filter { $0.status == .idea }, full: now.count >= Self.mostGoals)
            section("Maybe", goals.filter { $0.status == .maybe }, full: now.count >= Self.mostGoals)
            section("Later", goals.filter { $0.status == .later }, full: now.count >= Self.mostGoals)
            section("Not this year", goals.filter { $0.status == .notThisYear }, full: now.count >= Self.mostGoals)
            if now.count >= Self.mostGoals {
                Text("Three goals is plenty for now. Move one to Later to make room for another.").font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func section(_ title: String, _ items: [YearItem], empty: String? = nil, full: Bool) -> some View {
        if !items.isEmpty || empty != nil {
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.headline).accessibilityAddTraits(.isHeader)
                if items.isEmpty, let empty { Text(empty).font(.callout).foregroundStyle(.secondary) }
                ForEach(items) { item in
                    HStack(spacing: 10) {
                        let area = plan.areas.first { $0.id == item.areaId }
                        Circle().fill(area?.color.yearColor ?? .secondary).frame(width: 8, height: 8).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.title)
                            if let area { Text(area.name).font(.caption).foregroundStyle(.secondary) }
                        }
                        Spacer()
                        Menu("Move") {
                            if item.status != .thisYear { Button("This Year") { move(item, .thisYear) }.disabled(full) }
                            if item.status != .maybe { Button("Maybe") { move(item, .maybe) } }
                            if item.status != .later { Button("Later") { move(item, .later) } }
                            if item.status != .notThisYear { Button("Not This Year") { move(item, .notThisYear) } }
                            Divider()
                            Button("Let It Go") { move(item, .letGo) }
                        }
                        .fixedSize()
                        .accessibilityLabel("Move \(item.title)")
                    }
                    .padding(.vertical, 5)
                    .padding(.horizontal, 10)
                    .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 8))
                }
            }
        }
    }

    private func move(_ item: YearItem, _ status: YearItem.Status) {
        model.year.setStatus(item.id, status, undo: undo)
    }
}
#endif
