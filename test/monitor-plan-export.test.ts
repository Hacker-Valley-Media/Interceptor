// What `monitor export --plan` writes for a recording, and what a replay then refuses.
// Fixtures are events shaped like the recorder's (see extension/src/content/monitor.ts), including one
// recording from before the recorder stopped writing typed characters.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { EVENTS_PATH } from "../shared/platform"
import { buildPlan, leftOutNote, readMonEvents, renderSession, withoutMaskedKeystrokes } from "../cli/commands/monitor"
import { firstPlanProblem, planProblems } from "../shared/plan-safety"
import { splitLine } from "../shared/plan-words"

if (!EVENTS_PATH.includes("interceptor-test-log-")) throw new Error("these tests delete the event log: start them in the repository root, where bunfig.toml gives them one of their own")

let backup: string | null = null
beforeAll(() => { if (existsSync(EVENTS_PATH)) backup = readFileSync(EVENTS_PATH, "utf-8") })
afterAll(() => { if (backup !== null) writeFileSync(EVENTS_PATH, backup); else try { unlinkSync(EVENTS_PATH) } catch {} })
beforeEach(() => { try { unlinkSync(EVENTS_PATH) } catch {} })

const fixture = (events: Array<Record<string, unknown>>): void =>
  writeFileSync(EVENTS_PATH, events.map((e, i) => JSON.stringify({ timestamp: new Date().toISOString(), sid: "pe", s: i, t: 1000 + i * 50, tr: true, ...e })).join("\n") + "\n")
const steps = (plan: string): string[] => plan.split("\n").filter(l => l.startsWith("interceptor "))
const start = { event: "mon_start", tid: 1, url: "https://example.com/form" }
const stop = { event: "mon_stop", evt: 0, mut: 0, net: 0, dur: 100 }

describe("steps a replay can act on", () => {
  test("a role:name step needs no read line before it", () => {
    fixture([start, { event: "click", r: "button", n: "Search" }, { event: "dblclick", r: "row", n: "Item" }, { event: "rclick", r: "row", n: "Item" }, stop])
    expect(steps(buildPlan("pe"))).toEqual([
      'interceptor tab new "https://example.com/form"', "interceptor wait-stable",
      'interceptor click "button:Search"', 'interceptor dblclick "row:Item"', 'interceptor rightclick "row:Item"',
    ])
  })

  test("consecutive edits to one field become the last value, and typed characters are not steps", () => {
    const typed = ["h", "e", "l", "l", "o"].flatMap((c, i) => [
      { event: "key", r: "textbox", n: "Notes", kc: c },
      { event: "input", r: "textbox", n: "Notes", v: "hello".slice(0, i + 1) },
      { event: "mut" },
    ])
    fixture([start, ...typed, { event: "key", r: "textbox", n: "Notes", kc: "Enter" }, stop])
    expect(steps(buildPlan("pe"))).toEqual([
      'interceptor tab new "https://example.com/form"', "interceptor wait-stable",
      'interceptor type "textbox:Notes" "hello"', "interceptor wait-stable", 'interceptor keys "Enter"',
    ])
  })

  test("edits to two different fields are both kept, in order", () => {
    fixture([start, { event: "input", r: "textbox", n: "First", v: "a" }, { event: "input", r: "textbox", n: "Last", v: "b" }, { event: "input", r: "textbox", n: "First", v: "ab" }, stop])
    expect(steps(buildPlan("pe")).slice(2)).toEqual(['interceptor type "textbox:First" "a"', 'interceptor type "textbox:Last" "b"', 'interceptor type "textbox:First" "ab"'])
  })

  test("a recording with many mutations collapses runs of wait-stable", () => {
    const noisy = Array.from({ length: 40 }, () => ({ event: "mut" }))
    fixture([start, { event: "click", r: "button", n: "A" }, ...noisy, { event: "click", r: "button", n: "B" }, ...noisy, { event: "scroll" }, ...noisy, stop])
    const out = steps(buildPlan("pe"))
    expect(out.filter(s => s === "interceptor wait-stable").length).toBe(3)
    expect(out.some((s, i) => s === "interceptor wait-stable" && out[i - 1] === s)).toBe(false)
  })

  test("a value with a line break, quotes and a dollar sign is typed back unchanged by the runner's own reader", () => {
    const value = 'Dear "team",\nPay $5 `now`\\ done'
    fixture([start, { event: "input", r: "textbox", n: "Message", v: value }, stop])
    const line = steps(buildPlan("pe")).find(l => l.startsWith("interceptor type"))!
    expect(line).not.toMatch(/\n/)
    expect(splitLine(line).slice(1)).toEqual(["type", "textbox:Message", value])
  })
})

