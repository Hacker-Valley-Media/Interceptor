/**
 * cli/commands/macro.ts — interceptor macro save|list|show|set|run|pause|resume|stop|status|rename|rm,
 * and records|record show|verify|export|keep for what runs leave behind (cli/macro/records.ts)
 *
 * A macro is a recorded flow kept by name: the replay plan `monitor export
 * <sid> --plan` writes, saved under ~/.interceptor/macros (shared/macros.ts).
 * `macro run` (cli/macro/run.ts) plays it through the same step engine as
 * `interceptor run` (cli/commands/run.ts) and registers the run with the daemon,
 * so another terminal can pause, resume and stop it. Control is read between
 * steps, so a stop lets the step in flight finish; a second stop, Ctrl-C or a
 * kill also ends that step.
 */
import { FLAG_INVENTORY } from "../normalize"
import { active, order, type Entry } from "../macro/activity"
import { sayStarted } from "../macro/detach"
import { macroDetail, macroRows, readFacts, writeFacts } from "../macro/facts"
import { commandLine, editMacro, LEVELS, readMacroFile, type Level, type MacroEdits } from "../macro/macro-file"
import { deleteDraft, nameFor, readDraft, newestDraft, saveDraft } from "../macro/draft"
import { discardRecording, endWhatIsLeft, recordingState, startRecording, stopRecording, tellRecording } from "../macro/record"
import { runRecordsCommand } from "../macro/records"
import { runMacro } from "../macro/run"
import { macPlan } from "../macro/steps-mac"
import { readSessionMeta } from "../../shared/monitor-artifacts"
import { changeKey, macroSettings, readExtras, saveMacroSettings, SOURCES, type Source } from "../macro/settings"
import { resolveContextId, resolveGroupScope } from "../parse"
import { assertMacroName, countSteps, deleteMacro, formatMacro, macrosDir, readMacro, renameMacro, writeMacro } from "../../shared/macros"
import { planProblems } from "../../shared/plan-safety"
import { splitLine } from "../../shared/plan-words"
import { sendCommand } from "../transport"
import { buildPlan, listSessions } from "./monitor"
import { parseScript, type Step } from "./run"

const FLAGS_WITH_VALUE = new Set(FLAG_INVENTORY.value.macro), BOOL_FLAGS = new Set(FLAG_INVENTORY.boolean.macro)

/** Positional words after `macro <sub>`, the flags, and each value flag's values in order. */
export type MacroArgs = { sub: string; positional: string[]; flags: Set<string>; values: Record<string, string[]>; one: (flag: string) => string | undefined }

/**
 * The words as normalizeArgsSplit gives them: the subcommand first, wherever the flags stood, and `--flag=value` as two.
 * It leaves the global booleans in, which are skipped here instead of refused as unknown.
 */
function parseArgs(filtered: string[]): MacroArgs {
  const positional: string[] = []
  const flags = new Set<string>()
  const values: Record<string, string[]> = {}
  for (let i = 2; i < filtered.length; i++) {
    const a = filtered[i]
    if (FLAGS_WITH_VALUE.has(a)) {
      const v = filtered[++i]
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`)
      ;(values[a] ??= []).push(v)
    } else if (BOOL_FLAGS.has(a)) flags.add(a)
    else if (FLAG_INVENTORY.globalBoolean.has(a)) continue
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a} (see: interceptor help macro)`)
    else positional.push(a)
  }
  const one = (flag: string): string | undefined => {
    if ((values[flag]?.length ?? 0) > 1) throw new Error(`${flag} is given more than once`)
    return values[flag]?.[0]
  }
  return { sub: filtered[1], positional, flags, values, one }
}

/**
 * Why a plan cannot be kept as a macro at all: no steps, or text the runner would not read back as the steps that were
 * recorded. Checked at save, so an unusable recording is refused when it is made, not on its first run. Steps that
 * parse but cannot replay as written (a recorded ref, a masked field, a recorded tab) are kept with a warning per line,
 * so the file can be edited; `macro run` refuses them until then.
 */
export function macroSaveError(plan: string): string | undefined {
  if (countSteps(plan) === 0 || plan.startsWith("# (no events")) return "has no replayable steps"
  try { parseScript(plan, splitLine) } catch (e) { return `cannot be read back as steps: ${(e as Error).message}` }
  return undefined
}

