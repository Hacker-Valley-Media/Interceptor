/**
 * cli/macro/run.ts: interceptor macro run
 *
 * One process owns a run from start to end. It reads what it is told from two places, the control file and the
 * daemon's run list, and decides by itself: a stop from either is final, a second stop ends the step in flight too,
 * and between a pause and a resume the last line of the control file counts. It then tells the daemon what it did.
 */
import { maskSecrets } from "../../shared/mask"
import { quoteArg } from "../../shared/plan-words"
import { macroPlanError, parseMacroHeader, readMacro, recordedPageLoads, recordedPageWarning, assertMacroName, writeMacro } from "../../shared/macros"
import { applyStart, daemon, failureReason, liveRuns, must } from "../commands/macro"
import { executeSteps, globalFlags, type Step, type StepResult } from "../commands/run"
import { checkPage, checkApp } from "../commands/verify"
import { parseContextFlag, parseGroupColorFlag, parseTabFlag, resolveContextId, resolveGroupScope } from "../parse"
import { setGlobalGroup } from "../transport"
import { Activity, helper, helperHere, type ActivityState, type Order } from "./activity"
import { ask, ANSWER_LIMIT_MS, atTerminal, type Answer, type AskContext, type Question } from "./ask"
import { sayStarted, startAlone } from "./detach"
import { levelOf, readFacts, stepPictures, writeFacts, type Facts, type RunResult } from "./facts"
import { asksFirst, commandLine, editMacro, fillInputs, inputOf, LEVELS, nameOf, readMacroFile, refusal, stepLabel, type AskRule, type Level, type MacroFile, type MacroStep } from "./macro-file"
import { ask as askPage, closeOwnTab, drawPage, pageNow, placeOf, shootApp, shootBrowserWindow, spotOf, type Scope } from "./pictures"
import { lookAgain, targetGone, targetWord } from "./repair"
import { RunFilm } from "./run-film"
import { contexts, goToItsBrowser } from "./target"
import { RecordWriter, sealLeftovers, type Picture, type Spot, type StepEntry } from "./sealed-records"

export type RunOptions = {
  url?: string; here: boolean; keepGoing: boolean; full: boolean; json: boolean; yes: boolean; detach: boolean
  set: string[]; from?: string; keep?: string; network?: boolean; rawArgs: string[]
}
type RunState = ActivityState & { macro: string; title: string; step: number; total: number }
type Ready = Step & { step: MacroStep; template: string[] }

const POLL_MS = 250
const HEARTBEAT_MS = 5000
const FINISH_CHECK_MS = 5000
/** An answer that comes this long after a step is over still belongs to it, when no other step was sent. */
const SETTLE_MS = 2000
/** Waits before a target that is not there is looked for again: the page may still be loading. Nothing was sent, so trying again is safe. */
const AGAIN_MS = [700, 1800]
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
/** "Step 3", "Steps 1 to 4", "Steps 1, 2 and 5" */
const stepsIn = (ns: number[]): string => ns.length === 1 ? `Step ${ns[0]}` : ns.at(-1)! - ns[0] === ns.length - 1 ? `Steps ${ns[0]} to ${ns.at(-1)}` : `Steps ${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`

function givenValues(set: string[], file: MacroFile): Record<string, string> {
  const out: Record<string, string> = {}
  for (const pair of set) {
    const at = pair.indexOf("=")
    const id = pair.slice(0, at)
    if (at < 1) throw new Error("--set takes <input>=<value>")
    if (!file.inputs.some(i => i.id === id)) throw new Error(`this macro has no input '${id.slice(0, 40)}'${file.inputs.length ? `; it has ${file.inputs.map(i => i.id).join(", ")}` : ""}`)
    out[id] = pair.slice(at + 1)
  }
  return out
}

/** Which agent ran the command, when its shell says so. */
export function agentHere(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.CLAUDECODE) return "Claude Code"
  return env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX ? "Codex" : undefined
}

const TYPED_SECRET = /^--(?:secret|browser-login)(?:=|$)/
const secret = (argv: string[]): boolean => argv.some(a => TYPED_SECRET.test(a)) || /^(?:textbox|input):.*\b(?:password|passcode|pin|security code|card number|cvv|cvc)\b/i.test(argv.find(a => /^(?:textbox|input):/i.test(a)) ?? "")

function stepQuestion(step: MacroStep, argv: string[], rule: AskRule, file: MacroFile, values: Record<string, string>): Question {
  const label = stepLabel(step, file.inputs, values)
  const pressed = /^it presses "(.*)"$/s.exec(rule.why)?.[1]
  // The control's own name, not only the label: the label can be an agent's words about a page.
  const line = pressed ? `Press "${pressed}"${file.app ? ` in ${file.app}` : ""}?` : /^it runs code/.test(rule.why) ? `Run ${commandLine(argv).slice(12, 132)}?` : `${label}? It asks because ${rule.why}.`
  return { kind: "step", line, yes: rule.yes }
}

