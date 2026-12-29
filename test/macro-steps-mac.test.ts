// Steps from the Mac's recorder. The first events are what TextEdit really gave on macOS 27 for: click in the text, type
// "Hi Bob", Return, "ok", open the Edit menu and leave it, Command+S.
import { describe, expect, test } from "bun:test"
import { parseMacosCommand } from "../cli/commands/macos"
import { refByName, isMacName } from "../cli/lib/mac-name"
import { inputOf } from "../cli/macro/macro-file"
import { browserSteps, type RecEvent } from "../cli/macro/steps"
import { macSteps, mergeSteps } from "../cli/macro/steps-mac"
import { planProblems } from "../shared/plan-safety"

const TE = { app: "TextEdit", bundleId: "com.apple.TextEdit", tr: true }
let clock = 0, seq = 0
const at = (event: string, more: Record<string, unknown> = {}, gap = 500): RecEvent => ({ event, sid: "m1", s: ++seq, t: (clock += gap), ...more })
const key = (kc: string, gap = 40): RecEvent => at("key", { ...TE, kc }, gap)
const typed = (s: string): RecEvent[] => [...s].map(c => key(c))
const argv = (events: RecEvent[]): string[][] => macSteps(events).map(s => s.argv)

describe("steps from a Mac app", () => {
  test("typing, Return, a menu that was left again and a shortcut, as TextEdit reports them", () => {
    const events = [
      at("mon_start"), at("click", { ...TE, r: "AXTextArea", x: 529, y: 313 }), ...typed("Hi "), at("input", { r: "AXTextArea", v: "Hello\nHi " }, 1), ...typed("Bob"), at("input", { r: "AXTextArea", v: "Hello\nHi Bob" }, 60),
      key("\r", 300), at("input", { r: "AXTextArea", v: "Hello\nHi Bob\n" }, 100), ...typed("ok"), at("focus", { r: "AXTextArea" }), at("ax_create", { r: "AXGroup" }),
      at("click", { ...TE, r: "AXMenuBarItem", n: "Edit" }), at("menu_open", { r: "AXMenu" }), key("\u001b", 900), at("menu_close", { r: "AXMenu" }), key("Meta+s"), at("menu_select", { r: "AXMenuItem", n: "Save" }, 12),
    ]
    const steps = macSteps(events)
    expect(steps.map(s => s.argv)).toEqual([
      ["macos", "open", "TextEdit"], ["macos", "type", "Hi Bob", "--app", "TextEdit"], ["macos", "keys", "Return", "--app", "TextEdit"], ["macos", "type", "ok", "--app", "TextEdit"],
      ["macos", "keys", "Escape", "--app", "TextEdit"], ["macos", "keys", "Meta+s", "--app", "TextEdit"],
    ])
    expect(steps.map(s => s.label)).toEqual(["Open TextEdit", "Type Hi Bob", "Press Return", "Type ok", "Press Escape", "Press Command+S"])
  })

  test("a click in a page that nobody listens to is a flagged step, never silence; the background of any other app is still nothing", () => {
    const CH = { app: "Google Chrome for Testing", bundleId: "com.google.chrome.for.testing", tr: true, r: "AXScrollArea", box: [120, 90, 1100, 820, 120, 90, 1100, 820] }
    const steps = macSteps([at("click", CH), ...[..."Deli"].map(c => at("key", { ...CH, kc: c }, 40)), at("rclick", { ...CH, r: "AXWebArea" }), at("click", { ...CH, r: "AXWindow" })])
    expect(steps.map(s => s.label)).toEqual(["Open Google Chrome for Testing", "Click something without a name in Google Chrome for Testing", "Type Deli", "Right-click something without a name in Google Chrome for Testing"])
    expect(steps[1]).toMatchObject({ argv: [], todo: expect.stringContaining("was not recorded by itself") })
    for (const bundleId of ["com.apple.Safari", "org.mozilla.firefox", "com.brave.Browser"]) expect(macSteps([at("click", { ...CH, app: "B", bundleId })])).toHaveLength(2)
    expect(argv([at("click", { ...TE, r: "AXScrollArea" }), at("click", { app: "Finder", bundleId: "com.apple.finder", r: "AXScrollArea" })])).toEqual([["macos", "open", "TextEdit"], ["macos", "open", "Finder"]])
  })

  test("a click the page heard itself is one step, also when the button was held down for a while", () => {
    const CH = { app: "Google Chrome", bundleId: "com.google.Chrome", tr: true, r: "AXScrollArea" }
    const press = at("click", CH), up = at("mouseup", CH, 1500)
    const page = [{ event: "click", sid: "p", s: 1, t: up.t! + 5, tr: true, r: "button", n: "Meals", q: "button:Meals", tid: 7, doc: "d" }] as RecEvent[]
    expect(mergeSteps(browserSteps(page), page, [press, up], { bundleId: "com.google.Chrome" }).map(s => s.label)).toEqual(["Choose Meals"])
    // The same, in a second tab that the page's recorder does not hear.
    const other = at("click", CH, 5000)
    expect(mergeSteps(browserSteps(page), page, [press, up, other, at("mouseup", CH, 60)], { bundleId: "com.google.Chrome" }).filter(s => s.todo)).toHaveLength(1)
  })

  // One press that the page heard stands for one press of the Mac's. Times are in milliseconds.
  describe("a click in the browser's bar right after one in the page", () => {
    const B = "com.google.Chrome", CH = { app: "Google Chrome", bundleId: B, tr: true }
    const press = (t: number, r: string, n = "", more: Record<string, unknown> = {}): RecEvent[] => [{ event: "click", t, r, n, ...CH, ...more }, { event: "mouseup", t: t + 60, ...CH }]
    const heard = (t: number, n: string, event = "click", more: Record<string, unknown> = {}): RecEvent => ({ event, sid: "p", s: t, t, r: "button", n, q: `button:${n}`, tr: true, tid: 7, doc: "d", ...more })
    const list = (page: RecEvent[], mac: RecEvent[]): string[] => mergeSteps(browserSteps(page), page, mac, { bundleId: B }).map(s => s.label.replace("Choose ", "")).filter(l => l !== "Open Google Chrome")
    const page = [heard(1062, "Approve invoice")]

    test("is a step of its own, however the Mac names the page's button, and whichever came first", () => {
      for (const gap of [0, 150, 300]) for (const inPage of [press(1000, "AXWebArea"), press(1000, "AXScrollArea", "Invoices")])
        expect(list(page, [...inPage, ...press(1070 + gap, "AXButton", "New Tab")])).toEqual(["Approve invoice", "New Tab"])
      expect(list([heard(1362, "Approve invoice")], [...press(1000, "AXButton", "New Tab"), ...press(1300, "AXWebArea")])).toEqual(["New Tab", "Approve invoice"])
      // With a value the page reports in between.
      expect(list([heard(1200, "Notes", "input", { r: "textbox", q: "textbox:Notes", v: "x" }), heard(1362, "Approve invoice")], [...press(1000, "AXButton", "New Tab"), ...press(1300, "AXWebArea")])).toEqual(["New Tab", "Type x in Notes", "Approve invoice"])
      // An icon is named by the button it lies in.
      expect(list(page, [...press(1000, "AXWebArea"), ...press(1200, "AXImage", "", { pr: "AXButton", pn: "Reload" })])).toEqual(["Approve invoice", "Reload"])
    })

    test("where the Mac names the page's button it is not certain which press was the page's, and none is written twice", () => {
      for (const n of ["Approve", "Approve invoice"]) for (const at of [700, 1000, 1200]) expect(list(page, [...press(at, "AXButton", "New Tab"), ...press(1000, "AXButton", n)])).toEqual(["Approve invoice"])
      // The bar has a button of the same name.
      expect(list([heard(1062, "Back")], [...press(1000, "AXButton", "Go back"), ...press(1240, "AXButton", "Back")])).toEqual(["Back"])
      // The uncertain one is two presses away.
      expect(list([heard(1362, "One"), heard(1662, "Two")], [...press(1000, "AXButton", "New Tab"), ...press(1300, "AXWebArea"), ...press(1600, "AXButton", "2")])).toEqual(["One", "Two"])
    })

    test("the helper app says of a press whether it was in the page, and then no name matters", () => {
      const web = (is: boolean) => ({ web: is })
      for (const n of ["Back", "Go back", ""]) for (const gap of [0, 150, 300]) {
        expect(list([heard(1062, "Back")], [...press(1000, "AXButton", n, web(true)), ...press(1070 + gap, "AXButton", "Back", web(false))])).toEqual(["Back", "Back"])
        expect(list([heard(1362, "Back")], [...press(1300 - gap, "AXButton", "Back", web(false)), ...press(1300, "AXButton", n, web(true))])).toHaveLength(2)
      }
      // The page heard one of two presses on it.
      expect(list([heard(1062, "Back")], [...press(1000, "AXButton", "Back", web(true)), ...press(1200, "AXButton", "Forward", web(true))])).toEqual(["Back"])
      // One in the bar that has no name is told to the person.
      expect(list(page, [...press(1000, "AXButton", "Approve invoice", web(true)), ...press(1200, "AXGroup", "", web(false))])).toEqual(["Approve invoice", "Click something without a name in Google Chrome"])
      // Next to one of an older helper app, which does not say.
      expect(list(page, [...press(1000, "AXButton", "Approve invoice"), ...press(1200, "AXButton", "New Tab", web(false))])).toEqual(["Approve invoice", "New Tab"])
    })

    test("a choice from a list that the browser shows for a field is what the page then holds, and no press", () => {
      const filled = [heard(1062, "City", "click", { r: "textbox", q: "textbox:City" }), heard(1500, "City", "input", { r: "textbox", q: "textbox:City", v: "Lyon" })]
      // A row is an AXGroup without a name in Chrome 154, of which the helper app does not say where it is.
      for (const [role, name, more] of [["AXGroup", "", {}], ["AXGroup", "", { web: false }], ["AXStaticText", "Lyon", { web: false }]] as const)
        expect(list(filled, [...press(1000, "AXTextField", "City", { web: true }), ...press(1420, role, name, more)])).toEqual(["Type Lyon in City"])
      // A button of the bar is none, also when another tab gets a value right after it.
      for (const [role, name] of [["AXButton", "New Tab"], ["AXButton", "Reload"], ["AXRadioButton", "Orders"], ["AXPopUpButton", "Profile"]])
        expect(list([heard(1062, "Approve invoice"), heard(1380, "City", "input", { r: "textbox", q: "textbox:City", v: "Lyon", tid: 9 })], [...press(1000, "AXWebArea"), ...press(1200, role, name, { web: false })])).toEqual(["Approve invoice", name, "Type Lyon in City"])
      // What was typed before a press in the bar is no answer to it.
      expect(list(filled, [...press(1000, "AXTextField", "City", { web: true }), ...press(1560, "AXButton", "Reload", { web: false })])).toEqual(["Type Lyon in City", "Reload"])
    })

    test("two clicks in the page stay two, also when their reports come close together or one of them late", () => {
      const twice = [...press(1000, "AXButton", "Add item"), ...press(1200, "AXButton", "Add item")]
      for (const [a, b] of [[1062, 1262], [1300, 1310], [1062, 1390], [1400, 1410]]) expect(list([heard(a, "Add"), heard(b, "Add")], twice)).toHaveLength(2)
      const other = [...press(1000, "AXButton", "First one"), ...press(1200, "AXButton", "Second one")]
      expect(list([heard(1300, "First"), heard(1310, "Second")], other)).toEqual(["First", "Second"])
    })

    test("one click stays one, and so does a double click and one with the right button", () => {
      for (const n of ["Approve invoice", "Approve", ""]) expect(list(page, press(1000, "AXButton", n))).toEqual(["Approve invoice"])
      const double = [...press(1000, "AXButton", "Approve"), { ...press(1140, "AXButton", "Approve")[0], event: "dblclick" }, { event: "mouseup", t: 1200 }]
      const once = browserSteps([heard(1062, "Approve invoice"), heard(1202, "Approve invoice"), heard(1203, "Approve invoice", "dblclick")]).map(s => s.label)
      expect(list([heard(1062, "Approve invoice"), heard(1202, "Approve invoice"), heard(1203, "Approve invoice", "dblclick")], double)).toEqual(once)
      expect(list([heard(1062, "Row", "rclick")], [{ ...press(1000, "AXGroup", "Row 1")[0], event: "rclick" }, { event: "mouseup", t: 1060 }])).toEqual(browserSteps([heard(1062, "Row", "rclick")]).map(s => s.label.replace("Choose ", "")))
    })

    test("a press without a name, and one on something the page names in another way, is no step of its own", () => {
      expect(list(page, [...press(1000, "AXButton", "Approve invoice"), ...press(1200, "AXGroup")])).toEqual(["Approve invoice"])
      // The list the browser opens over the page: the page tells what was chosen.
      const country = [heard(1062, "Country", "click", { r: "combobox", q: "combobox:Country" }), heard(1300, "Country", "change", { r: "combobox", q: "combobox:Country", v: "Germany" })]
      expect(list(country, [...press(1000, "AXPopUpButton", "Country"), ...press(1240, "AXMenuItem", "Germany")])).toEqual(browserSteps(country).map(s => s.label.replace("Choose ", "")))
    })
  })

  test("a menu choice made with the mouse is the menu and the item", () => {
    expect(argv([at("click", { ...TE, r: "AXMenuBarItem", n: "Format" }), at("menu_open", { r: "AXMenu" }), at("click", { ...TE, r: "AXMenuItem", n: "Wrap to Page" }), at("menu_select", { r: "AXMenuItem", n: "Wrap to Page" }, 5)]).at(-1)).toEqual(["macos", "menu", "Format", "Wrap to Page", "--app", "TextEdit"])
  })

  test("a menu item clicked with the mouse is one step, also in a menu inside a menu", () => {
    const item = (mp: string[] | undefined, n: string): RecEvent[] => [at("click", { ...TE, r: "AXMenuBarItem", n: "Format" }), at("menu_open", { r: "AXMenu" }), at("click", { ...TE, r: "AXMenuItem", n, ...(mp ? { mp } : {}) }), at("menu_select", { r: "AXMenuItem", n }, 5)]
    expect(argv(item(["Format", "Font", "Bold"], "Bold")).slice(1)).toEqual([["macos", "menu", "Format", "Font", "Bold", "--app", "TextEdit"]])
    expect(argv(item(undefined, "Wrap to Page")).slice(1)).toEqual([["macos", "menu", "Format", "Wrap to Page", "--app", "TextEdit"]])
    expect(macSteps([at("click", { ...TE, r: "AXMenuItem", n: "Copy Link" })])[1].todo).toContain("a menu that has no name")
  })

  test("an icon inside a button is the button", () => {
    expect(argv([at("click", { ...TE, r: "AXImage", pr: "AXButton", pn: "Share" })])[1]).toEqual(["macos", "click", "AXButton:Share", "--app", "TextEdit"])
  })

  test("a named field says its whole value, a correction is not a step, and a button that sends asks first", () => {
    const steps = macSteps([at("click", { ...TE, r: "AXTextField", n: "To" }), ...typed("Bobb"), key("\u007f"), at("input", { r: "AXTextField", n: "To", v: "Bob" }), at("click", { ...TE, r: "AXButton", n: "Send" })])
    expect(steps.slice(1).map(s => [s.argv.slice(1, 4), s.label, !!s.asks])).toEqual([[["type", "AXTextField:To", "Bob"], "Type Bob in To", false], [["click", "AXButton:Send", "--app"], "Send", true]])
  })

  // A field reports its value a little after the key, and its last report can come when the person is already elsewhere.
  describe("the last letter of a field", () => {
    const D = { app: "Desk", bundleId: "com.example.desk", tr: true }
    const k = (t: number, kc: string): RecEvent => ({ event: "key", t, kc, ...D }), says = (t: number, n: string, v: string): RecEvent => ({ event: "input", t, r: "AXTextField", n, v })
    const go = (t: number, n: string, event = "click"): RecEvent => ({ event, t, r: "AXTextField", n, ...(event === "click" ? D : {}) }), press = (t: number, n = "Next"): RecEvent => ({ event: "click", t, r: "AXButton", n, ...D })
    const types = (...events: RecEvent[]): string[] => macSteps(events).filter(s => s.argv[1] === "type").map(s => s.argv.slice(2, -2).join(" = "))
    const F = "AXTextField:First", S = "AXTextField:Second"

    test("counts when it comes after the click that left the field, and after the app was left", () => {
      expect(types(go(0, "First"), k(10, "a"), says(20, "First", "a"), k(30, "b"), press(40), says(61, "First", "ab"))).toEqual([F + " = ab"])
      expect(types(go(0, "First"), k(10, "a"), k(30, "b"), says(37, "First", "a"), { event: "click", t: 40, r: "AXMenuBar", ...D }, { event: "frontmost", t: 50, app: "TextEdit" }, says(61, "First", "ab"), says(180, "First", "ab"))).toEqual([F + " = ab"])
      // Nothing was reported before the person went on: where they had clicked says which field it is.
      expect(types(go(0, "First"), k(10, "a"), k(30, "b"), press(40), says(61, "First", "ab"))).toEqual([F + " = ab"])
    })

    test("goes to the field it names, also while the next one is being typed into", () => {
      const both = [F + " = ab", S + " = xy"]
      expect(types(go(0, "First"), k(10, "a"), says(20, "First", "a"), k(30, "b"), go(40, "Second"), k(50, "x"), says(55, "Second", "x"), says(60, "First", "ab"), k(70, "y"), says(80, "Second", "xy"))).toEqual(both)
      expect(types(go(0, "First"), k(10, "a"), k(30, "b"), go(40, "Second"), k(50, "x"), says(55, "First", "ab"), k(70, "y"), says(80, "Second", "xy"), says(90, "First", "ab"))).toEqual(both)
      // Gone on with the Tab key, with and without a word from the app about where that led.
      for (const focus of [[go(42, "Second", "focus")], []]) expect(types(go(0, "First"), k(10, "a"), says(20, "First", "a"), k(30, "b"), k(40, "\t"), ...focus, k(50, "x"), says(60, "First", "ab"), says(66, "First", "ab"), k(70, "y"), says(80, "Second", "xy"))).toEqual(both)
    })

    test("what is typed into the same field again stays its own", () => {
      expect(types(go(0, "First"), k(10, "a"), says(20, "First", "a"), k(30, "\r"), k(40, "b"), says(50, "First", "ab"))).toEqual([F + " = a", F + " = ab"])
      expect(types(k(10, "a"), says(20, "First", "a"), press(30), go(40, "First"), k(50, "b"), says(60, "First", "a b"))).toEqual([F + " = a", F + " = a b"])
    })

    test("a field that changes what is typed keeps its own word", () => {
      const pin = [...[..."1234"].flatMap((c, i) => [k(100 * i, c), says(100 * i + 5, "Code", "1234".slice(0, i + 1))]), k(400, "5"), says(405, "Code", "1234"), press(450), says(470, "Code", "1234")]
      expect(types(...pin)).toEqual(["AXTextField:Code = 1234"])
      expect(types(k(1, "7"), says(5, "Price", "7"), press(60), says(90, "Price", "$7.00"))).toEqual(["AXTextField:Price = 7"])
      expect(types(k(1, "a"), says(5, "First", "a"), press(60), says(80, "Second", "ab"))).toEqual([F + " = a"])
      // Longer than a report takes: something else has changed the field.
      expect(types(k(1, "a"), says(5, "First", "a"), k(30, "b"), press(60), says(1700, "First", "ab"))).toEqual(["ab"])
    })

    test("letters that were there before, and one that was taken back", () => {
      expect(types(k(10, "o"), k(20, "k"), says(25, "First", "Well, o"), press(40), says(50, "First", "Well, ok"))).toEqual([F + " = Well, ok"])
      expect(types(k(10, "o"), says(15, "First", "o"), k(20, "k"), k(30, "k"), k(35, "\u007f"), press(40), says(50, "First", "ok"))).toEqual([F + " = ok"])
    })
  })

  test("nothing typed into a password field is written, by its value or by its keys", () => {
    const steps = macSteps([at("focus", { r: "AXTextField", sr: "AXSecureTextField" }), ...typed("Zx9-canary-41"), at("input", { r: "AXTextField", sr: "AXSecureTextField", n: "Password", v: "***SECURE***" }), key("\r"), at("focus", { r: "AXButton", n: "OK" }), at("click", { ...TE, r: "AXButton", n: "OK" })])
    expect(JSON.stringify(steps)).not.toContain("canary")
    expect(JSON.stringify(steps)).not.toMatch(/"Z"|"x"/)
    const late = macSteps([at("click", { ...TE, r: "AXButton", n: "Sign in" }), ...typed("Zx9-canary-41"), at("input", { r: "AXTextField", n: "Password", v: "***SECURE***" }, 80)])
    expect(JSON.stringify(late)).not.toContain("canary")
    expect(steps.filter(s => s.masked)).toHaveLength(1)
    expect(steps.at(-1)!.argv).toEqual(["macos", "click", "AXButton:OK", "--app", "TextEdit"])
  })

  test("a hidden field that the page's own recorder reported still hides the keys that come after it", () => {
    const page = (e: RecEvent): boolean => e.event === "focus"
    const steps = macSteps([at("click", { ...TE, r: "AXButton", n: "Sign in" }), at("focus", { r: "AXTextField", sr: "AXSecureTextField" }), ...typed("Zx9-canary-41")], page)
    expect(steps.map(s => s.label)).toEqual(["Open TextEdit", "Sign in"])
  })

  test("a control with a comma in its name is a name and not a place", () => {
    expect(parseMacosCommand(["macos", "click", "AXButton:Save, Close", "--app", "TextEdit"])).toMatchObject({ type: "macos_click", ref: "AXButton:Save, Close", app: "TextEdit" })
    expect(parseMacosCommand(["macos", "click", "10,20"])).toMatchObject({ coords: "10,20" })
  })

  test("a click on something without a name is flagged; one on the window's background is nothing", () => {
    const steps = macSteps([at("click", { ...TE, r: "AXImage", x: 5, y: 6 }), at("click", { ...TE, r: "AXWindow", n: "doc.txt" })])
    expect(steps.slice(1)).toHaveLength(1)
    expect(steps[1]).toMatchObject({ argv: [], todo: expect.stringContaining("only a place on the screen") })
  })

  test("typed text can be an input", () => {
    expect(inputOf(["macos", "type", "AXTextField:To", "Bob", "--app", "Mail"])).toEqual({ input: { id: "to", label: "To", value: "Bob" }, argv: ["macos", "type", "AXTextField:To", "{{to}}", "--app", "Mail"] })
    expect(inputOf(["macos", "type", "Hi Bob", "--app", "TextEdit"])).toEqual({ input: { id: "text", label: "Text", value: "Hi Bob" }, argv: ["macos", "type", "{{text}}", "--app", "TextEdit"] })
  })

  test("a trailing context stays a routing option when choosing the typed value", () => {
    for (const target of [[], ["AXTextField:To"]]) {
      const argv = ["macos", "--json", "type", ...target, "Bob", "--app", "Mail", "--context", "main"]
      const made = inputOf(argv)
      expect(made?.input.value).toBe("Bob")
      expect(made?.argv).toEqual(argv.with(argv.indexOf("Bob"), target.length ? "{{to}}" : "{{text}}"))
    }
    expect(inputOf(["macos", "type", "--", "--context"])?.input.value).toBe("--context")
    expect(inputOf(["macos", "type", "--secret", "fixture", "--context", "main"])).toBeUndefined()
  })
})

