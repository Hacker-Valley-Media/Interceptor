// Steps of a plan that a replay cannot honour, found before any step runs. `macro run` checks every macro;
// `interceptor run` checks only plans `monitor export --plan` wrote, so scripts people wrote keep working.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FLAG_INVENTORY } from "../cli/normalize"
import { planProblems } from "../shared/plan-safety"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-plan-safety-"))
afterAll(() => rmSync(TEMP, { recursive: true, force: true }))
// An isolated, daemon-less home: a step that gets past the check fails at once instead of reaching a real browser.
const run = (file: string) => {
  const r = captureShell(process.execPath, ["run", "cli/index.ts", "run", file, "--no-skills-hint"], { env: { ...process.env, INTERCEPTOR_TEMP: TEMP }, timeout: 30_000 })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

const HEADER = "# Replay plan for session s1\n# Generated at 2026-01-01T00:00:00.000Z\n\n"

describe("planProblems", () => {
  test("names each unusable line: a ref, a masked field, a recorded tab", () => {
    const text = [
      '# Macro: m', 'interceptor tab new "https://a.test/"', 'interceptor click "button:Go"',
      "# ref e3 (no accessible name) — falling back to ref id, may be stale", 'interceptor click "e3"',
      "# TODO: type into textbox:Password — original value was masked (length 8)",
      'interceptor click "button:Next" --tab 41', 'interceptor tab switch 41',
    ].join("\n")
    expect(planProblems(text, "macro").map(p => [p.line, p.kind])).toEqual([[5, "ref"], [6, "manual"], [7, "scope"], [8, "scope"]])
  })

  test("in a recorded plan a ref is flagged only when the exporter marked it; a bare ref in other scripts is the author's", () => {
    expect(planProblems('interceptor read\ninterceptor click e3', "recorded")).toEqual([])
    expect(planProblems('# ref e3 (no accessible name)\ninterceptor click "e3"', "recorded").map(p => p.kind)).toEqual(["ref"])
    expect(planProblems('interceptor click "button:Go" --group work', "recorded")).toEqual([])
    expect(planProblems('interceptor click "button:Go" --tab 7', "recorded").map(p => p.kind)).toEqual(["scope"])
  })

  test("a --json or --ws flag before or after the command does not hide a ref or a recorded tab", () => {
    const text = ['interceptor --json click "e3"', 'interceptor click "e4" --ws', 'interceptor --json tab switch 41'].join("\n")
    expect(planProblems(text, "macro").map(p => [p.line, p.kind])).toEqual([[1, "ref"], [2, "ref"], [3, "scope"]])
  })

  test("a ref is found after type's own flags, and a flag's value is not taken for the target", () => {
    expect(planProblems('interceptor type --append "e3" "hello"\ninterceptor type --trusted "e4" "hi"', "macro").map(p => [p.line, p.kind])).toEqual([[1, "ref"], [2, "ref"]])
    expect(planProblems('interceptor type "textbox:Name" --secret e3', "macro")).toEqual([])
    expect(planProblems('interceptor type --secret pw "textbox:Password"', "macro")).toEqual([])
    expect(planProblems('interceptor type --secret pw "e5"', "macro").map(p => p.line)).toEqual([1])
  })

  test("a macro keeps no --group, --context or --any-tab of the session that recorded it", () => {
    for (const flag of ["--group work", "--context c1", "--any-tab", "--frame 3"]) {
      expect(planProblems(`interceptor click "button:Go" ${flag}`, "macro").map(p => p.kind)).toEqual(["scope"])
    }
  })
})

describe("interceptor run on a recorded plan", () => {
  test("stops before the first step on a stale-ref line, naming it", () => {
    const file = join(TEMP, "recorded-ref.plan")
    writeFileSync(file, `${HEADER}interceptor wait-stable\n# ref e3 (no accessible name) — falling back to ref id, may be stale\ninterceptor click "e3"\n`)
    const r = run(file)
    expect(r.code).toBe(1)
    expect(r.out).toContain("line 6 (click e3)")
    expect(r.out).toContain("Nothing was run")
    expect(r.out).not.toContain("[1/")
  })

  test("stops on a masked field instead of skipping it and reporting success", () => {
    const file = join(TEMP, "recorded-masked.plan")
    writeFileSync(file, `${HEADER}interceptor wait-stable\n# TODO: type into textbox:Password — original value was masked (length 8)\n`)
    const r = run(file)
    expect(r.code).toBe(1)
    expect(r.out).toContain("line 5 needs input that was not recorded")
  })

  test("a recorded ref is found where the command line finds it, with flags before it", () => {
    for (const line of ["click --trusted e3", "click --at 5,5 e3", "type --secret=pw e3", "type --secret pw e3", "type --append e3 more", "dblclick --os e3"]) expect(planProblems(`interceptor ${line}`, "macro").map(p => p.kind), line).toEqual(["ref"])
    for (const line of ["check e3 true", "select e3 Meals", "focus e3", "hover e3", "drag e3 --to 5,5", "act e3", "macos type e3 --secret login --app Notes"]) expect(planProblems(`interceptor ${line}`, "macro").map(p => p.kind), line).toEqual(["ref"])
    for (const line of ['check "checkbox:Agree" true', 'select "combobox:Meal" e3', "focus", "macos type e3 --app Notes", 'macos type "AXTextField:To" --secret login']) expect(planProblems(`interceptor ${line}`, "macro"), line).toEqual([])
    for (const line of ['click --selector "e3"', 'click --trusted "button:Save"', 'type "textbox:Name" e3']) expect(planProblems(`interceptor ${line}`, "macro"), line).toEqual([])
    // Every flag of these commands that takes a value is known here.
    for (const command of ["click", "dblclick", "rightclick", "type", "act", "check", "select", "focus", "hover", "drag"]) for (const flag of FLAG_INVENTORY.value[command] ?? []) expect(planProblems(`interceptor ${command} ${flag} "button:Save" e3`, "macro"), `${command} ${flag}`).toHaveLength(1)
  })

  test("text after -- is a value, even when it spells a scope flag or looks like a ref", () => {
    expect(planProblems('interceptor type "textbox:Name" -- "--tab"\ninterceptor type "textbox:Name" -- "e3"', "macro")).toEqual([])
    expect(planProblems('interceptor type "textbox:Name" --tab 5 -- "x"', "macro")).toHaveLength(1)
  })

  test("a script someone wrote, with a bare ref and a --tab, still runs its steps", () => {
    const file = join(TEMP, "hand-written.txt")
    writeFileSync(file, "interceptor click e3 --tab 7\n")
    // The click step starts a detached daemon in the isolated temp dir; stop it before the dir is removed.
    try {
      const r = run(file)
      expect(r.out).toContain("[1/1] interceptor click e3 --tab 7")
      expect(r.out).not.toContain("Nothing was run")
    } finally {
      captureShell(process.execPath, ["run", "cli/index.ts", "daemon", "stop", "--reason", "manual", "--no-skills-hint"], { env: { ...process.env, INTERCEPTOR_TEMP: TEMP }, timeout: 30_000 })
    }
  })
})