export async function runMacro(nameArg: string | undefined, o: RunOptions): Promise<number> {
  if (process.env.INTERCEPTOR_IN_RUN === "1") throw new Error("macro run cannot run inside another run")
  const name = assertMacroName(nameArg)
  if (o.url !== undefined && o.here) throw new Error("pass --url or --here, not both")
  if (o.keep !== undefined && !LEVELS.includes(o.keep as Level)) throw new Error("--keep takes steps, pictures or video")
  const text = readMacro(name)
  const planError = macroPlanError(name, text)
  if (planError) throw new Error(`${planError}. Nothing was run.`)
  const file = readMacroFile(text)
  for (const s of file.steps) {
    const why = refusal(s.argv)
    if (why) throw new Error(`macro '${name}' line ${s.line}: ${why}. Nothing was run.`)
  }
  const given = givenValues(o.set, file)
  const shown = file.steps.filter(s => s.n).length
  let chosen: MacroStep[] = applyStart(file.steps, { url: o.url, here: o.here })
  if (o.from !== undefined) {
    const from = Number(o.from)
    if (!Number.isInteger(from) || from < 1 || from > shown) throw new Error(`--from takes a step from 1 to ${shown}`)
    // From the first step it is the whole macro. Later steps go on in the tab an earlier run left.
    if (from > 1) chosen = chosen.slice(chosen.findIndex(s => s.n === from))
  }
  if (!chosen.length) throw new Error(`macro '${name}' has nothing to run`)
  if (o.url !== undefined || o.here) for (const l of recordedPageLoads(text)) console.error(`warning: ${recordedPageWarning(l)}`)

  await goToItsBrowser(name, file.browser, o.rawArgs)
  if (o.detach) {
    const started = await startAlone<{ runId: string }>(o.rawArgs.filter(a => a !== "--detach"))
    console.log(o.json ? JSON.stringify({ success: true, data: started }, null, 2) : `macro run ${started.runId}: '${name}' (see: interceptor macro status)`)
    return 0
  }
  return new Run(name, text, file, chosen, given, o).go()
}

class Run {
  private readonly title: string
  private readonly level: Level
  private readonly network: boolean
  private readonly total: number
  private readonly scope: Scope
  private readonly prefix: string[]
  private readonly facts
  private values: Record<string, string> = {}
  private secrets: string[] = []
  private steps: Ready[] = []
  private runId = ""
  private activity!: Activity<RunState>
  private record?: RecordWriter
  private started = Date.now()

  private readonly abort = new AbortController()
  private readonly halt = new AbortController()
  private readonly stopped: Promise<void>
  private signalExit = 0
  private fileSays: "pause" | "resume" | undefined
  private answers: Parameters<AskContext["listen"]>[0]
  /** Why nobody could answer, for exit code 3. */
  private needs = ""
  private late = false

  /** What belongs to the step that is on now: its command, and the waits after it. */
  private now: { at: Date; /** When its own command went out, after any question. */ sent?: number; step?: Ready; label: string; commands: string[]; results: StepResult[]; before?: Picture; note?: string; /** Why it was not done, when it was not sent. */ why?: string } = this.fresh()
  /** The line that was started and has not answered yet, by its place in `steps`. */
  private going = -1
  private done: number[] = []
  private failed: number[] = []
  /** The last step that was reached, whatever came of it. */
  private reached = 0
  /** How many entries the record has. */
  private written = 0
  private lastPicture?: string
  private lastSpot?: Spot
  private redrawn = false
  private film?: RunFilm
  /** Why there is no film yet. */
  private noFilm?: string
  private at?: { url: string; tab?: number }
  /** The last step that was sent to a page, while its requests are kept. */
  private causing?: { n: number; sent: number; over: number; seen: Set<string> }
  /** The tab the last good run opened, until this run has its own. */
  private oldTab?: Facts["lastTab"]
  private tries = new Map<number, number>()
  private repair?: { line: number; from: string; to: string }
  private notes: string[] = []

  constructor(private name: string, private text: string, private file: MacroFile, private chosen: MacroStep[], private given: Record<string, string>, private o: RunOptions) {
    this.title = file.title ?? name
    this.level = (o.keep as Level | undefined) ?? levelOf(file)
    this.network = o.network ?? file.network ?? false
    this.total = file.steps.filter(s => s.n).length || chosen.length
    this.scope = { tab: parseTabFlag(o.rawArgs), context: resolveContextId(o.rawArgs), group: resolveGroupScope(o.rawArgs).label }
    // Started from the pill, or anywhere else with no session of its own: a tab group with the macro's name, so two macros can
    // run at once. An agent's run stays in its session's group, and a group that was asked for, the shared one too, is kept.
    if (this.scope.group === undefined && !o.rawArgs.includes("--shared-group") && process.env.INTERCEPTOR_GROUP === undefined) {
      this.scope.group = name.slice(0, 32)
      this.prefix = [...globalFlags(o.rawArgs), "--group", this.scope.group]
      setGlobalGroup(this.scope.group, parseGroupColorFlag(o.rawArgs))
    } else this.prefix = globalFlags(o.rawArgs)
    this.facts = readFacts(name)
    this.stopped = new Promise(resolve => this.halt.signal.addEventListener("abort", () => resolve(), { once: true }))
  }

  private get stopping(): boolean { return this.halt.signal.aborted }
  /** What was typed into a password field for this run is in no label, no record and no pill. */
  private hush(text: string): string { return this.secrets.reduce((t, s) => t.replaceAll(s, "[masked]"), text) }
  private fresh() { return { at: new Date(), label: "", commands: [], results: [] } }

  // ---- being told what to do -----------------------------------------------

