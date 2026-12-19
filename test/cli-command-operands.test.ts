import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { captureSubprocessSync } from "../shared/subprocess-sync"

// Keep the public argv, normalization, dispatch and exit paths. Replace both
// native transports and all bootstrap probes before loading the CLI.
const program = `
  import { mock } from "bun:test"
  import { homedir } from "node:os"
  if (homedir() !== process.env.HOME) process.exit(78)
  Object.defineProperty(process, "platform", { value: "darwin" })
  mock.module("./cli/daemon-spawn", () => ({ ensureDaemon: async () => {}, startDaemon: () => process.exit(78) }))
  const renderer = await import("./cli/lib/status-renderer")
  mock.module("./cli/lib/status-renderer", () => ({
    ...renderer, readStatusSnapshot: () => ({ daemon: true, mode: "browser-only", transport: "unix:fake" }),
    detectConfiguredBrowsers: () => [], detectMacOSDefaultBrowser: () => null,
  }))
  const reply = async action => {
    console.error("sent " + JSON.stringify(action))
    return { success: true, data: action.type === "tab_list" ? [{id: 1}] : [] }
  }
  const transport = await import("./cli/transport")
  const send = async action => ({ result: await reply(action) })
  mock.module("./cli/transport", () => ({ ...transport, sendCommand: send, sendCommandWs: send }))
  mock.module("./daemon/desktop-provider", () => ({ callDesktopProvider: reply }))
  await import("./cli/index.ts")
`

function cli(args: string[], files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "interceptor-argv-"))
  try {
    for (const [path, data] of Object.entries({ "Library/LaunchAgents/com.interceptor.bridge.plist": "", ...files })) {
      mkdirSync(dirname(join(home, path)), { recursive: true })
      writeFileSync(join(home, path), data)
    }
    const start = Date.now()
    const { status, stdout, stderr } = captureSubprocessSync(process.execPath, ["-e", program, "--", "cli/index.ts", ...args], {
      cwd: join(import.meta.dir, ".."), timeout: 6000, encoding: "utf8",
      env: { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), TMPDIR: home,
        INTERCEPTOR_ALL_SURFACES: "1", INTERCEPTOR_NO_SKILLS_HINT: "1" },
    })
    const ms = Date.now() - start
    const sent = stderr.split("\n").filter(line => line.startsWith("sent ")).map(line => JSON.parse(line.slice(5)))
    const contents = Object.fromEntries(Object.keys(files).map(path => [path, readFileSync(join(home, path), "utf8")]))
    return { status, stdout, stderr, sent, ms, contents }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function action(...args: string[]) {
  const result = cli(args)
  expect(result.status, result.stderr).toBe(0)
  expect(result.sent).toHaveLength(1)
  return result.sent[0]
}

test("init respects the global JSON switch and the option terminator", () => {
  for (const args of [["init", "--json"], ["--json", "init"]]) {
    expect(JSON.parse(cli(args).stdout)).toMatchObject({ daemon: true, transport: "unix:fake" })
  }
  expect(cli(["init", "--", "--json"]).stdout).toContain("ready.")
})

for (const [verb, arg, probe] of [["group", "list", "contexts"], ["init", "--verbose", "tab_list"]]) {
  test(verb + " releases its two-second deadline after a prompt reply", () => {
    const result = cli([verb, arg])
    expect(result.status, result.stderr).toBe(0)
    expect(result.sent[0]?.type).toBe(probe)
    expect(result.ms).toBeLessThan(1800)
  })
}

