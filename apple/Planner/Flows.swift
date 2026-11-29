import PlannerKit
import SwiftUI

/// Opens one of the guided workflows.
struct FlowView: View {
    let flow: Router.Flow

    var body: some View {
        Group {
            switch flow {
            case .planDay: PlanDayFlow()
            case .wrapUp: WrapUpFlow()
            case .followUps: FollowUpRoundFlow()
            case .weekly: WeeklyReviewFlow()
            case .board: BoardView()
            }
        }
        #if os(macOS)
        .frame(minWidth: flow == .board ? 1000 : 560, minHeight: flow == .board ? 640 : 620)
        #endif
    }
}

// MARK: - Shared step frame

/// Steps with a progress bar, a title per step, and Back / Next / Done along the bottom.
///
/// The parent builds `content` and `nextLabel` in its own body, so they always reflect its
/// current state. (A closure called later from here would read a stale copy of it.)
struct StepFlow<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    let title: String
    /// Stamped as done when the last step is finished.
    var flow: Router.Flow?
    let steps: [String]
    @Binding var step: Int
    var nextLabel: String
    var onNext: (Int) async -> Bool
    let content: Content
    @State private var working = false
    @State private var celebrating = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        title: String, flow: Router.Flow? = nil, steps: [String], step: Binding<Int>, nextLabel: String = "Next",
        onNext: @escaping (Int) async -> Bool = { _ in true }, @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.flow = flow
        self.steps = steps
        _step = step
        self.nextLabel = nextLabel
        self.onNext = onNext
        self.content = content()
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 4) {
                        ForEach(steps.indices, id: \.self) { i in
                            Capsule().fill(i <= step ? Color.accentColor : Color.secondary.opacity(0.2)).frame(height: 4)
                        }
                    }
                    .accessibilityElement()
                    .accessibilityLabel("Step \(step + 1) of \(steps.count)")
                    Text(steps[step]).font(.title.weight(.bold))
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 12)

                ScrollView {
                    content
                        .padding(.horizontal, 16)
                        .padding(.bottom, 24)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color.pageBackground)

                // Errors show here: the app-wide alert can't appear over a sheet.
                if let error = model.actionError {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout)
                        .foregroundStyle(.orange)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                        .onTapGesture { model.actionError = nil }
                }

                HStack {
                    if step > 0 {
                        Button("Back") { withAnimation { step -= 1 } }
                            .buttonStyle(.bordered)
                            .controlSize(.large)
                    }
                    Spacer()
                    Button {
                        working = true
                        Task {
                            let go = await onNext(step)
                            working = false
                            guard go else { return }
                            if step == steps.count - 1 {
                                flow?.markDone()
                                withAnimation(reduceMotion ? nil : .spring(duration: 0.45, bounce: 0.4)) { celebrating = true }
                                try? await Task.sleep(for: .milliseconds(reduceMotion ? 500 : 1100))
                                dismiss()
                            } else { withAnimation { step += 1 } }
                        }
                    } label: {
                        if working { ProgressView().frame(minWidth: 120) } else {
                            Text(step == steps.count - 1 ? "Done" : nextLabel).frame(minWidth: 120)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(working)
                    .keyboardShortcut(.defaultAction)
                }
                .padding(16)
                .background(.bar)
            }
            .navigationTitle(title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .overlay {
                if celebrating { Celebration(title: "\(title) done") }
            }
            .sensoryFeedback(.success, trigger: celebrating)
        }
    }
}

/// A short "done" moment when a routine finishes.
struct Celebration: View {
    let title: String
    @State private var pop = false

    var body: some View {
        ZStack {
            Rectangle().fill(.ultraThinMaterial).ignoresSafeArea()
            VStack(spacing: 14) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.system(size: 72, weight: .bold))
                    .foregroundStyle(.white, Color.green.gradient)
                    .scaleEffect(pop ? 1 : 0.3)
                    .rotationEffect(.degrees(pop ? 0 : -30))
                Text(title).font(.title2.weight(.bold))
                    .opacity(pop ? 1 : 0)
                    .offset(y: pop ? 0 : 12)
            }
        }
        .transition(.opacity)
        .onAppear { withAnimation(.spring(duration: 0.5, bounce: 0.5)) { pop = true } }
        .accessibilityElement(children: .combine)
    }
}

/// A grey hint when a step has nothing in it.
struct AllClear: View {
    let text: String
    var body: some View {
        Label(text, systemImage: "checkmark.seal")
            .foregroundStyle(.secondary)
            .padding(.vertical, 8)
    }
}

/// An open task with Today / Tomorrow / Done buttons, for leftovers.
struct LeftoverRow: View {
    @Environment(AppModel.self) private var model
    let task: PlannerTask
    var todayLabel = "Today"

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(task.title).font(.body.weight(.medium))
                if task.repeats { Image(systemName: "repeat").font(.caption2).foregroundStyle(.secondary) }
                Spacer()
                if let due = task.dueAt {
                    Text(Format.relative(due)).font(.caption).foregroundStyle(due < Date() ? .red : .secondary)
                }
            }
            HStack(spacing: 6) {
                Button(todayLabel) { Task { await model.scheduleNextFree(task) } }
                Button("Tomorrow") { Task { await model.pushDue(task, days: 1) } }
                Button("Next week") { Task { await model.pushDue(task, days: 7) } }
                Spacer()
                Button { Task { await model.toggleDone(task) } } label: { Label("Done", systemImage: "checkmark") }
                    .tint(.green)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
            .font(.caption.weight(.semibold))
        }
    }
}

struct IdentifiedString: Identifiable { let id: String }