function saveMacro(name: string, sidArg: string | undefined, force: boolean): { message: string; warnings: string[] } {
  assertMacroName(name)
  const sessions = listSessions()
  if (!sidArg) {
    // Sessions record neither the context nor the group that started them, so "the newest" could be another agent's recording.
    const recent = sessions.filter(s => s.status === "stopped").sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    const hint = recent.length ? `\nrecent stopped sessions:\n${recent.map(s => `  ${s.sid}  ${new Date(s.startedAt).toISOString()}  ${s.url ?? "-"}`).join("\n")}` : "\n(none stopped; record one: interceptor monitor start, then monitor stop)"
    throw new Error(`macro save needs the session to keep: interceptor macro save ${name} <sid>${hint}`)
  }
  const session = sessions.find(s => s.sid === sidArg)
  if (!session) throw new Error(`no monitor session '${sidArg}' (see: interceptor monitor list)`)
  if (session.status !== "stopped") throw new Error(`session ${session.sid} is still recording (stop it first: interceptor monitor stop)`)
  const plan = readSessionMeta(session.sid)?.surface === "macos" ? macPlan(session.sid) : buildPlan(session.sid)
  const problem = macroSaveError(plan)
  if (problem) throw new Error(`session ${session.sid} ${problem}. Nothing was saved.`)
  const text = formatMacro({ name, startUrl: session.url, session: session.sid }, plan)
  const path = writeMacro(name, text, { force })
  // The tab and the browser of a macro that was replaced say nothing about this one.
  if (force) writeFacts(name, { leftTab: undefined, recordedIn: undefined })
  // Numbered on the saved text: the header comments shift every line, and run names lines of the file.
  const warnings = planProblems(text, "macro").map(p => p.message)
  const saved = `saved macro '${name}' from session ${session.sid} (${countSteps(plan)} steps) in ${macrosDir()}`
  if (!warnings.length) return { message: saved, warnings }
  const lines = warnings.map(w => `warning: ${w}`)
  return { message: [saved, ...lines, `macro run refuses '${name}' until these lines are edited in ${path}`].join("\n"), warnings }
}

/** Who made a recording: this agent's session, or the pill and a terminal by a person. The newest one is only ever the caller's own. */
const caller = (rawArgs: string[]): string | undefined => process.env.INTERCEPTOR_MACRO_CALLER || resolveGroupScope(rawArgs).label

/** `macro save [<name>] [<recording>]`: a recording made with `macro record`. Without a name it gets one from its title that no macro has. */
function saveRecording(p: MacroArgs, rawArgs: string[]): { name: string; title: string; warnings: string[] } | undefined {
  const isRecording = (s?: string): boolean => /^r[0-9a-f]{8}$/.test(s ?? "")
  const [first, second] = p.positional.length === 1 && isRecording(p.positional[0]) ? [undefined, p.positional[0]] : p.positional
  const id = second ?? newestDraft(caller(rawArgs))?.id
  if (!id || !isRecording(id)) return undefined
  const draft = readDraft(id), edits = editsFrom(p)
  const name = first ? assertMacroName(first) : nameFor(edits.title ?? draft.title)
  return saveDraft(draft, name, edits, p.flags.has("--force"))
}

const choice = <T,>(p: MacroArgs, on: string, off: string, now: T): boolean | T => p.flags.has(on) ? true : p.flags.has(off) ? false : now

