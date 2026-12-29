/**
 * cli/mcp/install.ts — one-command MCP registration.
 *
 * Mirrors `interceptor skills adopt`: detect the AI runtimes present on this
 * machine and write the correct MCP-server config into each — no manual JSON
 * editing, works across Claude Code, Codex, Gemini CLI, Cursor, Claude Desktop.
 *
 * Interceptor is a local stdio server already on PATH after the pkg, so the
 * config is just `{command:<abs interceptor>, args:["mcp","serve"]}` — no npx,
 * no remote URL, no auth step. The command path is the running binary itself
 * (`process.execPath`), so it self-locates regardless of install prefix.
 */

import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

export type ClientFmt = "json" | "toml"
export type Client = {
  id: string
  label: string
  detect: (home: string, env: Record<string, string | undefined>) => boolean
  configPath: (home: string, env: Record<string, string | undefined>) => string
  fmt: ClientFmt
}

function codexHome(home: string, env: Record<string, string | undefined>): string {
  return env.CODEX_HOME || join(home, ".codex")
}

const CLAUDE_DESKTOP_CONFIG = "claude_desktop_config.json"

/**
 * Claude Desktop's data folder. The Windows package keeps its own copy of the roaming folder and looks there
 * first, then in the real one. So the folder that holds a config wins: a new file in the package's copy would
 * hide the servers a person has in the other.
 */
export function claudeDesktopDir(home: string, env: Record<string, string | undefined>, platform: string = process.platform): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Claude")
  if (platform !== "win32") return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude")
  const roaming = join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude")
  const packaged = join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude")
  const both = [packaged, roaming]
  return both.find(dir => existsSync(join(dir, CLAUDE_DESKTOP_CONFIG))) ?? both.find(existsSync) ?? roaming
}

export const CLIENTS: Client[] = [
  {
    id: "claude", label: "Claude Code",
    detect: (h) => existsSync(join(h, ".claude")) || existsSync(join(h, ".claude.json")),
    configPath: (h) => join(h, ".claude.json"),
    fmt: "json",
  },
  {
    id: "codex", label: "Codex",
    detect: (h, e) => existsSync(codexHome(h, e)),
    configPath: (h, e) => join(codexHome(h, e), "config.toml"),
    fmt: "toml",
  },
  {
    id: "gemini", label: "Gemini CLI",
    detect: (h) => existsSync(join(h, ".gemini")),
    configPath: (h) => join(h, ".gemini", "settings.json"),
    fmt: "json",
  },
  {
    id: "cursor", label: "Cursor",
    detect: (h) => existsSync(join(h, ".cursor")),
    configPath: (h) => join(h, ".cursor", "mcp.json"),
    fmt: "json",
  },
  {
    id: "claude-desktop", label: "Claude Desktop",
    detect: (h, e) => existsSync(claudeDesktopDir(h, e)),
    configPath: (h, e) => join(claudeDesktopDir(h, e), CLAUDE_DESKTOP_CONFIG),
    fmt: "json",
  },
]

export const SERVER_NAME = "interceptor"

/** The command a client should run to launch the server. Self-locating. */
export function interceptorInvocation(execPath = process.execPath): { command: string; args: string[] } {
  const base = execPath.split(/[\\/]/).pop() || ""
  if (/^interceptor/i.test(base)) return { command: execPath, args: ["mcp", "serve"] }
  return { command: "interceptor", args: ["mcp", "serve"] } // dev / bun: assume on PATH
}

export function serverEntry(allow: string | undefined, execPath = process.execPath): Record<string, unknown> {
  const inv = interceptorInvocation(execPath)
  const entry: Record<string, unknown> = { command: inv.command, args: inv.args }
  if (allow) entry.env = { INTERCEPTOR_MCP_ALLOW: allow }
  return entry
}

const BY_HAND = "nothing was written; change this file by hand ('interceptor mcp install --print' shows what to add)"

type Table = Record<string, unknown>
const isTable = (value: unknown): value is Table => !!value && typeof value === "object" && !Array.isArray(value)

/** null when there is no file. Anything else that cannot be read as text throws. */
function readConfig(path: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`it is a link that leads nowhere; ${BY_HAND}`)
    return null
  }
}

/** Writes `next` where `path` leads, so a link stays a link. False, and nothing written, when the file changed since `existing` was read. */
function replaceConfig(path: string, existing: string | null, next: string): boolean {
  const target = existing === null ? path : realpathSync(path)
  const file = existing === null ? undefined : statSync(target)
  // The rename below would leave the other name with the old file.
  if (file && file.nlink > 1) throw new Error(`the file has a second name (a hard link); ${BY_HAND}`)
  const mode = file ? file.mode & 0o777 : 0o600
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(tmp, next, { flag: "wx", mode })
    chmodSync(tmp, mode) // the umask may have taken some of it
    if (readConfig(path) !== existing) return false
    renameSync(tmp, target)
    return true
  } finally { rmSync(tmp, { force: true }) }
}