  private take(order: Order): void {
    if (order.do === "answer") { this.answers?.(order); return }
    if (order.do === "stop" || order.do === "discard") {
      // The second one means now: the step in flight is ended too.
      if (this.stopping) { this.abort.abort(); return }
      this.stop()
      this.tell("stop")
    } else if (!this.stopping && (order.do === "pause" || order.do === "resume")) {
      this.fileSays = order.do
      this.activity.set({ phase: order.do === "pause" ? "paused" : "running" })
      this.tell(order.do)
    }
  }

  private stop(): void {
    this.halt.abort()
    this.activity.set({ phase: "stopping" })
  }

  private tell(action: "pause" | "resume" | "stop"): void { void daemon("control", { action, runId: this.runId }).catch(() => {}) }

  /** Before each step, and after each wait for a person. */
  private async hold(): Promise<"go" | "stop"> {
    for (;;) {
      if (this.stopping || this.abort.signal.aborted) return "stop"
      const { wanted } = await must("poll", { runId: this.runId }) as { wanted: "run" | "pause" | "stop" }
      if (this.stopping || this.abort.signal.aborted) return "stop"
      if (wanted === "stop") { this.stop(); return "stop" }
      if (wanted === "run" && this.fileSays !== "pause") {
        if (this.activity.state.phase === "paused") this.activity.set({ phase: "running" })
        return "go"
      }
      if (wanted === "pause" && this.fileSays === "resume") this.tell("resume")
      else if (this.activity.state.phase !== "paused") this.activity.set({ phase: "paused" })
      await sleep(POLL_MS)
    }
  }

  private progress(change: { step?: number; label?: string; waiting?: string }): void {
    void daemon("progress", { runId: this.runId, step: this.reached, total: this.total, ...change }).catch(() => {})
  }

  private async question(q: Question): Promise<Answer> {
    this.progress({ label: q.line, waiting: q.line })
    const a = await ask(q, {
      activity: this.activity as unknown as Activity, stopped: this.stopped, listen: take => { this.answers = take },
      pill: process.env.INTERCEPTOR_MACRO_PILL !== "0", limitMs: Number(process.env.INTERCEPTOR_MACRO_ANSWER_MS) || ANSWER_LIMIT_MS,
    })
    if (a.answer === "late") this.late = true
    if (a.answer === "stop" || a.answer === "late") this.stop()
    this.progress({ label: this.now.label })
    return a
  }

  // ---- before the first step -----------------------------------------------

  /** A macro whose own browser has no name does not say which one it is. When only another one is open, that can be signed in as somebody else. */
  private async inThisBrowser(): Promise<boolean> {
    const { recordedIn } = this.facts
    if (!recordedIn || this.file.browser || parseContextFlag(this.o.rawArgs) !== undefined) return true
    const open = await contexts()
    if (open.length !== 1 || open[0] === recordedIn) return true
    const { answer } = await this.question({ kind: "start", line: `${this.title} was recorded in another browser. Run it in this one?`, yes: "Run it here" })
    if (answer === "nobody") this.needs = `it was recorded in another browser than the one that is open now, so a person has to agree once: in the pill, or in the terminal the run is started in. To run it in this one without the question, add --context ${quoteArg(open[0])}`
    if (answer === "yes") this.remember({ recordedIn: open[0] })
    return answer === "yes"
  }

  /** The values, and the person's word when the run was asked for by voice. False: it does not start. */
  private async begin(): Promise<boolean> {
    if (!await this.inThisBrowser()) return false
    // The helper app knows whether Live is working on something that was said. No flag and no setting passes that.
    // One that does not say counts as yes: it may be busy with just that.
    const said = helperHere() ? (await helper<{ liveAnswering?: boolean }>("status"))?.liveAnswering : false
    const spoken = said !== false
    const voice = said ? "it was asked for by voice" : "the helper app did not say whether it was asked for by voice"
    const { inputs } = this.file
    this.values = { ...Object.fromEntries(inputs.map(i => [i.id, i.value])), ...this.given }
    const open = inputs.filter(i => !Object.hasOwn(this.given, i.id) && !(this.o.yes && i.value))
    if (inputs.length && (open.length || spoken)) {
      const a = await this.question({ kind: "inputs", line: `${this.title}: what's different this time?`, yes: "Run", fields: inputs.map(i => ({ id: i.id, label: i.label, value: this.values[i.id] })) })
      if (a.answer === "nobody") {
        this.needs = spoken ? `${voice}, so a person has to press Run in the pill` : `needs ${open.map(i => `a value for ${i.label}: --set ${i.id}=<value>`).join(", and ")}${open.every(i => i.value) ? "; --yes takes the saved ones" : ""}`
        return false
      }
      if (a.answer !== "yes") return false
      this.values = { ...this.values, ...a.values }
    } else if (spoken) {
      const asks = this.chosen.filter(s => s.n && asksFirst(s, s.argv)).length
      const n = this.total
      const a = await this.question({ kind: "start", line: `Run ${this.title}?`, yes: "Run it", detail: `${n} step${n === 1 ? "" : "s"}${this.file.app ? ` in ${this.file.app}` : ""}.${asks ? ` It asks before ${asks === 1 ? "one of them" : `${asks} of them`}.` : ""}` })
      if (a.answer === "nobody") this.needs = `${voice}, so a person has to press Run it in the pill`
      if (a.answer !== "yes") return false
    }
    this.steps = this.chosen.map(step => {
      const argv = fillInputs(step.argv, this.values)
      return { line: step.line, text: argv === step.argv ? step.text : commandLine(argv), argv, step, template: step.argv }
    })
    this.secrets = this.steps.flatMap(s => { const typed = inputOf(s.argv)?.input; return typed && typed.value.length > 3 && maskSecrets(`${typed.label}: x`) !== `${typed.label}: x` ? [typed.value] : [] })
    return true
  }

