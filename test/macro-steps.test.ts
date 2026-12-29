// What a recording's events become: the steps a person would name, and nothing else.
import { describe, expect, test } from "bun:test"
import { labelFor, readMacroFile } from "../cli/macro/macro-file"
import { addSpeech, browserSteps, finishText, keyWords, sameNextTime, stepLines, type RecEvent } from "../cli/macro/steps"
import { parseActionsCommand } from "../cli/commands/actions"
import { normalizeArgsSplit } from "../cli/normalize"
import { macroPlanError } from "../shared/macros"
import { planProblems } from "../shared/plan-safety"
import { splitLine } from "../shared/plan-words"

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
    expect(steps[0].asks?.why).toContain("has no name")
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

  test("Enter in a field that is already filled in gets the click into it first; Enter after typing does not", () => {
    const search = field("Search", "searchbox"), enter = (more = {}): RecEvent => at("key", { ...search, kc: "Enter", ...more })
    const steps = browserSteps([start(), at("click", search), enter(), enter()])
    expect(steps.map(s => s.argv)).toEqual([["click", "searchbox:Search"], ["keys", "Enter"], ["keys", "Enter"]])
    expect(new Set(steps.map(s => s.key)).size).toBe(3)
    expect(argv([start(), ...typed("Notes", "a"), at("key", { ...field("Notes"), kc: "Enter" }), at("mut"), at("key", { ...field("Notes"), kc: "Enter" })])).toEqual([["type", "textbox:Notes", "a"], ["keys", "Enter"], ["keys", "Enter"]])
    // Something else had the cursor in between: another field, a button, or a new page.
    expect(argv([start(), at("input", { ...search, v: "a" }), at("click", button("Filter")), at("click", search), enter()])).toEqual([["type", "searchbox:Search", "a"], ["click", "button:Filter"], ["click", "searchbox:Search"], ["keys", "Enter"]])
    expect(argv([start(), at("input", { ...search, v: "a" }), enter(), at("nav", { typ: "hard", tt: "form_submit", u: "https://harbor.example/?q=a" }, 200), at("click", search), enter()])).toEqual([["type", "searchbox:Search", "a"], ["keys", "Enter"], ["click", "searchbox:Search"], ["keys", "Enter"]])
    expect(argv([start(), at("click", { r: "textbox", ref: "e4", sel: "#q" }), at("key", { r: "textbox", ref: "e4", sel: "#q", kc: "Enter" })])).toEqual([["click", "--selector", "#q"], ["keys", "Enter"]])
  })

  test("an Enter that the form refused is a check of the form, and so is one right before the next choice", () => {
    const order = field("Order"), first = [start(), at("click", order)], enter = at("key", { ...order, kc: "Enter" }), pressed = [...first, enter, at("click", { ...button("Go"), enter: enter.s }, 4), at("invalid", { enter: enter.s }, 4)]
    const check = [["click", "textbox:Order"], ["act", "textbox:Order", "--keys", "Enter", "--validate"]], steps = browserSteps(pressed)
    expect(steps.map(s => s.argv)).toEqual(check)
    // Nothing is sent, so nothing is asked.
    expect([steps[1].label, steps[1].asks, planProblems(stepLines(steps, { marks: () => [] }).join("\n"), "macro")]).toEqual(["Press Enter", undefined, []])
    expect(argv([...pressed, at("input", { ...field("Region", "combobox"), kind: "select" }, 40), at("change", { ...field("Region", "combobox"), kind: "select", v: "East" }, 1)])).toEqual([...check, ["select", "combobox:Region", "East"]])
    // Without a name there is no check, and never a bare key in its place, which a page could send on. What the page showed then is needed later.
    const unnamed = [first[0], { ...enter, q: undefined, n: undefined, sel: "#q" }, pressed[4]]
    expect(argv([...unnamed, at("click", button("Next"))])).toEqual([["click", "button:Next"]])
    expect(browserSteps([...unnamed, at("mut"), at("click", button("Use last town"))])).toMatchObject([{ argv: [], label: "Press Enter", todo: expect.stringMatching(/^enter this by hand: press Enter in textbox/) }, { argv: ["click", "button:Use last town"] }])
  })

  test("a list with several choices is one step with all of them, kept up to date while it is changed", () => {
    const teams = { ...field("Teams", "listbox"), kind: "select" }, choose = (more: object, ...vals: string[]): RecEvent => at("change", { ...teams, v: vals[0], opt: vals.map(v => v.toUpperCase()).join(", "), many: vals.length, vals, ...more })
    const three = browserSteps([start(), choose({}, "sales"), choose({}, "sales", "finance"), choose({}, "sales", "finance", "design"), at("click", button("Save"))])
    expect(three.map(s => [s.argv, s.label])).toEqual([[["select", "listbox:Teams", "sales", "finance", "design"], "Choose SALES, FINANCE, DESIGN in Teams"], [["click", "button:Save"], "Save"]])
    const [line] = stepLines(three, { marks: () => [] }), said = normalizeArgsSplit(splitLine(line).slice(1))
    expect(planProblems(line, "macro")).toEqual([])
    expect(parseActionsCommand(said.argv, said.positionalCount)).toMatchObject({ type: "select_options", values: ["sales", "finance", "design"] })
    // A value that looks like a flag is still a value.
    const odd = browserSteps([start(), choose({}, "-1", "--all")])[0].argv, words = normalizeArgsSplit(odd)
    expect(parseActionsCommand(words.argv, words.positionalCount)).toMatchObject({ type: "select_options", values: ["-1", "--all"] })
    // Without a name, or with values that do not say which entries they were, it is still one to do by hand.
    for (const vals of [undefined, []]) for (const chosen of [["sales", "finance"], ["sales"]]) if (vals || chosen.length > 1) expect(browserSteps([start(), choose({ vals }, ...chosen)])[0]).toMatchObject({ argv: [], todo: expect.stringContaining("SALES") })
    expect(browserSteps([start(), choose({ q: undefined }, "sales", "finance")])[0]).toMatchObject({ argv: [], todo: expect.stringContaining("Teams") })
    // All taken back: no command says that.
    for (const vals of [undefined, []]) expect(browserSteps([start(), choose({}, "sales"), choose({ vals, v: "" })])).toMatchObject([{ argv: [], label: "Choose nothing in Teams", todo: "enter the choices in Teams by hand: all of them were taken back" }])
  })

  test("a list with several choices in an older recording is one step to do by hand", () => {
    const teams = { ...field("Teams", "listbox"), kind: "select" }, choose = (opt: string, many: number): RecEvent => at("change", { ...teams, v: opt.split(", ")[0].toLowerCase(), opt, many })
    const three = browserSteps([start(), choose("Sales", 1), choose("Sales, Finance", 2), choose("Sales, Finance, Design", 3), at("click", button("Save"))])
    expect(three.map(s => [s.argv, s.label])).toEqual([[[], "Choose Sales, Finance, Design in Teams"], [["click", "button:Save"], "Save"]])
    const file = stepLines(three, { marks: () => [] }).join("\n")
    expect(readMacroFile(file).steps.map(s => !!s.problem)).toEqual([true, false])
    expect(macroPlanError("teams", file)).toContain("Sales, Finance, Design")
    // Down to one again: a run can do that.
    expect(argv([start(), choose("Sales", 1), choose("Sales, Finance", 2), choose("Finance", 1)])).toEqual([["select", "listbox:Teams", "finance"]])
    // An ordinary list: every change is a choice of its own.
    const meal = { ...field("Meal", "combobox"), kind: "select" }
    expect(argv([start(), at("change", { ...meal, v: "a", opt: "A" }), at("change", { ...meal, v: "b", opt: "B" })])).toEqual([["select", "combobox:Meal", "a"], ["select", "combobox:Meal", "b"]])
  })

  describe("arrow keys", () => {
    const region = { ...field("Region", "combobox"), kind: "select" }, city = field("City", "combobox")
    const down = (on: Record<string, unknown>, kc = "ArrowDown", gap = 200): RecEvent => at("key", { ...on, kc }, gap)
    const chose = (v: string): RecEvent[] => [at("input", { ...region, v: "" }, 5), at("change", { ...region, v, opt: v }, 5)]

    test("in the browser's own list are the choice they end on", () => {
      const four = [start(), at("click", region), down(region), ...chose("East"), at("mut"), down(region), ...chose("South"), down(region), ...chose("West"), down(region), ...chose("Centre")]
      const steps = browserSteps([...four, at("click", button("Save"))])
      expect(steps.map(s => [s.argv, s.label])).toEqual([[["select", "combobox:Region", "Centre"], "Choose Centre in Region"], [["click", "button:Save"], "Save"]])
      // At the end of the list one more press changes nothing.
      expect(argv([...four, down(region), down(region)])).toEqual([["select", "combobox:Region", "Centre"]])
      // Chosen with the mouse in between, or gone away and come back: those are choices of their own.
      expect(argv([...four, at("click", region), ...chose("North")])).toEqual([["select", "combobox:Region", "Centre"], ["select", "combobox:Region", "North"]])
      expect(argv([...four, at("click", button("Next")), down(region), ...chose("North")])).toEqual([["select", "combobox:Region", "Centre"], ["click", "button:Next"], ["select", "combobox:Region", "North"]])
    })

    test("in a page's own list are one step that says how often", () => {
      const steps = browserSteps([start(), down(city), at("mut"), down(city), down(city), at("mut"), down(city, "ArrowUp"), at("key", { ...city, kc: "Enter" }), down(city)])
      expect(steps.map(s => [s.argv, s.label, s.settle])).toEqual([[["keys", "ArrowDown", "--times", "3"], "Press ArrowDown 3 times", true], [["keys", "ArrowUp"], "Press ArrowUp", false], [["keys", "Enter"], "Press Enter", false], [["keys", "ArrowDown"], "Press ArrowDown", false]])
      expect(labelFor(["keys", "ArrowDown", "--times", "3"])).toBe("Press ArrowDown 3 times")
      expect([labelFor(["keys", "2", "--times", "2"]), labelFor(["keys", "ArrowDown", "--times=3"])]).toEqual(["Press 2 2 times", "Press ArrowDown 3 times"])
      expect(planProblems('interceptor keys "ArrowDown" --times 3', "macro")).toEqual([])
      // Two frames with a list of the same name, also before their documents have an id.
      for (const doc of ["d1", undefined]) for (const other of [{ fid: 4 }, { tid: 8 }]) expect(argv([start(), down({ ...city, doc, tid: 7 }), down({ ...city, doc, tid: 7, ...other })])).toEqual([["keys", "ArrowDown"], ["keys", "ArrowDown"]])
      // The page asked for more entries in between, which the next press has to wait for.
      const loads = browserSteps([start(), down(city), down(city), at("fetch", { m: "GET", u: "https://a.example/cities?page=2", st: 200 }, 20), at("mut", {}, 20), down(city)])
      expect(loads.map(s => [s.argv, s.settle])).toEqual([[["keys", "ArrowDown", "--times", "2"], true], [["keys", "ArrowDown"], false]])
      // Another field, and more than one command sends.
      expect(argv([start(), down(city), down(field("Street", "combobox"))])).toEqual([["keys", "ArrowDown"], ["keys", "ArrowDown"]])
      expect(argv([start(), ...Array.from({ length: 120 }, () => down(city))])).toEqual([["keys", "ArrowDown", "--times", "100"], ["keys", "ArrowDown", "--times", "20"]])
    })
  })

  test("a character pressed in a text field is no step, also in an editor that writes it by itself and reports no value", () => {
    const editor = field("Message"), press = (kc: string): RecEvent => at("key", { ...editor, kc }, 200)
    expect(argv([start(), ...[..."jump"].flatMap(c => [press(c), at("mut", {}, 20)]), at("click", button("Close"))])).toEqual([["click", "button:Close"]])
  })

  test("two frames that have a field or a list of the same name are two, also before their documents have an id", () => {
    const colors = { ...field("Colors", "listbox"), kind: "select", many: 1 }, note = field("Note")
    expect(argv([start(), at("change", { ...colors, v: "red", vals: ["red"], doc: undefined, fid: 1 }), at("change", { ...colors, v: "green", vals: ["green"], doc: undefined, fid: 2 })])).toEqual([["select", "listbox:Colors", "red"], ["select", "listbox:Colors", "green"]])
    expect(argv([start(), at("input", { ...note, v: "a", doc: undefined, fid: 1 }), at("input", { ...note, v: "b", doc: undefined, fid: 2 })])).toEqual([["type", "textbox:Note", "a"], ["type", "textbox:Note", "b"]])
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
