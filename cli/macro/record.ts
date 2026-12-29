/**
 * cli/macro/record.ts: interceptor macro record start|pause|resume|stop|discard|status
 *
 * One recording at a time, in a process of its own, so any terminal, the pill or an agent can start it and another
 * can stop it. That process starts the recorders (the page's own, the Mac's, or both), watches what they write,
 * takes a picture after each step, and turns it all into a draft when it stops. The recorders' own session files
 * stay where `monitor list` finds them; everything kept here is made from the cleaned steps.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getSessionEventsPath, MACRO_RECORDING, readSessionEvents } from "../../shared/monitor-artifacts"
import { formatMacro } from "../../shared/macros"
import { bridgeCall, film, filmLeft, photograph, showsTab, type Film, type Shot } from "./native"
import { agentHere } from "./run"
import { withoutMaskedKeystrokes } from "../commands/monitor"
import { active, Activity, helper, helperHere, order, type ActivityState, type Entry, type Heard } from "./activity"
import { deleteDraft, describeInBackground, draftPath, forgetSessions, newestDraft, readDraft, writeDraft, type Draft, type DraftStep } from "./draft"
import { sayStarted, startAlone } from "./detach"
import { askRule, headerLines, inputOf, markLines, type Level } from "./macro-file"
import { ask, drawPage, paints, spotIn, type Scope } from "./pictures"
import { dataDir, maskUrl, RecordWriter, sealLeftovers, stamp, type Picture } from "./sealed-records"
import { macroSettings, type Extra, type Source } from "./settings"
import { addNotes, addSpeech, browserSteps, finishText, stepLines, type RecEvent, type RecStep } from "./steps"
import { mergeSteps } from "./steps-mac"
import { browserToName, findTarget, OldExtension, type Bounds, type Target } from "./target"

export type RecordOptions = { tab?: string; window?: string; screen: boolean; anyTab: boolean; mic: boolean; network: boolean; also: Extra[]; keep: Level; context?: string; json: boolean; rawArgs: string[]; caller?: string }
type State = ActivityState & { source: Source; what: string; steps: number; startedAt: number; heldMs: number; pausedAt?: number }

const LOOK_MS = 150
const ELSEWHERE = "What was done outside the recorded page has no picture when the window itself could not be photographed."
/** A picture is taken when the page has had a moment to answer, and again when typing in one field ends. */
const PICTURE_AFTER_MS = 200
/** Someone who has just clicked in a window can see it: there is no need to ask the page whether it is covered. */
const JUST_USED_MS = 1500
/** How often a video of a browser window is checked for showing the page. */
const WATCH_MS = 1000
/** How often the size of a video is looked at, and how long before its limit the person is told. */
const SIZE_MS = 5000
const NEARLY_FULL_MS = 75_000
const LIMIT_MS = 60 * 60_000
const WARN_MS = 60_000
/** The helper app is the sign that something is recorded. Without an answer for this long, the recording ends. */
const HELPER_SILENT_MS = 10_000
const NEW_ID = (): string => `r${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`

const errorOf = (e: unknown): string => (e as Error).message ?? String(e)

export async function startRecording(o: RecordOptions): Promise<{ id: string; source: Source; what: string; app: string; url?: string; startedAt: number; notice?: string }> {
  if (!process.env.INTERCEPTOR_MACRO_READY) {
    const now = active("recording")[0]
    if (now) throw new Error(`a recording is already going on (${now.id}, ${String(now.what ?? "")}); stop it first: interceptor macro record stop`)
    return startAlone(o.rawArgs)
  }
  try {
    const recording = await Recording.begin(o)
    sayStarted({ ok: recording.started })
    await recording.over
    return recording.started
  } catch (err) { sayStarted({ error: errorOf(err) }); throw err }
}

