// Saved macros: name rules, no overwrite without --force, and --url / --here on
// a plan built from a recorded session. Runs the real CLI against an isolated
// macros folder and monitor-session folder.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-macro-"))
const MACROS = join(TEMP, "macros")
const ENV = { ...process.env, INTERCEPTOR_TEMP: TEMP, INTERCEPTOR_MONITOR_SESSIONS_DIR: join(TEMP, "sessions"), INTERCEPTOR_MACROS_DIR: MACROS }

const { parseScript } = await import("../cli/commands/run")
const { applyStart, failureReason } = await import("../cli/commands/macro")
const { recordedPageLoads, recordedRefError } = await import("../shared/macros")
const { macroNameError, listMacros, parseMacroHeader } = await import("../shared/macros")
const { escapeArg } = await import("../cli/commands/monitor")

afterAll(() => rmSync(TEMP, { recursive: true, force: true }))

function cli(...args: string[]) {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", ...args], { env: ENV, timeout: 30_000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** A person's recording, stopped, so `macro save` can pick it up. */
function recordSession(sid: string, startedAt: number): void {
  const r = captureShell(process.execPath, ["run", "test/helpers/record-macro-session.ts", sid, String(startedAt)], { env: ENV, timeout: 30_000 })
  if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`)
}

describe("macro names", () => {
  test("accept a-z, 0-9 and hyphens up to 64 characters; refuse everything else", () => {
    for (const ok of ["a", "sort-newest", "0-9", "a".repeat(64)]) expect(macroNameError(ok)).toBeUndefined()
    for (const bad of ["", "a".repeat(65), "Upper", "under_score", "a b", "../x", "a/b", "-lead", "dot.name", "é"]) expect(macroNameError(bad)).toBeString()
  })

  test("a refused name writes nothing, and a traversal name never leaves the macros folder", () => {
    recordSession("sess-names", 1_700_000_000_000)
    for (const bad of ["../escape", "Bad_Name", "a".repeat(65)]) {
      const r = cli("macro", "save", bad, "sess-names")
      expect(r.code).toBe(1)
      expect(r.stderr).toContain("macro name")
    }
    expect(existsSync(join(TEMP, "escape.plan"))).toBe(false)
    expect(existsSync(MACROS) ? readdirSync(MACROS) : []).toEqual([])
    expect(cli("macro", "save", "a".repeat(64), "sess-names").code).toBe(0)
    expect(readdirSync(MACROS)).toEqual([`${"a".repeat(64)}.plan`])
  })
})

describe("plan quoting", () => {
  test("a recorded value with $, a backtick, a quote and a backslash is typed back unchanged", () => {
    const recorded = 'Pay $5 `now` "soon" \\ done'
    const [step] = parseScript(`interceptor type "textbox:Amount" "${escapeArg(recorded)}"`)
    expect(step.argv).toEqual(["type", "textbox:Amount", recorded])
  })
})

describe("save, list, show, rename, rm", () => {
  test("save writes the header and the exported plan; a second save is refused until --force", () => {
    recordSession("sess-save", 1_700_000_100_000)
    const saved = cli("macro", "save", "sort-newest", "sess-save")
    expect(saved.code).toBe(0)
    const file = join(MACROS, "sort-newest.plan")
    const text = readFileSync(file, "utf8")
    const header = parseMacroHeader(text)
    expect(header.name).toBe("sort-newest")
    expect(header.startUrl).toBe("https://groups.example.test/g/knitting")
    expect(header.session).toBe("sess-save")
    expect(Date.parse(header.saved ?? "")).not.toBeNaN()
    expect(text).toContain('interceptor click "button:Sort by newest"')

    writeFileSync(file, `${text}# edited by hand\n`)
    const again = cli("macro", "save", "sort-newest", "sess-save")
    expect(again.code).toBe(1)
    expect(again.stderr).toContain("already exists")
    expect(readFileSync(file, "utf8")).toContain("# edited by hand")
    expect(cli("macro", "save", "sort-newest", "sess-save", "--force").code).toBe(0)
    expect(readFileSync(file, "utf8")).not.toContain("# edited by hand")
  })

  test("without a session id, save takes the newest stopped session", () => {
    recordSession("sess-older", 1_700_000_200_000)
    recordSession("sess-newer", 1_700_000_300_000)
    expect(cli("macro", "save", "newest-default").code).toBe(0)
    expect(parseMacroHeader(readFileSync(join(MACROS, "newest-default.plan"), "utf8")).session).toBe("sess-newer")
  })

  test("list shows name, start site, step count and saved date; show prints the file", () => {
    const rows = listMacros(MACROS)
    const row = rows.find(r => r.name === "sort-newest")!
    expect(row.site).toBe("groups.example.test")
    expect(row.steps).toBe(8) // tab new, wait-stable, then a read before each of click, click, type
    const out = cli("macro", "list")
    expect(out.code).toBe(0)
    expect(out.stdout).toMatch(/sort-newest\s+groups\.example\.test\s+8\s+\d{4}-\d{2}-\d{2}T/)
    expect(cli("macro", "show", "sort-newest").stdout).toContain("# Macro: sort-newest")
    expect(cli("macro", "list", "--no-skills-hint").code).toBe(0)
    expect(cli("macro", "list", "--bogus").stderr).toContain("unknown flag --bogus")
  })

  test("rename keeps the plan and updates the header; rm removes it; unknown names fail", () => {
    expect(cli("macro", "rename", "sort-newest", "by-newest").code).toBe(0)
    expect(existsSync(join(MACROS, "sort-newest.plan"))).toBe(false)
    expect(readFileSync(join(MACROS, "by-newest.plan"), "utf8")).toContain("# Macro: by-newest")
    expect(cli("macro", "rename", "by-newest", "newest-default").stderr).toContain("already exists")
    expect(cli("macro", "rm", "by-newest").code).toBe(0)
    expect(cli("macro", "show", "by-newest").code).toBe(1)
    expect(cli("macro", "rm", "../x").code).toBe(1)
  })
})

