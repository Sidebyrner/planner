import PlannerKit
import SwiftUI

/// "Make task" for an email: prefilled from it, changed as needed, booked straight away if you
/// like. The email stays in the inbox; the task links back to it.
struct EmailTaskSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let from: String
    var onDone: (PlannerTask) -> Void = { _ in }

    @State private var title: String
    @State private var projectId: String?
    @State private var priority = 2
    @State private var estimateMin = 30
    @State private var hasDue = false
    @State private var due = Calendar.current.date(bySettingHour: 17, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var notes = ""
    @State private var waiting = false
    @State private var book = false
    @State private var saving = false

    init(threadId: String, subject: String, from: String, onDone: @escaping (PlannerTask) -> Void = { _ in }) {
        self.threadId = threadId
        self.from = from
        self.onDone = onDone
        let cleaned = subject.replacingOccurrences(of: #"^((re|fwd?|fw)\s*:\s*)+"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespaces)
        _title = State(initialValue: cleaned.isEmpty ? "Email from \(from)" : cleaned)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Task", text: $title, axis: .vertical)
                        .lineLimit(1...3)
                } footer: {
                    Text("From \(from). The email stays in your inbox, and the task links back to it.")
                }
                Section {
                    Picker("Project", selection: $projectId) {
                        Text("No project").tag(String?.none)
                        ForEach(model.liveProjects) { Text($0.label).tag(String?.some($0.id)) }
                    }
                    Picker("Priority", selection: $priority) {
                        Text("High").tag(3)
                        Text("Normal").tag(2)
                        Text("Low").tag(1)
                    }
                    Stepper("Takes \(Format.duration(estimateMin))", value: $estimateMin, in: 5...1440, step: 5)
                    Toggle("Due date", isOn: $hasDue)
                    if hasDue { DatePicker("Due", selection: $due) }
                }
                Section {
                    Toggle("I'm waiting on them", isOn: $waiting)
                    if !waiting { Toggle("Book time for it now", isOn: $book) }
                } footer: {
                    Text(waiting ? "A follow-up: it comes back when it's time to chase, and is marked replied when they write back." : "")
                }
                Section("Notes") {
                    TextField("Default: who sent it, when, and the start of the email", text: $notes, axis: .vertical)
                        .lineLimit(2...6)
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Make Task")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Make Task", action: save)
                        .disabled(saving || title.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 440, minHeight: 520)
        #endif
    }

    private func save() {
        saving = true
        let fields = PlannerAPI.EmailTaskFields(
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            notes: notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : notes,
            dueAt: hasDue ? due : nil,
            estimateMin: estimateMin,
            priority: priority,
            projectId: projectId
        )
        Task {
            if let task = await model.makeTask(threadId: threadId, kind: waiting ? .followup : .task, fields: fields) {
                if book && !waiting { await model.scheduleNextFree(task) }
                onDone(task)
                dismiss()
            }
            saving = false
        }
    }
}
