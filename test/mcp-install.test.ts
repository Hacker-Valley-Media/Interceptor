import { describe, expect, test } from "bun:test"
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureShell } from "./helpers/shell-capture"

import {
  applyClient, claudeDesktopDir, CLIENTS, detectClients, interceptorInvocation, mergeJson, mergeToml, serverEntry, stripTomlTable,
} from "../cli/mcp/install"

const EXE = "/usr/local/bin/interceptor"

describe("interceptorInvocation + serverEntry", () => {
  test("compiled binary path is used verbatim", () => {
    expect(interceptorInvocation(EXE)).toEqual({ command: EXE, args: ["mcp", "serve"] })
  })
  test("dev/bun falls back to PATH lookup", () => {
    expect(interceptorInvocation("/opt/homebrew/bin/bun")).toEqual({ command: "interceptor", args: ["mcp", "serve"] })
  })
  test("a Windows path is its own program too, not a bare name", () => {
    const exe = "C:\\Program Files\\Interceptor\\interceptor.exe"
    expect(interceptorInvocation(exe).command).toBe(exe)
    expect(Bun.TOML.parse(mergeToml(null, undefined, false, exe))).toEqual({ mcp_servers: { interceptor: { command: exe, args: ["mcp", "serve"] } } })
  })
  test("allow becomes an env block", () => {
    expect(serverEntry("destructive", EXE)).toEqual({ command: EXE, args: ["mcp", "serve"], env: { INTERCEPTOR_MCP_ALLOW: "destructive" } })
    expect(serverEntry(undefined, EXE).env).toBeUndefined()
  })
})

describe("mergeJson", () => {
  test("adds interceptor, preserves unrelated keys + other servers", () => {
    const existing = JSON.stringify({ foo: 1, mcpServers: { other: { command: "x" } } })
    const out = JSON.parse(mergeJson(existing, undefined, false, EXE))
    expect(out.foo).toBe(1)
    expect(out.mcpServers.other).toEqual({ command: "x" })
    expect(out.mcpServers.interceptor.command).toBe(EXE)
  })
  test("creates config when none exists", () => {
    const out = JSON.parse(mergeJson(null, undefined, false, EXE))
    expect(out.mcpServers.interceptor.args).toEqual(["mcp", "serve"])
  })
  test("idempotent", () => {
    const a = mergeJson(null, undefined, false, EXE)
    const b = mergeJson(a, undefined, false, EXE)
    expect(b).toBe(a)
  })
  test("remove deletes only interceptor", () => {
    const seeded = mergeJson(JSON.stringify({ mcpServers: { other: { command: "x" } } }), undefined, false, EXE)
    const removed = JSON.parse(mergeJson(seeded, undefined, true, EXE))
    expect(removed.mcpServers.interceptor).toBeUndefined()
    expect(removed.mcpServers.other).toEqual({ command: "x" })
  })
  test("refuses to clobber invalid JSON", () => {
    expect(() => mergeJson("{not json", undefined, false, EXE)).toThrow()
  })
})

describe("stripTomlTable + mergeToml", () => {
  test("strip removes the table and its env subtable, keeps others", () => {
    const t = `[foo]\na = 1\n\n[mcp_servers.interceptor]\ncommand = "x"\n\n[mcp_servers.interceptor.env]\nK = "v"\n\n[bar]\nb = 2\n`
    const s = stripTomlTable(t, "mcp_servers.interceptor")
    expect(s).toContain("[foo]")
    expect(s).toContain("[bar]")
    expect(s).not.toContain("mcp_servers.interceptor")
  })
  test("merge adds table + env, preserves other tables", () => {
    const out = mergeToml(`[model]\nname = "gpt"\n`, "destructive", false, EXE)
    expect(out).toContain("[model]")
    expect(out).toContain("[mcp_servers.interceptor]")
    expect(out).toContain(`command = "${EXE}"`)
    expect(out).toContain('args = ["mcp","serve"]')
    expect(out).toContain("[mcp_servers.interceptor.env]")
    expect(out).toContain('INTERCEPTOR_MCP_ALLOW = "destructive"')
  })
  test("re-merge does not duplicate the table", () => {
    const once = mergeToml("", undefined, false, EXE)
    const twice = mergeToml(once, undefined, false, EXE)
    expect((twice.match(/\[mcp_servers\.interceptor\]/g) || []).length).toBe(1)
  })
  test("remove strips the table", () => {
    const seeded = mergeToml(`[model]\nname = "gpt"\n`, undefined, false, EXE)
    const removed = mergeToml(seeded, undefined, true, EXE)
    expect(removed).toContain("[model]")
    expect(removed).not.toContain("mcp_servers.interceptor")
  })
})

