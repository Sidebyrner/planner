import Foundation

/// Free time and progress worked out from the state, shared by the app and its widgets.
public enum DayMath {
    public struct Gap: Identifiable, Hashable, Sendable {
        public let start: Date
        public let end: Date
        public init(start: Date, end: Date) {
            self.start = start
            self.end = end
        }
        public var minutes: Int { Int(end.timeIntervalSince(start) / 60) }
        public var id: Date { start }
    }

    /// Today's waking hours: 07:00 to the later of 22:00 and the working-hours end.
    public static func wakingHours(on day: Date, settings: Settings?, calendar: Calendar = .current) -> (start: Date, end: Date) {
        let dayStart = calendar.startOfDay(for: day)
        let workEndHour = settings?.workEnd.split(separator: ":").first.flatMap { Int($0) } ?? 17
        let start = calendar.date(bySettingHour: 7, minute: 0, second: 0, of: dayStart) ?? dayStart
        let end = calendar.date(bySettingHour: min(max(22, workEndHour), 23), minute: 59, second: 0, of: dayStart) ?? dayStart
        return (start, end)
    }

    /// Free stretches of at least `minMinutes` between now and the end of today's waking hours.
    /// All-day and ignored events don't count.
    public static func freeGaps(events: [CalEvent], settings: Settings?, minMinutes: Int = 30, now: Date = Date(), calendar: Calendar = .current) -> [Gap] {
        let hours = wakingHours(on: now, settings: settings, calendar: calendar)
        let windowStart = max(now, hours.start)
        let windowEnd = hours.end
        guard windowEnd > windowStart else { return [] }
        // Round the first gap up to the next 5 minutes so "now" isn't 4:47.
        let snap = 5 * 60.0
        var cursor = Date(timeIntervalSinceReferenceDate: (windowStart.timeIntervalSinceReferenceDate / snap).rounded(.up) * snap)
        var gaps: [Gap] = []
        let busy = events.filter { !$0.allDay && !$0.ignored && !$0.showsFree && $0.endAt > cursor && $0.startAt < windowEnd }.sorted { $0.startAt < $1.startAt }
        for event in busy {
            if event.startAt > cursor { gaps.append(Gap(start: cursor, end: min(event.startAt, windowEnd))) }
            cursor = max(cursor, event.endAt)
        }
        if cursor < windowEnd { gaps.append(Gap(start: cursor, end: windowEnd)) }
        return gaps.filter { $0.minutes >= minMinutes }
    }

    /// Days in a row, ending today (or yesterday if nothing's done yet today), with something done.
    public static func streak(tasks: [PlannerTask], now: Date = Date(), calendar: Calendar = .current) -> Int {
        let doneDays = Set(tasks.compactMap { $0.isDone ? $0.completedAt.map { calendar.startOfDay(for: $0) } : nil })
        var day = calendar.startOfDay(for: now)
        if !doneDays.contains(day) { day = calendar.date(byAdding: .day, value: -1, to: day) ?? day }
        var count = 0
        while doneDays.contains(day) {
            count += 1
            day = calendar.date(byAdding: .day, value: -1, to: day) ?? day
        }
        return count
    }
}