describe("radio buttons and tick boxes", () => {
  const box = (event: string, r: string, n: string, v?: string, more = {}) => ({ event, r, n, ...(v === undefined ? {} : { v }), ...more })
  const after = (...events: Array<Record<string, unknown>>) => { fixture([start, ...events, stop]); return steps(buildPlan("pe")).slice(2) }

  test("a click that set one is the whole step, also when the page changed in between", () => {
    expect(after(
      box("click", "radio", "Large"), box("input", "radio", "Large", "l"), box("change", "radio", "Large", "true"),
      box("click", "checkbox", "Agree"), { event: "mut" }, box("input", "checkbox", "Agree", "yes"), box("change", "checkbox", "Agree", "true"),
      box("click", "switch", "Wifi"), box("input", "switch", "Wifi", "on"), box("change", "switch", "Wifi", "false"),
    )).toEqual(['interceptor click "radio:Large"', 'interceptor click "checkbox:Agree"', "interceptor wait-stable", 'interceptor click "switch:Wifi"'])
  })

  test("with no click on that control before it, the state is set with check", () => {
    const click = { tr: false }
    expect(after(
      box("click", "checkbox", "Agree", undefined, click), box("input", "checkbox", "Agree", "yes"), box("change", "checkbox", "Agree", "true"),
      box("click", "checkbox", "News"), box("change", "checkbox", "Terms", "false"),
      { event: "change", r: "checkbox", n: "", ref: "e7", v: "true" },
    )).toEqual(['interceptor check "checkbox:Agree" true', 'interceptor click "checkbox:News"', 'interceptor check "checkbox:Terms" false', 'interceptor check "e7" true'])
  })

  test("a text field that holds the word true is still typed into", () => {
    expect(after(box("click", "textbox", "Answer"), box("input", "textbox", "Answer", "true"), box("change", "textbox", "Answer", "true")))
      .toEqual(['interceptor click "textbox:Answer"', 'interceptor type "textbox:Answer" "true"'])
  })
})

