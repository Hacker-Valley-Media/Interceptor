// \`macro record\` through the real CLI and daemon: whose tab, what is refused, what is left behind.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { filmLeft } from "../cli/macro/native"
import { deleteDraft, writeDraft, type Draft } from "../cli/macro/draft"
import { discardRecording, moveFile, recordingState } from "../cli/macro/record"
import { targetGone } from "../cli/macro/repair"
import { readRecord } from "../cli/macro/sealed-records"
import { macroBed } from "./helpers/macro-bed"

let bed: Awaited<ReturnType<typeof macroBed>>
beforeAll(async () => { bed = await macroBed() }, 30_000)
afterAll(async () => { await bed?.close() })

const URL = "https://harbor.example/expenses/new", BOUNDS = { x: 100, y: 80, w: 1000, h: 800 }
let sid = "", seq = 0, clock = 0
/** What the page says of itself. */
const site = { url: URL, old: false, managed: false, hides: true as boolean | undefined, frames: 20, title: "New expense - Harbor", active: true, asked: [] as Array<Record<string, any>> }
const front = { app: "Google Chrome", bundleId: "com.google.Chrome", pid: 1, windowId: 55, title: "New expense - Harbor", bounds: BOUNDS }

beforeEach(async () => {
  bed.page.reset(); bed.pill.reset(); sid = crypto.randomUUID(); seq = 0; clock = Date.now()
  Object.assign(site, { url: URL, old: false, managed: false, hides: true, frames: 20, active: true, asked: [] })
  bed.page.also = a => {
    if (/^monitor_|^tab_|^evaluate/.test(a.type)) site.asked.push(a)
    switch (a.type) {
      case "window_list": return { success: true, data: [{ id: 1, state: "normal", left: BOUNDS.x, top: BOUNDS.y, width: BOUNDS.w, height: BOUNDS.h, tabs: [{ id: 7, url: site.url, title: site.title, active: site.active }, { id: 8, url: "https://mail.example/", title: "Mail", active: !site.active }] }] }
      case "tab_list": return { success: true, data: [{ id: 7, url: URL, title: site.title, active: true, managed: site.managed }] }
      // The words of the 2.1.34 page script for a question it does not know.
      case "painted_frames": if (site.old || !/^http/.test(site.url)) return { success: false, error: site.old ? "unknown action type: painted_frames" : "content script not responding" }; return { success: true, data: { frames: site.frames } }
      case "extract_text": return { success: true, data: bed.page.text }
      case "monitor_start": bed.tell({ event: "mon_start", sid, s: seq++, t: Date.now(), tid: 7, url: URL, ins: a.instruction }); return { success: true, data: { sessionId: sid, tabId: 7, url: URL, ...(site.hides ? { hidesPasswords: true } : {}) } }
      case "monitor_stop": bed.tell({ event: "mon_stop", sid, s: seq++, t: Date.now(), tid: 7 }); return { success: true, data: { sessionId: sid } }
      case "monitor_pause": case "monitor_resume": return { success: true, data: {} }
    }
  }
  bed.pill.also = a => a.type === "macos_macro" && a.sub === "front" ? { success: true, data: { window: front, windows: [front] } } : undefined
  await bed.cli(["macro", "record", "discard"])
})

const field = (name: string, role: string): Record<string, unknown> => ({ r: role, n: name, q: `${role}:${name}`, tr: true, tid: 7, doc: "d1", box: [10, 20, 100, 30, 1000, 700, 0, 100] })
const did = (event: string, more: Record<string, unknown>): void => bed.tell({ event, sid, s: seq++, t: (clock = Math.max(clock + 5, Date.now())), ...more })
const start = (...more: string[]) => bed.cli(["macro", "record", "start", "--tab", "front", "--any-tab", "--json", ...more])
const data = (out: string): any => JSON.parse(out).data

test("a film on another disk is copied and the first one goes; any other failure is said", () => {
  const from = join(bed.TEMP, "from.mp4"), to = join(bed.TEMP, "to.mp4"), refuse = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
  writeFileSync(from, "film")
  expect(() => moveFile(from, to, refuse("EACCES"))).toThrow("EACCES")
  moveFile(from, to, refuse("EXDEV"))
  expect([existsSync(from), readFileSync(to, "utf8")]).toEqual([false, "film"])
})

