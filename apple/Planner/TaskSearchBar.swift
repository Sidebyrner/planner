import PlannerKit
import SwiftUI

/// What's typed in the iPhone's add dock, shared by every tab so the Tasks list can filter on it.
@Observable final class AddDock {
    var text = ""
    /// How many open tasks match, set by the Tasks list while it's showing.
    var matches = 0
    /// The project page on screen, if any: what's added there goes to that project.
    var project: Project?

    /// What gets captured: what's typed, filed under the project page it was typed on unless it
    /// names a #project itself.
    static func captureLine(_ text: String, project: Project?) -> String {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let tag = project?.tag, !tag.isEmpty, !text.isEmpty, !text.contains("#") else { return text }
        return "\(text) #\(tag)"
    }
}

/// One field along the bottom for finding and adding. Type to search (the Tasks list filters
/// behind it; elsewhere the best matches show above it), press return or ↑ to add. The mic sits
/// in it while it's empty; touch and hold it for Task, Event, Block Time and Speak. On iPhone
/// it's docked above the tab bar on every tab.
struct TaskSearchBar: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router
    @Environment(AddDock.self) private var dock: AddDock?
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    /// How many open tasks match what's typed.
    let matches: Int
    /// Docked above the iPhone tab bar, on every tab.
    var docked = false

    @State private var preview: Captured?
    @State private var saving = false
    @State private var added: String?

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Whether a list behind the field filters as you type: always, except in the dock away
    /// from Tasks, where the best matches show in the card instead.
    private var filtersList: Bool { !docked || router.place == .tasks }
    /// The project page the dock is on, so adding files the task there.
    private var project: Project? { docked ? dock?.project : nil }

    private var line: String { AddDock.captureLine(text, project: project) }

    /// The word being typed if it starts with #, for project suggestions.
    private var projectQuery: String? {
        guard let last = text.split(separator: " ", omittingEmptySubsequences: false).last, last.hasPrefix("#") else { return nil }
        return String(last.dropFirst()).lowercased()
    }

    private var projectSuggestions: [Project] {
        guard let q = projectQuery else { return [] }
        return model.liveProjects.filter { q.isEmpty || $0.name.lowercased().contains(q) || $0.tag.lowercased().hasPrefix(q) }.prefix(4).map { $0 }
    }

    /// Open tasks matching what's typed, shown in the card when no list filters behind it.
    private var found: [PlannerTask] { filtersList || projectQuery != nil ? [] : model.matchingTasks(trimmed) }

    var body: some View {
        VStack(spacing: 10) {
            if focused.wrappedValue && (!trimmed.isEmpty || added != nil) {
                suggestions
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            bar
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .animation(.planner, value: focused.wrappedValue)
        .animation(.planner, value: trimmed.isEmpty)
        .animation(.planner, value: projectSuggestions.map(\.id))
        .animation(.planner, value: found.map(\.id))
        .task(id: line) {
            guard !trimmed.isEmpty else {
                preview = nil
                return
            }
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            preview = await model.preview(line)
        }
    }

    private var placeholder: String {
        if let project { return "Add to \(project.name)" }
        return "Search or add"
    }

    private var bar: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.body.weight(.medium))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField(placeholder, text: $text)
                .textFieldStyle(.plain)
                .focused(focused)
                .submitLabel(.done)
                .onSubmit(add)
                .disabled(saving)
            trailing
        }
        .font(.body)
        .padding(.leading, 16)
        .padding(.trailing, 7)
        .frame(minHeight: 50)
        .glassSurface(Capsule(style: .continuous), interactive: true)
        // The other ways to add, kept one press away instead of as more buttons.
        .contextMenu {
            Button { router.open(.newTask) } label: { Label("New Task", systemImage: "checklist") }
            Button { router.open(.newEvent()) } label: { Label("New Event", systemImage: "calendar.badge.plus") }
            Button { router.open(.blockTime()) } label: { Label("Block Time", systemImage: "clock.badge") }
            Button { router.open(.voice) } label: { Label("Speak", systemImage: "mic") }
        }
        // Grows with text up to a point, like the system's search bars, so it never covers the screen.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    /// One control at a time: the mic while it's empty, hide-keyboard while it's empty and
    /// focused, and clear plus ↑ (add) once something's typed.
    @ViewBuilder private var trailing: some View {
        if !trimmed.isEmpty {
            Button { text = "" } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear")
            Button(action: add) {
                Group {
                    if saving { ProgressView().controlSize(.small).tint(.white) } else { Image(systemName: "arrow.up").font(.body.weight(.bold)) }
                }
                .foregroundStyle(.white)
                .frame(width: 34, height: 34)
                .background(Color.accentColor, in: Circle())
            }
            .buttonStyle(.pressable(scale: 0.88))
            .disabled(saving)
            .accessibilityLabel("Add \(trimmed)")
            .transition(.scale(scale: 0.5).combined(with: .opacity))
        } else if focused.wrappedValue {
            Button { focused.wrappedValue = false } label: {
                Image(systemName: "keyboard.chevron.compact.down").foregroundStyle(.secondary)
                    .frame(width: 34, height: 34)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Hide keyboard")
        } else {
            Button { router.open(.voice) } label: {
                Image(systemName: "mic.fill").foregroundStyle(Color.primary)
                    .frame(width: 34, height: 34)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Speak")
            .accessibilityHint("Add a task or event by voice. Touch and hold the field for more ways to add.")
        }
    }

    @ViewBuilder private var suggestions: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let added {
                Label("Added “\(added)”", systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.green)
                    .padding(14)
            } else {
                ForEach(found) { task in
                    Button {
                        focused.wrappedValue = false
                        router.open(.task(task.id))
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: task.isWaiting ? "hourglass" : "circle")
                                .foregroundStyle(model.project(id: task.projectId).tint)
                                .frame(width: 30)
                            Text(task.title).font(.subheadline).lineLimit(1)
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the task")
                    Divider().padding(.leading, 54)
                }
                ForEach(projectSuggestions) { project in
                    Button { pick(project) } label: {
                        HStack(spacing: 10) {
                            Text(project.emoji.isEmpty ? "#" : project.emoji)
                                .frame(width: 30, height: 30)
                                .background(project.color.color.opacity(0.2), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(project.name).font(.subheadline.weight(.semibold))
                                Text("#\(project.tag)").font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Divider().padding(.leading, 54)
                }
                Button(action: add) {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.up.circle.fill").font(.title3).foregroundStyle(Color.accentColor)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Add “\(trimmed)”").font(.subheadline.weight(.semibold)).lineLimit(1)
                            if let preview {
                                Text(Format.captured(preview, projectName: model.project(id: preview.projectId)?.label))
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 4)
                        Text("return").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Color.secondary.opacity(0.4)))
                    }
                    .padding(14)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if filtersList {
                    Divider()
                    Text(matches == 0 ? "No tasks match" : "\(matches) matching task\(matches == 1 ? "" : "s") above")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .contentTransition(.numericText())
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func pick(_ project: Project) {
        var words = text.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        if !words.isEmpty { words.removeLast() }
        text = (words + ["#\(project.tag) "]).joined(separator: " ").trimmingCharacters(in: .init(charactersIn: " ")) + " "
    }

    private func add() {
        let shown = trimmed, line = line
        guard !shown.isEmpty, !saving else { return }
        saving = true
        Task {
            if await model.capture(line) {
                text = ""
                preview = nil
                withAnimation(.planner) { added = shown }
                try? await Task.sleep(for: .seconds(1.4))
                withAnimation(.planner) { added = nil }
            }
            saving = false
        }
    }
}