  // ---- one step ------------------------------------------------------------

  private async gate(i: number): Promise<"go" | "stop"> {
    if (await this.hold() === "stop") return "stop"
    const it = this.steps[i]
    if (it.step.n) {
      // What came before the first step (opening the page) belongs to it.
      if (this.now.step) await this.close()
      this.now.step = it
      this.now.label = this.hush(stepLabel(it.step, this.file.inputs, this.values))
      if (!this.now.results.length) this.now.at = new Date()
      this.activity.set({ phase: "running", step: it.step.n, line: this.now.label })
      this.progress({ label: this.now.label })
      if (this.oldTab) {
        // After the new one is open: the old one may be all its window, or the browser, has.
        const old = this.oldTab, now = await pageNow(this.scope)
        this.oldTab = undefined
        if (now?.tab !== undefined && now.tab !== old.tab) await closeOwnTab(old, this.scope)
      }
      const place = placeOf(it.argv)
      if (this.level === "video" && !this.film && place) {
        // Tried again at the next step: a run may have no page of its own before its first one.
        const film = await RunFilm.start(place, this.scope, this.written)
        if (typeof film === "string") this.noFilm = film
        else {
          this.film = film
          this.activity.set({ heard: [{ sid: film.sid, kind: "video" }] })
          if (this.written) this.record!.notSeen(`The video starts at step ${it.step.n}.`)
        }
      }
      this.film?.mark()
      const rule = asksFirst(it.step, it.argv)
      if (rule) {
        this.now.before = await this.picture("before")
        const a = await this.question(stepQuestion(it.step, it.argv, rule, this.file, this.values))
        this.now.why = `waited for an OK, and ${a.answer === "nobody" ? "nobody was there to give it" : a.answer === "late" ? "nobody answered in time" : "the run was stopped instead"}`
        if (a.answer === "nobody") { this.needs = `step ${it.step.n} (${this.now.label}) waits for a person, because ${rule.why}: answer it in the pill, or in the terminal the run is started in`; return "stop" }
        if (a.answer !== "yes") return "stop"
        await this.requests()
      }
      // Once more: the picture, the video and the question all take time, and Stop or Pause can have come meanwhile.
      this.now.why = "the run was stopped before it"
      if (await this.hold() === "stop") return "stop"
      this.now.why = undefined
      this.causing = undefined
      this.now.sent = Date.now()
    }
    this.going = i
    this.now.commands.push(commandLine(it.argv).slice("interceptor ".length))
    return "go"
  }

  private ran(result: StepResult, i: number): void {
    this.now.results.push(result)
    this.going = -1
    const { n } = this.steps[i].step
    if (!n) return
    this.reached = n
    if (result.code === 0) {
      this.done.push(n)
      if (this.repair) this.update()
    } else if (!targetGone(this.steps[i].argv, `${result.stdout}\n${result.stderr}`)) this.failed.push(n)
    this.progress({ step: n, label: this.now.label })
  }

  private async picture(which?: "before"): Promise<Picture | undefined> {
    const argv = this.now.step?.argv
    if (this.level === "steps" || !this.record || !argv) return undefined
    const place = placeOf(argv)
    if (!place) return undefined
    if (secret(argv)) { this.now.note = "No picture of this step: it fills a password or another private field."; return undefined }
    const path = this.record.picturePath(this.now.step!.step.n!, "jpg", which)
    const made = "app" in place ? await shootApp(path, place.app) : await shootBrowserWindow(path, this.scope) ?? await drawPage(path, this.scope)
    if (typeof made !== "string") {
      if ("page" in place) made.spot = await spotOf(argv, made, this.scope)
      this.lastPicture = made.path
      // A control that went away with its own press leaves the tile where the work last was.
      this.lastSpot = made.spot ?? this.lastSpot
      if (made.kind === "page" && !this.redrawn) {
        this.redrawn = true
        this.record.notSeen("Pictures marked as drawn from the page were redrawn from its content, because its window was covered, showed another tab, or could not be captured. They show the page, not the screen, and a list or box that was scrolled inside the page is shown from its top.")
      }
      return made
    }
    this.now.note = `No picture of this step: ${made}`
    return undefined
  }

  /**
   * The requests of the last step, from the log the page keeps anyway: read when the step is over, and again after a question
   * and at the end, because an answer can come later than the page's own change. No body and no header is kept.
   */
  private async requests(): Promise<void> {
    const s = this.causing
    if (!s) return
    const r = await askPage({ type: "net_log", since: s.sent }, this.scope)
    if (!r.success) { this.causing = undefined; this.record?.notSeen(`The requests of step ${s.n} could not be read.`); return }
    for (const l of Array.isArray(r.data) ? r.data as Array<{ method: string; url: string; status: number; timestamp: number; source?: string }> : []) {
      const key = `${l.timestamp} ${l.method} ${l.url}`
      // The browser's own list has what frames of other sites load, their scripts for example.
      if (l.source === "webrequest" || !(l.timestamp >= s.sent && l.timestamp <= s.over + SETTLE_MS) || s.seen.has(key)) continue
      s.seen.add(key)
      this.record?.addNetwork({ at: new Date(l.timestamp).toISOString(), step: s.n, method: String(l.method).slice(0, 20), url: String(l.url), status: Number(l.status) || 0 })
    }
  }

