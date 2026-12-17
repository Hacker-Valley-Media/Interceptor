import ApplicationServices
import XCTest
@testable import interceptor_bridge

final class RefClickFallbackTests: XCTestCase {
    private let window = WindowInfo(id: 42, pid: 4242, bounds: CGRect(x: -100, y: 0, width: 200, height: 100), title: "Owner")
    private let failure = RefClickFallback.nothingClicked(.actionUnsupported)["error"] as? String

    private func perform(_ command: String = "action", pid: pid_t = 4242, width: CGFloat? = 21,
                         error: AXError = .actionUnsupported, action: String = "press", fallback: RefClickFallback) -> [String: Any] {
        let fake = FakeAXTransport()
        fake.processID = pid
        fake.performResult = error
        if let width {
            fake.attributeResponses["AXPosition"] = FakeAX.point(-30, 5)
            fake.attributeResponses["AXSize"] = FakeAX.size(width, 24)
        }
        let ref = RefRegistry.shared.register(AXUIElementCreateSystemWide(), pid: pid)
        let domain: any DomainHandler = command == "action"
            ? AccessibilityDomain(transport: fake, refClick: fallback)
            : InputDomain(transport: fake, refClick: fallback)
        let done = expectation(description: command)
        let holder = TestResultHolder()
        domain.handle(command, action: ["type": "macos_" + command, "ref": ref, "action": action]) {
            holder.set($0)
            done.fulfill()
        }
        wait(for: [done], timeout: 2)
        XCTAssertEqual(fake.performedActions, [action == "press" ? "AXPress" : "AXShowMenu"])
        return holder.value
    }

    func testUncertainOrNonPressActionNeverSendsASecondGesture() {
        let owner = window
        let fallback = RefClickFallback(windowID: { _, _ in 42 }, windows: { [owner] }) { _, _ in
            XCTFail("Unexpected fallback click")
            return true
        }
        for command in ["action", "click"] {
            let result = perform(command, error: .cannotComplete, fallback: fallback)
            XCTAssertEqual(result["success"] as? Bool, false)
            XCTAssertEqual(result["retryable"] as? Bool, false)
            XCTAssertTrue((result["error"] as? String)?.contains("verify") == true)
            XCTAssertEqual(perform(command, error: .invalidUIElement, fallback: fallback)["success"] as? Bool, false)
        }
        XCTAssertEqual(perform(action: "showMenu", fallback: fallback)["success"] as? Bool, false)
    }

    func testFailedActionAndClickDeliverOnceToOwnerBehindCoveringWindow() {
        let owner = window
        let cover = WindowInfo(id: 7, pid: 777, bounds: owner.bounds, title: "Cover")
        for command in ["action", "click"] {
            let clicked = expectation(description: "one addressed click")
            clicked.assertForOverFulfill = true
            let result = perform(command, fallback: RefClickFallback(windowID: { _, _ in 42 }, windows: { [cover, owner] }) {
                XCTAssertEqual($0, owner)
                XCTAssertEqual($1, CGPoint(x: -19.5, y: 17))
                clicked.fulfill()
                return true
            })
            wait(for: [clicked], timeout: 1)
            XCTAssertEqual(result["success"] as? Bool, true)
            XCTAssertEqual(result["data"] as? String, "ok (clicked in the background at -19,17 after the accessibility action failed)")
        }
    }

    func testUnavailableTargetsNeverClickAndDeliveryFailureIsReported() {
        let owner = window
        var fallback = RefClickFallback(windowID: { _, _ in 42 }, windows: { [owner] }) { _, _ in
            XCTFail("An unresolved target must never receive a click")
            return true
        }
        XCTAssertEqual(perform(width: nil, fallback: fallback)["error"] as? String, failure)
        for width: CGFloat in [0, -1, .infinity, .nan] {
            XCTAssertEqual(perform("click", width: width, fallback: fallback)["error"] as? String, failure)
        }
        XCTAssertEqual(perform(pid: 0, fallback: fallback)["error"] as? String, failure)
        XCTAssertEqual(perform(pid: 999, fallback: fallback)["error"] as? String, failure)
        fallback.windowID = { _, _ in nil }
        XCTAssertEqual(perform(fallback: fallback)["error"] as? String, failure)
        fallback.windowID = { _, _ in 43 }
        XCTAssertEqual(perform(fallback: fallback)["error"] as? String, failure)
        fallback.windowID = { _, _ in 42 }
        fallback.click = { _, _ in false }
        let failed = perform(fallback: fallback)
        XCTAssertEqual(failed["success"] as? Bool, false)
        XCTAssertEqual(failed["error"] as? String, failure)
        // Coded as nothing delivered, so the desktop surface cannot call the outcome unknown.
        XCTAssertEqual(failure?.hasPrefix("accessibility action failed (code -25206); nothing was clicked. Read the app again"), true)
        for reply in [failed, perform("click", width: nil, fallback: fallback)] {
            XCTAssertEqual(reply["code"] as? String, "unsupported_target")
            XCTAssertEqual((reply["details"] as? [String: Any])?["delivered"] as? Int, 0)
            XCTAssertEqual((reply["details"] as? [String: Any])?["dispatched"] as? Bool, false)
        }
        let desktop = DesktopAccessibilityResult.normalize(failed, type: "desktop_click")
        XCTAssertEqual(desktop["code"] as? String, "unsupported_target")
    }

    func testActionHasNoGlobalInputPath() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../Sources")
        for file in ["Domains/AccessibilityDomain.swift", "BackgroundInput.swift"] {
            let source = try String(contentsOf: sources.appendingPathComponent(file), encoding: .utf8)
            XCTAssertFalse(source.contains(".cghidEventTap"))
            XCTAssertFalse(source.contains(".combinedSessionState"))
        }
    }
}
