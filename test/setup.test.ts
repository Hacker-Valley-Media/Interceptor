import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"
import { ownCodexHome, setupInstall, setupStatus, type SetupOptions } from "../cli/commands/setup"
import { claudeDesktopDir } from "../cli/mcp/install"

let home: string, o: SetupOptions
const claudeConfig = () => join(claudeDesktopDir(home, {}), "claude_desktop_config.json")
const app = (id: string) => setupStatus(o).find(a => a.ids.includes(id))

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "itc-setup-"))
  const packDir = join(home, "Interceptor", "skills")
  for (const name of ["interceptor", "interceptor-browser"]) {
    mkdirSync(join(packDir, name), { recursive: true })
    writeFileSync(join(packDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`)
  }
  const execPath = join(home, "bin", process.platform === "win32" ? "interceptor.exe" : "interceptor")
  mkdirSync(join(home, "bin"))
  writeFileSync(execPath, "", { mode: 0o755 })
  o = { home, env: {}, packDir, execPath, chatgpt: false }
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe("setup", () => {
  test("a computer with only Claude Desktop: everything is missing, one install adds it, the second changes nothing", () => {
    expect(setupStatus(o)).toEqual([])
    mkdirSync(claudeDesktopDir(home, {}), { recursive: true })
    expect(app("claude-desktop")).toMatchObject({ label: "Claude", missing: true, mcp: { state: "missing" }, skills: { state: "missing", there: 0, total: 2, onlyIn: "Code tab" } })

    const first = setupInstall("claude-desktop", o)
    expect(first).toMatchObject({ added: ["skill interceptor", "skill interceptor-browser", "MCP server"], failed: [], reopen: true })
    expect(first.app).toMatchObject({ missing: false, mcp: { state: "there" }, skills: { state: "there", there: 2 } })
    expect(JSON.parse(readFileSync(claudeConfig(), "utf-8")).mcpServers.interceptor).toEqual({ command: o.execPath, args: ["mcp", "serve"] })

    const before = readFileSync(claudeConfig(), "utf-8")
    expect(setupInstall("claude-desktop", o)).toMatchObject({ added: [], failed: [], reopen: false })
    expect(readFileSync(claudeConfig(), "utf-8")).toBe(before)
  })

  test("what is the person's own stays, and is said to be theirs", () => {
    mkdirSync(join(home, ".claude", "skills", "interceptor"), { recursive: true })
    writeFileSync(join(home, ".claude", "skills", "interceptor", "SKILL.md"), "mine")
    const config = '{"mcpServers":{"interceptor":{"command":"npx","args":["mine"]}}}'
    writeFileSync(join(home, ".claude.json"), config)
    const report = setupInstall("claude", o)
    expect(report).toMatchObject({ added: ["skill interceptor-browser"], failed: [] })
    expect(report.app).toMatchObject({ missing: false, mcp: { state: "yours" }, skills: { state: "yours", there: 1, yours: ["interceptor"] } })
    expect(readFileSync(join(home, ".claude", "skills", "interceptor", "SKILL.md"), "utf-8")).toBe("mine")
    expect(readFileSync(join(home, ".claude.json"), "utf-8")).toBe(config)
  })

  test("an entry that is switched off, or whose program is gone, cannot run or cannot be checked, does not count as there", () => {
    mkdirSync(join(home, ".cursor"))
    mkdirSync(join(home, "folder", "interceptor"), { recursive: true })
    mkdirSync(join(home, "text"))
    writeFileSync(join(home, "text", "interceptor"), "", { mode: 0o644 })
    const entry = { command: o.execPath, args: ["mcp", "serve"], env: { INTERCEPTOR_MCP_ALLOW: "destructive" } }
    const state = (change: object) => {
      writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { interceptor: { ...entry, ...change } } }))
      return app("cursor")!.mcp!.state
    }
    expect(state({})).toBe("there")
    for (const change of [{ disabled: true }, { enabled: false }, { command: join(home, "gone", "interceptor") }, { args: [] },
      { command: "interceptor" }, { command: "./interceptor" }, { command: join(home, "folder", "interceptor") }]) expect(state(change), JSON.stringify(change)).toBe("yours")
    // Windows has no execute permission.
    if (process.platform !== "win32") expect(state({ command: join(home, "text", "interceptor") })).toBe("yours")
  })

  test("an Interceptor that came without skills says so, and never counts them as there", () => {
    mkdirSync(join(home, ".cursor"))
    mkdirSync(join(home, ".openclaw"))
    writeFileSync(join(home, ".claude.json"), "{}")
    mkdirSync(join(home, "empty"))
    for (const packDir of [null, join(home, "empty"), join(home, "gone")]) {
      o.packDir = packDir
      expect(app("openclaw")).toMatchObject({ missing: false, skills: { state: "unavailable", there: 0, total: 0 } })
      expect(setupInstall("openclaw", o)).toMatchObject({ added: [], failed: [expect.stringContaining("came without them")], reopen: false })
      expect(setupInstall("claude", o).failed).toEqual([expect.stringContaining("came without them")])
      expect(app("claude")!.mcp).toEqual({ state: "there" })
      expect(app("cursor")!.skills).toBeUndefined()
    }
  })

  test("an install for Claude does not make it look as if Claude Code were here", () => {
    mkdirSync(claudeDesktopDir(home, {}), { recursive: true })
    setupInstall("claude-desktop", o)
    expect(existsSync(join(home, ".claude", "skills", "interceptor"))).toBe(true)
    expect(setupStatus(o).map(a => a.id)).toEqual(["claude-desktop"])
    writeFileSync(join(home, ".claude.json"), "{}")
    expect(setupStatus(o).map(a => a.id)).toEqual(["claude-desktop", "claude"])
  })

  test("a config that cannot be read: the skills are added, the server is not, and after a repair only the server is", () => {
    mkdirSync(join(home, ".claude"))
    writeFileSync(join(home, ".claude.json"), "{ broken")
    expect(app("claude")!.mcp).toMatchObject({ state: "unreadable" })
    const first = setupInstall("claude", o)
    expect(first.added).toEqual(["skill interceptor", "skill interceptor-browser"])
    expect(first.failed).toEqual([expect.stringContaining("not valid JSON")])
    expect(readFileSync(join(home, ".claude.json"), "utf-8")).toBe("{ broken")
    writeFileSync(join(home, ".claude.json"), "{}")
    expect(setupInstall("claude", o)).toMatchObject({ added: ["MCP server"], failed: [] })
  })

  test.skipIf(process.platform !== "darwin")("ChatGPT and Codex are one row while they share a folder, and two with a CODEX_HOME of its own", () => {
    mkdirSync(join(home, ".codex"))
    o.chatgpt = true
    expect(setupStatus(o).map(a => [a.ids, a.label])).toEqual([[["chatgpt", "codex"], "ChatGPT and Codex"]])
    o.env = { CODEX_HOME: join(home, "other") }
    mkdirSync(o.env.CODEX_HOME!)
    expect(setupStatus(o).map(a => a.ids)).toEqual([["chatgpt"], ["codex"]])
    setupInstall("codex", o)
    expect(app("codex")!.missing).toBe(false)
    expect(app("chatgpt")!.missing).toBe(true)
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false)
    setupInstall("chatgpt", o)
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(true)
  })

  test("a CODEX_HOME that leads to the usual folder is not one of its own", () => {
    mkdirSync(join(home, ".codex"))
    symlinkSync(join(home, ".codex"), join(home, "link"), process.platform === "win32" ? "junction" : undefined)
    for (const [env, own] of [[{}, false], [{ CODEX_HOME: "" }, false], [{ CODEX_HOME: join(home, ".codex") }, false], [{ CODEX_HOME: join(home, "link") }, false], [{ CODEX_HOME: join(home, "other") }, true]] as const) {
      expect(ownCodexHome(home, env), JSON.stringify(env)).toBe(own)
    }
  })

  test("an app that is not here, and a name that is none, make nothing", () => {
    const before = readdirSync(home)
    expect(() => setupInstall("cursor", o)).toThrow("Cursor is not on this computer")
    for (const id of ["../claude", "--force", "constructor", "claude;touch x", ""]) expect(() => setupInstall(id, o)).toThrow("no app named")
    expect(readdirSync(home)).toEqual(before)
  })

  test("a program that is not an installed interceptor is never written into a config", () => {
    mkdirSync(join(home, ".cursor"))
    for (const execPath of ["interceptor", "./interceptor", join(home, "interceptor-daemon"), join(home, "bun")]) {
      expect(setupInstall("cursor", { ...o, execPath }).failed).toEqual([expect.stringContaining("not an installed Interceptor")])
    }
    expect(readdirSync(join(home, ".cursor"))).toEqual([])
  })
})

test("the command prints JSON, and starts no daemon and leaves no hint behind", () => {
  mkdirSync(join(home, ".cursor"))
  const temp = join(home, "temp")
  mkdirSync(temp)
  const { INTERCEPTOR_NO_SKILLS_HINT: _, CODEX_HOME: __, ...env } = process.env
  const run = (...args: string[]) => captureShell(process.execPath, [join(import.meta.dir, "../cli/index.ts"), "setup", ...args], {
    timeout: 30000,
    env: { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, "a"), LOCALAPPDATA: join(home, "l"), XDG_CONFIG_HOME: join(home, "x"), TMPDIR: temp, TEMP: temp, TMP: temp, INTERCEPTOR_TEMP: temp },
  })
  const status = run("--json")
  expect(JSON.parse(String(status.stdout)).data.apps.find((a: { id: string }) => a.id === "cursor")).toMatchObject({ missing: true, mcp: { state: "missing" } })
  expect(run("install", "nope", "--json").status).toBe(1)
  expect(run("remove").status).toBe(1)
  expect(readdirSync(temp)).toEqual([])
  expect(lstatSync(join(home, ".cursor")).isDirectory()).toBe(true)
}, 60000)