  /** What became of a step, from what it answered itself. Only its own answer can say that it was done. */
  private became(main: Ready): Pick<StepEntry, "outcome" | "why"> {
    const own = this.now.results.find(r => r.line === main.line)
    if (own?.code === 0) return { outcome: "done" }
    if (own) {
      const why = failureReason(own.stdout, own.stderr)
      if (!targetGone(main.argv, `${own.stdout}\n${own.stderr}`)) return { outcome: "failed", why: why.replace(/^(?:error|failed): /, "") || `exit code ${own.code}` }
      return { outcome: "not done", why: this.now.why ?? `"${nameOf(targetWord(main.argv) ?? main.text)}" was not ${"app" in (placeOf(main.argv) ?? {}) ? "in the app" : "on the page"}` }
    }
    if (this.going === this.steps.indexOf(main)) return { outcome: "unclear", why: this.signalExit ? "cut short when the run was ended" : this.stopping ? "cut short by a second stop" : "the run broke off" }
    const first = this.now.results.find(r => r.code !== 0)
    if (first) return { outcome: "not done", why: `${/^(?:interceptor )?tab new\b/.test(first.command) ? "opening the page" : "a wait before it"} failed: ${failureReason(first.stdout, first.stderr).replace(/^(?:error|failed): /, "")}` }
    return { outcome: "not done", why: this.now.why ?? "the run was stopped before it" }
  }

  /** The step that is on is over: its picture, and its line in the record. */
  private async close(): Promise<void> {
    const { step, results, commands, before, label, at } = this.now
    if (!step && !results.length) { this.now = this.fresh(); return }
    // What failed or was stopped before the first step is told with it.
    const main = step ?? this.steps.find(s => s.step.n) ?? this.steps[0]
    const place = placeOf(main.argv), { outcome, why } = this.became(main)
    // Nothing more is asked of the page after a hard stop.
    const cut = this.abort.signal.aborted || outcome === "unclear"
    if (!cut && place && "page" in place) this.at = await pageNow(this.scope) ?? this.at
    // One picture is enough of a step that was not done: the page did not change.
    const waited = outcome === "not done" ? before : undefined
    const after = cut || waited ? undefined : await this.picture()
    const own = results.find(r => r.line === main.line), late = own && results.find(r => r !== own && r.code !== 0)
    const said = own ?? results.find(r => r.code !== 0) ?? results.at(-1)
    this.written++
    this.record?.addStep({
      n: main.step.n ?? 1, outcome, why: why && this.hush(why), at: at.toISOString(), label: label || this.hush(stepLabel(main.step, this.file.inputs, this.values)), said: main.step.said, command: this.hush(commands.join("\n")),
      where: place && "app" in place ? place.app : place ? this.at?.url : undefined,
      code: own?.code, ms: results.reduce((sum, r) => sum + r.ms, 0), answer: said && this.hush(`${said.stdout}${said.stderr}`.trim()),
      picture: waited ?? after, before: waited ? undefined : before,
      note: [this.now.note, late && `A wait after it failed: ${failureReason(late.stdout, late.stderr)}`, cut && this.level !== "steps" && "No picture was taken after it, because the run was ended."].filter(Boolean).join(" ") || undefined,
    })
    if (this.network && !cut && outcome !== "not done" && this.now.sent && place && "page" in place) this.causing = { n: main.step.n ?? 1, sent: this.now.sent, over: Date.now(), seen: new Set() }
    this.now = this.fresh()
    await this.requests()
  }

  // ---- a target that is gone -----------------------------------------------

  private async again(i: number, step: Step, r: StepResult): Promise<Step | undefined> {
    if (this.o.keepGoing || this.stopping || !targetGone(step.argv, `${r.stdout}\n${r.stderr}`)) return undefined
    const tried = this.tries.get(i) ?? 0
    this.tries.set(i, tried + 1)
    if (tried < AGAIN_MS.length) { await Promise.race([sleep(AGAIN_MS[tried]), this.stopped]); return await this.hold() === "stop" ? undefined : step }
    const it = this.steps[i]
    if (tried > AGAIN_MS.length || !it.step.n) return undefined
    this.activity.set({ phase: "fixing", line: "This step looks different. Looking for it on the page." })
    const found = await lookAgain(it.step, it.argv, this.file, this.scope, this.halt.signal)
    if (!found || this.stopping) { if (!this.stopping) this.activity.set({ phase: "running" }); return undefined }
    this.now.before = await this.picture("before") ?? this.now.before
    this.now.why = `"${nameOf(found.from)}" was not ${"app" in (placeOf(it.argv) ?? {}) ? "in the app" : "on the page"}, and "${nameOf(found.to)}", proposed in its place, was not used`
    if (this.now.before) this.lastSpot = this.now.before.spot = await spotOf([found.to], this.now.before, this.scope)
    const was = stepPictures(this.facts).get(it.step.n)
    const a = await this.question({
      kind: "repair", line: found.line, yes: "Use it and update the macro",
      was: { picture: was?.path, shot: was?.spot, caption: this.facts.lastRecord ? "When it last worked" : "When you recorded it" },
      now: { picture: this.now.before?.path, shot: this.now.before?.spot, caption: "Now, on the page" },
    })
    if (a.answer === "nobody") this.needs = `step ${it.step.n} (${this.now.label}) needs a person: ${found.line}. Say whether that is the same thing in the pill, or in a terminal`
    if (a.answer !== "once" && a.answer !== "update") return undefined
    if (await this.hold() === "stop") return undefined
    this.now.why = undefined
    this.activity.set({ phase: "running", line: this.now.label })
    const argv = it.argv.map(w => w === found.from ? found.to : w)
    this.now.step = { ...it, argv }
    this.now.commands.push(commandLine(argv).slice("interceptor ".length))
    this.now.note = `"${nameOf(found.from)}" was not on the page. ${found.by} proposed "${nameOf(found.to)}", and the person chose to use it${a.answer === "update" ? " and to update the macro" : " once"}.`
    // A name that came from an input is this run's only.
    if (a.answer === "update" && it.template.includes(found.from)) this.repair = { line: it.line, from: found.from, to: found.to }
    return { ...step, argv, text: commandLine(argv) }
  }

