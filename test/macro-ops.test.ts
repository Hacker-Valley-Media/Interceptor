// Extension run requests: what the daemon replies before it starts the CLI.
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleMacroOp, EXTENSION_MACRO_OPS, type MacroDeps } from "../daemon/macro-ops"
import { MacroRuns } from "../daemon/macro-runs"

const dir = mkdtempSync(join(tmpdir(), "interceptor-macro-ops-"))
process.on("exit", () => rmSync(dir, { recursive: true, force: true }))

const deps = (cliAvailable: boolean): MacroDeps & { spawned: string[][] } => {
  const spawned: string[][] = []
  return {
    runs: new MacroRuns(),
    cliAvailable: () => cliAvailable,
    spawned,
    spawnCli: (args) => { spawned.push(args); return { exited: new Promise(() => {}) } },
  }
}
const withMacro = (lines: string[], fn: () => Promise<void>): Promise<void> => {
  const saved = process.env.INTERCEPTOR_MACROS_DIR
  process.env.INTERCEPTOR_MACROS_DIR = dir
  writeFileSync(join(dir, "flow.plan"), `# Macro: flow\n\n${lines.join("\n")}\n`)
  return fn().finally(() => { if (saved === undefined) delete process.env.INTERCEPTOR_MACROS_DIR; else process.env.INTERCEPTOR_MACROS_DIR = saved })
}
const PLAN = ['interceptor tab new "https://a.example.test/one"', "interceptor wait-stable", "interceptor read", 'interceptor click "button:Press"']

describe("run request", () => {
  test("with no CLI to start, replies with an error and registers no run", () => withMacro(PLAN, async () => {
    const d = deps(false)
    const reply = await handleMacroOp("run", { name: "flow" }, d, EXTENSION_MACRO_OPS)
    expect(reply).toMatchObject({ success: false, error: expect.stringContaining("CLI not found") })
    expect(d.runs.list()).toEqual([])
    expect(d.spawned).toEqual([])
  }))

  test("a Run here reply counts the steps the run plays, without the opening tab new", () => withMacro(PLAN, async () => {
    const d = deps(true)
    const here = await handleMacroOp("run", { name: "flow", tabId: 7 }, d, EXTENSION_MACRO_OPS)
    expect(here).toMatchObject({ success: true, data: { total: 3 } })
    const plain = await handleMacroOp("run", { name: "flow" }, d, EXTENSION_MACRO_OPS)
    expect(plain).toMatchObject({ success: true, data: { total: 4 } })
  }))

  test("a macro with a recorded-ref step is refused with its line named, and no run is registered", () => withMacro(['interceptor tab new "https://a.example.test/"', 'interceptor click "e3"'], async () => {
    const d = deps(true)
    const reply = await handleMacroOp("run", { name: "flow" }, d, EXTENSION_MACRO_OPS)
    expect(reply).toMatchObject({ success: false, error: expect.stringContaining("line 4 (click e3)") })
    expect(d.runs.list()).toEqual([])
    expect(d.spawned).toEqual([])
  }))
})
