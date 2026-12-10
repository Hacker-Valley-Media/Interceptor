/**
 * shared/macros.ts — saved macros: a recorded flow kept by name.
 *
 * A macro is the replay plan `monitor export <sid> --plan` writes, behind a few
 * header comments, in `~/.interceptor/macros/<name>.plan` (INTERCEPTOR_MACROS_DIR
 * overrides the folder). Plain files, no pure-function state: the CLI and the
 * daemon (for the extension) both read and write through here.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

export const MACRO_NAME_MAX = 64
// Starts with a letter or digit so a name can never be read as a flag.
const MACRO_NAME_RE = /^[a-z0-9][a-z0-9-]*$/

export function macrosDir(env: Record<string, string | undefined> = process.env): string {
  return env.INTERCEPTOR_MACROS_DIR || join(homedir(), ".interceptor", "macros")
}

/** Returns the reason a name is refused, or undefined when it is allowed. */
export function macroNameError(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0) return "macro name is required"
  if (name.length > MACRO_NAME_MAX) return `macro name is ${name.length} characters; the limit is ${MACRO_NAME_MAX}`
  if (!MACRO_NAME_RE.test(name)) return `macro name '${name.slice(0, 80)}' is not allowed: use a-z, 0-9 and hyphens, starting with a letter or digit`
  return undefined
}

export function assertMacroName(name: unknown): string {
  const err = macroNameError(name)
  if (err) throw new Error(err)
  return name as string
}

export function macroPath(name: string, dir = macrosDir()): string {
  return join(dir, `${assertMacroName(name)}.plan`)
}

export type MacroHeader = { name: string; startUrl?: string; session?: string; saved?: string }

const HEADER_KEYS = { "Macro": "name", "Start URL": "startUrl", "Source session": "session", "Saved": "saved" } as const

// Header values are one line each: a newline in a URL would otherwise end the comment.
const oneLine = (s: string): string => s.replace(/[\r\n\u0085\u2028\u2029]+/g, " ")

export function formatMacro(header: MacroHeader, plan: string): string {
  const lines = [`# Macro: ${header.name}`]
  if (header.startUrl) lines.push(`# Start URL: ${oneLine(header.startUrl)}`)
  if (header.session) lines.push(`# Source session: ${oneLine(header.session)}`)
  lines.push(`# Saved: ${header.saved ?? new Date().toISOString()}`)
  lines.push("")
  return `${lines.join("\n")}${plan.endsWith("\n") ? plan : `${plan}\n`}`
}

export function parseMacroHeader(text: string): Partial<MacroHeader> {
  const out: Partial<MacroHeader> = {}
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() && !line.startsWith("#")) break
    const m = /^# (Macro|Start URL|Source session|Saved): (.*)$/.exec(line)
    if (m) out[HEADER_KEYS[m[1] as keyof typeof HEADER_KEYS]] = m[2].trim()
  }
  return out
}

export type MacroSummary = { name: string; startUrl?: string; site?: string; steps: number; saved?: string; session?: string }

/** Lines that run: everything that is not blank or a comment. */
export function countSteps(text: string): number {
  return text.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith("#")).length
}

