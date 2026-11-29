import PlannerKit
import SwiftUI

struct ProjectPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Binding var filter: TaskFilter
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(title: "All projects", emoji: nil, symbol: "square.grid.2x2", tint: .accentColor, count: model.openTasks.count, on: filter == .all) { filter = .all }
                    row(title: "No project", emoji: nil, symbol: "tray", tint: .gray, count: model.openTasks.filter { $0.projectId == nil }.count, on: filter == .none) { filter = .none }
                }
                Section("Projects") {
                    ForEach(model.liveProjects.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }) { p in
                        row(title: p.name, emoji: p.emoji, symbol: "folder.fill", tint: p.color.color,
                            count: model.openTasks.filter { $0.projectId == p.id }.count, on: filter == .project(p.id)) {
                            filter = .project(p.id)
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: "Find a project")
            .navigationTitle("Show tasks from")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        #if os(macOS)
        .frame(minWidth: 380, minHeight: 480)
        #endif
    }

    private func row(title: String, emoji: String?, symbol: String, tint: Color, count: Int, on: Bool, action: @escaping () -> Void) -> some View {
        Button {
            action()
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Group {
                    if let emoji, !emoji.isEmpty { Text(emoji).font(.title3) } else { Image(systemName: symbol).foregroundStyle(.white) }
                }
                .frame(width: 40, height: 40)
                .background(tint.gradient, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                Text(title).font(.body.weight(.semibold)).foregroundStyle(.primary)
                Spacer()
                Text("\(count)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                if on { Image(systemName: "checkmark").font(.body.weight(.bold)).foregroundStyle(Color.accentColor) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
    }
}

/// Lays children out left to right, wrapping to a new line when the row is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let height = rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(.unspecified)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row { var indices: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for (i, subview) in subviews.enumerated() {
            let size = subview.sizeThatFits(.unspecified)
            let extra = rows[rows.count - 1].indices.isEmpty ? size.width : rows[rows.count - 1].width + spacing + size.width
            if extra > width && !rows[rows.count - 1].indices.isEmpty {
                rows.append(Row())
            }
            var row = rows[rows.count - 1]
            row.width = row.indices.isEmpty ? size.width : row.width + spacing + size.width
            row.height = max(row.height, size.height)
            row.indices.append(i)
            rows[rows.count - 1] = row
        }
        return rows
    }
}
