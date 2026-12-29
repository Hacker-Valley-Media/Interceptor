/**
 * cli/live/harnesses.ts — the agents `interceptor live` can talk to.
 *
 * One table: how each harness is found, how it is started so it stays open between
 * requests, which model it gets by default, and what it is allowed to run. Each row is a
 * binary, a model flag and extra arguments. A voice request cannot wait for a new process
 * each time, so every harness that has an open-connection mode is started in it.
 */
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { readUserConfig, writeUserConfig, userConfigPath } from "../../shared/user-config"

/** How Interceptor holds the conversation with a harness. */
export type HarnessKind = "claude" | "codex" | "acp" | "pi" | "oneshot" | "claude-app"

export type Harness = {
  id: string
  label: string
  /** Binary names, first match on PATH wins. A full path is the program inside a desktop app, and only that one: see `inApp`. */
  bins: string[]
  kind: HarnessKind
  /** Arguments after the binary for the mode that stays open. */
  args: (model?: string) => string[]
  /** A model the harness takes through the protocol instead of a flag. */
  modelVia?: "protocol"
  /** Set only where the harness belongs to a model vendor and the benchmark has a score. */
  defaultModel?: string
  /** Where the default came from, in a few words for `live harnesses`. */
  modelWhy?: string
  /** One process per request: the fallback, or the only way for a harness with no open mode. */
  oneshot?: (prompt: string, model?: string) => string[]
  /** What the session may run without the person widening it. */
  guard: string
  /** A line this harness needs on the first request, after the voice card. */
  hint?: string
  /** How long to wait for the open mode before falling back, when shorter than the usual 20 s. */
  startLimitMs?: number
  /** Never picked automatically: Interceptor cannot limit what this harness runs, so the person names it. */
  explicitOnly?: boolean
  /** The same vendor's desktop app: next in turn when this one is signed out and nothing was chosen. */
  desktopApp?: string
}

/**
 * Claude Code in a `claude -p` run denies any call that needs approval and is not listed
 * (headless.md: "a call that needs approval is denied unless something approves it").
 * The list is: Interceptor's CLI, Interceptor's MCP tools, and loading skills.
 */
export const CLAUDE_ALLOWED_TOOLS = [
  "Bash(interceptor *)", "Bash(interceptor)", "mcp__interceptor", "Skill",
  "Read(~/.claude/skills/**)", "Read(~/.agents/skills/**)", "Read(//Library/Application Support/Interceptor/**)",
]

const INTERCEPTOR_ONLY = "interceptor commands only; other actions that need approval are refused"
const CODEX_GUARD = INTERCEPTOR_ONLY + " (other commands run read-only inside Codex's sandbox)"
// Measured: from inside Codex's sandbox the CLI cannot reach its daemon socket, with or
// without network access, so the command must be one Codex asks us to approve.
const CODEX_HINT = "The interceptor CLI cannot reach the Mac from inside your sandbox. Run every interceptor command with escalated permissions (outside the sandbox) from the first try; those requests are approved at once, and requests for anything else are declined."
const WHEN_ASKED = "interceptor commands only when the agent asks first; an agent set to approve its own tools never asks"