/** The servers in a config, or undefined when it names none. Throws when the config cannot be read. */
function serversIn(text: string | null, fmt: ClientFmt): unknown {
  if (!text?.trim()) return undefined
  if (fmt === "toml") return parseToml(text).mcp_servers
  return parseJson(text).mcpServers
}

function hasServer(servers: unknown): servers is Table {
  return isTable(servers) && Object.hasOwn(servers, SERVER_NAME)
}

/** What a button finds. "there" is only an entry whose program is known to be here and to run; any other of that name is the person's own. */
export function serverState(client: Client, home: string, env: Record<string, string | undefined>, text = readConfig(client.configPath(home, env))): "there" | "missing" | "yours" {
  const servers = serversIn(text, client.fmt)
  if (servers !== undefined && !isTable(servers)) throw new Error(`the servers in it are not a list by name; ${BY_HAND}`)
  const name = Object.keys(servers ?? {}).find(key => key.toLowerCase() === SERVER_NAME)
  if (!servers || name === undefined) return "missing"
  const entry = servers[name]
  if (!isTable(entry) || entry.enabled === false || entry.disabled === true || typeof entry.command !== "string") return "yours"
  const starts = /^interceptor(\.exe)?$/i.test(entry.command.split(/[\\/]/).pop()!) && Bun.deepEquals(entry.args, ["mcp", "serve"])
  // Bun.which on a full path is null for a folder and for a file that cannot be run.
  return starts && isAbsolute(entry.command) && Bun.which(entry.command) ? "there" : "yours"
}

// ── JSON clients ──────────────────────────────────────────────────────────────

function parseJson(text: string): Table {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error("existing config is not valid JSON; refusing to overwrite") }
  if (!isTable(parsed)) throw new Error(`existing config is not a JSON object; ${BY_HAND}`)
  return parsed
}

/** A number as it is written, so that 1.0 and 1 are the same and two numbers that JavaScript rounds to one are not. */
function decimal(text: string): string {
  const [, sign, whole, fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text)!
  const digits = whole + fraction
  const kept = digits.replace(/0+$/, "")
  const value = kept.replace(/^0+/, "")
  return sign + (value ? `${value}e${Number(exponent) - fraction.length + digits.length - kept.length}` : "0")
}

/** Every name and value of a JSON text. Writing a parsed config back must not lose or change one (a rounded number, a name that is there twice). */
function jsonValues(text: string): string[] {
  return (text.match(/"(?:[^"\\]+|\\.)*"|[^\s"{}[\],:]+/g) ?? [])
    .map(t => t[0] === '"' ? JSON.stringify(JSON.parse(t)) : /\d/.test(t) ? decimal(t) : t).sort()
}

export function mergeJson(existing: string | null, allow: string | undefined, remove: boolean, execPath = process.execPath): string {
  const obj = existing?.trim() ? parseJson(existing) : {}
  const servers = obj.mcpServers === undefined ? {} : obj.mcpServers
  if (!isTable(servers)) throw new Error(`"mcpServers" in it is not a list of servers by name; ${BY_HAND}`)
  const entry = serverEntry(allow, execPath)
  if (existing !== null && (remove ? !hasServer(servers) : Bun.deepEquals(servers[SERVER_NAME], entry))) return existing
  if (existing?.trim() && !Bun.deepEquals(jsonValues(existing), jsonValues(JSON.stringify(obj)))) {
    throw new Error(`something else in it would change (a very long number, or a name that is there twice); ${BY_HAND}`)
  }
  if (remove) delete servers[SERVER_NAME]
  else servers[SERVER_NAME] = entry
  obj.mcpServers = servers
  return JSON.stringify(obj, null, 2) + "\n"
}

// ── Codex TOML ────────────────────────────────────────────────────────────────

function parseToml(text: string): Table {
  try { return Bun.TOML.parse(text) as Table } catch (err) { throw new Error(`it does not read as TOML (${(err as Error).message}); ${BY_HAND}`) }
}

