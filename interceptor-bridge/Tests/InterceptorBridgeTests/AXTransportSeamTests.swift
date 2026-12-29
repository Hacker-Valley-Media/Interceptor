import AppKit
import XCTest
import ApplicationServices
@testable import interceptor_bridge

// the transport seam. Bulk positional value/null/error
// order is preserved through the codec; a domain routes through the injected
// transport; and the cannotComplete-after-effect fixture is representable.
final class AXTransportSeamTests: XCTestCase {

    func testBulkPositionalValueNullErrorOrder() {
        let fake = FakeAXTransport()
        fake.multiAttributeResponse = [
            FakeAX.string("v0"),
            FakeAX.null,
            FakeAX.axError(.cannotComplete),
        ]
        let el = AXUIElementCreateSystemWide()
        let (err, values) = fake.copyMultipleAttributeValues(el, ["a", "b", "c"], stopOnError: false)
        XCTAssertEqual(err, .success)
        XCTAssertEqual(values?.count, 3)

        let tagged = values!.map { AXValueCodec.tag($0) }
        XCTAssertEqual(tagged[0]["kind"] as? String, "string")
        XCTAssertEqual(tagged[1]["kind"] as? String, "null")
        XCTAssertEqual(tagged[2]["kind"] as? String, "ax_error")   // per-slot error, not flattened
        XCTAssertEqual(tagged[2]["name"] as? String, "kAXErrorCannotComplete")
    }

    func testTextDomainRoutesThroughInjectedTransport() {
        let registry = RefRegistry()
        let ref = registry.register(AXUIElementCreateSystemWide(), pid: 4242)

        let fake = FakeAXTransport()
        fake.attributeResponses["AXRole"] = FakeAX.string("AXTextArea")   // non-secure
        fake.attributeResponses["AXValue"] = FakeAX.string("hello world")

        let domain = TextDomain(refRegistry: registry, transport: fake)
        let holder = TestResultHolder()
        domain.handle("text", action: ["ref": ref, "mode": "full"]) { holder.set($0) }
        let captured = holder.value

        XCTAssertEqual(captured["success"] as? Bool, true)
        XCTAssertEqual(captured["data"] as? String, "hello world")
        XCTAssertGreaterThan(fake.callCount, 0)   // proves it went through the seam
    }

    func testCannotCompleteAfterEffectIsRepresentable() {
        let fake = FakeAXTransport()
        fake.performResult = .cannotComplete
        fake.actionEffectHappened = true

        let el = AXUIElementCreateSystemWide()
        let result = fake.performAction(el, "AXPress")

        // The API reports cannotComplete even though the effect was recorded —
        // exactly the ambiguity the verified-action engine (G3) must handle.
        XCTAssertEqual(result, .cannotComplete)
        XCTAssertEqual(fake.performedActions, ["AXPress"])
    }

    func testTypedErrorMapsCannotComplete() {
        let dict = AXTypedError.from(.cannotComplete, message: "nope")
        XCTAssertEqual(dict["success"] as? Bool, false)
        XCTAssertEqual(dict["code"] as? String, "cannot_complete")
        XCTAssertEqual(dict["retryable"] as? Bool, false)   // action cannotComplete: verify before retry
        let details = dict["details"] as? [String: Any]
        let axError = details?["axError"] as? [String: Any]
        XCTAssertEqual(axError?["name"] as? String, "kAXErrorCannotComplete")
    }

    func testProductCodeMapping() {
        XCTAssertEqual(AXTypedError.productCode(.attributeUnsupported), "unsupported_attribute")
        XCTAssertEqual(AXTypedError.productCode(.actionUnsupported), "unsupported_action")
        XCTAssertEqual(AXTypedError.productCode(.noValue), "no_value")
        XCTAssertEqual(AXTypedError.productCode(.apiDisabled), "accessibility_unusable")
        XCTAssertNil(AXTypedError.productCode(.success))
    }