for (const surface of ["macos", "desktop"]) {
  test(surface + " type reads the text after targeting flags", () => {
    expect(action(surface, "type", "--app", "Notes", "hello")).toMatchObject({ app: "Notes", text: "hello" })
    expect(action(surface, "type", "e5", "--literal", "--app", "Notes")).toMatchObject({ app: "Notes", ref: "e5", text: "--literal" })
    expect(action(surface, "type", "--app=x")).toMatchObject({ text: "--app=x" })
  })
  test(surface + " type accepts a target between ref and text", () => {
    expect(action(surface, "type", "e5", "--pid", "42", "hello")).toMatchObject({ pid: 42, ref: "e5", text: "hello" })
  })
  test(surface + " type keeps the ref and text when --per-char separates them", () => {
    expect(action(surface, "type", "--app", "Notes", "e5", "--per-char", "demo"))
      .toEqual({ type: "macos_type", app: "Notes", ref: "e5", text: "demo", perChar: true })
    expect(action(surface, "type", "--pid", "42", "e5", "--per-char", "demo", "--window", "7"))
      .toEqual({ type: "macos_type", pid: 42, ref: "e5", text: "demo", perChar: true, window: 7 })
    expect(action(surface, "type", "--window", "7", "e5", "--per-char", "--app", "Notes", "demo"))
      .toEqual({ type: "macos_type", app: "Notes", window: 7, ref: "e5", text: "demo", perChar: true })
  })
  test(surface + " type never sends a target flag as missing ref text", () => {
    for (const before of [[], ["--per-char"]]) {
      const result = cli([surface, "type", ...before, "e5", "--app", "Notes"])
      expect(result.sent).toEqual([])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("text")
    }
  })
  test(surface + " resize does not borrow height from --width", () => {
    const resize = action(surface, "resize", "e1", "--width", "800")
    expect(resize.width).toBe(800)
    expect(resize.height).toBeUndefined()
    expect(action(surface, "resize", "e1", "--width", "0", "--height", "480")).toMatchObject({ width: 0, height: 480 })
  })
  test(surface + " move keeps y zero", () => {
    expect(action(surface, "move", "e1", "--x", "200", "--y", "0")).toMatchObject({ x: 200, y: 0 })
    expect(action(surface, "move", "e1", "--x", "100")).toMatchObject({ x: 100, y: 0 })
    expect(action(surface, "move", "e1", "--x", "0", "-30")).toMatchObject({ x: 0, y: 0 })
    expect(action(surface, "move", "e1", "-30", "--y", "0")).toMatchObject({ x: -30, y: 0 })
  })
  for (const args of [
    ["move", "e1034", "--width", "920", "--height", "980"],
    ["move", "e5", "--x", "0", "--y", "40", "90"],
    ["resize", "e5", "--width", "0", "--height", "40", "90"],
    ["resize", "e5", "--x", "0", "--y", "-20"],
    ["resize", "--app", "TextEdit", "--window", "9876", "--width", "920"],
    ["resize", "--app", "TextEdit", "--window", "18375", "1100", "900"],
    ["resize", "--app", "TextEdit", "--window", "5757", "975x900"],
    ["move", "--x", "1", "--y", "2"],
    ["resize", "920", "980"],
    ["move", "e5", "--other", "42"],
    ["resize"],
    ["move"],
  ]) {
    test(surface + " refuses invalid geometry before dispatch: " + args.join(" "), () => {
      const result = cli([surface, ...args])
      expect(result.sent).toEqual([])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(args[0])
    })
  }
  test(surface + " keeps selectors separate from geometry and preserves signed coordinates", () => {
    expect(action(surface, "move", "e5", "--window", "9876", "--y", "-20"))
      .toEqual({ type: "macos_move", ref: "e5", window: 9876, x: 0, y: -20 })
    expect(action(surface, "move", "e5", "-30", "0", "--pid", "42", "--json"))
      .toEqual({ type: "macos_move", ref: "e5", pid: 42, x: -30, y: 0 })
    expect(action(surface, "resize", "e5", "--app", "TextEdit", "--window", "9876", "920", "980"))
      .toEqual({ type: "macos_resize", ref: "e5", app: "TextEdit", window: 9876, width: 920, height: 980 })
    expect(action(surface, "resize", "e5", "--width", "920", "--window", "9876"))
      .toEqual({ type: "macos_resize", ref: "e5", window: 9876, width: 920 })
  })
  test(surface + " vm exec keeps host options out of the command", () => {
    expect(action(surface, "vm", "exec", "myvm", "--user", "root", "--workdir", "/tmp", "--timeout", "10",
      "--env", "A=B", "--env", "C=D", "ls", "-la")).toMatchObject({
      user: "root", workdir: "/tmp", timeout: 10, env: { A: "B", C: "D" }, command: ["ls", "-la"],
    })
  })
  test(surface + " vm exec keeps guest options after -- opaque", () => {
    const guest = ["docker", "run", "--user", "alice", "--tty", "--env", "K=V", "--state-dir", "/guest", "--timeout", "77", "alpine"]
    const exec = action(surface, "vm", "exec", "myvm", "--", ...guest)
    expect(exec.command).toEqual(guest)
    for (const key of ["user", "tty", "env", "stateDir", "timeout"]) expect(exec[key]).toBeUndefined()
  })
  test(surface + " monitor export takes the ID after a format flag", () => {
    expect(action(surface, "monitor", "export", "--json", "sess-123")).toMatchObject({ sid: "sess-123", format: "json" })
    expect(action(surface, "monitor", "export", "--plan", "--sid", "sess-123")).toMatchObject({ sid: "sess-123", format: "plan" })
    const missing = cli([surface, "monitor", "export", "--json"])
    expect(missing.status).toBe(1)
    expect(missing.sent).toEqual([])
  })
  for (const [verb, field, value] of [["text", "input", "hello"], ["file", "path", "/tmp/input.txt"]]) {
    test(surface + " translate " + verb + " accepts language flags before the operand", () => {
      expect(action(surface, "translate", verb, "--from", "en", "--to", "es", value)).toMatchObject({ [field]: value, from: "en", to: "es" })
    })
  }
}

