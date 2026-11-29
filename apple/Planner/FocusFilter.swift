import AppIntents
import Foundation
import PlannerKit

/// Settings > Focus > (a Focus) > Focus Filters > Planner: while that Focus is on, Planner's
/// lists show only the projects you picked (a "Work" focus that hides home chores, say).
struct PlannerFocusFilter: SetFocusFilterIntent {
    static var title: LocalizedStringResource = "Show Projects"
    static var description = IntentDescription("Shows only these projects' tasks while this Focus is on.")

    @Parameter(title: "Projects") var projects: [ProjectEntity]?
    @Parameter(title: "Also show tasks with no project", default: true) var includeUnfiled: Bool

    var displayRepresentation: DisplayRepresentation {
        let names = (projects ?? []).map(\.name)
        return DisplayRepresentation(title: names.isEmpty ? "All projects" : "\(names.joined(separator: ", "))")
    }

    func perform() async throws -> some IntentResult {
        let picked = projects ?? []
        // No projects picked (or the Focus ended): show everything.
        SharedStore.focus = picked.isEmpty ? nil : SharedStore.Focus(projectIDs: Set(picked.map(\.id)), names: picked.map(\.name), includeUnfiled: includeUnfiled)
        await PlannerActions.afterChange?()
        return .result()
    }
}

struct ProjectEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Project"
    static var defaultQuery = ProjectQuery()

    let id: String
    let name: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

/// Projects from the app's cached state, so picking them works offline.
struct ProjectQuery: EntityQuery {
    private func all() -> [ProjectEntity] {
        (SharedStore.cache().loadState()?.projects ?? [])
            .filter { !$0.archived }
            .map { ProjectEntity(id: $0.id, name: $0.label) }
    }

    func entities(for identifiers: [String]) async throws -> [ProjectEntity] {
        all().filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [ProjectEntity] { all() }
}
