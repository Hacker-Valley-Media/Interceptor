/**
 * cli/commands/macro.ts — interceptor macro save|list|show|run|pause|resume|stop|status|rename|rm
 *
 * A macro is a recorded flow kept by name: the replay plan `monitor export
 * <sid> --plan` writes, saved under ~/.interceptor/macros (shared/macros.ts).
 * `macro run` plays it through the same step engine as `interceptor run`
 * (cli/commands/run.ts) and registers the run with the daemon, so another
 * terminal can pause, resume and stop it. Control is read between steps, so a
 * stop lets the step in flight finish; Ctrl-C or a kill also ends that step.
 */
import { FLAG_INVENTORY } from "../normalize"
import {
  assertMacroName, countSteps, deleteMacro, formatMacro, listMacros, macrosDir, readMacro, recordedPageLoads, recordedPageWarning, macroPlanError, renameMacro, writeMacro,
} from "../../shared/macros"
import { planProblems } from "../../shared/plan-safety"
import { splitLine } from "../../shared/plan-words"
import { parseTabFlag, resolveContextId, resolveGroupScope } from "../parse"
import { sendCommand } from "../transport"
import { buildPlan, listSessions } from "./monitor"
import { commandWord, executeSteps, globalFlags, parseScript, type Step } from "./run"

const FLAGS_WITH_VALUE = new Set(["--url"])
const BOOL_FLAGS = new Set(["--force", "--here", "--keep-going", "--full"])

/**
 * Positional words after `macro <sub>`, and the macro flags. buildFilteredArgs strips the global value
 * flags (--tab, --frame, ...) and some booleans; the macro command has no normalizer entry, so the
 * global booleans it leaves in `filtered` are skipped here instead of refused as unknown.
 */
function parseArgs(filtered: string[]): { sub: string; positional: string[]; url?: string; flags: Set<string> } {
  const positional: string[] = []
  const flags = new Set<string>()
  let url: string | undefined
  for (let i = 2; i < filtered.length; i++) {
    const a = filtered[i]
    if (FLAGS_WITH_VALUE.has(a)) {
      const v = filtered[++i]
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`)
      url = v
    } else if (BOOL_FLAGS.has(a)) flags.add(a)
    else if (FLAG_INVENTORY.globalBoolean.has(a)) continue
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a} (see: interceptor help macro)`)
    else positional.push(a)
  }
  return { sub: filtered[1], positional, url, flags }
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
  const plan = buildPlan(session.sid)
  const problem = macroSaveError(plan)
  if (problem) throw new Error(`session ${session.sid} ${problem}. Nothing was saved.`)
  const text = formatMacro({ name, startUrl: session.url, session: session.sid }, plan)
  const path = writeMacro(name, text, { force })
  // Numbered on the saved text: the header comments shift every line, and run names lines of the file.
  const warnings = planProblems(text, "macro").map(p => p.message)
  const saved = `saved macro '${name}' from session ${session.sid} (${countSteps(plan)} steps) in ${macrosDir()}`
  if (!warnings.length) return { message: saved, warnings }
  const lines = warnings.map(w => `warning: ${w}`)
  return { message: [saved, ...lines, `macro run refuses '${name}' until these lines are edited in ${path}`].join("\n"), warnings }
}

function pad(s: string, w: number): string { return s.length >= w ? s : s + " ".repeat(w - s.length) }

function renderList(): string {
  const rows = listMacros()
  if (!rows.length) return `no macros saved in ${macrosDir()}`
  const nameW = Math.max(4, ...rows.map(r => r.name.length))
  const siteW = Math.max(4, ...rows.map(r => (r.site ?? "-").length))
  const head = `${pad("NAME", nameW)}  ${pad("SITE", siteW)}  STEPS  SAVED`
  return [head, ...rows.map(r => `${pad(r.name, nameW)}  ${pad(r.site ?? "-", siteW)}  ${pad(String(r.steps), 5)}  ${r.saved ?? "-"}`)].join("\n")
}

/**
 * Applies --url / --here to the macro's opening `tab new` line.
 * --url swaps that line's URL; --here drops the line so the steps act on the current target tab.
 */
