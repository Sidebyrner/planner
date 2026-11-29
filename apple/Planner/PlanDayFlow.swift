import PlannerKit
import SwiftUI

// MARK: - Plan my day

struct PlanDayFlow: View {
    @Environment(AppModel.self) private var model
    @State private var step = 0
    @State private var picked: [String] = []
    @State private var proposal: ScheduleProposal?
    @State private var keep: Set<String> = []
    @State private var booked = 0

    private static let maxPicks = 3

    var body: some View {
        StepFlow(
            title: "Plan My Day",
            flow: .planDay,
            steps: ["Clear leftovers", "Pick your top \(Self.maxPicks)", "Fit them in", "You're set"],
            step: $step,
            nextLabel: nextLabel,
            onNext: next
        ) {
            switch step {
            case 0: leftovers
            case 1: pick
            case 2: fit
            default: summary
            }
        }
    }

    private var nextLabel: String {
        switch step {
        case 1: picked.isEmpty ? "Skip" : "Find time"
        case 2: keep.isEmpty ? "Skip" : "Book \(keep.count)"
        default: "Next"
        }
    }

    private func next(_ i: Int) async -> Bool {
        switch i {
        case 1:
            guard !picked.isEmpty else { proposal = nil; keep = []; return true }
            let result = await model.propose(taskIds: picked)
            proposal = result
            keep = Set(result?.blocks.map(\.id) ?? [])
            return true
        case 2:
            let blocks = proposal?.blocks.filter { keep.contains($0.id) } ?? []
            if !blocks.isEmpty {
                await model.book(blocks)
                booked = blocks.count
            }
            return true
        default:
            return true
        }
    }

    @ViewBuilder private var leftovers: some View {
        let review = model.blocksToReview(days: 3)
        let overdue = model.overdue
        VStack(alignment: .leading, spacing: 16) {
            Text("First, what didn't get finished. Mark old blocks, then move or finish what's overdue.")
                .foregroundStyle(.secondary)
            Card(title: "Blocks to check off", symbol: "checkmark.circle", tint: .green) {
                if review.isEmpty { AllClear(text: "Nothing to check off.") }
                ForEach(review) { BlockReviewRow(block: $0) }
            }
            Card(title: "Overdue", symbol: "exclamationmark.circle", tint: .red) {
                if overdue.isEmpty { AllClear(text: "Nothing overdue.") }
                ForEach(overdue) { task in
                    LeftoverRow(task: task)
                    if task.id != overdue.last?.id { Divider() }
                }
            }
        }
    }

    @ViewBuilder private var pick: some View {
        let candidates = Array(model.topCandidates.prefix(20))
        VStack(alignment: .leading, spacing: 16) {
            Text("What would make today a good day? Pick up to \(Self.maxPicks). Due soonest is at the top.")
                .foregroundStyle(.secondary)
            Card {
                if candidates.isEmpty { AllClear(text: "No open tasks. Add one with +.") }
                ForEach(candidates) { task in
                    let on = picked.contains(task.id)
                    Button {
                        if on { picked.removeAll { $0 == task.id } } else if picked.count < Self.maxPicks { picked.append(task.id) }
                    } label: {
                        HStack(spacing: 12) {
                            ZStack {
                                Circle().strokeBorder(on ? Color.accentColor : Color.secondary.opacity(0.4), lineWidth: 2)
                                    .background(on ? Color.accentColor : .clear, in: Circle())
                                if let n = picked.firstIndex(of: task.id) {
                                    Text("\(n + 1)").font(.caption.weight(.bold)).foregroundStyle(.white)
                                }
                            }
                            .frame(width: 26, height: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(task.title).foregroundStyle(.primary)
                                Text([Format.duration(model.remainingMinutes(task)), model.project(id: task.projectId)?.name, task.dueAt.map { "due \(Format.relative($0))" }]
                                    .compactMap { $0 }.joined(separator: " · "))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .contentShape(Rectangle())
                        .opacity(!on && picked.count >= Self.maxPicks ? 0.45 : 1)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
        }
    }

    @ViewBuilder private var fit: some View {
        VStack(alignment: .leading, spacing: 16) {
            Card(title: "Today", symbol: "calendar.day.timeline.left") { DayStrip() }
            if let proposal, !proposal.blocks.isEmpty {
                Card(title: "Proposed blocks", symbol: "wand.and.stars") {
                    ForEach(proposal.blocks) { block in
                        let on = keep.contains(block.id)
                        Toggle(isOn: Binding(get: { on }, set: { if $0 { keep.insert(block.id) } else { keep.remove(block.id) } })) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(block.title)
                                Text("\(Format.relative(block.startAt))–\(Format.time(block.endAt))\(Calendar.current.isDateInToday(block.startAt) ? "" : " · not today")\(block.late ? " · ends after it's due" : "")")
                                    .font(.caption)
                                    .foregroundStyle(block.late || !Calendar.current.isDateInToday(block.startAt) ? .orange : .secondary)
                            }
                        }
                    }
                }
                if !proposal.unscheduled.isEmpty {
                    Label("No room for \(proposal.unscheduled.map(\.title).joined(separator: ", ")) in the planning window.", systemImage: "exclamationmark.triangle")
                        .font(.callout).foregroundStyle(.orange)
                }
            } else {
                AllClear(text: picked.isEmpty ? "Nothing picked; you can still fill free time from Today." : "Those already have time booked.")
            }
        }
    }

    @ViewBuilder private var summary: some View {
        let first = model.blocks(on: Date()).first { $0.endAt > Date() }
        VStack(alignment: .leading, spacing: 16) {
            Image(systemName: "sun.max.fill").font(.system(size: 54)).foregroundStyle(.orange)
            Text(booked > 0 ? "Booked \(booked) block\(booked == 1 ? "" : "s")." : "Your day is set.").font(.title2.weight(.semibold))
            if let first {
                Card(title: "First up", symbol: "play.circle") {
                    Text(first.title).font(.headline)
                    Text("\(Format.time(first.startAt))–\(Format.time(first.endAt))").foregroundStyle(.secondary)
                }
            }
            let chores = model.choresDue.count
            if chores > 0 {
                Label("\(chores) chore\(chores == 1 ? "" : "s") or bill\(chores == 1 ? "" : "s") due today. They're on Today.", systemImage: "checklist")
                    .foregroundStyle(.secondary)
            }
        }
    }
}
