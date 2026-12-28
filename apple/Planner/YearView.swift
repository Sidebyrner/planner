#if os(macOS)
import PlannerKit
import SwiftUI

/// Your year: the wall, one month, one week, or what's waiting for later, with the week you've
/// picked beside it.
struct YearView: View {
    enum Mode: String, CaseIterable, Identifiable {
        case year, month, week, later
        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    @Environment(AppModel.self) private var model
    @Environment(\.undoManager) private var undo
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("year.mode") private var mode = Mode.year
    @State private var cursor = YearCursor()
    @State private var brush: PaceLevel?
    /// The year asked for, when it isn't the one Planner would pick.
    @State private var chosen: Int?

    private var year: Int { chosen ?? Self.usualYear(now: Date(), active: model.state?.year?.year) }

    /// The plan under way, else the year ahead once it's autumn. The same rule as the server's.
    static func usualYear(now: Date, active: Int?) -> Int {
        if let active { return active }
        let c = Calendar.current.dateComponents([.year, .month], from: now)
        return (c.year ?? 0) + ((c.month ?? 1) >= 10 ? 1 : 0)
    }

    /// Next year joins the choice in autumn, while this year's plan is still running.
    static func years(now: Date, active: Int?) -> [Int] {
        Array(Set([usualYear(now: now, active: active), usualYear(now: now, active: nil)])).sorted()
    }

    var body: some View {
        Group {
            if let state = model.state, !state.hasYear {
                ContentUnavailableView("Your server can’t plan a year yet", systemImage: "map", description: Text("Update your Planner server, then sync."))
            } else if let plan = model.year.plan, plan.year == year {
                YearPageContent(plan: plan, mode: mode, cursor: $cursor, brush: $brush)
            } else if model.year.offline || model.year.message != nil {
                ContentUnavailableView {
                    Label("Can’t open your year right now", systemImage: "wifi.slash")
                } description: {
                    Text(model.year.message ?? "Planner can’t reach your server. Your plan is safe there.")
                } actions: {
                    Button("Try Again") { Task { await open() } }
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.pageBackground)
        .navigationTitle("Your \(String(year))")
        .toolbar {
            ToolbarItem(placement: .principal) {
                Picker("Show", selection: $mode) {
                    ForEach(Mode.allCases) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
            }
            let years = Self.years(now: Date(), active: model.state?.year?.year)
            if years.count > 1 {
                ToolbarItem {
                    Picker("Year", selection: Binding(get: { year }, set: { chosen = $0 })) {
                        ForEach(years, id: \.self) { Text(String($0)).tag($0) }
                    }
                }
            }
        }
        .task(id: year) {
            await open()
            // Start at this week, or at the first one of a year that hasn't begun.
            if let plan = model.year.plan { cursor.select(area: 0, week: plan.weekIndex(of: plan.today) ?? 0) }
        }
        .onChange(of: scenePhase) { _, phase in
            // Answers given in Claude meanwhile.
            if phase == .active { Task { await open() } }
        }
        // Undo and redo go to what they changed.
        .onChange(of: model.year.touched) { _, touched in
            guard let touched, let plan = model.year.plan else { return }
            let area = plan.areas.firstIndex { $0.id == touched.areaId } ?? cursor.area
            // Already there after painting; leave which end is which, for the next shift-arrow.
            if area != cursor.area || touched.weeks != cursor.weeks { cursor = YearCursor(area: area, week: touched.weeks.upperBound, anchor: touched.weeks.lowerBound) }
        }
    }

    private func open() async {
        await model.year.open(year, timeZone: model.state.flatMap { TimeZone(identifier: $0.settings.timezone) } ?? .current)
    }
}

/// The page once there's a plan (or a draft of one) to show.
struct YearPageContent: View {
    @Environment(AppModel.self) private var model
    @Environment(\.undoManager) private var undo
    let plan: YearPlan
    let mode: YearView.Mode
    @Binding var cursor: YearCursor
    @Binding var brush: PaceLevel?

    static let panel: CGFloat = 250
    static let padding: CGFloat = 20

    var body: some View {
        GeometryReader { geo in
            // Side by side when there's room for the wall to stay readable.
            let beside = geo.size.width >= 820
            let inner = max(320, geo.size.width - Self.padding * 2)
            let main = beside ? inner - Self.panel - Self.padding : inner
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    YearHeader(plan: plan)
                    let layout = beside ? AnyLayout(HStackLayout(alignment: .top, spacing: Self.padding)) : AnyLayout(VStackLayout(alignment: .leading, spacing: Self.padding))
                    layout {
                        VStack(alignment: .leading, spacing: 14) {
                            content(width: main)
                            // Underneath, so it never moves the weeks being painted.
                            if model.year.waiting > 0 && model.year.offline {
                                Label("Saved on this Mac. I’ll check it against your hours when you’re back online.", systemImage: "externaldrive").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .frame(width: main, alignment: .topLeading)
                        YearWeekPanel(plan: plan, week: cursor.week, areaId: plan.areas.indices.contains(cursor.area) ? plan.areas[cursor.area].id : nil) { cursor.select(week: $0) }
                            .frame(width: beside ? Self.panel : main)
                    }
                }
                .padding(Self.padding)
            }
        }
    }

    @ViewBuilder
    private func content(width: CGFloat) -> some View {
        switch mode {
        case .year:
            YearWall(plan: plan, width: max(420, width), unchecked: model.year.unchecked, cursor: $cursor, brush: $brush) { area, weeks, level in
                model.year.paint(area, weeks, level, undo: undo)
            } onShowSlots: { model.year.setShowSlots($0) }
        case .month: YearMonth(plan: plan, cursor: $cursor)
        case .week: YearWeekDays(plan: plan, week: cursor.week)
        case .later: YearLater(plan: plan)
        }
    }
}

/// The plan in a few words, and the way back into the conversation when there's more to answer.
struct YearHeader: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var noClaude = false
    let plan: YearPlan

    /// Opens a new chat in Claude with the first line typed. Nothing is sent until you send it.
    static func claude(_ year: Int, started: Bool) -> URL {
        var link = URLComponents(string: "claude://claude.ai/new")!
        link.queryItems = [URLQueryItem(name: "q", value: started ? "Let’s carry on planning my \(year) in Planner." : "Help me plan my \(year) in Planner.")]
        return link.url!
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let message = model.year.message {
                HStack(alignment: .firstTextBaseline) {
                    Label(message, systemImage: "info.circle").font(.callout).fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Dismiss") { model.year.message = nil }.buttonStyle(.link)
                }
            }
            if !plan.started {
                invite(
                    title: "Let’s sketch your \(String(plan.year)).",
                    text: "This is a rough draft from your calendar and projects. Change it here, or answer one easy question at a time with Claude. The first part takes about 15 minutes.",
                    button: "Plan with Claude"
                )
            } else if plan.next != nil {
                invite(title: nil, text: plan.welcomeBack ?? plan.summary, button: "Carry On with Claude")
            } else {
                Text(plan.summary).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func invite(title: String?, text: String, button: String) -> some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                if let title { Text(title).font(.title2.weight(.semibold)) }
                Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if noClaude { Text("I couldn’t open Claude. Open it yourself and say “plan my year”.").font(.callout) }
            }
            Spacer(minLength: 0)
            Button(button) {
                openURL(Self.claude(plan.year, started: plan.started)) { accepted in noClaude = !accepted }
            }
            .controlSize(.large)
        }
        .padding(14)
        .cardSurface(cornerRadius: 12)
    }
}
#endif