describe("what is thrown away stays away", () => {
  const saved = process.env.INTERCEPTOR_DATA_DIR, id = "r0a1b2c3d", at = (name: string) => join(bed.TEMP, "own", name)
  beforeEach(() => { process.env.INTERCEPTOR_DATA_DIR = join(bed.TEMP, "own"); mkdirSync(at("active"), { recursive: true }) })
  afterEach(() => { if (saved === undefined) delete process.env.INTERCEPTOR_DATA_DIR; else process.env.INTERCEPTOR_DATA_DIR = saved; rmSync(at(""), { recursive: true, force: true }) })

  test("better step names that arrive while the recording is thrown away do not bring it back", () => {
    const draft = { id, title: "Task", steps: [], text: "" } as unknown as Draft
    expect([writeDraft(draft), writeDraft(draft, true), existsSync(at(`drafts/${id}.json`))]).toEqual([true, true, true])
    // It goes after the folder was looked through, and before the new words are in place.
    const late = Object.defineProperty({ ...draft }, "title", { enumerable: true, get: () => { deleteDraft(id); return "Renamed" } })
    expect(writeDraft(late, true)).toBe(false)
    expect(readdirSync(at("drafts"))).toEqual([])
  })

  // As Windows writes it: no start time. The number belongs to a program that is no recorder.
  test("a recording whose process gives no answer and has no start time can be thrown away", async () => {
    const entry = (more: object): void => { writeFileSync(at(`active/${id}.control`), ""); writeFileSync(at(`active/${id}.json`), JSON.stringify({ id, kind: "recording", phase: "recording", line: "", what: "Task", steps: 0, pid: process.pid, born: "", heard: [], ...more })) }
    entry({ phase: "finishing" }) // it took an order, so it is there
    await expect(discardRecording(id, 100)).rejects.toThrow("has not ended yet")
    if (process.platform !== "win32") {
      const born = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, LC_ALL: "C" } }).stdout.toString().trim()
      entry({ born })
      await expect(discardRecording(id, 100)).rejects.toThrow("has not ended yet")
    }
    entry({}); mkdirSync(at(`active/${id}-pictures`))
    expect(await discardRecording(id, 100)).toBe(id)
    expect(recordingState()).toEqual({ active: false })
    // The order stays for a recorder that was only held up.
    expect([readdirSync(at("active")), readFileSync(at(`active/${id}.control`), "utf8")]).toEqual([[`${id}.control`], '{"do":"discard"}\n'])
  })
})

test("only a command that acts on one control is taken for not done by what it says", () => {
  const said = 'Error: no element matching button:Next'
  expect([["click", "button:Next"], ["--json", "select", "combobox:Meal", "ml"], ["macos", "click", "AXButton:Next"], ["macos", "--json", "click", "AXButton:Next"]].map(a => targetGone(a, said))).toEqual([true, true, true, true])
  expect([["eval", "--main", "send()"], ["macos", "script", "x"], ["wait", "--text", "a"]].map(a => targetGone(a, said))).toEqual([false, false, false])
})

