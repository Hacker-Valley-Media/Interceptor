// Macro runs against a real daemon: runs register with it, pause and stop are checked between steps, and an
// interruption ends the step in flight and waits for it. A scripted extension process
// (test/fixtures/slow-extension.ts) stands in for the browser and answers each action after a fixed delay.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "bun"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-macro-daemon-"))
const MACROS = join(TEMP, "macros")
const WS_PORT = 38252
const IPC_PORT = 38251
const STEP_MS = 1500
const ENV = {
  ...process.env,
  INTERCEPTOR_TEMP: TEMP,
  INTERCEPTOR_WS_PORT: String(WS_PORT),
  INTERCEPTOR_IPC_PORT: String(IPC_PORT),
  INTERCEPTOR_MACROS_DIR: MACROS,
  INTERCEPTOR_TIMEOUT: "10000",
}
const SOCK = join(TEMP, "interceptor.sock")
const PID = join(TEMP, "interceptor.pid")
const UNIX = process.platform !== "win32"

let daemon: ReturnType<typeof spawn> | null = null
let fakeExt: ReturnType<typeof spawn> | null = null
const answered: string[] = []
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
const SLOW = Array.from({ length: 3 }, () => "interceptor tabs")

beforeAll(async () => {
  daemon = spawn({ cmd: ["bun", "run", "daemon/index.ts", "--", "--standalone"], env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  if (!(await waitFor(() => (!UNIX || existsSync(SOCK)) && existsSync(PID)))) throw new Error("isolated daemon never became ready")
  fakeExt = spawn({ cmd: ["bun", "run", "test/fixtures/slow-extension.ts"], env: { ...ENV, FAKE_EXT_WS_PORT: String(WS_PORT), FAKE_EXT_DELAY_MS: String(STEP_MS) }, stdin: "ignore", stdout: "pipe", stderr: "inherit" })
  void (async () => {
    let buf = ""
    for await (const chunk of fakeExt!.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk)
      let i: number
      while ((i = buf.indexOf("\n")) >= 0) {
        const e = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
        if (e.ready) ready = true
        else if (e.action) answered.push(e.action)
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
      writeMacro(name, SLOW)
      const before = answered.length
      const proc = startRun(name)
      const runId = await runIdOf(name)
      expect(await waitFor(() => answered.length === before + 1)).toBe(true)
      proc.kill(signal)
      expect(await proc.exited).toBe(code)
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
