import PlannerKit
import SwiftUI

// MARK: - Weekly review

struct WeeklyReviewFlow: View {
    @Environment(AppModel.self) private var model
    @State private var step = 0
    @State private var proposal: ScheduleProposal?
    @State private var keep: Set<String> = []
    @State private var openTask: PlannerTask?

    var body: some View {
        StepFlow(
            title: "Weekly Review",
            flow: .weekly,
            steps: ["How the week went", "Overdue", "Waiting on", "Next week"],
            step: $step,
            nextLabel: step == 2 ? "Plan next week" : "Next",
            onNext: { i in
                if i == 2 {
                    let ids = model.openTasks.map(\.id)
                    proposal = ids.isEmpty ? nil : await model.propose(taskIds: ids)
                    let weekOut = Date().addingTimeInterval(8 * 86_400)
                    keep = Set(proposal?.blocks.filter { $0.startAt < weekOut }.map(\.id) ?? [])
                }
                if i == 3 {
                    let blocks = proposal?.blocks.filter { keep.contains($0.id) } ?? []
                    if !blocks.isEmpty { await model.book(blocks) }
                }
                return true
            }
        ) {
            switch step {
            case 0: week
            case 1: overdue
            case 2: waiting
            default: nextWeek
            }
        }
        .sheet(item: $openTask) { TaskDetailView(task: $0) }
    }

    @ViewBuilder private var week: some View {
        let insights = model.insights()
        VStack(alignment: .leading, spacing: 16) {
            Text(insights.total == 0 ? "Nothing ticked off yet this week." : "You finished \(insights.total) task\(insights.total == 1 ? "" : "s") since Monday.")
                .font(.title3.weight(.semibold))
            InsightsSummary(insights: insights)
        }
    }

    @ViewBuilder private var overdue: some View {
        let items = model.overdue
        VStack(alignment: .leading, spacing: 16) {
            Text("Clear the decks: finish, find time, or move each one.").foregroundStyle(.secondary)
            Card {
                if items.isEmpty { AllClear(text: "Nothing overdue.") }
                ForEach(items) { task in
                    LeftoverRow(task: task, todayLabel: "Find time")
                    if task.id != items.last?.id { Divider() }
                }
            }
        }
    }

    @ViewBuilder private var waiting: some View {
        let people = model.people
        VStack(alignment: .leading, spacing: 16) {
            Text("Everyone you're waiting on. Chase anyone who's late.").foregroundStyle(.secondary)
            if people.isEmpty { AllClear(text: "Not waiting on anyone.") }
            ForEach(people) { person in
                Card {
                    PersonCard(person: person) { openTask = $0 }
                    ForEach(person.pending) { task in
                        HStack {
                            Text(task.title).font(.callout)
                            Spacer()
                            if let f = task.followUpAt { Text("check \(Format.relative(f))").font(.caption).foregroundStyle(.secondary) }
                        }
                        .padding(.leading, 44)
                        .contentShape(Rectangle())
                        .onTapGesture { openTask = task }
                    }
                }
            }
        }
    }

    @ViewBuilder private var nextWeek: some View {
        let blocks = proposal?.blocks ?? []
        VStack(alignment: .leading, spacing: 16) {
            Text("Proposed time for your open tasks over the next week. Untick anything you don't want booked.")
                .foregroundStyle(.secondary)
            Card {
                if blocks.isEmpty { AllClear(text: "Every open task already has time booked.") }
                ForEach(blocks) { block in
                    Toggle(isOn: Binding(get: { keep.contains(block.id) }, set: { if $0 { keep.insert(block.id) } else { keep.remove(block.id) } })) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(block.title)
                            Text("\(Format.relative(block.startAt))–\(Format.time(block.endAt))\(block.outsideWindow == true ? " · outside its project's hours" : "")")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if !keep.isEmpty {
                Text("Tap Done to book \(keep.count) block\(keep.count == 1 ? "" : "s").").font(.callout.weight(.semibold))
            }
        }
    }
}