async function recordCommand(p: MacroArgs, rawArgs: string[], json: boolean, out: (value: unknown, text: string) => void): Promise<number> {
  const [what, id] = p.positional, end = rawArgs.indexOf("--"), flags = end < 0 ? rawArgs : rawArgs.slice(0, end)
  if (what !== "start" && flags.includes("--tab")) console.error("note: --tab is for macro record start; there is one recording at a time")
  switch (what) {
    case "start": {
      const keep = p.one("--keep") ?? "pictures"
      if (!LEVELS.includes(keep as Level)) throw new Error("--keep takes steps, pictures or video")
      const tab = flags.includes("--tab") ? flags[flags.indexOf("--tab") + 1] : undefined
      if ([tab !== undefined, p.one("--window") !== undefined, p.flags.has("--screen")].filter(Boolean).length > 1) throw new Error("record one thing: --tab, --window or --screen")
      const started = await startRecording({
        tab, window: p.one("--window"), screen: p.flags.has("--screen"), anyTab: flags.includes("--any-tab"), mic: p.flags.has("--mic"), network: p.flags.has("--network"),
        also: readExtras(p.one("--also") ?? ""), keep: keep as Level, context: resolveContextId(flags), json, rawArgs, caller: caller(rawArgs),
      })
      out(started, `recording ${started.what} (${started.id}). Do the task once, then: interceptor macro record stop${started.notice ? `\n${started.notice}` : ""}`)
      return 0
    }
    case "pause": case "resume": { const now = tellRecording(what, id); out({ id: now.id }, `${what === "pause" ? "paused" : "going on with"} the recording ${now.id}`); return 0 }
    case "stop": {
      const { text: _text, caller: _caller, sessions: _sessions, ...draft } = await stopRecording(id, caller(rawArgs))
      const lines = draft.steps.map(s => `  ${s.n}. ${s.label}${s.ask ? "  (asks first)" : ""}${s.problem ? `  (needs attention: ${s.problem})` : ""}`)
      out({ name: nameFor(draft.title), ...draft }, draft.steps.length ? [`${draft.title}: ${draft.steps.length} step${draft.steps.length === 1 ? "" : "s"} in ${draft.app}, ${draft.seconds} s (recording ${draft.id})`, ...lines, ...(draft.doneWhen ? [`done when: ${draft.doneWhen}`] : []), `keep it: interceptor macro save <name> ${draft.id}`].join("\n") : `nothing was recorded, so there is nothing to keep (${draft.id})`)
      return 0
    }
    case "discard": { const gone = await discardRecording(id); out({ id: gone }, `threw away the recording ${gone}`); return 0 }
    case "status": {
      const now = recordingState()
      out(now, now.active ? `recording ${now.what} (${now.id}): ${now.phase}, ${now.steps} steps, ${now.line}` : "nothing is being recorded")
      return 0
    }
    case "show": return runRecordsCommand("show", p.positional.slice(1), {}, json)
    default: throw new Error(`unknown macro record subcommand '${what ?? ""}'. Try: start, pause, resume, stop, discard, status, show.`)
  }
}

async function useCommand(p: MacroArgs): Promise<ReturnType<typeof macroSettings>> {
  const now = macroSettings(), source = p.one("--source"), keep = p.one("--keep"), also = p.one("--also")
  if (source !== undefined && !SOURCES.includes(source as Source)) throw new Error("--source takes tab, window or screen")
  if (keep !== undefined && keep !== "steps" && keep !== "pictures") throw new Error("--keep takes steps or pictures here; video is chosen for one recording or one macro")
  if (p.one("--key") !== undefined || p.flags.has("--no-key")) await changeKey(p.one("--key"), !p.flags.has("--no-key"))
  return saveMacroSettings({
    source: (source ?? now.source) as Source, keep: (keep ?? now.keep) as "steps" | "pictures", also: also === undefined ? now.also : readExtras(also),
    mic: choice(p, "--mic", "--no-mic", now.mic), network: choice(p, "--network", "--no-network", now.network), describe: choice(p, "--describe", "--no-describe", now.describe),
  })
}

function pad(s: string, w: number): string { return s.length >= w ? s : s + " ".repeat(w - s.length) }

function renderList(rows: ReturnType<typeof macroRows>): string {
  if (!rows.length) return `no macros saved in ${macrosDir()}`
  const nameW = Math.max(4, ...rows.map(r => r.name.length))
  const siteW = Math.max(4, ...rows.map(r => (r.site ?? r.app ?? "-").length))
  // Every line that runs is counted here, waits included, as `macro run` counts them.
  const cells = rows.map(r => [pad(r.name, nameW), pad(r.site ?? r.app ?? "-", siteW), pad(String(countSteps(readMacro(r.name))), 5), pad(r.saved ?? "-", 24), r.ran])
  const table = [[pad("NAME", nameW), pad("SITE", siteW), "STEPS", pad("SAVED", 24), "LAST RUN"], ...cells].map(c => c.join("  ").trimEnd())
  return [...table, ...rows.flatMap(r => r.problem ? [`warning: '${r.name}' cannot be read: ${r.problem}`] : [])].join("\n")
}

/** The changes `macro set` and `macro save` take, from their flags. */
export function editsFrom(p: MacroArgs): MacroEdits {
  const numbers = (flag: string): number[] | undefined => p.values[flag]?.flatMap(v => v.split(",")).map(v => {
    if (!/^[1-9]\d*$/.test(v.trim())) throw new Error(`${flag} takes a step number, not '${v}'`)
    return Number(v)
  })
  const keep = p.one("--keep")
  if (keep !== undefined && !LEVELS.includes(keep as Level)) throw new Error("--keep takes steps, pictures or video")
  return {
    title: p.one("--title"), goal: p.flags.has("--no-goal") ? null : p.one("--goal"), doneWhen: p.flags.has("--no-done-when") ? null : p.one("--done-when"), browser: p.flags.has("--no-browser") ? null : p.one("--browser"), keep: keep as Level | undefined, network: choice(p, "--network", "--no-network", undefined),
    ask: numbers("--ask"), noAsk: numbers("--no-ask"), input: numbers("--input"), noInput: numbers("--no-input"), drop: numbers("--drop"),
  }
}

