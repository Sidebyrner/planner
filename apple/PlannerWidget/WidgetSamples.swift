import Foundation
import PlannerKit

/// Sample days for the widget gallery (placeholders and the design gallery test).
extension WidgetSnapshot {
    enum Sample: String, CaseIterable {
        /// A full working day, in a block now.
        case busy
        /// Between blocks: the next one starts soon.
        case between
        /// Nothing left today.
        case empty
        /// Long titles and overdue work.
        case stress
    }

    static func sample(_ kind: Sample = .busy, now: Date = Date()) -> WidgetSnapshot {
        let cal = Calendar.current
        func at(_ minutes: Int) -> Date { now.addingTimeInterval(Double(minutes) * 60) }
        func block(_ id: String, _ title: String, _ from: Int, _ to: Int, _ color: ProjectColor?, project: String? = nil, task: Bool = true, step: String? = nil) -> Block {
            Block(id: id, title: title, start: at(from), end: at(to), color: color, projectName: project, isTask: task, actionable: task, step: step, taskID: task ? "t-\(id)" : nil)
        }
        func item(_ id: String, _ title: String, due: Int? = nil, color: ProjectColor? = nil, project: String? = nil, estimate: Int = 30, priority: Int = 2, steps: String? = nil, email: Bool = false) -> Item {
            let dueDate = due.map(at)
            return Item(id: id, title: title, due: dueDate, overdue: (dueDate ?? .distantFuture) < now, color: color, projectID: project, projectName: project, estimate: estimate, priority: priority, steps: steps, fromEmail: email)
        }
        func waiting(_ id: String, _ who: String, _ title: String, replied: Bool = false, follow: Int? = nil, color: ProjectColor? = .teal) -> Item {
            Item(id: id, title: title, color: color, waitingOn: who, followUpAt: follow.map(at), replied: replied)
        }
        let tomorrowMorning = cal.date(bySettingHour: 9, minute: 0, second: 0, of: cal.date(byAdding: .day, value: 1, to: now) ?? now) ?? now

        var blocks: [Block]
        var open: [Item]
        var waitingOn: [Item] = [
            waiting("w1", "Maya Chen", "Signed lease renewal", replied: true),
            waiting("w2", "Dr. Patel", "Lab results", follow: -60),
            waiting("w3", "Jordan", "Deck feedback", follow: 60 * 26),
        ]
        var inbox = InboxSummary(
            unread: 7,
            people: [
                .init(name: "Maya Chen", subject: "Re: Lease renewal — signed copy attached", unread: 2),
                .init(name: "GitHub", subject: "[planner] CI passed on main", unread: 3),
                .init(name: "Sam Ortiz", subject: "Dinner Saturday?", unread: 1),
            ],
            flagged: 4, updatedAt: now
        )
        var done = 3, kept = 8, blocksWeek = 10, streak = 5

        switch kind {
        case .busy:
            blocks = [
                block("b0", "Standup", -120, -105, nil, task: false),
                block("b1", "Write Q4 report", -25, 35, .indigo, project: "Work", step: "Draft the revenue section"),
                block("b2", "Quick: 3 tasks", 45, 75, .amber, project: "Admin"),
                block("b3", "Design review", 90, 150, nil, task: false),
                block("b4", "Gym", 210, 270, .rose, project: "Health"),
                block("b5", "Call parents", 300, 330, .green, project: "Home"),
            ]
            open = [
                item("t1", "Pay electricity bill", due: -60 * 20, color: .amber, project: "Admin", estimate: 10),
                item("t2", "Send invoice to Acme", due: 120, color: .indigo, project: "Work", estimate: 15, priority: 3, email: true),
                item("t3", "Book dentist", due: 240, color: .rose, project: "Health", estimate: 10),
                item("t4", "Review Jordan's PR", due: 60 * 30, color: .indigo, project: "Work", estimate: 45, steps: "1/3"),
                item("t5", "Plan weekend trip", color: .green, project: "Home", estimate: 60),
                item("t6", "Renew passport", color: .slate, project: "Admin", estimate: 30),
                item("t7", "Clean out garage", color: .green, project: "Home", estimate: 90),
                item("t8", "Read chapter 4", color: .violet, project: "Learning", estimate: 40),
                item("t9", "Reply to Sam", color: nil, estimate: 5),
            ]
        case .between:
            blocks = [
                block("b1", "Write Q4 report", -90, -10, .indigo, project: "Work"),
                block("b2", "Email triage", 20, 50, .teal, project: "Admin", step: "Star anything that needs a reply"),
                block("b3", "1:1 with Alex", 60, 90, nil, task: false),
            ]
            open = [
                item("t2", "Send invoice to Acme", due: 120, color: .indigo, project: "Work", estimate: 15),
                item("t3", "Book dentist", due: 240, color: .rose, project: "Health", estimate: 10),
            ]
            done = 5
        case .empty:
            func tomorrow(_ id: String, _ title: String, _ from: Int, _ minutes: Int, _ color: ProjectColor?, task: Bool = true) -> Block {
                let start = tomorrowMorning.addingTimeInterval(Double(from) * 60)
                return Block(id: id, title: title, start: start, end: start.addingTimeInterval(Double(minutes) * 60), color: color, isTask: task, actionable: task, taskID: task ? "t-\(id)" : nil)
            }
            blocks = [
                tomorrow("tm", "Morning planning", 0, 30, .indigo),
                tomorrow("t2", "Team sync", 60, 30, nil, task: false),
                tomorrow("t3", "Write Q4 report", 120, 90, .indigo),
            ]
            open = []
            waitingOn = []
            inbox = InboxSummary(unread: 0, people: [], flagged: 0, updatedAt: now)
            done = 6
            kept = 10
            streak = 12
        case .stress:
            blocks = [
                block("b1", "Finish the quarterly board presentation and send it to everyone on the list", -10, 50, .violet, project: "Board prep", step: "Rewrite the summary slide so it fits on one page without shrinking the text"),
                block("b2", "Quick: 7 tasks", 50, 80, .orange, project: "Errands"),
                block("b3", "Very long external meeting title from a shared calendar invite", 80, 140, nil, task: false),
                block("b4", "Deep work", 140, 200, .indigo),
                block("b5", "Admin", 200, 230, .slate),
                block("b6", "Run", 240, 280, .rose),
                block("b7", "Dinner", 300, 360, nil, task: false),
                block("b8", "Reading", 380, 420, .violet),
            ]
            open = (1...12).map { i in
                item("s\(i)", i == 1 ? "Reconcile every receipt from the conference trip and file the expense report" : "Overdue thing number \(i)", due: -60 * 24 * (13 - i), color: ProjectColor.allCases[i % 8], project: "Project \(i)", estimate: 20 * i, priority: i % 4 == 0 ? 3 : 2, steps: i % 3 == 0 ? "2/5" : nil)
            }
            inbox.unread = 128
            done = 0
            kept = 2
            blocksWeek = 9
            streak = 0
        }
        return WidgetSnapshot(
            generatedAt: now, live: kind != .stress, syncedAt: kind == .stress ? at(-60 * 5) : now,
            blocks: blocks, open: open, waiting: waitingOn,
            doneToday: done, keptThisWeek: kept, blocksThisWeek: blocksWeek, streak: streak,
            settings: nil, inbox: inbox, gmailConnected: true, focusName: nil,
            busy: blocks.map { CalEvent.sample(id: $0.id, title: $0.title, start: $0.start, end: $0.end) },
            hasProjects: true
        )
    }
}

extension CalEvent {
    static func sample(id: String, title: String, start: Date, end: Date) -> CalEvent {
        CalEvent(id: id, title: title, startAt: start, endAt: end)
    }
}