class Recording {
  readonly over: Promise<void>
  private done!: () => void
  private readonly id = NEW_ID()
  private readonly dir: string
  private readonly activity: Activity<State>
  private readonly pictures = new Map<string, Shot>()
  private readonly due = new Map<string, number>()
  private steps: RecStep[] = []
  private seen = new Map<string, number>()
  private shooting = false
  private ending = false
  private text = ""
  private textBefore = ""
  private lastAnswer = Date.now()
  private withHelper = false
  /** A picture or a text that was asked for before one of these and came after it is not kept. */
  private pauses = 0
  private video?: Film
  /** The video, once it has ended. */
  private filmed?: Promise<{ path: string; seconds: number } | undefined>
  private filmBegan = 0
  private sizedAt = 0
  /** The video is nearly full: the recording ends then. */
  private endsAt?: number
  /** When the video does not show the page: another tab was in front, or something covered the window. */
  private readonly covered: Array<{ from: number; to: number }> = []
  private watching = false
  private watched = 0
  private readonly notSeen: string[] = []
  /** The browser the macro names as the one it was recorded in. */
  private browser?: string
  private timer?: ReturnType<typeof setInterval>
  readonly started

  private constructor(private readonly o: RecordOptions, private readonly target: Target, private readonly heard: Heard[]) {
    this.over = new Promise(r => { this.done = r })
    mkdirSync(join(dataDir(), "active"), { recursive: true, mode: 0o700 })
    this.dir = mkdtempSync(join(dataDir(), "active", `${this.id}-`))
    const startedAt = Date.now()
    this.started = { id: this.id, source: target.source, what: target.what, app: target.app, ...(target.url ? { url: maskUrl(target.url) } : {}), startedAt, ...(target.notice ? { notice: target.notice } : {}) }
    this.activity = Activity.start<State>({
      id: this.id, kind: "recording", phase: "recording", line: "Do the task. I'm following along.", source: target.source, what: target.what, bounds: target.window?.bounds,
      mic: o.mic, network: o.network, also: o.also, keep: o.keep, startedAt, heldMs: 0, steps: 0, heard,
    }, order => this.told(order.do))
  }

  static async begin(o: RecordOptions): Promise<Recording> {
    await endTheDead()
    sealLeftovers()
    clearLeftovers()
    const target = await findTarget(o)
    const heard: Heard[] = []
    let browser: string | undefined
    const notSeen: string[] = target.notice ? [target.notice.replace(/ Add --any-tab.*$/, "")] : []
    try {
      if (target.tab) heard.push(await listenToPage(target, o))
      const native = target.source !== "tab"
      const extras = o.also.filter(x => x !== "console" || native)
      if (o.also.includes("console") && !native) notSeen.push("The page's console was not kept: it cannot be read without the page noticing.")
      if (native || o.mic || extras.length) {
        if (!helperHere()) {
          if (native) throw new Error("recording a window or the screen needs the full install on a Mac (interceptor upgrade --full)")
          notSeen.push("The microphone and the extras need the full install on a Mac. They were not kept.")
        } else heard.push(await listenToMac(target, o, extras, native))
      }
      browser = await browserToName(target.context)
    } catch (err) { await Promise.all(heard.map(h => hush(h, "stop"))); throw err }
    const it = new Recording(o, target, heard)
    it.notSeen.push(...notSeen)
    it.browser = browser
    process.once("SIGTERM", () => void it.finish("stopped"))
    process.once("SIGINT", () => void it.finish("stopped"))
    if (o.keep === "video") it.video = await film(target).catch(err => { it.notSeen.push(`There is no video: ${errorOf(err)}`); return undefined })
    if (it.video) it.activity.set({ heard: [...heard, { sid: it.video.sid, kind: "video" }] })
    it.filmBegan = it.video?.began ?? 0
    it.text = await it.pageText()
    it.timer = setInterval(() => void it.look(), LOOK_MS)
    return it
  }

