import PlannerKit
import SwiftUI

/// The Plan button's sheet: plan a short range, pick which proposed blocks to book, book them.
/// Nothing changes until Book; Cancel only clears the suggestions. The proposed blocks also show
/// dashed on the calendar behind it.
struct PlanSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// Offer the range picker (opened from the Plan button). Off when reviewing a proposal
    /// that came from elsewhere, such as making room for an urgent task.
    var choosesRange = true
    @State private var loading = false
    @State private var booking = false
    /// Blocks switched off; everything else gets booked.
    @State private var skipped: Set<String> = []

    var body: some View {
        @Bindable var model = model
        let proposal = model.proposal
        let chosen = (proposal?.blocks ?? []).filter { !skipped.contains($0.id) }
        NavigationStack {
            Form {
                if choosesRange {
                    Section {
                        Picker("Plan", selection: $model.planRange) {
                            ForEach(AppModel.PlanRange.allCases) { Text($0.title).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .disabled(loading || booking)
                    } footer: {
                        Text(Self.reassurance)
                    }
                }
                if loading {
                    Section {
                        HStack {
                            ProgressView()
                            Text("Finding time…").foregroundStyle(.secondary)
                        }
                    }
                } else if let proposal {
                    content(proposal)
                } else {
                    Section {
                        Text("Nothing to book in this range.").foregroundStyle(.secondary)
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Plan")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        model.discardProposal()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(chosen.count == 1 ? "Book 1 Block" : "Book \(chosen.count) Blocks") { book(chosen) }
                        .disabled(chosen.isEmpty || loading || booking)
                }
            }
        }
        .task(id: choosesRange ? model.planRange : nil) {
            guard choosesRange else { return }
            loading = true
            skipped = []
            await model.plan(model.planRange)
            loading = false
        }
        #if os(iOS)
        .presentationDetents([.medium, .large])
        .presentationBackgroundInteraction(.enabled(upThrough: .medium))
        #else
        .frame(minWidth: 460, minHeight: 480)
        #endif
    }

    @ViewBuilder
    private func content(_ proposal: ScheduleProposal) -> some View {
        if let moves = proposal.release, !moves.isEmpty {
            Section {
                ForEach(moves, id: \.eventId) { Text($0.title) }
            } header: {
                Text("Moves to new times")
            }
        }
        ForEach(days(proposal.blocks), id: \.day) { group in
            Section(group.day.formatted(.dateTime.weekday(.wide).day().month(.wide))) {
                ForEach(group.blocks) { block in
                    Toggle(isOn: Binding(
                        get: { !skipped.contains(block.id) },
                        set: { on in if on { skipped.remove(block.id) } else { skipped.insert(block.id) } }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(block.title)
                            Text(caption(block))
                                .font(.caption)
                                .foregroundStyle(block.late ? .orange : .secondary)
                        }
                    }
                }
            }
        }
        let didntFit = proposal.unscheduled
        if !didntFit.isEmpty {
            Section {
                DisclosureGroup(didntFit.count == 1 ? "1 task due in this range didn't fit" : "\(didntFit.count) tasks due in this range didn't fit") {
                    ForEach(didntFit, id: \.taskId) { item in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                            if let reason = item.reason {
                                Text(reason).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        let notes = footer(proposal)
        if !notes.isEmpty {
            Section {
            } footer: {
                Text(notes)
            }
        }
    }

    private static let reassurance = "Nothing is booked until you book it. Cancel leaves your tasks as they are."


    private func footer(_ proposal: ScheduleProposal) -> String {
        var lines: [String] = []
        if let deferred = proposal.deferred, deferred > 0 {
            lines.append(deferred == 1
                ? "1 more task isn't due yet and can wait for a later plan."
                : "\(deferred) more tasks aren't due yet and can wait for a later plan.")
        }
        lines += proposal.warnings ?? []
        if !choosesRange { lines.append(Self.reassurance) }
        return lines.joined(separator: "\n\n")
    }

    private func caption(_ block: ProposedBlock) -> String {
        var parts = ["\(Format.time(block.startAt))–\(Format.time(block.endAt))"]
        if let project = model.project(id: block.projectId) { parts.append(project.name) }
        if block.isBatch { parts.append("Quick block") }
        if block.late { parts.append("ends after it's due") }
        if block.outsideWindow == true { parts.append("outside its project's hours") }
        return parts.joined(separator: " · ")
    }

    private func days(_ blocks: [ProposedBlock]) -> [(day: Date, blocks: [ProposedBlock])] {
        let calendar = Calendar.current
        let grouped = Dictionary(grouping: blocks.sorted { $0.startAt < $1.startAt }) { calendar.startOfDay(for: $0.startAt) }
        return grouped.keys.sorted().map { ($0, grouped[$0]!) }
    }

    private func book(_ blocks: [ProposedBlock]) {
        booking = true
        Task {
            await model.book(blocks)
            // What was switched off isn't wanted: don't leave it dashed on the calendar.
            model.discardProposal()
            booking = false
            dismiss()
        }
    }
}
