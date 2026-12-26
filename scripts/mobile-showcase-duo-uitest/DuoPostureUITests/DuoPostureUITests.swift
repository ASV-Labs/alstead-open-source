import XCTest
import UIKit

final class DuoPostureUITests: XCTestCase {
  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  private func orientationName(_ orientation: UIDeviceOrientation) -> String {
    switch orientation {
    case .portrait: return "portrait"
    case .portraitUpsideDown: return "portraitUpsideDown"
    case .landscapeLeft: return "landscapeLeft"
    case .landscapeRight: return "landscapeRight"
    case .faceUp: return "faceUp"
    case .faceDown: return "faceDown"
    default: return "unknown(\(orientation.rawValue))"
    }
  }

  private func frameDict(_ rect: CGRect) -> [String: Any] {
    [
      "x": Double(rect.origin.x),
      "y": Double(rect.origin.y),
      "width": Double(rect.size.width),
      "height": Double(rect.size.height),
    ]
  }

  private func httpRequest(url: URL, method: String = "GET", body: [String: Any]? = nil) throws -> [String: Any] {
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.timeoutInterval = 180
    if let body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let semaphore = DispatchSemaphore(value: 0)
    var responseData: Data?
    var responseError: Error?
    URLSession.shared.dataTask(with: request) { data, _, error in
      responseData = data
      responseError = error
      semaphore.signal()
    }.resume()
    semaphore.wait()
    if let responseError {
      throw responseError
    }
    guard let responseData else {
      return [:]
    }
    return (try JSONSerialization.jsonObject(with: responseData) as? [String: Any]) ?? [:]
  }

  @MainActor
  func testDrivePosturesAndInspectLayout() throws {
    let env = ProcessInfo.processInfo.environment
    guard let coordUrlString = env["DUO_COORD_URL"], let baseUrl = URL(string: coordUrlString) else {
      XCTFail("DUO_COORD_URL environment variable is required")
      return
    }
    let targetBundleId = env["DUO_TARGET_BUNDLE_ID"] ?? "com.asaltyvet.alstead"
    let app = XCUIApplication(bundleIdentifier: targetBundleId)

    let stepUrl = baseUrl.appendingPathComponent("step")
    let reportUrl = baseUrl.appendingPathComponent("report")

    while true {
      let command = try httpRequest(url: stepUrl)
      let op = command["op"] as? String ?? "done"
      if op == "done" {
        break
      }

      var payload: [String: Any] = ["op": op]
      switch op {
      case "activate":
        app.activate()
        Thread.sleep(forTimeInterval: 0.5)
        let window = app.windows.firstMatch
        _ = window.waitForExistence(timeout: 15)
        payload["frame"] = frameDict(window.frame)
        payload["hingeSupported"] = XCUIDevice.shared.hinge != nil
        payload["hingeAngle"] = Double(XCUIDevice.shared.hinge?.angle ?? -1)
        payload["deviceOrientation"] = orientationName(XCUIDevice.shared.orientation)

      case "setPosture":
        let angle = command["angle"] as? Double ?? Double.pi
        let targetOrientation = command["orientation"] as? String ?? "portrait"
        let checkFrame = command["checkFrame"] as? Bool ?? false
        if let hinge = XCUIDevice.shared.hinge {
          hinge.angle = CGFloat(angle)
        }
        Thread.sleep(forTimeInterval: 0.4)
        XCUIDevice.shared.orientation = targetOrientation == "landscapeLeft" ? .landscapeLeft : .portrait
        Thread.sleep(forTimeInterval: 1.0)
        // Re-assert target orientation if the display transition reset it, except when folded (angle < 0.2)
        // where cover screen must remain portrait (P3-9).
        if angle >= 0.2 {
          let desired: UIDeviceOrientation = targetOrientation == "landscapeLeft" ? .landscapeLeft : .portrait
          if XCUIDevice.shared.orientation != desired {
            XCUIDevice.shared.orientation = desired
            Thread.sleep(forTimeInterval: 0.8)
          }
        }
        payload["posture"] = command["posture"] as? String ?? ""
        payload["hingeSupported"] = XCUIDevice.shared.hinge != nil
        payload["hingeAngle"] = Double(XCUIDevice.shared.hinge?.angle ?? -1)
        payload["deviceOrientation"] = orientationName(XCUIDevice.shared.orientation)
        if checkFrame {
          let window = app.windows.firstMatch
          _ = window.waitForExistence(timeout: 10)
          payload["frame"] = frameDict(window.frame)
        }

      case "inspect":
        let inspectAx = command["inspectAx"] as? Bool ?? false
        payload["posture"] = command["posture"] as? String ?? ""
        payload["scene"] = command["scene"] as? String ?? ""
        payload["hingeAngle"] = Double(XCUIDevice.shared.hinge?.angle ?? -1)
        payload["deviceOrientation"] = orientationName(XCUIDevice.shared.orientation)
        if inspectAx {
          let window = app.windows.firstMatch
          payload["frame"] = frameDict(window.frame)
          let tabletopRoot = app.otherElements["tabletop-split-layout"]
          if tabletopRoot.exists {
            payload["tabletop"] = [
              "root": frameDict(tabletopRoot.frame),
              "upper": frameDict(app.otherElements["tabletop-upper-pane"].frame),
              "hinge": frameDict(app.otherElements["tabletop-hinge-band"].frame),
              "lower": frameDict(app.otherElements["tabletop-lower-deck"].frame),
            ]
          }
          let readyId = "showcase-ready-\(command["scene"] as? String ?? "")"
          payload["readyElementExists"] = app.otherElements[readyId].exists
        }

      case "tapAllow":
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 2) {
          allow.tap()
          payload["tapped"] = true
        } else {
          payload["tapped"] = false
        }

      default:
        payload["error"] = "Unknown op: \(op)"
      }

      _ = try httpRequest(url: reportUrl, method: "POST", body: payload)
    }
  }
}
