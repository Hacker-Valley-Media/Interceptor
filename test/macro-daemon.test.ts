// Macro runs against a real daemon: runs register with it, pause and stop are checked between steps, and an
// interruption ends the step in flight and waits for it. A scripted extension process
// (test/fixtures/slow-extension.ts) stands in for the browser and answers each action after a fixed delay.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "bun"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-macro-daemon-"))
const MACROS = join(TEMP, "macros")
// Free ports picked per run: a second run of this file (or any other listener) on fixed ports would make the
// standalone daemon exit at once.
const freePort = (): number => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port as number; s.stop(true); return p }
const WS_PORT = freePort()
const IPC_PORT = freePort()
const STEP_MS = 1500
const ENV = {
  ...process.env,
  INTERCEPTOR_TEMP: TEMP,
  INTERCEPTOR_DATA_DIR: join(TEMP, "data"),
  INTERCEPTOR_WS_PORT: String(WS_PORT),
  INTERCEPTOR_IPC_PORT: String(IPC_PORT),
  INTERCEPTOR_MACROS_DIR: MACROS,
  INTERCEPTOR_TIMEOUT: "10000",
  // Runs of one session share its tab group. Without a session each macro gets a group of its own name.
  INTERCEPTOR_SESSION_ID: "macro-daemon-test",
}
const SOCK = join(TEMP, "interceptor.sock")
const PID = join(TEMP, "interceptor.pid")
const UNIX = process.platform !== "win32"

let daemon: ReturnType<typeof spawn> | null = null
let fakeExt: ReturnType<typeof spawn> | null = null
const answered: string[] = []
const payloads: Array<Record<string, unknown>> = []
let ready = false

const waitFor = async (pred: () => boolean, ms = 20_000): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (pred()) return true; await Bun.sleep(25) }
  return pred()
}
const cli = (...args: string[]) => {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", ...args], { env: ENV, timeout: 60_000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const writeMacro = (name: string, lines: string[]): void => {
  writeFileSync(join(MACROS, `${name}.plan`), `# Macro: ${name}\n# Saved: 2026-01-01T00:00:00.000Z\n\n${lines.join("\n")}\n`)
}
const rows = () => JSON.parse(cli("macro", "status", "--json").stdout).data as Array<{ runId: string; macro: string; state: string; step: number; total: number }>
const status = (runId: string) => JSON.parse(cli("macro", "status", runId, "--json").stdout).data as { state: string; step: number; total: number }
const startRun = (name: string, ...extra: string[]) => spawn({ cmd: [process.execPath, "run", "cli/index.ts", "macro", "run", name, ...extra], env: ENV, stdout: "pipe", stderr: "pipe" })
const runIdOf = async (name: string): Promise<string> => {
  let id = ""
  expect(await waitFor(() => { id = rows().find(r => r.macro === name)?.runId ?? ""; return !!id })).toBe(true)
  return id
}
/** Whether a process is still running a step whose command line holds this token. */
const stepProcessAlive = (token: string): boolean => captureShell("ps", ["-ax", "-o", "command="], { timeout: 10_000 }).stdout.includes(token)
const SLOW = Array.from({ length: 3 }, () => "interceptor tabs")