export function applyStart(steps: Step[], opts: { url?: string; here?: boolean }): Step[] {
  const first = steps[0]
  const opens = !!first && first.argv[0] === "tab" && first.argv[1] === "new"
  if (opts.url !== undefined) {
    let parsed: URL
    try { parsed = new URL(opts.url) } catch { throw new Error(`--url '${opts.url}' is not a valid URL`) }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("--url must be an http or https URL")
    if (!opens) throw new Error("this macro has no opening `tab new` line to point at another URL; use --here to run it on the current tab")
    const argv = ["tab", "new", opts.url, ...first.argv.slice(3)]
    return [{ ...first, argv, text: `interceptor tab new ${JSON.stringify(opts.url)}` }, ...steps.slice(1)]
  }
  if (opts.here && opens) return steps.slice(1)
  return steps
}

type Reply = { success: boolean; data?: unknown; error?: string }

async function daemon(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const res = await sendCommand({ type: "macro", op, ...args })
  return res.result as Reply
}

async function must(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const r = await daemon(op, args)
  if (!r.success) throw new Error(r.error ?? `macro ${op} failed`)
  return r.data
}

type Row = { runId: string; macro: string; step: number; total: number; state: string; failedLine?: number; error?: string }
const describeRun = (r: Row): string =>
  `run ${r.runId}  ${r.macro}  step ${r.step}/${r.total}  ${r.state}${r.failedLine ? `  (line ${r.failedLine})` : ""}${r.error ? `: ${r.error}` : ""}`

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

const POLL_MS = 250
const HEARTBEAT_MS = 5000
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function runMacro(filtered: string[], rawArgs: string[], jsonMode: boolean, p: ReturnType<typeof parseArgs>): Promise<number> {
  if (process.env.INTERCEPTOR_IN_RUN === "1") throw new Error("macro run cannot run inside another run")
  const name = assertMacroName(p.positional[0])
  if (p.url !== undefined && p.flags.has("--here")) throw new Error("pass --url or --here, not both")
  const text = readMacro(name)
  const planError = macroPlanError(name, text)
  if (planError) throw new Error(`${planError}. Nothing was run.`)
  const parsed = parseScript(text, splitLine)
  for (const s of parsed) {
    if (["macro", "run"].includes(commandWord(s.argv) ?? "")) throw new Error(`macro '${name}' line ${s.line}: a macro cannot run another macro or script`)
  }
  const steps = applyStart(parsed, { url: p.url, here: p.flags.has("--here") })
  if (!steps.length) throw new Error(`macro '${name}' has nothing to run`)
  if (p.url !== undefined || p.flags.has("--here")) {
    for (const l of recordedPageLoads(text)) console.error(`warning: ${recordedPageWarning(l)}`)
  }
  const keepGoing = p.flags.has("--keep-going")
  const prefix = globalFlags(rawArgs)

  // A pinned run still moves its group's auto-target with `tab new`, so it reserves the group as well as its tab.
  const tab = parseTabFlag(rawArgs)
  const group = resolveGroupScope(rawArgs).label ?? ""
  const context = resolveContextId(rawArgs)
  const run = await must("register", { macro: name, total: steps.length, group, ...(tab === undefined ? {} : { tab }), ...(context ? { context } : {}) }) as Row
  const runId = run.runId
  if (!jsonMode) console.error(`macro run ${runId}: '${name}', ${steps.length} steps`)

  // Between steps the gate asks the daemon; this timer keeps the run alive while a long step is in flight.
  const beat = setInterval(() => { void daemon("poll", { runId }).catch(() => {}) }, HEARTBEAT_MS)
  const started = Date.now()
  // Ctrl-C or a kill ends the step in flight, waits for its process to exit, then reports the run stopped,
  // so a run never shows as lost and no step keeps acting on the page after the run ended.
  const abort = new AbortController()
  let signalExit = 0
  const interrupted = (code: number) => () => {
    if (abort.signal.aborted) process.exit(code)
    signalExit = code
    abort.abort()
  }
  const onInt = interrupted(130)
  const onTerm = interrupted(143)
  process.once("SIGINT", onInt)
  process.once("SIGTERM", onTerm)
  const finishStopped = async (): Promise<void> => { await daemon("finish", { runId, state: "stopped" }).catch(() => {}) }
  try {
    const out = await executeSteps(steps, prefix, {
      keepGoing, full: p.flags.has("--full"), jsonMode, signal: abort.signal,
      gate: async () => {
        for (;;) {
          if (abort.signal.aborted) return "stop"
          const { wanted } = await must("poll", { runId }) as { wanted: "run" | "pause" | "stop" }
          if (wanted === "stop" || abort.signal.aborted) return "stop"
          if (wanted === "run") return "go"
          await sleep(POLL_MS)
        }
      },
      onStep: (i) => { void daemon("progress", { runId, step: i + 1, total: steps.length }).catch(() => {}) },
    })
    const secs = ((Date.now() - started) / 1000).toFixed(1)
    const ok = out.results.filter(r => r.code === 0).length
    if (out.interruptedAt !== undefined || (abort.signal.aborted && out.stoppedBefore !== undefined)) {
      await finishStopped()
      const at = out.interruptedAt ?? out.stoppedBefore!
      if (jsonMode) console.log(JSON.stringify({ success: false, data: { runId, macro: name, stopped: true, interrupted: true, completed: ok, total: steps.length, steps: out.results } }, null, 2))
      else console.log(`macro '${name}': interrupted ${out.interruptedAt !== undefined ? "during" : "before"} step ${at + 1} of ${steps.length} (${ok} ok, ${secs} s)`)
      return signalExit || 130
    }
    if (out.stoppedBefore !== undefined) {
      await finishStopped()
      if (jsonMode) console.log(JSON.stringify({ success: false, data: { runId, macro: name, stopped: true, completed: ok, total: steps.length, steps: out.results } }, null, 2))
      else console.log(`macro '${name}': stopped by request before step ${out.stoppedBefore + 1} of ${steps.length} (${ok} ok, ${secs} s)`)
      return 2
    }
    if (out.failed) {
      const why = failureReason(out.failed.stdout, out.failed.stderr)
      await daemon("finish", { runId, state: "failed", failedLine: out.failed.line, error: why })
      if (jsonMode) console.log(JSON.stringify({ success: false, data: { runId, macro: name, completed: ok, total: steps.length, failedLine: out.failed.line, steps: out.results } }, null, 2))
      else console.log(`macro '${name}': ${ok}/${steps.length} steps ok; ${keepGoing ? "first failure" : "stopped"} at line ${out.failed.line} (${out.failed.command}): ${why} (${secs} s)`)
      return out.failed.code || 1
    }
    // A stop asked for during the last step has nothing left to cancel: every step ran, so the run is done.
    await daemon("finish", { runId, state: "done" })
    if (jsonMode) console.log(JSON.stringify({ success: true, data: { runId, macro: name, completed: ok, total: steps.length, steps: out.results } }, null, 2))
    else console.log(`macro '${name}': ${ok}/${steps.length} steps ok (${secs} s)`)
    return 0
  } catch (err) {
    await daemon("finish", { runId, state: "failed", error: (err as Error).message }).catch(() => {})
    throw err
  } finally {
    clearInterval(beat)
    process.off("SIGINT", onInt)
    process.off("SIGTERM", onTerm)
  }
}