/** Every runnable line with its 1-based line number in the file and its words, quotes trimmed. */
function planSteps(text: string): Array<{ line: number; words: string[] }> {
  const out: Array<{ line: number; words: string[] }> = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim()
    if (!t || t.startsWith("#")) return
    const words = t.split(/\s+/).map(w => w.replace(/^["']|["']$/g, ""))
    if (words[0] === "interceptor") words.shift()
    out.push({ line: i + 1, words })
  })
  return out
}

const opensTab = (words: string[]): boolean => words[0] === "tab" && words[1] === "new"

/** Steps a run plays: with `here` the opening `tab new` is dropped, as `macro run --here` does. */
export function countRunSteps(text: string, here: boolean): number {
  const steps = planSteps(text)
  return here && steps[0] && opensTab(steps[0].words) ? steps.length - 1 : steps.length
}

/**
 * Lines after the opening `tab new` that load a page (`navigate`, `tab new`). A
 * click that loaded a new page is recorded as `navigate "<url>"`, so under --url
 * or --here such a line still goes to the recorded page. Read from the plan's
 * text so the CLI and the daemon (for runs the extension starts) agree.
 */
export function recordedPageLoads(text: string): Array<{ line: number; command: string }> {
  return planSteps(text)
    .filter((s, i) => (s.words[0] === "navigate" || opensTab(s.words)) && !(i === 0 && opensTab(s.words)))
    .map(s => ({ line: s.line, command: s.words.slice(0, 3).join(" ") }))
}

const REF_ACTIONS = new Set(["click", "dblclick", "rightclick", "type"])

/**
 * Why a macro cannot run: a step that acts on a recorded element ref (`click "e3"`,
 * written for an element with no accessible name). Refs are numbered in the order
 * the recorder used them, but a replay's `read` numbers them in page order, so
 * the ref could act on a different element. Undefined when the macro is safe.
 */
export function recordedRefError(name: string, text: string): string | undefined {
  const hit = planSteps(text).find(s => REF_ACTIONS.has(s.words[0]) && /^\[?e\d+(?:_\d+)?(?:\]|\||$)/.test(s.words[1] ?? ""))
  if (!hit) return undefined
  return `macro '${name}' line ${hit.line} (${hit.words.slice(0, 2).join(" ")}) acts on a recorded element ref, which can match a different element on replay; replace it with a role:name target and put an \`interceptor read\` line before it, since a role:name target only matches elements a read registered (see: interceptor macro show ${name})`
}

/** The stderr warning for one such line, shared by the CLI and the extension's run reply. */
export const recordedPageWarning = (l: { line: number; command: string }): string =>
  `line ${l.line} (${l.command}) loads a page from the recording, so the run leaves the page you chose here and acts on the recorded one`

function siteOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try { return new URL(url).host || url } catch { return url }
}

export function summarizeMacro(name: string, text: string): MacroSummary {
  const h = parseMacroHeader(text)
  return { name, startUrl: h.startUrl, site: siteOf(h.startUrl), steps: countSteps(text), saved: h.saved, session: h.session }
}

export function readMacro(name: string, dir = macrosDir()): string {
  const path = macroPath(name, dir)
  try { return readFileSync(path, "utf8") } catch { throw new Error(`no macro named '${name}' (see: interceptor macro list)`) }
}

export function listMacros(dir = macrosDir()): MacroSummary[] {
  if (!existsSync(dir)) return []
  const out: MacroSummary[] = []
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".plan")) continue
    const name = file.slice(0, -5)
    if (macroNameError(name)) continue
    try { out.push(summarizeMacro(name, readFileSync(join(dir, file), "utf8"))) } catch {}
  }
  return out
}

/** Writes `<name>.plan`. Without `force`, an existing macro is never touched: the exclusive-create flag refuses even when two saves race. */
export function writeMacro(name: string, text: string, opts: { force?: boolean; dir?: string } = {}): string {
  const dir = opts.dir ?? macrosDir()
  const path = macroPath(name, dir)
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(path, text, { flag: opts.force ? "w" : "wx" })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`macro '${name}' already exists; pass --force to overwrite it`)
    throw err
  }
  return path
}

export function renameMacro(from: string, to: string, dir = macrosDir()): void {
  const src = macroPath(from, dir)
  const dst = macroPath(to, dir)
  if (!existsSync(src)) throw new Error(`no macro named '${from}' (see: interceptor macro list)`)
  if (existsSync(dst)) throw new Error(`macro '${to}' already exists`)
  const text = readFileSync(src, "utf8").replace(/^# Macro: .*$/m, `# Macro: ${to}`)
  writeFileSync(dst, text, { flag: "wx" })
  rmSync(src)
}

export function deleteMacro(name: string, dir = macrosDir()): void {
  const path = macroPath(name, dir)
  if (!existsSync(path)) throw new Error(`no macro named '${name}' (see: interceptor macro list)`)
  rmSync(path)
}