function setMacro(name: string, p: MacroArgs): { title: string; warnings: string[] } {
  const edits = editsFrom(p)
  if (Object.values(edits).every(v => v === undefined)) throw new Error("macro set needs a change, for example --keep video, --ask 4, --input 2 or --done-when \"<text>\"")
  const text = editMacro(readMacro(name), edits)
  writeMacro(name, text, { force: true })
  // Any browser will do, also another one than it was recorded in.
  if (edits.browser === null && readFacts(name).recordedIn) writeFacts(name, { recordedIn: undefined })
  return { title: readMacroFile(text).title ?? name, warnings: planProblems(text, "macro").map(w => w.message) }
}

/**
 * Applies --url / --here to the macro's opening `tab new` line.
 * --url swaps that line's URL; --here drops the line so the steps act on the current target tab.
 */
export function applyStart<S extends Step>(steps: S[], opts: { url?: string; here?: boolean }): S[] {
  const first = steps[0]
  const opens = !!first && first.argv[0] === "tab" && first.argv[1] === "new"
  if (opts.url !== undefined) {
    let parsed: URL
    try { parsed = new URL(opts.url) } catch { throw new Error(`--url '${opts.url}' is not a valid URL`) }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("--url must be an http or https URL")
    if (!opens) throw new Error("this macro has no opening `tab new` line to point at another URL; use --here to run it on the current tab")
    const at = first.argv.findIndex((a, i) => i > 1 && !a.startsWith("--"))
    const argv = at < 0 ? [...first.argv, opts.url] : first.argv.with(at, opts.url)
    return [{ ...first, argv, text: commandLine(argv) }, ...steps.slice(1)]
  }
  if (opts.here && opens) return steps.slice(1)
  return steps
}

type Reply = { success: boolean; data?: unknown; error?: string }

export async function daemon(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const res = await sendCommand({ type: "macro", op, ...args })
  return res.result as Reply
}

export async function must(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const r = await daemon(op, args)
  if (!r.success) throw new Error(r.error ?? `macro ${op} failed`)
  return r.data
}

type Row = { runId: string; macro: string; step: number; total: number; state: string; failedLine?: number; error?: string; label?: string; waiting?: string }
const describeRun = (r: Row): string =>
  `run ${r.runId}  ${r.macro}  step ${r.step}/${r.total}  ${r.state}${r.failedLine ? `  (line ${r.failedLine})` : ""}${r.error ? `: ${r.error}` : ""}${["running", "paused", "stopping"].includes(r.state) ? r.waiting ? `  waiting for you: ${r.waiting}` : r.label ? `  ${r.label}` : "" : ""}`

/**
 * Why a step failed, for the run row and the summary line. Under --json a step
 * prints a JSON envelope whose first line is just `{`, so its `error` field wins.
 */
export function failureReason(stdout: string, stderr: string): string {
  for (const text of [stdout, stderr]) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; data?: { error?: unknown } }
      const e = parsed?.error ?? parsed?.data?.error
      if (typeof e === "string" && e) return e
      const status = (parsed?.data as { status?: unknown } | undefined)?.status
      if (typeof status === "string" && status) return status
    } catch { /* not a JSON envelope */ }
  }
  const lines = `${stdout}\n${stderr}`.split("\n").map(l => l.trim()).filter(Boolean)
  return lines.find(l => /^(error|failed|unverifiable):/.test(l)) ?? lines[0] ?? ""
}

/** The runs of this Mac that are really going on. One whose process was killed is taken off the daemon's list, so its tab group is free at once. */
export async function liveRuns(): Promise<ReturnType<typeof active>> {
  const gone: Entry[] = []
  const runs = active("run", e => gone.push(e))
  await Promise.all(gone.map(endWhatIsLeft))
  await Promise.all(gone.map(({ id: runId }) => daemon("finish", { runId, state: "failed", error: "its process ended before the run did" }).catch(() => {})))
  return runs
}