export async function runMacroCommand(filtered: string[], rawArgs: string[], opts: { jsonMode: boolean }): Promise<number> {
  const p = parseArgs(filtered)
  const out = (value: unknown, text: string): void => console.log(opts.jsonMode ? JSON.stringify({ success: true, data: value }, null, 2) : text)
  const name = p.positional[0]
  switch (p.sub) {
    case "save": {
      const { message, warnings } = saveMacro(name, p.positional[1], p.flags.has("--force"))
      out(warnings.length ? { name, warnings } : { name }, message)
      return 0
    }
    case "list": {
      out(listMacros(), renderList())
      return 0
    }
    case "show": {
      const text = readMacro(assertMacroName(name))
      out({ name, text }, text.trimEnd())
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
    case "run": return runMacro(filtered, rawArgs, opts.jsonMode, p)
    case "pause": case "resume": case "stop": {
      const row = await must("control", { action: p.sub, runId: name }) as Row
      out(row, describeRun(row))
      return 0
    }
    case "status": {
      const data = await must("status", name ? { runId: name } : {}) as Row | Row[]
      const rows = Array.isArray(data) ? data : [data]
      out(data, rows.length ? rows.map(describeRun).join("\n") : "no macro runs")
      return 0
    }
    default:
      throw new Error(`unknown macro subcommand '${p.sub ?? ""}'. Try: save, list, show, run, pause, resume, stop, status, rename, rm.`)
  }
}

/** Subcommands that talk to the daemon; the rest only read and write macro files. */
export const MACRO_DAEMON_SUBCOMMANDS = new Set(["run", "pause", "resume", "stop", "status"])

