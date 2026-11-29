import PlannerKit
import SwiftUI
import WidgetKit
import XCTest

/// Renders every widget at iPhone 17 Pro sizes, in each sample state, light and dark, into one
/// PNG per scheme: the design gallery. Run with TEST_RUNNER_GALLERY_DIR=<folder> to keep them.
@MainActor
final class WidgetGalleryTests: XCTestCase {
    private let small = CGSize(width: 170, height: 170)
    private let medium = CGSize(width: 364, height: 170)
    private let large = CGSize(width: 364, height: 382)

    private struct Tile: Identifiable {
        let id = UUID()
        var label: String
        var size: CGSize
        var accessory = false
        var view: AnyView
    }

    private func tiles(_ kind: WidgetSnapshot.Sample, now: Date) -> [Tile] {
        let s = WidgetSnapshot.sample(kind, now: now)
        let e = PlannerEntry(date: now, snapshot: s)
        let t = TasksEntry(date: now, snapshot: s, list: .today)
        let w = TasksEntry(date: now, snapshot: s, list: .waiting)
        return [
            Tile(label: "Up next", size: small, view: AnyView(UpNextWidgetView(entry: e, family: .systemSmall))),
            Tile(label: "Up next", size: medium, view: AnyView(UpNextWidgetView(entry: e, family: .systemMedium))),
            Tile(label: "Today · next 3 hours", size: medium, view: AnyView(TodayWidgetView(entry: e, family: .systemMedium))),
            Tile(label: "Today", size: large, view: AnyView(TodayWidgetView(entry: e, family: .systemLarge))),
            Tile(label: "Tasks", size: medium, view: AnyView(TasksWidgetView(entry: t, family: .systemMedium))),
            Tile(label: "Tasks", size: large, view: AnyView(TasksWidgetView(entry: t, family: .systemLarge))),
            Tile(label: "Tasks · waiting", size: medium, view: AnyView(TasksWidgetView(entry: w, family: .systemMedium))),
            Tile(label: "Inbox", size: small, view: AnyView(InboxWidgetView(entry: e, family: .systemSmall))),
            Tile(label: "Inbox", size: medium, view: AnyView(InboxWidgetView(entry: e, family: .systemMedium))),
            Tile(label: "Progress", size: small, view: AnyView(ProgressWidgetView(entry: e, family: .systemSmall))),
            Tile(label: "Free time", size: small, view: AnyView(FreeTimeWidgetView(entry: e, family: .systemSmall))),
            Tile(label: "Free time", size: medium, view: AnyView(FreeTimeWidgetView(entry: e, family: .systemMedium))),
            Tile(label: "Quick add", size: small, view: AnyView(QuickAddWidgetView(entry: e, family: .systemSmall))),
            Tile(label: "Quick add", size: medium, view: AnyView(QuickAddWidgetView(entry: e, family: .systemMedium))),
            Tile(label: "Lock · up next", size: CGSize(width: 172, height: 76), accessory: true, view: AnyView(UpNextRectangular(date: now, current: s.now(at: now), focus: s.now(at: now) ?? s.nextToday(at: now)))),
            Tile(label: "Lock · progress", size: CGSize(width: 172, height: 76), accessory: true, view: AnyView(ProgressRectangular(snapshot: s, planned: s.plannedToday(at: now)))),
            Tile(label: "Lock · ring", size: CGSize(width: 76, height: 76), accessory: true, view: AnyView(ProgressCircular(snapshot: s, planned: s.plannedToday(at: now)))),
            Tile(label: "Lock · timer", size: CGSize(width: 76, height: 76), accessory: true, view: AnyView(UpNextCircular(date: now, current: s.now(at: now), focus: s.now(at: now) ?? s.nextToday(at: now)))),
            Tile(label: "Lock · inline", size: CGSize(width: 260, height: 26), accessory: true, view: AnyView(UpNextInline(date: now, current: s.now(at: now), focus: s.now(at: now) ?? s.nextToday(at: now)))),
        ]
    }

    /// Tiles in rows that fit the page.
    private func rows(_ tiles: [Tile]) -> [[Tile]] {
        var rows: [[Tile]] = [[]]
        var width: CGFloat = 0
        for tile in tiles {
            if width + tile.size.width > 1130, !(rows.last ?? []).isEmpty {
                rows.append([])
                width = 0
            }
            rows[rows.count - 1].append(tile)
            width += tile.size.width + 18
        }
        return rows
    }