describe("--url and --here on a plan built from a recorded session", () => {
  const plan = () => {
    recordSession("sess-plan", 1_700_000_400_000)
    return captureShell(process.execPath, ["run", "cli/index.ts", "monitor", "export", "sess-plan", "--plan"], { env: ENV, timeout: 30_000 }).stdout
  }

  test("the plan opens with `tab new` then `wait-stable`", () => {
    const steps = parseScript(plan())
    expect(steps.slice(0, 2).map(s => s.argv)).toEqual([["tab", "new", "https://groups.example.test/g/knitting"], ["wait-stable"]])
  })

  test("--url replaces only the opening tab's URL and keeps the other steps and line numbers", () => {
    const steps = parseScript(plan())
    const out = applyStart(steps, { url: "https://groups.example.test/g/crochet?x=1&y=2" })
    expect(out[0].argv).toEqual(["tab", "new", "https://groups.example.test/g/crochet?x=1&y=2"])
    expect(out[0].line).toBe(steps[0].line)
    expect(out.slice(1)).toEqual(steps.slice(1))
  })

  test("--here drops the opening `tab new` and nothing else", () => {
    const steps = parseScript(plan())
    expect(applyStart(steps, { here: true })).toEqual(steps.slice(1))
  })

  test("page loads after the opening are named so --url / --here can warn about them", () => {
    const text = [
      '# Macro: knit', 'interceptor tab new "https://groups.example.test/g/knitting"', "interceptor wait-stable",
      'interceptor click "link:Post"', 'interceptor navigate "https://groups.example.test/g/knitting/post/1"', "interceptor wait-stable",
    ].join("\n")
    expect(recordedPageLoads(text)).toEqual([{ line: 5, command: "navigate https://groups.example.test/g/knitting/post/1" }])
    expect(recordedPageLoads("interceptor navigate https://a.test/\ninterceptor click x")).toEqual([{ line: 1, command: "navigate https://a.test/" }])
  })

  test("a failed --json step keeps its error text as the reason, not the opening brace", () => {
    expect(failureReason('{\n  "success": false,\n  "error": "no matching element found (score < 30)"\n}\n', "")).toBe("no matching element found (score < 30)")
    expect(failureReason('{\n  "success": false,\n  "data": { "status": "failed", "checks": [] }\n}\n', "")).toBe("failed")
    expect(failureReason("", "error: no tab\n")).toBe("error: no tab")
  })

  test("a step on a recorded element ref is refused with its line named; role:name targets are fine", () => {
    const text = ["# Macro: ref-flow", 'interceptor tab new "https://a.example.test/"', "interceptor read", 'interceptor click "button:Press"', "# ref e3 (no accessible name) — falling back to ref id, may be stale", 'interceptor click "e3"'].join("\n")
    expect(recordedRefError("ref-flow", text)).toContain("line 6 (click e3)")
    expect(recordedRefError("ref-flow", text)).toContain("role:name")
    expect(recordedRefError("ref-flow", text)).toContain("`interceptor read` line before it")
    expect(recordedRefError("ok", text.split("\n").slice(0, 4).join("\n"))).toBeUndefined()
    expect(recordedRefError("bracketed", 'interceptor click "[e3]"')).toContain("line 1")
    expect(recordedRefError("framed", 'interceptor click "e2_7"')).toContain("line 1")
    expect(recordedRefError("typed", 'interceptor type "e12" "hello"')).toContain("line 1 (type e12)")
  })

  test("--url refuses non-http URLs and a macro with no opening tab", () => {
    const steps = parseScript(plan())
    expect(() => applyStart(steps, { url: "javascript:alert(1)" })).toThrow("http or https")
    expect(() => applyStart(steps, { url: "nope" })).toThrow("not a valid URL")
    expect(() => applyStart(steps.slice(1), { url: "https://a.test/" })).toThrow("no opening")
  })
})
