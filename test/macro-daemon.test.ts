// Macro runs against a real daemon: runs register with it, the CLI and the
// extension steer the same run, pause is checked between steps, and a Run here
// tab id applies to that one run only. A scripted extension process
// (test/fixtures/macro-extension.ts) stands in for the browser.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn, type FileSink } from "bun"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-macro-daemon-"))
const MACROS = join(TEMP, "macros")
const WS_PORT = 38252
const IPC_PORT = 38251
const ENV = {
  ...process.env,
  INTERCEPTOR_TEMP: TEMP,
  INTERCEPTOR_WS_PORT: String(WS_PORT),
  INTERCEPTOR_IPC_PORT: String(IPC_PORT),
  INTERCEPTOR_MACROS_DIR: MACROS,
  INTERCEPTOR_TIMEOUT: "5000",
}
const SOCK = join(TEMP, "interceptor.sock")
const PID = join(TEMP, "interceptor.pid")
const UNIX = process.platform !== "win32"

let daemon: ReturnType<typeof spawn> | null = null
let fakeExt: ReturnType<typeof spawn> | null = null
const forwarded: Array<{ action: { type: string }; tabId?: number }> = []
const events: Array<Record<string, any>> = []

const waitFor = async (pred: () => boolean, ms = 15_000): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (pred()) return true; await Bun.sleep(50) }
  return pred()
}
const cli = (...args: string[]) => {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", ...args], { env: ENV, timeout: 60_000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const sendToExt = (frame: unknown): void => { (fakeExt!.stdin as FileSink).write(JSON.stringify(frame) + "\n") }
const waitEvent = async (pred: (e: Record<string, any>) => boolean): Promise<Record<string, any>> => {
  let found: Record<string, any> | undefined
  await waitFor(() => { found = events.find(pred); return !!found })
  if (!found) throw new Error("no matching event from the scripted extension")
  events.splice(events.indexOf(found), 1)
  return found
}
const request = async (op: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
  const id = crypto.randomUUID()
  sendToExt({ send: { type: "macro", id, op, ...args } })
  return (await waitEvent(e => e.reply?.id === id)).reply
}
const writeMacro = (name: string, lines: string[]): void => {
  writeFileSync(join(MACROS, `${name}.plan`), `# Macro: ${name}\n# Saved: 2026-01-01T00:00:00.000Z\n\n${lines.join("\n")}\n`)
}
const status = (runId: string) => JSON.parse(cli("macro", "status", runId, "--json").stdout).data as { state: string; step: number; total: number }

beforeAll(async () => {
  daemon = spawn({ cmd: ["bun", "run", "daemon/index.ts", "--", "--standalone"], env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  if (!(await waitFor(() => (!UNIX || existsSync(SOCK)) && existsSync(PID)))) throw new Error("isolated daemon never became ready")
  fakeExt = spawn({ cmd: ["bun", "run", "test/fixtures/macro-extension.ts"], env: { ...ENV, FAKE_EXT_WS_PORT: String(WS_PORT) }, stdin: "pipe", stdout: "pipe", stderr: "inherit" })
  void (async () => {
    let buf = ""
    for await (const chunk of fakeExt!.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk)
      let i: number
      while ((i = buf.indexOf("\n")) >= 0) {
        const e = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
        if (e.forwarded) forwarded.push(e.forwarded); else events.push(e)
      }
    }
  })()
  await waitEvent(e => e.ready === true)
  mkdirSync(MACROS, { recursive: true })
}, 30_000)

afterAll(async () => {
  fakeExt?.kill()
  daemon?.kill("SIGTERM")
  if (daemon) await daemon.exited
  rmSync(TEMP, { recursive: true, force: true })
}, 30_000)

describe("extension requests", () => {
  test("a socket that never registered as an extension is refused", async () => {
    sendToExt({ stranger: { type: "macro", id: "x1", op: "list" } })
    const { stranger } = await waitEvent(e => !!e.stranger)
    expect(stranger).toMatchObject({ type: "macro_reply", id: "x1", success: false })
  })

  test("list, rename and delete answer with the request id", async () => {
    writeMacro("one", ["interceptor help"])
    expect((await request("list")).data.map((m: { name: string }) => m.name)).toEqual(["one"])
    expect(await request("rename", { from: "one", to: "two" })).toMatchObject({ success: true, data: { name: "two" } })
    expect(await request("rename", { from: "../x", to: "ok" })).toMatchObject({ success: false })
    expect(await request("delete", { name: "two" })).toMatchObject({ success: true })
    expect(await request("delete", { name: "two" })).toMatchObject({ success: false })
  })

  test("save refuses a bad name and run refuses an unknown macro or run-only ops from the extension", async () => {
    expect(await request("save", { name: "Bad Name" })).toMatchObject({ success: false })
    expect(await request("run", { name: "missing" })).toMatchObject({ success: false })
    // register would add a run row if the extension could call it
    expect(await request("register", { macro: "forged-run", total: 1 })).toMatchObject({ success: false })
    expect((await request("status")).data.map((r: { macro: string }) => r.macro)).not.toContain("forged-run")
  })
})

describe("runs", () => {
  test("pause is honoured between steps and resume finishes the run; the CLI sees the same run", async () => {
    writeMacro("steady", Array.from({ length: 8 }, () => "interceptor help macro"))
    const proc = spawn({ cmd: [process.execPath, "run", "cli/index.ts", "macro", "run", "steady"], env: ENV, stdout: "pipe", stderr: "pipe" })
    let runId = ""
    expect(await waitFor(() => {
      const rows = JSON.parse(cli("macro", "status", "--json").stdout).data as Array<{ runId: string; macro: string }>
      runId = rows.find(r => r.macro === "steady")?.runId ?? ""
      return !!runId
    })).toBe(true)
    const paused = cli("macro", "pause", runId)
    expect(paused.stdout).toContain("paused")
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
  }, 60_000)

  test("a CLI run killed by SIGTERM is reported stopped, not lost", async () => {
    writeMacro("killable", Array.from({ length: 8 }, () => "interceptor help macro"))
    const proc = spawn({ cmd: [process.execPath, "run", "cli/index.ts", "macro", "run", "killable"], env: ENV, stdout: "pipe", stderr: "pipe" })
    let runId = ""
    expect(await waitFor(() => {
      const rows = JSON.parse(cli("macro", "status", "--json").stdout).data as Array<{ runId: string; macro: string }>
      runId = rows.find(r => r.macro === "killable")?.runId ?? ""
      return !!runId
    })).toBe(true)
    cli("macro", "pause", runId)
    await waitFor(() => status(runId).state === "paused", 30_000)
    proc.kill("SIGTERM")
    await proc.exited
    expect(status(runId).state).toBe("stopped")
  }, 60_000)

  test("stop ends the run before the next step and the process exits non-zero", async () => {
    writeMacro("stoppable", Array.from({ length: 8 }, () => "interceptor help macro"))
    const proc = spawn({ cmd: [process.execPath, "run", "cli/index.ts", "macro", "run", "stoppable"], env: ENV, stdout: "pipe", stderr: "pipe" })
    let runId = ""
    await waitFor(() => {
      const rows = JSON.parse(cli("macro", "status", "--json").stdout).data as Array<{ runId: string; macro: string }>
      runId = rows.find(r => r.macro === "stoppable")?.runId ?? ""
      return !!runId
    })
    cli("macro", "stop", runId)
    expect(await proc.exited).toBe(2)
    const final = status(runId)
    expect(final.state).toBe("stopped")
    expect(final.step).toBeLessThan(8)
  }, 60_000)

  test("a failing step stops the run and names its macro line", () => {
    writeMacro("breaks", ["interceptor help macro", "interceptor verify --file /nonexistent/never.txt", "interceptor help macro"])
    const r = cli("macro", "run", "breaks")
    expect(r.code).not.toBe(0)
    expect(r.stdout).toContain("stopped at line 5")
    expect(r.stdout).toContain("1/3 steps ok")
  }, 60_000)

  test("Run here from the extension carries its tab id to that run only; the next extension run has none", async () => {
    writeMacro("here-tabs", ["interceptor tabs"])
    const runDone = async (runId: string): Promise<void> => {
      expect(await waitFor(() => (JSON.parse(cli("macro", "status", runId, "--json").stdout).data as { state: string }).state === "done")).toBe(true)
    }
    forwarded.length = 0
    const here = await request("run", { name: "here-tabs", tabId: 7 })
    expect(here.success).toBe(true)
    await runDone(here.data.runId)
    // cli() blocks this process while it runs, so the fixture's output is read only once we yield.
    expect(await waitFor(() => forwarded.length > 0)).toBe(true)
    expect(forwarded.every(f => f.tabId === 7)).toBe(true)

    forwarded.length = 0
    const next = await request("run", { name: "here-tabs" })
    expect(next.success).toBe(true)
    await runDone(next.data.runId)
    expect(await waitFor(() => forwarded.length > 0)).toBe(true)
    expect(forwarded.every(f => f.tabId === undefined)).toBe(true)
  }, 60_000)

  test("a run the extension starts with --url or Run here carries the recorded-page warning on its reply and status row", async () => {
    writeMacro("warned-ext", ['interceptor tab new "https://a.example.test/one"', 'interceptor navigate "https://a.example.test/one/post/1"'])
    const url = await request("run", { name: "warned-ext", url: "https://a.example.test/two" })
    expect(url.success).toBe(true)
    expect(url.data.warnings).toEqual([expect.stringContaining("line 5 (navigate https://a.example.test/one/post/1)")])
    expect((await request("status", { runId: url.data.runId })).data.warnings).toEqual(url.data.warnings)
    const here = await request("run", { name: "warned-ext", tabId: 7 })
    expect(here.success).toBe(true)
    expect(here.data.warnings).toEqual(url.data.warnings)
    expect((await request("status", { runId: here.data.runId })).data.warnings).toEqual(url.data.warnings)
    const plain = await request("run", { name: "warned-ext" })
    expect(plain.data.warnings).toBeUndefined()
  }, 60_000)

  test("macro run refuses a macro with a recorded-ref step before running anything", () => {
    writeMacro("ref-flow", ['interceptor tab new "https://a.example.test/"', 'interceptor click "e3"'])
    const r = cli("macro", "run", "ref-flow")
    expect(r.code).not.toBe(0)
    expect(r.stderr + r.stdout).toContain("line 5 (click e3)")
    expect(r.stdout).not.toContain("[1/")
  }, 60_000)

  test("--url warns on stderr, by line, about steps that still load a recorded page", () => {
    writeMacro("warns", ['interceptor tab new "https://a.example.test/one"', "interceptor wait-stable", 'interceptor navigate "https://a.example.test/one/post/1"'])
    const r = cli("macro", "run", "warns", "--url", "https://a.example.test/two")
    expect(r.stderr).toContain("warning: line 6 (navigate https://a.example.test/one/post/1)")
    expect(r.stderr).not.toContain("line 4")
  }, 60_000)

  test("a CLI run that is stopped prints the JSON envelope under --json", async () => {
    writeMacro("json-stop", Array.from({ length: 8 }, () => "interceptor help macro"))
    const proc = spawn({ cmd: [process.execPath, "run", "cli/index.ts", "macro", "run", "json-stop", "--json"], env: ENV, stdout: "pipe", stderr: "pipe" })
    let runId = ""
    await waitFor(() => {
      const rows = JSON.parse(cli("macro", "status", "--json").stdout).data as Array<{ runId: string; macro: string }>
      runId = rows.find(r => r.macro === "json-stop")?.runId ?? ""
      return !!runId
    })
    cli("macro", "stop", runId)
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(2)
    expect(JSON.parse(stdout)).toMatchObject({ success: false, data: { runId, macro: "json-stop", stopped: true, total: 8 } })
  }, 60_000)
})
