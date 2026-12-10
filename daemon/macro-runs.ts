/**
 * daemon/macro-runs.ts — the registry of macro runs.
 *
 * A run executes in a `interceptor macro run` process (cli/commands/macro.ts);
 * the daemon only keeps its row, so the CLI and the extension popup see and
 * steer the same run. Control is cooperative: the run process reads the wanted
 * state between steps, so the step in flight always finishes.
 */

export type MacroRunState = "running" | "paused" | "stopping" | "done" | "failed" | "stopped" | "lost"
export type MacroRunControl = "pause" | "resume" | "stop"

export type MacroRun = {
  runId: string
  macro: string
  step: number
  total: number
  state: MacroRunState
  startedAt: number
  updatedAt: number
  /** Line of the macro's file the run stopped at, when a step failed. */
  failedLine?: number
  error?: string
  source: "cli" | "extension"
  /** Later steps that still load a recorded page under --url or Run here; shown to the person who started the run. */
  warnings?: string[]
}

const ACTIVE: ReadonlySet<MacroRunState> = new Set(["running", "paused", "stopping"])
const KEEP_FINISHED = 20
// The run process polls every few seconds. Silence this long shows the run as lost, but it may only
// have been asleep, so it keeps its stored state and can still be paused or stopped.
export const MACRO_RUN_STALE_MS = 30_000

export const isActiveRunState = (s: MacroRunState): boolean => ACTIVE.has(s)

export class MacroRuns {
  private runs = new Map<string, MacroRun>()
  constructor(private now: () => number = Date.now, private newId: () => string = () => crypto.randomUUID().slice(0, 8)) {}

  register(input: { macro: string; total: number; source: MacroRun["source"]; runId?: string; warnings?: string[] }): MacroRun {
    const runId = input.runId ?? this.newId()
    if (this.runs.has(runId)) throw new Error(`run ${runId} is already registered`)
    const t = this.now()
    const run: MacroRun = { runId, macro: input.macro, step: 0, total: input.total, state: "running", startedAt: t, updatedAt: t, source: input.source, ...(input.warnings?.length ? { warnings: input.warnings } : {}) }
    this.runs.set(runId, run)
    this.trim()
    return { ...run }
  }

  /** Records progress. A run that was asked to pause or stop keeps that state: progress never overwrites the person's control. */
  progress(runId: string, step: number, total?: number): MacroRun {
    const run = this.require(runId)
    run.step = step
    if (total !== undefined) run.total = total
    run.updatedAt = this.now()
    return { ...run }
  }

  /**
   * What the run process should do next; also counts as its heartbeat. Only a running run is told to go on:
   * a finished row (the CLI reported its end while a step was still in flight) answers stop.
   */
  poll(runId: string): { wanted: "run" | "pause" | "stop"; run: MacroRun } {
    const run = this.require(runId)
    if (isActiveRunState(run.state)) run.updatedAt = this.now()
    const wanted = run.state === "running" ? "run" : run.state === "paused" ? "pause" : "stop"
    return { wanted, run: { ...run } }
  }

  control(action: MacroRunControl, runId?: string): MacroRun {
    const run = this.pick(runId)
    if (!isActiveRunState(run.state)) throw new Error(`run ${run.runId} already ${run.state}`)
    if (action === "pause") {
      if (run.state === "stopping") throw new Error(`run ${run.runId} is stopping`)
      run.state = "paused"
    } else if (action === "resume") {
      if (run.state === "stopping") throw new Error(`run ${run.runId} is stopping`)
      run.state = "running"
    } else {
      run.state = "stopping"
    }
    run.updatedAt = this.now()
    return { ...run }
  }

  finish(runId: string, state: "done" | "failed" | "stopped", detail: { failedLine?: number; error?: string } = {}): MacroRun {
    const run = this.require(runId)
    run.state = state
    run.failedLine = detail.failedLine
    run.error = detail.error
    run.updatedAt = this.now()
    return { ...run }
  }

  get(runId: string): MacroRun | undefined {
    const run = this.runs.get(runId)
    return run && this.view(run)
  }

  list(): MacroRun[] {
    return [...this.runs.values()].map(r => this.view(r)).sort((a, b) => b.startedAt - a.startedAt)
  }

  private silent(run: MacroRun): boolean {
    return isActiveRunState(run.state) && this.now() - run.updatedAt > MACRO_RUN_STALE_MS
  }

  /**
   * "lost" is only what a reader is shown. The stored state stays, because a
   * process that slept through the gap (a closed laptop) is alive and polls
   * again; overwriting it would leave a running run that cannot be paused or stopped.
   */
  private view(run: MacroRun): MacroRun {
    return { ...run, state: this.silent(run) ? "lost" : run.state }
  }

  private require(runId: string): MacroRun {
    const run = this.runs.get(runId)
    if (!run) throw new Error(`no macro run '${runId}'`)
    return run
  }

  /** An explicit id, or the only active run. */
  private pick(runId?: string): MacroRun {
    if (runId) return this.require(runId)
    const active = [...this.runs.values()].filter(r => isActiveRunState(r.state) && !this.silent(r))
    if (active.length === 0) throw new Error("no macro run is active")
    if (active.length > 1) throw new Error(`${active.length} macro runs are active (${active.map(r => r.runId).join(", ")}); name one`)
    return active[0]
  }

  private trim(): void {
    const finished = [...this.runs.values()].filter(r => !isActiveRunState(r.state)).sort((a, b) => a.updatedAt - b.updatedAt)
    for (const r of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) this.runs.delete(r.runId)
  }
}
