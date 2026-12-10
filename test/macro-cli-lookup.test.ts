// How the daemon finds and starts the CLI for extension-requested macro runs.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cliCommand, macroChildEnv, MACOS_PKG_CLI_PATHS } from "../daemon/macro-cli"

const ROOT = mkdtempSync(join(tmpdir(), "interceptor-cli-lookup-"))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

describe("cliCommand", () => {
  test("macOS pkg layout: the support folder named Interceptor is not the CLI; /usr/local/bin/interceptor is", () => {
    // <root>/Application Support/Interceptor/interceptor-daemon, as the pkg lays it out.
    // `../interceptor` from there is the folder `Interceptor` on a case-insensitive disk.
    const support = join(ROOT, "Application Support", "Interceptor")
    mkdirSync(support, { recursive: true })
    const execPath = join(support, "interceptor-daemon")
    writeFileSync(execPath, "")
    const installed = new Set([MACOS_PKG_CLI_PATHS[0]])
    const isFile = (p: string): boolean => installed.has(p) || p === execPath
    expect(cliCommand({ env: {}, execPath, argv1: undefined, platform: "darwin", isFile })).toEqual(["/usr/local/bin/interceptor"])
  })

  test("a folder is never taken for the CLI", () => {
    // The daemon sits in a folder literally named `interceptor`, so `<dir>/../interceptor` is that folder on any disk.
    const support = join(ROOT, "Support2", "interceptor")
    mkdirSync(support, { recursive: true })
    expect(cliCommand({ env: {}, execPath: join(support, "interceptor-daemon"), argv1: undefined, platform: "linux" })).toBeUndefined()
  })

  test("build layout: the CLI beside the daemon's folder is found", () => {
    const bin = join(ROOT, "stage")
    mkdirSync(join(bin, "daemon"), { recursive: true })
    writeFileSync(join(bin, "interceptor"), "")
    expect(cliCommand({ env: {}, execPath: join(bin, "daemon", "interceptor-daemon"), argv1: undefined, platform: "linux" })).toEqual([join(bin, "interceptor")])
  })

  test("source layout runs cli/index.ts with the same runtime; INTERCEPTOR_CLI_BIN overrides both", () => {
    expect(cliCommand({ env: {}, execPath: "/bun", argv1: "/repo/daemon/index.ts", platform: "linux" })).toEqual(["/bun", "/repo/cli/index.ts"])
    expect(cliCommand({ env: { INTERCEPTOR_CLI_BIN: "/opt/i" }, execPath: "/bun", argv1: "/repo/daemon/index.ts" })).toEqual(["/opt/i"])
  })
})

describe("macroChildEnv", () => {
  test("drops the scope of whoever started the daemon and adds the run id", () => {
    const env = macroChildEnv({
      PATH: "/usr/bin", INTERCEPTOR_TEMP: "/t", CLAUDE_CODE_SESSION_ID: "s1", INTERCEPTOR_SESSION_ID: "s2", CODEX_THREAD_ID: "t",
      INTERCEPTOR_GROUP: "g", INTERCEPTOR_CONTEXT: "c", INTERCEPTOR_IN_RUN: "1", INTERCEPTOR_MCP: "1",
    }, { INTERCEPTOR_MACRO_RUN_ID: "r1" })
    expect(env).toEqual({ PATH: "/usr/bin", INTERCEPTOR_TEMP: "/t", INTERCEPTOR_MACRO_RUN_ID: "r1" })
  })
})
