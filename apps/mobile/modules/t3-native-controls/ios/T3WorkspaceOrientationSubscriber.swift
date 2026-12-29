import ExpoModulesCore
import UIKit

/// Keep ordinary phones portrait-only while allowing a hinge-backed scene to rotate.
public final class T3WorkspaceOrientationSubscriber: ExpoAppDelegateSubscriber {
  private static let hingeWindows = NSHashTable<UIWindow>.weakObjects()

  static func setHingeOrientationsAllowed(_ allowed: Bool, in window: UIWindow) {
    let currentlyAllowed = hingeWindows.contains(window)
    guard currentlyAllowed != allowed else { return }
    if allowed {
      hingeWindows.add(window)
    } else {
      hingeWindows.remove(window)
    }
    window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  static func allowHingeOrientations(in window: UIWindow) {
    setHingeOrientationsAllowed(true, in: window)
  }

  public func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
    if UIDevice.current.userInterfaceIdiom == .pad {
      // Keep iPad orientation policy, including portrait-only showcase captures.
      let orientations = Bundle.main.object(forInfoDictionaryKey: "UISupportedInterfaceOrientations~ipad") as? [String] ?? []
      return orientations == ["UIInterfaceOrientationPortrait"] ? .portrait : .all
    }
    return window.map { Self.hingeWindows.contains($0) } == true ? .allButUpsideDown : .portrait
  }
}
