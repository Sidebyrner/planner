import PlannerKit
import SwiftUI

/// Everything about one task: project, timing, repeat, checklist, links and who it's waiting on.
struct TaskDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let task: PlannerTask

    @State private var confirmingDelete = false
    @State private var title: String
    @State private var notes: String
    @State private var projectId: String?
    @State private var priority: Int
    @State private var estimateMin: Int
    @State private var hasDue: Bool
    @State private var due: Date
    @State private var checklist: [ChecklistItem]
    @State private var newStep = ""
    @State private var waiting: Bool
    @State private var waitingOn: String
    @State private var followUp: Date
    @State private var email: String
    @State private var phone: String
    @State private var links: [TaskLink]
    @State private var newLinkLabel = ""
    @State private var newLinkURL = ""
    @State private var repeatRule: RepeatDraft
    @State private var isPinned: Bool
    @State private var pinnedAt: Date
    @State private var afterTaskId: String?
    @State private var minChunk: Int
    @State private var noSplit: Bool
    @State private var saving = false
    @State private var emailPerson: InboxPerson?

    init(task: PlannerTask) {
        self.task = task
        _title = State(initialValue: task.title)
        _notes = State(initialValue: task.notes)
        _projectId = State(initialValue: task.projectId)
        _priority = State(initialValue: task.priority)
        _estimateMin = State(initialValue: task.estimateMin)
        _hasDue = State(initialValue: task.dueAt != nil)
        _due = State(initialValue: task.dueAt ?? Calendar.current.date(bySettingHour: 17, minute: 0, second: 0, of: Date()) ?? Date())
        _checklist = State(initialValue: task.checklist)
        _waiting = State(initialValue: task.isWaiting)
        _waitingOn = State(initialValue: task.waitingOn ?? "")
        _followUp = State(initialValue: task.followUpAt ?? Date().addingTimeInterval(2 * 86_400))
        _email = State(initialValue: task.contact?.email ?? "")
        _phone = State(initialValue: task.contact?.phone ?? "")
        _links = State(initialValue: task.links)
        _repeatRule = State(initialValue: RepeatDraft(task.recurrence, due: task.dueAt))
        _isPinned = State(initialValue: task.pinnedAt != nil)
        _pinnedAt = State(initialValue: task.pinnedAt ?? Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date().addingTimeInterval(86_400)) ?? Date())
        _afterTaskId = State(initialValue: task.afterTaskId)
        _minChunk = State(initialValue: task.minChunkMin ?? 30)
        _noSplit = State(initialValue: task.noSplit)
    }

    private var newLink: TaskLink? { TaskLink.normalized(label: newLinkLabel, url: newLinkURL) }

    private var notesHaveList: Bool { !Checklist.fromNotes(notes).items.isEmpty }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Title", text: $title)
                    Picker("Project", selection: $projectId) {
                        Text("No project").tag(String?.none)
                        ForEach(model.projects.filter { !$0.archived || $0.id == task.projectId }) { p in
                            Text(p.label).tag(String?.some(p.id))
                        }
                    }
                    Picker("Priority", selection: $priority) {
                        Text("High").tag(3)
                        Text("Normal").tag(2)
                        Text("Low").tag(1)
                    }
                }

                if !waiting {
                    Section("Timing") {
                        Stepper("Takes \(Format.duration(estimateMin))", value: $estimateMin, in: 5...1440, step: 5)
                        Toggle("Due date", isOn: $hasDue)
                        if hasDue {
                            DatePicker("Due", selection: $due)
                        }
                        if let block = model.nextBlock(for: task) {
                            LabeledContent("Next block", value: Format.relative(block.startAt))
                        }
                    }

                    RepeatSection(rule: $repeatRule, hasDue: hasDue)

                    Section {
                        Toggle("At an exact time", isOn: $isPinned)
                        if isPinned {
                            DatePicker("Starts", selection: $pinnedAt)
                        }
                        Picker("After", selection: $afterTaskId) {
                            Text("Any time").tag(String?.none)
                            ForEach(model.openTasks.filter { $0.id != task.id }) { other in
                                Text(other.title).tag(String?.some(other.id))
                            }
                        }
                        Toggle("In one sitting", isOn: $noSplit)
                        if !noSplit {
                            Stepper("Shortest block: \(Format.duration(minChunk))", value: $minChunk, in: 15...240, step: 15)
                        }
                        if task.actualMin > 0 {
                            LabeledContent("Time spent so far", value: Format.duration(task.actualMin))
                        }
                        if task.status == .todo && hasDue {
                            Button {
                                Task {
                                    if await model.makeRoom(for: task) { dismiss() }
                                }
                            } label: {
                                Label("Make Room Before It's Due", systemImage: "arrow.left.and.right.square")
                            }
                        }
                    } header: {
                        Text("Scheduling")
                    } footer: {
                        Text("Plan books an exact-time task there and nowhere else, and starts an “after” task only once the other is done or booked. Make Room proposes moving less urgent blocks; nothing moves until you book it.")
                    }
                }

                Section {
                    ForEach($checklist) { $item in
                        HStack {
                            Button {
                                item.done.toggle()
                            } label: {
                                Image(systemName: item.done ? "checkmark.square.fill" : "square")
                                    .foregroundStyle(item.done ? Color.accentColor : Color.secondary)
                            }
                            .buttonStyle(.plain)
                            TextField("Step", text: $item.text)
                                .strikethrough(item.done)
                        }
                    }
                    .onDelete { checklist.remove(atOffsets: $0) }
                    .onMove { checklist.move(fromOffsets: $0, toOffset: $1) }
                    HStack {
                        TextField("Add a step", text: $newStep)
                            .onSubmit(addStep)
                        Button("Add", action: addStep).disabled(newStep.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    if notesHaveList {
                        Button("Make Checklist from Notes") {
                            let (items, rest) = Checklist.fromNotes(notes)
                            checklist += items
                            notes = rest
                        }
                    }
                } header: {
                    Text(checklist.isEmpty ? "Checklist" : "Checklist (\(checklist.filter(\.done).count)/\(checklist.count))")
                }

                Section {
                    Toggle("Waiting on someone else", isOn: $waiting)
                        .disabled(task.isDone)
                    if waiting || !waitingOn.isEmpty {
                        TextField("Who", text: $waitingOn)
                    }
                    if waiting {
                        DatePicker("Follow up", selection: $followUp)
                    }
                    if waiting || !waitingOn.isEmpty {
                        TextField("Email", text: $email)
                            .textContentType(.emailAddress)
                            #if os(iOS)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            #endif
                            .autocorrectionDisabled()
                        TextField("Phone", text: $phone)
                            .textContentType(.telephoneNumber)
                            #if os(iOS)
                            .keyboardType(.phonePad)
                            #endif
                        ContactButtons(name: waitingOn, email: email, phone: phone, subject: title)
                    }
                } footer: {
                    Text("A waiting task isn't scheduled. It comes back to your open list on the follow-up date.")
                }

                Section {
                    ForEach(links) { link in
                        if let url = link.destination {
                            Link(destination: url) {
                                Label {
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(link.label)
                                        Text(url.host() ?? link.url).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                } icon: {
                                    Image(systemName: TaskLinkIcon.name(for: url))
                                }
                            }
                        } else {
                            Text(link.label).foregroundStyle(.secondary)
                        }
                    }
                    .onDelete { links.remove(atOffsets: $0) }
                    .onMove { links.move(fromOffsets: $0, toOffset: $1) }
                    TextField("Label (e.g. Email thread)", text: $newLinkLabel)
                    HStack {
                        TextField("Link or email address", text: $newLinkURL)
                            #if os(iOS)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            #endif
                            .autocorrectionDisabled()
                            .onSubmit(addLink)
                        Button("Add", action: addLink).disabled(newLink == nil)
                    }
                } header: {
                    Text("Links")
                } footer: {
                    if !newLinkURL.isEmpty && newLink == nil {
                        Text("Use a web address, an email address, or a tel: link.")
                    }
                }

                Section("Notes") {
                    TextEditor(text: $notes)
                        .frame(minHeight: 90)
                    if !task.labels.isEmpty {
                        LabelChips(labels: task.labels, tint: model.project(id: task.projectId).tint)
                    }
                }

                ActivitySection(task: task)

                if task.source == "gmail", let threadId = task.externalRef {
                    Section {
                        Button {
                            Task {
                                if model.person(withThread: threadId) == nil { await model.loadInbox() }
                                if let person = model.person(withThread: threadId) {
                                    emailPerson = person
                                } else if let url = URL(string: "https://mail.google.com/mail/#all/\(threadId)") {
                                    openURL(url)
                                }
                            }
                        } label: {
                            Label("Open Email", systemImage: "envelope")
                        }
                        if task.status != .done {
                            Button {
                                Task { if await model.keep(threadId: threadId) { dismiss() } }
                            } label: {
                                Label("Keep Email, No Task", systemImage: "tray.and.arrow.down")
                            }
                        }
                    } footer: {
                        Text("Made from an email. Finishing the task, or keeping the email without a task, takes the star off and files it under “\(model.state?.settings.gmailKeepLabel ?? "Kept")” in Gmail.")
                    }
                }

                if task.status == .todo || task.status == .someday {
                    Section {
                        Button {
                            Task { if await model.setSomeday(task, !task.isSomeday) { dismiss() } }
                        } label: {
                            Label(task.isSomeday ? "Bring Back to Tasks" : "Move to Someday", systemImage: task.isSomeday ? "arrow.uturn.backward" : "moon.zzz")
                        }
                    } footer: {
                        Text(task.isSomeday
                            ? "Parked for someday: it isn't scheduled and doesn't count as open."
                            : "Keeps it, but off your lists and the calendar. Any time booked for it is given back.")
                    }
                }

                Section {
                    Button("Delete Task", role: .destructive) { confirmingDelete = true }
                        .confirmationDialog("Delete “\(task.title)”?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                            Button("Delete Task", role: .destructive) {
                                Task {
                                    await model.delete(task)
                                    dismiss()
                                }
                            }
                        } message: {
                            Text("Its booked time comes off the calendar too. This can't be undone.")
                        }
                }
            }
            .formStyle(.grouped)
            .navigationTitle(waiting ? "Waiting" : task.isSomeday ? "Someday" : "Task")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .disabled(saving || title.trimmingCharacters(in: .whitespaces).isEmpty || (waiting && waitingOn.trimmingCharacters(in: .whitespaces).isEmpty))
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 560)
        #endif
        .sheet(item: $emailPerson) { person in
            NavigationStack {
                ConversationView(person: person)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Done") { emailPerson = nil } }
                    }
            }
            #if os(macOS)
            .frame(minWidth: 520, minHeight: 600)
            #endif
        }
    }

    private func addLink() {
        guard let link = newLink else { return }
        links.append(link)
        newLinkLabel = ""
        newLinkURL = ""
    }

    /// What's in the list plus a link typed but not yet added, so Save doesn't drop it.
    private var allLinks: [TaskLink] { newLink.map { links + [$0] } ?? links }

    private var contact: Contact? {
        let name = waitingOn.trimmingCharacters(in: .whitespaces)
        let e = email.trimmingCharacters(in: .whitespaces)
        let p = phone.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !(e.isEmpty && p.isEmpty) else { return nil }
        return Contact(name: name, email: e.isEmpty ? nil : e, phone: p.isEmpty ? nil : p)
    }

    private func addStep() {
        let text = newStep.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        checklist.append(ChecklistItem(text: text))
        newStep = ""
    }

    private func save() {
        saving = true
        let who = waitingOn.trimmingCharacters(in: .whitespaces)
        let status: TaskStatus? = waiting ? .waiting : (task.isWaiting ? .todo : nil)
        let patch = TaskPatch(
            title: title,
            notes: notes,
            status: status,
            priority: priority,
            estimateMin: estimateMin,
            dueAt: .some(hasDue ? due : nil),
            projectId: .some(projectId),
            checklist: checklist,
            waitingOn: .some(who.isEmpty ? nil : who),
            followUpAt: waiting ? .some(followUp) : nil,
            links: allLinks != task.links ? allLinks : nil,
            contact: contact != task.contact ? .some(contact) : nil,
            recurrence: repeatRule.rule != task.recurrence ? .some(repeatRule.rule) : nil,
            pinnedAt: .some(isPinned ? pinnedAt : nil),
            afterTaskId: .some(afterTaskId),
            minChunkMin: .some(noSplit || minChunk == 30 ? nil : minChunk),
            noSplit: noSplit
        )
        Task {
            if await model.update(task, patch) { dismiss() }
            saving = false
        }
    }
}
