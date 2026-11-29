import AppIntents
import Foundation
import PlannerKit

// Buttons on widgets, the Live Activity and Control Center. They live in both the app and the
// widget extension. On iPhone they're also LiveActivityIntents, so they run in the app (which
// can update the Live Activity); elsewhere they run wherever they're tapped.

struct CompleteBlockIntent: AppIntent {
    static var title: LocalizedStringResource = "Mark Block Done"
    static var description = IntentDescription("Ticks a task block off and finishes its task.")
    static var isDiscoverable = false

    @Parameter(title: "Block") var blockID: String
    @Parameter(title: "Finish the task", default: true) var finish: Bool

    init() {}
    init(blockID: String, finish: Bool = true) {
        self.blockID = blockID
        self.finish = finish
    }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.mark(blockID: blockID, .done, finish: finish)
        return .result()
    }
}

struct MissBlockIntent: AppIntent {
    static var title: LocalizedStringResource = "Mark Block Missed"
    static var description = IntentDescription("Marks a task block missed; Planner proposes new time for the work.")
    static var isDiscoverable = false

    @Parameter(title: "Block") var blockID: String

    init() {}
    init(blockID: String) { self.blockID = blockID }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.mark(blockID: blockID, .missed)
        return .result()
    }
}

struct ExtendBlockIntent: AppIntent {
    static var title: LocalizedStringResource = "Add Time to Block"
    static var isDiscoverable = false

    @Parameter(title: "Block") var blockID: String
    @Parameter(title: "Minutes", default: 15) var minutes: Int

    init() {}
    init(blockID: String, minutes: Int = 15) {
        self.blockID = blockID
        self.minutes = minutes
    }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.shift(blockID: blockID, start: 0, end: minutes)
        return .result()
    }
}

struct PushBlockIntent: AppIntent {
    static var title: LocalizedStringResource = "Snooze Block"
    static var description = IntentDescription("Moves an upcoming block later.")
    static var isDiscoverable = false

    @Parameter(title: "Block") var blockID: String
    @Parameter(title: "Minutes", default: 15) var minutes: Int

    init() {}
    init(blockID: String, minutes: Int = 15) {
        self.blockID = blockID
        self.minutes = minutes
    }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.shift(blockID: blockID, start: minutes, end: minutes)
        return .result()
    }
}

struct StartBlockNowIntent: AppIntent {
    static var title: LocalizedStringResource = "Start Block Now"
    static var description = IntentDescription("Moves an upcoming block to start right now.")
    static var isDiscoverable = false

    @Parameter(title: "Block") var blockID: String

    init() {}
    init(blockID: String) { self.blockID = blockID }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.startNow(blockID: blockID)
        return .result()
    }
}

/// The tick on a task row in the Tasks and Today widgets.
struct TickTaskIntent: AppIntent {
    static var title: LocalizedStringResource = "Complete Task"
    static var description = IntentDescription("Ticks a task off.")
    static var isDiscoverable = false

    @Parameter(title: "Task") var taskID: String

    init() {}
    init(taskID: String) { self.taskID = taskID }

    func perform() async throws -> some IntentResult {
        try await PlannerActions.completeTask(id: taskID)
        return .result()
    }
}

/// For Siri, Shortcuts and Control Center: the block you're in now.
struct CompleteCurrentBlockIntent: AppIntent {
    static var title: LocalizedStringResource = "Done with Current Block"
    static var description = IntentDescription("Ticks off the task block you're in right now and finishes its task.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let block = PlannerActions.currentBlock() else {
            return .result(dialog: "You're not in a task block right now.")
        }
        try await PlannerActions.mark(blockID: block.id, .done, finish: true)
        return .result(dialog: "Done: “\(block.title)”.")
    }
}

/// Opens Planner's add sheet (Control Center, the Action button).
struct OpenQuickAddIntent: AppIntent {
    static var title: LocalizedStringResource = "Quick Add in Planner"
    static var description = IntentDescription("Opens Planner ready to add a task.")
    static var openAppWhenRun = true

    func perform() async throws -> some IntentResult {
        SharedStore.pendingSheet = "quickAdd"
        return .result()
    }
}

/// Quick add widget buttons: open Planner on the add sheet, voice capture or a new event.
struct OpenPlannerSheetIntent: AppIntent {
    static var title: LocalizedStringResource = "Open Planner"
    static var isDiscoverable = false
    static var openAppWhenRun = true

    /// "quickAdd", "voice", "event" or "inbox".
    @Parameter(title: "Sheet") var sheet: String

    init() {}
    init(_ sheet: String) { self.sheet = sheet }

    func perform() async throws -> some IntentResult {
        SharedStore.pendingSheet = sheet
        return .result()
    }
}

#if os(iOS)
extension CompleteBlockIntent: LiveActivityIntent {}
extension MissBlockIntent: LiveActivityIntent {}
extension ExtendBlockIntent: LiveActivityIntent {}
extension PushBlockIntent: LiveActivityIntent {}
extension StartBlockNowIntent: LiveActivityIntent {}
#endif
