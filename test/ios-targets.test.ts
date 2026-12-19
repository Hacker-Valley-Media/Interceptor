import { expect, test } from "bun:test"

// Run the production resolver and all three tap branches against snapshots without a device.
test.skipIf(process.platform !== "darwin")("taps accept nested twins but never choose among named or anonymous rows by position", async () => {
  const source = await Bun.file("ios/InterceptorRunner/Sources/NativeAutomation.swift").text()
  const dispatch = source.slice(source.indexOf('        case "element":'), source.indexOf('            case "pinch":'))
  const resolver = source.slice(source.indexOf("    private static func resolve("), source.lastIndexOf("\n}"))
  const script = `
import Foundation
import CoreGraphics
typealias XCUIGestureVelocity = Double
final class XCUIElementSnapshot {
    var elementType: XCUIElement.ElementType = .cell
    var label = "Row", identifier = "id", isEnabled = true
    var frame = CGRect(x: 0, y: 0, width: 100, height: 40)
    var children: [XCUIElementSnapshot] = []
}
class XCUIElement {
    enum ElementType: UInt { case application, cell, searchField }
    let snap = XCUIElementSnapshot()
    var isHittable = true
    var actions: [String] = []
    func snapshot() throws -> XCUIElementSnapshot { snap }
    func tap() { actions.append("tap") }
    func doubleTap() { actions.append("double-tap") }
    func twoFingerTap() { actions.append("two-finger-tap") }
    func swipeUp(velocity: Double) { actions.append("swipe") }
    func swipeDown(velocity: Double) { fatalError() }
    func swipeLeft(velocity: Double) { fatalError() }
    func swipeRight(velocity: Double) { fatalError() }
}
final class XCUIApplication: XCUIElement {
    var allElementsBoundByIndex: [XCUIElement] = []
    func descendants(matching type: ElementType) -> XCUIApplication { type == .cell ? self : XCUIApplication() }
    func matching(_ predicate: NSPredicate) -> XCUIApplication { self }
    func matching(identifier: String) -> XCUIApplication { self }
}
func ICApplicationBundleID(_ app: XCUIApplication) -> String? { "A" }
func ICActiveApplicationBundleID() -> String? { "A" }
func ICInvokeVoid(_ el: XCUIElement, _ name: String) -> NSError? { el.actions.append(name); el.isHittable = true; return nil }
enum Runner {
    static func dbl(_ value: Any?, _ fallback: Double) -> Double { value as? Double ?? fallback }
    static func failure(_ message: String) -> NSError { NSError(domain: message, code: 1) }
    ${resolver}
    static func run(_ action: String, _ app: XCUIApplication, _ args: [String: Any]) throws {
        let value = "up"
        switch "element" {
        ${dispatch}
            default: fatalError()
            }
        default: fatalError()
        }
    }
}
let app = XCUIApplication(), outer = XCUIElement(), inner = XCUIElement(), other = XCUIElement()
other.snap.frame.origin.y = 90
outer.snap.children = [inner.snap]
for (label, id) in [("Row", "id"), ("", "")] {
    for row in [outer, inner, other] { row.snap.label = label; row.snap.identifier = id }
    let args: [String: Any] = ["target": ["type": UInt(1), "label": label, "identifier": id, "bundleId": "A",
        "rect": ["x": 0.0, "y": 0.0, "width": 100.0, "height": 40.0]]]
    for action in ["tap", "double-tap", "two-finger-tap", "swipe"] {
        for rows in [[outer], [outer, inner], [outer, other], [outer, inner, other], [other]] {
            app.allElementsBoundByIndex = rows
            do { try Runner.run(action, app, args) }
            catch { print((error as NSError).domain.contains("ambiguous") ? "ambiguous" : "unexpected") }
            print(rows.flatMap { $0.actions }.joined(separator: ","))
            for row in rows { row.actions.removeAll() }
        }
        if !label.isEmpty {
            app.allElementsBoundByIndex = [outer]
            outer.isHittable = false
            do { try Runner.run(action, app, args) }
            catch { print((error as NSError).domain.contains("not hittable") ? "blocked" : "unexpected") }
            print(outer.actions.joined(separator: ","))
            outer.actions.removeAll()
            outer.isHittable = true
        }
    }
}
`
  const result = Bun.spawnSync(["xcrun", "swift", "-"], { stdin: Buffer.from(script), timeout: 30000 })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const expected = [true, false].flatMap(named => ["tap", "double-tap", "two-finger-tap", "swipe"].map(a => {
    const separate = a === "swipe" ? a : "ambiguous\n"
    const offscreen = !named ? "" : a === "tap" || a === "double-tap" ? `scrollToVisible,${a}\n` : "blocked\n\n"
    return `${a}\n${a}\n${separate}\nambiguous\n\n${named ? a : "ambiguous\n"}\n${offscreen}`
  }))
  expect(result.stdout.toString()).toBe(expected.join(""))
}, 35000)
