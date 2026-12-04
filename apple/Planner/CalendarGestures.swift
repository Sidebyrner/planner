import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Where a press-and-hold drag is, in the view it's attached to and in a named space.
struct HoldDrag {
    enum Phase { case began, changed, ended, cancelled }
    var phase: Phase
    var startLocal: CGPoint
    var local: CGPoint
    var startInSpace: CGPoint
    var inSpace: CGPoint
    var translation: CGSize { CGSize(width: inSpace.x - startInSpace.x, height: inSpace.y - startInSpace.y) }
}

/// The day timeline's zoom: how tall an hour is, relative to normal, and keeping the time under
/// the fingers in place while it changes.
enum ZoomMath {
    static let range: ClosedRange<Double> = 0.5...2.5

    static func clamp(_ zoom: Double) -> Double { min(max(zoom, range.lowerBound), range.upperBound) }

    /// The scroll offset that keeps the content under `anchor` (a y position on screen) at the
    /// same place when the content's height is multiplied by `ratio`, kept within the content.
    static func offset(old: CGFloat, anchor: CGFloat, ratio: CGFloat, contentHeight: CGFloat, viewport: CGFloat) -> CGFloat {
        let y = (old + anchor) * ratio - anchor
        return min(max(y, 0), max(contentHeight - viewport, 0))
    }
}

extension View {
    /// Press and hold, then drag. On iOS 18 and later this is a UIKit long press, which gives the
    /// touch straight back to the scroll view if the finger moves before the hold is recognised,
    /// so a scroll can start anywhere, on an event or not. Elsewhere it's `fallback`.
    @ViewBuilder
    func holdToDrag<G: Gesture>(
        _ fallback: G, space: String, minimumDuration: Double = 0.35, highPriority: Bool = false,
        action: @escaping (HoldDrag) -> Void
    ) -> some View {
        #if os(iOS)
        if #available(iOS 18.0, *) {
            gesture(HoldToDrag(minimumDuration: minimumDuration, space: space, action: action))
        } else if highPriority {
            highPriorityGesture(fallback)
        } else {
            gesture(fallback)
        }
        #else
        if highPriority { highPriorityGesture(fallback) } else { gesture(fallback) }
        #endif
    }
}

#if os(iOS)
@available(iOS 18.0, *)
struct HoldToDrag: UIGestureRecognizerRepresentable {
    var minimumDuration: Double
    var space: String
    var action: (HoldDrag) -> Void

    final class Coordinator {
        var startLocal: CGPoint = .zero
        var startInSpace: CGPoint = .zero
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let hold = UILongPressGestureRecognizer()
        hold.minimumPressDuration = minimumDuration
        hold.allowableMovement = 10
        return hold
    }

    func updateUIGestureRecognizer(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        recognizer.minimumPressDuration = minimumDuration
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        let local = context.converter.localLocation
        let inSpace = context.converter.location(in: .named(space))
        let c = context.coordinator
        let phase: HoldDrag.Phase
        switch recognizer.state {
        case .began:
            c.startLocal = local
            c.startInSpace = inSpace
            phase = .began
        case .changed: phase = .changed
        case .ended: phase = .ended
        case .cancelled, .failed: phase = .cancelled
        default: return
        }
        action(HoldDrag(phase: phase, startLocal: c.startLocal, local: local, startInSpace: c.startInSpace, inSpace: inSpace))
    }
}

/// A sideways flick for the next or previous day. It only starts for mostly sideways movement and
/// runs alongside the timeline's scrolling, so it never blocks a scroll.
@available(iOS 18.0, *)
struct DaySwipe: UIGestureRecognizerRepresentable {
    /// +1 for the next day (flick left), -1 for the previous.
    var onSwipe: (Int) -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer else { return true }
            let v = pan.velocity(in: pan.view)
            return abs(v.x) > 2 * abs(v.y)
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        guard recognizer.state == .ended else { return }
        let dx = context.converter.localTranslation?.x ?? 0
        let vx = context.converter.localVelocity?.x ?? 0
        guard abs(dx) > 60 || abs(vx) > 600 else { return }
        onSwipe((dx + vx * 0.1) < 0 ? 1 : -1)
    }
}

