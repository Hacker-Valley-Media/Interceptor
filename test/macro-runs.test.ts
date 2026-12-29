// The macro run registry: run id, macro, step n of total and state, with
// pause, resume and stop read between steps so every client steers one run.
import { describe, expect, test } from "bun:test"
import { MACRO_RUN_STALE_MS, MacroRuns } from "../daemon/macro-runs"

function registry() {
  let t = 1_000
  let n = 0
  const runs = new MacroRuns(() => t, () => `run${++n}`)
  return { runs, advance: (ms: number) => { t += ms } }
}

describe("MacroRuns", () => {
  test("a run reports its macro, step n of total and state", () => {
    const { runs } = registry()
    const r = runs.register({ macro: "sort-newest", total: 5 })
    expect(r).toMatchObject({ runId: "run1", macro: "sort-newest", step: 0, total: 5, state: "running" })
    runs.progress("run1", 2)
    expect(runs.get("run1")).toMatchObject({ step: 2, total: 5, state: "running" })
  })

  test("pause holds the run at the gate until resume; progress never overwrites the pause", () => {
    const { runs } = registry()
    runs.register({ macro: "m", total: 3 })
    expect(runs.poll("run1").wanted).toBe("run")
    runs.control("pause")
    runs.progress("run1", 1) // the step in flight finishes and reports
    expect(runs.poll("run1")).toMatchObject({ wanted: "pause", run: { state: "paused", step: 1 } })
    runs.control("resume", "run1")
    expect(runs.poll("run1").wanted).toBe("run")
  })

  test("stop asks the run to end at the next gate, then finish records stopped", () => {
    const { runs } = registry()
    runs.register({ macro: "m", total: 3 })
    expect(runs.control("stop").state).toBe("stopping")
    expect(runs.poll("run1").wanted).toBe("stop")
    expect(runs.finish("run1", "stopped").state).toBe("stopped")
    expect(() => runs.control("pause", "run1")).toThrow("already stopped")
  })

  test("a failed run keeps the line and the reason", () => {
    const { runs } = registry()
    runs.register({ macro: "m", total: 3 })
    expect(runs.finish("run1", "failed", { failedLine: 9, error: "error: no element" })).toMatchObject({ state: "failed", failedLine: 9, error: "error: no element" })
  })

  test("control without an id needs exactly one active run", () => {
    const { runs } = registry()
    expect(() => runs.control("pause")).toThrow("no macro run is active")
    runs.register({ macro: "a", total: 1 })
    runs.register({ macro: "b", total: 1 })
    expect(() => runs.control("pause")).toThrow("2 macro runs are active (run1, run2)")
    expect(runs.control("pause", "run2").state).toBe("paused")
  })

  test("a run whose process went silent is reported lost", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "m", total: 3 })
    advance(MACRO_RUN_STALE_MS - 1)
    runs.poll("run1")
    advance(MACRO_RUN_STALE_MS - 1)
    expect(runs.get("run1")?.state).toBe("running")
    advance(2)
    expect(runs.get("run1")?.state).toBe("lost")
  })

  test("a run that was silent for a while is shown as lost but can still be paused and stopped", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "m", total: 3 })
    advance(MACRO_RUN_STALE_MS + 1) // a laptop slept; the process is alive
    expect(runs.get("run1")?.state).toBe("lost")
    expect(runs.control("pause", "run1").state).toBe("paused")
    expect(runs.poll("run1").wanted).toBe("pause")
    expect(runs.get("run1")?.state).toBe("paused")
    expect(runs.control("stop", "run1").state).toBe("stopping")
  })

  test("unknown run ids are errors", () => {
    const { runs } = registry()
    expect(() => runs.poll("nope")).toThrow("no macro run 'nope'")
  })

  test("a silent run whose group another run took is told to stop when it wakes, not resumed", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "a", total: 3, group: "g" })
    advance(MACRO_RUN_STALE_MS + 1)
    runs.register({ macro: "b", total: 3, group: "g" })
    expect(runs.poll("run1").wanted).toBe("stop")
    expect(runs.poll("run2").wanted).toBe("run")
    // The daemon refuses what the first one still sends, also after it has said how it ended.
    runs.finish("run1", "stopped")
    expect(runs.get("run1")?.replaced).toBe(true)
    expect(runs.get("run2")?.replaced).toBeUndefined()
  })

  test("a run pinned to a tab reserves its group, and a tab is pinned by one run only", () => {
    const { runs } = registry()
    const a = runs.register({ macro: "a", total: 2, group: "g", tab: 12 })
    expect(() => runs.register({ macro: "b", total: 2, group: "g" })).toThrow(`macro run ${a.runId} ('a') is already running`)
    expect(() => runs.register({ macro: "c", total: 2, group: "h", tab: 12 })).toThrow("already running")
    expect(runs.register({ macro: "d", total: 2, group: "h", tab: 13 }).macro).toBe("d")
  })

  test("the same group label or tab id in another browser context is not a clash and revokes nothing", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "a", total: 2, group: "g", tab: 12, context: "c1" })
    advance(MACRO_RUN_STALE_MS + 1)
    expect(runs.register({ macro: "b", total: 2, group: "g", tab: 12, context: "c2" }).macro).toBe("b")
    expect(runs.poll("run1").wanted).toBe("run")
    expect(() => runs.register({ macro: "c", total: 2, group: "g", context: "c2" })).toThrow("already running")
  })

  test("a run that names no browser may be in the same one, so it clashes with one that names it, whichever came first", () => {
    for (const [first, second] of [[{ context: "c1" }, {}], [{}, { context: "c1" }]]) {
      const { runs } = registry()
      runs.register({ macro: "a", total: 2, group: "g", ...first })
      expect(() => runs.register({ macro: "b", total: 2, group: "g", ...second })).toThrow("already running")
      expect(runs.register({ macro: "c", total: 2, group: "h", ...second }).macro).toBe("c")
    }
  })

  test("a silent run in another group is not revoked by a new run", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "a", total: 3, group: "g" })
    advance(MACRO_RUN_STALE_MS + 1)
    runs.register({ macro: "b", total: 3, group: "h" })
    expect(runs.poll("run1").wanted).toBe("run")
  })

  test("a silent live run is kept when more than 20 finished runs are registered after it", () => {
    const { runs, advance } = registry()
    runs.register({ macro: "slept", total: 3 })
    advance(MACRO_RUN_STALE_MS + 1)
    for (let i = 0; i < 22; i++) {
      const r = runs.register({ macro: "done", total: 1 })
      runs.finish(r.runId, "done")
    }
    expect(runs.poll("run1").wanted).toBe("run")
  })

  test("polling a run that already finished answers stop, so no further step starts", () => {
    const { runs } = registry()
    const r = runs.register({ macro: "m", total: 3 })
    runs.finish(r.runId, "stopped")
    expect(runs.poll(r.runId).wanted).toBe("stop")
  })

  test("a late progress report or a second end never changes a run that already finished", () => {
    const { runs } = registry()
    const r = runs.register({ macro: "m", total: 4 })
    runs.progress(r.runId, 2)
    runs.finish(r.runId, "stopped")
    runs.progress(r.runId, 3)
    expect(runs.get(r.runId)).toMatchObject({ state: "stopped", step: 2 })
    runs.finish(r.runId, "done")
    runs.finish(r.runId, "failed", { failedLine: 9, error: "late" })
    expect(runs.get(r.runId)).toMatchObject({ state: "stopped", step: 2 })
    expect(runs.get(r.runId)?.error).toBeUndefined()
  })

  test("a second active run in one group is refused naming the first; another group, and the same group once it ended, are fine", () => {
    const { runs } = registry()
    const a = runs.register({ macro: "first", total: 2, group: "lane-1" })
    expect(() => runs.register({ macro: "second", total: 2, group: "lane-1" })).toThrow(`macro run ${a.runId} ('first') is already running in this tab group`)
    expect(runs.list().map(r => r.macro)).toEqual(["first"])
    expect(runs.register({ macro: "other", total: 1, group: "lane-2" }).macro).toBe("other")
    runs.finish(a.runId, "done")
    expect(runs.register({ macro: "third", total: 1, group: "lane-1" }).macro).toBe("third")
  })
})
