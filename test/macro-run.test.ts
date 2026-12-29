// `macro run` from its first question to its record, through the real CLI and daemon. The page, the helper app with its
// pill, and the agent are played by test/helpers/macro-bed.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readZip } from "../shared/zip"
import { macroBed, type Ran } from "./helpers/macro-bed"

let bed: Awaited<ReturnType<typeof macroBed>>
beforeAll(async () => { bed = await macroBed() }, 40_000)
afterAll(() => bed?.close(), 20_000)
beforeEach(() => { bed.page.reset(); bed.pill.reset(); bed.agent(null) })

const MAC = process.platform === "darwin"
const PLAIN = `interceptor type "textbox:Merchant" "Deli"\ninterceptor click "button:Meals"\n`
const EXPENSE = `# Macro: x
# Title: File weekly expenses
# App: Harbor
# Keep: steps
# Input: amount | Amount | 18.40
# Done when: Sent for approval

interceptor tab new "https://harbor.example/expenses/new"
interceptor wait-stable
interceptor type "textbox:Amount" "{{amount}}"
interceptor click "button:Submit expense"
`
const NO_PILL = { INTERCEPTOR_MACRO_PILL: "0" }
const run = (name: string, args: string[] = [], env?: Record<string, string | undefined>): Promise<Ran> => bed.cli(["macro", "run", name, ...(args.includes("--group") ? [] : ["--group", name]), ...args], env)
const pressed = () => bed.page.log.filter(e => e.kind === "click").map(e => e.on)
const typed = () => bed.page.log.filter(e => e.kind === "type").map(e => e.text)
const json = (r: Ran) => JSON.parse(r.out).data
const manifest = (id: string) => JSON.parse(readFileSync(join(bed.DATA, "records", bed.records().find(f => f.endsWith(id))!, "manifest.json"), "utf8"))
const entries = (id: string) => readFileSync(join(bed.DATA, "records", bed.records().find(f => f.endsWith(id))!, "steps.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l))

describe("ask first", () => {
  test.skipIf(!MAC)("a recorded form Enter sends one action after consent and sends nothing without it", async () => {
    bed.write("order", 'interceptor click "textbox:Merchant"\ninterceptor act "textbox:Merchant" --keys Enter --submit\n')
    const submits = () => bed.page.actions.filter(action => action.type === "submit_form")
    const unattended = await run("order", ["--yes"], NO_PILL)
    expect(unattended.code, unattended.all).toBe(3)
    expect(submits()).toEqual([])
    bed.pill.click = () => ({ do: "answer", answer: "yes" })
    const approved = await run("order", ["--yes"])
    expect(approved.code, approved.all).toBe(0)
    expect(submits()).toEqual([expect.objectContaining({ keys: "Enter", semantic: { role: "textbox", name: "Merchant" } })])
    expect(bed.page.actions.filter(action => action.type === "send_keys")).toEqual([])
  }, 30_000)

  test("--yes takes the saved values and never passes a step that submits: with nobody to ask, exit 3 and nothing pressed", async () => {
    bed.write("nobody", EXPENSE)
    const r = await run("nobody", ["--yes"], NO_PILL)
    expect(r.code, r.all).toBe(3)
    expect(r.all).toContain('presses "Submit expense"')
    expect(typed()).toEqual(["18.40"])
    expect(pressed()).toEqual([])
  }, 30_000)

  test("a password given for this run is typed, and is in no record", async () => {
    bed.write("login", `# Input: p | Password | x\n\ninterceptor type "textbox:Password" "{{p}}"\ninterceptor click "button:Meals"\n`)
    bed.page.controls = ["textbox:Password", "button:Meals"]
    const r = await run("login", ["--set", "p=hunter22", "--json"], NO_PILL)
    expect(r.code, r.all).toBe(0)
    expect(typed()).toEqual(["hunter22"])
    expect(entries(json(r).record)[0]).toMatchObject({ outcome: "done", command: 'type -- "textbox:Password" "[masked]"', label: "Type [masked] in Password" })
    expect(JSON.stringify([entries(json(r).record), manifest(json(r).record)])).not.toContain("hunter22")
  }, 30_000)

  test("no command answers a question", async () => {
    const r = await bed.cli(["macro", "answer", "yes"])
    expect(r.code).toBe(1)
    expect(r.err).toContain("unknown macro subcommand 'answer'")
  }, 30_000)

  test.skipIf(!MAC)("in the pill: the question names the control, a yes presses it, and the finish check makes the run done", async () => {
    bed.write("pilled", EXPENSE)
    bed.pill.click = () => ({ do: "answer", answer: "yes" })
    const r = await run("pilled", ["--yes", "--json"])
    expect(r.code, r.all).toBe(0)
    expect(pressed()).toEqual(["button:Submit expense"])
    const ask = bed.pill.shows.find(s => s.ask)!
    expect(ask).toMatchObject({ kind: "run", macro: "pilled", title: "File weekly expenses", step: 2, total: 2, ask: { kind: "step", line: 'Press "Submit expense" in Harbor?', yes: "Submit" } })
    const { record } = json(r)
    expect(bed.pill.last()).toMatchObject({ phase: "done", line: "Sent for approval", record })
    expect(bed.active()).toEqual([])
  }, 30_000)

  test.skipIf(!MAC)("an answer to another question, or one that question does not have, is nothing; Stop ends the run", async () => {
    bed.write("wrong", EXPENSE)
    bed.pill.click = (q, s) => {
      bed.order(s, { do: "answer", ask: "someone-elses", answer: "yes" })
      bed.order(s, { do: "answer", ask: q.id, answer: "right" })
      setTimeout(() => bed.order(s, { do: "stop" }), 600)
      return undefined
    }
    const r = await run("wrong", ["--yes"])
    expect(r.code, r.all).toBe(2)
    expect(r.out).toContain("Step 1 already happened. Nothing after that did.")
    expect(pressed()).toEqual([])
  }, 30_000)

  test.skipIf(!MAC)("a question nobody answers in time stops the run", async () => {
    bed.write("late", EXPENSE)
    const r = await run("late", ["--yes"], { INTERCEPTOR_MACRO_ANSWER_MS: "700" })
    expect(r.code, r.all).toBe(2)
    expect(r.out).toContain("Nobody answered")
    expect(pressed()).toEqual([])
  }, 30_000)

  test.skipIf(!MAC)("asked for by voice, it waits for Run whatever flags it was given", async () => {
    bed.write("voice", EXPENSE)
    bed.write("voice-plain", PLAIN)
    bed.pill.liveAnswering = true
    bed.pill.click = () => ({ do: "answer", answer: "stop" })
    const [a, b, c] = await Promise.all([run("voice", ["--yes", "--set", "amount=9"]), run("voice-plain", ["--yes"]), run("voice-plain", ["--yes", "--group", "other"], NO_PILL)])
    expect([a.code, b.code, c.code], a.all + b.all + c.all).toEqual([2, 2, 3])
    expect(bed.page.log).toEqual([])
    // A helper app that does not say is not a no.
    bed.pill.liveAnswering = undefined
    const quiet = await run("voice-plain", ["--yes", "--group", "quiet"], NO_PILL)
    expect(quiet.code, quiet.all).toBe(3)
    expect(quiet.all).toContain("did not say")
    expect(bed.page.log).toEqual([])
    const asks = bed.pill.shows.flatMap(s => s.ask ? [s.ask] : [])
    expect(asks).toContainEqual(expect.objectContaining({ kind: "inputs", fields: [{ id: "amount", label: "Amount", value: "9" }] }))
    expect(asks).toContainEqual(expect.objectContaining({ kind: "start", line: "Run voice-plain?" }))
  }, 40_000)
})

describe("inputs", () => {
  test("a missing value ends with exit 3 and says which --set; an unknown one is refused before anything runs", async () => {
    bed.write("needs", EXPENSE.replace("| 18.40", "|"))
    const [none, wrong] = await Promise.all([run("needs", ["--yes"], NO_PILL), run("needs", ["--set", "amuont=1", "--group", "b"], NO_PILL)])
    expect(none.code, none.all).toBe(3)
    expect(none.all).toContain("--set amount=<value>")
    expect(wrong.code).toBe(1)
    expect(wrong.err).toContain("it has amount")
    expect(bed.page.log).toEqual([])
    expect(bed.records().filter(f => f.includes("needs"))).toEqual([])
  }, 30_000)

  test("a hostile value reaches the page exactly as typed", async () => {
    bed.write("hostile", EXPENSE.replace(/interceptor click.*\n/, "").replace(/# Done.*\n/, ""))
    const values = [`--append`, `--yes "quoted" $(whoami) \`id\` {{x}} 'y' \\n -- end`, "one\ntwo", "-h"]
    for (const r of await Promise.all(values.map((v, i) => run("hostile", ["--set", `amount=${v}`, "--group", `g${i}`], NO_PILL)))) expect(r.code, r.all).toBe(0)
    expect(typed().sort()).toEqual([...values].sort())
  }, 40_000)

  test.skipIf(!MAC)("asked once in the pill, before the first step, with the saved values filled in", async () => {
    bed.write("asked", EXPENSE.replace(/interceptor click.*\n/, "").replace(/# Done.*\n/, ""))
    bed.pill.click = () => { expect(bed.page.log).toEqual([]); return { do: "answer", answer: "yes", values: { amount: "22.10", other: "x" } } }
    const r = await run("asked")
    expect(r.code, r.all).toBe(0)
    expect(typed()).toEqual(["22.10"])
  }, 30_000)
})

describe("how it ends", () => {
  test("done, finished and not confirmed are three things, and the list says so", async () => {
    bed.write("good", `# Title: Good\n# Done when: New expense\n${PLAIN}`)
    bed.write("open", PLAIN)
    bed.write("nope", `# Done when: Never there\n${PLAIN}`)
    const [good, open, nope] = await Promise.all([run("good", ["--json"], NO_PILL), run("open", ["--json"], NO_PILL), run("nope", [], NO_PILL)])
    expect([good.code, open.code, nope.code], good.all + open.all + nope.all).toEqual([0, 0, 4])
    expect(nope.out).toContain('"Never there" is not there')
    expect(manifest(json(good).record)).toMatchObject({ kind: "run", macro: "good", title: "Good", result: "done", confirmed: true, claim: "New expense", steps: 2, level: "steps" })
    expect(manifest(json(open).record)).toMatchObject({ result: "finished", confirmed: false })
    const list = (await bed.cli(["macro", "list"])).out
    for (const line of [/^good .*Ran today$/m, /^open .*Not tried yet$/m, /^nope .*Needs a look$/m]) expect(list).toMatch(line)
    const [rename, status] = await Promise.all([bed.cli(["macro", "rename", "good", "better"]), bed.cli(["macro", "status"])])
    expect(rename.code).toBe(0)
    expect(status.out).toMatch(/nope {2}step 2\/2 {2}finished: /)
    expect(existsSync(join(bed.MACROS, "better.json"))).toBe(true)
    expect(existsSync(join(bed.MACROS, "good.json"))).toBe(false)
    expect((await bed.cli(["macro", "rm", "better"])).code).toBe(0)
    expect(existsSync(join(bed.MACROS, "better.json"))).toBe(false)
  }, 60_000)

  test("each step is in the record with its words, its command as run, where it was, and what came of it", async () => {
    bed.write("told", EXPENSE.replace("#", "#").replace('interceptor type', "#: label Type the amount\n#: said it changes\ninterceptor type").replace("interceptor click", "#: no-ask\ninterceptor click"))
    const r = await run("told", ["--set", "amount=7.50", "--json"], NO_PILL)
    expect(r.code, r.all).toBe(0)
    const { record } = json(r)
    const steps = entries(record)
    expect(steps.map(s => [s.n, s.label, s.code, s.where])).toEqual([[1, "Type the amount", 0, bed.page.url], [2, "Submit expense", 0, bed.page.url]])
    expect(steps[0]).toMatchObject({ said: "it changes", command: 'tab new "https://harbor.example/expenses/new"\nwait-stable\ntype -- "textbox:Amount" "7.50"' })
    expect(steps[0].at).toMatch(/[+-]\d\d:\d\d$/)
    expect(steps[1].picture).toBeUndefined()
    expect((await bed.cli(["macro", "status"])).out).toContain("told  step 2/2  done")
  }, 40_000)

  test("with pictures: one after every step, one before a step that asks, none of a password, and a reason when there is none", async () => {
    bed.write("shot", `# Keep: pictures\ninterceptor type "textbox:Amount" "1"\n#: ask\ninterceptor click "button:Meals"\n`)
    bed.page.controls.push("textbox:Password")
    bed.write("private", `# Keep: pictures\ninterceptor type "textbox:Password" "hunter2"\n`)
    bed.pill.click = () => ({ do: "answer", answer: "yes" })
    const env = MAC ? undefined : NO_PILL
    if (!MAC) bed.write("shot", bed.read("shot.plan").replace("#: ask\n", ""))
    const [shot, hidden] = await Promise.all([run("shot", ["--json"], env), run("private", ["--json"], env)])
    expect([shot.code, hidden.code], shot.all + hidden.all).toEqual([0, 0])
    const [one, two] = entries(json(shot).record)
    expect(one.picture).toMatchObject({ path: "pictures/1.jpg", kind: "page" })
    expect(two.picture).toMatchObject({ path: "pictures/2.jpg", kind: "page" })
    if (MAC) expect(two.before).toMatchObject({ path: "pictures/2-before.jpg" })
    expect(entries(json(hidden).record)[0]).toMatchObject({ note: expect.stringContaining("No picture of this step") })
    expect(entries(json(hidden).record)[0].picture).toBeUndefined()
    expect(existsSync(join(bed.MACROS, "shot.jpg"))).toBe(true)
    const { record } = json(shot), out = join(bed.TEMP, "proof.zip")
    const [show, verify, saved, records, detail] = await Promise.all([["show", "shot", "--json"], ["verify", record], ["export", record, "--out", out], ["records", "shot"], ["record", "show", record]].map(a => bed.cli(["macro", ...a])))
    expect(JSON.parse(show.out).data.steps[0].picture).toContain("pictures/1.jpg")
    expect([verify.code, saved.code, records.code, detail.code], verify.all + saved.all + records.all + detail.all).toEqual([0, 0, 0, 0])
    expect(verify.out).toContain("unchanged since it was sealed")
    expect(records.out).toContain(record)
    expect(detail.out).toContain("pictures/1.jpg")
    expect((await bed.cli(["macro", "verify", out])).code).toBe(0)
    // A session's own group is only a preference: a read in it may answer from the tab the person is looking at. Pictures name it outright.
    bed.page.actions = []
    const mine = await bed.cli(["macro", "run", "private"], { ...env, INTERCEPTOR_SESSION_ID: "a-session" })
    expect(mine.code, mine.all).toBe(0)
    const info = bed.page.actions.find(a => a.type === "page_info")!, step = bed.page.actions.find(a => a.type === "find_and_type")!
    expect(step.groupSoft).toBe(true)
    expect(info).toMatchObject({ group: step.group })
    expect(info.groupSoft).toBeUndefined()
    bed.page.screenshots = false
    const dark = await run("shot", ["--json", "--group", "dark"], env)
    expect(dark.code, dark.all).toBe(0)
    expect(entries(json(dark).record)[0].note).toContain("dom render returned no data")
  }, 60_000)

  test.skipIf(!MAC)("the real window is kept only when it paints and shows the run's tab before and after; a shot that is not kept leaves no file", async () => {
    bed.write("window", `# Keep: pictures\ninterceptor type "textbox:Merchant" "Deli"\n`)
    bed.page.frames = 18
    bed.pill.screen = true
    const real = await run("window", ["--json"])
    expect(entries(json(real).record)[0].picture).toMatchObject({ kind: "window" })
    // Another tab comes to the front while the shot is taken, and the page cannot be drawn either.
    bed.page.screenshots = false
    bed.pill.onShot = () => { bed.page.showing = 8 }
    const other = json(await run("window", ["--json"])).record
    expect(entries(other)[0].picture).toBeUndefined()
    expect(manifest(other).files.map((f: { path: string }) => f.path)).toEqual(["steps.jsonl"])
    bed.page.reset()
    const covered = json(await run("window", ["--json"])).record
    expect(entries(covered)[0].picture).toMatchObject({ kind: "page" })
    expect(manifest(covered).notSeen.join(" ")).toContain("redrawn")
  }, 60_000)

  test.skipIf(!MAC)("with video: the run's tab gets a window of its own behind the others, that window is filmed, and covered stretches are listed", async () => {
    bed.write("filmed", `# Keep: video\ninterceptor type "textbox:Merchant" "Deli"\ninterceptor click "button:Meals"\ninterceptor click "button:Meals"\n`)
    bed.page.frames = 18
    bed.pill.screen = true
    bed.page.slowMs = 1500
    setTimeout(() => { bed.page.frames = 0 }, 1500)
    const r = await run("filmed", ["--json"])
    expect(r.code, r.all).toBe(0)
    expect(bed.page.actions.find(a => a.type === "window_create")).toMatchObject({ moveTabId: 7, focused: false })
    expect(bed.page.actions.find(a => a.type === "window_resize")).toMatchObject({ windowId: 1, width: 1280 })
    expect(bed.pill.films.map(f => [f.op, f.recordOp, f.window])).toEqual([["start", undefined, 55], ["record", "start", undefined], ["record", "stop", undefined], ["stop", undefined, undefined]])
    expect(bed.pill.films[1]).toMatchObject({ media: true, maxLongEdge: 1280, fps: 5 })
    const m = manifest(json(r).record)
    expect(m.files.map((f: { path: string }) => f.path)).toContain("video.mp4")
    expect(m.video.marks.length).toBe(3)
    expect(m.video.covered.length).toBe(1)
    expect(m.notSeen.join(" ")).toContain("covered at times")
    expect(existsSync(join(bed.TEMP, "film.mp4"))).toBe(false)
    // No window to film is said, and is no reason to fail.
    const none = await run("filmed", ["--json", "--group", "b"], { INTERCEPTOR_BRIDGE_RUNTIME_DIR: undefined })
    expect(none.code, none.all).toBe(0)
    expect(manifest(json(none).record).notSeen.join(" ")).toContain("There is no video: a video needs the full install on a Mac")
  }, 60_000)

  test.skipIf(!MAC)("a window of another app in the same place is not the run's, not even for a page without a title", async () => {
    bed.write("place", `interceptor type "textbox:Merchant" "Deli"\n`)
    const at = { pid: 9, bounds: { x: 10, y: 20, w: 1280, h: 860 } }, listed = [{ id: 1, state: "normal", left: 10, top: 20, width: 1280, height: 860, tabs: [{ id: 7, title: "", active: true }] }]
    const shot: unknown[] = []
    bed.page.frames = 18
    for (const [title, window] of [["", { app: "Notes", bundleId: "com.example.notes", windowId: 77, title: "Notes" }], ["Notes", { app: "Notes", bundleId: "com.example.notes", windowId: 77, title: "Notes" }], ["", { app: "Google Chrome", bundleId: "com.google.Chrome", windowId: 88, title: "Payroll - Google Chrome" }]] as const) {
      bed.page.also = a => a.type === "window_list" ? { success: true, data: [{ ...listed[0], tabs: [{ id: 7, title, active: true }] }] } : undefined
      bed.pill.also = a => {
        if (a.type === "macos_macro" && a.sub === "front") return { success: true, data: { windows: [{ ...at, ...window }] } }
        if (a.type === "macos_screenshot" || a.type === "macos_stream" && a.op === "start") { shot.push(a.window); return { success: false, error: "not in this test" } }
      }
      for (const keep of ["pictures", "video"]) {
        const r = await run("place", ["--json", "--keep", keep])
        expect(r.code, r.all).toBe(0)
        expect(entries(json(r).record)[0].picture).toMatchObject({ kind: "page" })
        if (keep === "video") expect(manifest(json(r).record).notSeen.join(" ")).toContain("There is no video: the run's window could not be told apart from another")
      }
    }
    bed.page.also = undefined; bed.pill.also = undefined
    expect(shot).toEqual([])
  }, 90_000)

  test("a macro gets a tab group with its name, and its next run closes the tab the last good run opened, and only that one", async () => {
    bed.write("again", `# Done when: New expense\ninterceptor tab new "https://harbor.example/expenses/new"\n${PLAIN}`)
    const closed = () => bed.page.actions.filter(a => a.type === "tab_close").map(a => a.tabId)
    /** One run, in this tab, with these tabs in the browser. */
    const go = (tab: number, managed: typeof bed.page.managed = []) => { bed.page.tab = tab; bed.page.managed = managed; return bed.cli(["macro", "run", "again", "--json"], NO_PILL) }
    const mine = (id: number) => ({ id, url: bed.page.url, managed: true, group: "again" })
    const first = await go(21)
    expect(first.code, first.all).toBe(0)
    expect(bed.page.actions.find(a => a.type === "find_and_type")).toMatchObject({ group: "again" })
    // Still where the run left it. The new tab is open first.
    expect((await go(22, [mine(21), mine(30)])).code).toBe(0)
    expect(closed()).toEqual([21])
    expect(bed.page.actions.findIndex(a => a.type === "tab_close")).toBeGreaterThan(bed.page.actions.findLastIndex(a => a.type === "tab_create"))
    // The person went on in it, or took it out of the group: it is theirs now. And a tab that was used again is not closed.
    expect((await go(23, [{ ...mine(22), url: "https://harbor.example/other" }])).code).toBe(0)
    expect((await go(24, [{ ...mine(23), managed: false, group: null }])).code).toBe(0)
    expect((await go(24, [mine(24)])).code).toBe(0)
    // A run that was not confirmed leaves its tab to look at.
    bed.page.text = "Something else"
    expect((await go(25)).code).toBe(4)
    expect((await go(26, [mine(25)])).code).toBe(4)
    expect(closed()).toEqual([21])
  }, 60_000)

  test("--from goes on at that step in the tab that is there", async () => {
    bed.write("resume", `interceptor tab new "https://harbor.example/"\ninterceptor wait-stable\n${PLAIN}`)
    const [r, bad] = await Promise.all([run("resume", ["--from", "2"], NO_PILL), run("resume", ["--from", "3", "--group", "b"], NO_PILL)])
    expect(r.code, r.all).toBe(0)
    expect(bed.page.log.map(e => e.on)).toEqual(["button:Meals"])
    expect(bad.err).toContain("--from takes a step from 1 to 2")
  }, 30_000)

  test("--from goes on only in the tab the failed run left; --tab is the person's word", async () => {
    bed.write("left", `interceptor tab new "https://harbor.example/"\n${PLAIN}`)
    bed.page.controls = ["textbox:Merchant"]
    const first = await run("left", [], NO_PILL)
    expect([first.code, first.out.includes("macro run left --from 2\n")], first.all).toEqual([1, true])
    expect(JSON.parse(bed.read("left.json")).leftTab).toEqual({ tab: 7, group: "left" })
    bed.page.controls.push("button:Meals")
    bed.page.tab = 8
    const moved = await run("left", ["--from", "2"], NO_PILL)
    expect(moved.code, moved.all).toBe(1)
    expect(moved.err).toMatch(/ended in tab 7 of the group left, and tab 8 is on now\. Nothing was run\..*--tab <id>/)
    bed.page.also = a => a.type === "page_info" ? { success: false, error: "no tab with that id" } : undefined
    const closed = await run("left", ["--from", "2"], NO_PILL)
    bed.page.also = undefined
    expect(closed.err).toContain("ended in tab 7 of the group left, and that tab does not answer now (no tab with that id)")
    expect([closed.code, pressed()]).toEqual([1, []])
    expect((await run("left", ["--from", "2", "--tab", "8"], NO_PILL)).code).toBe(0)
    expect(pressed()).toEqual(["button:Meals"])
    // That one ended well and left nothing to go on from.
    expect(JSON.parse(bed.read("left.json")).leftTab).toBeUndefined()
    expect((await run("left", ["--from", "2"], NO_PILL)).code).toBe(0)
  }, 60_000)
})

describe("which browser, with more than one connected", () => {
  const TWO = `# Title: Two\n# Done when: Meals\ninterceptor tab new "https://harbor.example/expenses/new"\n${PLAIN}`
  const recordedIn = (browser: string) => TWO.replace("# Done when", `# Browser: ${browser}\n# Done when`)
  const went = () => [...new Set(bed.page.went)]
  beforeEach(() => { bed.page.text = "Meals" })

  test("the one it was recorded in: steps, pictures, finish check and the run list, also when it runs on its own", async () => {
    bed.write("both", recordedIn("work"))
    await bed.with("work", async () => {
      const r = await run("both", ["--json", "--keep", "pictures"], NO_PILL)
      expect(r.code, r.all).toBe(0)
      expect(bed.page.seen).toEqual(expect.arrayContaining(["tab_create", "find_and_type", "find_and_click", "screenshot", "wait_condition"]))
      expect(went()).toEqual(["work"])
      const alone = await run("both", ["--detach", "--json"], NO_PILL)
      expect(alone.code, alone.all).toBe(0)
      const row = async () => JSON.parse((await bed.cli(["macro", "status", json(alone).runId, "--json"])).out).data
      let now = await row()
      for (const end = Date.now() + 15_000; now.state === "running" && Date.now() < end; now = await row()) await Bun.sleep(100)
      expect(now).toMatchObject({ state: "done", context: "work" })
      expect(went()).toEqual(["work"])
      const from = await run("both", ["--from", "2", "--json"], NO_PILL)
      expect(from.code, from.all).toBe(0)
      expect(went()).toEqual(["work"])
    })
  }, 60_000)

  test("only a flag for this run sends it elsewhere, and the record says so; a variable set for a whole lane does not", async () => {
    bed.write("named", recordedIn("work"))
    const where = async (...how: Parameters<typeof run>) => {
      bed.page.went = []
      const r = await run(...how)
      expect(r.code, r.all).toBe(0)
      return { went: went(), notSeen: manifest(json(r).record).notSeen }
    }
    await bed.with("work", async () => {
      expect(await where("named", ["--context", "macro-bed", "--json"], NO_PILL)).toEqual({ went: ["macro-bed"], notSeen: ["Recorded in work. This run was in macro-bed."] })
      expect(await where("named", ["--json"], { ...NO_PILL, INTERCEPTOR_CONTEXT: "macro-bed" })).toEqual({ went: ["work"], notSeen: [] })
    })
  }, 60_000)

  test("when it is gone the run is refused in one plain line and nothing is sent, also with one other browser, a saved default or a variable", async () => {
    bed.write("gone", recordedIn("old laptop"))
    const config = join(bed.TEMP, "default.json")
    writeFileSync(config, JSON.stringify({ defaultContext: "macro-bed" }))
    const refused = async (args: string[], env = {}) => {
      const r = await run("gone", ["--json", ...args], { ...NO_PILL, ...env })
      expect(r.code, r.all).toBe(1)
      expect(JSON.parse(r.out).error).toBe("recorded in old laptop, which is not connected now; open it, pass --context <name>, or change it: interceptor macro set gone --browser <name>")
    }
    await refused([])
    await bed.with("work", () => Promise.all([refused(["--detach"]), refused([], { INTERCEPTOR_CONFIG: config }), refused([], { INTERCEPTOR_CONTEXT: "work" })]).then(() => {}))
    expect(went()).toEqual([])
    expect((await bed.cli(["macro", "set", "gone", "--browser", "macro-bed"])).code).toBe(0)
    expect((await run("gone", [], NO_PILL)).code).toBe(0)
    expect(went()).toEqual(["macro-bed"])
  }, 60_000)

  test("one that comes back a moment later, as after a restart of the daemon, is waited for", async () => {
    bed.write("back", recordedIn("work"))
    const p = run("back", [], NO_PILL)
    await Bun.sleep(900)
    await bed.with("work", async () => { const r = await p; expect(r.code, r.all).toBe(0); expect(went()).toEqual(["work"]) })
  }, 30_000)

  test("without the line it is as for any other command, and the hint to go on names the browser it was in", async () => {
    bed.write("plain", TWO)
    const one = await run("plain", [], NO_PILL)
    expect([one.code, one.err], one.all).toEqual([0, expect.not.stringContaining("warning")])
    await bed.with("work", async () => {
      const two = await run("plain", [], NO_PILL)
      expect(two.code).toBe(1)
      expect(two.all).toContain("multiple extensions connected")
      bed.write("halfway", recordedIn("work").replace("button:Meals", "button:Nowhere"))
      expect((await run("halfway", ["--context", "macro-bed"], NO_PILL)).out).toContain('macro run halfway --from 2 --context "macro-bed"\n')
      expect((await run("halfway", [], NO_PILL)).out).toContain("macro run halfway --from 2\n")
    })
  }, 60_000)

  test("macro set changes it and takes it away; show and list say it", async () => {
    bed.write("moved", TWO)
    const said = async () => [JSON.parse((await bed.cli(["macro", "show", "moved", "--json"])).out).data.browser, JSON.parse((await bed.cli(["macro", "list", "--json"])).out).data.find((m: any) => m.name === "moved").browser]
    expect(await said()).toEqual([undefined, undefined])
    expect((await bed.cli(["macro", "set", "moved", "--browser", "old laptop"])).code).toBe(0)
    expect(await said()).toEqual(["old laptop", "old laptop"])
    expect((await bed.cli(["macro", "set", "moved", "--keep", "steps"])).code).toBe(0)
    expect(await said()).toEqual(["old laptop", "old laptop"])
    expect((await bed.cli(["macro", "set", "moved", "--no-browser"])).code).toBe(0)
    expect(bed.read("moved.plan")).not.toContain("# Browser:")
  }, 30_000)
})

describe("the requests each step caused", () => {
  const SECRETS = /SECRET-(?:URL|BODY|HEADER)/
  /** The page's own log: a click finishes one request, and what the browser saw of another site's frame is there too. */
  const log: Array<Record<string, unknown>> = []
  const add = (url: string, more: Record<string, unknown> = {}) => log.push({ url, method: "GET", status: 200, type: "fetch", timestamp: Date.now(), body: "SECRET-BODY", requestHeaders: { authorization: "SECRET-HEADER" }, responseHeaders: { "set-cookie": "SECRET-HEADER" }, ...more })
  const asked = () => bed.page.seen.filter(t => t === "net_log").length
  beforeEach(() => {
    log.length = 0
    bed.page.also = a => {
      if (a.type === "net_log") return { success: true, data: log.filter(l => (l.timestamp as number) >= a.since) }
      if (a.type === "find_and_click" && /Submit/.test(JSON.stringify(a))) { add("https://harbor.example/api/expenses?access_token=SECRET-URL-1", { method: "POST", status: 201 }); add("https://ads.example/x.js", { type: "webrequest", source: "webrequest" }) }
      return undefined
    }
  })
  afterEach(() => { bed.page.also = undefined })

  test.skipIf(!MAC)("they are under their step in the entry, network.jsonl, the text and the exported page, masked, without bodies and headers", async () => {
    bed.write("requests", EXPENSE.replace("# Keep: steps\n", "# Keep: steps\n# Also: network\n").replace(/$/, 'interceptor click "button:Meals"\n'))
    // A page asks for news while the question waits, five seconds after the step: no step caused that.
    bed.pill.click = () => { add("https://harbor.example/api/news", { timestamp: Date.now() + 5000 }); return { do: "answer", answer: "yes" } }
    const r = await run("requests", ["--yes", "--json"])
    expect(r.code, r.all).toBe(0)
    const { record } = json(r), dir = join(bed.DATA, "records", bed.records().find(f => f.endsWith(record))!), post = { method: "POST", url: "https://harbor.example/api/expenses?access_token=[masked]", status: 201 }
    expect(JSON.parse((await bed.cli(["macro", "record", "show", record, "--json"])).out).data.steps.map((s: any) => s.net)).toEqual([[], [post], []])
    expect(readFileSync(join(dir, "network.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l))).toEqual([expect.objectContaining({ step: 2, ...post })])
    const zip = join(bed.TEMP, "requests.zip")
    const [show, saved, checked] = await Promise.all([["record", "show", record], ["export", record, "--out", zip], ["verify", record]].map(a => bed.cli(["macro", ...a])))
    expect([saved.code, checked.code], saved.all + checked.all).toEqual([0, 0])
    expect(show.out).toContain("POST https://harbor.example/api/expenses?access_token=[masked] 201")
    // Every line of a step stands under it, the commands before its own too.
    expect(show.out).toContain('\n     tab new "https://harbor.example/expenses/new"\n     wait-stable\n     type -- "textbox:Amount" "18.40"\n')
    expect(new TextDecoder().decode(readZip(zip).get("index.html"))).toContain("access_token=[masked], 201 Created</small>")
    for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file), "utf8")).not.toMatch(SECRETS)
    expect(show.all).not.toMatch(SECRETS)
  }, 60_000)

  test("only when the macro or the run says so", async () => {
    bed.write("quiet", PLAIN)
    const plain = await run("quiet", ["--json"], NO_PILL)
    expect([plain.code, asked()], plain.all).toEqual([0, 0])
    const once = await run("quiet", ["--json", "--network"], NO_PILL)
    expect([once.code, asked() > 0], once.all).toEqual([0, true])
    const before = asked()
    expect((await bed.cli(["macro", "set", "quiet", "--network"])).code).toBe(0)
    expect(bed.read("quiet.plan")).toStartWith("# Also: network\ninterceptor ")
    const off = await run("quiet", ["--json", "--no-network"], NO_PILL)
    expect([off.code, asked()], off.all).toEqual([0, before])
    expect((await bed.cli(["macro", "set", "quiet", "--no-network"])).code).toBe(0)
    expect(bed.read("quiet.plan")).not.toContain("# Also:")
  }, 60_000)

  test("an answer that comes after the page's own change is still under its step", async () => {
    bed.write("slow-answer", `# Also: network\n# Done when: Meals\n${PLAIN}`)
    const own = bed.page.also!
    bed.page.also = a => {
      if (a.type === "find_and_click") setTimeout(() => add("https://harbor.example/api/meals", { method: "POST", status: 201 }), 500)
      if (a.type === "wait_condition") return Bun.sleep(900).then(() => ({ success: true, data: { met: true, observed: "found" } }))
      return own(a)
    }
    const r = await run("slow-answer", ["--json"], NO_PILL)
    expect(r.code, r.all).toBe(0)
    expect(JSON.parse((await bed.cli(["macro", "record", "show", json(r).record, "--json"])).out).data.steps.map((s: any) => s.net)).toEqual([[], [{ method: "POST", url: "https://harbor.example/api/meals", status: 201 }]])
  }, 30_000)

  test("a page that does not give its log says so in the record, and the run goes on", async () => {
    bed.write("mute", PLAIN)
    bed.page.also = a => a.type === "net_log" ? { success: false, error: "no content script" } : undefined
    const r = await run("mute", ["--json", "--network"], NO_PILL)
    expect(r.code, r.all).toBe(0)
    expect(entries(json(r).record)[0]).toMatchObject({ outcome: "done" })
    expect(manifest(json(r).record).notSeen).toContain("The requests of step 1 could not be read.")
  }, 30_000)
})

describe("a proof never says that a step happened when it did not", () => {
  const FOUR = `# Title: Expense\ninterceptor tab new "https://harbor.example/expenses/new"\ninterceptor type "textbox:Merchant" "Deli"\ninterceptor click "button:Submit expense"\ninterceptor click "button:Meals"\ninterceptor click "button:Meals"\n`
  /** What each step's entry says, and the count of them all. */
  const said = async (id: string) => { const r = JSON.parse((await bed.cli(["macro", "record", "show", id, "--json"])).out).data; return { tally: r.tally as string, steps: r.steps.map((s: any) => [s.n, s.outcome, s.status].filter(x => x !== undefined)) } }

  test("a question nobody can answer: the same words in the entry, the text, the list and the exported page, one picture, and the rest only counted", async () => {
    bed.write("unasked", FOUR)
    const r = await run("unasked", ["--keep", "pictures", "--json"], NO_PILL)
    expect(r.code, r.all).toBe(3)
    const { record } = json(r), [, submit] = entries(record), words = "Not done: waited for an OK, and nobody was there to give it", tally = "1 of 4 steps done, 1 not done, 2 steps not run"
    expect(pressed()).toEqual([])
    expect(submit).toMatchObject({ n: 2, label: "Submit expense", outcome: "not done", why: "waited for an OK, and nobody was there to give it", command: "", picture: { path: "pictures/2-before.jpg" } })
    expect([submit.code, submit.before]).toEqual([undefined, undefined])
    expect(manifest(record)).toMatchObject({ steps: 1, total: 4, result: "stopped", picture: "pictures/1.jpg" })
    expect(manifest(record).files.map((f: { path: string }) => f.path)).toEqual(["pictures/1.jpg", "pictures/2-before.jpg", "steps.jsonl"])
    expect(await said(record)).toEqual({ tally, steps: [[1, "done"], [2, "not done", words]] })
    const zip = join(bed.TEMP, "unasked.zip")
    const [show, list, saved] = await Promise.all([["record", "show", record], ["records", "unasked"], ["export", record, "--out", zip]].map(a => bed.cli(["macro", ...a])))
    expect(show.out).toContain(`\nStopped before the end\n${tally}\n`)
    expect(show.out).toMatch(new RegExp(`  2  \\d\\d:\\d\\d:\\d\\d  Submit expense\\n     ${words}\\n`))
    expect(list.out).toContain("1 of 4 steps")
    expect(saved.code, saved.all).toBe(0)
    const page = new TextDecoder().decode(readZip(zip).get("index.html"))
    expect(page).toContain(`<li class="off"><b>2</b>Submit expense<small class="not">${words}</small></li>`)
    expect(page).toContain(`<li class="off">${tally}</li>`)
    expect(page).toContain(`<p class="not">${words}</p>`)
    expect(page.match(/<span>worked<\/span>/g)?.length).toBe(1)
    expect(page.match(/<article>/g)?.length).toBe(2)
    // The macro's own list of steps does not take the picture for one of that step having worked.
    const steps = JSON.parse((await bed.cli(["macro", "show", "unasked", "--json"])).out).data.steps
    expect([!!steps[0].picture, steps[1].picture]).toEqual([true, undefined])
  }, 60_000)

  test.skipIf(!MAC)("nobody answered in time, or Stop was pressed at the question", async () => {
    bed.write("late2", FOUR)
    const late = await run("late2", ["--json"], { INTERCEPTOR_MACRO_ANSWER_MS: "700" })
    bed.pill.click = () => ({ do: "answer", answer: "stop" })
    const stop = await run("late2", ["--json"])
    expect([late.code, stop.code], late.all + stop.all).toEqual([2, 2])
    expect((await said(json(late).record)).steps[1]).toEqual([2, "not done", "Not done: waited for an OK, and nobody answered in time"])
    expect((await said(json(stop).record)).steps[1]).toEqual([2, "not done", "Not done: waited for an OK, and the run was stopped instead"])
    expect(json(stop).line).toBe("Step 1 already happened. Nothing after that did.")
  }, 40_000)

  test("a step that is cut short may or may not have finished; between two steps nothing is cut short", async () => {
    bed.write("cut", `interceptor click "button:Meals"\ninterceptor click "button:Meals"\ninterceptor click "button:Meals"\n`)
    bed.write("pause", `interceptor click "button:Meals"\ninterceptor wait 6000\ninterceptor click "button:Meals"\n`)
    const signal = async (name: string, until: () => boolean) => { const p = bed.start(["macro", "run", name, "--group", name, "--json"], NO_PILL); expect(await bed.until(until)).toBe(true); await Bun.sleep(700); p.kill("SIGTERM"); return bed.ended(p) }
    bed.page.also = a => a.type === "wait" ? Bun.sleep(6000).then(() => ({ success: true, data: "waited" })) : undefined
    const paused = await signal("pause", () => bed.page.seen.includes("wait"))
    bed.page.also = undefined
    expect(paused.code, paused.all).toBe(143)
    expect(await said(json(paused).record)).toEqual({ tally: "1 of 2 steps done, 1 step not run", steps: [[1, "done"]] })
    expect(json(paused).line).toBe("Step 1 already happened. Nothing after that did.")
    bed.page.slowMs = 4000
    bed.page.seen = []
    const cut = await signal("cut", () => bed.page.seen.includes("find_and_click"))
    expect(await said(json(cut).record)).toEqual({ tally: "0 of 3 steps done, 1 may or may not have finished, 2 steps not run", steps: [[1, "unclear", "May or may not have finished: cut short when the run was ended"]] })
    expect(json(cut).line).toBe("Step 1 was cut short, so it may still finish on the page.")
    bed.page.seen = []
    const p = bed.start(["macro", "run", "cut", "--group", "cut", "--json"], NO_PILL)
    expect(await bed.until(() => bed.page.seen.includes("find_and_click"))).toBe(true)
    await bed.cli(["macro", "stop"])
    await bed.cli(["macro", "stop"])
    expect((await said(json(await bed.ended(p)).record)).steps).toEqual([[1, "unclear", "May or may not have finished: cut short by a second stop"]])
  }, 60_000)

  test("failed, not found, a page that did not open, and a wait that failed after a step that worked", async () => {
    bed.write("mixed", `interceptor click "button:Meals"\ninterceptor click "button:Broken"\ninterceptor click "button:Gone"\ninterceptor click "button:Meals"\ninterceptor wait --text "never" --timeout 100\n`)
    bed.page.also = a => a.name === "Broken" ? { success: false, error: "the page threw an error" } : a.type === "wait_condition" ? { success: false, error: "timed out waiting" } : undefined
    const mixed = await run("mixed", ["--keep-going", "--json"], NO_PILL)
    const { steps, tally } = await said(json(mixed).record)
    expect(steps).toEqual([[1, "done"], [2, "failed", "Failed: the page threw an error"], [3, "not done", 'Not done: "Gone" was not on the page'], [4, "done"]])
    expect(tally).toBe("2 of 4 steps done, 1 failed, 1 not done")
    expect(entries(json(mixed).record)[3].note).toStartWith("A wait after it failed: ")
    bed.write("closed", FOUR)
    bed.page.also = a => a.type === "tab_create" ? { success: false, error: "no window to open it in" } : undefined
    const closed = await run("closed", ["--json"], NO_PILL)
    bed.page.also = undefined
    expect(await said(json(closed).record)).toEqual({ tally: "0 of 4 steps done, 1 not done, 3 steps not run", steps: [[1, "not done", "Not done: opening the page failed: no window to open it in"]] })
    expect(json(closed).line).toBe("Opening the page failed: no window to open it in")
  }, 60_000)

  test("a new target that was not used; and a run that went on from a later step says so", async () => {
    bed.write("refused", FOUR.replace("interceptor click \"button:Submit", "#: no-ask\ninterceptor click \"button:Submit"))
    bed.page.controls = ["textbox:Merchant", "button:Send for approval", "button:Meals"]
    bed.agent("button:Send for approval")
    const r = await run("refused", ["--json"], NO_PILL), { record } = json(r)
    expect(r.code, r.all).toBe(3)
    expect((await said(record)).steps[1]).toEqual([2, "not done", 'Not done: "Submit expense" was not on the page, and "Send for approval", proposed in its place, was not used'])
    const later = json(await run("refused", ["--from", "3", "--json"], NO_PILL)).record
    expect(await said(later)).toEqual({ tally: "2 of 2 steps done", steps: [[3, "done"], [4, "done"]] })
    expect(manifest(later).notSeen).toContain("This run went on from step 3. The steps before it are not part of it.")
  }, 60_000)
})

describe("a target that is gone", () => {
  test("a page that was still loading gets another try, and the agent is not asked", async () => {
    bed.write("slowpage", PLAIN)
    bed.page.controls = ["textbox:Merchant"]
    const going = run("slowpage", [], NO_PILL)
    await bed.until(() => typed().length === 1)
    await Bun.sleep(900)
    bed.page.controls.push("button:Meals")
    const r = await going
    expect(r.code, r.all).toBe(0)
    expect(bed.askedAgent()).toBeUndefined()
  }, 30_000)

  test("with nobody there the run stops, presses nothing and says what it found; with nothing found it says what is missing", async () => {
    bed.write("changed", EXPENSE)
    bed.page.controls = ["textbox:Amount", "button:Send for approval", "button:Cancel"]
    bed.agent("button:Send for approval")
    bed.write("changed", EXPENSE.replace("interceptor click", "#: no-ask\ninterceptor click"))
    const r = await run("changed", ["--yes"], NO_PILL)
    expect(r.code, r.all).toBe(3)
    expect(r.all).toContain('"Submit expense" is gone. The button now says "Send for approval". Say whether that is the same thing')
    expect(pressed()).toEqual([])
    const given = JSON.parse(bed.askedAgent()!.split("<recorded-data>").at(-1)!.split("</recorded-data>")[0])
    expect(given.controls).toContain("button:Cancel")
    // With the agent switched off nothing is sent to it, and the run says what is missing.
    bed.agent("button:Send for approval")
    expect((await bed.cli(["macro", "use", "--no-describe"])).code).toBe(0)
    const off = await run("changed", ["--yes", "--group", "c"], NO_PILL)
    expect(off.code, off.all).toBe(1)
    expect(bed.askedAgent()).toBeUndefined()
    expect((await bed.cli(["macro", "use", "--describe"])).code).toBe(0)
    bed.agent(null)
    const none = await run("changed", ["--yes", "--group", "b"], NO_PILL)
    expect(none.code, none.all).toBe(1)
    expect(none.all).toContain("Submit expense")
    expect(none.all).toContain("--from 2")
    expect(pressed()).toEqual([])
  }, 60_000)

  test.skipIf(!MAC)("in a Mac app too: the agent picks among the app's own controls, in the spelling its steps use", async () => {
    bed.write("app", `# App: Notes\n#: no-ask\ninterceptor macos click "AXButton:Submit" --app "Notes"\n`)
    const clicks: unknown[] = []
    bed.pill.also = a => {
      if (a.type === "macos_find") return { success: true, data: a.query === "Send" ? [{ ref: "e4", role: "button", name: "Send" }] : [] }
      if (a.type === "macos_tree") return { success: true, data: `window "Notes"\n  [e4] button "Send"\n  [e5] menuitem "Close"` }
      if (a.type === "macos_click") { clicks.push(a.ref); return { success: true, data: "ax-pressed ref" } }
      return undefined
    }
    bed.agent("AXButton:Send")
    bed.pill.click = () => ({ do: "answer", answer: "update" })
    const r = await run("app")
    bed.pill.also = undefined
    expect(r.code, r.all).toBe(0)
    expect(clicks).toEqual(["e4"])
    expect(JSON.parse(bed.askedAgent()!.split("<recorded-data>").at(-1)!.split("</recorded-data>")[0]).controls.sort()).toEqual(["AXButton:Send", "AXMenuitem:Close"])
    expect(bed.pill.shows.find(s => s.ask)!.ask!.line).toBe('"Submit" is gone. The button now says "Send"')
    expect(bed.read("app.plan")).toContain('interceptor macos click "AXButton:Send" --app "Notes"')
  }, 40_000)

  test.skipIf(!MAC)("the tile and the record show where the new control is, and the tile stays there when the press takes it away", async () => {
    bed.write("tile", EXPENSE.replace("interceptor click", "#: no-ask\ninterceptor click").replace("# Keep: steps", "# Keep: pictures"))
    bed.page.controls = ["textbox:Amount", "button:Send for approval"]
    bed.agent("button:Send for approval")
    bed.pill.click = () => ({ do: "answer", answer: "once" })
    let leaves = false
    bed.page.also = a => a.type === "semantic_resolve" ? (a.name === "Send for approval" && !(leaves && pressed().length) || a.name === "Amount" ? { success: true, data: { ref: a.name } } : { success: false, error: "no control" })
      : a.type === "rect" ? { success: true, data: { left: a.ref === "Amount" ? 100 : 400, top: 300, width: 80, height: 40 } }
      : a.type === "get_page_dimensions" ? { success: true, data: { viewportWidth: 1000, viewportHeight: 800 } } : undefined
    const spot = { x: 0.4, w: 0.08, across: 1000 }
    const r = await run("tile", ["--yes", "--json"])
    expect(r.code, r.all).toBe(0)
    expect(entries(json(r).record)[1].picture.spot).toMatchObject(spot)
    expect(JSON.parse(bed.read("tile.json")).shot).toMatchObject(spot)
    leaves = true
    bed.page.log = []
    const gone = await run("tile", ["--yes", "--json"])
    bed.page.also = undefined
    expect(gone.code, gone.all).toBe(0)
    expect(entries(json(gone).record)[1].picture.spot).toBeUndefined()
    expect(JSON.parse(bed.read("tile.json")).shot).toMatchObject(spot)
  }, 60_000)

  test.skipIf(!MAC)("the person picks once or update; an update changes one line, after the new target worked, and keeps the old file", async () => {
    const text = EXPENSE.replace("interceptor click", "#: no-ask\ninterceptor click").replace("# Keep: steps", "# Keep: pictures")
    bed.write("fixed", text)
    bed.page.controls = ["textbox:Amount", "button:Send for approval"]
    bed.agent("button:Send for approval")
    bed.pill.click = () => ({ do: "answer", answer: "once" })
    const once = await run("fixed", ["--yes", "--json"])
    expect(once.code, once.all).toBe(0)
    expect(pressed()).toEqual(["button:Send for approval"])
    expect(bed.read("fixed.plan")).toBe(text)
    const q = bed.pill.shows.find(s => s.ask)!.ask!
    expect(q).toMatchObject({ kind: "repair", yes: "Use it and update the macro" })
    expect(q.now!.picture).toContain("2-before.jpg")
    expect(entries(json(once).record)[1]).toMatchObject({ command: expect.stringContaining("Send for approval"), note: expect.stringContaining("the person chose to use it once") })

    bed.pill.click = () => ({ do: "answer", answer: "update" })
    const update = await run("fixed", ["--yes"])
    expect(update.code, update.all).toBe(0)
    expect(bed.read("fixed.plan").split("\n").filter(l => !text.split("\n").includes(l))).toEqual(['interceptor click "button:Send for approval"'])
    expect(bed.read("fixed.plan.bak")).toBe(text)
  }, 60_000)

  test.skipIf(!MAC)("another macro that got the name while the question was up is left as it is, and the run is not counted for it", async () => {
    const plan = (saved: string) => `# Macro: monthly\n# Source session: ${saved}\n# Saved: ${saved}\n${PLAIN}`, other = plan("two")
    bed.write("monthly", plan("one"))
    bed.page.controls = ["textbox:Merchant", "button:Lunch"]
    bed.agent("button:Lunch")
    bed.pill.click = () => {
      renameSync(join(bed.MACROS, "monthly.plan"), join(bed.MACROS, "monthly-old.plan"))
      bed.write("monthly", other)
      return { do: "answer", answer: "update" }
    }
    const r = await run("monthly", ["--yes"])
    expect(r.code, r.all).toBe(0)
    expect(pressed()).toEqual(["button:Lunch"])
    expect(r.out).toContain("'monthly' was not updated: it was changed, or another macro got its name, while this ran")
    expect(r.out).toContain("'monthly' is no longer the macro this run began with, so the run was not counted for it")
    expect(bed.read("monthly.plan")).toBe(other)
    expect(readdirSync(bed.MACROS).filter(f => f.startsWith("monthly")).sort()).toEqual(["monthly-old.plan", "monthly.plan"])
  }, 40_000)

  test("a macro that was only changed while it ran still gets the count", async () => {
    const text = `# Macro: edited\n# Saved: one\n${PLAIN}`
    bed.write("edited", text)
    bed.page.slowMs = 700
    const going = run("edited", [], NO_PILL)
    await bed.until(() => typed().length === 1)
    bed.write("edited", text.replace("# Saved: one\n", "# Saved: one\n# Title: New\n"))
    expect((await going).code).toBe(0)
    expect(JSON.parse(bed.read("edited.json")).uses).toBe(1)
  }, 30_000)

  test.skipIf(!MAC)("a named Mac control that is not there, or is there twice, answers in JSON when asked to", async () => {
    let found: unknown[] = []
    bed.pill.also = a => a.type === "macos_find" ? { success: true, data: found } : undefined
    const click = (...more: string[]) => bed.cli(["macos", "click", "AXButton:Send", "--app", "Notes", ...more])
    const none = await click("--json"), plain = await click()
    found = [{ ref: "e1", role: "button", name: "Send" }, { ref: "e2", role: "button", name: "Send" }]
    const two = await click("--json")
    bed.pill.also = undefined
    expect([none.code, JSON.parse(none.out)]).toEqual([1, { success: false, error: "no control is exactly AXButton:Send in Notes; nothing was sent" }])
    expect([two.code, JSON.parse(two.out)]).toEqual([1, { success: false, error: expect.stringContaining("2 controls are AXButton:Send") }])
    expect([plain.code, plain.out, plain.err.trim()]).toEqual([1, "", "error: no control is exactly AXButton:Send in Notes; nothing was sent"])
  }, 30_000)
})

describe("stopping", () => {
  const SLOW = `interceptor click "button:Meals"\n`.repeat(3)
  const controlFile = (): string => join(bed.DATA, "active", bed.active().find(f => f.endsWith(".control"))!)

  test("a stop that comes while the next step is made ready is a stop before it", async () => {
    bed.write("between", SLOW)
    let told = false
    bed.page.also = a => {
      if (a.type !== "page_info" || told || pressed().length !== 1) return undefined
      told = true
      bed.order({ control: controlFile() }, { do: "stop" })
      return Bun.sleep(600).then(() => ({ success: true, data: { url: bed.page.url }, tabId: 7 }))
    }
    const r = await run("between", [], NO_PILL)
    bed.page.also = undefined
    expect(told).toBe(true)
    expect(r.code, r.all).toBe(2)
    expect(pressed().length).toBe(1)
  }, 40_000)

  test("a pause while a missing control is waited for holds the next try", async () => {
    bed.write("waits", `interceptor click "button:Meals"\n`)
    bed.page.controls = []
    const p = bed.start(["macro", "run", "waits", "--group", "waits"], NO_PILL)
    expect(await bed.until(() => bed.page.seen.includes("find_and_click"))).toBe(true)
    bed.order({ control: controlFile() }, { do: "pause" })
    bed.page.controls = ["button:Meals"]
    await Bun.sleep(2500)
    expect(pressed()).toEqual([])
    bed.order({ control: controlFile() }, { do: "resume" })
    const r = await bed.ended(p)
    expect(r.code, r.all).toBe(0)
    expect(pressed().length).toBe(1)
  }, 40_000)

  test.skipIf(!MAC)("a helper app that stops answering does not keep a question open for ever", async () => {
    bed.write("mute", EXPENSE)
    bed.pill.mute = true
    const r = await run("mute", ["--yes"])
    expect(r.code, r.all).toBe(3)
    expect(pressed()).toEqual([])
  }, 30_000)

  test("pause and resume through the control file alone hold the run and let it go on", async () => {
    bed.write("held", SLOW)
    bed.page.slowMs = 500
    const p = bed.start(["macro", "run", "held", "--group", "held"], NO_PILL)
    expect(await bed.until(() => bed.active().some(f => f.endsWith(".control")))).toBe(true)
    const control = join(bed.DATA, "active", bed.active().find(f => f.endsWith(".control"))!)
    bed.order({ control }, { do: "pause" })
    await Bun.sleep(2500)
    const held = pressed().length
    expect(held).toBeLessThan(3)
    expect((await bed.cli(["macro", "status"])).out).toMatch(/held {2}step \d\/3 {2}paused/)
    expect(pressed().length).toBe(held)
    bed.order({ control }, { do: "resume" })
    const r = await bed.ended(p)
    expect(r.code, r.all).toBe(0)
    expect(pressed().length).toBe(3)
  }, 40_000)

  test("one stop lets the step in flight finish; a second one ends it", async () => {
    bed.write("twice", SLOW)
    bed.page.slowMs = 4000
    const p = bed.start(["macro", "run", "twice", "--group", "twice"], NO_PILL)
    expect(await bed.until(() => bed.page.seen.includes("find_and_click"))).toBe(true)
    const id = bed.active().find(f => f.endsWith(".control"))!.replace(".control", "")
    const at = Date.now()
    expect((await bed.cli(["macro", "stop", id])).out).toContain("stopping")
    expect(p.exitCode).toBeNull()
    expect((await bed.cli(["macro", "stop"])).out).toContain("stopping")
    const r = await bed.ended(p)
    expect(r.code, r.all).toBe(2)
    expect(Date.now() - at).toBeLessThan(3900)
    expect(r.out).toContain("Step 1 was cut short, so it may still finish on the page.")
    expect(bed.records().some(f => f.includes("twice"))).toBe(true)
  }, 40_000)

  test("--detach answers at once with the id; a run that was killed leaves nothing behind for the next command", async () => {
    bed.write("alone", SLOW)
    bed.page.slowMs = 1500
    const started = await run("alone", ["--detach", "--json"], NO_PILL)
    expect(started.code, started.all).toBe(0)
    const { runId } = json(started)
    expect(bed.active()).toContain(`${runId}.json`)
    const entry = JSON.parse(readFileSync(join(bed.DATA, "active", `${runId}.json`), "utf8"))
    // The id is given before the record is opened. Killed in between, a run has written nothing, and there is nothing to seal.
    const open = (): boolean => existsSync(join(bed.DATA, "records")) && readdirSync(join(bed.DATA, "records")).some(f => f.includes("-alone-") && existsSync(join(bed.DATA, "records", f, "open.json")))
    expect(await bed.until(open)).toBe(true)
    process.kill(entry.pid, "SIGKILL")
    writeFileSync(join(bed.DATA, "active", `${runId}.json.tmp`), "{")
    await bed.until(() => { try { process.kill(entry.pid, 0); return false } catch { return true } })
    // Its tab group is free at once, and nothing says it is still running.
    bed.write("next", PLAIN)
    bed.page.slowMs = 0
    const next = await run("next", ["--group", "alone"], NO_PILL)
    expect(next.code, next.all).toBe(0)
    expect(bed.active()).toEqual([])
    expect((await bed.cli(["macro", "status"])).out).toMatch(new RegExp(`${runId} {2}alone {2}step \\d/3 {2}failed: its process ended`))
    expect((await bed.cli(["macro", "stop"])).err).toContain("no macro run is active")
    const refused = await run("missing", ["--detach"], NO_PILL)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("no macro named 'missing'")
    // The next run sealed what the killed one had written.
    expect(bed.records().some(f => f.includes("alone"))).toBe(true)
  }, 60_000)

  test.skipIf(!MAC)("the video of a run that was killed is ended by the next command", async () => {
    bed.write("filmed", SLOW)
    bed.pill.screen = true
    bed.page.slowMs = 1500
    const { runId } = json(await run("filmed", ["--detach", "--json", "--keep", "video"]))
    const state = (): any => JSON.parse(readFileSync(join(bed.DATA, "active", `${runId}.json`), "utf8"))
    expect(await bed.until(() => state().heard?.[0]?.sid === "s1")).toBe(true)
    expect(bed.pill.films.some(f => f.op === "stop")).toBe(false)
    const { pid } = state()
    process.kill(pid, "SIGKILL")
    await bed.until(() => { try { process.kill(pid, 0); return false } catch { return true } })
    await bed.cli(["macro", "status"])
    expect(bed.pill.films.at(-1)).toMatchObject({ op: "stop", sid: "s1" })
    expect(bed.active()).toEqual([])
  }, 40_000)

  // Last: it takes the daemon away.
  test("a stop through the control file works with the daemon gone", async () => {
    bed.write("orphan", SLOW)
    bed.page.slowMs = 1500
    const p = bed.start(["macro", "run", "orphan", "--group", "orphan"], NO_PILL)
    expect(await bed.until(() => bed.page.seen.includes("find_and_click"))).toBe(true)
    bed.daemon.kill("SIGKILL")
    await bed.daemon.exited
    const control = join(bed.DATA, "active", bed.active().find(f => f.endsWith(".control"))!)
    bed.order({ control }, { do: "stop" })
    const r = await bed.ended(p)
    expect(r.code, r.all).not.toBe(0)
    expect(pressed().length).toBeLessThanOrEqual(1)
    expect(bed.active()).toEqual([])
  }, 40_000)
})
