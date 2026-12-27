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
    expect(asked).toEqual({ type: "macos_find", query: "Save", role: "Button", app: "TextEdit" })
    expect(refByName(click, app({ ref: "e4", role: "button", name: "Don't Save" }))).rejects.toThrow("no control is exactly AXButton:Save in TextEdit; nothing was sent")
    expect(refByName(click, app({ ref: "e4", role: "button", name: "Save" }, { ref: "e5", role: "button", name: "Save" }))).rejects.toThrow("2 controls are AXButton:Save")
  })
  test("only the recorder's own form is a name; other text is typed as it is", async () => {
    const { parseMacosCommand } = await import("../cli/commands/macos")
    expect([isMacName("AXButton:Save"), isMacName("Note: hi"), isMacName("button:Save"), isMacName("e5")]).toEqual([true, false, false, false])
    expect(parseMacosCommand(["macos", "type", "AXTextField:To", "Bob", "--app", "Mail"])).toEqual({ type: "macos_type", ref: "AXTextField:To", text: "Bob", app: "Mail" })
    expect(parseMacosCommand(["macos", "type", "Note: hi", "--app", "Mail"])).toEqual({ type: "macos_type", text: "Note: hi", app: "Mail" })
    expect(parseMacosCommand(["macos", "type", "AXTextField:To"])).toEqual({ type: "macos_type", text: "AXTextField:To" })
  })
})