/**
 * Pause, resume or stop a run. The run's own control file first: it is read by the run itself, so this works with the
 * daemon gone. Then the daemon's list, which is what `macro status` shows.
 */
async function control(action: "pause" | "resume" | "stop", name?: string): Promise<Row> {
  const runs = await liveRuns()
  const mine = name ? runs.find(r => r.id === name) : runs.length === 1 ? runs[0] : undefined
  const told = !!mine && order(mine.id, action)
  const r = await daemon("control", { action, ...(name ?? mine?.id ? { runId: name ?? mine?.id } : {}) }).catch((err: Error): Reply => ({ success: false, error: `no macro run is active (${err.message})` }))
  if (r.success) return r.data as Row
  // The daemon was started again since, and has forgotten the run. The run has not.
  if (told && /^no macro run/.test(r.error ?? "")) return { runId: mine.id, macro: String(mine.macro), step: Number(mine.step), total: Number(mine.total), state: { pause: "paused", resume: "running", stop: "stopping" }[action] }
  throw new Error(r.error ?? `macro ${action} failed`)
}

export async function runMacroCommand(filtered: string[], rawArgs: string[], opts: { jsonMode: boolean }): Promise<number> {
  const p = parseArgs(filtered)
  const out = (value: unknown, text: string): void => console.log(opts.jsonMode ? JSON.stringify({ success: true, data: value }, null, 2) : text)
  const name = p.positional[0]
  switch (p.sub) {
    case "save": {
      const kept = saveRecording(p, rawArgs)
      if (kept) {
        out(kept, [`saved macro '${kept.name}'`, ...kept.warnings.map(w => `warning: ${w}`), ...(kept.warnings.length ? [`macro run refuses '${kept.name}' until these steps are settled: take one out with interceptor macro set ${kept.name} --drop <step>`] : [])].join("\n"))
        return 0
      }
      const { message, warnings } = saveMacro(name, p.positional[1], p.flags.has("--force"))
      out(warnings.length ? { name, warnings } : { name }, message)
      return 0
    }
    case "list": {
      const rows = macroRows()
      out(rows, renderList(rows))
      return 0
    }
    case "show": {
      const text = readMacro(assertMacroName(name))
      out(opts.jsonMode ? macroDetail(name) : undefined, text.trimEnd())
      return 0
    }
    case "set": {
      const { title, warnings } = setMacro(assertMacroName(name), p)
      out({ name, title, warnings }, [`changed macro '${name}'`, ...warnings.map(w => `warning: ${w}`)].join("\n"))
      return 0
    }
    case "rename": {
      renameMacro(assertMacroName(name), assertMacroName(p.positional[1]))
      out({ from: name, to: p.positional[1] }, `renamed macro '${name}' to '${p.positional[1]}'`)
      return 0
    }
    case "rm": {
      deleteMacro(assertMacroName(name))
      out({ name }, `removed macro '${name}'`)
      return 0
    }
    case "record": try { return await recordCommand(p, rawArgs, opts.jsonMode, out) } catch (err) { sayStarted({ error: (err as Error).message }); throw err }
    case "use": { const now = await useCommand(p); out(now, Object.entries(now).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") || "none" : v}`).join("\n")); return 0 }
    case "records": case "verify": case "export": case "keep": return runRecordsCommand(p.sub, p.positional, { out: p.one("--out") }, opts.jsonMode)
    case "run": {
      try {
        return await runMacro(name, {
          url: p.one("--url"), here: p.flags.has("--here"), keepGoing: p.flags.has("--keep-going"), full: p.flags.has("--full"), json: opts.jsonMode, yes: p.flags.has("--yes"), detach: p.flags.has("--detach"),
          set: p.values["--set"] ?? [], from: p.one("--from"), keep: p.one("--keep"), network: choice(p, "--network", "--no-network", undefined), rawArgs,
        })
      } catch (err) { sayStarted({ error: (err as Error).message }); throw err }
    }
    case "pause": case "resume": case "stop": {
      const row = await control(p.sub, name)
      out(row, describeRun(row))
      return 0
    }
    case "status": {
      await liveRuns()
      const data = await must("status", name ? { runId: name } : {}) as Row | Row[]
      const rows = Array.isArray(data) ? data : [data]
      out(data, rows.length ? rows.map(describeRun).join("\n") : "no macro runs")
      return 0
    }
    default:
      throw new Error(`unknown macro subcommand '${p.sub ?? ""}'. Try: record, save, list, show, set, run, pause, resume, stop, status, records, verify, export, keep, use, rename, rm.`)
  }
}

