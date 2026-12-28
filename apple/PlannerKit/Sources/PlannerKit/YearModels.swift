import Foundation

// Plan My Year, as the server sends it (GET /api/year/:year). All hours and limits are worked out
// there, so the apps and Claude always agree. Days have no time zone; weeks go by their Monday.

/// A day as the server names it: "2027-03-01".
public struct LocalDay: Codable, Hashable, Comparable, Sendable, CustomStringConvertible {
    public let text: String

    public init(_ text: String) { self.text = text }

    /// The day `date` falls on in `timeZone`.
    public init(_ date: Date, in timeZone: TimeZone = .current) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        text = String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    public init(year: Int, month: Int, day: Int) {
        text = String(format: "%04d-%02d-%02d", year, month, day)
    }

    public init(from decoder: Decoder) throws { text = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(text)
    }

    public static func < (a: LocalDay, b: LocalDay) -> Bool { a.text < b.text }
    public var description: String { text }

    /// For day sums and for writing the day out; use with `LocalDay.calendar`.
    public static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }()

    public var date: Date {
        let p = text.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3 else { return .distantPast }
        return Self.calendar.date(from: DateComponents(year: p[0], month: p[1], day: p[2])) ?? .distantPast
    }

    public func adding(days: Int) -> LocalDay {
        LocalDay(date.addingTimeInterval(Double(days) * 86_400), in: Self.calendar.timeZone)
    }

    /// Whole days from this one to `other`.
    public func days(to other: LocalDay) -> Int {
        Int((other.date.timeIntervalSince(date) / 86_400).rounded())
    }

    public var month: Int { Int(text.dropFirst(5).prefix(2)) ?? 0 }
    public var dayOfMonth: Int { Int(text.suffix(2)) ?? 0 }

    /// The Monday of its week.
    public var monday: LocalDay {
        let weekday = Self.calendar.component(.weekday, from: date) // 1 = Sunday
        return adding(days: -((weekday + 5) % 7))
    }
}

/// How hard an area is going in a week.
public enum PaceLevel: Int, Codable, Sendable, CaseIterable, Comparable {
    case off, slow, steady, push

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(Int.self)
        self = PaceLevel(rawValue: min(3, max(0, raw))) ?? .off
    }

    public static func < (a: PaceLevel, b: PaceLevel) -> Bool { a.rawValue < b.rawValue }

    public var name: String {
        switch self {
        case .off: "Off"
        case .slow: "Slow"
        case .steady: "Steady"
        case .push: "Push"
        }
    }
}

/// A part of life the year covers (Making, Home, People).
public struct YearArea: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var color: ProjectColor
    public var emoji: String
    public var steadyMin: Int
}

/// A goal, the one big challenge, a small adventure, a habit, time off or a fixed date.
public struct YearItem: Codable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Codable, Sendable {
        case goal, big, adventure, habit, off, date
        /// Something a newer server has.
        case other

        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
        }
    }

    public enum Status: String, Codable, Sendable {
        case idea, maybe, later, done, other
        case thisYear = "this_year"
        case notThisYear = "not_this_year"
        case letGo = "let_go"

        public init(from decoder: Decoder) throws {
            self = Status(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
        }
    }

    public var id: String
    public var kind: Kind
    public var status: Status
    public var title: String
    public var why: String
    public var areaId: String?
    public var finishLine: String
    public var startDate: LocalDay?
    /// The last day, inclusive.
    public var endDate: LocalDay?
    /// An adventure's two months ("1"–"6"), or a habit's quarter ("q1"–"q4").
    public var slot: String?
    public var neededMin: Int?
    public var firstStep: String
}

/// An all-day or multi-day event on the calendar, anywhere in the year.
public struct YearDate: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var startDate: LocalDay
    public var endDate: LocalDay
    /// It takes the days out of the year's hours (a trip); a birthday doesn't.
    public var away: Bool
    /// What you said about it, if anything: "away", "note" or "hide".
    public var counts: String?
}

/// One week's room and what its pace asks for.
public struct YearWeek: Codable, Hashable, Sendable {
    public enum Basis: String, Codable, Sendable { case calendar, estimate }

    public var weekStart: LocalDay
    public var basis: Basis
    public var daysOff: Int
    public var openMin: Int
    public var yearMin: Int
    public var askedMin: Int
    public var fits: Bool
    /// Said plainly when it doesn't fit.
    public var note: String?
}