describe("nothing else in a config is lost", () => {
  const entry = { command: EXE, args: ["mcp", "serve"] }

  for (const text of ["[]", "null", "7", '{"mcpServers":"custom"}', '{"mcpServers":[]}', '{"mcpServers":null}',
    '{"enabled":true,"other":9007199254740993}', '{"a":1,"a":2}', '{"big":1e400}', '{"a":-0}', '{"a":-0.0e5}']) {
    test(`JSON that cannot keep what is in it is refused: ${text}`, () => {
      expect(() => mergeJson(text, undefined, false, EXE)).toThrow("nothing was written")
    })
  }

  test("JSON numbers and texts that come out the same are no reason to refuse", () => {
    const text = '{"a":1.0,"b":-1.50e3,"c":0.1,"d":0.0,"e":"\\u00e9\\/","f":[1e21,true,null],"2":0,"1":{"n":"9007199254740993"}}'
    expect(JSON.parse(mergeJson(text, undefined, false, EXE))).toEqual({ ...JSON.parse(text), mcpServers: { interceptor: entry } })
  })

  test("a JSON config without our server is not touched by a removal", () => {
    expect(mergeJson('{"a":1}', undefined, true, EXE)).toBe('{"a":1}')
  })

  for (const [name, text] of Object.entries({
    "an inline table": 'mcp_servers = { other = { command = "one" } }\n',
    "a dotted key": 'mcp_servers.interceptor.command = "mine"\n',
    "a quoted table name": '[mcp_servers."interceptor"]\ncommand="mine"\n',
    "an inline server": '[mcp_servers]\ninterceptor = { command="mine" }\n',
    "servers that are a text": 'mcp_servers = "reserved"\n',
    "a header inside our own long text": '[mcp_servers.interceptor]\ncommand = """\n[x]\n"""\n',
  })) {
    test(`TOML that our table does not fit is refused: ${name}`, () => {
      expect(() => Bun.TOML.parse(text)).not.toThrow()
      expect(() => mergeToml(text, undefined, false, EXE)).toThrow("nothing was written")
    })
  }

  test("TOML that does not parse is refused", () => {
    expect(() => mergeToml("[other", undefined, false, EXE)).toThrow("nothing was written")
  })

  for (const text of ['note="""\n[mcp_servers.interceptor]\nkeep\n"""\n', '\n\nkey="kept"  \n# preserve\n[other]\nx=1\n\n\n', "[other]\r\nx=1"]) {
    test(`TOML without our server keeps every byte and gets our table at its end: ${JSON.stringify(text)}`, () => {
      const next = mergeToml(text, undefined, false, EXE)
      expect(next.startsWith(text)).toBe(true)
      expect(Bun.TOML.parse(next)).toEqual({ ...Bun.TOML.parse(text), mcp_servers: { interceptor: entry } })
      expect(mergeToml(next, undefined, false, EXE)).toBe(next)
      expect(mergeToml(text, undefined, true, EXE)).toBe(text)
    })
  }

  for (const [text, kept] of [
    ['[mcp_servers.interceptor]\ncommand="mine"\n# do not delete\n[other] # comment\nkeep=true\n', "# do not delete\n[other] # comment\nkeep=true\n"],
    ['[mcp_servers.interceptor]\ncommand="mine"\n[[sample]]\nkey="kept"\n', '[[sample]]\nkey="kept"\n'],
    ['[mcp_servers.interceptor] # kept\ncommand="mine"\n[a]\nb=1\n', "[a]\nb=1\n"],
    ['[mcp_servers . interceptor]\ncommand = "mine"\n[a]\nb=1\n', "[a]\nb=1\n"],
  ]) {
    test(`replacing our table keeps what follows it: ${JSON.stringify(text)}`, () => {
      const next = mergeToml(text, undefined, false, EXE)
      expect(next.startsWith(kept)).toBe(true)
      expect((Bun.TOML.parse(next) as any).mcp_servers.interceptor).toEqual(entry)
      expect(mergeToml(text, undefined, true, EXE)).toBe(kept)
    })
  }
})