    private func render(_ tile: Tile, scheme: ColorScheme) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Group {
                if tile.accessory {
                    tile.view
                        .foregroundStyle(.white)
                        .frame(width: tile.size.width, height: tile.size.height)
                        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
                        .environment(\.colorScheme, .dark)
                } else {
                    tile.view
                        .frame(width: tile.size.width, height: tile.size.height)
                        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
                        .shadow(color: .black.opacity(0.12), radius: 6, y: 2)
                }
            }
            Text(tile.label).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
        }
        .environment(\.widgetGallery, true)
    }

    func testRenderGallery() throws {
        let dir = ProcessInfo.processInfo.environment["GALLERY_DIR"].map { URL(filePath: $0) }
            ?? FileManager.default.temporaryDirectory.appending(path: "PlannerWidgetGallery")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let now = Date()
        for scheme in [ColorScheme.light, .dark] {
            for kind in WidgetSnapshot.Sample.allCases {
                let all = tiles(kind, now: now)
                let page = VStack(alignment: .leading, spacing: 18) {
                    Text("\(kind.rawValue) · \(scheme == .dark ? "dark" : "light")").font(.system(size: 20, weight: .bold))
                    // Rows: smalls and mediums, larges, then the Lock Screen set.
                    ForEach(Array(self.rows(all.filter { !$0.accessory && $0.size.height < 300 }).enumerated()), id: \.offset) { _, row in
                        HStack(alignment: .top, spacing: 18) { ForEach(row) { self.render($0, scheme: scheme) } }
                    }
                    HStack(alignment: .top, spacing: 18) { ForEach(all.filter { $0.size.height > 300 }) { self.render($0, scheme: scheme) } }
                    HStack(alignment: .top, spacing: 18) { ForEach(all.filter(\.accessory)) { self.render($0, scheme: scheme) } }
                        .padding(14)
                        .background(LinearGradient(colors: [Color(red: 0.15, green: 0.2, blue: 0.35), Color(red: 0.3, green: 0.15, blue: 0.3)], startPoint: .leading, endPoint: .trailing), in: RoundedRectangle(cornerRadius: 18))
                }
                .padding(24)
                .frame(width: 1180, alignment: .leading)
                .background(scheme == .dark ? Color(white: 0.04) : Color(red: 0.9, green: 0.92, blue: 0.95))
                .environment(\.colorScheme, scheme)

                let renderer = ImageRenderer(content: page)
                renderer.scale = 2
                let image = try XCTUnwrap(renderer.nsImage)
                let rep = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(image.tiffRepresentation)))
                let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                try png.write(to: dir.appending(path: "gallery-\(kind.rawValue)-\(scheme == .dark ? "dark" : "light").png"))
            }
        }
    }

    // MARK: Data

    func testSnapshotDueTodayAndProgress() {
        let now = Date()
        let s = WidgetSnapshot.sample(.busy, now: now)
        XCTAssertEqual(s.now(at: now)?.id, "b1")
        XCTAssertEqual(s.nextToday(at: now)?.id, "b2")
        XCTAssertTrue(s.dueToday(at: now).first?.overdue ?? false, "overdue first")
        XCTAssertGreaterThanOrEqual(s.plannedToday(at: now), s.doneToday)
        XCTAssertEqual(s.followUpsDue(at: now).map(\.id), ["w1", "w2"])
    }

    func testLinksRoundTrip() {
        for link in [PlannerLink.today, .calendar, .tasks, .inbox, .projects, .task("abc"), .add, .event, .voice, .connect(server: "https://p.example.ts.net:8443", token: "a+b/c=")] {
            XCTAssertEqual(PlannerLink(link.url), link, link.url.absoluteString)
        }
        XCTAssertNil(PlannerLink(URL(string: "planner://connect?server=javascript:alert(1)&token=x")!))
        XCTAssertNil(PlannerLink(URL(string: "https://today")!))
    }

    func testCredentialsAreCopiedToEveryPlaceMissingThem() {
        var store: [String: String] = ["appGroup": "tok"]
        let slots = ["shared", "app", "appGroup"].map { name in
            SharedCredentials.Slot(name: name, read: { store[name] }, write: { store[name] = $0; return true })
        }
        XCTAssertEqual(SharedCredentials.resolve(slots), "tok")
        XCTAssertEqual(store, ["shared": "tok", "app": "tok", "appGroup": "tok"])

        // The shared Keychain wins over a stale copy, and the stale one is replaced.
        store = ["shared": "new", "appGroup": "old"]
        XCTAssertEqual(SharedCredentials.resolve(slots), "new")
        XCTAssertEqual(store["appGroup"], "new")

        store = [:]
        XCTAssertNil(SharedCredentials.resolve(slots))
    }
}
