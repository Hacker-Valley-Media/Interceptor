// Interceptor run parses one command per line.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { splitLine, parseScript, globalFlags, formatStep, runScript, STEP_OUTPUT_CHARS } from "../cli/commands/run"
import { GLOBAL_HEADER_RULE_WARNING, headerRuleWarning, parseNetworkCommand } from "../cli/commands/network"
import { macosScreenshotOut, screenshotNotes } from "../cli/commands/macos"

describe("splitLine", () => {
  test("quotes and escapes", () => {
    expect(splitLine(`act e5 "hello world" --submit`)).toEqual(["act", "e5", "hello world", "--submit"])
    expect(splitLine(`find 'a b' c`)).toEqual(["find", "a b", "c"])
    expect(splitLine(`find it\\ is`)).toEqual(["find", "it is"])
    expect(splitLine(`type e1 "say \\"hi\\""`)).toEqual(["type", "e1", `say "hi"`])
    expect(splitLine(`act '[e5]'`)).toEqual(["act", "[e5]"])
    expect(splitLine(`eval ""`)).toEqual(["eval", ""])
    expect(() => splitLine(`find "open`)).toThrow("unterminated")
  })
})

describe("parseScript", () => {
  test("a hand-written script keeps its backslashes; a recorded plan is read as the exporter wrote it", () => {
    const line = 'eval "/\\$[0-9.]+/.test(document.title)"'
    expect(line).toContain("/\\$[")
    expect(parseScript(line)[0].argv[1]).toBe("/\\$[0-9.]+/.test(document.title)")
    expect(parseScript(`# Replay plan for session s1\n${line}`)[0].argv[1]).toBe("/$[0-9.]+/.test(document.title)")
    expect(parseScript("type e1 $'x'")[0].argv).toEqual(["type", "e1", "$x"])
  })
  test("comments, blanks, an interceptor prefix and expect", () => {
    const steps = parseScript(`# login\n\ninterceptor open https://example.com\nact e5 "x" --submit\nexpect --text "Results"\n`)
    expect(steps.map(s => s.argv)).toEqual([["open", "https://example.com"], ["act", "e5", "x", "--submit"], ["verify", "--text", "Results"]])
    expect(steps.map(s => s.line)).toEqual([3, 4, 5])
  })
  test("no nested run", () => {
    expect(() => parseScript("run other.txt")).toThrow("run cannot run another run")
    expect(() => parseScript("--group lane run loop.txt")).toThrow("run cannot run another run")
    expect(() => parseScript("--context=main --json run -")).toThrow("run cannot run another run")
    expect(parseScript("--group lane read")[0].argv).toEqual(["--group", "lane", "read"])
  })
})

test("globalFlags forwards the run's own scope", () => {
  expect(globalFlags(["--context", "main", "run", "-", "--group", "x", "--any-tab", "--keep-going"])).toEqual(["--context", "main", "--group", "x", "--any-tab"])
  expect(globalFlags(["run", "--tab=12", "-", "--", "--context", "z"])).toEqual(["--tab=12"])
})

test("non-final step output is capped; the last is whole", () => {
  const long = "x".repeat(STEP_OUTPUT_CHARS + 100)
  const r = { line: 1, command: "read", code: 0, ms: 5, stdout: long, stderr: "" }
  expect(formatStep(r, 0, 2, false, false)).toContain("step output cut")
  expect(formatStep(r, 1, 2, false, true)).not.toContain("step output cut")
  expect(formatStep({ ...r, code: 1, stdout: "error: nope" }, 0, 2, false, false).split("\n")[0]).toBe("[1/2] read  (failed, exit 1, 5 ms)")
})

test("a step cannot start another run, whatever its spelling", async () => {
  process.env.INTERCEPTOR_IN_RUN = "1"
  try {
    await expect(runScript(["run", "-"], ["run", "-"], { jsonMode: false })).rejects.toThrow("run cannot run another run")
  } finally {
    delete process.env.INTERCEPTOR_IN_RUN
  }
})

// A step's warning (stderr) is printed under that step, on the batch's stdout. The header and
// screenshot warnings added in 2.1.24 must not turn an ok step into a failed one or hide its output.
describe("a step that warns inside a batch", () => {
  const step = (command: string, stdout: string, stderr: string) => ({ line: 1, command, code: 0, ms: 5, stdout, stderr })
  test("the every-site header warning: step still ok, its output first, the warning after it", () => {
    const out = formatStep(step("headers add X-Debug 1", "ok\n", `warning: ${GLOBAL_HEADER_RULE_WARNING}\n`), 0, 2, false, false).split("\n")
    expect(out[0]).toBe("[1/2] headers add X-Debug 1  (ok, 5 ms)")
    expect(out[1]).toBe("ok")
    expect(out[2]).toBe(`warning: ${GLOBAL_HEADER_RULE_WARNING}`)
    expect(out.length).toBe(3)
  })
  test("the screenshot notes: a path after --save, and --save together with --out", () => {
    const stray = formatStep(step("macos screenshot --save shot.png", `{"filePath":"/tmp/auto.jpg"}`, "warning: --save takes no path and names the file itself, in the current folder; 'shot.png' was ignored. Use --out <path> to choose the file."), 0, 1, false, true)
    expect(stray.split("\n")[0]).toContain("(ok, 5 ms)")
    expect(stray).toContain(`{"filePath":"/tmp/auto.jpg"}\nwarning: --save takes no path`)
    const both = formatStep(step("macos screenshot --save --out /tmp/a.png", `{"filePath":"/tmp/a.png"}`, "note: --out names the file, so --save was not needed; one file is written, to /tmp/a.png"), 0, 1, false, true)
    expect(both.split("\n")[0]).toContain("(ok, 5 ms)")
    expect(both).toContain("note: --out names the file")
  })
  test("a step with no warning prints exactly what it printed before", () => {
    expect(formatStep(step("headers clear", "all header rules cleared\n", ""), 0, 1, false, true)).toBe("[1/1] headers clear  (ok, 5 ms)\nall header rules cleared")
  })
  test("the warning never counts toward the 1,500-character cut of a step's output", () => {
    const long = formatStep(step("headers add X 1", "x".repeat(1400), `warning: ${GLOBAL_HEADER_RULE_WARNING}`), 0, 2, false, false)
    expect(long).not.toContain("step output cut")
    expect(long).toContain(GLOBAL_HEADER_RULE_WARNING)
  })
})

