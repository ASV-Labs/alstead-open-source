import ExpoModulesCore
import UIKit

/// Reports geometry in the observing view's coordinate space, including system
/// reservations that safe-area rectangles cannot represent, such as the fold.
final class T3LayoutMetricsView: ExpoView {
  let onMetricsChange = EventDispatcher()
  private var lastMetrics: NSDictionary?
  private var hasHinge: Bool? = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (view: T3LayoutMetricsView, _: UITraitCollection) in
      view.publishMetrics()
    }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      hasHinge = nil
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self else { return }
        // Record hinge capability even if delivered before attachment to a window;
        // didMoveToWindow() will publish once attached.
        let hasHinge = self.hasHinge == true || update.hinge != nil
        guard self.hasHinge != hasHinge else { return }
        self.hasHinge = hasHinge
        if self.window != nil {
          self.publishMetrics()
        }
      })
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (view: T3LayoutMetricsView, _: UITraitCollection) in
        view.publishMetrics()
      }
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastMetrics = nil
    assumeNoHingeIfSilent()
    publishMetrics()
  }

  /// UIKit only sends hinge updates on devices that have a hinge. Without this,
  /// an ordinary iPhone never publishes and the navigator never attaches.
  private func assumeNoHingeIfSilent() {
    guard window != nil, hasHinge == nil else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
      guard let self, self.window != nil, self.hasHinge == nil else { return }
      self.hasHinge = false
      self.publishMetrics()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publishMetrics()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publishMetrics()
  }

  private struct RegionSnapshot {
    var verticalBarEdge = "none"
    var posture = "flat"
    var regions: [[String: Any]] = []
    var sawFoldInWindow = false
  }

  private func collectRegionSnapshot() -> RegionSnapshot {
    var snapshot = RegionSnapshot()
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      snapshot.verticalBarEdge = resolvedVerticalBarEdge()
      #if canImport(UIKit, _version: 9127.2)
      let divisionRegions = reservedRegions(kind: .division, options: .includeInactive)
      #else
      let divisionRegions = reservedRegions(kind: .division)
      #endif
      for region in divisionRegions {
        appendDivisionRegion(region, to: &snapshot)
      }
      for region in reservedRegions(kind: .occlusion) where region.isActive {
        let frame = region.frame.intersection(bounds)
        guard !frame.isNull, !frame.isEmpty else { continue }
        snapshot.regions.append([
          "kind": "occlusion",
          "x": frame.minX, "y": frame.minY,
          "width": frame.width, "height": frame.height,
        ])
      }
    }
    #endif
    return snapshot
  }

  #if canImport(UIKit, _version: 9127.0.85)
  #if canImport(UIKit, _version: 9127.2)
  @available(iOS 27.1, *)
  private typealias AlsteadReservedRegion = UIView.ReservedRegion
  #else
  @available(iOS 27.1, *)
  private typealias AlsteadReservedRegion = UIReservedRegion
  #endif

  @available(iOS 27.1, *)
  private func resolvedVerticalBarEdge() -> String {
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    switch traitCollection.verticalBarEdge {
    case .leading: return rtl ? "right" : "left"
    case .trailing: return rtl ? "left" : "right"
    default: return "none"
    }
  }

  @available(iOS 27.1, *)
  private func appendDivisionRegion(_ region: AlsteadReservedRegion, to snapshot: inout RegionSnapshot) {
    let frame = region.frame.intersection(bounds)
    guard !frame.isNull else { return }
    let isVerticalSpan = frame.height >= bounds.height / 2
    let isHorizontalSpan = frame.width >= bounds.width / 2
    guard isVerticalSpan || isHorizontalSpan || !frame.isEmpty else { return }
    snapshot.sawFoldInWindow = true
    if region.isActive {
      if isHorizontalSpan {
        snapshot.posture = "tabletop"
      } else if isVerticalSpan {
        snapshot.posture = "book"
      }
    }
    // Inactive division reports the physical crease while fully unfolded flat.
    snapshot.regions.append([
      "kind": region.isActive ? "division" : "crease",
      "x": frame.minX, "y": frame.minY,
      "width": frame.width, "height": frame.height,
    ])
  }
  #endif

  private func publishMetrics() {
    guard let window, bounds.width > 0, bounds.height > 0, let hasHinge else { return }
    let snapshot = collectRegionSnapshot()
    let foldInWindow =
      snapshot.sawFoldInWindow || (hasHinge && traitCollection.horizontalSizeClass == .regular)
    // Only the root window-sized observer drives the window's orientation mask so
    // split columns and local tabletop/terminal observers never race over it (Fable N-1).
    let isRootWindowObserver =
      abs(bounds.width - window.bounds.width) < 1 &&
      abs(bounds.height - window.bounds.height) < 1
    if isRootWindowObserver {
      T3WorkspaceOrientationSubscriber.setHingeOrientationsAllowed(foldInWindow, in: window)
    }
    let metrics: [String: Any] = [
      "width": bounds.width, "height": bounds.height,
      "hasHinge": hasHinge,
      "foldInWindow": foldInWindow,
      "posture": snapshot.posture,
      "horizontalSizeClass": traitCollection.horizontalSizeClass == .regular ? "regular" : "compact",
      "verticalBarEdge": snapshot.verticalBarEdge,
      "safeArea": [
        "top": safeAreaInsets.top, "bottom": safeAreaInsets.bottom,
        "left": safeAreaInsets.left, "right": safeAreaInsets.right,
      ],
      "reservedRegions": snapshot.regions,
    ]
    let next = metrics as NSDictionary
    guard lastMetrics?.isEqual(next) != true else { return }
    lastMetrics = next
    onMetricsChange(metrics)
  }
}