beforeAll(async () => {
  daemon = spawn({ cmd: ["bun", "run", "daemon/index.ts", "--", "--standalone"], env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  if (!(await waitFor(() => (!UNIX || existsSync(SOCK)) && existsSync(PID) || daemon!.exitCode !== null)) || daemon.exitCode !== null) throw new Error(`isolated daemon ${daemon.exitCode !== null ? `exited with ${daemon.exitCode}` : "never became ready"} (ports ${IPC_PORT}/${WS_PORT})`)
  fakeExt = spawn({ cmd: ["bun", "run", "test/fixtures/slow-extension.ts"], env: { ...ENV, FAKE_EXT_WS_PORT: String(WS_PORT), FAKE_EXT_DELAY_MS: String(STEP_MS) }, stdin: "ignore", stdout: "pipe", stderr: "inherit" })
  void (async () => {
    let buf = ""
    for await (const chunk of fakeExt!.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk)
      let i: number
      while ((i = buf.indexOf("\n")) >= 0) {
        const e = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
        if (e.ready) ready = true
        else if (e.action) { answered.push(e.action); payloads.push(e.payload) }
      }
    }
  })()
  if (!(await waitFor(() => ready))) throw new Error("scripted extension never registered")
  mkdirSync(MACROS, { recursive: true })
}, 40_000)

afterAll(async () => {
  fakeExt?.kill()
  daemon?.kill("SIGTERM")
  if (daemon) await daemon.exited
  rmSync(TEMP, { recursive: true, force: true })
}, 30_000)

describe("run control between steps", () => {
  test("pause is honoured between steps and resume finishes the run; the CLI sees the same run", async () => {
    writeMacro("steady", Array.from({ length: 8 }, () => "interceptor help macro"))
    const proc = startRun("steady")
    const runId = await runIdOf("steady")
    expect(cli("macro", "pause", runId).stdout).toContain("paused")
    // The step in flight finishes (slow on a loaded machine), then the counter must hold still.
    let held = status(runId)
    let stableSince = Date.now()
    await waitFor(() => {
      const now = status(runId)
      if (now.step !== held.step) { held = now; stableSince = Date.now() }
      return Date.now() - stableSince >= 1500
    }, 30_000)
    expect(held.state).toBe("paused")
    expect(held.step).toBeLessThan(held.total)
    await Bun.sleep(1500)
    expect(status(runId).step).toBe(held.step)
    expect(cli("macro", "resume", runId).stdout).toContain("running")
    expect(await proc.exited).toBe(0)
    expect(status(runId)).toMatchObject({ state: "done", step: 8, total: 8 })
  }, 90_000)

  test("stop during a step that is not the last: that step finishes, no other starts, the process exits 2", async () => {
    writeMacro("stop-mid", SLOW)
    const before = answered.length
    const proc = startRun("stop-mid")
    const runId = await runIdOf("stop-mid")
    expect(await waitFor(() => answered.length === before + 1)).toBe(true)
    expect(cli("macro", "stop", runId).stdout).toContain("stopping")
    expect(await proc.exited).toBe(2)
    expect(status(runId)).toMatchObject({ state: "stopped", step: 1, total: 3 })
    await Bun.sleep(STEP_MS + 500)
    expect(answered.length).toBe(before + 1)
  }, 60_000)

  test("stop during the last step finds nothing left to cancel: the run ends done with every step run", async () => {
    writeMacro("stop-last", SLOW.slice(0, 2))
    const before = answered.length
    const proc = startRun("stop-last")
    const runId = await runIdOf("stop-last")
    expect(await waitFor(() => answered.length === before + 2)).toBe(true)
    expect(cli("macro", "stop", runId).stdout).toContain("stopping")
    expect(await proc.exited).toBe(0)
    expect(status(runId)).toMatchObject({ state: "done", step: 2, total: 2 })
  }, 60_000)
})

describe("interruption", () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    test(`${signal} during a step ends that step, starts no other, and reports stopped only after the process exits`, async () => {
      const name = `kill-${signal.toLowerCase()}`
      // The token is in the step's command line, so the step's own process can be found while it is in flight.
      const token = `button:Token-${signal}-${process.pid}`
      writeMacro(name, Array.from({ length: 3 }, () => `interceptor click "${token}"`))
      const before = answered.length
      const proc = startRun(name)
      const runId = await runIdOf(name)
      expect(await waitFor(() => answered.length === before + 1)).toBe(true)
      expect(stepProcessAlive(token)).toBe(true)
      const signalledAt = Date.now()
      proc.kill(signal)
      expect(await proc.exited).toBe(code)
      // The run process waited for the step's process to end rather than for the step's reply, which is STEP_MS away.
      expect(Date.now() - signalledAt).toBeLessThan(STEP_MS - 500)
      expect(stepProcessAlive(token)).toBe(false)
      // Once the run process is gone its row says stopped, not running or lost.
      expect(status(runId).state).toBe("stopped")
      await Bun.sleep(STEP_MS + 500)
      expect(answered.length).toBe(before + 1)
      expect(status(runId).state).toBe("stopped")
    }, 60_000)
  }

  test("a run that is stopped prints the JSON envelope under --json", async () => {
    writeMacro("json-stop", SLOW)
    const proc = startRun("json-stop", "--json")
    const runId = await runIdOf("json-stop")
    cli("macro", "stop", runId)
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(2)
    expect(JSON.parse(stdout)).toMatchObject({ success: false, data: { runId, macro: "json-stop", stopped: true, total: 3 } })
  }, 60_000)
})