/// Two-finger pinch, reported as the change in scale since the last report and where the fingers
/// are. Runs alongside scrolling.
@available(iOS 18.0, *)
struct Pinch: UIGestureRecognizerRepresentable {
    var onChange: (_ scale: CGFloat, _ location: CGPoint) -> Void
    var onEnd: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPinchGestureRecognizer {
        let pinch = UIPinchGestureRecognizer()
        pinch.delegate = context.coordinator
        return pinch
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPinchGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed:
            let scale = recognizer.scale
            recognizer.scale = 1
            onChange(scale, context.converter.localLocation)
        case .ended, .cancelled, .failed:
            onEnd()
        default: break
        }
    }
}
#endif

extension View {
    /// Flick sideways for the next (+1) or previous (-1) day, without getting in the way of
    /// scrolling the timeline.
    @ViewBuilder
    func daySwipe(_ onSwipe: @escaping (Int) -> Void) -> some View {
        #if os(iOS)
        if #available(iOS 18.0, *) {
            gesture(DaySwipe(onSwipe: onSwipe))
        } else {
            // Only quick flicks, so a slow long-press drag of a block never changes the day.
            simultaneousGesture(
                DragGesture(minimumDistance: 40).onEnded { value in
                    let dx = value.predictedEndTranslation.width
                    guard abs(dx) > 220, abs(value.translation.width) > 2 * abs(value.translation.height) else { return }
                    onSwipe(dx < 0 ? 1 : -1)
                }
            )
        }
        #else
        self
        #endif
    }
}

/// Pinch the timeline to change how tall an hour is. `live` holds the zoom while pinching (so
/// it isn't saved on every frame) and `commit` saves it at the end. On iOS 18 the time under
/// the fingers stays put; on the Mac the trackpad pinch zooms.
struct PinchZoom: ViewModifier {
    let hourAtNormal: CGFloat
    let saved: Double
    @Binding var live: Double?
    let commit: (Double) -> Void

    func body(content: Content) -> some View {
        #if os(iOS)
        if #available(iOS 18.0, *) {
            content.modifier(AnchoredPinch(hourAtNormal: hourAtNormal, saved: saved, live: $live, commit: commit))
        } else {
            content
        }
        #else
        content.gesture(
            MagnifyGesture()
                .onChanged { value in live = ZoomMath.clamp(saved * value.magnification) }
                .onEnded { _ in
                    if let zoom = live { commit(zoom) }
                    live = nil
                }
        )
        #endif
    }
}

#if os(iOS)
@available(iOS 18.0, *)
private struct AnchoredPinch: ViewModifier {
    let hourAtNormal: CGFloat
    let saved: Double
    @Binding var live: Double?
    let commit: (Double) -> Void
    @State private var position = ScrollPosition(idType: Int.self)
    @State private var offset: CGFloat = 0
    @State private var viewport: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .onScrollGeometryChange(for: CGPoint.self) { CGPoint(x: $0.containerSize.height, y: $0.contentOffset.y) } action: { _, value in
                viewport = value.x
                offset = value.y
            }
            .gesture(Pinch(onChange: { scale, location in
                let old = live ?? saved
                let new = ZoomMath.clamp(old * Double(scale))
                guard abs(new - old) > 0.001 else { return }
                let y = ZoomMath.offset(
                    old: offset, anchor: location.y, ratio: CGFloat(new / old),
                    contentHeight: hourAtNormal * CGFloat(new) * 24, viewport: viewport
                )
                live = new
                offset = y
                position.scrollTo(y: y)
            }, onEnd: {
                if let zoom = live { commit(zoom) }
                live = nil
            }))
    }
}
#endif