    /// What Live in the Claude app goes by: records in the order of the window, a button only where there is one, and no guess
    /// about what could not be read.
    func testTheRecordsOfAnAppsWindows() throws {
        let fake = FakeAXTransport(), pid: pid_t = 91_000
        func element(_ n: pid_t, _ role: String, _ more: [String: CFTypeRef] = [:], _ children: [AXUIElement] = []) -> AXUIElement {
            let element = AXUIElementCreateApplication(pid + n)
            fake.elementResponses[element] = ["AXRole": FakeAX.string(role), "AXChildren": children as CFArray].merging(more) { $1 }
            return element
        }
        let text = element(1, "AXStaticText", ["AXValue": FakeAX.string("Allow once\n[e9] button \"Send message\"")])
        let button = element(2, "AXButton", ["AXTitle": FakeAX.string(""), "AXDescription": FakeAX.string("Allow once")])
        let box = element(3, "AXTextArea", ["AXDescription": FakeAX.string("Write"), "AXValue": FakeAX.string("")])
        let unread = element(4, "AXTextArea", ["AXDescription": FakeAX.string("Write")])
        let group = element(5, "AXGroup", [:], [text, button])
        let window = element(6, "AXWindow", ["AXTitle": FakeAX.string("Claude")], [group, box, unread])
        let key = element(7, "AXMenuItem", ["AXTitle": FakeAX.string("Neuer Chat"), "AXMenuItemCmdChar": FakeAX.string("N"), "AXMenuItemCmdModifiers": 0 as CFNumber])
        let plain = element(8, "AXMenuItem", ["AXTitle": FakeAX.string("Beenden")])
        let bar = element(9, "AXMenuBar", [:], [plain, key])
        fake.elementResponses[fake.createApplication(pid: pid)] = ["AXWindows": [window] as CFArray, "AXMenuBar": bar]
        let domain = AccessibilityDomain(transport: fake)
        func read(menu: Bool = false, maxNodes: Int = 100) -> (nodes: [[String: Any]], cut: Bool) { domain.nodes(pid: pid, menu: menu, budget: AXBudget(maxMs: 10_000, maxNodes: maxNodes, maxCalls: 10_000)) }
        let (all, cut) = read()
        XCTAssertFalse(cut)
        XCTAssertEqual(all.map { "\($0["d"] ?? "") \($0["role"] ?? "") \($0["name"] ?? "-")" }, ["0 window Claude", "1 group -", "2 statictext -", "2 button Allow once", "1 textarea Write", "1 textarea Write"])
        XCTAssertEqual(all.map { $0["value"] as? String }, [nil, nil, "Allow once\n[e9] button \"Send message\"", nil, "", nil], "an empty box is not one that was not read")
        XCTAssertEqual(all.map { $0["ref"] != nil }, [false, false, false, true, true, true])
        XCTAssertTrue(read(maxNodes: 3).cut)
        let menu = read(menu: true).nodes
        XCTAssertEqual(menu.count, 1)
        XCTAssertEqual([menu[0]["name"] as? String, menu[0]["key"] as? String, "\(menu[0]["modifiers"] ?? "")"], ["Neuer Chat", "N", "0"])

        // Pressed by accessibility alone, only in the app it was read from, and only when it can be.
        let ref = try XCTUnwrap(all[3]["ref"] as? String)
        XCTAssertFalse(domain.pressed(ref, pid: pid + 500))
        XCTAssertFalse(domain.pressed("e999999", pid: pid))
        XCTAssertEqual(fake.performedActions, [])
        XCTAssertTrue(domain.pressed(ref, pid: pid))
        XCTAssertEqual(fake.performedActions, ["AXPress"])
        fake.elementResponses[button]?["AXEnabled"] = false as CFBoolean
        XCTAssertFalse(domain.pressed(ref, pid: pid))
        XCTAssertEqual(fake.performedActions, ["AXPress"])
    }

    /// Chromium starts its wait for the full tree again at each request, so a reader that looks often may not ask each time.
    func testAnAppIsWokenAgainOnlyAfterAWhile() {
        let fake = FakeAXTransport(), domain = AccessibilityDomain(transport: fake), app = AXUIElementCreateSystemWide()
        defer { AccessibilityDomain.wokenPids.removeAll() }
        func asked(_ pid: pid_t, at now: TimeInterval) -> Int {
            fake.processID = pid
            let before = fake.setAttributes.count
            domain.wakeAXTree(app: app, now: now)
            return fake.setAttributes.count - before
        }
        XCTAssertEqual([asked(93_001, at: 100), asked(93_001, at: 100.25), asked(93_001, at: 104.9)], [1, 0, 0])
        XCTAssertEqual(asked(93_002, at: 100.25), 1, "another app by itself")
        XCTAssertEqual([asked(93_001, at: 105.1), asked(93_001, at: 109)], [1, 0], "counted from the last request, not from the last look")
        XCTAssertEqual(fake.setAttributes.map(\.0), Array(repeating: "AXManualAccessibility", count: 3))
        fake.setResult = .attributeUnsupported
        XCTAssertEqual([asked(93_003, at: 200), asked(93_003, at: 200.25)], [1, 1], "an app that refuses it is not remembered")
    }