describe("what a run refuses or reports", () => {
  test("a failing step stops the run and names its macro line", () => {
    writeMacro("breaks", ["interceptor help macro", "interceptor verify --file /nonexistent/never.txt", "interceptor help macro"])
    const r = cli("macro", "run", "breaks")
    expect(r.code).not.toBe(0)
    expect(r.stdout).toContain("stopped at line 5")
    expect(r.stdout).toContain("1/3 steps ok")
  }, 60_000)

  test("macro run refuses a step it could not replay as written, naming the line, before running anything", () => {
    const cases: Array<[string, string[], string]> = [
      ["ref-flow", ['interceptor tab new "https://a.example.test/"', 'interceptor click "e3"'], "line 5 (click e3)"],
      ["masked-flow", ['interceptor tab new "https://a.example.test/"', '# TODO: type into textbox:Password — original value was masked (length 12)'], "line 5 needs input that was not recorded"],
      ["scoped-flow", ['interceptor tab new "https://a.example.test/"', 'interceptor click "button:Go" --tab 123'], "line 5"],
    ]
    for (const [name, lines, expected] of cases) {
      writeMacro(name, lines)
      const r = cli("macro", "run", name)
      expect(r.code).not.toBe(0)
      expect(r.stderr + r.stdout).toContain(expected)
      expect(r.stdout).not.toContain("[1/")
    }
  }, 60_000)

  test("--url warns on stderr, by line, about steps that still load a recorded page", () => {
    writeMacro("warns", ['interceptor tab new "https://a.example.test/one"', "interceptor wait-stable", 'interceptor navigate "https://a.example.test/one/post/1"'])
    const r = cli("macro", "run", "warns", "--url", "https://a.example.test/two")
    expect(r.stderr).toContain("warning: line 6 (navigate https://a.example.test/one/post/1)")
    expect(r.stderr).not.toContain("line 4")
  }, 60_000)
})

describe("two runs at once", () => {

  for (const extra of [[], ["--here"], ["--url", "https://a.example.test/other"]]) {
    test(`a second run in the same group is refused before any step, naming the first (${extra.join(" ") || "no flag"})`, async () => {
      const tag = extra.join("").replace(/[^a-z]/g, "") || "plain"
      writeMacro(`first-${tag}`, ["interceptor tab new \"https://a.example.test/\"", ...SLOW])
      const token = `Second-${tag}-${process.pid}`
      writeMacro(`second-${tag}`, ["interceptor tab new \"https://a.example.test/\"", `interceptor click "button:${token}"`])
      const proc = startRun(`first-${tag}`)
      const runId = await runIdOf(`first-${tag}`)
      const r = cli("macro", "run", `second-${tag}`, ...extra)
      expect(r.code).not.toBe(0)
      expect(r.stderr + r.stdout).toContain(`macro run ${runId} ('first-${tag}') is already running in this tab group`)
      expect(r.stderr + r.stdout).toContain("--group")
      // The stand-in's reports reach this process after the CLI returns, so give a step that did run time to show.
      await new Promise(res => setTimeout(res, 1500))
      expect(JSON.stringify(payloads)).not.toContain(token)
      expect(rows().filter(x => x.macro === `second-${tag}`)).toEqual([])
      cli("macro", "stop", runId)
      await proc.exited
    }, 60_000)
  }

  test("runs in two groups both finish, and a run in the same group is accepted once the first has ended", async () => {
    writeMacro("lane-a", SLOW.slice(0, 1))
    writeMacro("lane-b", SLOW.slice(0, 1))
    const a = startRun("lane-a", "--group", "lane-a")
    const b = startRun("lane-b", "--group", "lane-b")
    expect(await a.exited).toBe(0)
    expect(await b.exited).toBe(0)
    expect(rows().filter(r => r.macro.startsWith("lane-")).map(r => r.state)).toEqual(["done", "done"])
    const again = startRun("lane-a", "--group", "lane-a")
    expect(await again.exited).toBe(0)
  }, 60_000)
})

