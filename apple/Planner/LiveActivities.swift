#if os(iOS)
import ActivityKit
import Foundation
import PlannerKit

/// Keeps one Live Activity for the task block you're in (or that starts within ten minutes).
/// Started and updated whenever the app's state changes; iOS only lets an app start one while
/// it's open, so a block that begins with the app closed shows up the next time it's opened.
@MainActor
enum LiveActivities {
    static func update(block: CalEvent?, model: AppModel) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let running = Activity<BlockActivityAttributes>.activities

        for activity in running where activity.attributes.blockID != block?.id {
            // Its block was ticked off, moved away or ended: show the outcome briefly, then go.
            let done = model.event(id: activity.attributes.blockID)?.outcome == .done
            var final = activity.content.state
            final.done = done
            Task { await activity.end(.init(state: final, staleDate: nil), dismissalPolicy: done ? .after(.now + 4) : .immediate) }
        }
        guard let block else { return }

        let step = model.nextStep(in: block).map { "Step \($0.number) of \($0.of): \($0.item.text)" }
        let state = BlockActivityAttributes.ContentState(title: block.title, startAt: block.startAt, endAt: block.endAt, step: step, done: false)
        let content = ActivityContent(state: state, staleDate: block.endAt)

        if let activity = running.first(where: { $0.attributes.blockID == block.id }) {
            guard activity.content.state != state else { return }
            Task { await activity.update(content) }
        } else {
            let project = model.projectFor(block)
            let attributes = BlockActivityAttributes(blockID: block.id, projectName: project?.name, color: project?.color.rawValue)
            _ = try? Activity.request(attributes: attributes, content: content, pushType: nil)
        }
    }
}
#endif
