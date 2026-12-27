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

// The scroll before a tap is never trusted: the row is looked up again and must be the only match, uncovered.
test.skipIf(process.platform !== "darwin")("a tap that scrolls first lands on the right row or on nothing", async () => {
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
    var frame = CGRect(x: 0, y: 900, width: 100, height: 40)
    var children: [XCUIElementSnapshot] = []
}
var taps: [String] = []
class XCUIElement {
    enum ElementType: UInt { case application, cell, searchField }
    let name: String; init(_ name: String) { self.name = name }
    let snap = XCUIElementSnapshot()
    var isHittable = false
    func snapshot() throws -> XCUIElementSnapshot { snap }
    func tap() { taps.append(name) }
    func doubleTap() { taps.append(name) }
    func twoFingerTap() { taps.append(name) }
    func swipeUp(velocity: Double) {}; func swipeDown(velocity: Double) {}; func swipeLeft(velocity: Double) {}; func swipeRight(velocity: Double) {}
}
final class XCUIApplication: XCUIElement {
    var allElementsBoundByIndex: [XCUIElement] = []
    func descendants(matching type: ElementType) -> XCUIApplication { type == .cell ? self : XCUIApplication("none") }
    func matching(_ predicate: NSPredicate) -> XCUIApplication { self }
    func matching(identifier: String) -> XCUIApplication { self }
}
func ICApplicationBundleID(_ app: XCUIApplication) -> String? { "A" }
var front = "A"
func ICActiveApplicationBundleID() -> String? { front }
var scroll: () -> NSError? = { nil }
func ICInvokeVoid(_ el: XCUIElement, _ name: String) -> NSError? { scroll() }
enum Runner {
    static func dbl(_ value: Any?, _ fallback: Double) -> Double { value as? Double ?? fallback }
    static func failure(_ message: String) -> NSError { NSError(domain: message, code: 1) }
    ${resolver}
    static func run(_ app: XCUIApplication, _ args: [String: Any]) throws {
        let action = "tap", value = "up"
        switch "element" {
        ${dispatch}
            default: fatalError()
            }
        default: fatalError()
        }
    }
}
func attempt(_ label: String, _ change: @escaping (XCUIApplication, XCUIElement) -> NSError?) {
    let app = XCUIApplication("app"), row = XCUIElement("row"); app.allElementsBoundByIndex = [row]
    front = "A"; taps = []; scroll = { change(app, row) }
    var said = "no error"
    do { try Runner.run(app, ["target": ["type": UInt(1), "label": "Row", "identifier": "id", "bundleId": "A", "rect": ["x": 0.0, "y": 900.0, "width": 100.0, "height": 40.0]]]) }
    catch { said = (error as NSError).domain }
    print("\\(label)|\\(taps.joined(separator: ","))|\\(said)")
}
attempt("scroll works") { _, row in row.isHittable = true; return nil }
attempt("XCTest has no such selector") { _, _ in NSError(domain: "unsupported XCTest selector: scrollToVisible", code: 198) }
attempt("XCTest throws while scrolling") { _, _ in NSError(domain: "exception text", code: 1) }
attempt("scroll returns but nothing moved") { _, _ in nil }
attempt("the cell was recycled for another row") { app, row in row.snap.label = "Other"; row.isHittable = true; return nil }
attempt("the row now lives in a new cell") { app, row in row.snap.label = "Other"; let fresh = XCUIElement("fresh"); fresh.isHittable = true; app.allElementsBoundByIndex = [row, fresh]; return nil }
attempt("two rows match after the scroll") { app, row in row.isHittable = true; let twin = XCUIElement("twin"); twin.isHittable = true; twin.snap.frame.origin.y = 90; app.allElementsBoundByIndex = [row, twin]; return nil }
attempt("another app came forward") { _, row in row.isHittable = true; front = "B"; return nil }
`
  const result = Bun.spawnSync(["xcrun", "swift", "-"], { stdin: Buffer.from(script), timeout: 60_000 })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const moved = "the screen moved; re-read ios tree before tapping"
  expect(result.stdout.toString().trim().split("\n").map(line => line.split("|"))).toEqual([
    ["scroll works", "row", "no error"],
    ["XCTest has no such selector", "", "unsupported XCTest selector: scrollToVisible"],
    ["XCTest throws while scrolling", "", "exception text"],
    ["scroll returns but nothing moved", "", moved],
    ["the cell was recycled for another row", "", moved],
    ["the row now lives in a new cell", "fresh", "no error"],
    ["two rows match after the scroll", "", moved],
    ["another app came forward", "", moved],
  ])
}, 65_000)
