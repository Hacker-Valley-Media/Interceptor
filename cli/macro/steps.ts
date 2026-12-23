/**
 * cli/macro/steps.ts: what a person did, from the events of a recording, as steps that can be run again.
 *
 * No model and no page is asked: the same events always give the same steps. The recorder in the page has already
 * tried each target (extension/src/content/monitor-replay.ts): `q` is a role:name that led back to the same control,
 * `sel` and `nth` a selector where no name did.
 */
import { isTypedCharacter } from "../commands/monitor"
import { maskSecrets, maskUrl } from "../../shared/mask"
import { askRule, commandLine, labelFor, type AskRule } from "./macro-file"
import type { Box } from "./pictures"
import type { NetLine } from "./sealed-records"

export type RecEvent = { event?: string; t?: number; s?: number; sid?: string; [key: string]: unknown }

export type RecStep = {
  /** The same while the person goes on typing in one field. */
  key: string
  t: number
  /** When it was last changed. */
  until: number
  argv: string[]
  /** A step nobody can replay as recorded: its line in the file is a comment that says what is missing. */
  todo?: string
  label: string
  said?: string
  asks?: AskRule
  /** The address or the app it happened in. */
  where?: string
  /** The page or the app went on changing after it, so the next step waits. */
  settle: boolean
  /** Where the control was on the screen, and the page and the window it was in, in points. */
  at?: { box: Box; page?: Box; window: Box }
  masked?: boolean
  native?: boolean
  net: NetLine[]
  notes: string[]
}

const str = (v: unknown): string => typeof v === "string" ? v : ""
const TEXT_ROLES = new Set(["textbox", "searchbox", "spinbutton"])
const CAUSED_MS = 5000
const DOUBLE_MS = 700
const MASKED = /^\*\*\*.*\*\*\*$/s
/** Keys that only move or edit text: the field's own value already says the result. */
const EDITING = /^(?:(?:Shift|Alt|Meta|Control)\+)*(?:Backspace|Delete|Home|End|Arrow\w+|[acvxz])$/i
const MODIFIER = /(?:^|\+)(?:Shift|Control|Alt|AltGraph|Meta|CapsLock|Fn|Dead|Process|Unidentified)$/

/** An address a page was at, without the values that let someone in. */
const at = (url: string): string => maskUrl(url.slice(0, 2000))

/** "Command+Shift+S" on a Mac, "Ctrl+S" elsewhere. */
export function keyWords(kc: string, platform = process.platform): string {
  const words = platform === "darwin" ? { Meta: "Command", Alt: "Option", Control: "Control" } : { Meta: platform === "win32" ? "Windows" : "Super", Alt: "Alt", Control: "Ctrl" }
  return kc.replace(/\b(Meta|Alt|Control)(?=\+)/g, m => words[m as "Meta"]).replace(/\+ $/, "+Space").replace(/\+([a-z])$/, (_, c: string) => `+${c.toUpperCase()}`)
}

function boxOf(ev: RecEvent): Pick<RecStep, "at"> {
  const b = ev.box as number[] | undefined
  if (!Array.isArray(b) || b.length !== 10 || !b[4] || !b[5]) return {}
  const [x, y, w, h, pageW, pageH, sides, bars, left, top] = b
  const page = { x: left + sides / 2, y: top + bars, w: pageW, h: pageH }
  return { at: { box: { x: page.x + x, y: page.y + y, w, h }, page, window: { x: left, y: top, w: pageW + sides, h: pageH + bars } } }
}

const targetId = (ev: RecEvent): string => str(ev.q) || str(ev.sel) + (ev.nth ?? "") || `${str(ev.r)}:${str(ev.n)}:${str(ev.ref)}`
const fieldId = (ev: RecEvent): string => `${str(ev.doc)} ${targetId(ev)}`