  private told(order: string): void {
    const s = this.activity.state
    if (order === "stop") void this.finish("stopped")
    else if (order === "discard") void this.finish("discarded")
    else if (order === "pause" && s.phase === "recording") {
      // Nothing at all from here on: no picture that was due, and no video. A film cannot leave a part out, so it ends.
      this.due.clear()
      this.pauses++
      const filming = !!this.video
      if (filming) this.endVideo("The video ends where the recording was paused.")
      this.activity.set({ phase: "paused", pausedAt: Date.now(), warning: undefined, line: `Paused. Nothing is being recorded.${filming ? " The video ends here." : ""}` })
      void Promise.all(this.heard.map(h => hush(h, "pause")))
    } else if (order === "resume" && s.phase === "paused") {
      void Promise.all(this.heard.map(h => hush(h, "resume"))).then(() =>
        this.activity.set({ phase: "recording", heldMs: s.heldMs + Date.now() - (s.pausedAt ?? Date.now()), pausedAt: undefined, line: this.filmed ? "Recording again, without video" : "Recording again" }))
    }
  }

  private endVideo(why?: string): void {
    this.filmed ??= this.video?.stop().catch(() => undefined)
    this.video = undefined
    this.endsAt = undefined
    if (why) this.notSeen.push(why)
  }

  private events(): { page: RecEvent[]; mac: RecEvent[]; other: RecEvent[] } {
    const out = { page: [] as RecEvent[], mac: [] as RecEvent[], other: [] as RecEvent[] }
    for (const h of this.heard) {
      const events = withoutMaskedKeystrokes(readSessionEvents(h.sid)) as RecEvent[]
      if (h.kind === "browser") out.page.push(...events)
      else {
        const EXTRA = new Set(["speech_segment", "speech_unavailable", "clipboard", "file_change", "notification", "log"])
        for (const e of events) (EXTRA.has(String(e.event)) ? out.other : out.mac).push(e)
      }
    }
    return out
  }

  private build(): RecStep[] {
    const { page, mac, other } = this.events()
    const steps = mergeSteps(browserSteps(page), page, this.target.source === "tab" ? [] : mac, this.target.tab ? this.target.window : undefined)
    addSpeech(steps, other)
    addNotes(steps, other)
    return steps
  }

  /** Reads what is new, says the newest step, and takes the pictures that are due. */
  private async look(): Promise<void> {
    if (this.ending) return
    const s = this.activity.state, now = Date.now()
    if (now - s.startedAt - s.heldMs > LIMIT_MS || (this.endsAt && now > this.endsAt)) return void this.finish("stopped")
    // One that was there at the start and is gone counts as silent, also when its socket is gone with it.
    this.withHelper ||= helperHere()
    if (this.withHelper) {
      if (this.activity.shown !== undefined) this.lastAnswer = now
      if (now - this.lastAnswer > HELPER_SILENT_MS) { this.notSeen.push("The recording ended when the Interceptor app went away."); return void this.finish("incomplete") }
    }
    if (now - s.startedAt - s.heldMs > LIMIT_MS - WARN_MS && !s.warning) this.activity.set({ warning: "The recording ends in 1 minute" })
    let fresh = false
    for (const h of this.heard) {
      const size = statSync(getSessionEventsPath(h.sid), { throwIfNoEntry: false })?.size ?? 0
      if (size !== this.seen.get(h.sid)) { this.seen.set(h.sid, size); fresh = true }
    }
    if (fresh && s.phase === "recording") {
      this.steps = this.build()
      const last = this.steps.at(-1)
      if (last && (this.steps.length !== s.steps || last.label !== s.line)) this.activity.set({ steps: this.steps.length, line: last.label })
      for (const step of this.steps) {
        const had = this.pictures.get(step.key)
        if (!had || had.of < step.until) this.due.set(step.key, step.until + PICTURE_AFTER_MS)
      }
    }
    if (this.video && now - this.sizedAt > SIZE_MS) {
      this.sizedAt = now
      void this.video.size().then(size => {
        if (!size || !this.video || this.endsAt || filmLeft(size.bytes, size.seconds) > NEARLY_FULL_MS) return
        this.endsAt = Date.now() + WARN_MS
        this.activity.set({ warning: "The video is nearly full. The recording ends in 1 minute" })
      })
    }
    if (this.video && this.target.tab && !this.watching && now - this.watched > WATCH_MS) void this.watchVideo(now)
    await this.shoot(now)
  }