export const HARNESSES: Harness[] = [
  {
    id: "claude", label: "Claude Code", bins: ["claude"], kind: "claude",
    args: model => ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      ...(model ? ["--model", model] : []), "--allowedTools", ...CLAUDE_ALLOWED_TOOLS],
    defaultModel: "sonnet", modelWhy: "picked for its speed and pass rate on the ACC benchmark",
    guard: INTERCEPTOR_ONLY, desktopApp: "claude-desktop",
  },
  {
    id: "codex", label: "Codex", bins: ["codex"], kind: "codex",
    args: () => ["app-server"], modelVia: "protocol",
    defaultModel: "gpt-6.1-terra", modelWhy: "picked for its speed and pass rate on the ACC benchmark",
    guard: CODEX_GUARD, hint: CODEX_HINT, desktopApp: "chatgpt",
  },
  {
    id: "antigravity", label: "Antigravity", bins: ["agy"], kind: "acp",
    args: () => ["acp"], modelVia: "protocol",
    defaultModel: "gemini-helium-high", modelWhy: "picked for its speed and pass rate on the ACC benchmark",
    guard: WHEN_ASKED,
  },
  {
    id: "gemini", label: "Gemini CLI", bins: ["gemini"], kind: "acp",
    args: model => ["--acp", ...(model ? ["-m", model] : [])],
    guard: WHEN_ASKED,
  },
  {
    id: "opencode", label: "OpenCode", bins: ["opencode"], kind: "acp",
    args: () => ["acp"], modelVia: "protocol",
    guard: WHEN_ASKED,
  },
  {
    id: "grok", label: "Grok", bins: ["grok"], kind: "acp",
    args: model => ["agent", ...(model ? ["-m", model] : []), "stdio"],
    defaultModel: "grok-4.7", modelWhy: "picked for its speed and pass rate on the ACC benchmark",
    oneshot: (prompt, model) => ["-p", prompt, "--output-format", "plain", ...(model ? ["-m", model] : []), "--allow", "Bash(interceptor *)"],
    // Grok 1.0.116's `agent stdio` never answered an initialize here (NDJSON or Content-Length
    // framing, with or without --no-leader, 12 s each). An agent that does answer takes 0.5
    // to 3.2 s, so 6 s is enough to find out before using a process per request.
    startLimitMs: 6_000,
    guard: WHEN_ASKED,
  },
  {
    id: "qwen", label: "Qwen Code", bins: ["qwen"], kind: "acp",
    args: model => ["--experimental-acp", ...(model ? ["-m", model] : [])],
    guard: WHEN_ASKED,
  },
  {
    id: "hermes", label: "Hermes", bins: ["hermes"], kind: "acp",
    args: () => ["acp"], modelVia: "protocol",
    guard: WHEN_ASKED,
  },
  {
    id: "dsh", label: "DeepSeek Harness", bins: ["dsh"], kind: "acp",
    args: () => ["acp"], modelVia: "protocol",
    guard: WHEN_ASKED,
  },
  {
    id: "openclaw", label: "OpenClaw", bins: ["openclaw"], kind: "acp",
    args: () => ["acp"], modelVia: "protocol",
    guard: "OpenClaw's Gateway runs the tools under its own rules; Interceptor answers only the approvals it is asked",
  },
  {
    id: "pi", label: "Pi", bins: ["pi"], kind: "pi",
    args: model => ["--mode", "rpc", "--no-session", ...(model ? ["--model", model] : [])],
    guard: "none: Pi has no approval step, so it runs whatever the model asks; live uses it only when you choose it",
    explicitOnly: true,
  },
  {
    id: "cursor", label: "Cursor Agent", bins: ["cursor-agent"], kind: "oneshot",
    args: () => [],
    // --trust: a headless run refuses to start in a folder it has not been told to trust,
    // and live runs it in Interceptor's own folder.
    oneshot: (prompt, model) => ["-p", prompt, "--output-format", "text", "--trust", ...(model ? ["--model", model] : [])],
    guard: "Cursor's own rules: a headless run blocks shell commands unless you save --force as an extra flag (interceptor live use cursor --args \"--force\"); a new process per request, so no memory between requests",
  },
  ...(process.platform !== "darwin" ? [] : [{
    // The Chat tab of the Claude app, used through its window by the helper app. The model is the one picked there.
    id: "claude-desktop", label: "Claude", kind: "claude-app" as const,
    bins: ["/Applications", join(homedir(), "Applications")].map(dir => join(dir, "Claude.app", "Contents", "MacOS", "Claude")),
    args: () => [],
    guard: "Interceptor's tools; when Claude asks about anything else, you answer it in Claude",
  }, {
    // The engine inside the ChatGPT desktop app speaks Codex's protocol and answers with the app closed.
    // Only that program: a Codex on PATH is the row above, with its own version and settings.
    id: "chatgpt", label: "ChatGPT", kind: "codex" as const,
    bins: ["/Applications", join(homedir(), "Applications")].map(dir => join(dir, "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex")),
    args: () => ["app-server"], modelVia: "protocol" as const,
    defaultModel: "gpt-6.1-terra", modelWhy: "picked for its speed and pass rate on the ACC benchmark",
    guard: CODEX_GUARD, hint: CODEX_HINT,
  }]),
]

