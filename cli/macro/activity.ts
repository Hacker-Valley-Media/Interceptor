/**
 * cli/macro/activity.ts: a recording or a run while it is going on.
 *
 *   ~/.interceptor/active/<id>.json      its whole state now
 *   ~/.interceptor/active/<id>.control   what it was told to do, one JSON line per order
 *
 * State goes one way, whole: the process sends all of it to the helper app on every change and every two
 * seconds, so a lost message is repaired by the next. Orders come the other way through the control file,
 * which the process reads by itself every 100 ms, so Stop works with the daemon or the helper app gone.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bridgeSocketPathForDetection } from "../../shared/bridge-paths"
import { bridgePreflightFailure } from "../commands/macos"
import { sendCommand } from "../transport"
import { dataDir } from "./sealed-records"

export type ActivityState = { id: string; kind: "recording" | "run"; phase: string; line: string; heard?: Heard[]; [key: string]: unknown }
/** What a command may write. An answer is written only by the helper app, after a click. */
export type Command = "pause" | "resume" | "stop" | "discard"
export type Order = { do: Command } | { do: "answer"; ask: string; answer: string; values?: Record<string, string> }
export type Entry = { id: string; kind: string; pid: number; phase: string; line: string; heard?: Heard[]; [key: string]: unknown }
/** What listens for a recording, or films one or a run. It is in the state file so that it can be ended when that process cannot do it any more. */
export type Heard = { sid: string; kind: "browser" | "mac" | "video"; tab?: number; context?: string }

const POLL_MS = 100
const BEAT_MS = 2000
const HELPER_MS = 3000
const ID = /^[A-Za-z0-9-]{1,64}$/

const folder = (): string => join(dataDir(), "active")
const pathOf = (id: string, ext: "json" | "json.tmp" | "control"): string => {
  if (!ID.test(id)) throw new Error(`'${id.slice(0, 40)}' is not the id of a recording or a run`)
  return join(folder(), `${id}.${ext}`)
}

/** When a process started, in one spelling whatever the language settings are. It tells it from a later one with its number. */
function startedAt(pid: number): string {
  if (process.platform === "win32") return ""
  try { return Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }).stdout.toString().trim() } catch { return "" }
}

function alive(entry: { pid?: unknown; born?: unknown }): boolean {
  if (!Number.isInteger(entry.pid) || (entry.pid as number) <= 1) return false
  try { process.kill(entry.pid as number, 0) } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EPERM") return false }
  return !entry.born || startedAt(entry.pid as number) === entry.born
}

// ---- for the commands ------------------------------------------------------

/** What is going on now. `gone` gets each one of that kind whose process ended without a last word, and its files are removed; without it they stay for the next that asks. */
export function active(kind?: "recording" | "run", gone?: (entry: Entry) => void): Entry[] {
  if (!existsSync(folder())) return []
  const out: Entry[] = []
  for (const file of readdirSync(folder())) {
    const id = file.replace(/\.(json|control)$/, "")
    if (id === file || !ID.test(id)) continue
    let entry: Entry | undefined
    try { entry = JSON.parse(readFileSync(pathOf(id, "json"), "utf8")) as Entry } catch {}
    // A control file is made just before its state file: alone, it is a start that has not finished, or an old one.
    if (!entry && Date.now() - (statSync(join(folder(), file), { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60_000) continue
    if (entry && alive(entry)) { if (file.endsWith(".json") && (!kind || entry.kind === kind)) out.push(entry); continue }
    if (!gone || (kind && entry && entry.kind !== kind)) continue
    // Killed while it wrote its state, a process leaves the half-written one too.
    for (const ext of ["json", "json.tmp", "control"] as const) rmSync(pathOf(id, ext), { force: true })
    if (entry) gone(entry)
  }
  return out
}

/** Tells a recording or a run what to do. False when there is none with that id. */
export function order(id: string, command: Command): boolean {
  if (!["pause", "resume", "stop", "discard"].includes(command)) throw new Error(`'${String(command).slice(0, 40)}' is not an order`)
  if (!active().some(e => e.id === id)) return false
  appendFileSync(pathOf(id, "control"), `${JSON.stringify({ do: command })}\n`, { mode: 0o600 })
  return true
}

// ---- the helper app --------------------------------------------------------

/**
 * Whether there is a helper app to talk to. A process with a runtime folder of its own (a test, a second daemon)
 * would reach the person's helper app through it, so there it must be named.
 */
export function helperHere(env: Record<string, string | undefined> = process.env): boolean {
  if (process.platform !== "darwin" || (env.INTERCEPTOR_TEMP && !env.INTERCEPTOR_BRIDGE_RUNTIME_DIR)) return false
  return bridgePreflightFailure() === null && existsSync(bridgeSocketPathForDetection(env))
}

/** One `macos_macro` message. Undefined when there is no helper app, or it did not answer or does not know it. */
export async function helper<T = Record<string, unknown>>(sub: string, body: Record<string, unknown> = {}, limitMs = HELPER_MS): Promise<T | undefined> {
  if (!helperHere()) return undefined
  const sent = sendCommand({ ...body, type: "macos_macro", sub }, undefined, undefined, true).then(r => r.result.success ? r.result.data as T : undefined, () => undefined)
  // Cleared, or a finished run would stay for as long as this waits.
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), limitMs) })
  return Promise.race([sent, late]).finally(() => clearTimeout(timer))
}