  private async watchVideo(now: number): Promise<void> {
    this.watching = true
    try {
      const scope = this.scope()
      const shows = await showsTab(this.target, scope) && await paints(scope)
      const from = this.watched || this.filmBegan, last = this.covered.at(-1), begin = this.filmBegan
      this.watched = now
      if (shows || this.ending || !this.video) return
      // Not shown now: it can have begun right after the look before this one.
      if (last && last.to >= from - begin) last.to = Date.now() - begin
      else this.covered.push({ from: Math.max(0, from - begin), to: Date.now() - begin })
    } finally { this.watching = false }
  }

  private async shoot(now: number): Promise<void> {
    if (this.shooting || this.o.keep === "steps" || this.activity.state.phase !== "recording") return
    if (!this.steps.some(s => (this.due.get(s.key) ?? Infinity) <= now)) return
    this.due.clear()
    this.shooting = true
    const pauses = this.pauses
    try {
      await this.takePicture()
      const text = this.pauses === pauses ? await this.pageText() : ""
      if (text && this.pauses === pauses && text !== this.text) { this.textBefore = this.text; this.text = text }
    } finally { this.shooting = false }
  }

  /**
   * A picture of now belongs to the step that was the last one when it was taken, which can be a later one than the step
   * that asked for it. If another step came while it was being taken, it shows neither for sure, and it goes.
   */
  private async takePicture(): Promise<void> {
    const from = Date.now(), last = this.steps.at(-1)
    const path = join(this.dir, `${from}.jpg`), pauses = this.pauses
    const shot = await this.picture(path, !!last && from - last.until < JUST_USED_MS)
    // Paused while it was being taken: it may show what the person did not want kept.
    if (this.pauses !== pauses) { rmSync(path, { force: true }); return }
    const to = Date.now()
    const steps = this.build()
    const step = steps.findLast(s => s.t <= from)
    if (typeof shot === "string") this.miss(shot)
    // A drawn page is no picture of what was done outside it, in another tab for example.
    else if (step?.native && shot.kind === "page") { rmSync(path, { force: true }); this.miss(ELSEWHERE) }
    else if (!step || step.masked || steps.some(s => s.t > from && s.t <= to) || (step.until > from && step.until <= to)) rmSync(path, { force: true })
    else this.pictures.set(step.key, { ...shot, of: from })
  }

  private miss(why: string): void { if (!this.notSeen.includes(why)) this.notSeen.push(why) }

  private scope(): Scope { const h = this.heard.find(x => x.kind === "browser"); return { tab: this.pageTab ?? h?.tab, context: h?.context, anyTab: true } }
  /** The tab the page's recorder is on now: a link may have opened another. */
  private get pageTab(): number | undefined {
    const h = this.heard.find(x => x.kind === "browser")
    const moved = h && (readSessionEvents(h.sid) as RecEvent[]).findLast(e => e.event === "mon_attach")
    return typeof moved?.tid === "number" ? moved.tid : undefined
  }

  private async picture(path: string, justUsed = false): Promise<Shot | string> {
    if (this.target.window || this.target.source === "screen") {
      const real = await photograph(path, this.target, this.scope(), justUsed)
      if (typeof real !== "string" || !this.target.tab) return real
      this.miss(real)
    }
    const drawn = await drawPage(path, this.scope())
    return typeof drawn === "string" ? drawn : { ...drawn, of: 0 }
  }

  private async pageText(): Promise<string> {
    if (!this.target.tab) return ""
    const r = await ask({ type: "extract_text", anyTab: true }, this.scope())
    return typeof r.data === "string" ? r.data : String((r.data as { text?: string } | undefined)?.text ?? "")
  }

