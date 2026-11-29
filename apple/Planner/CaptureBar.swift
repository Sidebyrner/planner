import PlannerKit
import SwiftUI

struct CaptureBar: View {
    @Environment(AppModel.self) private var model
    @Binding var text: String
    /// On the Tasks page the field also filters the list.
    var findsToo = true
    @State private var preview: Captured?
    @State private var saving = false
    @State private var showVoice = false
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if findsToo {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                }
                TextField(findsToo ? "Find or add a task… #project @person" : "Add a task… #project @person", text: $text)
                    .textFieldStyle(.plain)
                    .submitLabel(.done)
                    .focused($focused)
                    .onSubmit(save)
                    .disabled(saving)
                if saving {
                    ProgressView().controlSize(.small)
                } else if trimmed.isEmpty {
                    Button { showVoice = true } label: {
                        Image(systemName: "mic.circle.fill").imageScale(.large)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityLabel("Speak a task")
                } else {
                    Button(action: save) {
                        Image(systemName: "plus.circle.fill").imageScale(.large)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityLabel("Add")
                }
            }
            if let preview, !trimmed.isEmpty {
                Text((findsToo ? "Return to add: " : "") + Format.captured(preview, projectName: model.project(id: preview.projectId)?.label))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .sheet(isPresented: $showVoice) { VoiceCaptureView() }
        .task(id: trimmed) {
            guard !trimmed.isEmpty else {
                preview = nil
                return
            }
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            preview = await model.preview(trimmed)
        }
    }

    private func save() {
        let line = trimmed
        guard !line.isEmpty, !saving else { return }
        saving = true
        Task {
            if await model.capture(line) {
                text = ""
                preview = nil
            }
            saving = false
            focused = true
        }
    }
}

/// The add field on its own, keeping its own text (used in Wrap Up).
struct StandaloneCaptureBar: View {
    @State private var text = ""
    var body: some View { CaptureBar(text: $text, findsToo: false) }
}