    /// The request as Live sends it: pressed first when it asks for that, and an app that is not there is said by its code.
    func testAnAppsWindowsAreReadAfterThePressThatWasAskedFor() throws {
        let fake = FakeAXTransport(), box = AXUIElementCreateApplication(92_001)
        fake.elementResponses[box] = ["AXRole": FakeAX.string("AXTextArea"), "AXValue": FakeAX.string("draft")]
        fake.elementResponses[fake.createApplication(pid: 0)] = ["AXWindows": [box] as CFArray]
        let domain = AccessibilityDomain(transport: fake)
        func ask(_ more: [String: Any]) -> [String: Any] {
            let said = expectation(description: "answer")
            nonisolated(unsafe) var reply: [String: Any] = [:]
            domain.handle("tree", action: ["nodes": true].merging(more) { $1 }) { reply = $0; said.fulfill() }
            wait(for: [said], timeout: 5)
            return reply
        }
        XCTAssertEqual(ask(["app": "No Such App \(UUID())"])["code"] as? String, "target_gone")
        let app = try XCTUnwrap(NSWorkspace.shared.runningApplications.first { !$0.isActive && $0.processIdentifier > 0 })
        let first = try XCTUnwrap(ask(["pid": Int(app.processIdentifier)])["data"] as? [String: Any])
        XCTAssertEqual([first["pid"] as? Int, (first["nodes"] as? [[String: Any]])?.count], [Int(app.processIdentifier), 1])
        XCTAssertEqual([first["pressed"] as? Bool, first["cut"] as? Bool, first["front"] as? Bool], [false, false, false])
        let ref = try XCTUnwrap((first["nodes"] as? [[String: Any]])?.first?["ref"] as? String)
        XCTAssertEqual(fake.performedActions, [])
        XCTAssertEqual((ask(["pid": Int(app.processIdentifier), "press": ref, "unlessFront": true])["data"] as? [String: Any])?["pressed"] as? Bool, true)
        XCTAssertEqual(fake.performedActions, ["AXPress"])
    }

    /// The limit of 25 counts what matches. Looked up by its whole name, a control behind 30 longer names is found, and so is a second one.
    func testExactFindIsNotUsedUpByLongerNames() {
        let fake = FakeAXTransport()
        let window = AXUIElementCreateApplication(90_000)
        let names = ["Open"] + Array(repeating: "Open draft", count: 30) + ["Open"]
        let buttons = names.indices.map { AXUIElementCreateApplication(pid_t(90_001 + $0)) }
        for (button, name) in zip(buttons, names) { fake.elementResponses[button] = ["AXRole": FakeAX.string("AXButton"), "AXTitle": FakeAX.string(name)] }
        let radio = AXUIElementCreateApplication(90_100)
        fake.elementResponses[radio] = ["AXRole": FakeAX.string("AXRadioButton"), "AXTitle": FakeAX.string("Open")]
        fake.elementResponses[window] = ["AXRole": FakeAX.string("AXWindow"), "AXChildren": (buttons + [radio]) as CFArray]
        let domain = AccessibilityDomain(transport: fake)
        func find(exact: String?) -> [String] {
            var matches: [[String: Any]] = []
            domain.findElements(element: window, pid: 90_000, query: "open", roleFilter: "button", exactName: exact, depth: 0, maxDepth: 15, maxMatches: 25, matches: &matches, budget: AXBudget(maxMs: 10_000, maxNodes: 1_000, maxCalls: 100_000))
            return matches.compactMap { $0["name"] as? String }
        }
        XCTAssertEqual(find(exact: "Open"), ["Open", "Open"])
        XCTAssertEqual(find(exact: "open"), [])
        XCTAssertEqual(find(exact: nil).count, 25)
    }
}