describe("what a replay refuses to guess", () => {
  test("a masked field becomes a manual-input line that stops the replay, and its value and keystrokes are not in the plan or the listing", () => {
    // An older recording: the typed characters were recorded as key events.
    const secret = "hunter2!"
    fixture([start,
      ...[...secret].flatMap((c, i) => [{ event: "key", r: "textbox", n: "Password", kc: c }, { event: "input", r: "textbox", n: "Password", v: `***${i + 1}***` }]),
      { event: "key", r: "textbox", n: "Password", kc: "Enter" }, stop])
    const plan = buildPlan("pe")
    expect(plan).toContain("# TODO: type into textbox:Password")
    for (const c of ["h", "u", "n", "t", "e", "r", "2", "!"]) expect(steps(plan)).not.toContain(`interceptor keys "${c}"`)
    expect(steps(plan)).toContain('interceptor keys "Enter"')
    expect(readMonEvents("pe").filter(e => e.event === "key" && e.kc && e.kc.length === 1)).toEqual([])
    expect(renderSession("pe")).not.toContain("hunter2")
    expect(firstPlanProblem(plan, "macro", "macro 'x'")).toContain("line")
    expect(planProblems(plan, "recorded").map(p => p.kind)).toEqual(["manual"])
  })

  test("a page's one-key shortcut beside a hidden field without a name stays, and an older recording says how many keys it left out", () => {
    // The recorder writes nothing of the key in the hidden field, and says so with every key.
    const pressed = (kc: string | undefined, more = {}) => ({ event: "key", r: "textbox", ref: "e9", ...(kc ? { kc } : {}), ...more }), hidden = { event: "input", r: "textbox", ref: "e4", v: "***1***" }
    fixture([start, pressed("j", { safe: true }), pressed(undefined, { ref: "e4", safe: true }), hidden, pressed("/", { safe: true }), stop])
    expect(steps(buildPlan("pe")).filter(l => l.includes("keys"))).toEqual(['interceptor keys "j"', 'interceptor keys "/"'])
    expect(buildPlan("pe") + renderSession("pe")).not.toContain("left out")
    // Without that word it could be the hidden value: h is.
    fixture([start, pressed("j"), pressed("h", { ref: "e4" }), hidden, pressed("Control+s"), stop])
    const plan = buildPlan("pe")
    expect(steps(plan).filter(l => l.includes("keys"))).toEqual(['interceptor keys "Control+s"'])
    for (const text of [plan, renderSession("pe")]) expect(text).toContain("2 typed keys left out: this recording does not tell whether they were part of a hidden value")
    expect(planProblems(plan, "recorded").map(p => p.kind)).toEqual(["manual"])
    // One key that says it is safe does not vouch for the next.
    fixture([start, pressed("j", { safe: true }), pressed("h", { ref: "e4" }), hidden, stop])
    expect(readMonEvents("pe").filter(e => e.event === "key").map(e => e.kc)).toEqual(["j", undefined])
  })

  test("a hidden field in one recording takes nothing out of another", () => {
    const key = { event: "key", r: "textbox", kc: "j" }, hidden = { event: "input", r: "textbox", v: "***1***" }
    const read = withoutMaskedKeystrokes([{ ...hidden, sid: "a" }, { ...key, sid: "a" }, { ...key, sid: "b" }])
    expect(read.map(e => e.kc)).toEqual([undefined, undefined, "j"])
    expect([leftOutNote(read)?.slice(0, 20), leftOutNote(read.slice(2))]).toEqual(["1 typed key left out:", undefined].map(s => s?.slice(0, 20)))
  })

  test("a value that starts with a dash is typed after --, which the runner reads as text even when it spells a flag", () => {
    fixture([start, { event: "input", r: "textbox", n: "Flags", v: "--append" }, stop])
    const plan = buildPlan("pe")
    expect(steps(plan)).toContain('interceptor type "textbox:Flags" -- "--append"')
    expect(planProblems(plan, "macro")).toEqual([])
    const [word, , , dashes, value] = splitLine('interceptor type "textbox:Flags" -- "--append"')
    expect([word, dashes, value]).toEqual(["interceptor", "--", "--append"])
  })

  test("a recorded focus switch before a dash-led value puts --tab ahead of the --", () => {
    fixture([start, { event: "mon_attach", reason: "focus_switch", tid: 77 }, { event: "input", r: "textbox", n: "Flags", v: "--x" }, stop])
    expect(steps(buildPlan("pe"))).toContain('interceptor type "textbox:Flags" --tab 77 -- "--x"')
  })

  test("a page shortcut with no input after it is a keys step, while the same keys typed into a field are not", () => {
    fixture([start,
      { event: "key", r: "body", kc: "j" },
      { event: "key", r: "textbox", n: "Name", kc: "a" }, { event: "input", r: "textbox", n: "Name", v: "a" },
      { event: "key", r: "body", kc: "/" },
      stop])
    expect(steps(buildPlan("pe")).filter(l => l.includes("keys") || l.includes("type"))).toEqual(['interceptor keys "j"', 'interceptor type "textbox:Name" "a"', 'interceptor keys "/"'])
  })

  test("a character typed with Alt or AltGraph in a masked field is not written, while Control+a still is", () => {
    fixture([start,
      { event: "key", r: "textbox", n: "Password", kc: "Alt+å" }, { event: "key", r: "textbox", n: "Password", kc: "Control+Alt+@" },
      { event: "input", r: "textbox", n: "Password", v: "***2***" },
      { event: "key", r: "textbox", n: "Password", kc: "Control+a" },
      stop])
    const plan = buildPlan("pe")
    expect(plan).not.toContain("å")
    expect(plan).not.toContain("@")
    expect(steps(plan)).toContain('interceptor keys "Control+a"')
  })

  test("a shortcut key followed only by a synthetic input stays a keys step", () => {
    fixture([start,
      { event: "key", r: "textbox", n: "Name", kc: "j" }, { event: "input", r: "textbox", n: "Name", v: "j", tr: false },
      stop])
    expect(steps(buildPlan("pe")).filter(l => l.includes("keys") || l.includes("type"))).toEqual(['interceptor keys "j"'])
  })

  test("a bare + key is a typed character: a password's + is never written, an ordinary + in a field is typed from its input", () => {
    fixture([start,
      { event: "key", r: "textbox", n: "Password", kc: "+" }, { event: "input", r: "textbox", n: "Password", v: "***1***" },
      { event: "key", r: "textbox", n: "Sum", kc: "+" }, { event: "input", r: "textbox", n: "Sum", v: "+" },
      { event: "key", r: "body", kc: "Control++" },
      stop])
    const plan = buildPlan("pe")
    expect(steps(plan)).not.toContain('interceptor keys "+"')
    expect(steps(plan)).toContain('interceptor type "textbox:Sum" "+"')
    expect(steps(plan)).toContain('interceptor keys "Control++"')
    expect(readMonEvents("pe").filter(e => e.event === "key" && e.n === "Password").every(e => e.kc === undefined)).toBe(true)
  })

  test("two unnamed fields of one role edited in a row both stay in the plan, each with its ref", () => {
    fixture([start,
      { event: "input", r: "textbox", ref: "e4", v: "first" },
      { event: "input", r: "textbox", ref: "e5", v: "second" },
      stop])
    const plan = buildPlan("pe")
    expect(steps(plan).filter(l => l.startsWith("interceptor type"))).toEqual(['interceptor type "e4" "first"', 'interceptor type "e5" "second"'])
    expect(planProblems(plan, "recorded").map(p => p.kind)).toEqual(["ref", "ref"])
  })

  test("a recorded focus switch leaves --tab steps that a macro refuses, naming the line", () => {
    fixture([start, { event: "mon_attach", reason: "focus_switch", tid: 77, u: "https://example.com/other" }, { event: "click", r: "button", n: "Go" }, stop])
    const plan = buildPlan("pe")
    const problems = planProblems(plan, "macro")
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatchObject({ kind: "scope" })
    expect(plan.split("\n")[problems[0].line - 1]).toContain("--tab 77")
  })
})
