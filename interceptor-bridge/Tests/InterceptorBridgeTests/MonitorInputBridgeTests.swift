import XCTest
import AppKit
@testable import interceptor_bridge

// MonitorInputBridge unit tests. These exercise the pure helpers
// (key-combo string formation, modifier-string formation). The full NSEvent
// global-monitor path requires Accessibility TCC and a live screen; that's
// covered by the live integration script, not here.

/// Things in a row, each inside the next one, by their roles.
private final class Nested: FakeAXTransport, @unchecked Sendable {
    let roles: [String]
    init(_ roles: [String]) { self.roles = roles }
    override func copyElementAtPosition(_ application: AXUIElement, x: Float, y: Float) -> (AXError, AXUIElement?) { (.success, AXUIElementCreateApplication(200)) }
    override func copyAttributeValue(_ element: AXUIElement, _ attribute: String) -> (AXError, CFTypeRef?) {
        var pid: pid_t = 0; AXUIElementGetPid(element, &pid)
        let at = Int(pid) - 200
        switch attribute {
        case kAXRoleAttribute: return (.success, FakeAX.string(roles[at]))
        case kAXParentAttribute where at + 1 < roles.count: return (.success, AXUIElementCreateApplication(pid + 1))
        default: return (.noValue, nil)
        }
    }
}

/// A window with a drawing that has no name, and a button with a picture in it. Each element is told by a made-up process number.
private final class SmallWindow: FakeAXTransport, @unchecked Sendable {
    static let window: pid_t = 101, drawing: pid_t = 102, button: pid_t = 103, icon: pid_t = 104
    let under: pid_t
    init(under: pid_t) { self.under = under }

    override func copyElementAtPosition(_ application: AXUIElement, x: Float, y: Float) -> (AXError, AXUIElement?) { (.success, AXUIElementCreateApplication(under)) }
    override func copyActionNames(_ element: AXUIElement) -> (AXError, [String]?) { (.success, number(element) == Self.button ? ["AXPress"] : []) }
    override func copyAttributeValue(_ element: AXUIElement, _ attribute: String) -> (AXError, CFTypeRef?) {
        let it = number(element)
        let value: CFTypeRef? = switch attribute {
        case kAXRoleAttribute: FakeAX.string([Self.window: "AXWindow", Self.drawing: "AXGroup", Self.button: "AXButton", Self.icon: "AXImage"][it] ?? "")
        case kAXTitleAttribute: it == Self.button ? FakeAX.string("Save") : it == Self.window ? FakeAX.string("Report") : nil
        case kAXParentAttribute: it == Self.icon ? AXUIElementCreateApplication(Self.button) : it == Self.window ? nil : AXUIElementCreateApplication(Self.window)
        case kAXWindowAttribute: AXUIElementCreateApplication(Self.window)
        case kAXPositionAttribute: FakeAX.point(CGFloat(it), 10)
        case kAXSizeAttribute: it == Self.window ? FakeAX.size(420, 292) : FakeAX.size(90, 70)
        default: nil
        }
        return value.map { (.success, $0) } ?? (.noValue, nil)
    }
    private func number(_ element: AXUIElement) -> pid_t { var pid: pid_t = 0; AXUIElementGetPid(element, &pid); return pid }
}

final class MonitorInputBridgeTests: XCTestCase {
    func testAClickOnSomethingWithoutANameIsMarkedThereAndOneInsideAButtonAtTheButton() {
        func clicked(_ under: pid_t) -> [String: Any] {
            var data: [String: Any] = [:]
            MonitorInputBridge(transport: SmallWindow(under: under)).hitTest(at: .zero, pid: 1, into: &data)
            return data
        }
        XCTAssertEqual(clicked(SmallWindow.drawing)["box"] as? [Int], [102, 10, 90, 70, 101, 10, 420, 292])
        XCTAssertNil(clicked(SmallWindow.drawing)["pn"])
        XCTAssertEqual(clicked(SmallWindow.icon)["box"] as? [Int], [103, 10, 90, 70, 101, 10, 420, 292])
        XCTAssertEqual(clicked(SmallWindow.icon)["pn"] as? String, "Save")
    }

