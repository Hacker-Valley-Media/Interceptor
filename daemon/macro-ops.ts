/**
 * daemon/macro-ops.ts — macro run requests the daemon answers over its local
 * socket: the `interceptor macro run` process registers its run, reports
 * progress, polls for pause and stop, and reports its end; `macro pause`,
 * `resume`, `stop` and `status` steer and read the same rows.
 */
import { macroNameError } from "../shared/macros"
import { MacroRuns } from "./macro-runs"

export const CLI_MACRO_OPS = ["register", "progress", "poll", "finish", "control", "status"] as const
export type MacroOp = (typeof CLI_MACRO_OPS)[number]

export type MacroReply = { success: true; data: unknown } | { success: false; error: string }
export type MacroDeps = { runs: MacroRuns }

type Args = Record<string, unknown>
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

export async function handleMacroOp(op: string, args: Args, deps: MacroDeps, allowed: readonly string[] = CLI_MACRO_OPS): Promise<MacroReply> {
  try {
    if (!allowed.includes(op)) return { success: false, error: `macro request '${op.slice(0, 40)}' is not allowed here` }
    switch (op as MacroOp) {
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
        const group = typeof args.group === "string" && args.group.length <= 64 ? args.group : undefined
        const tab = Number.isSafeInteger(args.tab) && (args.tab as number) >= 0 ? (args.tab as number) : undefined
        return { success: true, data: deps.runs.register({ macro: macro!, total: total as number, group, tab, context: typeof args.context === "string" && args.context ? args.context : undefined }) }
      }
      case "progress": {
        const step = args.step
        if (!Number.isSafeInteger(step) || (step as number) < 0) throw new Error("step must be a non-negative integer")
        const total = Number.isSafeInteger(args.total) && (args.total as number) >= 0 ? (args.total as number) : undefined
        return { success: true, data: deps.runs.progress(str(args.runId) ?? "", step as number, total, { label: str(args.label)?.slice(0, 200), waiting: str(args.waiting)?.slice(0, 300) }) }
      }
      case "poll": return { success: true, data: deps.runs.poll(str(args.runId) ?? "") }
      case "finish": {
        const state = args.state
        if (state !== "done" && state !== "finished" && state !== "failed" && state !== "stopped") throw new Error("state must be done, finished, failed or stopped")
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