  /** The new target worked, so the line gets it, and the file before that is kept as `<name>.plan.bak`. */
  private update(): void {
    const change = this.repair!
    this.repair = undefined
    try {
      if (readMacro(this.name) !== this.text) throw new Error("it was changed, or another macro got its name, while this ran")
      const text = editMacro(this.text, { retarget: change })
      writeMacro(this.name, text, { force: true, backup: true })
      this.text = text
      this.notes.push(`updated line ${change.line} of '${this.name}'; the version before is ${this.name}.plan.bak`)
    } catch (err) { this.notes.push(`'${this.name}' was not updated: ${(err as Error).message}`) }
  }

  /** What came of the run goes to the macro it began with. Meanwhile another one can have got its name; one that was only changed is still the same. */
  private remember(change: Partial<Facts>, picture?: string): void {
    let now: ReturnType<typeof parseMacroHeader> | undefined
    try { now = parseMacroHeader(readMacro(this.name)) } catch {}
    if (now && now.session === this.file.session && now.saved === this.file.saved) return writeFacts(this.name, change, picture)
    const note = `'${this.name}' is no longer the macro this run began with, so the run was not counted for it`
    if (!this.notes.includes(note)) this.notes.push(note)
  }

  // ---- the end -------------------------------------------------------------

  /** Whether the finish text is there. A Mac macro looks in its app. */
  private async finished(): Promise<boolean> {
    const last = this.steps.findLast(s => placeOf(s.argv))
    const place = last && placeOf(last.argv)
    const send = async (action: { type: string }) => askPage(action, this.scope)
    const value = this.file.doneWhen!
    if (place && "app" in place) {
      for (const until = Date.now() + FINISH_CHECK_MS; ; await sleep(500)) {
        if ((await checkApp({ name: place.app, axText: value }, send)).every(r => r.status === "passed")) return true
        if (Date.now() >= until) return false
      }
    }
    return (await checkPage({ page: [{ kind: "text", value }], timeout: FINISH_CHECK_MS }, send)).every(r => r.status === "passed")
  }

  private happened(cut?: number): string {
    const failed = this.failed.length ? `${stepsIn(this.failed)} failed.` : ""
    const tail = cut ? `Step ${cut} was cut short, so it may still finish on the page.` : failed ? "Nothing else did." : "Nothing after that did."
    if (!this.done.length) return [failed, cut || failed ? tail : "Nothing had happened yet."].filter(Boolean).join(" ")
    return [`${stepsIn(this.done)} already happened.`, failed, tail].filter(Boolean).join(" ")
  }