describe("one list from two recorders", () => {
  const CH = { app: "Google Chrome", bundleId: "com.google.Chrome", tr: true }
  test("what was done in the page is not written twice, and what was done elsewhere is in its place", () => {
    clock = 2_000_000
    const web = (event: string, more: Record<string, unknown>, gap = 1000): RecEvent => ({ event, sid: "b1", doc: "d", s: ++seq, t: (clock += gap), tr: true, ...more })
    const page: RecEvent[] = [], mac: RecEvent[] = []
    page.push(web("mon_start", { url: "https://a.example/" }))
    page.push(web("click", { r: "button", n: "Meals", q: "button:Meals" })); mac.push({ event: "click", sid: "m", s: 1, t: clock + 3, ...CH, r: "AXButton", n: "Meals" })
    mac.push({ event: "click", sid: "m", s: 2, t: (clock += 2000), ...TE, r: "AXButton", n: "Bold" })
    page.push(web("input", { r: "textbox", n: "Notes", q: "textbox:Notes", v: "x" })); mac.push({ event: "key", sid: "m", s: 3, t: clock - 8, ...CH, kc: "x" }); mac.push({ event: "input", sid: "m", s: 4, t: clock + 90, r: "AXTextArea", n: "Notes", v: "x" })
    const steps = mergeSteps(browserSteps(page), page, mac, { bundleId: "com.google.Chrome" })
    expect(steps.map(s => s.argv.slice(0, 3))).toEqual([["click", "button:Meals"], ["macos", "open", "TextEdit"], ["macos", "click", "AXButton:Bold"], ["type", "textbox:Notes", "x"]])
  })

  test("what was done in the browser outside its page, such as in its address bar, is kept", () => {
    const page = [{ event: "mon_start", t: 1, url: "https://a.example/" }, { event: "click", t: 1000, r: "button", n: "A", q: "button:A", tr: true }] as RecEvent[]
    const mac = [{ event: "click", t: 1002, ...CH, r: "AXButton", n: "A" }, { event: "click", t: 9000, ...CH, r: "AXButton", n: "Bookmark this tab" }] as RecEvent[]
    expect(mergeSteps(browserSteps(page), page, mac, { bundleId: "com.google.Chrome" }).map(s => s.argv.at(-1) === "Google Chrome" ? s.argv[1] : s.argv[1])).toEqual(["button:A", "open", "click"])
  })
})