// The batch itself, with the child process replaced. What the stand-in child prints on stderr comes from
// the same functions the real commands call, so a change to a warning shows up here.
describe("a batch whose steps warn, run end to end", () => {
  const realSpawn = Bun.spawn, realLog = console.log
  const dir = mkdtempSync(join(tmpdir(), "interceptor-run-"))
  afterEach(() => { (Bun as { spawn: unknown }).spawn = realSpawn; console.log = realLog })
  const stream = (text: string) => new Response(text).body
  const ran: string[] = []
  const standIn = (cmd: string[]) => {
    let stdout = "page text\n", stderr = ""
    const h = cmd.indexOf("headers"), m = cmd.indexOf("macos")
    if (h >= 0) { const action = parseNetworkCommand(cmd.slice(h)); stdout = (action.rules as unknown[]).length ? "ok\n" : "all header rules cleared\n"; stderr = headerRuleWarning(action) ?? "" }
    else if (m >= 0) { const argv = cmd.slice(m), target = macosScreenshotOut(argv); stdout = JSON.stringify({ filePath: target?.out ?? "/tmp/auto.jpg" }) + "\n"; stderr = screenshotNotes(argv, target).join("\n") }
    ran.push(cmd.slice(Math.max(h, m, cmd.indexOf("read"))).join(" "))
    return { stdout: stream(stdout), stderr: stream(stderr ? stderr + "\n" : ""), exited: Promise.resolve(0) }
  }
  const script = join(dir, "steps.txt")
  writeFileSync(script, ["headers add X-Debug 1", `macos screenshot --save --out ${join(dir, "a.png")}`, "macos screenshot --save shot.png", "headers add X-Scoped 1 --domain api.example.com", "read"].join("\n"))
  const run = async (json: boolean) => {
    const lines: string[] = []; ran.length = 0
    ;(Bun as { spawn: unknown }).spawn = standIn
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")) }
    const code = await runScript(["run", script], ["run", script], { jsonMode: json })
    console.log = realLog
    return { code, text: lines.join("\n") }
  }

  test("every step runs, each warning sits under its own step, and the batch succeeds", async () => {
    const { code, text } = await run(false)
    expect(code).toBe(0)
    expect(ran.length).toBe(5)
    expect(text).toContain("run: 5/5 steps ok")
    const at = (needle: string) => { const i = text.indexOf(needle); expect(i).toBeGreaterThanOrEqual(0); return i }
    // Step 1: its own output, then the every-site warning, before step 2 starts.
    expect(at("[1/5] headers add X-Debug 1  (ok")).toBeLessThan(at(`warning: ${GLOBAL_HEADER_RULE_WARNING}`))
    expect(at(`warning: ${GLOBAL_HEADER_RULE_WARNING}`)).toBeLessThan(at("[2/5] macos screenshot --save --out"))
    expect(at("note: --out names the file, so --save is not needed")).toBeLessThan(at("[3/5] macos screenshot --save shot.png"))
    expect(at("warning: --save takes no path and names the file itself")).toBeLessThan(at("[4/5] headers add X-Scoped 1 --domain api.example.com"))
    // A rule for one host is not warned about, and a plain read prints only its output.
    expect(text.slice(at("[4/5]"), at("[5/5]"))).not.toContain("warning")
    expect(text.slice(at("[5/5] read")).split("\n").slice(0, 2)).toEqual([expect.stringContaining("[5/5] read  (ok"), "page text"])
    expect(text.match(/every site/g)?.length).toBe(1)
  })

  test("--json keeps each step's output and its warning in separate fields", async () => {
    const { code, text } = await run(true)
    expect(code).toBe(0)
    const out = JSON.parse(text) as { success: boolean; data: { completed: number; total: number; steps: { stdout: string; stderr: string; code: number }[] } }
    expect(out.success).toBe(true)
    expect(out.data).toMatchObject({ completed: 5, total: 5 })
    expect(out.data.steps[0]).toMatchObject({ stdout: "ok\n", stderr: `warning: ${GLOBAL_HEADER_RULE_WARNING}\n`, code: 0 })
    expect(out.data.steps[1].stderr).toBe("note: --out names the file, so --save is not needed\n")
    expect(out.data.steps[3]).toMatchObject({ stdout: "ok\n", stderr: "" })
    expect(out.data.steps[4]).toMatchObject({ stdout: "page text\n", stderr: "" })
    for (const s of out.data.steps) expect(s.stdout).not.toMatch(/warning|note:/)
    rmSync(dir, { recursive: true, force: true })
  })
})