describe.skipIf(process.platform !== "darwin")("recording the tab in front", () => {
  test("from start to a saved macro, and nothing is left behind", async () => {
    const started = await start("--network")
    expect(started.code, started.all).toBe(0)
    const { id } = data(started.out)
    expect(statSync(join(bed.DATA, "active", `${id}.json`)).mode & 0o777).toBe(0o600)
    did("click", field("Merchant", "textbox")); did("input", { ...field("Merchant", "textbox"), v: "Blue Bottle" })
    await Bun.sleep(400)
    bed.page.text = "New expense\nSent for approval. Report 2291"
    did("click", field("Submit expense", "button"))
    expect(await bed.until(() => bed.pill.last()?.line === "Submit expense")).toBe(true)
    expect(bed.pill.last()).toMatchObject({ kind: "recording", phase: "recording", steps: 2, source: "tab" })
    const second = await start()
    expect(second.code).toBe(1)
    expect(second.all).toContain("a recording is already going on")

    const stopped = await bed.cli(["macro", "record", "stop", "--json"])
    const draft = data(stopped.out)
    expect(draft.steps.map((s: any) => [s.n, s.label, s.ask])).toEqual([[1, "Type Blue Bottle in Merchant", false], [2, "Submit expense", true]])
    expect(draft).toMatchObject({ id, name: "submit-expense", app: "Harbor", doneWhen: "Sent for approval", by: "rules" })
    expect(draft.text).toBeUndefined()
    expect(bed.records()).toHaveLength(1)

    const saved = await bed.cli(["macro", "save", id, "--title", "File an expense", "--input", "1", "--json"])
    expect(data(saved.out)).toEqual({ name: "file-an-expense", title: "File an expense", warnings: [] })
    const plan = bed.read("file-an-expense.plan")
    for (const line of ["# Macro: file-an-expense", "# Title: File an expense", "# App: Harbor", "# Input: merchant | Merchant | Blue Bottle", "# Done when: Sent for approval", 'interceptor type "textbox:Merchant" "{{merchant}}"', 'interceptor click "button:Submit expense"']) expect(plan).toContain(line)
    expect(await bed.until(() => !bed.active().length)).toBe(true)
    expect(readdirSync(join(bed.DATA, "drafts"))).toEqual([])
    expect((await bed.cli(["macro", "list"])).out).toContain("Not tried yet")
  }, 40_000)

  test("a macro that is replaced keeps nothing of the runs of the one before it", async () => {
    const { id } = data((await start()).out)
    did("click", field("Meals", "button"))
    expect(await bed.until(() => bed.pill.last()?.steps === 1)).toBe(true)
    await bed.cli(["macro", "record", "stop", "--json"])
    bed.write("again", 'interceptor click "button:Old"\n')
    writeFileSync(join(bed.MACROS, "again.json"), JSON.stringify({ uses: 4, tried: true, lastRecord: "deadbeef", lastRun: "2026-12-01T10:00:00Z", lastResult: "done", lastTab: { tab: 3, url: URL } }))
    const saved = await bed.cli(["macro", "save", "again", id, "--force", "--json"])
    expect(saved.code, saved.all).toBe(0)
    expect(Object.keys(JSON.parse(bed.read("again.json"))).filter(k => k.startsWith("last"))).toEqual([])
  }, 40_000)

  test.each(["pause", "pause and resume"])("a %s while a picture is being taken keeps neither the picture nor the page's text", async how => {
    const base = bed.page.also!
    let paused = 0
    bed.page.also = a => {
      if (a.type === "screenshot" && !paused) {
        paused = Date.now()
        bed.order({ control: join(bed.DATA, "active", bed.active().find(f => f.endsWith(".control"))!) }, { do: "pause" })
        if (how !== "pause") setTimeout(() => bed.order({ control: join(bed.DATA, "active", bed.active().find(f => f.endsWith(".control"))!) }, { do: "resume" }), 300)
        return Bun.sleep(700).then(() => { bed.page.seen.length = 0; return { success: true, data: { dataUrl: `data:image/jpeg;base64,${Buffer.from("x").toString("base64")}`, width: 1, height: 1 } } })
      }
      return base(a)
    }
    await start("--keep", "pictures")
    did("click", field("Meals", "button"))
    expect(await bed.until(() => paused)).toBe(true)
    await Bun.sleep(2000)
    expect(bed.page.seen.filter(t => /screenshot|extract_text/.test(t))).toEqual([])
    const folder = bed.active().find(f => !/\.(?:json|control)$/.test(f))!
    expect(readdirSync(join(bed.DATA, "active", folder))).toEqual([])
    bed.page.also = base
    await bed.cli(["macro", "record", "discard"])
  }, 40_000)

  test("the macro says which browser it was recorded in, also when nobody had to name it, and runs there with no flag", async () => {
    let meanwhile = async (stop: () => Promise<unknown>): Promise<unknown> => stop()
    let saved: string[] = []
    const recorded = async (...how: string[]): Promise<string> => {
      sid = crypto.randomUUID()
      const { id } = data((await bed.cli(["macro", "record", "start", "--tab", "7", "--any-tab", "--json", ...how])).out)
      did("click", field("Meals", "button"))
      expect(await bed.until(() => bed.pill.last()?.id === id && bed.pill.last()?.steps === 1)).toBe(true)
      await meanwhile(() => bed.cli(["macro", "record", "stop"]))
      return data((await bed.cli(["macro", "save", id, "--json", ...saved])).out).name
    }
    expect(bed.read(`${await recorded()}.plan`)).toContain("\n# Browser: macro-bed\n")
    await bed.with("work", async () => {
      const name = await recorded("--context", "work")
      expect(bed.read(`${name}.plan`)).toContain("\n# Browser: work\n")
      bed.page.went = []
      const r = await bed.cli(["macro", "run", name, "--json"], { INTERCEPTOR_MACRO_PILL: "0" })
      expect(r.code, r.all).toBe(0)
      expect([...new Set(bed.page.went)]).toEqual(["work"])
    })
    // One that nobody gave a name gets a new number when its extension is installed again. While it is the only one, that must not lock its macros out.
    const number = crypto.randomUUID()
    let kept = ""
    await bed.alone(number, async () => { kept = await recorded(); expect(bed.read(`${kept}.plan`)).not.toContain("# Browser:") })
    // Another one can be signed in as somebody else, so the person says yes to it, once.
    const other = crypto.randomUUID(), pressed = () => bed.page.log.filter(e => e.kind === "click").length, before = pressed()
    await bed.alone(other, async () => {
      const go = (...how: string[]) => bed.cli(["macro", "run", kept, ...how], { INTERCEPTOR_MACRO_PILL: "0" })
      const nobody = await go("--yes")
      expect([nobody.code, pressed() - before], nobody.all).toEqual([3, 0])
      expect(nobody.out).toMatch(new RegExp(`recorded in another browser .* --context "?${other}`))
      expect((await go("--context", other)).code).toBe(0)
      expect((await go()).code).toBe(3)
      if (process.platform === "darwin") {
        bed.pill.click = () => ({ do: "answer", answer: "yes" })
        expect((await bed.cli(["macro", "run", kept])).code).toBe(0)
        expect(bed.pill.shows.findLast(s => s.ask?.kind === "start")!.ask!.line).toContain("was recorded in another browser. Run it in this one?")
        expect((await go()).code).toBe(0)
      }
    })
    // Taken off by the person, it runs anywhere.
    expect((await bed.cli(["macro", "set", kept, "--no-browser"])).code).toBe(0)
    await bed.alone(crypto.randomUUID(), async () => { const r = await bed.cli(["macro", "run", kept], { INTERCEPTOR_MACRO_PILL: "0" }); expect(r.code, r.all).toBe(0) })
    // The same when it is said at the save.
    saved = ["--no-browser"]
    await bed.alone(number, async () => { kept = await recorded() })
    saved = []
    await bed.alone(crypto.randomUUID(), async () => { const r = await bed.cli(["macro", "run", kept], { INTERCEPTOR_MACRO_PILL: "0" }); expect(r.code, r.all).toBe(0) })
    // Right after a restart of the daemon it can look like the only one: the others come back while it records.
    meanwhile = stop => bed.with("back late", async () => { await stop() })
    await bed.alone(number, async () => expect(bed.read(`${await recorded()}.plan`)).toContain(`\n# Browser: ${number}\n`))
    meanwhile = stop => stop()
    await bed.with(number, async () => expect(bed.read(`${await recorded("--context", number)}.plan`)).toContain(`\n# Browser: ${number}\n`))
  }, 40_000)

  test("the person's own tab needs --any-tab from a command line; a tab in Interceptor's groups does not", async () => {
    const no = await bed.cli(["macro", "record", "start", "--tab", "front"])
    expect(no.code).toBe(1)
    expect(no.all).toContain("add --any-tab")
    expect(site.asked.some(a => a.type === "monitor_start")).toBe(false)
    site.managed = true
    expect((await bed.cli(["macro", "record", "start", "--tab", "front"])).code).toBe(0)
  }, 40_000)

  test("a window that is not the connected browser is refused, also when that browser lies behind it in the same place", async () => {
    site.frames = 0
    const behind = await start()
    expect(behind.code).toBe(1)
    expect(behind.all).toContain("is not a connected browser")
    expect(site.asked.some(a => a.type === "monitor_start")).toBe(false)
  }, 40_000)

  test("right after an update, a browser that still runs the older extension is told so, not called unconnected", async () => {
    site.old = true
    site.hides = undefined
    for (const source of [["--tab", "front"], ["--screen"], ["--window", "front"]]) {
      const old = await bed.cli(["macro", "record", "start", ...source, "--any-tab", "--json"])
      expect(old.code).toBe(1)
      expect(JSON.parse(old.out).error, source.join(" ")).toMatch(/reload the extension.*reload the tab/i)
      expect(old.all).not.toContain("not a connected browser")
    }
    expect(site.asked.some(a => a.type === "monitor_start")).toBe(false)
  }, 40_000)

  test("in Safari an older extension needs its own package: a reload would not change it", async () => {
    const page = bed.page.also!, right = /Install the Interceptor Safari package that belongs to this version \(Interceptor-Safari-\d+\.\d+\.\d+\.pkg\), then reload the tab/
    // Safari is the one in front; the other browser shows no window there.
    bed.page.also = (a, tab) => a.type === "window_list" && bed.page.went.at(-1) !== "safari" ? { success: true, data: [] } : page(a, tab)
    await bed.with("safari", async () => {
      // One that does not know the question, and one that answers it and would write password keys down.
      for (const [old, hides] of [[true, undefined], [false, undefined]] as const) {
        Object.assign(site, { old, hides })
        for (const source of [["--tab", "front"], ["--screen"]]) {
          const r = await bed.cli(["macro", "record", "start", ...source, "--any-tab", "--json"])
          expect(r.code, r.all).toBe(1)
          expect(JSON.parse(r.out).error, `${source.join(" ")} ${old}`).toMatch(right)
          expect(r.all).not.toContain("interceptor reload")
        }
      }
    })
  }, 40_000)

  test("an empty new tab in front is called what it is", async () => {
    site.url = "chrome://newtab/"
    const own = await start()
    expect(own.code).toBe(1)
    expect(own.all).toContain("one of the browser's own pages")
  }, 40_000)

  test("an extension that would write password keys down is refused, and what it recorded is removed", async () => {
    site.hides = undefined
    const old = await start()
    expect(old.code).toBe(1)
    expect(old.all).toContain("extension from before the update")
    expect(site.asked.map(a => a.type)).toContain("monitor_stop")
    expect(existsSync(join(bed.TEMP, "interceptor-monitor-sessions", sid))).toBe(false)
    expect(bed.active()).toEqual([])
  }, 40_000)

  test("a recording that was killed leaves nothing listening or filming, and only its own ids are ended", async () => {
    const ended: Array<Record<string, any>> = [], page = bed.page.also!, base = bed.pill.also!
    let on = [{ sessionId: "somebody-elses", tabId: 8 }]
    bed.page.also = (a, tab) => {
      if (a.type === "monitor_start") { on.push({ sessionId: sid, tabId: 9 }); return page(a) } // a link has moved it to tab 9
      if (a.type === "monitor_status") return { success: true, data: { active: true, sessions: on } }
      if (a.type === "monitor_stop") { expect(a.sessionId).toBe(sid); ended.push({ tab }); on = on.filter(s => s.tabId !== tab) }
      return page(a)
    }
    bed.pill.also = a => {
      if (a.type === "macos_monitor") { if (a.sub === "stop") ended.push(a); return { success: true, data: { sid: "ears" } } }
      if (a.type === "macos_stream") { if (a.op === "stop") ended.push(a); return { success: true, data: { sid: "eyes", duration: 3 } } }
      return base(a)
    }
    const kill = async (): Promise<string> => {
      const { id } = data((await start("--mic", "--keep", "video")).out), file = join(bed.DATA, "active", `${id}.json`)
      expect(await bed.until(() => JSON.parse(readFileSync(file, "utf8")).heard?.length === 3)).toBe(true)
      const { pid } = JSON.parse(readFileSync(file, "utf8"))
      process.kill(pid, "SIGKILL")
      expect(await bed.until(() => { try { process.kill(pid, 0); return false } catch { return true } })).toBe(true)
      return id
    }
    const id = await kill()
    expect(on).toHaveLength(2)
    // What the helper app runs as soon as it sees that the process is gone. There are no steps to give.
    const stop = await bed.cli(["macro", "record", "stop", id])
    expect(stop.err).toContain(`there is no recording ${id}`)
    expect(on).toEqual([{ sessionId: "somebody-elses", tabId: 8 }])
    expect(ended.map(a => a.sid ?? a.tab).sort()).toEqual([9, "ears", "eyes"])
    expect(bed.active().filter(f => f.endsWith(".json"))).toEqual([])
    // With no helper app to see it, the next recording does it first.
    await kill()
    ended.length = 0
    const next = await start()
    expect(next.code, next.all).toBe(0)
    expect(ended.map(a => a.sid ?? a.tab).sort()).toEqual([9, "ears", "eyes"])
  }, 60_000)

  test("pause, resume and stop go to the page's recorder by its own id", async () => {
    const { id } = data((await start()).out), sent = () => site.asked.filter(a => /^monitor_(pause|resume|stop)$/.test(a.type) && a.sessionId === sid).map(a => a.type)
    for (const verb of ["pause", "resume"]) { await bed.cli(["macro", "record", verb]); expect(await bed.until(() => sent().at(-1) === `monitor_${verb}`)).toBe(true) }
    // --tab means nothing here: it is said, and the recording ends all the same.
    const stop = await bed.cli(["macro", "record", "stop", id, "--tab", "5"])
    expect(stop.err).toContain("--tab is for macro record start")
    expect(sent()).toEqual(["monitor_pause", "monitor_resume", "monitor_stop"])
    expect([stop.code, bed.active()]).toEqual([0, []])
  }, 60_000)

  test("what is typed goes to the recording and nowhere else, and is gone after Discard", async () => {
    // "asked" is the stand-in agent's own note of what it was asked for better words.
    const holding = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== "asked").map(e => join(e.parentPath, e.name)).filter(f => readFileSync(f, "utf8").includes("Zebra2Quill"))
    for (const stopped of [false, true]) {
      sid = crypto.randomUUID()
      const { id } = data((await start()).out)
      did("click", field("Merchant", "textbox")); did("input", { ...field("Merchant", "textbox"), v: "Zebra2Quill" }); did("change", { ...field("Merchant", "textbox"), v: "Zebra2Quill" })
      expect(await bed.until(() => String(bed.pill.last()?.line).includes("Zebra2Quill"))).toBe(true)
      await Bun.sleep(300)
      expect(holding(bed.TEMP).filter(f => !f.startsWith(bed.DATA))).toEqual([expect.stringContaining(sid)])
      if (stopped) expect(data((await bed.cli(["macro", "record", "stop", "--json"])).out).steps).toHaveLength(1)
      expect((await bed.cli(["macro", "record", "discard", id])).code).toBe(0)
      expect(await bed.until(() => !bed.active().length)).toBe(true)
      expect([...holding(bed.TEMP), ...holding(bed.DATA)]).toEqual([])
    }
    // Also when the first event of the recording never arrived.
    const lost = crypto.randomUUID()
    bed.tell({ event: "input", sid: lost, macro: true, s: 4, t: Date.now(), v: "Zebra2Quill" })
    // Any other monitor's events are still in the shared file, where `monitor tail` reads them.
    const other = crypto.randomUUID()
    bed.tell({ event: "mon_start", sid: other, s: 0, t: Date.now(), tid: 7, url: URL, ins: "look at this" }); bed.tell({ event: "input", sid: other, s: 1, t: Date.now(), v: "Heron5" })
    expect(await bed.until(() => existsSync(join(bed.TEMP, "interceptor-events.jsonl")) && readFileSync(join(bed.TEMP, "interceptor-events.jsonl"), "utf8").includes("Heron5"))).toBe(true)
    expect(readFileSync(join(bed.TEMP, "interceptor-events.jsonl"), "utf8")).not.toContain("Zebra2Quill")
  }, 60_000)

  test("the agent's better words reach the open review whole, and Discard after Stop takes the steps along", async () => {
    const words: Array<Record<string, any>> = [], base = bed.pill.also!
    bed.pill.also = a => { if (a.sub === "draft") words.push(a); return base(a) }
    bed.agent(null, { title: "File a meal", doneWhen: "New expense", labels: { 1: "Type the shop" }, inputs: [{ n: 1, label: "Shop" }], slips: [2], ask: [2] })
    const { id } = data((await start()).out), box = [10, 20, 100, 30, 1000, 700, 0, 100, 100, 80]
    for (const event of ["input", "change"]) did(event, { ...field("Merchant", "textbox"), v: "Harbor Cafe", box })
    did("click", { ...field("Meals", "button"), box })
    expect(await bed.until(() => bed.pill.last()?.line === "Choose Meals")).toBe(true)
    expect((await bed.cli(["macro", "record", "stop", "--json"])).code).toBe(0)
    expect(await bed.until(() => words.length)).toBe(true)
    // MacroDomainTests.swift reads this file with the helper app's own type, so what is sent has its fields and their types.
    const kinds = (v: unknown): unknown => Array.isArray(v) ? v.map(kinds) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, of]) => [k, kinds(of)])) : typeof v
    expect(kinds(words[0].draft)).toEqual(kinds(JSON.parse(readFileSync(join(import.meta.dir, "fixtures/macro-draft.json"), "utf8"))))
    bed.agent(null)
    expect((await bed.cli(["macro", "record", "discard", id])).code).toBe(0)
    expect(existsSync(join(bed.DATA, "drafts", `${id}.json`))).toBe(false)
  }, 60_000)

  test("a screen recording says at its start when the page in front is not recorded by itself", async () => {
    const base = bed.pill.also!
    bed.pill.also = a => a.type === "macos_monitor" ? { success: true, data: { sid: "ears" } } : base(a)
    const plain = await bed.cli(["macro", "record", "start", "--screen", "--json"])
    expect(plain.code, plain.all).toBe(0)
    expect(data(plain.out).notice).toMatch(/Clicks inside this page in Google Chrome are kept without names\. Add --any-tab if the person agrees/)
    await bed.cli(["macro", "record", "discard"])
    site.frames = 0
    expect((await bed.cli(["macro", "record", "start", "--window", "front"])).out).toContain("not connected to Interceptor")
    await bed.cli(["macro", "record", "discard"])
    site.frames = 20
    const agreed = await bed.cli(["macro", "record", "start", "--screen", "--any-tab", "--json"])
    expect(agreed.code, agreed.all).toBe(0)
    expect(data(agreed.out).notice).toBeUndefined()
  }, 40_000)

  test("a recording started by a command leaves the person's own setup as it was", async () => {
    const config = join(bed.DATA, "config.json"), before = readFileSync(config, "utf8"), base = bed.pill.also!
    bed.pill.also = a => a.type === "macos_monitor" ? { success: true, data: { sid: "ears" } } : base(a)
    try {
      for (const use of [undefined, ["--source", "tab", "--no-mic", "--no-network", "--keep", "steps"]]) {
        if (use) expect((await bed.cli(["macro", "use", ...use])).code).toBe(0)
        const theirs = readFileSync(config, "utf8")
        for (const what of [["--window", "front", "--mic", "--network", "--keep", "pictures"], ["--screen", "--also", "clipboard"], ["--tab", "front", "--any-tab"]]) {
          const r = await bed.cli(["macro", "record", "start", ...what])
          expect(r.code, r.all).toBe(0)
          await bed.cli(["macro", "record", "discard"])
          expect(readFileSync(config, "utf8"), what.join(" ")).toBe(theirs)
        }
      }
    } finally { writeFileSync(config, before) }
  }, 60_000)

  describe("a picture or a film is of the recorded tab's own window, or the page is drawn", () => {
    const NOTES = { ...front, app: "Notes", bundleId: "com.example.notes", windowId: 77, title: "Notes" }
    const PROFILE = { ...front, windowId: 88, title: "Payroll - Google Chrome - Work" }
    /** What the helper app was asked to photograph or film, by window. */
    let taken: unknown[] = [], inFront = front as typeof front, other: { tab: number; window: number } | undefined
    const jpeg = (what: string) => ({ success: true, data: { dataUrl: `data:image/jpeg;base64,${Buffer.from(what).toString("base64")}`, width: 1, height: 1 } })
    beforeEach(() => {
      taken = []; inFront = front; other = undefined
      const page = bed.page.also!
      bed.page.also = (a, tab) => {
        if (a.type === "screenshot") return jpeg("page")
        // The recorded tab was dragged out: it is the active one of a window of its own, and the old window shows the other tab.
        if (a.type === "window_list" && other) { const r = page(a, tab) as any, w = r.data[0]; return { success: true, data: [{ ...w, tabs: [{ ...w.tabs[1], active: true }] }, { ...w, id: other.window, tabs: [{ ...w.tabs[0], active: true }] }] } }
        return page(a, tab)
      }
      bed.pill.also = a => {
        if (a.type === "macos_macro" && a.sub === "front") return { success: true, data: { window: inFront, windows: [inFront, ...[NOTES, PROFILE, front].filter(w => w !== inFront)] } }
        if (a.type === "macos_screenshot") { taken.push(a.window ?? a.app ?? a.mode); return jpeg(`window ${a.window}`) }
        if (a.type === "macos_stream") { if (a.op === "start") taken.push(`film ${a.window ?? a.display}`); return { success: true, data: { sid: "eyes", duration: 3, artifact: { filePath: film(), bytes: 1000 } } } }
        if (a.type === "macos_monitor") return { success: true, data: { sid: "ears" } }
      }
    })
    const film = (): string => { const path = join(bed.TEMP, "film.mp4"); writeFileSync(path, "film"); return path }
    const press = async (name: string, steps: number): Promise<void> => { did("click", field(name, "button")); expect(await bed.until(() => bed.pill.last()?.steps === steps)).toBe(true); await Bun.sleep(900) }
    const stopped = async () => {
      const { record } = data((await bed.cli(["macro", "record", "stop", "--json"])).out)
      const r = readRecord(join(bed.DATA, "records", bed.records().find(f => f.endsWith(record))!))
      return { ...r, shows: r.steps.map(s => s.picture && [s.picture.kind, readFileSync(s.picture.path, "utf8")].join(": ")), said: r.notSeen.join(" ") }
    }

    test("a tab named by its number is never photographed or filmed, whatever stands in its place", async () => {
      for (const window of [NOTES, PROFILE, front]) {
        inFront = window; sid = crypto.randomUUID()
        const r = await bed.cli(["macro", "record", "start", "--tab", "7", "--any-tab", "--keep", "video", "--json"])
        expect(r.code, r.all).toBe(0)
        await press("Meals", 1)
        const kept = await stopped()
        expect(taken, window.app).toEqual([])
        expect(kept.shows).toEqual(["page: page"])
        expect(kept.video).toBeUndefined()
        expect(kept.said).toContain("There is no video: it is not certain which window on the screen shows this tab. One named by its number is never filmed")
      }
    }, 60_000)

    test("another app's window in the browser's place is not taken for the browser, though the page behind it still paints", async () => {
      inFront = NOTES
      const tab = await start()
      expect(tab.code).toBe(1)
      expect(tab.all).toContain("the window in front is Notes (Notes), which is not a connected browser")
      expect((await bed.cli(["macro", "record", "start", "--window", "front", "--any-tab"])).code).toBe(0)
      expect(site.asked.some(a => a.type === "monitor_start")).toBe(false)
      expect(taken).toEqual([])
    }, 40_000)

    test("another profile's window in the browser's place is not photographed or filmed", async () => {
      inFront = PROFILE
      const r = await start("--keep", "video")
      expect(r.code, r.all).toBe(0)
      await press("Meals", 1)
      const kept = await stopped()
      expect(taken).toEqual([])
      expect(kept.shows).toEqual(["page: page"])
      expect(kept.said).toContain("There is no video")
    }, 40_000)

    test("while the window shows another tab, an agent's click in the recorded one gets the page drawn, and the film says that it does not show it", async () => {
      for (const source of [["--tab", "front"], ["--window", "front"]]) for (const how of ["switched", "dragged out"]) {
        site.active = true; other = undefined; taken = []; sid = crypto.randomUUID()
        const r = await bed.cli(["macro", "record", "start", ...source, "--any-tab", "--keep", "video", "--json"])
        expect(r.code, r.all).toBe(0)
        await press("Meals", 1)
        expect(taken).toEqual(["film 55", 55])
        if (how === "switched") site.active = false; else other = { tab: 7, window: 2 }
        await press("Travel", 2)
        await Bun.sleep(900)
        expect(taken, `${source[0]} ${how}`).toEqual(["film 55", 55])
        const kept = await stopped()
        expect(kept.shows).toEqual(["window: window 55", "page: page"])
        expect(kept.said).toContain("Another tab was in front at times")
        expect(kept.said).toContain("The video shows the whole browser window, other tabs included.")
        expect(kept.video!.covered.length).toBeGreaterThan(0)
      }
    }, 90_000)

    test("a window's recording says when something was done in another window of the app", async () => {
      inFront = NOTES
      const click = (window: number[]): void => bed.tell({ event: "click", sid: "ears", s: seq++, t: Date.now(), app: "Notes", bundleId: NOTES.bundleId, r: "AXButton", n: "Save", box: [120, 90, 40, 20, ...window] })
      const own = [BOUNDS.x, BOUNDS.y, BOUNDS.w, BOUNDS.h], said = "All of Notes was recorded, not only this window: something was done in another window"
      for (const [windows, says] of [[[own], false], [[own, [300, 300, 320, 192]], true]] as const) {
        expect((await bed.cli(["macro", "record", "start", "--window", "front", "--keep", "pictures"])).code).toBe(0)
        for (const w of windows) click(w as number[])
        expect(await bed.until(() => (bed.pill.last()?.steps ?? 0) >= windows.length)).toBe(true)
        expect((await stopped()).said.includes(said)).toBe(says)
      }
    }, 40_000)

    test("a tab that is changed while its window is photographed leaves no picture of the other one, not even a file", async () => {
      const base = bed.pill.also!
      bed.pill.also = a => { const r = base(a); if (a.type === "macos_screenshot") site.active = false; return r }
      const { id } = data((await start()).out)
      await press("Meals", 1)
      const dir = readdirSync(join(bed.DATA, "active")).find(f => f.startsWith(`${id}-`))!
      expect(readdirSync(join(bed.DATA, "active", dir)).map(f => readFileSync(join(bed.DATA, "active", dir, f), "utf8"))).toEqual(["page"])
      expect((await stopped()).shows).toEqual(["page: page"])
    }, 40_000)
  })

  test("the picture before a submit is the page before it, or the entry says that there is none", async () => {
    // Every picture holds what had happened on the page when it was taken.
    let page = "", base = bed.page.also!
    bed.page.also = (a, tab) => a.type === "screenshot" ? { success: true, data: { dataUrl: `data:image/jpeg;base64,${Buffer.from(`page:${page}`).toString("base64")}`, width: 1, height: 1 } } : base(a, tab)
    const press = async (name: string, wait: boolean): Promise<void> => { page += ` ${name}`; did("click", field(name, "button")); if (wait) { expect(await bed.until(() => bed.pill.last()?.steps === page.trim().split(" ").length)).toBe(true); await Bun.sleep(900) } }
    /** The pictures of the last step, by what they show, and its note. */
    const recorded = async (...names: string[]) => {
      sid = crypto.randomUUID(); page = ""
      expect((await start()).code).toBe(0)
      for (const name of names) await press(name.replace("!", ""), !name.endsWith("!"))
      if (names.at(-1)!.endsWith("!")) await Bun.sleep(900)
      const { record } = data((await bed.cli(["macro", "record", "stop", "--json"])).out)
      const folder = readRecord(join(bed.DATA, "records", bed.records().find(f => f.endsWith(record))!))
      const shows = (p?: { path: string }): string | undefined => p && readFileSync(p.path, "utf8").slice(6)
      return folder.steps.map(s => ({ before: shows(s.before), after: shows(s.picture), note: s.note }))
    }
    const none = "There is no picture from right before this step"
    expect((await recorded("Travel", "Meals", "Submit")).at(-1)).toEqual({ before: "Travel Meals", after: "Travel Meals Submit", note: undefined })
    // Submit came before Meals had its picture: Meals borrows the one after Submit, which is no picture from before it. The one after Travel is no longer the page either.
    const quick = await recorded("Travel", "Meals!", "Submit!")
    expect(quick.slice(1)).toEqual([{ before: undefined, after: "Travel Meals Submit", note: "The picture was taken after step 3" }, { before: undefined, after: "Travel Meals Submit", note: none }])
    expect((await recorded("Submit"))).toEqual([{ before: undefined, after: "Submit", note: none }])
  }, 60_000)

  test("a pause records nothing at all: no picture that was due, no page text, no video, and none when it is stopped there", async () => {
    const film: string[] = [], base = bed.pill.also!
    bed.pill.also = a => a.type === "macos_stream" ? (film.push(a.recordOp ?? a.op), { success: true, data: { sid: "v1", duration: 3, artifact: { filePath: join(bed.TEMP, "none.mp4"), bytes: 1000 } } }) : a.type === "macos_screenshot" ? (film.push("picture"), undefined) : base(a)
    await start("--keep", "video")
    expect(film.slice(0, 2)).toEqual(["start", "start"])
    did("click", field("Meals", "button"))
    await bed.until(() => bed.pill.last()?.line === "Choose Meals")
    await bed.cli(["macro", "record", "pause"])
    expect(await bed.until(() => bed.pill.last()?.phase === "paused")).toBe(true)
    expect(bed.pill.last()!.line).toContain("The video ends here")
    expect(await bed.until(() => film.includes("stop"))).toBe(true)
    await Bun.sleep(700)
    film.length = 0
    bed.page.seen.length = 0
    bed.page.text = "PRIVATE while paused"
    await Bun.sleep(700)
    const { data: draft } = JSON.parse((await bed.cli(["macro", "record", "stop", "--json"])).out)
    expect(bed.page.seen.filter(t => /screenshot|extract_text/.test(t))).toEqual([])
    expect(film.filter(t => t === "picture" || t === "start")).toEqual([])
    expect(draft.doneWhen ?? "").not.toContain("PRIVATE")
  }, 40_000)

  test("a video that is nearly full says so in the pill, and how long it can go on is counted from how it grew", async () => {
    expect([filmLeft(50, 100, 100), filmLeft(1, 5, 100), filmLeft(0, 60, 100)]).toEqual([100_000, Infinity, Infinity])
    const base = bed.pill.also!
    bed.pill.also = a => a.type === "macos_stream" ? { success: true, data: { sid: "v1", duration: 1200, artifact: { filePath: join(bed.TEMP, "none.mp4"), bytes: 104_000_000 } } } : base(a)
    await start("--keep", "video")
    expect(await bed.until(() => /nearly full/.test((bed.pill.last() as any)?.warning ?? ""))).toBe(true)
  }, 40_000)

  test("discard leaves nothing: no draft, no record, no session file", async () => {
    const before = bed.records().length
    await start()
    did("click", field("Meals", "button"))
    await Bun.sleep(400)
    expect((await bed.cli(["macro", "record", "discard"])).code).toBe(0)
    expect(bed.records()).toHaveLength(before)
    expect(existsSync(join(bed.TEMP, "interceptor-monitor-sessions", sid))).toBe(false)
    expect((await bed.cli(["macro", "record", "status"])).out).toContain("nothing is being recorded")
  }, 40_000)

  test("what the person said about the tab stays with that tab: commands go to its id, and no other is asked", async () => {
    await start()
    await bed.cli(["macro", "record", "stop"])
    expect(new Set(site.asked.filter(a => a.type.startsWith("monitor_")).map(a => a.anyTab))).toEqual(new Set([true]))
    expect(JSON.parse(readFileSync(join(bed.DATA, "config.json"), "utf8")).macro).toBeUndefined()
  }, 40_000)
})