describe("applyClient", () => {
  const cursor = CLIENTS.find(c => c.id === "cursor")!
  const codex = CLIENTS.find(c => c.id === "codex")!
  const bed = () => {
    const home = mkdtempSync(join(tmpdir(), "itc-mcp-apply-"))
    mkdirSync(join(home, ".cursor")); mkdirSync(join(home, ".codex"))
    return { home, json: join(home, ".cursor", "mcp.json"), toml: join(home, ".codex", "config.toml"), opts: { home, env: {}, execPath: EXE } }
  }
  const unix = process.platform !== "win32"

  test("missing only: a server of that name stays byte for byte, also when it is off or written another way", () => {
    const { json, toml, opts } = bed()
    for (const text of ['{ "mcpServers": {"interceptor":{"command":"mine","env":{"OTHER":"keep"}}}, "n": 9007199254740993 }', '{"mcpServers":{"interceptor":null}}', '{"mcpServers":{"Interceptor":{}}}']) {
      writeFileSync(json, text)
      expect(applyClient(cursor, { ...opts, missingOnly: true }).action).toBe("kept")
      expect(readFileSync(json, "utf-8")).toBe(text)
    }
    for (const text of ['[mcp_servers.interceptor]\nenabled=false\ncommand="custom"\n', 'mcp_servers.interceptor.command = "mine"\n']) {
      writeFileSync(toml, text)
      expect(applyClient(codex, { ...opts, missingOnly: true }).action).toBe("kept")
      expect(readFileSync(toml, "utf-8")).toBe(text)
    }
  })

  test("missing only: a missing server is added, and the second time nothing is written", () => {
    const { json, toml, opts } = bed()
    writeFileSync(toml, 'model = "x"\n')
    for (const [client, path] of [[cursor, json], [codex, toml]] as const) {
      expect(applyClient(client, { ...opts, missingOnly: true }).action).toBe("installed")
      const written = readFileSync(path, "utf-8")
      expect(written).toContain(EXE)
      expect(applyClient(client, { ...opts, missingOnly: true }).action).toBe("kept")
      expect(applyClient(client, opts).action).toBe("unchanged")
      expect(readFileSync(path, "utf-8")).toBe(written)
    }
  })

  test("a config that is refused stays as it is, and no other file is left behind", () => {
    const { home, json, opts } = bed()
    for (const text of ["{ broken", '{"mcpServers":[]}', Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d])]) {
      writeFileSync(json, text)
      expect(applyClient(cursor, opts).action).toBe("error")
      expect(readFileSync(json).equals(Buffer.from(text as string))).toBe(true)
      expect(readdirSync(join(home, ".cursor"))).toEqual(["mcp.json"])
    }
  })

  test("a linked config stays a link, and its file gets the change", () => {
    if (!unix) return
    const { home, json, opts } = bed()
    const real = join(home, "elsewhere.json")
    writeFileSync(real, '{"keep":true}')
    symlinkSync(real, json)
    expect(applyClient(cursor, opts).action).toBe("installed")
    expect(lstatSync(json).isSymbolicLink()).toBe(true)
    expect(realpathSync(json)).toBe(realpathSync(real))
    expect(JSON.parse(readFileSync(real, "utf-8"))).toMatchObject({ keep: true, mcpServers: { interceptor: { command: EXE } } })

    rmSync(real)
    expect(applyClient(cursor, opts)).toMatchObject({ action: "error", detail: expect.stringContaining("leads nowhere") })
    expect(lstatSync(json).isSymbolicLink()).toBe(true)
  })

  test("a config with a second name is refused, so both names keep the same file", () => {
    const { home, json, opts } = bed()
    const other = join(home, "backup.json")
    writeFileSync(json, '{"theme":"dark"}')
    linkSync(json, other)
    expect(applyClient(cursor, opts)).toMatchObject({ action: "error", detail: expect.stringContaining("hard link") })
    expect([json, other].map(p => readFileSync(p, "utf-8"))).toEqual(['{"theme":"dark"}', '{"theme":"dark"}'])
    expect(statSync(json).ino).toBe(statSync(other).ino)
    expect(readdirSync(join(home, ".cursor"))).toEqual(["mcp.json"])
  })

  test("a private config stays private, and a new one is", () => {
    if (!unix) return
    const { json, toml, opts } = bed()
    writeFileSync(json, "{}"); chmodSync(json, 0o600)
    applyClient(cursor, opts)
    applyClient(codex, opts)
    expect([json, toml].map(p => statSync(p).mode & 0o777)).toEqual([0o600, 0o600])
    chmodSync(json, 0o664)
    applyClient(cursor, { ...opts, allow: "destructive" })
    expect(statSync(json).mode & 0o777).toBe(0o664)
  })

  // The program's path is asked for between the read and the write, which is where another program saves here.
  test("what another program saves between our read and our last look is kept", () => {
    const { json, opts } = bed()
    writeFileSync(json, '{"client":"first"}')
    let saves = 0
    const result = applyClient(cursor, { ...opts, get execPath() { if (!saves++) writeFileSync(json, '{"client":"second"}'); return EXE } })
    expect(result.action).toBe("installed")
    expect(JSON.parse(readFileSync(json, "utf-8"))).toMatchObject({ client: "second", mcpServers: { interceptor: { command: EXE } } })
  })

  test("a file that changes a second time is left to the other program", () => {
    const { home, json, opts } = bed()
    let saves = 0
    const result = applyClient(cursor, { ...opts, get execPath() { writeFileSync(json, `{"save":${++saves}}`); return EXE } })
    expect(result).toMatchObject({ action: "error", detail: expect.stringContaining("another program") })
    expect(readFileSync(json, "utf-8")).toBe('{"save":2}')
    expect(readdirSync(join(home, ".cursor"))).toEqual(["mcp.json"])
  })
})