    func testAPressInABrowserSaysWhetherItWasInThePage() {
        func web(_ roles: [String], in app: String = "com.google.Chrome") -> Bool? {
            var data: [String: Any] = ["bundleId": app]
            MonitorInputBridge(transport: Nested(roles)).hitTest(at: .zero, pid: 1, into: &data)
            return data["web"] as? Bool
        }
        let deep = Array(repeating: "AXGroup", count: 30)
        XCTAssertEqual(web(["AXButton"] + deep + ["AXWebArea", "AXScrollArea", "AXWindow"]), true)
        XCTAssertEqual(web(["AXButton", "AXToolbar", "AXGroup", "AXWindow"]), false)
        XCTAssertEqual(web(["AXRadioButton", "AXTabGroup", "AXWindow"], in: "com.apple.Safari"), false)
        // Nobody has asked this browser for the page's controls: a press in the page is one on the scroll area.
        XCTAssertNil(web(["AXScrollArea", "AXGroup", "AXWindow"]))
        // Read in Chrome 154: a row of the list under a field, and Reload, which is a small page of its own in the toolbar.
        XCTAssertNil(web(["AXGroup", "AXGroup", "AXScrollArea", "AXGroup", "AXList", "AXGroup", "AXWindow"]))
        XCTAssertEqual(web(["AXButton", "AXGroup", "AXToolbar", "AXGroup", "AXScrollArea", "AXGroup", "AXToolbar", "AXGroup", "AXWindow"]), false)
        XCTAssertEqual(web(["AXScrollArea", "AXGroup", "AXToolbar", "AXGroup", "AXWindow"]), false)
        // A page can have a toolbar too.
        XCTAssertEqual(web(["AXButton", "AXToolbar", "AXGroup", "AXWebArea", "AXScrollArea", "AXGroup", "AXWindow"]), true)
        XCTAssertNil(web(["AXMenuItem", "AXMenu", "AXWindow"]))
        XCTAssertNil(web(["AXButton"] + deep + deep + ["AXWindow"]))
        XCTAssertNil(web(["AXButton", "AXWindow"], in: "com.apple.TextEdit"))
    }

    func testKeyComboStringWithoutModifiers() {
        let event = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "a",
            charactersIgnoringModifiers: "a",
            isARepeat: false,
            keyCode: 0
        )
        guard let event = event else { return XCTFail("could not synthesize event") }
        XCTAssertEqual(MonitorInputBridge.keyComboString(event), "a")
    }

    func testKeyComboStringWithMeta() {
        let event = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [.command],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "w",
            charactersIgnoringModifiers: "w",
            isARepeat: false,
            keyCode: 13
        )
        guard let event = event else { return XCTFail("could not synthesize event") }
        XCTAssertEqual(MonitorInputBridge.keyComboString(event), "Meta+w")
    }

    func testKeyComboStringWithMultipleModifiers() {
        let event = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [.command, .shift, .option],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "S",
            charactersIgnoringModifiers: "S",
            isARepeat: false,
            keyCode: 1
        )
        guard let event = event else { return XCTFail("could not synthesize event") }
        XCTAssertEqual(MonitorInputBridge.keyComboString(event), "Meta+Alt+Shift+S")
    }

    func testModifierStringFormation() {
        XCTAssertEqual(MonitorInputBridge.modifierString([]), "")
        XCTAssertEqual(MonitorInputBridge.modifierString([.command]), "Meta")
        XCTAssertEqual(MonitorInputBridge.modifierString([.command, .shift]), "Meta+Shift")
        XCTAssertEqual(MonitorInputBridge.modifierString([.control, .option, .shift]), "Control+Alt+Shift")
        XCTAssertEqual(MonitorInputBridge.modifierString([.capsLock, .function]), "CapsLock+Fn")
    }
}
