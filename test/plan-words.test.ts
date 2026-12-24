// How a recorded value is written into a plan and read back by `interceptor run`: the exporter's
// quoteArg and the plan's splitLine must agree for every value, because a plan the runner reads
// differently from how it was recorded would type or click something else.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { quoteArg, splitLine } from "../shared/plan-words"
import { captureShell } from "./helpers/shell-capture"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-plan-words-"))
afterAll(() => rmSync(TEMP, { recursive: true, force: true }))

// Each is a value a person could have typed or a page could have named a control.
const VALUES = [
  "plain words",
  'say "hi" and \'bye\'',
  "back\\slash and \\\\ two and trailing\\",
  "Pay $5 $HOME ${x} $(date) `now`",
  "line one\nline two",
  "windows\r\nbreak and\ttab",
  "ends with newline\n",
  "--force",
  "-5",
  "$'looks like ansi'",
  "unicode — é 日本   sep",
  "\u0001\u0007 control",
  "",
]

describe("quoteArg and splitLine", () => {
  test("every value is read back as one word, exactly as recorded", () => {
    for (const value of VALUES) {
      expect(splitLine(`interceptor type ${quoteArg("textbox:Notes")} ${quoteArg(value)}`)).toEqual(["interceptor", "type", "textbox:Notes", value])
    }
  })

  test("a value with a line break stays on one line of the plan", () => {
    expect(quoteArg("a\nb\r\nc")).not.toMatch(/[\r\n]/)
    expect(quoteArg("a\nb")).toBe("$'a\\nb'")
  })

  test("scripts written before $'...' was read keep their meaning", () => {
    expect(splitLine('type e1 "a\\nb"')).toEqual(["type", "e1", "a\\nb"])
    expect(splitLine("type e1 'it''s' $HOME")).toEqual(["type", "e1", "its", "$HOME"])
    expect(splitLine('click "button:Save \\"all\\""')).toEqual(["click", "button:Save \"all\""])
    expect(() => splitLine("type e1 $'open")).toThrow("unterminated")
  })

  test("through the real runner, a child process receives each value as its single argument", () => {
    for (const [i, value] of VALUES.entries()) {
      if (value === "") continue
      const file = join(TEMP, `plan-${i}.txt`)
      // The unknown command word is echoed back by the child CLI, so what it prints is exactly the argument it received.
      writeFileSync(file, `# Replay plan for session s1\ninterceptor ${quoteArg(value)}\n`)
      const r = captureShell(process.execPath, ["run", "cli/index.ts", "run", file, "--json", "--no-skills-hint"], { env: { ...process.env, INTERCEPTOR_TEMP: TEMP }, timeout: 30_000 })
      const step = JSON.parse(r.stdout).data.steps[0] as { stderr: string; stdout: string }
      expect(`${step.stderr}${step.stdout}`).toContain(`error: unknown command '${value}'. Run 'interceptor help' for usage.`)
    }
  })
})