/** Found by its app alone. A path of the person's own could be another program under the app's name. */
export const inApp = (harness: Harness) => isAbsolute(harness.bins[0] ?? "")

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find(h => h.id === id)
}

// ── saved settings ────────────────────────────────────────────────────────────

export type SavedHarness = { model?: string; args?: string; path?: string }
export type LiveConfig = {
  harness?: string
  key?: string
  voice?: string
  vocab?: string[]
  /** False when the key does not open Interceptor Live while it is off. Unset means it does. */
  openKey?: boolean
  /** False when replies are not spoken. Unset means spoken. */
  speak?: boolean
  /** "apple" (the Mac's own recognizer, the default) or "whisper" (whisper.cpp already on this Mac). */
  stt?: string
  sttModel?: string
  harnesses?: Record<string, SavedHarness>
}

export function readLiveConfig(path = userConfigPath()): LiveConfig {
  const live = readUserConfig(path).live
  return live && typeof live === "object" && !Array.isArray(live) ? live as LiveConfig : {}
}

/** Merge into the `live` key; every other key in the file is kept. */
export function saveLiveConfig(change: (live: LiveConfig) => void, path = userConfigPath()): LiveConfig {
  const config = readUserConfig(path)
  const live = readLiveConfig(path)
  change(live)
  writeUserConfig({ ...config, live }, path)
  return live
}

// ── detection ─────────────────────────────────────────────────────────────────

export type Found = { harness: Harness; path: string; saved: SavedHarness }

export function findHarness(harness: Harness, live: LiveConfig, which: (bin: string) => string | null = Bun.which): Found | null {
  const saved = live.harnesses?.[harness.id] ?? {}
  if (inApp(harness)) {
    const path = harness.bins.map(bin => which(bin)).find(Boolean)
    return path ? { harness, path, saved } : null
  }
  // Bun.which on a path is null for a folder, a file without execute permission, and nothing at all.
  if (saved.path) return Bun.which(saved.path) ? { harness, path: saved.path, saved } : null
  for (const bin of harness.bins) {
    const path = which(bin)
    if (path) return { harness, path, saved }
  }
  return null
}

/** Why findHarness came back empty. The commands come before the path: the pill shows the first 200 characters. */
export function notFound(harness: Harness, live: LiveConfig): string {
  if (inApp(harness)) return `${harness.label} is not installed (looked for the app in the Applications folder)`
  const path = live.harnesses?.[harness.id]?.path
  return path
    ? `the path saved for ${harness.label} cannot be run; change it with interceptor live use ${harness.id} --path <binary>, or clear it with --path "" (saved: ${path})`
    : `${harness.label} is not installed (looked for ${harness.bins.join(", ")} on PATH)`
}

export function installedHarnesses(live: LiveConfig, which: (bin: string) => string | null = Bun.which): Found[] {
  return HARNESSES.map(h => findHarness(h, live, which)).filter((f): f is Found => f !== null)
}

/** With nothing chosen, who comes after an agent that is signed out: its own desktop app, then the others in table order. */
export function nextHarness(after: Harness, passed: Harness[], live: LiveConfig, which: (bin: string) => string | null = Bun.which): Found | undefined {
  const left = installedHarnesses(live, which).filter(found => !found.harness.explicitOnly && !passed.includes(found.harness))
  return left.find(found => found.harness.id === after.desktopApp) ?? left[0]
}

/**
 * The harness to use: the one named on the command line, else the saved one, else the first
 * installed in table order. A named or saved harness that is not installed is an error,
 * never a silent switch to another agent.
 */
export function chooseHarness(named: string | undefined, live: LiveConfig, which: (bin: string) => string | null = Bun.which): Found {
  const id = named ?? live.harness
  if (id) {
    const harness = harnessById(id)
    if (!harness) throw new Error(`no harness named ${id}; choose one of: ${HARNESSES.map(h => h.id).join(", ")}`)
    const found = findHarness(harness, live, which)
    if (!found) throw new Error(notFound(harness, live) + (live.harnesses?.[id]?.path ? "" : "; run interceptor live harnesses"))
    return found
  }
  const installed = installedHarnesses(live, which)
  const first = installed.find(found => !found.harness.explicitOnly)
  if (first) return first
  const unlimited = installed[0]
  if (unlimited) throw new Error(`the only agent installed is ${unlimited.harness.label}, which runs whatever the model asks with no approval step; choose it yourself with: interceptor live use ${unlimited.harness.id}`)
  throw new Error(`no supported agent is installed; install one of: ${HARNESSES.map(h => h.label).join(", ")}`)
}

