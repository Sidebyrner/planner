#if os(iOS)
import ActivityKit
import AppIntents
import PlannerKit
import SwiftUI
import WidgetKit

/// The block you're in, on the Lock Screen and in the Dynamic Island: a countdown, the next
/// checklist step, and Done / +15 min. The app starts and updates it (see LiveActivities).
struct BlockLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: BlockActivityAttributes.self) { context in
            LockScreenBlockView(context: context)
                .padding(16)
                .activityBackgroundTint(Color(.systemBackground).opacity(0.85))
        } dynamicIsland: { context in
            let tint = activityTint(context.attributes)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(context.attributes.projectName ?? "Planner", systemImage: "checklist")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Countdown(state: context.state).font(.caption.monospacedDigit())
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.title).font(.headline).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        if let step = context.state.step {
                            Text(step).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        ActivityButtons(blockID: context.attributes.blockID, state: context.state)
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.done ? "checkmark.circle.fill" : "checklist").foregroundStyle(tint)
            } compactTrailing: {
                Countdown(state: context.state).font(.caption2.monospacedDigit()).frame(maxWidth: 44)
            } minimal: {
                Image(systemName: context.state.done ? "checkmark.circle.fill" : "checklist").foregroundStyle(tint)
            }
            .keylineTint(tint)
        }
    }
}

private func activityTint(_ attributes: BlockActivityAttributes) -> Color {
    attributes.color.flatMap(ProjectColor.init(rawValue:))?.color ?? .accentColor
}

/// "12:34" left in the block, or "in 5 min" before it starts.
private struct Countdown: View {
    let state: BlockActivityAttributes.ContentState

    var body: some View {
        if state.done {
            Text("Done")
        } else if state.startAt > .now {
            Text("Starts \(state.startAt, style: .relative)")
        } else {
            Text(timerInterval: state.startAt...state.endAt, countsDown: true)
        }
    }
}

private struct ActivityButtons: View {
    let blockID: String
    let state: BlockActivityAttributes.ContentState

    var body: some View {
        if !state.done {
            HStack(spacing: 8) {
                Button(intent: CompleteBlockIntent(blockID: blockID)) {
                    Label("Done", systemImage: "checkmark").frame(maxWidth: .infinity)
                }
                .tint(.green)
                if state.startAt > .now {
                    Button(intent: StartBlockNowIntent(blockID: blockID)) {
                        Label("Start now", systemImage: "play.fill").frame(maxWidth: .infinity)
                    }
                } else {
                    Button(intent: ExtendBlockIntent(blockID: blockID)) {
                        Label("+15 min", systemImage: "plus").frame(maxWidth: .infinity)
                    }
                }
            }
            .buttonStyle(.bordered)
            .font(.caption.weight(.semibold))
        }
    }
}

private struct LockScreenBlockView: View {
    let context: ActivityViewContext<BlockActivityAttributes>

    var body: some View {
        let tint = activityTint(context.attributes)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(context.attributes.projectName ?? "Task block", systemImage: context.state.done ? "checkmark.circle.fill" : "checklist")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                Spacer()
                Countdown(state: context.state).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(context.state.title)
                .font(.headline)
                .strikethrough(context.state.done)
                .lineLimit(2)
            if let step = context.state.step, !context.state.done {
                Text(step).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
            if !context.state.done, context.state.startAt <= .now {
                ProgressView(timerInterval: context.state.startAt...context.state.endAt, countsDown: false) { EmptyView() } currentValueLabel: { EmptyView() }
                    .tint(tint)
            }
            ActivityButtons(blockID: context.attributes.blockID, state: context.state)
        }
    }
}

// MARK: - Control Center

/// Opens Planner ready to add a task.
@available(iOS 18.0, *)
struct QuickAddControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.sidebyrner.planner.quickadd") {
            ControlWidgetButton(action: OpenQuickAddIntent()) {
                Label("Add to Planner", systemImage: "plus.circle")
            }
        }
        .displayName("Add to Planner")
        .description("Opens Planner ready to add a task.")
    }
}

/// Ticks off the task block you're in, without opening the app.
@available(iOS 18.0, *)
struct DoneWithBlockControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.sidebyrner.planner.doneblock") {
            ControlWidgetButton(action: CompleteCurrentBlockIntent()) {
                Label("Done with Block", systemImage: "checkmark.circle")
            }
        }
        .displayName("Done with Block")
        .description("Marks the task block you're in done and finishes its task.")
    }
}
#endif
