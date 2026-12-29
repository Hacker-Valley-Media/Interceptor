// A macro run that was asleep while another run took its tab group, with a step of its own already started: when it
// wakes, that step must not act on the other run's page. The real CLI and daemon; the page is played (helpers/macro-bed.ts).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { macroBed } from "./helpers/macro-bed"

const ASLEEP = join(import.meta.dir, "helpers", "asleep.ts")
const HERE = ["--group", "one", "--context", "macro-bed"]
let bed: Awaited<ReturnType<typeof macroBed>>
const here = process.platform !== "win32" ? test : test.skip // Windows has no signal that puts a process to sleep.

beforeAll(async () => { if (process.platform !== "win32") bed = await macroBed(["--preload", ASLEEP]) }, 40_000)
afterAll(async () => { await bed?.close() })

/** Runs a macro until its `click` step is asleep together with the run. */
const sleeper = async (macro: string, mark: string) => {
  const run = bed.start(["macro", "run", macro, ...HERE], { BUN_OPTIONS: `--preload=${ASLEEP}`, ASLEEP_MARK: mark })
  let pids: number[] = []
  const stopped = () => existsSync(mark) && (pids = readFileSync(mark, "utf8").split(" ").map(Number)).length === 2
    && Bun.spawnSync(["ps", "-o", "stat=", "-p", pids.join(",")]).stdout.toString().trim().split("\n").every(s => s.trim().startsWith("T"))
  expect(await bed.until(stopped)).toBe(true)
  return { run, wake: () => { for (const pid of pids) process.kill(pid, "SIGCONT") } }
}
const clicks = () => bed.page.log.filter(l => l.kind === "click").length
const opened = () => bed.page.log.filter(l => l.kind === "open").map(l => l.text!.split("/").pop())
type Row = { runId: string; macro: string; state: string }
const row = async (macro: string): Promise<Row> => (JSON.parse((await bed.cli(["macro", "status", "--json"])).out).data as Row[]).find(r => r.macro === macro)!

here("its late step is refused, and it can still say how it ended", async () => {
  bed.page.controls = ["button:Archive all"]
  bed.write("first", `interceptor tab new "https://harbor.example/first"\ninterceptor click "button:Archive all"\n`)
  bed.write("second", `interceptor tab new "https://harbor.example/second"\ninterceptor click "button:Archive all"\n`)
  const first = await sleeper("first", join(bed.TEMP, "asleep"))
  const { runId } = await row("first")
  try {
    process.kill(bed.daemon.pid, "SIGUSR2")
    const second = await bed.cli(["macro", "run", "second", ...HERE])
    expect(second.code).toBe(0)
    expect(opened()).toEqual(["first", "second"])
    expect(clicks()).toBe(1)
  } finally { first.wake() }

  const woke = await bed.ended(first.run)
  expect(woke.all).toContain("another macro run has this tab group now; this request was not sent")
  expect(woke.code).not.toBe(0)
  expect(clicks()).toBe(1)
  expect((await row("first")).state).toBe("failed")
  expect(bed.pill.shows.filter(s => s.id === runId).at(-1)?.phase).toBe("failed")

  // Both ways into the daemon. The run that has the group, and an id from before a restart, are served.
  for (const way of [[], ["--ws"]]) {
    const click = async (id: string) => (await bed.cli(["click", "button:Archive all", ...HERE, ...way], { INTERCEPTOR_MACRO_RUN: id })).code
    const before = clicks()
    expect(await click(runId)).not.toBe(0)
    expect(clicks()).toBe(before)
    expect(await click((await row("second")).runId)).toBe(0)
    expect(await click("unknown1")).toBe(0)
    expect(clicks()).toBe(before + 2)
  }
}, 60_000)

here("a run that slept and still has its group goes on", async () => {
  bed.page.reset()
  bed.page.controls = ["button:Archive all"]
  const only = await sleeper("first", join(bed.TEMP, "asleep-alone"))
  process.kill(bed.daemon.pid, "SIGUSR2")
  only.wake()
  expect((await bed.ended(only.run)).code).toBe(0)
  expect(clicks()).toBe(1)
}, 60_000)
