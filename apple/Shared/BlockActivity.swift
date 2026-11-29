#if os(iOS)
import ActivityKit
import Foundation

/// The Live Activity for the task block you're in (or about to start): on the Lock Screen and
/// in the Dynamic Island, with Done and +15 min.
struct BlockActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var title: String
        var startAt: Date
        var endAt: Date
        /// "Step 2 of 5: tape the trim"
        var step: String?
        var done: Bool
    }

    var blockID: String
    var projectName: String?
    /// A ProjectColor raw value.
    var color: String?
}
#endif
