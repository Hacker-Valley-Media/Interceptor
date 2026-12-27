/**
 * cli/macro/ask.ts: a question a run has for the person.
 *
 * It is asked in the pill when the pill can show it, else in the terminal the run was started in, else nobody
 * can answer it here. There is no command that answers: a click in the pill writes the answer to the control file.
 */
import type { Activity, ActivityState, Order } from "./activity"
import type { Spot } from "./sealed-records"

export type Picture = { picture?: string; caption: string; shot?: Spot }
export type Question = {
  kind: "inputs" | "start" | "step" | "repair" | "judge"
  line: string
  detail?: string
  /** The words on the main button. */
  yes: string
  fields?: Array<{ id: string; label: string; value: string }>
  was?: Picture
  now?: Picture
}
/** `nobody`: no pill and no terminal. `late`: nobody answered in time. */
export type Answer = { answer: "yes" | "once" | "update" | "right" | "wrong" | "stop" | "nobody" | "late"; values?: Record<string, string> }

const ALLOWED: Record<Question["kind"], ReadonlyArray<Answer["answer"]>> = {
  inputs: ["yes", "stop"], start: ["yes", "stop"], step: ["yes", "stop"], repair: ["once", "update", "stop"], judge: ["right", "wrong", "stop"],
}
export const ANSWER_LIMIT_MS = 10 * 60_000
/** How long the pill may be silent before the question goes somewhere else. */
const SILENT_MS = 12_000

/** The person is at this terminal: what is typed here is theirs. */
export const atTerminal = (): boolean => !!process.stdin.isTTY && !!process.stderr.isTTY && process.env.INTERCEPTOR_MCP !== "1"

export type AskContext = {
  activity: Activity<ActivityState>
  /** Resolves when the run is told to stop. */
  stopped: Promise<void>
  /** The next answer orders go here while a question waits. */
  listen: (take: ((order: Extract<Order, { do: "answer" }>) => void) | undefined) => void
  /** False: the pill is not to be used (a test, or a job with nobody at the Mac). */
  pill: boolean
  terminal?: boolean
  limitMs?: number
}

let count = 0

export async function ask(q: Question, ctx: AskContext): Promise<Answer> {
  // The helper app remembers which questions were answered, so an id is never used twice, by any run.
  const id = `${ctx.activity.state.id}-q${++count}`
  const until = Date.now() + (ctx.limitMs ?? ANSWER_LIMIT_MS)
  const stop = ctx.stopped.then((): Answer => ({ answer: "stop" }))
  try {
    if (ctx.pill) {
      const answered = new Promise<Answer>(resolve => ctx.listen(order => {
        if (order.ask !== id || !ALLOWED[q.kind].includes(order.answer as Answer["answer"])) return
        const values = Object.fromEntries((q.fields ?? []).map(f => [f.id, typeof order.values?.[f.id] === "string" ? order.values[f.id] : f.value]))
        resolve({ answer: order.answer as Answer["answer"], ...(q.fields ? { values } : {}) })
      }))
      ctx.activity.set({ ask: { id, ...q } })
      const early = await Promise.race([ctx.activity.send().then(() => undefined), answered, stop])
      if (early) return early
      // The state is sent again every two seconds, so a pill that comes back shows the question, and one that went is noticed.
      for (let seen = ctx.activity.shown ? Date.now() : 0; ctx.activity.shown || Date.now() - seen < SILENT_MS;) {
        if (ctx.activity.shown) seen = Date.now()
        if (Date.now() >= until) return { answer: "late" }
        const got = await Promise.race([answered, stop, Bun.sleep(250).then(() => undefined)])
        if (got) return got
      }
    }
    if (!(ctx.terminal ?? atTerminal())) return { answer: "nobody" }
    return await askHere(q, until, ctx.stopped)
  } finally {
    ctx.listen(undefined)
    ctx.activity.set({ ask: undefined })
  }
}

async function askHere(q: Question, until: number, stopped: Promise<void>): Promise<Answer> {
  const over = new AbortController()
  let why: Answer["answer"] = "late"
  const timer = setTimeout(() => over.abort(), Math.max(0, until - Date.now()))
  void stopped.then(() => { why = "stop"; over.abort() })
  // Loaded here: at the top it would cost every command a millisecond at its start.
  const { createInterface } = await import("node:readline/promises")
  const io = createInterface({ input: process.stdin, output: process.stderr })
  // Control+C in a question is a stop, as it is everywhere else in a run.
  io.on("SIGINT", () => process.kill(process.pid, "SIGINT"))
  const say = async (text: string): Promise<string> => (await io.question(text, { signal: over.signal })).trim()
  const yes = (text: string): boolean => /^y(?:es)?$/i.test(text)
  try {
    if (q.detail) process.stderr.write(`${q.detail}\n`)
    switch (q.kind) {
      case "inputs": {
        process.stderr.write(`${q.line}\n`)
        const values: Record<string, string> = {}
        for (const f of q.fields ?? []) values[f.id] = (await io.question(`  ${f.label}${f.value ? ` [${f.value}]` : ""}: `, { signal: over.signal })) || f.value
        return { answer: "yes", values }
      }
      case "start": case "step": return { answer: yes(await say(`${q.line} [y/N] `)) ? "yes" : "stop" }
      case "judge": return { answer: yes(await say(`${q.line} [y/N] `)) ? "right" : "wrong" }
      case "repair": {
        const choice = (await say(`${q.line}\n  o  use it once\n  u  use it and update the macro\n  s  stop\n[o/u/S] `)).toLowerCase()
        return { answer: choice === "o" ? "once" : choice === "u" ? "update" : "stop" }
      }
    }
  } catch { return { answer: over.signal.aborted ? why : "stop" } } finally { clearTimeout(timer); io.close() }
}