  async finish(how: "stopped" | "discarded" | "incomplete"): Promise<void> {
    if (this.ending) return
    this.ending = true
    clearInterval(this.timer)
    // Stopped out of a pause: what is on the screen now is not part of it.
    const paused = this.activity.state.phase === "paused"
    this.activity.set({ phase: "finishing", line: how === "discarded" ? "Throwing it away" : "Writing down the steps" })
    try {
      const ended = new Date()
      await Promise.all(this.heard.map(h => hush(h, "stop")))
      this.endVideo()
      const video = await this.filmed
      if (how === "discarded") {
        this.forget()
        if (video) rmSync(video.path, { force: true })
        await this.activity.end({ phase: "failed", line: "The recording was thrown away" })
        return
      }
      this.steps = this.build()
      const last = this.steps.at(-1)
      // The last step has not had its picture yet when Stop comes right after it.
      if (last && !paused && this.o.keep !== "steps" && (this.pictures.get(last.key)?.of ?? -1) < last.until) await this.takePicture()
      const text = paused ? "" : await this.pageText()
      if (text && text !== this.text) { this.textBefore = this.text; this.text = text }
      // Counted again: after a restart of the daemon the other browsers can take half a minute to come back.
      this.browser ??= await browserToName(this.target.context).catch(() => undefined)
      const draft = this.draft(ended, how, video)
      writeDraft(draft)
      await this.activity.end({ phase: "finishing", line: "The steps are ready" })
      if (draft.steps.length && macroSettings().describe) await describeInBackground(draft, this.text)
    } catch (err) {
      await this.activity.end({ phase: "failed", line: `The recording could not be kept: ${errorOf(err)}` })
      throw err
    } finally {
      rmSync(this.dir, { recursive: true, force: true })
      this.done()
    }
  }

  /** Discarded: the recorders' own files go too, since the person asked for nothing to be left. */
  private forget(): void { forgetSessions(this.heard.map(h => h.sid)) }