/// The whole plan with its limits.
public struct YearPlan: Codable, Hashable, Sendable {
    public struct Options: Codable, Hashable, Sendable {
        public var maxPush: Int
        /// The challenge, adventure and habit spots are shown.
        public var showSlots: Bool
    }

    public struct Pace: Codable, Hashable, Sendable {
        /// One a week, in the order of `weeks`.
        public var levels: [PaceLevel]
        /// The weeks set by hand rather than drafted.
        public var painted: Set<LocalDay>
    }

    public struct WeekNote: Codable, Hashable, Sendable {
        public var weekStart: LocalDay
        public var focusItemId: String?
        public var focus: String?

        public init(weekStart: LocalDay, focusItemId: String?, focus: String?) {
            self.weekStart = weekStart
            self.focusItemId = focusItemId
            self.focus = focus
        }
    }

    public struct GoalFit: Codable, Hashable, Sendable {
        public var id: String
        public var needMin: Int
        public var haveMin: Int
        public var fits: Bool
    }

    public struct Question: Codable, Hashable, Sendable {
        public var key: String
        public var title: String
    }

    public var year: Int
    /// False until something has been answered or changed: everything here is a draft.
    public var started: Bool
    public var today: LocalDay
    public var plan: Options
    public var areas: [YearArea]
    public var items: [YearItem]
    public var dates: [YearDate]
    public var weeks: [YearWeek]
    /// By area id.
    public var pace: [String: Pace]
    public var weekNotes: [WeekNote]
    public var goalFits: [GoalFit]
    /// At most three plain lines.
    public var standOut: [String]
    public var summary: String
    public var welcomeBack: String?
    public var next: Question?
    public var minutesLeft: Int

    /// The goals being worked on, the big one first.
    public var goals: [YearItem] {
        items.filter { $0.status == .thisYear && ($0.kind == .big || $0.kind == .goal) }
            .enumerated().sorted { a, b in
                let (x, y) = (a.element.kind == .big ? 0 : 1, b.element.kind == .big ? 0 : 1)
                return x == y ? a.offset < b.offset : x < y
            }
            .map(\.element)
    }

    /// The week `day` falls in, by its place in `weeks`.
    public func weekIndex(of day: LocalDay) -> Int? {
        let monday = day.monday
        return weeks.firstIndex { $0.weekStart == monday }
    }

    public func level(_ areaId: String, _ week: Int) -> PaceLevel {
        guard let levels = pace[areaId]?.levels, levels.indices.contains(week) else { return .off }
        return levels[week]
    }

    public func focus(in week: LocalDay) -> String? {
        weekNotes.first { $0.weekStart == week }?.focus
    }
}

/// What a day carries from the year; part of /api/state.
public struct YearToday: Codable, Hashable, Sendable {
    public var year: Int
    /// "Today is for: Raised beds · 1 h at 7 PM."
    public var today: String
    public var focus: String?
}

extension YearPlan {
    /// The calendar's dates that touch these days, each one once. The same holiday often sits in
    /// several calendars, spelled with a different apostrophe. Leaves out dates you hid and ones
    /// the plan already has, like time off you put on the calendar.
    public func calendarDates(from: LocalDay? = nil, to: LocalDay? = nil) -> [YearDate] {
        func key(_ title: String, _ start: LocalDay, _ end: LocalDay) -> String {
            let plain = title.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).filter { $0.isLetter || $0.isNumber }
            return "\(plain.isEmpty ? title : plain)|\(start.text)|\(end.text)"
        }
        let planned = Set(items.compactMap { item in
            item.status == .thisYear ? item.startDate.map { key(item.title, $0, item.endDate ?? $0) } : nil
        })
        var out: [YearDate] = []
        var places: [String: Int] = [:]
        for date in dates where date.counts != "hide" {
            if let from, date.endDate < from { continue }
            if let to, date.startDate > to { continue }
            let key = key(date.title, date.startDate, date.endDate)
            if planned.contains(key) { continue }
            if let place = places[key] {
                if date.away && !out[place].away { out[place] = date }
            } else {
                places[key] = out.count
                out.append(date)
            }
        }
        return out
    }
}