/** The steps of one browser recording. `skipSynthetic` is off when the person did nothing: then an agent's own clicks are the recording. */
export function browserSteps(events: RecEvent[]): RecStep[] {
  const ACTS = new Set(["click", "dblclick", "rclick", "input", "change", "key", "submit"])
  const person = events.some(e => ACTS.has(str(e.event)) && e.tr !== false)
  const list = events.filter(e => !(person && ACTS.has(str(e.event)) && e.tr === false)).sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.s ?? 0) - (b.s ?? 0))
  const steps: RecStep[] = []
  /** The value each field was left with. */
  const values = new Map<string, string>()
  const lists = new Set(list.filter(e => e.event === "change" && e.kind === "select").map(fieldId))
  let url = str(list.find(e => e.event === "mon_start")?.url)
  let typing: { id: string; step: RecStep } | undefined

  const add = (ev: RecEvent, argv: string[], more: Partial<RecStep> = {}): RecStep => {
    const step: RecStep = {
      key: `${str(ev.sid)}:${str(ev.doc)}:${ev.s ?? ev.t}`, t: ev.t ?? 0, until: ev.t ?? 0, argv, label: argv.length ? labelFor(argv) : "", settle: false, net: [], notes: [],
      where: url ? at(url) : undefined, ...(argv.length ? { asks: askRule(argv, Array.isArray(ev.fb) ? ev.fb.map(String) : []) } : {}), ...boxOf(ev), ...more,
    }
    steps.push(step)
    typing = undefined
    return step
  }
  const nameless = (ev: RecEvent): string => str(ev.n) || str(ev.r) || "something"

  /** `click "button:Save"`, or by selector, or nothing that would find it again. */
  const press = (ev: RecEvent, verb: "click" | "dblclick" | "rightclick"): RecStep => {
    if (ev.q) return add(ev, [verb, str(ev.q)])
    // The selector does not say "Delete", and the person saw that it does.
    const asks = ev.n ? askRule(["click", `${str(ev.r) || "button"}:${str(ev.n)}`]) : undefined
    if (ev.sel && verb === "click") return add(ev, ["click", "--selector", str(ev.sel), ...(ev.nth ? ["--nth", String(ev.nth)] : [])], { ...(asks ? { asks } : {}), label: ev.n ? labelFor(["click", `${str(ev.r)}:${str(ev.n)}`]) : `Choose the ${str(ev.r) || "control"} without a name` })
    return add(ev, [], { todo: `enter this click by hand: ${nameless(ev)} has no name that finds it again`, label: `${verb === "click" ? "Choose" : verb === "dblclick" ? "Double-click" : "Right-click"} ${nameless(ev)}` })
  }

  for (let i = 0; i < list.length; i++) {
    const ev = list[i], t = ev.t ?? 0, last = steps.at(-1)
    switch (ev.event) {
      case "click": {
        if (ev.ni) break
        const next = list.slice(i + 1).find(e => e.event === "change" || e.event === "input" || e.event === "click")
        // A click into a field, on a list that then gets a value, or on a box that then is ticked: the value says it.
        if (TEXT_ROLES.has(str(ev.r))) break
        // The click on a page's own list comes after the choice, the one on a slider after its value.
        if (lists.has(fieldId(ev)) || (ev.r === "slider" && values.has(fieldId(ev)))) break
        if (next && next.event !== "click" && targetId(next) === targetId(ev) && ["select", "checkbox", "radio", "file"].includes(str(next.kind))) break
        if (ev.r === "checkbox" || ev.r === "radio" || str(ev.r) === "combobox") {
          if (list.slice(i + 1).some(e => e.event === "change" && targetId(e) === targetId(ev) && (e.t ?? 0) - t < 300_000 && ["select", "checkbox", "radio"].includes(str(e.kind)))) break
        }
        press(ev, "click")
        break
      }
      case "dblclick": {
        while (steps.at(-1)?.argv[0] === "click" && t - steps.at(-1)!.t < DOUBLE_MS && steps.at(-1)!.argv.includes(str(ev.q) || str(ev.sel))) steps.pop()
        if (!ev.ni) press(ev, "dblclick")
        break
      }
      case "rclick": if (!ev.ni) press(ev, "rightclick"); break
      case "input": case "change": {
        const id = fieldId(ev), value = str(ev.v)
        if (ev.ni) break
        const kind = str(ev.kind)
        if (kind === "checkbox" || kind === "radio") {
          if (ev.event !== "change") break
          if (ev.q) add(ev, ["check", str(ev.q), value === "true" ? "true" : "false"])
          else press(ev, "click")
          break
        }
        if (kind === "file") {
          if (ev.event === "change") add(ev, [], { todo: `enter the file for ${nameless(ev)}: a page does not see where ${value || "it"} is kept`, label: `Attach ${value || "a file"}` })
          break
        }
        // A list says "input" without a value and then "change" with the choice. Every change is a choice, also the same one again on an emptied form.
        if (kind === "select" && ev.event !== "change") break
        // The field says its value once more when it is left. That is not another step. An input is: the next page can have a field of the same name.
        if (ev.event === "change" && kind !== "select" && values.get(id) === value && typing?.id !== id) break
        values.set(id, value)
        if (MASKED.test(value)) {
          const step = typing?.id === id ? typing.step : add(ev, [], { todo: `type into ${str(ev.q) || nameless(ev)}: what was typed is hidden and was not recorded`, label: `Type the hidden value in ${nameless(ev)}`, masked: true })
          step.until = t
          typing = { id, step }
          break
        }
        const target = str(ev.q)
        const cut = value.length > 2000
        const argv = kind === "select" ? ["select", target, value] : ["type", target, ...(value.startsWith("-") ? ["--"] : []), value]
        const label = kind === "select" && ev.opt ? labelFor(["select", target, str(ev.opt)]) : labelFor(argv)
        const sure = target && !cut ? { argv, label, todo: undefined } : { argv: [], label: labelFor(["type", `${str(ev.r)}:${nameless(ev)}`, value]), todo: cut ? `enter the text for ${nameless(ev)}: it is longer than a recording keeps` : `enter the text for ${nameless(ev)}: it has no name that finds it again` }
        if (typing?.id === id) { Object.assign(typing.step, sure, { until: t }); break }
        const step = add(ev, sure.argv, { label: sure.label, todo: sure.todo })
        if (kind !== "select") typing = { id, step }
        break
      }
      case "key": {
        const kc = str(ev.kc)
        if (!kc || MODIFIER.test(kc) || /(?:^|\+)Tab$/.test(kc)) break
        const field = TEXT_ROLES.has(str(ev.r)) || str(ev.r) === "combobox"
        const edits = list.slice(i + 1).find(e => e.event === "input" || e.event === "click" || e.event === "submit" || e.event === "key")
        const edited = edits?.event === "input" && (edits.t ?? 0) - t < 150
        if (edited || (field && (isTypedCharacter(kc) || (EDITING.test(kc) && !/Arrow(?:Up|Down)$/.test(kc))))) break
        // Copying changes nothing on the page.
        if (/^(?:Meta|Control)\+c$/i.test(kc)) break
        add(ev, ["keys", kc], { label: `Press ${keyWords(kc)}` })
        break
      }
      case "nav": {
        const typ = str(ev.typ), to = str(ev.u)
        if (to) url = to
        if (typ !== "hard" && typ !== "reload") { if (last) last.settle = true; break }
        const caused = last && t - last.until < CAUSED_MS && typ === "hard" && !["typed", "generated", "keyword", "auto_bookmark"].includes(str(ev.tt))
        const redirect = Array.isArray(ev.tq) && ev.tq.some(q => /redirect/.test(String(q)))
        if (caused || (redirect && last)) { last!.settle = true; break }
        // A browser's own page, such as an empty new tab, is nowhere a replay can go or needs to.
        if (/^https?:/.test(to)) add(ev, ["navigate", to], { settle: true, where: at(to) })
        break
      }
      case "mon_attach": {
        const to = str(ev.u)
        if (to) url = to
        if (ev.reason !== "child_tab" || !/^https?:/.test(to)) break
        // A link that opened a tab of its own is the same act: replayed, it would open a second one. A button can have sent something too, so it stays.
        const link = last && t - last.until < CAUSED_MS && last.argv[0] === "click" && /^link:/.test(last.argv[1])
        if (link) steps.pop()
        add(ev, ["tab", "new", to], { settle: true, where: at(to), label: link ? last.label : labelFor(["tab", "new", to]) })
        break
      }
      case "mut": if (last) last.settle = true; break
      case "fetch": case "xhr": {
        const line: NetLine = { method: str(ev.m) || "GET", url: maskUrl(str(ev.u)), status: Number(ev.st) || 0 }
        if (last && t - last.until < 30_000) last.net.push(line)
        break
      }
    }
  }
  // A letter typed where there is no field is a page's own shortcut, or nothing at all: then nothing on the page changed.
  return steps.filter(s => s.settle || s.argv[0] !== "keys" || !isTypedCharacter(s.argv[1]))
}

