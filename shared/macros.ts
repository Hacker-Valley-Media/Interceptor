/**
 * shared/macros.ts — saved macros: a recorded flow kept by name.
 *
 * A macro is the replay plan `monitor export <sid> --plan` writes, behind a few
 * header comments, in `~/.interceptor/macros/<name>.plan` (INTERCEPTOR_MACROS_DIR
 * overrides the folder). Plain files: the CLI reads and writes them through here.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { firstPlanProblem } from "./plan-safety"
import { splitLine } from "./plan-words"

export const MACRO_NAME_MAX = 64
// Starts with a letter or digit so a name can never be read as a flag.
const MACRO_NAME_RE = /^[a-z0-9][a-z0-9-]*$/

export function macrosDir(env: Record<string, string | undefined> = process.env): string {
  return env.INTERCEPTOR_MACROS_DIR || join(env.INTERCEPTOR_DATA_DIR || join(homedir(), ".interceptor"), "macros")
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

/** Every runnable line with its 1-based line number in the file and its words. */
function planSteps(text: string): Array<{ line: number; words: string[] }> {
  const out: Array<{ line: number; words: string[] }> = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim()
    if (!t || t.startsWith("#")) return
    let words: string[]
    try { words = splitLine(t) } catch { words = t.split(/\s+/) }
    if (words[0] === "interceptor") words.shift()
    out.push({ line: i + 1, words })
  })
  return out
}

const opensTab = (words: string[]): boolean => words[0] === "tab" && words[1] === "new"

/**
 * Lines after the opening `tab new` that load a page (`navigate`, `tab new`). A
 * click that loaded a new page is recorded as `navigate "<url>"`, so under --url
 * or --here such a line still goes to the recorded page. Read from the plan's
 * text so the warning names the same lines wherever it is shown.
 */
export function recordedPageLoads(text: string): Array<{ line: number; command: string }> {
  return planSteps(text)
    .filter((s, i) => (s.words[0] === "navigate" || opensTab(s.words)) && !(i === 0 && opensTab(s.words)))
    .map(s => ({ line: s.line, command: s.words.slice(0, 3).join(" ") }))
}

/**
 * Why a macro cannot run as written, naming the line: a step on a recorded element ref,
 * a masked field whose value was never recorded, or a step aimed at a recorded tab.
 * Undefined when the macro is safe. Checked at save and again before every run.
 */
export function macroPlanError(name: string, text: string): string | undefined {
  return firstPlanProblem(text, "macro", `macro '${name}'`)
}

/** The stderr warning for one such line. */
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

/**
 * Writes a file nobody else can read, never half-written. The text goes to a private temporary file in
 * the same folder first. Exclusive: a hard link then claims the name, and fails if it exists even when
 * two saves race. Otherwise a rename replaces it in one step, so a reader sees the old or the new plan, never a mix.
 */
function writeFileAtomic(path: string, text: string, exclusive: boolean, label: string): void {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
  try {
    if (exclusive) linkSync(tmp, path)
    else renameSync(tmp, path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`macro '${label}' already exists; pass --force to overwrite it`)
    throw err
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Writes `<name>.plan` (owner-only). Without `force`, an existing macro is never touched. `backup` keeps the version before as `<name>.plan.bak`. */
export function writeMacro(name: string, text: string, opts: { force?: boolean; backup?: boolean; dir?: string } = {}): string {
  const dir = opts.dir ?? macrosDir()
  const path = macroPath(name, dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (opts.backup && existsSync(path)) writeFileAtomic(`${path}.bak`, readFileSync(path, "utf8"), false, name)
  writeFileAtomic(path, text, !opts.force, name)
  return path
}

/** What is kept beside a macro and goes where it goes: its run facts, its last picture, the version before a repair. */
const BESIDE = [".json", ".jpg", ".plan.bak"]

export function renameMacro(from: string, to: string, dir = macrosDir()): void {
  const src = macroPath(from, dir)
  const dst = macroPath(to, dir)
  if (!existsSync(src)) throw new Error(`no macro named '${from}' (see: interceptor macro list)`)
  if (existsSync(dst)) throw new Error(`macro '${to}' already exists`)
  const text = readFileSync(src, "utf8").replace(/^# Macro: .*$/m, `# Macro: ${to}`)
  try {
    writeFileAtomic(dst, text, true, to)
  } catch (err) {
    if (err instanceof Error && err.message.includes("already exists")) throw new Error(`macro '${to}' already exists`)
    throw err
  }
  rmSync(src)
  for (const ext of BESIDE) {
    rmSync(join(dir, to + ext), { force: true })
    if (existsSync(join(dir, from + ext))) renameSync(join(dir, from + ext), join(dir, to + ext))
  }
}

export function deleteMacro(name: string, dir = macrosDir()): void {
  const path = macroPath(name, dir)
  if (!existsSync(path)) throw new Error(`no macro named '${name}' (see: interceptor macro list)`)
  rmSync(path)
  for (const ext of BESIDE) rmSync(join(dir, name + ext), { force: true })
}