describe("detectClients", () => {
  test("detects only runtimes whose home dir exists", () => {
    const home = mkdtempSync(join(tmpdir(), "itc-mcp-"))
    mkdirSync(join(home, ".gemini"))
    mkdirSync(join(home, ".cursor"))
    const ids = detectClients(home, {}).map(c => c.id)
    expect(ids).toContain("gemini")
    expect(ids).toContain("cursor")
    expect(ids).not.toContain("codex")
    expect(ids).not.toContain("claude")
  })
})

describe("Claude Desktop's folder", () => {
  test("the Mac and Linux folders", () => {
    expect(claudeDesktopDir("/h", {}, "darwin")).toBe(join("/h", "Library", "Application Support", "Claude"))
    expect(claudeDesktopDir("/h", {}, "linux")).toBe(join("/h", ".config", "Claude"))
    expect(claudeDesktopDir("/h", { XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", "Claude"))
  })

  test("Windows has two, and the one that holds a config wins", () => {
    const home = mkdtempSync(join(tmpdir(), "itc-mcp-win-"))
    const env = { APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local") }
    const roaming = join(env.APPDATA, "Claude")
    const packaged = join(env.LOCALAPPDATA, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude")
    const dir = () => claudeDesktopDir(home, env, "win32")
    expect(dir()).toBe(roaming)
    mkdirSync(roaming, { recursive: true })
    expect(dir()).toBe(roaming)
    mkdirSync(packaged, { recursive: true })
    expect(dir()).toBe(packaged)
    writeFileSync(join(roaming, "claude_desktop_config.json"), "{}")
    expect(dir()).toBe(roaming)
    writeFileSync(join(packaged, "claude_desktop_config.json"), "{}")
    expect(dir()).toBe(packaged)
    expect(claudeDesktopDir("/h", {}, "win32")).toBe(join("/h", "AppData", "Roaming", "Claude"))
  })

  test("the client uses this system's folder", () => {
    const home = mkdtempSync(join(tmpdir(), "itc-mcp-desktop-"))
    const client = CLIENTS.find(c => c.id === "claude-desktop")!
    expect(client.detect(home, {})).toBe(false)
    mkdirSync(claudeDesktopDir(home, {}), { recursive: true })
    expect(client.detect(home, {})).toBe(true)
    expect(client.configPath(home, {})).toBe(join(claudeDesktopDir(home, {}), "claude_desktop_config.json"))
  })
})

// cli/index.ts strips --json from the argv it hands commands; mcp must still print JSON.
describe("interceptor mcp status --json through the CLI entry point", () => {
  test("prints a JSON array, not the text table", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-status-json-"))
    mkdirSync(join(home, ".codex"))
    const r = captureShell(process.execPath, [join(import.meta.dir, "../cli/index.ts"), "mcp", "status", "--json"], {
      timeout: 30000,
      env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex"), INTERCEPTOR_NO_SKILLS_HINT: "1" },
    })
    const rows = JSON.parse(String(r.stdout)) as { id: string; detected: boolean; configured: boolean }[]
    expect(rows.find(row => row.id === "codex")).toMatchObject({ detected: true, configured: false })
  })
})