  async go(): Promise<number> {
    const { json, rawArgs, keepGoing, full } = this.o
    // A pinned run still moves its group's auto-target with `tab new`, so it reserves the group as well as its tab.
    const { tab, context } = this.scope, left = this.facts.leftTab
    if (Number(this.o.from) > 1 && tab === undefined && left) {
      const { tabId: on, error } = await askPage({ type: "page_info" }, this.scope)
      if (on !== left.tab) throw new Error(`the last run of '${this.name}' ended in tab ${left.tab}${left.group ? ` of the group ${left.group}` : ""}, and ${on === undefined ? `that tab does not answer now (${error})` : `tab ${on} is on now`}. Nothing was run. Name the tab to go on in: --tab <id>`)
    }
    await liveRuns()
    const row = await must("register", { macro: this.name, total: this.total, group: this.scope.group ?? "", ...(tab === undefined ? {} : { tab }), ...(context ? { context } : {}) }) as { runId: string }
    this.runId = row.runId
    process.env.INTERCEPTOR_MACRO_RUN = row.runId
    // Ctrl-C or a kill ends the step in flight, waits for its process to exit, then reports the run stopped,
    // so a run never shows as lost and no step keeps acting on the page after the run ended.
    const interrupted = (code: number) => () => {
      if (this.abort.signal.aborted) process.exit(code)
      this.signalExit = code
      this.abort.abort()
      this.halt.abort()
    }
    const onInt = interrupted(130), onTerm = interrupted(143)
    process.on("SIGINT", onInt)
    process.on("SIGTERM", onTerm)
    // Between steps the gate asks the daemon; this timer keeps the run alive while a long step or a question is on.
    const beat = setInterval(() => { void daemon("poll", { runId: this.runId }).catch(() => {}) }, HEARTBEAT_MS)
    try {
      this.activity = Activity.start<RunState>({ id: this.runId, kind: "run", phase: "starting", macro: this.name, title: this.title, step: 0, total: this.total, line: this.title }, order => this.take(order))
      sayStarted({ ok: { runId: this.runId } })
      if (!json) console.error(`macro run ${this.runId}: '${this.name}', ${this.chosen.length} steps`)
      try { sealLeftovers() } catch {}
      if (!await this.begin()) return await this.end({ result: "stopped", code: this.needs ? 3 : 2, before: 0 })

      const opens = this.chosen[0].argv[0] === "tab" && this.chosen[0].argv[1] === "new", { lastTab, lastResult } = this.facts
      if (opens && lastTab && lastResult === "done" && lastTab.context === this.scope.context) this.oldTab = lastTab
      this.started = Date.now()
      this.record = RecordWriter.open({ kind: "run", macro: this.name, title: this.title, text: this.text, level: this.level, agent: agentHere(), app: this.file.app, total: this.chosen.filter(s => s.n).length || 1 })
      if (this.o.from !== undefined && Number(this.o.from) > 1) this.record.notSeen(`This run went on from step ${this.o.from}. The steps before it are not part of it.`)
      if (this.file.browser && this.scope.context !== this.file.browser) this.record.notSeen(`Recorded in ${this.file.browser}. This run was in ${this.scope.context}.`)
      if (this.network) this.record.notSeen("Requests come from the page's own log, each with the step that was on when its answer came. A page load itself, a request of a page that was left at once, and one with no answer when the run ended are not in it.")
      const out = await executeSteps(this.steps, this.prefix, {
        keepGoing, full, jsonMode: json, signal: this.abort.signal,
        gate: i => this.gate(i), onStep: (i, r) => this.ran(r, i), again: (i, step, r) => this.again(i, step, r),
      })
      const { results } = out
      if (out.interruptedAt !== undefined || (this.abort.signal.aborted && out.stoppedBefore !== undefined)) {
        return await this.end({ result: "stopped", code: this.signalExit || (this.stopping ? 2 : 130), results, interrupted: this.going >= 0 ? "during" : "before", before: out.interruptedAt ?? out.stoppedBefore! })
      }
      if (out.stoppedBefore !== undefined) return await this.end({ result: "stopped", code: this.needs ? 3 : 2, results, before: out.stoppedBefore })
      if (out.failed) {
        // Stop, pressed at the question about a target that is gone: the step sent nothing.
        const at = this.steps.findIndex(s => s.line === out.failed!.line)
        if (this.stopping && !keepGoing) return await this.end({ result: "stopped", code: 2, results, before: at })
        return await this.end({ result: "failed", code: this.needs ? 3 : out.failed.code || 1, results, failed: out.failed })
      }
      // A stop asked for during the last step has nothing left to cancel: every step ran, so the run is done.
      await this.close()
      if (!this.file.doneWhen) return await this.end({ result: "finished", code: 0, results })
      return await this.end(await this.finished() ? { result: "done", code: 0, results } : { result: "not confirmed", code: 4, results })
    } catch (err) {
      await this.broke(err as Error)
      throw err
    } finally {
      clearInterval(beat)
      process.off("SIGINT", onInt)
      process.off("SIGTERM", onTerm)
    }
  }

  /** Something outside the steps failed (the daemon went away): the record and the run list say so. */
  private async broke(err: Error): Promise<void> {
    await daemon("finish", { runId: this.runId, state: "failed", error: err.message }).catch(() => {})
    try { await this.close(); if (this.record) { await this.film?.stop(this.record); this.record.seal({ result: "failed" }) } } catch {}
    await this.activity?.end({ phase: "failed", line: err.message.slice(0, 200) }).catch(() => {})
  }