describe("values and edited macros through the real runner", () => {
  // The recorder's text for five awkward values, typed back by `macro run`, must reach the page unchanged.
  const VALUES = ["--append", "line one\nline two", 'say "hi" \\ back', "cost $5 `date`", "-x"]

  test("a flag-like, multiline, quoted, backslash, dollar and backtick value is typed exactly as recorded", async () => {
    const started = Date.now()
    const rec = captureShell(process.execPath, ["run", "test/helpers/record-macro-session.ts", "sess-values", String(started), "stopped", "values"], { env: ENV, timeout: 30_000 })
    expect(rec.status).toBe(0)
    const save = cli("macro", "save", "values-flow", "sess-values")
    expect(save.code).toBe(0)
    expect(save.stdout).not.toContain("warning")
    const before = payloads.length
    const run = cli("macro", "run", "values-flow", "--here")
    expect(run).toMatchObject({ code: 0 })
    // The run is synchronous in this process, so the stand-in's report of each action is read afterwards.
    await waitFor(() => payloads.slice(before).filter(p => p.type === "find_and_type").length === VALUES.length + 1, 5000)
    const sent = payloads.slice(before).filter(p => p.type === "find_and_type")
    // A value that spells --append must not turn on append mode: every field is still cleared first.
    expect(sent.map(p => p.clear)).toEqual(sent.map(() => true))
    const typed = sent.map(p => p.inputText)
    // The recorded session also types "yarn" into its search box first.
    expect(typed).toEqual(["yarn", ...VALUES])
  }, 120_000)

  test("a macro saved with a line it cannot replay is kept with a warning, refused at run, and runs once the line is edited", async () => {
    const rec = captureShell(process.execPath, ["run", "test/helpers/record-macro-session.ts", "sess-pw", String(Date.now()), "stopped", "secret"], { env: ENV, timeout: 30_000 })
    expect(rec.status).toBe(0)
    const save = cli("macro", "save", "login-edit", "sess-pw")
    expect(save.code).toBe(0)
    expect(save.stdout).toContain("needs input that was not recorded")
    const file = join(MACROS, "login-edit.plan")
    // The warned number, the TODO's place in the saved file and the line run refuses on are one number.
    const todoLine = readFileSync(file, "utf8").split("\n").findIndex(l => l.startsWith("# TODO: type into textbox:Password")) + 1
    expect(todoLine).toBeGreaterThan(0)
    expect(save.stdout).toContain(`warning: line ${todoLine} needs input`)
    const refused = cli("macro", "run", "login-edit", "--here")
    expect(refused.code).not.toBe(0)
    expect(refused.stderr + refused.stdout).toContain("Nothing was run")
    expect(refused.stderr + refused.stdout).toContain(`line ${todoLine} needs input`)
    const text = readFileSync(file, "utf8").replace(/^# TODO: type into textbox:Password.*$/m, 'interceptor type "textbox:Password" "typed by a person"')
    writeFileSync(file, text)
    const before = payloads.length
    const run = cli("macro", "run", "login-edit", "--here")
    expect(run).toMatchObject({ code: 0 })
    expect(await waitFor(() => payloads.slice(before).some(p => p.type === "find_and_type" && p.inputText === "typed by a person"))).toBe(true)
  }, 120_000)

  test("--keep-going runs the steps after a failing one and names the first failure; without it the run stops there", () => {
    writeMacro("keep-going", ["interceptor help macro", "interceptor tab close abc", "interceptor help macro"])
    const stopped = cli("macro", "run", "keep-going")
    expect(stopped.code).toBe(1)
    expect(stopped.stdout).toContain("1/3 steps ok; stopped at line 5 (interceptor tab close abc)")
    expect(stopped.stdout).not.toContain("[3/3]")

    const continued = cli("macro", "run", "keep-going", "--keep-going")
    expect(continued.code).toBe(1)
    expect(continued.stdout).toContain("[3/3] interceptor help macro  (ok")
    expect(continued.stdout).toContain("2/3 steps ok; first failure at line 5 (interceptor tab close abc)")
    const row = rows().find(r => r.macro === "keep-going" && r.step === 3)
    expect(row).toMatchObject({ state: "failed", step: 3, total: 3 })
  }, 60_000)
})