test("macos monitor export accepts its existing options without using their values as session IDs", () => {
  expect(action("macos", "monitor", "export", "sess-123", "--with-bodies")).toMatchObject({ sid: "sess-123" })
  expect(action("macos", "monitor", "export", "--limit", "3", "--plan", "sess-123")).toMatchObject({ sid: "sess-123", limit: 3, format: "plan" })
})

test("macos translate preserves literal text beginning with two hyphens", () => {
  expect(action("macos", "translate", "text", "--literal", "--to", "es")).toMatchObject({ input: "--literal", to: "es" })
})

test("desktop type consumes window selectors, switches and their values", () => {
  expect(action("desktop", "type", "--background-only", "--window", "12", "--window-title", "Notes",
    "--window-bounds", "0,0,640,480", "e5", "hello", "--per-char")).toMatchObject({
    text: "hello", ref: "e5", window: 12, windowTitle: "Notes", backgroundOnly: true, perChar: true,
    windowBounds: { left: 0, top: 0, width: 640, height: 480 },
  })
})

test("style inject keeps CSS and targeting flags separate", () => {
  const css = "body { color: red }"
  expect(action("style", "inject", "--css", css, "--top-only", "--author", "--frame-ids", "0,1"))
    .toEqual({ type: "style_inject", css, origin: "AUTHOR", frameIds: [0, 1] })
  expect(action("style", "inject", "--top-only", "--css", css)).toMatchObject({ css, allFrames: false })
})

for (const args of [["inject"], ["remove"], ["inject", "--css", "--author"], ["remove", "--top-only"]]) {
  test("style rejects missing operands for " + args.join(" "), () => {
    const result = cli(["style", ...args])
    expect(result.status, result.stderr).toBe(1)
    expect(result.sent).toEqual([])
    expect(result.stderr).toContain("requires")
  })
}

for (const verb of ["install", "uninstall"]) {
  const files = { ".claude.json": verb === "install" ? "{}" : '{"mcpServers":{"interceptor":{"command":"fixture"}}}' }
  for (const flags of [["--into"], ["--into", ""], ["--into", "claude,codxe"], ["--into=codxe"],
    ["--into", "claude,"], ["--into", "claude", "--into", "codxe"]]) {
    test("mcp " + verb + " refuses " + JSON.stringify(flags) + " before any writes", () => {
      const result = cli(["mcp", verb, ...flags], files)
      expect(result.contents).toEqual(files)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("--into")
    })
  }
  for (const flags of [[], ["--json"]]) {
    test(["mcp", verb, ...flags, "propagates a client error"].join(" "), () => {
      const invalid = { ".claude.json": "invalid JSON" }
      const result = cli(["mcp", verb, "--into", "claude", ...flags], invalid)
      expect(result.contents).toEqual(invalid)
      expect(result.stdout).toContain("error")
      expect(result.status).toBe(1)
    })
  }
}

test("mcp reports both results and exits nonzero on a partial write failure", () => {
  const result = cli(["mcp", "install", "--into", "claude,codex", "--json"], { ".claude.json": "invalid JSON", ".codex/config.toml": "" })
  expect(result.status).toBe(1)
  expect(JSON.parse(result.stdout).map((row: { action: string }) => row.action)).toEqual(["error", "installed"])
  expect(result.contents[".claude.json"]).toBe("invalid JSON")
})

test("mcp install targets only requested clients, or detected clients if omitted", () => {
  const files = { ".claude.json": "{}", ".codex/config.toml": "" }
  for (const flags of [["--into", "codex"], ["--into=codex"], []]) {
    const result = cli(["mcp", "install", ...flags, "--json"], files)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout).map((row: { id: string }) => row.id)).toEqual(flags.length ? ["codex"] : ["claude", "codex"])
    if (flags.length) expect(result.contents[".claude.json"]).toBe("{}")
  }
})

test("mcp status distinguishes a Codex table from a commented example", () => {
  for (const prefix of ["  # ", ""]) {
    const result = cli(["mcp", "status", "--json"], { ".codex/config.toml": prefix + "[mcp_servers.interceptor]\ncommand = 'fixture'\n" })
    expect(JSON.parse(result.stdout).find((row: { id: string }) => row.id === "codex").configured).toBe(!prefix)
  }
})