  private async end(e: { result: RunResult; code: number; results?: StepResult[]; before?: number; interrupted?: "during" | "before"; failed?: StepResult }): Promise<number> {
    const { json, keepGoing } = this.o
    const results = e.results ?? []
    const lines = this.steps.length || this.chosen.length
    // Between two steps nothing is cut short, and in a wait after a step the step itself is done.
    const cut = this.going >= 0 ? this.steps[this.going].step.n : undefined
    if (this.record) await this.close()
    // After the finish check: a page says "Sent" when the answer is there.
    await this.requests()
    const why = e.failed && failureReason(e.failed.stdout, e.failed.stderr)
    const failedStep = this.steps.find(s => s.line === e.failed?.line)
    const gone = failedStep && targetGone(failedStep.argv, why ?? "")
    const line = this.needs ? `Stopped: ${this.needs}`
      : e.result === "done" ? this.file.doneWhen!
      : e.result === "finished" ? "Every step ran"
      : e.result === "not confirmed" ? `Finished, but "${this.file.doneWhen}" is not there, so I could not confirm it`
      : e.result === "stopped" ? `${this.late ? "Nobody answered. " : ""}${this.happened(cut)}`
      : gone ? `Could not find ${nameOf(failedStep?.argv.find(a => /^[\w-]+:/.test(a)) ?? "the control")} ${failedStep && "app" in (placeOf(failedStep.argv) ?? {}) ? "in the app" : "on the page"}` : `${failedStep?.step.n ? `Step ${failedStep.step.n}` : this.reached ? `A wait after step ${this.reached}` : "Opening the page"} failed: ${why}`.slice(0, 300)

    if (this.record && this.level === "video") {
      if (this.film) await this.film.stop(this.record)
      else this.record.notSeen(`There is no video: ${this.noFilm ?? "nothing in this run could be filmed"}.`)
    }
    const state = { result: e.result, confirmed: e.result === "done", ...(e.result === "done" ? { claim: this.file.doneWhen } : {}) }
    const sealed = this.record?.seal(state)
    const ranAt = new Date().toISOString()
    if (sealed) {
      // A stopped run says nothing about the macro, so what the list showed before stays.
      this.remember({
        uses: this.facts.uses + 1, lastRun: ranAt, lastRecord: sealed.id, tried: this.facts.tried || e.result === "done", ...(e.result === "stopped" ? {} : { lastResult: e.result }),
        // A run that did not end done leaves its tab for the person to look at.
        ...(this.lastPicture && e.result !== "failed" && e.result !== "stopped" ? { shot: this.lastSpot } : {}),
        lastTab: e.result === "done" && this.at?.tab !== undefined && this.steps[0]?.argv[1] === "new" ? { tab: this.at.tab, url: this.at.url, group: this.scope.group, context: this.scope.context } : undefined,
        leftTab: (e.result === "failed" || e.result === "stopped") && this.at?.tab !== undefined ? { tab: this.at.tab, group: this.scope.group } : undefined,
      }, e.result === "failed" || e.result === "stopped" ? undefined : this.lastPicture && this.lastPicture.replace(this.record!.dir, sealed.dir))
    }
    await daemon("finish", {
      runId: this.runId, state: e.result === "stopped" || this.needs ? "stopped" : e.result === "failed" ? "failed" : e.result === "not confirmed" ? "finished" : "done",
      ...(e.failed ? { failedLine: e.failed.line, error: why } : this.needs || e.result === "not confirmed" ? { error: this.needs || line } : {}),
    }).catch(() => {})

    let right = false
    // Only where nobody waits for this process: at a terminal, or in a run that was started on its own.
    if (e.result === "finished" && !this.facts.tried && !this.o.yes && !this.stopping && (atTerminal() || ALONE)) {
      const a = await this.question({ kind: "judge", line: "Did that do what you wanted?", yes: "Yes, it worked" })
      right = a.answer === "right"
      if (right) this.remember({ tried: true, lastResult: "done" })
      if (a.answer === "wrong") this.remember({ lastResult: "not confirmed" })
    }

    const secs = ((Date.now() - this.started) / 1000).toFixed(1)
    const ok = results.filter(r => r.code === 0).length
    if (json) {
      const success = e.result === "done" || e.result === "finished"
      console.log(JSON.stringify({ success, ...(success ? {} : { error: line }), data: {
        runId: this.runId, macro: this.name, result: e.result, line, completed: ok, total: lines, ...(sealed ? { record: sealed.id } : {}), ...(this.needs ? { needs: this.needs } : {}),
        ...(e.result === "stopped" ? { stopped: true, ...(e.interrupted ? { interrupted: true } : {}) } : {}), ...(e.failed ? { failedLine: e.failed.line } : {}), steps: results,
      } }, null, 2))
    } else {
      const at = (e.before ?? 0) + 1
      console.log(this.needs ? `macro '${this.name}': ${e.failed ? `stopped at line ${e.failed.line} (${e.failed.command})` : `stopped before step ${at} of ${lines}`}: ${this.needs}`
        : e.interrupted ? `macro '${this.name}': interrupted ${e.interrupted} step ${at} of ${lines} (${ok} ok, ${secs} s)`
        : e.result === "stopped" ? `macro '${this.name}': stopped by request before step ${at} of ${lines} (${ok} ok, ${secs} s)`
        : e.failed ? `macro '${this.name}': ${ok}/${lines} steps ok; ${keepGoing ? "first failure" : "stopped"} at line ${e.failed.line} (${e.failed.command}): ${why} (${secs} s)`
        : `macro '${this.name}': ${ok}/${lines} steps ok (${secs} s)`)
      if (e.result === "stopped" || e.result === "not confirmed" || e.result === "done") console.log(this.needs ? this.happened(cut) : e.result === "done" ? `confirmed: "${line}" is there` : line)
      for (const note of this.notes) console.log(note)
      if (e.failed && !keepGoing && (failedStep?.step.n ?? 0) > 1) console.log(`to go on from there in the same tab: interceptor macro run ${this.name} --from ${failedStep!.step.n}${this.scope.tab === undefined ? "" : ` --tab ${this.scope.tab}`}${this.scope.context && this.scope.context !== this.file.browser ? ` --context ${quoteArg(this.scope.context)}` : ""}`)
      if (sealed) console.log(`record ${sealed.id} (see: interceptor macro record show ${sealed.id})`)
    }
    await this.activity.end({
      phase: e.result === "not confirmed" ? "finished" : right ? "done" : e.result === "failed" && this.needs ? "stopped" : e.result, line: right ? "You said it worked" : line,
      tookMs: Date.now() - this.started, record: sealed?.id, ask: undefined,
    })
    return e.code
  }
}

/** This process was started by `--detach`, so a question at the end keeps nobody waiting. */
const ALONE = !!process.env.INTERCEPTOR_MACRO_READY
