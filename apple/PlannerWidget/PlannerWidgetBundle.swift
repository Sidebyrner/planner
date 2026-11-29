import SwiftUI
import WidgetKit

@main
struct PlannerWidgetBundle: WidgetBundle {
    var body: some Widget {
        UpNextWidget()
        TodayWidget()
        TasksWidget()
        InboxWidget()
        ProgressWidget()
        FreeTimeWidget()
        QuickAddWidget()
        #if os(iOS)
        BlockLiveActivity()
        if #available(iOS 18.0, *) {
            QuickAddControl()
            DoneWithBlockControl()
        }
        #endif
    }
}
