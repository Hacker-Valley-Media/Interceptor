/**
 * daemon/macro-ops.ts — macro requests the daemon answers.
 *
 * Two callers share one table: the CLI over the local socket (run bookkeeping:
 * register, progress, poll, finish) and the browser extension over its
 * WebSocket (list, save, rename, delete, run, control, status). The extension
 * gets the second set only: it can start and steer runs but never write
 * another process's progress.
 */
import { countRunSteps, deleteMacro, listMacros, macroNameError, readMacro, recordedPageLoads, recordedPageWarning, recordedRefError, renameMacro } from "../shared/macros"
import { MacroRuns, type MacroRun } from "./macro-runs"

export const EXTENSION_MACRO_OPS = ["list", "save", "rename", "delete", "run", "control", "status"] as const
export const CLI_MACRO_OPS = [...EXTENSION_MACRO_OPS, "register", "progress", "poll", "finish"] as const
export type MacroOp = (typeof CLI_MACRO_OPS)[number]

export type MacroReply = { success: true; data: unknown } | { success: false; error: string }

export type CliProcess = { exited: Promise<{ code: number; stderr: string }> }
export type MacroDeps = {
  runs: MacroRuns
  /** Starts `interceptor <args>` with extra environment. The daemon owns locating the CLI binary. */
  spawnCli: (args: string[], env: Record<string, string>) => CliProcess
  /** False when the daemon cannot find the CLI, so a run is refused instead of registered and then failed. */
  cliAvailable: () => boolean
}

type Args = Record<string, unknown>
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

export const CLI_MISSING = "interceptor CLI not found next to the daemon or in the installer's location"
export const MACRO_RUN_ID_ENV = "INTERCEPTOR_MACRO_RUN_ID"

function startRun(args: Args, deps: MacroDeps): MacroRun {
  const name = str(args.name)
  const nameErr = macroNameError(name)
  if (nameErr) throw new Error(nameErr)
  const text = readMacro(name!)
  const refError = recordedRefError(name!, text)
  if (refError) throw new Error(refError)
  const argv = ["macro", "run", name!]
  const url = str(args.url)
  if (url) {
    let parsed: URL
    try { parsed = new URL(url) } catch { throw new Error("url is not a valid URL") }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("url must be http or https")
  }
  const hasTab = args.tabId !== undefined
  if (hasTab && !(Number.isSafeInteger(args.tabId) && (args.tabId as number) > 0)) throw new Error("tabId must be a positive integer")
  if (url && hasTab) throw new Error("pass either url or tabId, not both")
  if (url) argv.push("--url", url)
  else if (hasTab) argv.push("--here")
  if (args.keepGoing === true) argv.push("--keep-going")
  const context = str(args.contextId)
  if (context) {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(context)) throw new Error("contextId has characters that are not allowed")
    argv.push("--context", context)
  }
  // The tab id (Run here) and the --any-tab that lets it act outside an agent
  // tab group exist only on this one spawned run; nothing is stored for later.
  if (hasTab) argv.push("--tab", String(args.tabId), "--any-tab")

  // --url and Run here leave later page loads on the recorded page; the person starting the run is told.
  const warnings = url || hasTab ? recordedPageLoads(text).map(recordedPageWarning) : []
  if (!deps.cliAvailable()) throw new Error(CLI_MISSING)
  const run = deps.runs.register({ macro: name!, total: countRunSteps(text, hasTab), source: "extension", warnings })
  const child = deps.spawnCli(argv, { [MACRO_RUN_ID_ENV]: run.runId })
  void child.exited.then(({ code, stderr }) => {
    const row = deps.runs.get(run.runId)
    if (row && row.state !== "done" && row.state !== "failed" && row.state !== "stopped") {
      const detail = stderr.trim().split("\n").filter(Boolean).pop()
      deps.runs.finish(run.runId, "failed", { error: detail ?? `run process exited with code ${code}` })
    }
  })
  return run
}

export async function handleMacroOp(op: string, args: Args, deps: MacroDeps, allowed: readonly string[]): Promise<MacroReply> {
  try {
    if (!allowed.includes(op)) return { success: false, error: `macro request '${op.slice(0, 40)}' is not allowed here` }
    switch (op as MacroOp) {
      case "list": return { success: true, data: listMacros() }
      case "save": {
        const name = str(args.name)
        const err = macroNameError(name)
        if (err) throw new Error(err)
        const argv = ["macro", "save", name!]
        const sid = str(args.sid)
        if (sid) {
          if (!/^[A-Za-z0-9._-]{1,128}$/.test(sid)) throw new Error("sid has characters that are not allowed")
          argv.push(sid)
        }
        if (args.force === true) argv.push("--force")
        const { code, stderr } = await deps.spawnCli(argv, {}).exited
        if (code !== 0) throw new Error(stderr.trim().split("\n").filter(Boolean).pop() ?? `save failed (exit ${code})`)
        return { success: true, data: { name } }
      }
      case "rename": {
        const from = str(args.from), to = str(args.to)
        renameMacro(from ?? "", to ?? "")
        return { success: true, data: { name: to } }
      }
      case "delete": {
        deleteMacro(str(args.name) ?? "")
        return { success: true, data: { name: args.name } }
      }
      case "run": return { success: true, data: startRun(args, deps) }
      case "control": {
        const action = args.action
        if (action !== "pause" && action !== "resume" && action !== "stop") throw new Error("action must be pause, resume or stop")
        return { success: true, data: deps.runs.control(action, str(args.runId)) }
      }
      case "status": {
        const runId = str(args.runId)
        if (runId) {
          const run = deps.runs.get(runId)
          if (!run) throw new Error(`no macro run '${runId}'`)
          return { success: true, data: run }
        }
        return { success: true, data: deps.runs.list() }
      }
      case "register": {
        const macro = str(args.macro)
        const total = args.total
        const err = macroNameError(macro)
        if (err) throw new Error(err)
        if (!Number.isSafeInteger(total) || (total as number) < 0) throw new Error("total must be a non-negative integer")
        const runId = str(args.runId)
        // A run the extension asked for is already registered under this id; the process only confirms it.
        const existing = runId ? deps.runs.get(runId) : undefined
        if (existing) return { success: true, data: deps.runs.progress(existing.runId, existing.step, total as number) }
        return { success: true, data: deps.runs.register({ macro: macro!, total: total as number, source: "cli", runId }) }
      }
      case "progress": {
        const step = args.step
        if (!Number.isSafeInteger(step) || (step as number) < 0) throw new Error("step must be a non-negative integer")
        const total = Number.isSafeInteger(args.total) && (args.total as number) >= 0 ? (args.total as number) : undefined
        return { success: true, data: deps.runs.progress(str(args.runId) ?? "", step as number, total) }
      }
      case "poll": return { success: true, data: deps.runs.poll(str(args.runId) ?? "") }
      case "finish": {
        const state = args.state
        if (state !== "done" && state !== "failed" && state !== "stopped") throw new Error("state must be done, failed or stopped")
        const line = args.failedLine
        return { success: true, data: deps.runs.finish(str(args.runId) ?? "", state, {
          failedLine: Number.isSafeInteger(line) ? (line as number) : undefined,
          error: str(args.error)?.slice(0, 500),
        }) }
      }
    }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}