// ---- for the process itself ------------------------------------------------

export class Activity<S extends ActivityState = ActivityState> {
  private born = startedAt(process.pid)
  private read = 0
  private timers: Array<ReturnType<typeof setInterval>> = []
  private sending: Promise<void> | undefined
  private again = false
  /** Whether the pill shows the state that was sent last. Undefined before the first answer and when none came. */
  shown: boolean | undefined

  private constructor(private now: S, private onOrder: (order: Order) => void) {}

  static start<S extends ActivityState>(state: S, onOrder: (order: Order) => void): Activity<S> {
    mkdirSync(folder(), { recursive: true, mode: 0o700 })
    writeFileSync(pathOf(state.id, "control"), "", { mode: 0o600, flag: "wx" })
    const it = new Activity(state, onOrder)
    it.save()
    it.timers = [setInterval(() => it.takeOrders(), POLL_MS), setInterval(() => { if (!it.sending) void it.send() }, BEAT_MS)]
    void it.send()
    return it
  }

  get state(): Readonly<S> { return this.now }

  /** Changes the state and tells the helper app. A key set to undefined is taken out. */
  set(change: Partial<S>): void {
    this.now = { ...this.now, ...change }
    this.save()
    void this.send()
  }

  private message(): Record<string, unknown> {
    return { ...this.now, pid: process.pid, control: pathOf(this.now.id, "control") }
  }

  private save(): void {
    const path = pathOf(this.now.id, "json")
    writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...this.message(), born: this.born })}\n`, { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  }

  /** One message at a time; a change made meanwhile is sent after it, once. Resolves when what is current now was sent. */
  send(): Promise<void> {
    if (this.sending) { this.again = true; return this.sending }
    return this.sending = (async () => {
      do {
        this.again = false
        this.shown = (await helper<{ shown?: boolean }>("show", this.message()))?.shown
      } while (this.again)
    })().finally(() => { this.sending = undefined })
  }

  private takeOrders(): void {
    let fresh = ""
    try {
      const path = pathOf(this.now.id, "control")
      const size = statSync(path).size
      if (size <= this.read) return
      const bytes = Buffer.alloc(size - this.read)
      const fd = openSync(path, "r")
      try { readSync(fd, bytes, 0, bytes.length, this.read) } finally { closeSync(fd) }
      // A line still being written is read whole the next time.
      const end = bytes.lastIndexOf(0x0a) + 1
      fresh = bytes.toString("utf8", 0, end)
      this.read += end
    } catch { return }
    for (const line of fresh.split("\n").filter(Boolean)) {
      try {
        const order = JSON.parse(line) as Order
        if (typeof order?.do === "string") this.onOrder(order)
      } catch {}
    }
  }

  /** The last state, said once more to the helper app, and nothing left behind. */
  async end(change: Partial<S>): Promise<void> {
    this.timers.forEach(clearInterval)
    this.now = { ...this.now, ...change }
    await this.send()
    for (const ext of ["json", "control"] as const) rmSync(pathOf(this.now.id, ext), { force: true })
  }
}