  private draft(ended: Date, how: string, video: { path: string; seconds: number } | undefined): Draft {
    const { target, o, steps } = this
    const taken: string[] = []
    const rows: DraftStep[] = steps.map((s, i) => {
      const input = s.argv.length ? inputOf(s.argv, taken)?.input : undefined
      if (input) taken.push(input.id)
      return { n: i + 1, label: s.label, said: s.said, ask: !!s.asks, input, net: s.net, notes: s.notes, problem: s.todo && whatIsMissing(s) }
    })
    const doneWhen = steps.length && this.textBefore ? finishText(this.textBefore, this.text) : undefined
    const title = titleFor(steps, target)
    const open = target.tab && target.url ? [`interceptor tab new ${JSON.stringify(target.url)}`, "interceptor wait-stable"] : []
    const body = [
      `# Replay plan for session ${this.id}`, "", ...open,
      ...stepLines(steps, { marks: s => markLines({ label: s.label, said: s.said, mark: s.asks && !askRule(s.argv) ? "ask" : undefined }) }),
    ].join("\n")
    const header = headerLines({ title, app: target.app, browser: this.browser, keep: o.keep, network: o.network, doneWhen })
    const text = formatMacro({ name: "recording", startUrl: target.url, session: this.id }, body).replace(/^(# Saved: .*)$/m, (_, line: string) => [line, ...header].join("\n"))
    const draft: Draft = {
      id: this.id, title, app: target.app, bundleId: target.window?.bundleId, url: target.url && maskUrl(target.url), source: target.source, keep: o.keep, caller: o.caller,
      seconds: Math.round((ended.getTime() - this.started.startedAt - this.activity.state.heldMs) / 1000), doneWhen, by: "rules", steps: rows, text, recordedIn: target.context, sessions: this.heard.map(h => h.sid), incomplete: how === "incomplete" || undefined,
    }
    return o.keep === "steps" ? draft : this.keep(draft, ended, video)
  }

  /** A recording at Pictures or Video is a sealed record of its own. */
  private keep(draft: Draft, ended: Date, video: { path: string; seconds: number } | undefined): Draft {
    const { source, window } = this.target
    const w = RecordWriter.open({ kind: "recording", macro: "recording", title: draft.title, text: draft.text, level: draft.keep, agent: agentHere(), app: draft.app, start: new Date(this.started.startedAt) })
    this.steps.forEach((s, i) => {
      const n = i + 1
      let shot = this.pictures.get(s.key), late = ""
      // Too quick for the camera: the next picture still shows what this step left, and says that it is a later one.
      if (!shot && !s.masked) { const next = this.steps[i + 1]; shot = next && next.where === s.where ? this.pictures.get(next.key) : undefined; if (shot) late = `The picture was taken after step ${n + 1}` }
      // Only the step before has the page as it was then. A borrowed picture shows it later, and an older one earlier.
      const before = i ? this.pictures.get(this.steps[i - 1].key) : undefined
      const put = (from: Shot, which?: "before"): Picture => { const path = w.picturePath(n, "jpg", which); copyFileSync(from.path, path); return { path, kind: from.kind, w: from.w, h: from.h, spot: spotFor(from, s, this.target) } }
      w.addStep({
        n, at: stamp(new Date(s.t)), label: s.label, said: s.said, command: s.argv.length ? s.argv.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(" ") : "", where: s.where, code: 0, ms: 0,
        ...(this.o.network ? { net: s.net } : {}), note: [s.todo && whatIsMissing(s), ...s.notes, late, s.asks && !before && "There is no picture from right before this step"].filter(Boolean).map(s => String(s).replace(/\.$/, "")).join(". ") || undefined,
        ...(s.asks && before && shot ? { before: put(before, "before") } : {}), ...(shot ? { picture: put(shot) } : {}),
      })
      if (shot) draft.steps[i].shot = spotFor(shot, s, this.target)
    })
    if (video && existsSync(video.path)) {
      // Its own length, and only what is in it: the steps can go on after it.
      const end = video.seconds * 1000, inside = this.covered.filter(c => c.from < end).map(c => ({ from: c.from, to: Math.min(c.to, end) }))
      moveFile(video.path, w.video({ seconds: video.seconds, marks: this.steps.map(s => Math.max(0, s.t - this.filmBegan)).filter(ms => ms <= end), covered: inside }))
      if (inside.length) this.notSeen.push(`The video shows the whole ${source === "screen" ? "screen" : "browser window, other tabs included"}. At times the recorded page was not in front, or something covered it.`)
    }
    // The Mac's recorder listens to an app and not to one window of it, or a dialog that belongs to the task would be missing.
    if (source === "window" && window && this.events().mac.some(e => inOtherPlace(e, window.bounds))) this.notSeen.push(`All of ${window.app} was recorded, not only this window: something was done in another window, or in this one after it was moved.`)
    for (const line of this.notSeen) w.notSeen(line)
    const sealed = w.seal({ result: draft.incomplete ? "incomplete" : "recorded", end: ended, claim: draft.doneWhen })
    return { ...draft, record: sealed.id }
  }
}

/** Also to another disk, where a rename is refused. */
export function moveFile(from: string, to: string, rename = renameSync): void {
  try { rename(from, to) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err
    copyFileSync(from, to)
    rmSync(from, { force: true })
  }
}

/** Where the control is in a picture: of the page alone, of its window with the browser's own bars, or of the whole screen. */
function spotFor(shot: Shot, s: RecStep, target: Target): DraftStep["shot"] {
  const frame = !s.at ? undefined : shot.kind === "page" ? s.at.page : target.source === "screen" ? target.screen && { x: 0, y: 0, w: target.screen.w, h: target.screen.h } : s.at.window
  return frame && spotIn(frame, s.at!.box)
}

/** A click in a window that does not stand where the recorded one stood at the start. */
function inOtherPlace(ev: RecEvent, own: Bounds): boolean {
  const b = ev.box as number[] | undefined
  return Array.isArray(b) && b.length === 8 && [own.x, own.y, own.w, own.h].some((v, i) => Math.abs(b[4 + i] - v) > 2)
}

const whatIsMissing = (s: RecStep): string => s.masked ? "What was typed here is hidden and was not recorded. Use a saved login, or take this step out and do it yourself." : `${s.todo![0].toUpperCase()}${s.todo!.slice(1)}.`

/** "File an expense" from what the last step pressed; the app's name when that says nothing. */
function titleFor(steps: RecStep[], target: Target): string {
  const last = steps.findLast(s => (s.asks && s.argv[0] !== "keys") || s.argv[0] === "click" || (s.argv[0] === "macos" && ["click", "menu"].includes(s.argv[1])))
  const words = last?.label.replace(/^(?:Choose|Open) /, "") ?? ""
  return (words && words.length <= 60 ? words : `Task in ${target.app}`).slice(0, 60)
}

async function listenToPage(target: Target, o: RecordOptions): Promise<Heard> {
  const r = await ask({ type: "monitor_start", macro: { network: o.network }, instruction: MACRO_RECORDING, anyTab: true }, { tab: target.tab, context: target.context })
  const data = r.data as { sessionId?: string; hidesPasswords?: boolean } | undefined
  if (!r.success || !data?.sessionId) throw new Error(/already active/.test(r.error ?? "") ? "something else is already recording this tab (interceptor monitor status)" : r.error ?? "the page's recorder did not start")
  const heard: Heard = { sid: data.sessionId, kind: "browser", tab: target.tab, context: target.context }
  if (data.hidesPasswords !== true) {
    await hush(heard, "stop")
    rmSync(join(getSessionEventsPath(heard.sid), ".."), { recursive: true, force: true })
    throw new OldExtension(target.context)
  }
  return heard
}

async function listenToMac(target: Target, o: RecordOptions, extras: Extra[], native: boolean): Promise<Heard> {
  const only = ["click", "rclick", "dblclick", "mouseup", "key", "mods", "scroll", "input", "change", "focus", "selection", "selection_rows", "title_change", "window_focus", "window_create", "window_move", "window_resize", "window_min", "window_demin", "menu_open", "menu_close", "menu_select", "sheet", "layout_change", "ax_create", "ax_destroy", "ax_other", "ax_app_activated", "ax_app_deactivated", "frontmost"]
  const include = [...(o.mic ? ["speech"] : []), ...extras.map(x => x === "console" ? "log" : x)]
  const app = target.window?.bundleId
  const data = await bridgeCall<{ sid?: string }>({
    type: "macos_monitor", sub: "start", instruction: MACRO_RECORDING, ...(target.source === "screen" || !app ? { allApps: true, attachAsUsed: true } : { app }), include, ...(native ? {} : { exclude: only }),
    speechMode: o.mic ? "live" : "off", skipTalking: true,
  })
  if (!data.sid) throw new Error("the Mac's recorder did not start")
  return { sid: data.sid, kind: "mac" }
}

async function hush(h: Heard, what: "stop" | "pause" | "resume"): Promise<void> {
  if (h.kind === "browser") await ask({ type: `monitor_${what}`, sessionId: h.sid, anyTab: true }, { tab: undefined, context: h.context, ...(await tabOf(h)) })
  else await bridgeCall({ type: "macos_monitor", sub: what, sid: h.sid }).catch(() => {})
}

/** A process that was killed ends nothing itself. Only what has its own ids: any other recorder on that page is somebody else's. */
export async function endWhatIsLeft(of: Entry): Promise<void> {
  await Promise.all((Array.isArray(of.heard) ? of.heard : []).map(async h => {
    if (h.kind === "video") await bridgeCall({ type: "macos_stream", op: "stop", sid: h.sid })
    else if (h.kind === "mac") await hush(h, "stop")
    else {
      const now = (await ask({ type: "monitor_status", anyTab: true }, { tab: undefined, context: h.context })).data as { sessions?: Array<{ sessionId: string; tabId: number }> } | undefined
      const on = now?.sessions?.find(s => s.sessionId === h.sid)
      if (on) await ask({ type: "monitor_stop", sessionId: h.sid, anyTab: true }, { tab: on.tabId, context: h.context })
    }
  }).map(ended => ended.catch(() => {})))
}

async function endTheDead(): Promise<void> {
  const dead: Entry[] = []
  active("recording", e => dead.push(e))
  await Promise.all(dead.map(endWhatIsLeft))
}

/** The page's recorder is asked by tab, and a link may have moved it to another. */
async function tabOf(h: Heard): Promise<{ tab?: number }> {
  const moved = (readSessionEvents(h.sid) as RecEvent[]).findLast(e => e.event === "mon_attach" || e.event === "mon_start")
  return { tab: typeof moved?.tid === "number" ? moved.tid : h.tab }
}

/** Folders of pictures left by a recording that crashed. */
function clearLeftovers(): void {
  const dir = join(dataDir(), "active")
  if (!existsSync(dir)) return
  const live = new Set(active().map(e => e.id))
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !live.has(e.name.split("-")[0])) rmSync(join(dir, e.name), { recursive: true, force: true })
}

// ---- the commands ----------------------------------------------------------

const current = (id?: string): Entry | undefined => active("recording").find(e => !id || e.id === id)

export function tellRecording(what: "pause" | "resume", id?: string): Entry {
  const now = current(id)
  if (!now) throw new Error("nothing is being recorded")
  order(now.id, what)
  return now
}

/** Ends the recording, or says what the last one gave when it has ended already. */
export async function stopRecording(id: string | undefined, caller?: string, waitMs = 45_000): Promise<Draft> {
  const now = current(id)
  if (now) order(now.id, "stop")
  else await endTheDead()
  const wanted = now?.id ?? id ?? newestDraft(caller)?.id
  if (!wanted) throw new Error("nothing is being recorded")
  for (const until = Date.now() + waitMs; Date.now() < until; await Bun.sleep(30)) {
    if (existsSync(draftPath(wanted))) return readDraft(wanted)
    if (!current(wanted) && !existsSync(draftPath(wanted))) break
  }
  if (existsSync(draftPath(wanted))) return readDraft(wanted)
  throw new Error(now ? "the recording ended without steps; see interceptor macro record status" : `there is no recording ${wanted}`)
}

export async function discardRecording(id?: string, waitMs = 15_000): Promise<string> {
  const now = current(id)
  if (now) {
    order(now.id, "discard")
    for (const until = Date.now() + waitMs; Date.now() < until && current(now.id); ) await Bun.sleep(50)
    const left = current(now.id)
    // Without a start time (Windows) another program with the recorder's number looks like the recorder. A recorder
    // takes the order at once and says that it is finishing, so one that did not is gone. The order stays in its
    // file, for a recorder that was only held up.
    if (left && !left.born && left.phase !== "finishing") {
      rmSync(join(dataDir(), "active", `${now.id}.json`), { force: true })
      await endWhatIsLeft(left)
      forgetSessions((left.heard ?? []).map(h => h.sid))
      clearLeftovers()
    } else if (left) throw new Error(`the recording ${now.id} has not ended yet, so it is not thrown away; try again: interceptor macro record discard ${now.id}`)
    // It was being stopped when this came, and wrote its steps down.
    if (existsSync(draftPath(now.id))) deleteDraft(now.id, true)
    return now.id
  }
  await endTheDead()
  if (!id) throw new Error("nothing is being recorded; name a stopped one: interceptor macro record discard <id>")
  deleteDraft(id, true)
  return id
}

export const recordingState = (): Record<string, unknown> => {
  const now = current()
  return now ? { active: true, ...now } : { active: false }
}