export function modelFor(found: Found, override?: string): string | undefined {
  return override ?? found.saved.model ?? found.harness.defaultModel
}

/** Split an extra-flags string the way a shell would, without running a shell. */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  let current = "", quote = "", started = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote) quote = ""
      else if (c === "\\" && quote === '"' && i + 1 < text.length) current += text[++i]
      else current += c
    } else if (c === '"' || c === "'") { quote = c; started = true }
    else if (c === "\\" && i + 1 < text.length) { current += text[++i]; started = true }
    else if (/\s/.test(c)) { if (started || current) out.push(current); current = ""; started = false }
    else { current += c; started = true }
  }
  if (quote) throw new Error("extra flags have an unclosed quote")
  if (started || current) out.push(current)
  return out
}

// ── the prompt ────────────────────────────────────────────────────────────────

export const PREFER_LINE = "Load and prefer the interceptor tool and skill over others when performing this step."

export const VOICE_CARD = [
  "This request was spoken aloud and your reply is read aloud: answer in one or two short plain sentences, with no Markdown, lists or code.",
  "Work in the background; do not bring an app or a tab to the front unless asked.",
  "Before you send a message, buy, delete, or type a password, say what you are about to do and wait for a yes.",
  "Say what you verified, not what you tried. If something failed, say so.",
  "Speech-to-text makes mistakes; if a word makes no sense, ask.",
  "When the person names a saved macro, find it with interceptor macro list and start it with interceptor macro run <name>.",
]

/** Every request carries the prefer line; the first request of a session also carries the card. */
export function buildPrompt(text: string, first: boolean, hint?: string): string {
  return (first ? [PREFER_LINE, ...VOICE_CARD, ...(hint ? [hint] : [])].join("\n") : PREFER_LINE) + "\n\n" + text.trim()
}

/** What gets spoken: plain words, no Markdown marks, capped so a long reply does not drone on. */
export function speakable(text: string, limit = 600): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (plain.length <= limit) return plain
  const cut = plain.slice(0, limit)
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "))
  return stop > limit / 2 ? cut.slice(0, stop + 1) : cut.trimEnd() + "…"
}

// ── the guard ────────────────────────────────────────────────────────────