describe("a Mac step that is not safe to replay", () => {
  const problems = (line: string): string[] => planProblems(line, "macro").map(p => p.kind)
  test("a place on the screen, a ref, a window's number and a process are refused; names are not", () => {
    expect(problems('interceptor macos click 120,40 --app "TextEdit"')).toEqual(["place"])
    expect(problems("interceptor macos drag 1,2 3,4")).toEqual(["place"])
    expect(problems('interceptor macos click e12 --app "TextEdit"')).toEqual(["ref"])
    expect(problems('interceptor macos type e12 "hello"')).toEqual(["ref"])
    expect(problems('interceptor macos keys "Meta+s" --window 44')).toEqual(["scope"])
    for (const fine of ['macos click "AXButton:Save" --app "TextEdit"', 'macos type "e5" --app "TextEdit"', 'macos type "AXTextField:To" "Bob" --app "Mail"', 'macos keys "Return" --app "Mail"', 'macos menu "File" "Save" --app "Mail"', 'macos open "Mail"', 'macos screenshot --window 4']) expect(problems(`interceptor ${fine}`), fine).toEqual([])
  })
})

describe("finding a control by its role and name when the step runs", () => {
  const app = (...found: Array<{ ref: string; role: string; name: string }>) => async (a: any) => { asked = a; return { id: "x", result: { success: true, data: found } } as any }
  let asked: any
  test("one exact match is used, none or two are refused before anything is sent", async () => {
    const click = { type: "macos_click", ref: "AXButton:Save", app: "TextEdit" }
    expect(await refByName(click, app({ ref: "e4", role: "button", name: "Save As" }, { ref: "e7", role: "button", name: "Save" }, { ref: "e8", role: "radiobutton", name: "Save" }))).toEqual({ ...click, ref: "e7" })
    expect(asked).toEqual({ type: "macos_find", query: "Save", role: "Button", exact: true, app: "TextEdit" })
    expect(refByName(click, app({ ref: "e4", role: "button", name: "Don't Save" }))).rejects.toThrow("no control is exactly AXButton:Save in TextEdit; nothing was sent")
    expect(refByName(click, app({ ref: "e4", role: "button", name: "Save" }, { ref: "e5", role: "button", name: "Save" }))).rejects.toThrow("2 controls are AXButton:Save")
  })
  test("only the recorder's own form is a name; other text is typed as it is", async () => {
    const { parseMacosCommand } = await import("../cli/commands/macos")
    expect([isMacName("AXButton:Save"), isMacName("Note: hi"), isMacName("button:Save"), isMacName("e5")]).toEqual([true, false, false, false])
    expect(parseMacosCommand(["macos", "type", "AXTextField:To", "Bob", "--app", "Mail"])).toEqual({ type: "macos_type", ref: "AXTextField:To", text: "Bob", app: "Mail" })
    // A flag may stand before the text here too. As the text itself, with nothing behind it that could be its value, it is typed.
    for (const words of [["--app", "Mail", "AXTextField:To", "Bob"], ["AXTextField:To", "--app", "Mail", "Bob"]]) expect(parseMacosCommand(["macos", "type", ...words])).toEqual({ type: "macos_type", ref: "AXTextField:To", text: "Bob", app: "Mail" })
    expect(parseMacosCommand(["macos", "type", "AXTextField:To", "--app"])).toEqual({ type: "macos_type", ref: "AXTextField:To", text: "--app" })
    for (const words of [["AXTextField:To", "--app", "Mail"], ["--app", "Mail", "AXTextField:To"]]) expect(() => parseMacosCommand(["macos", "type", ...words])).toThrow("requires text after")
    expect(parseMacosCommand(["macos", "type", "Note: hi", "--app", "Mail"])).toEqual({ type: "macos_type", text: "Note: hi", app: "Mail" })
    expect(parseMacosCommand(["macos", "type", "AXTextField:To"])).toEqual({ type: "macos_type", text: "AXTextField:To" })
  })
})
