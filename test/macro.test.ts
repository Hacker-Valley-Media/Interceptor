// Saved macros: name rules, no overwrite without --force, and --url / --here on
// a plan built from a recorded session. Runs the real CLI against an isolated
// macros folder and monitor-session folder.
import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-macro-"))
const MACROS = join(TEMP, "macros")
const ENV = { ...process.env, INTERCEPTOR_TEMP: TEMP, INTERCEPTOR_MONITOR_SESSIONS_DIR: join(TEMP, "sessions"), INTERCEPTOR_MACROS_DIR: MACROS }

const { parseScript } = await import("../cli/commands/run")
const { applyStart, failureReason } = await import("../cli/commands/macro")
const { recordedPageLoads, macroPlanError, writeMacro, renameMacro } = await import("../shared/macros")
const { macroSaveError } = await import("../cli/commands/macro")
const { macroNameError, listMacros, parseMacroHeader } = await import("../shared/macros")
const { escapeArg } = await import("../cli/commands/monitor")
const { quoteArg, splitLine } = await import("../shared/plan-words")

afterAll(() => rmSync(TEMP, { recursive: true, force: true }))

function cli(...args: string[]) {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", ...args], { env: ENV, timeout: 30_000 })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** A person's recording, stopped, so `macro save` can pick it up. */
function recordSession(sid: string, startedAt: number, status = "stopped", flavor = ""): void {
  const r = captureShell(process.execPath, ["run", "test/helpers/record-macro-session.ts", sid, String(startedAt), status, flavor], { env: ENV, timeout: 30_000 })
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
    const [step] = parseScript(`interceptor type "textbox:Amount" "${escapeArg(recorded)}"`, splitLine)
    expect(step.argv).toEqual(["type", "textbox:Amount", recorded])
    const [multi] = parseScript(`interceptor type "textbox:Amount" ${quoteArg("one\ntwo")}`, splitLine)
    expect(multi.argv).toEqual(["type", "textbox:Amount", "one\ntwo"])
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
    const facts = join(MACROS, "sort-newest.json")
    writeFileSync(facts, JSON.stringify({ uses: 2, leftTab: 7, recordedIn: "another" }))
    expect(cli("macro", "save", "sort-newest", "sess-save", "--force").code).toBe(0)
    expect(readFileSync(file, "utf8")).not.toContain("# edited by hand")
    const kept = JSON.parse(readFileSync(facts, "utf8"))
    expect([kept.uses, kept.leftTab, kept.recordedIn]).toEqual([2, undefined, undefined])
  })

  test("without a session id, save saves nothing and lists recent stopped sessions to pick from", () => {
    recordSession("sess-older", 1_700_000_200_000)
    recordSession("sess-newer", 1_700_000_300_000)
    const r = cli("macro", "save", "no-guess")
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("macro save no-guess <sid>")
    expect(r.stderr).toContain("sess-newer")
    expect(existsSync(join(MACROS, "no-guess.plan"))).toBe(false)
  })

  test("a session that is still recording is refused", () => {
    recordSession("sess-live", 1_700_000_350_000, "active")
    const r = cli("macro", "save", "live-one", "sess-live")
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("still recording")
  })

  test("a recording with a masked field is saved with one warning per problem line, and the saved file can be edited into a runnable macro", () => {
    recordSession("sess-secret", 1_700_000_360_000, "stopped", "secret")
    const r = cli("macro", "save", "login-flow", "sess-secret")
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/warning: line \d+ needs input that was not recorded/)
    expect(r.stdout).toContain("macro run refuses 'login-flow'")
    const text = readFileSync(join(MACROS, "login-flow.plan"), "utf8")
    expect(macroPlanError("login-flow", text)).toContain("needs input that was not recorded")
    const edited = text.replace(/^# TODO: type into textbox:Password.*$/m, 'interceptor type "textbox:Password" --secret login-password')
    expect(macroPlanError("login-flow", edited)).toBeUndefined()
    expect(cli("macro", "save", "login-json", "sess-secret", "--json").stdout).toContain('"warnings"')
  })

  test("saved files are owner-only, written whole, and an overwrite leaves no temporary file behind", () => {
    const text = "# Macro: priv\n\ninterceptor wait-stable\n"
    writeMacro("priv", text, { dir: MACROS })
    if (process.platform !== "win32") expect(statSync(join(MACROS, "priv.plan")).mode & 0o077).toBe(0)
    writeMacro("priv", `${text}interceptor wait-stable\n`, { dir: MACROS, force: true })
    expect(readFileSync(join(MACROS, "priv.plan"), "utf8")).toBe(`${text}interceptor wait-stable\n`)
    expect(() => writeMacro("priv", text, { dir: MACROS })).toThrow("already exists")
    expect(readFileSync(join(MACROS, "priv.plan"), "utf8")).toBe(`${text}interceptor wait-stable\n`)
    expect(readdirSync(MACROS).filter(f => f.includes(".tmp"))).toEqual([])
  })

  test("list shows name, start site, step count and saved date; show prints the file", () => {
    const rows = listMacros(MACROS)
    const row = rows.find(r => r.name === "sort-newest")!
    expect(row.site).toBe("groups.example.test")
    expect(row.steps).toBe(5) // tab new, wait-stable, click, click, type
    const out = cli("macro", "list")
    expect(out.code).toBe(0)
    expect(out.stdout).toMatch(/sort-newest\s+groups\.example\.test\s+5\s+\d{4}-\d{2}-\d{2}T/)
    expect(cli("macro", "show", "sort-newest").stdout).toContain("# Macro: sort-newest")
    expect(cli("macro", "list", "--no-skills-hint").code).toBe(0)
    expect(cli("macro", "list", "--bogus").stderr).toContain("unknown flag '--bogus' for 'macro'")
    // Every spelling of one command says the same.
    const right = cli("macro", "show", "sort-newest", "--title", "x")
    expect(right.stdout).toContain("# Macro: sort-newest")
    for (const same of [["show", "sort-newest", "--title=x"], ["--title=x", "show", "sort-newest"], ["--title", "x", "--full", "show", "sort-newest"]]) expect(cli("macro", ...same)).toEqual(right)
  })

  test("a macro that cannot be read stays in the list, with the reason and every field the tray reads", () => {
    const files = { "bad-quote": 'interceptor click "button:OK\n', "bad-line": "interceptor ios shot --out\n" }
    for (const [name, text] of Object.entries(files)) writeFileSync(join(MACROS, `${name}.plan`), text)
    // What is kept beside a macro can be spoiled too, and takes nothing out of the list.
    writeFileSync(join(MACROS, "bad-line.json"), "null")
    try {
      const out = cli("macro", "list")
      expect(out.code).toBe(0)
      expect(out.stdout).toMatch(/^bad-quote +- +1 +- +Needs a look$/m)
      expect(out.stdout).toMatch(/^warning: 'bad-quote' cannot be read: line 1: .*unterminated/m)
      expect(out.stdout).toContain("warning: 'bad-line' cannot be read: --out requires a value")
      expect(JSON.parse(cli("macro", "list", "--json").stdout).data.find((r: { name: string }) => r.name === "bad-line"))
        .toMatchObject({ name: "bad-line", title: "bad-line", steps: 1, keep: "steps", asks: 0, inputs: [], ran: "Needs a look", problem: expect.stringContaining("--out requires a value") })
    } finally { for (const name of Object.keys(files)) rmSync(join(MACROS, `${name}.plan`)); rmSync(join(MACROS, "bad-line.json")) }
  })

  test("a rename that cannot write says why, not that the name exists", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return
    const dir = join(TEMP, "readonly-macros")
    mkdirSync(dir)
    writeMacro("src", "# Macro: src\n\ninterceptor wait-stable\n", { dir })
    chmodSync(dir, 0o500)
    try {
      expect(() => renameMacro("src", "dst", dir)).toThrow(/EACCES|permission/i)
      expect(() => renameMacro("src", "dst", dir)).not.toThrow("already exists")
    } finally { chmodSync(dir, 0o700) }
    expect(existsSync(join(dir, "src.plan"))).toBe(true)
  })

  test("rename keeps the plan and updates the header; rm removes it; unknown names fail", () => {
    expect(cli("macro", "rename", "sort-newest", "by-newest").code).toBe(0)
    expect(existsSync(join(MACROS, "sort-newest.plan"))).toBe(false)
    expect(readFileSync(join(MACROS, "by-newest.plan"), "utf8")).toContain("# Macro: by-newest")
    expect(cli("macro", "rename", "by-newest", "priv").stderr).toContain("already exists")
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
    const [first] = applyStart(parseScript('interceptor tab new --reuse "https://old.example/"'), { url: "https://new.example/" })
    expect([first.argv, first.text]).toEqual([["tab", "new", "--reuse", "https://new.example/"], 'interceptor tab new --reuse "https://new.example/"'])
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
    const text = ["# Macro: ref-flow", 'interceptor tab new "https://a.example.test/"', 'interceptor click "button:Press"', "# ref e3 (no accessible name) — falling back to ref id, may be stale", 'interceptor click "e3"'].join("\n")
    expect(macroPlanError("ref-flow", text)).toContain("line 5 (click e3)")
    expect(macroPlanError("ref-flow", text)).toContain("role:name")
    expect(macroPlanError("ok", text.split("\n").slice(0, 3).join("\n"))).toBeUndefined()
    expect(macroPlanError("bracketed", 'interceptor click "[e3]"')).toContain("line 1")
    expect(macroPlanError("framed", 'interceptor click "e2_7"')).toContain("line 1")
    expect(macroPlanError("typed", 'interceptor type "e12" "hello"')).toContain("line 1 (type e12)")
    expect(macroPlanError("dbl", 'interceptor dblclick "e12"')).toContain("line 1 (dblclick e12)")
  })

  test("macroSaveError names why a plan is not worth keeping, and passes a plan with steps it cannot replay", () => {
    expect(macroSaveError("# (no events for session s)")).toContain("no replayable steps")
    expect(macroSaveError('interceptor type "textbox:A" "unterminated')).toContain("cannot be read back")
    expect(macroSaveError('interceptor tab new "https://a.test/"\ninterceptor click "button:Go"')).toBeUndefined()
    expect(macroSaveError('interceptor tab new "https://a.test/"\ninterceptor click "e3"')).toBeUndefined()
  })

  test("--url refuses non-http URLs and a macro with no opening tab", () => {
    const steps = parseScript(plan())
    expect(() => applyStart(steps, { url: "javascript:alert(1)" })).toThrow("http or https")
    expect(() => applyStart(steps, { url: "nope" })).toThrow("not a valid URL")
    expect(() => applyStart(steps.slice(1), { url: "https://a.test/" })).toThrow("no opening")
  })
})