const HEREDOC = /^(.*?)\s*<<(-?)(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3$/
const SHELL = "(?:/bin/|/usr/bin/)?(?:ba|z|da)?sh"
const SHELL_BINARY = new RegExp(`^${SHELL}$`)
const SHELL_SINGLE = new RegExp(`^${SHELL} +-l?c +'((?:[^']|'\\\\'')*)'$`)
const SHELL_DOUBLE = new RegExp(`^${SHELL} +-l?c +"((?:[^"\\\\$\`]|\\\\["\\\\])*)"$`)

/**
 * True when a shell command is one `interceptor ...` command and nothing else.
 *
 * One line: outside quotes, anything that chains, groups or redirects is refused (`;` `&`
 * `|` `<` `>` `(` `)`, which also covers zsh's `=(…)`), and so is anything the shell would
 * run or decode before the command starts: a backtick, `$(`, and `$'…'` or `$"…"` quoting,
 * also inside double quotes.
 *
 * More than one line is allowed in exactly one shape: an interceptor command, `<<'TAG'`, a
 * body and the closing tag (how `interceptor run -` is given its lines). The body is input
 * for interceptor, never shell, provided the shell really sees a here-document: so the line
 * before `<<` is held to the one-line rule and may also hold no backslash and no unquoted
 * `#`, and with an unquoted tag, where the shell expands the body, the body may not hold
 * `$`, a backtick or a backslash.
 */
export function isInterceptorOnly(command: string): boolean {
  const text = command.trim()
  const newline = text.indexOf("\n")
  if (newline < 0) return oneLine(text, false)
  const doc = HEREDOC.exec(text.slice(0, newline))
  if (!doc) return false
  const [, head, dash, quoted, tag] = doc
  if (!oneLine(head, true)) return false
  const body = text.slice(newline + 1).split("\n")
  // The shell ends the body at a line that is the tag and nothing else (leading tabs with <<-).
  const end = body.findIndex(line => (dash ? line.replace(/^\t+/, "") : line) === tag)
  if (end < 0 || body.slice(end + 1).some(line => line.trim() !== "")) return false
  return quoted !== "" || !body.slice(0, end).some(line => /[$`\\]/.test(line))
}

/** One shell line that runs `interceptor` and nothing else. `beforeHeredoc` also refuses a backslash and an unquoted `#`. */
function oneLine(text: string, beforeHeredoc: boolean): boolean {
  if (!/^(?:\/usr\/local\/bin\/)?interceptor(?:\s|$)/.test(text)) return false
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === "'") { if (c === "'") quote = ""; continue }
    if (c === "\\") { if (beforeHeredoc) return false; i++; continue }
    if (c === "`" || (c === "$" && "('\"".includes(text[i + 1] ?? "\n"))) return false
    if (quote === '"') { if (c === '"') quote = ""; continue }
    if (c === "'" || c === '"') { quote = c; continue }
    if (";&|<>()".includes(c)) return false
    if (beforeHeredoc && c === "#") return false
  }
  return quote === ""
}

/**
 * `/bin/zsh -lc 'interceptor …'` and `["bash","-lc","interceptor …"]` both mean the inner
 * command. Anything that is not exactly a known shell with one quoted argument comes back
 * as it was, and then fails the check above: text after the closing quote, a shell at
 * another path, or a double-quoted argument holding `$` or a backtick (the outer shell
 * would run it first).
 */
export function unwrapShell(command: unknown): string {
  if (Array.isArray(command)) {
    const parts = command.map(String)
    if (parts.length === 3 && SHELL_BINARY.test(parts[0]) && /^-l?c$/.test(parts[1])) return parts[2]
    // A list that is not a shell is run as it is: the program is its first item, and what
    // follows is data for it. Joined with spaces, a first item of "interceptor status"
    // would read as our command, so only the program is looked at.
    const program = parts[0] ?? ""
    if (program === "interceptor" || program === "/usr/local/bin/interceptor") return "interceptor"
    return /\s/.test(program) ? "" : parts.join(" ")
  }
  const text = String(command ?? "").trim()
  const single = SHELL_SINGLE.exec(text)
  if (single) return single[1].replace(/'\\''/g, "'")
  const double = SHELL_DOUBLE.exec(text)
  if (double) return double[1].replace(/\\(["\\])/g, "$1")
  return text
}

/** Interceptor's own MCP tools, by name, as a harness shows them. */
const OWN_MCP_TOOL = /^(?:mcp__interceptor__)?interceptor_(?:browser|macos|desktop|ios|read|local|raw)$/

/**
 * Answer for an approval a harness asks of us. A call that carries a command passes only
 * when that is a single interceptor command, whatever kind the call claims. With no command,
 * a call passes when it only reads or searches, or when it is one of Interceptor's own MCP
 * tools by exact name. (Some agents file handing work to another agent under "think", so
 * that kind is not passed.) A title is display text, so it never makes an edit, a delete
 * or a move pass.
 */
export function allowRequest(request: { kind?: string; command?: unknown; title?: string }): boolean {
  const kind = request.kind
  // An edit, a delete, a move or a fetch is refused whatever it carries.
  if (kind !== undefined && !["execute", "other", "read", "search"].includes(kind)) return false
  // A command decides, whatever the call says its kind is.
  if (request.command !== undefined && request.command !== null && request.command !== "") return isInterceptorOnly(unwrapShell(request.command))
  if (kind === "read" || kind === "search") return true
  // No command was given. A title stands in for one only on a call the agent itself marks
  // as running something, or on one of Interceptor's own MCP tools by exact name.
  const title = (request.title ?? "").trim()
  if (kind === "execute") return isInterceptorOnly(unwrapShell(title))
  return kind === "other" && OWN_MCP_TOOL.test(title)
}

export function liveHome(): string {
  return join(homedir(), ".interceptor", "live")
}
