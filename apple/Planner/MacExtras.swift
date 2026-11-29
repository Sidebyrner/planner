#if os(macOS)
import AppKit
import Carbon.HIToolbox
import PlannerKit
import SwiftUI

// MARK: - Menu bar

/// Now & Next, today's count and a quick add field, from the menu bar.
struct MenuBarView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @State private var text = ""
    @State private var added: String?
    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let now = model.currentEvent {
                row("Now", now, until: now.endAt)
            }
            if let next = model.nextEvent {
                row("Next", next, until: nil)
            }
            if model.currentEvent == nil && model.nextEvent == nil {
                Text("Nothing else on the calendar today.").foregroundStyle(.secondary)
            }
            let due = model.dueToday.count
            if due > 0 {
                Label("\(due) \(due == 1 ? "task" : "tasks") due today", systemImage: "checklist")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            Divider()
            TextField("Add a task or event…", text: $text)
                .textFieldStyle(.roundedBorder)
                .focused($fieldFocused)
                .onSubmit(add)
            if let added {
                Label(added, systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.green)
            }
            HStack {
                Button("Open Planner") {
                    NSApp.activate(ignoringOtherApps: true)
                    openWindow(id: PlannerApp.mainWindowID)
                }
                Spacer()
                Button("Sync") { Task { await model.sync() } }
                    .disabled(model.isSyncing)
            }
            .buttonStyle(.borderless)
        }
        .padding(14)
        .frame(width: 300)
        .onAppear { fieldFocused = true }
    }

    private func row(_ label: String, _ event: CalEvent, until: Date?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Text(event.title).font(.headline).lineLimit(2)
            Text(until.map { "Until \(Format.time($0))" } ?? "\(Format.relative(event.startAt))–\(Format.time(event.endAt))")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func add() {
        let line = text.trimmingCharacters(in: .whitespaces)
        guard !line.isEmpty else { return }
        text = ""
        Task {
            if await model.capture(line) { added = "Added “\(line)”" }
        }
    }
}

// MARK: - Quick add from anywhere

/// A small window for typing a task or event, opened by the global shortcut.
struct QuickCaptureWindow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("Add to Planner: “Call supplier Monday 2pm” or “Draft menu by Friday 2h”", text: $text)
                .textFieldStyle(.plain)
                .font(.title3)
                .focused($focused)
                .onSubmit {
                    let line = text.trimmingCharacters(in: .whitespaces)
                    guard !line.isEmpty else { return dismiss() }
                    Task {
                        _ = await model.capture(line)
                        text = ""
                        dismiss()
                    }
                }
                .onExitCommand { dismiss() }
            Text("Return adds it · Esc closes · \(GlobalHotKey.description) opens this from any app")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(width: 520)
        .onAppear { focused = true }
    }
}

/// ⌃⌥Space from any app opens Quick Add. Carbon's hot key API works inside the sandbox
/// and needs no accessibility permission.
@MainActor
final class GlobalHotKey {
    static let shared = GlobalHotKey()
    static let description = "⌃⌥Space"

    private var ref: EventHotKeyRef?
    private var action: (() -> Void)?

    func register(_ action: @escaping () -> Void) {
        self.action = action
        guard ref == nil else { return }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            MainActor.assumeIsolated { GlobalHotKey.shared.action?() }
            return noErr
        }, 1, &spec, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x504C_4E52), id: 1) // "PLNR"
        RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey), id, GetApplicationEventTarget(), 0, &ref)
    }
}

// MARK: - Services menu

/// "Add to Planner" in the Services menu (and the right-click menu) of any app with selected
/// text: each line becomes a task, read like the add field. Declared under NSServices in Info.plist.
final class ServicesProvider: NSObject {
    @MainActor static let shared = ServicesProvider()
    weak var model: AppModel?

    /// Hooks up the Services menu entry. Called when the first window opens.
    @MainActor static func register(model: AppModel) {
        shared.model = model
        NSApp.servicesProvider = shared
        NSUpdateDynamicServices()
    }

    @objc func addToPlanner(_ pasteboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>) {
        guard let text = pasteboard.string(forType: .string), !text.isEmpty else {
            error.pointee = "Select some text to add to Planner." as NSString
            return
        }
        Task { @MainActor in
            guard let model else { return }
            await model.addDropped([text])
        }
    }
}
#endif
