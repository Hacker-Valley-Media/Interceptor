/**
 * daemon/macro-runs.ts — the registry of macro runs.
 *
 * A run executes in a `interceptor macro run` process (cli/commands/macro.ts);
 * the daemon only keeps its row, so other terminals see and steer the same run.
 * Control is cooperative: the run process reads the wanted state between steps.
 */

export type MacroRunState = "running" | "paused" | "stopping" | "done" | "finished" | "failed" | "stopped" | "lost"
export type MacroRunControl = "pause" | "resume" | "stop"

export type MacroRun = {
  runId: string
  macro: string
  step: number
  total: number
  state: MacroRunState
  startedAt: number
  updatedAt: number
  /** The tab group the run's steps act in, also when pinned to a tab: its steps can still move the group's auto-target. Empty is the default group. */
  group?: string
  /** The tab id a run pinned with --tab; two runs never pin one tab. */
  tab?: number
  /** The browser context the run acts in. Group labels and tab ids are only unique within one context. */
  context?: string
  /** Line of the macro's file the run stopped at, when a step failed. */
  failedLine?: number
  error?: string
  /** The words of the step the run is on, and the question it has for the person. */
  label?: string
  waiting?: string
  /** Another run has its tab group now. A step it had started before it went silent may still send something. */
  replaced?: true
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

  /**
   * Two runs in one group share its auto-target tab: after one run's opening `tab new`, the other's later
   * steps would act in that tab. So a second active run in a group is refused until the first ends. A run
   * pinned to a tab reserves its group too, and a tab pinned by one run cannot be pinned by another.
   */
  register(input: { macro: string; total: number; group?: string; tab?: number; context?: string }): MacroRun {
    const clash = (r: MacroRun): boolean =>
      // One that names no browser may be in any, also in the one the other names.
      (!r.context || !input.context || r.context === input.context) &&
      ((input.group !== undefined && r.group === input.group) || (input.tab !== undefined && r.tab === input.tab))
    const busy = [...this.runs.values()].find(r => clash(r) && isActiveRunState(r.state) && !this.silent(r))
    if (busy) {
      throw new Error(`macro run ${busy.runId} ('${busy.macro}') is already running in this tab group, and two runs would share one target tab. Wait for it, stop it (interceptor macro stop ${busy.runId}), or give this run its own --group <label>.`)
    }
    // A silent run in this group that is taken over must not resume beside the new one: its next poll is told to stop.
    for (const r of this.runs.values()) {
      if (clash(r) && isActiveRunState(r.state) && this.silent(r)) { r.state = "stopping"; r.replaced = true }
    }
    const runId = this.newId()
    if (this.runs.has(runId)) throw new Error(`run ${runId} is already registered`)
    const t = this.now()
    const run: MacroRun = { runId, macro: input.macro, step: 0, total: input.total, state: "running", startedAt: t, updatedAt: t, ...(input.group === undefined ? {} : { group: input.group }), ...(input.tab === undefined ? {} : { tab: input.tab }), ...(input.context ? { context: input.context } : {}) }
    this.runs.set(runId, run)
    this.trim()
    return { ...run }
  }

  /** Records progress. A run that was asked to pause or stop keeps that state, and a finished run keeps its end: progress never overwrites either. */
  progress(runId: string, step: number, total?: number, now: { label?: string; waiting?: string } = {}): MacroRun {
    const run = this.require(runId)
    if (!isActiveRunState(run.state)) return { ...run }
    run.step = step
    if (total !== undefined) run.total = total
    if (now.label !== undefined) { run.label = now.label; run.waiting = now.waiting }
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

  /** `finished`: every step ran, but the macro's finish check did not hold. */
  finish(runId: string, state: "done" | "finished" | "failed" | "stopped", detail: { failedLine?: number; error?: string } = {}): MacroRun {
    const run = this.require(runId)
    // The first report of an end wins: a later one (a late `finish` after a signal) never rewrites a finished run.
    if (!isActiveRunState(run.state)) return { ...run }
    run.state = state
    run.failedLine = detail.failedLine
    run.error = detail.error
    run.waiting = undefined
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
