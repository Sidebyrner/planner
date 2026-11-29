import AppIntents
import Foundation
import PlannerKit

/// A project, for the Focus filter and for picking what the Tasks widget shows.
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
