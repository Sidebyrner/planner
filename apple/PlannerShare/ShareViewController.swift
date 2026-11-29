import PlannerKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// "Planner" in the share sheet: a link, some text or an email becomes a task, with the link kept
/// on it. Works offline too; the task waits in the outbox until the app next syncs.
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let host = UIHostingController(rootView: ShareView(items: items) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        } cancel: { [weak self] in
            self?.extensionContext?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
        })
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

struct ShareView: View {
    let items: [NSExtensionItem]
    let done: () -> Void
    let cancel: () -> Void

    @State private var title = ""
    @State private var notes = ""
    @State private var link: URL?
    @State private var projectID: String?
    @State private var minutes = 15
    @State private var saving = false
    @State private var error: String?
    private let projects = (SharedStore.cache().loadState()?.projects ?? []).filter { !$0.archived }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Task", text: $title, axis: .vertical)
                        .lineLimit(1...3)
                    if let link {
                        Label(link.host() ?? link.absoluteString, systemImage: "link")
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Section {
                    if !projects.isEmpty {
                        Picker("Project", selection: $projectID) {
                            Text("None").tag(String?.none)
                            ForEach(projects) { Text($0.label).tag(Optional($0.id)) }
                        }
                    }
                    Stepper("Takes about \(minutes) min", value: $minutes, in: 5...480, step: 5)
                }
                if !notes.isEmpty {
                    Section("Notes") { Text(notes).font(.callout).lineLimit(6) }
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle("Add to Planner")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add", action: add)
                        .disabled(title.trimmingCharacters(in: .whitespaces).isEmpty || saving)
                }
            }
        }
        .task { await read() }
    }

    /// The shared page's title and link, or the shared text (first line is the title).
    private func read() async {
        for item in items {
            for provider in item.attachments ?? [] {
                if link == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL, !url.isFileURL {
                    link = url
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                          let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                    if link == nil, let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), url.scheme?.hasPrefix("http") == true {
                        link = url
                    } else if notes.isEmpty {
                        notes = text
                    }
                }
            }
            if title.isEmpty, let shared = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !shared.isEmpty {
                title = shared
            }
        }
        if title.isEmpty, let first = notes.split(whereSeparator: \.isNewline).first {
            title = String(first.prefix(200))
            notes = notes.dropFirst(first.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if title.isEmpty, let link {
            title = "Read \(link.host()?.replacingOccurrences(of: "www.", with: "") ?? "link")"
        }
    }

    private func add() {
        saving = true
        let label = link?.host()?.replacingOccurrences(of: "www.", with: "") ?? "Link"
        let draft = TaskDraft(
            title: String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)),
            notes: notes.isEmpty ? nil : String(notes.prefix(5000)),
            estimateMin: minutes,
            projectId: projectID,
            links: link.map { [TaskLink(label: label, url: $0.absoluteString)] }
        )
        Task {
            do {
                try await PlannerActions.createTask(draft)
                done()
            } catch {
                self.error = error.localizedDescription
                saving = false
            }
        }
    }
}
