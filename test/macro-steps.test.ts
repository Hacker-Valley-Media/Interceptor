// What a recording's events become: the steps a person would name, and nothing else.
import { describe, expect, test } from "bun:test"
import { addSpeech, browserSteps, finishText, keyWords, sameNextTime, stepLines, type RecEvent } from "../cli/macro/steps"

let clock = 0
const at = (event: string, more: Record<string, unknown> = {}, gap = 1000): RecEvent => ({ event, t: (clock += gap), s: clock, sid: "s1", doc: "d1", tr: true, ...more })
const field = (name: string, role = "textbox"): Record<string, unknown> => ({ r: role, n: name, q: `${role}:${name}` })
const button = (name: string): Record<string, unknown> => field(name, "button")
const typed = (name: string, text: string): RecEvent[] => [at("click", field(name)), ...[...text].flatMap((c, i) => [at("key", { ...field(name), kc: c }, 60), at("input", { ...field(name), v: text.slice(0, i + 1) }, 20)])]
const start = (url = "https://harbor.example/expenses/new"): RecEvent => { clock = 1_000_000; return at("mon_start", { url }) }
const argv = (events: RecEvent[]): string[][] => browserSteps(events).map(s => s.argv)

describe("steps from a page's events", () => {
  test("an expense: each field once with its last value, no clicks into fields, no keys, no repeat when a field is left", () => {
    const events = [start(), ...typed("Merchant", "Blue"), at("change", { ...field("Merchant"), v: "Blue" }), ...typed("Amount", "18"), at("change", { ...field("Amount"), v: "18" }), at("click", button("Meals")), at("mut"), at("click", button("Submit expense"))]
    const steps = browserSteps(events)
    expect(steps.map(s => s.argv)).toEqual([["type", "textbox:Merchant", "Blue"], ["type", "textbox:Amount", "18"], ["click", "button:Meals"], ["click", "button:Submit expense"]])
    expect(steps.map(s => s.label)).toEqual(["Type Blue in Merchant", "Type 18 in Amount", "Choose Meals", "Submit expense"])
    expect(steps.map(s => !!s.asks)).toEqual([false, false, false, true])
    expect(steps.map(s => s.settle)).toEqual([false, false, true, false])
  })

  test("while a field is typed in, its step keeps its key, so its picture belongs to it", () => {
    const events = [start(), ...typed("Merchant", "Blue")]
    const keys = [4, 6, events.length].map(n => browserSteps(events.slice(0, n)).at(-1)!.key)
    expect(new Set(keys).size).toBe(1)
  })

  test("a hidden value is never a command, and the step says what is missing", () => {
    const steps = browserSteps([start(), at("input", { ...field("Password"), v: "***4***" }), at("input", { ...field("Password"), v: "***9***" }), at("change", { ...field("Password"), v: "***9***" }), at("click", button("Sign in"))])
    expect(steps.map(s => [s.argv.length, s.masked ?? false])).toEqual([[0, true], [2, false]])
    expect(stepLines(steps, { marks: () => [] })[0]).toMatch(/^# TODO: type into textbox:Password/)
  })

  test("a control without a name is pressed by its place; one that nothing finds again is flagged, not guessed", () => {
    const steps = browserSteps([start(), at("click", { r: "button", ref: "e4", sel: "#bar > button:nth-of-type(2)", nth: 1 }), at("click", { r: "button", ref: "e5" }), at("click", { ni: true })])
    expect(steps[0].argv).toEqual(["click", "--selector", "#bar > button:nth-of-type(2)", "--nth", "1"])
    expect(steps[1]).toMatchObject({ argv: [] })
    expect(steps[1].todo).toContain("enter this click by hand")
    expect(steps).toHaveLength(2)
  })

  test("one of two Delete buttons is pressed by its place and still asks", () => {
    const [step] = browserSteps([start(), at("click", { r: "button", n: "Delete", ref: "e4", sel: "#row > button:nth-of-type(2)" })])
    expect(step.argv).toEqual(["click", "--selector", "#row > button:nth-of-type(2)"])
    expect(step.asks?.why).toBe('it presses "Delete"')
  })

  test("the same value in a field of the same name on the next page is a step of its own", () => {
    const typedTwice = [["type", "textbox:Name", "Maya"], ["click", "button:Next"], ["type", "textbox:Name", "Maya"]]
    // A new document, and a page that only changes its address.
    for (const [typ, doc] of [["hard", "d2"], ["history", "d1"]]) {
      expect(argv([start(), at("input", { ...field("Name"), v: "Maya" }), at("change", { ...field("Name"), v: "Maya" }), at("click", button("Next")), at("nav", { typ, u: "https://harbor.example/two" }, 200), at("input", { ...field("Name"), v: "Maya", doc }), at("change", { ...field("Name"), v: "Maya", doc })])).toEqual(typedTwice)
    }
  })

  test("a field that is left after its own Enter changed the address is not typed into twice", () => {
    expect(argv([start(), at("input", { ...field("Search", "searchbox"), v: "Maya" }), at("key", { ...field("Search", "searchbox"), kc: "Enter" }), at("nav", { typ: "history", u: "https://harbor.example/?q=Maya" }, 200), at("change", { ...field("Search", "searchbox"), v: "Maya" }), at("click", field("Maya", "link"))])).toEqual([["type", "searchbox:Search", "Maya"], ["keys", "Enter"], ["click", "link:Maya"]])
  })

  test("a page's own list and slider, with the events a browser sends: one step each, and the same choice again counts", () => {
    const list = { ...field("Meal", "combobox"), kind: "select", opt: "Meals" }, level = field("Level", "slider")
    const choose = (): RecEvent[] => [at("input", { ...list, v: "" }), at("change", { ...list, v: "ml" }, 2), at("click", field("Meal", "combobox"), 1)]
    expect(argv([start(), ...choose(), at("input", { ...level, v: "8" }), at("change", { ...level, v: "8" }, 40), at("click", level, 1), at("click", button("Add")), ...choose(), at("click", button("Add"))]))
      .toEqual([["select", "combobox:Meal", "ml"], ["type", "slider:Level", "8"], ["click", "button:Add"], ["select", "combobox:Meal", "ml"], ["click", "button:Add"]])
  })

  test("a button that opened a tab stays a step of its own: it can have sent something", () => {
    const steps = browserSteps([start(), at("click", button("Submit expense")), at("mon_attach", { reason: "child_tab", u: "https://harbor.example/receipts/9" }, 200)])
    expect(steps.map(s => [s.argv.join(" "), s.label, !!s.asks])).toEqual([["click button:Submit expense", "Submit expense", true], ["tab new https://harbor.example/receipts/9", expect.stringContaining("Open"), false]])
  })

  test("boxes and lists are set to what they ended as, whatever was clicked on the way", () => {
    const tick = { ...field("Remember me", "checkbox"), kind: "checkbox" }, list = { ...field("Category", "combobox"), kind: "select" }
    expect(argv([start(), at("click", field("Remember me", "checkbox")), at("change", { ...tick, v: "true" }, 5), at("click", field("Category", "combobox")), at("change", { ...list, v: "ml", opt: "Meals" })])).toEqual([["check", "checkbox:Remember me", "true"], ["select", "combobox:Category", "ml"]])
  })

  test("a page a click opened is not opened again; one the person typed in is", () => {
    const steps = argv([start(), at("click", field("Invoices", "link")), at("nav", { typ: "hard", tt: "link", u: "https://harbor.example/invoices" }, 300), at("nav", { typ: "hard", tt: "typed", u: "https://harbor.example/settings" }, 9000)])
    expect(steps).toEqual([["click", "link:Invoices"], ["navigate", "https://harbor.example/settings"]])
  })

  test("a click that opened a tab of its own becomes that tab, once", () => {
    const steps = browserSteps([start(), at("click", field("Help", "link")), at("mon_attach", { reason: "child_tab", u: "https://help.example/" }, 200)])
    expect(steps.map(s => s.argv)).toEqual([["tab", "new", "https://help.example/"]])
    expect(steps[0].label).toBe("Open Help")
  })

  test("Enter in a form with a Send button asks first; copying and moving in a field are not steps", () => {
    const steps = browserSteps([start(), at("input", { ...field("Message"), v: "Hello" }), at("key", { ...field("Message"), kc: "Meta+a" }), at("key", { ...field("Message"), kc: "ArrowLeft" }), at("key", { ...field("Message"), kc: "Backspace" }), at("key", { r: "document", kc: "Meta+c" }), at("key", { ...field("Message"), kc: "Shift+Shift" }), at("key", { ...field("Message"), kc: "Enter", fb: ["Send"] })])
    expect(steps.map(s => s.argv)).toEqual([["type", "textbox:Message", "Hello"], ["keys", "Enter"]])
    expect(steps[1].asks?.why).toContain('"Send"')
  })

  test("Enter that made a new line in a text is part of the text", () => {
    expect(argv([start(), at("input", { ...field("Notes"), v: "a" }), at("key", { ...field("Notes"), kc: "Enter" }), at("input", { ...field("Notes"), v: "a\nb" }, 10)])).toEqual([["type", "textbox:Notes", "a\nb"]])
  })

  test("a browser's own empty page is not a step, and a shortcut is named as on the keyboard", () => {
    expect(argv([start(), at("click", button("A")), at("mon_attach", { reason: "child_tab", u: "chrome://new-tab-page/" }, 100), at("nav", { typ: "hard", tt: "typed", u: "about:blank" }, 9000)])).toEqual([["click", "button:A"]])
    expect([keyWords("Meta+s", "darwin"), keyWords("Control+Shift+s", "linux"), keyWords("Enter", "darwin")]).toEqual(["Command+S", "Ctrl+Shift+S", "Enter"])
  })

  test("a letter outside a field is a step only when the page answered it", () => {
    expect(argv([start(), at("key", { r: "document", kc: "f" }), at("key", { r: "document", kc: "j" }), at("mut", {}, 50), at("key", { r: "document", kc: "Escape" })])).toEqual([["keys", "j"], ["keys", "Escape"]])
  })

  test("a double click is one step", () => {
    const row = field("Item", "row")
    expect(argv([start(), at("click", row), at("click", row, 100), at("dblclick", row, 5)])).toEqual([["dblclick", "row:Item"]])
  })

  test("clicks a program made are left out when a person did something, and are the recording when nobody did", () => {
    const auto = at("click", { ...button("Auto"), tr: false })
    expect(argv([start(), auto, at("click", button("Mine"))])).toEqual([["click", "button:Mine"]])
    expect(argv([start(), auto])).toEqual([["click", "button:Auto"]])
  })

  test("requests go with the step before them, without what lets someone in", () => {
    const steps = browserSteps([start(), at("click", button("Sign in")), at("fetch", { m: "POST", u: "/api/login?access_token=SECRET-URL-789", st: 200 }, 100)])
    expect(steps[0].net).toEqual([{ method: "POST", url: "/api/login?access_token=[masked]", status: 200 }])
  })

  test("what is said goes with the step nearest to it, and only whole sentences", () => {
    const steps = browserSteps([start(), at("click", button("Meals")), at("click", button("Submit"), 10_000)])
    addSpeech(steps, [{ event: "speech_segment", text: "always me", isFinal: false, t: steps[0].t }, { event: "speech_segment", text: "It's always Meals", isFinal: true, t: steps[0].t + 900 }])
    expect(steps.map(s => s.said)).toEqual(["It's always Meals", undefined])
  })
})

describe("the finish", () => {
  test("is what the last step made appear, without the number that is new each time", () => {
    expect(finishText("New expense\nMerchant", "New expense\nMerchant\nSent for approval. Report 2291")).toBe("Sent for approval")
    expect(finishText("a page", "a page")).toBeUndefined()
  })
  test("ends before a number, at a sentence when there is one, and says nothing when too little is left", () => {
    expect(sameNextTime("Order placed for $18.40 today")).toBe("Order placed for")
    expect(sameNextTime("Report 2291")).toBe("Report")
    expect(sameNextTime("Total 12")).toBeUndefined()
  })
})
