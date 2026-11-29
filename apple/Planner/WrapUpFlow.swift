import PlannerKit
import SwiftUI

// MARK: - Wrap up the day

struct WrapUpFlow: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router
    @State private var step = 0

    var body: some View {
        StepFlow(title: "Wrap Up", flow: .wrapUp, steps: ["How did today go?", "Still open", "Loose ends", "Tomorrow"], step: $step) {
            switch step {
            case 0: blocks
            case 1: stillOpen
            case 2: looseEnds
            default: tomorrow
            }
        }
    }

    @ViewBuilder private var blocks: some View {
        let today = model.blocks(on: Date()).filter { $0.startAt <= Date() }
        let earlier = model.blocksToReview(days: 3).filter { !Calendar.current.isDateInToday($0.startAt) }
        VStack(alignment: .leading, spacing: 16) {
            Text("Mark each block. Done counts the time against the task; Missed sends the work back to be planned.")
                .foregroundStyle(.secondary)
            Card(title: "Today's blocks", symbol: "checkmark.circle", tint: .green) {
                if today.isEmpty { AllClear(text: "No blocks today.") }
                ForEach(today) { BlockReviewRow(block: $0) }
            }
            if !earlier.isEmpty {
                Card(title: "From before", symbol: "clock.arrow.circlepath", tint: .orange) {
                    ForEach(earlier) { BlockReviewRow(block: $0) }
                }
            }
        }
    }

    @ViewBuilder private var stillOpen: some View {
        let due = model.due(by: Date())
        VStack(alignment: .leading, spacing: 16) {
            Text("Due today and not done. Finish it, find it time, or move the date.").foregroundStyle(.secondary)
            Card {
                if due.isEmpty { AllClear(text: "Everything due today is done.") }
                ForEach(due) { task in
                    LeftoverRow(task: task, todayLabel: "Find time")
                    if task.id != due.last?.id { Divider() }
                }
            }
        }
    }

    @ViewBuilder private var looseEnds: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Anything still on your mind? Get it out of your head and into Planner.").foregroundStyle(.secondary)
            Card { StandaloneCaptureBar() }
            HStack {
                Button { router.open(.voice) } label: { Label("Speak it", systemImage: "mic.fill").frame(maxWidth: .infinity) }
                Button { router.open(.newTask) } label: { Label("New task", systemImage: "checklist").frame(maxWidth: .infinity) }
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
        }
    }

    @ViewBuilder private var tomorrow: some View {
        let day = Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date()
        let events = (model.state?.events ?? []).filter { !$0.allDay && !$0.ignored && Calendar.current.isDate($0.startAt, inSameDayAs: day) }
            .sorted { $0.startAt < $1.startAt }
        let due = model.due(by: day).filter { !Calendar.current.isDateInToday($0.dueAt ?? .distantPast) && ($0.dueAt ?? .distantPast) > Date() }
        VStack(alignment: .leading, spacing: 16) {
            Card(title: day.formatted(.dateTime.weekday(.wide)), symbol: "moon.stars") {
                if events.isEmpty { AllClear(text: "Nothing on the calendar yet.") }
                ForEach(events.prefix(8)) { event in
                    HStack {
                        Text(Format.time(event.startAt)).font(.caption.monospacedDigit()).foregroundStyle(.secondary).frame(width: 64, alignment: .leading)
                        Text(event.title).lineLimit(1)
                    }
                }
            }
            if !due.isEmpty {
                Card(title: "Due tomorrow", symbol: "flag") {
                    ForEach(due) { Text($0.title) }
                }
            }
            Text("Tomorrow morning, start with Plan My Day.").foregroundStyle(.secondary)
        }
    }
}