/** Remove the `[mcp_servers.interceptor]` table (and its `.env` subtable). Comment lines stay. */
export function stripTomlTable(text: string, table: string): string {
  const out: string[] = []
  let skipping = false
  for (const line of text.split("\n")) {
    const header = /^\s*\[(\[?)\s*(.+?)\s*\]\]?\s*(#.*)?$/.exec(line)
    if (header) {
      const name = header[2].replace(/\s*\.\s*/g, ".")
      skipping = !header[1] && (name === table || name.startsWith(table + "."))
    }
    if (!skipping || /^\s*#/.test(line)) out.push(line)
  }
  return out.join("\n")
}

/** A config without our entry: what an install or a removal must leave as it was. */
function othersIn(config: Table): Table {
  const { mcp_servers: servers, ...rest } = config
  if (!isTable(servers)) return config
  const { [SERVER_NAME]: _ours, ...others } = servers
  return Object.keys(others).length ? { ...rest, mcp_servers: others } : rest
}

export function mergeToml(existing: string | null, allow: string | undefined, remove: boolean, execPath = process.execPath): string {
  const text = existing ?? ""
  const before = parseToml(text)
  const servers = before.mcp_servers
  const present = hasServer(servers)
  const entry = serverEntry(allow, execPath)
  if (remove ? !present : present && Bun.deepEquals(servers[SERVER_NAME], entry)) return text

  let next = present ? stripTomlTable(text, `mcp_servers.${SERVER_NAME}`) : text
  if (!remove) {
    if (next && !next.endsWith("\n")) next += "\n"
    if (next) next += "\n"
    next += `[mcp_servers.${SERVER_NAME}]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n`
    if (allow) next += `\n[mcp_servers.${SERVER_NAME}.env]\nINTERCEPTOR_MCP_ALLOW = ${JSON.stringify(allow)}\n`
  }
  // There are many ways to write a table. One that was not understood shows here, before anything is written.
  let after: Table | undefined
  try { after = Bun.TOML.parse(next) as Table } catch { /* our table does not fit the way this file is written */ }
  const ours = isTable(after?.mcp_servers) ? after.mcp_servers[SERVER_NAME] : undefined
  if (!after || !Bun.deepEquals(othersIn(after), othersIn(before)) || !Bun.deepEquals(ours, remove ? undefined : entry)) {
    throw new Error(`our entry does not fit into it without changing something else; ${BY_HAND}`)
  }
  return next
}

// ── apply ─────────────────────────────────────────────────────────────────────

export type InstallResult = { id: string; label: string; path: string; action: "installed" | "removed" | "unchanged" | "kept" | "error"; detail?: string }

export function detectClients(home = homedir(), env: Record<string, string | undefined> = process.env): Client[] {
  return CLIENTS.filter(c => c.detect(home, env))
}

/** `missingOnly` is for the buttons: a server of that name stays byte for byte, also one that is switched off. */
export function applyClient(
  client: Client, opts: { allow?: string; remove?: boolean; missingOnly?: boolean; home?: string; env?: Record<string, string | undefined>; execPath?: string },
): InstallResult {
  const home = opts.home ?? homedir()
  const env = opts.env ?? process.env
  const path = client.configPath(home, env)
  const remove = opts.remove === true
  const result = (action: InstallResult["action"], detail?: string): InstallResult => ({ id: client.id, label: client.label, path, action, ...(detail && { detail }) })
  const merge = client.fmt === "json" ? mergeJson : mergeToml
  try {
    // The file is looked at again right before it is replaced, so every change that can be seen by that
    // last look is kept. A save by another program in the instant after it is lost: no lock of ours stops one.
    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = readConfig(path)
      if (opts.missingOnly && serverState(client, home, env, existing) !== "missing") return result("kept")
      const next = merge(existing, opts.allow, remove, opts.execPath ?? process.execPath)
      if (existing === next || (remove && existing === null)) return result("unchanged")
      if (!replaceConfig(path, existing, next)) continue
      if (hasServer(serversIn(readConfig(path), client.fmt)) === remove) break
      return result(remove ? "removed" : "installed")
    }
    return result("error", "another program is changing this file; try again in a moment")
  } catch (err) {
    return result("error", (err as Error).message)
  }
}

/** Render copy-paste config snippets for clients not auto-configured (`--print`). */
export function printSnippets(allow: string | undefined, execPath = process.execPath): string {
  const entry = serverEntry(allow, execPath)
  const json = JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)
  const inv = interceptorInvocation(execPath)
  const toml = `[mcp_servers.${SERVER_NAME}]\ncommand = ${JSON.stringify(inv.command)}\nargs = ${JSON.stringify(inv.args)}` +
    (allow ? `\n\n[mcp_servers.${SERVER_NAME}.env]\nINTERCEPTOR_MCP_ALLOW = ${JSON.stringify(allow)}` : "")
  return [
    "Claude Code / Cursor / Gemini / Claude Desktop (JSON — mcpServers):",
    json,
    "",
    "Codex (~/.codex/config.toml):",
    toml,
    "",
    "Claude Code CLI one-liner:",
    `  claude mcp add --scope user ${SERVER_NAME} -- ${inv.command} ${inv.args.join(" ")}`,
  ].join("\n")
}