/** Sentences said while recording, each with the step nearest to it in time. */
export function addSpeech(steps: RecStep[], said: RecEvent[]): void {
  for (const s of said) {
    const text = str(s.text).trim(), t = s.t ?? 0
    if (s.event !== "speech_segment" || s.isFinal !== true || !text || !steps.length) continue
    const near = steps.reduce((a, b) => Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)
    near.said = near.said ? `${near.said} ${text}` : text
  }
}

/** Things that happened outside the page or the app, each as a note on the step before it. */
export function addNotes(steps: RecStep[], events: RecEvent[]): void {
  for (const ev of events) {
    const t = ev.t ?? 0, step = steps.findLast(s => s.t <= t) ?? steps[0]
    if (!step) return
    const text = str(ev.text) || str(ev.n) || str(ev.title)
    const words = ev.event === "clipboard" ? `Copied${ev.length !== undefined ? ` ${ev.length} characters` : text ? `: ${text}` : " something"}`
      : ev.event === "file_change" ? `File changed: ${str(ev.path).split("/").pop()}`
      : ev.event === "notification" ? `Notification: ${text || str(ev.name) || str(ev.app)}`
      : ev.event === "error" || ev.event === "console" ? `Console: ${text || str(ev.message)}` : ""
    const line = maskSecrets(words).slice(0, 200)
    if (line && step.notes.length < 5 && !step.notes.includes(line)) step.notes.push(line)
  }
}

