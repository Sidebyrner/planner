import Foundation

/// The `planner://` links: widgets use them to open the right screen, and the web app's
/// "connect a device" code uses `connect` to hand over the server address and token.
enum PlannerLink: Equatable {
    case today, calendar, tasks, inbox, projects
    case task(String)
    case add, event, voice
    case connect(server: String, token: String)

    static let scheme = "planner"

    var url: URL {
        var parts = URLComponents()
        parts.scheme = Self.scheme
        switch self {
        case .today: parts.host = "today"
        case .calendar: parts.host = "calendar"
        case .tasks: parts.host = "tasks"
        case .inbox: parts.host = "inbox"
        case .projects: parts.host = "projects"
        case .task(let id):
            parts.host = "task"
            parts.path = "/" + id
        case .add: parts.host = "add"
        case .event: parts.host = "event"
        case .voice: parts.host = "voice"
        case let .connect(server, token):
            parts.host = "connect"
            parts.queryItems = [URLQueryItem(name: "server", value: server), URLQueryItem(name: "token", value: token)]
        }
        return parts.url ?? URL(string: "planner://today")!
    }

    init?(_ url: URL) {
        guard url.scheme?.lowercased() == Self.scheme, let host = url.host()?.lowercased() else { return nil }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { query.first { $0.name == name }?.value?.trimmingCharacters(in: .whitespacesAndNewlines) }
        switch host {
        case "today": self = .today
        case "calendar": self = .calendar
        case "tasks": self = .tasks
        case "inbox": self = .inbox
        case "projects": self = .projects
        case "add": self = .add
        case "event": self = .event
        case "voice": self = .voice
        case "task":
            let id = url.path().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard !id.isEmpty else { return nil }
            self = .task(id)
        case "connect":
            guard let server = value("server"), let token = value("token"), !token.isEmpty,
                  let parsed = URL(string: server), ["http", "https"].contains(parsed.scheme?.lowercased() ?? ""), parsed.host() != nil
            else { return nil }
            self = .connect(server: server, token: token)
        default: return nil
        }
    }
}