/** The lines of the macro file for these steps: marks, command, and a wait where the page went on changing. */
export function stepLines(steps: RecStep[], lines: { marks: (s: RecStep) => string[] }): string[] {
  return steps.flatMap(s => [
    ...lines.marks(s),
    s.todo ? `# TODO: ${s.todo.replace(/\s+/g, " ")}` : commandLine(s.argv),
    ...(s.settle && !s.native ? ["interceptor wait-stable"] : []),
  ])
}

/**
 * Words on the page now that were not there before the last step, as a finish to check for: "Sent for approval".
 * A number in them is different the next time, so the words end before it.
 */
export function finishText(before: string, after: string): string | undefined {
  const lines = (s: string): string[] => s.split(/\n+/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean)
  const known = new Set(lines(before))
  for (const line of lines(after)) {
    if (known.has(line) || line.length > 200) continue
    const cut = sameNextTime(line)
    if (cut && !before.includes(cut)) return cut
  }
  return undefined
}

export function sameNextTime(line: string): string | undefined {
  let text = line.replace(/\s+/g, " ").trim().slice(0, 120)
  const number = text.search(/\S*\d/)
  if (number >= 0) {
    text = text.slice(0, number)
    const whole = text.search(/[.!?](?=[^.!?]*$)/)
    if (whole >= 7) text = text.slice(0, whole)
  }
  text = text.replace(/[\s.,:;#$€£(-]+$/, "")
  return text.length >= 6 && /\p{L}{3}/u.test(text) ? text : undefined
}
