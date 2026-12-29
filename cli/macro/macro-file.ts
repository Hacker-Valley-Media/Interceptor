/**
 * cli/macro/macro-file.ts: what a macro's text says beyond its commands.
 *
 * The file is a plan `interceptor run` plays as it is. Everything here sits in comments:
 *
 *   # Title: File weekly expenses                 in the header, with # Goal:, # App:, # Done when:
 *   # Keep: steps|pictures|video
 *   # Browser: main                             the connected browser it was recorded in
 *   # Also: network                             a run keeps the requests each step caused
 *   # Input: amount | Amount | 18.40              an input: id, label, saved value
 *
 *   #: label Type the amount                      before a step
 *   #: said it's always meals
 *   #: ask            (or `#: no-ask`, when the person turned the question off)
 *   interceptor type "textbox:Amount" "{{amount}}"
 *
 * Which steps ask first is decided from the command by the rule in `askRule`, for every file. The marks
 * only add a question or record that the person took one away.
 */
import { commandWord } from "../commands/run"
import { buildFilteredArgs } from "../global-flags"
import { COMMAND_SPECS } from "../manifest"
import { classify } from "../mcp/tiers"
import { FLAG_INVENTORY, normalizeArgsSplit } from "../normalize"
import { parseMacroHeader, type MacroHeader } from "../../shared/macros"
import { planProblems } from "../../shared/plan-safety"
import { ansiWord, quoteArg, splitLine } from "../../shared/plan-words"

export type Level = "steps" | "pictures" | "video"
export const LEVELS: readonly Level[] = ["steps", "pictures", "video"]
export type MacroInput = { id: string; label: string; value: string }
/** `yes` is the word on the main button, `why` finishes "It asks first because …". */
export type AskRule = { yes: string; why: string }
export type MacroStep = {
  /** The number people see. Opening the first page and waiting have none. */
  n?: number
  /** 1-based line in the file. */
  line: number
  text: string
  /** Empty for a step the recording could not write as a command (`# TODO:`). */
  argv: string[]
  /** As written before the step; `stepLabel` falls back to words made from the command. */
  label?: string
  said?: string
  mark?: "ask" | "no-ask"
  /** Ids of the declared inputs this step uses. */
  inputs: string[]
  problem?: string
}
export type MacroFile = Partial<MacroHeader> & {
  title?: string; goal?: string; app?: string; browser?: string; keep?: Level; network?: boolean; doneWhen?: string; inputs: MacroInput[]; steps: MacroStep[]
}

const INPUT_ID = /^[A-Za-z0-9][\w-]{0,39}$/
const SLOT = /\{\{([A-Za-z0-9][\w-]{0,39})\}\}/g
const HEADER = /^# (Title|Goal|App|Browser|Keep|Also|Done when|Input): ?(.*)$/s
const MARK = /^#: (label|said|ask|no-ask)(?: (.*))?$/s
const TODO = /^# TODO: (?:type|enter) /

/** One line, without the marks that reorder text on screen. */
const oneLine = (s: string): string => s.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]+/gu, " ").trim()

// ---- reading ---------------------------------------------------------------

function readInput(rest: string): MacroInput | undefined {
  const m = /^(\S+) \| (.*?) \|(?: (.*))?$/s.exec(rest)
  if (!m || !INPUT_ID.test(m[1])) return undefined
  const raw = m[3] ?? ""
  let value = raw
  // A value with a line break, or one that would lose a space at its end, is written as $'...'.
  if (raw.startsWith("$'")) { try { value = splitLine(raw)[0] ?? "" } catch {} }
  return { id: m[1], label: m[2].trim() || m[1], value }
}

export function readMacroFile(text: string): MacroFile {
  const file: MacroFile = { ...parseMacroHeader(text), inputs: [], steps: [] }
  const problems = new Map(planProblems(text, "macro").map(p => [p.line, p.message]))
  const slots: string[][] = []
  let marks: Pick<MacroStep, "label" | "said" | "mark"> = {}
  let n = 0
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim(), line = i + 1
    if (!t) return
    const mark = MARK.exec(t)
    if (mark) {
      if (mark[1] === "ask" || mark[1] === "no-ask") marks.mark = mark[1]
      else if (mark[2]?.trim()) marks[mark[1] as "label" | "said"] = mark[2].trim()
      return
    }
    const todo = TODO.test(t)
    if (t.startsWith("#") && !todo) {
      const h = file.steps.length ? null : HEADER.exec(raw)
      if (!h) return
      const value = h[2].trim()
      if (h[1] === "Input") {
        const input = readInput(h[2])
        if (input && !file.inputs.some(x => x.id === input.id)) file.inputs.push(input)
      } else if (h[1] === "Keep") { if (LEVELS.includes(value as Level)) file.keep = value as Level }
      else if (h[1] === "Also") file.network = value === "network"
      else if (value) file[({ Title: "title", Goal: "goal", App: "app", Browser: "browser", "Done when": "doneWhen" } as const)[h[1] as "Title"]] = value
      return
    }
    let argv: string[] = []
    if (!todo) {
      try { argv = splitLine(t) } catch (err) { throw new Error(`line ${line}: ${(err as Error).message}`) }
      if (argv[0] === "interceptor") argv.shift()
      if (argv[0] === "expect") argv[0] = "verify"
      if (!argv.length) return
    }
    slots.push([...new Set(argv.flatMap(w => [...w.matchAll(SLOT)].map(m => m[1])))])
    file.steps.push({ ...(isPlumbing(argv, file.steps.length) ? {} : { n: ++n }), line, text: t, argv, ...marks, inputs: [], ...(problems.has(line) ? { problem: problems.get(line) } : {}) })
    marks = {}
  })
  file.steps.forEach((s, i) => { s.inputs = slots[i].filter(id => file.inputs.some(x => x.id === id)) })
  return file
}

/** Opening the first page, and waiting: the macro does them, the person did not. */
function isPlumbing(argv: string[], index: number): boolean {
  const command = commandWord(argv) ?? ""
  return ["wait", "wait-stable", "wait_for"].includes(command) || (index === 0 && command === "tab" && argv[argv.indexOf("tab") + 1] === "new")
}

// ---- writing ---------------------------------------------------------------

export function inputLine(i: MacroInput): string {
  if (!INPUT_ID.test(i.id)) throw new Error(`input id '${i.id.slice(0, 40)}' is not allowed: use letters, digits, - and _`)
  const plain = i.value === oneLine(i.value) && !i.value.startsWith("$'")
  return `# Input: ${i.id} | ${oneLine(i.label).replaceAll("|", "/") || i.id} | ${plain ? i.value : ansiWord(i.value)}`.trimEnd()
}

/** The header lines this file adds to `formatMacro`'s, in one order. */
export function headerLines(h: Pick<MacroFile, "title" | "goal" | "app" | "browser" | "keep" | "network" | "doneWhen"> & { inputs?: MacroInput[] }): string[] {
  const one = (key: string, value?: string): string[] => value && oneLine(value) ? [`# ${key}: ${oneLine(value)}`] : []
  return [...one("Title", h.title), ...one("Goal", h.goal), ...one("App", h.app), ...one("Browser", h.browser), ...one("Keep", h.keep), ...one("Also", h.network ? "network" : undefined), ...(h.inputs ?? []).map(inputLine), ...one("Done when", h.doneWhen)]
}

/** The words before a step. */
export function markLines(s: { label?: string; said?: string; mark?: "ask" | "no-ask" }): string[] {
  return [
    ...(s.label && oneLine(s.label) ? [`#: label ${oneLine(s.label)}`] : []),
    ...(s.said && oneLine(s.said) ? [`#: said ${oneLine(s.said)}`] : []),
    ...(s.mark ? [`#: ${s.mark}`] : []),
  ]
}

/** A command as one line of the file that reads back as the same words. */
export function commandLine(argv: string[]): string {
  const bare = (w: string, i: number): boolean => i === 0 || /^--?[a-z][\w-]*$/.test(w) || w === "--" || (i === 1 && /^[a-z][a-z-]*$/.test(w) && ["tab", "window", "macos", "desktop", "ios"].includes(argv[0]))
  return ["interceptor", ...argv.map((w, i) => bare(w, i) ? w : quoteArg(w))].join(" ")
}

// ---- inputs ----------------------------------------------------------------

const natives = new Set(["macos", "desktop", "ios"])

/**
 * The step's words with its inputs filled in. It works on words, after the line was split, so a value is
 * always one word. A value may still look like a flag, so where the command reads flags anywhere, everything
 * that is not a flag goes behind `--`. Only names the header declares are replaced, once.
 */
export function fillInputs(argv: string[], values: Record<string, string>): string[] {
  const has = (w: string): boolean => [...w.matchAll(SLOT)].some(m => Object.hasOwn(values, m[1]))
  const fill = (w: string): string => w.replace(SLOT, (all, id: string) => Object.hasOwn(values, id) ? values[id] : all)
  if (!argv.some(has)) return argv
  const flagLike = (words: string[]): void => {
    const bad = words.find(w => has(w) && /^-(-|h$)/.test(fill(w)))
    if (bad) throw new Error(`the value for ${bad} starts with a dash, which '${argv.slice(0, natives.has(argv[0]) ? 2 : 1).join(" ")}' would read as an option`)
  }
  if (argv.some(w => fill(w).includes("\0"))) throw new Error("a value cannot hold a NUL character")
  if (!(argv[0] in FLAG_INVENTORY.value)) {
    flagLike(argv)
    return argv.map(fill)
  }
  const { argv: sorted, positionalCount } = normalizeArgsSplit(argv)
  const flags = sorted.slice(1 + positionalCount)
  flagLike(flags)
  return [sorted[0], ...flags.map(fill), "--", ...sorted.slice(1, 1 + positionalCount).map(fill)]
}

// ---- what a macro may hold -------------------------------------------------

/** Every command there is, by the manifest's list. `expect` is how a script spells `verify`. */
const KNOWN = new Set(["help", "expect", ...COMMAND_SPECS.flatMap(s => [s.name, ...(s.aliases ?? []).map(a => a.name)]).map(name => name.split(" ")[0])])

/** Why a line has no place in a macro at all, or undefined. */
export function refusal(argv: string[]): string | undefined {
  const command = commandWord(argv) ?? argv[0] ?? ""
  const after = argv.slice(argv.indexOf(command) + 1)
  const verb = natives.has(command) ? commandWord(after) ?? "" : command
  if (["macro", "run"].includes(verb)) return "a macro cannot run another macro or script"
  if (verb === "live") return "a macro cannot start or steer Interceptor Live"
  if (verb === "mcp") return "a macro cannot start the agent server"
  if (!KNOWN.has(command)) return `'${command.slice(0, 40)}' is not an interceptor command, and a macro runs nothing else`
  return undefined
}

const ASK_WORDS: Record<string, string> = Object.fromEntries(Object.entries({
  submit: "submits submitting submission", send: "sends sending resend", pay: "pays paying payment", buy: "buys buying",
  order: "ordering", purchase: "purchases purchasing", checkout: "", transfer: "transferring", delete: "deletes deleting deletion",
  remove: "removes removing removal", publish: "publishes publishing republish unpublish", post: "posting repost", share: "sharing reshare",
  invite: "inviting invitation", sell: "sells selling", trade: "trading", withdraw: "withdraws withdrawing withdrawal", donate: "donates donating donation",
  subscribe: "subscribing", approve: "approves approving approval", merge: "merging", deploy: "deploys deploying", refund: "refunding", erase: "erasing", trash: "", confirm: "confirms confirming confirmation", signout: "logout signoff logoff",
}).flatMap(([word, forms]) => [word, ...forms.split(" ").filter(Boolean)].map(form => [form, word])))
/** "Sort order" and "Order number" name a thing; "Place order" and "Order now" do it. */
const ORDER_AS_NOUN = /(?:sort|sorting|display|list|page|row|column|tab|ascending|descending|reverse|alphabetical|random) order|order (?:by|number|no|id|date|history|details|status|summary|total|type)\b/
/** A person presses these. Typing into a field called "Order number" sends nothing. */
const PRESSES = new Set(["click", "dblclick", "rightclick", "act", "menu", "tap", "press", "click-at", "drag", "scene"])
const FIELD_ROLES = /^(?:textbox|searchbox|combobox|spinbutton|slider|listbox|input|textarea|AXText\w+|AXComboBox|AXSearchField):/i

/** Shortcuts that send or delete in Mac apps and web mail, whatever the page or menu calls it. */
const SHORTCUTS: Array<[string, RegExp]> = [["delete", /^(?:cmd|command|meta)\+(?:(?:shift|option|alt)\+)*(?:delete|backspace)$/], ["send", /^(?:(?:cmd|command|meta)\+shift|shift\+(?:cmd|command|meta))\+d$|^(?:cmd|command|meta|ctrl|control)\+(?:enter|return)$/]]

/** The word in a control's name that says pressing it has a consequence, or undefined. Whole words only. */
export function askWord(name: string): string | undefined {
  const words = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const joined = words.join(" ")
  for (const [i, w] of words.entries()) {
    const two = w + (words[i + 1] ?? "")
    const hit = Object.hasOwn(ASK_WORDS, w) ? ASK_WORDS[w] : /^(?:sign|log)(?:out|off)$|^checkout$/.test(two) ? ASK_WORDS[two] : undefined
    if (hit && !(hit === "order" && ORDER_AS_NOUN.test(joined))) return hit === "signout" ? "sign out" : hit
  }
  return undefined
}

/**
 * Whether a step waits for a person, by rule and never by an agent's judgement. `formButtons` are the names of the
 * buttons of the form an Enter goes to: the recorder knows them, a file does not, so it writes `#: ask` for that case.
 */
export function askRule(words: string[], formButtons: string[] = []): AskRule | undefined {
  // As the command itself reads them: `ios --json eval` is `ios eval`.
  const argv = buildFilteredArgs(words)
  const command = commandWord(argv) ?? ""
  const at = argv.indexOf(command)
  const native = natives.has(command)
  const verb = native ? argv[at + 1] ?? "" : command
  const args = argv.slice(at + (native ? 2 : 1))
  const say = (word: string, why: string): AskRule => ({ yes: word[0].toUpperCase() + word.slice(1), why })
  if (native && verb.startsWith("-")) return { yes: "Run it", why: `it is not certain what ${command} does with ${verb.slice(0, 40)} in front` }

  const surfaces = native ? [command as "macos" | "desktop" | "ios"] : ["browser", "local"] as const
  const tiers = surfaces.map(s => classify(s, verb, args).tier)
  // `batch` takes any list of actions, code among them.
  if (tiers.includes("exec") || verb === "batch") return { yes: "Run it", why: `it runs code or another program (${[native ? command : "", verb].filter(Boolean).join(" ")})` }
  if (tiers.includes("destructive")) return { yes: "Go ahead", why: `it changes something that cannot be undone (${[command, native ? verb : "", args[0]].filter(Boolean).join(" ").slice(0, 80)})` }

  if (verb === "type" && args.some(a => /^--(?:secret|browser-login)(?:=|$)/.test(a))) return { yes: "Sign in", why: "it types a saved login" }
  if (args.includes("--submit")) return say("submit", "it submits a form")
  if (PRESSES.has(verb)) {
    for (const target of args.filter(a => !a.startsWith("--") && !FIELD_ROLES.test(a))) {
      const word = askWord(target)
      if (word) return say(word, `it presses "${nameOf(target)}"`)
    }
  }
  if (verb === "keys") {
    for (const keys of args.filter(a => !a.startsWith("--")).map(a => a.toLowerCase())) {
      const word = /\+/.test(keys) && !/^shift\+(?:enter|return)$/.test(keys) ? SHORTCUTS.find(([, is]) => is.test(keys))?.[0] : undefined
      if (word) return say(word, `it presses ${keys}, which can ${word}`)
    }
  }
  if (verb === "keys" && args.some(a => /(?:^|\+)(?:enter|return)$/i.test(a))) {
    for (const button of formButtons) {
      const word = askWord(button)
      if (word) return say(word, `it presses Enter in a form with "${button}"`)
    }
  }
  return undefined
}

/** A press on a control nobody can name goes by its place, and another one can stand there by now. */
export const NAMELESS: AskRule = { yes: "Press it", why: "the control has no name, so nothing says what it does" }
/** Only the recorder's own words say so. Another selector may stand for a control with a name, or be written by hand. */
const nameless = (step: Pick<MacroStep, "label">, argv: string[]): boolean => argv.includes("--selector") && verbOf(argv) === "click" && /^Choose the .+ without a name$/.test(step.label ?? "")

/** Whether this step asks now: the rule on the words that will run, plus or minus what the person decided. */
export function asksFirst(step: Pick<MacroStep, "mark" | "label">, argv: string[]): AskRule | undefined {
  if (step.mark === "no-ask") return undefined
  return askRule(argv) ?? (nameless(step, argv) ? NAMELESS : step.mark === "ask" ? { yes: "Go ahead", why: "this step is set to ask" } : undefined)
}

// ---- words for a step ------------------------------------------------------

/** "button:Submit expense" is "Submit expense"; any other target is itself. */
export const nameOf = (target: string): string => /^[A-Za-z][\w-]*:(?!\/\/)(.+)$/s.exec(target)?.[1] ?? target
const VERBS = /^(?:add|apply|approve|attach|book|cancel|clear|close|compose|confirm|continue|copy|create|delete|download|duplicate|edit|export|file|filter|find|go|hide|import|invite|join|move|new|next|open|order|pay|place|post|print|publish|refresh|reject|remove|rename|reply|request|reset|resolve|run|save|schedule|search|send|set|share|show|sign|start|stop|submit|sync|transfer|turn|undo|update|upload|view)\b/i
const short = (s: string, max = 60): string => { const one = oneLine(s).replace(/\s+/g, " "); return one.length > max ? `${one.slice(0, max - 1)}…` : one }

function pageName(url: string): string {
  try { const u = new URL(url); return short(u.host + (u.pathname === "/" ? "" : u.pathname)) } catch { return short(url) }
}

/** Plain words for a command, by rule: "Type 18.40 in Amount", "Choose Meals", "Open Invoices", "Submit expense". */
export function labelFor(argv: string[]): string {
  const command = commandWord(argv) ?? ""
  const at = argv.indexOf(command)
  const native = natives.has(command)
  const verb = native ? argv[at + 1] ?? "" : command
  const rest = argv.slice(at + (native ? 2 : 1))
  const end = rest.indexOf("--")
  const words = [...(end < 0 ? rest : rest.slice(0, end)).filter(a => !a.startsWith("--")), ...(end < 0 ? [] : rest.slice(end + 1))]
  const name = short(nameOf(words[0] ?? ""))
  const role = /^([A-Za-z][\w-]*):/.exec(words[0] ?? "")?.[1].toLowerCase() ?? ""
  switch (verb) {
    case "type": {
      const flag = rest.findIndex(a => /^--(?:secret|browser-login)$/.test(a))
      if (flag >= 0) return `Type the saved login in ${name}`
      return words.length > 1 ? `Type ${short(words.slice(1).join(" ")) || "nothing"} in ${name}` : `Type ${name}`
    }
    case "click": case "tap": case "act":
      if (verb === "act" && words.length > 1) return `Type ${short(words.slice(1).join(" "))} in ${name}`
      return VERBS.test(name) ? name[0].toUpperCase() + name.slice(1) : `${["link", "tab", "menuitem"].includes(role) ? "Open" : "Choose"} ${name}`
    case "dblclick": return `Double-click ${name}`
    case "rightclick": return `Right-click ${name}`
    case "select": return `Choose ${short(words.slice(1).join(", "))} in ${name}`
    case "check": return `${words[1] === "false" ? "Untick" : "Tick"} ${name}`
    case "menu": return `Choose ${words.map(w => short(w)).join(" > ")}`
    case "keys": {
      const at = rest.findIndex(a => /^--times(?:=|$)/.test(a)), joined = at >= 0 && rest[at].includes("=")
      if (at < 0) return `Press ${short(words.join(" "))}`
      const pressed = rest.filter((a, i) => i !== at && (joined || i !== at + 1) && !a.startsWith("--"))
      return `Press ${short(pressed.join(" "))} ${joined ? rest[at].slice("--times=".length) : rest[at + 1]} times`
    }
    case "navigate": case "open": return `Open ${pageName(words[0] ?? "")}`
    case "tab": return words[0] === "new" ? `Open ${pageName(words[1] ?? "a new tab")}` : `${short(words.join(" "))}`
    case "verify": return `Check ${short(rest.map(a => a.replace(/^--/, "")).join(" "))}`
    case "scroll": return `Scroll ${short(words.join(" ")) || "down"}`
    default: return short([native ? command : "", verb, ...rest].filter(Boolean).join(" "), 80)
  }
}

/** The label to show for a step as it runs: a written one follows the value the input has this time. */
export function stepLabel(step: Pick<MacroStep, "label" | "inputs" | "argv" | "text">, inputs: MacroInput[] = [], values?: Record<string, string>): string {
  const now = values ?? Object.fromEntries(inputs.map(i => [i.id, i.value]))
  if (!step.label) return step.argv.length ? labelFor(step.argv.map(w => w.replace(SLOT, (all, id: string) => Object.hasOwn(now, id) ? now[id] : all))) : step.text.replace(/^# TODO: /, "")
  return step.inputs.reduce((label, id) => {
    const saved = inputs.find(i => i.id === id)?.value
    return saved && now[id] !== undefined && now[id] !== saved ? label.split(saved).join(short(now[id])) : label
  }, step.label)
}

// ---- changing a saved macro ------------------------------------------------

/** Step numbers are the ones people see, all counted before the change. `null` takes a line out. */
export type MacroEdits = {
  title?: string; goal?: string | null; app?: string; browser?: string | null; keep?: Level; network?: boolean; doneWhen?: string | null
  ask?: number[]; noAsk?: number[]; input?: number[]; noInput?: number[]; drop?: number[]; labels?: Record<number, string>
  /** What an input made from a step's typed value is called, when somebody found a better name than the field's. */
  inputLabels?: Record<number, string>
  /** A new target for one line of the file (an approved repair). */
  retarget?: { line: number; from: string; to: string }
}

export function editMacro(text: string, e: MacroEdits): string {
  const file = readMacroFile(text)
  const lines = text.split(/\r?\n/)
  const out: Array<string[]> = lines.map(l => [l])
  const step = (n: number): MacroStep => {
    const s = file.steps.find(x => x.n === n)
    if (!s) throw new Error(`there is no step ${n}: this macro has ${file.steps.filter(x => x.n).length} steps (see: interceptor macro show)`)
    return s
  }
  /** The lines above the step that are its own, as `readMacroFile` gives them to it: its `#:` marks, also over a blank line or a comment, and the recorder's note about its ref. */
  const own = (s: MacroStep): number[] => {
    const before = file.steps[file.steps.indexOf(s) - 1]?.line ?? 0
    return lines.flatMap((l, i) => i >= before && i < s.line - 1 && (MARK.test(l.trim()) || /^# ref e\d/.test(l)) ? [i] : [])
  }
  const remark = (s: MacroStep, change: Pick<MacroStep, "label" | "mark">): void => {
    Object.assign(s, change)
    for (const i of own(s)) if (MARK.test(lines[i].trim())) out[i] = []
    out[s.line - 1] = [...markLines(s), out[s.line - 1].at(-1)!]
  }
  const rewrite = (s: MacroStep, argv: string[]): void => { s.argv = argv; out[s.line - 1] = [...out[s.line - 1].slice(0, -1), commandLine(argv)] }
  let inputs = [...file.inputs]

  for (const [n, label] of Object.entries(e.labels ?? {})) remark(step(Number(n)), { label })
  for (const n of e.ask ?? []) remark(step(n), { mark: "ask" })
  for (const n of e.noAsk ?? []) remark(step(n), { mark: "no-ask" })
  for (const n of e.input ?? []) {
    const s = step(n)
    if (s.inputs.length) continue
    const made = inputOf(s.argv, inputs.map(i => i.id))
    if (!made) throw new Error(`step ${n} (${stepLabel(s, inputs)}) has no typed value to ask for`)
    inputs.push({ ...made.input, label: e.inputLabels?.[n] ?? made.input.label })
    rewrite(s, made.argv)
  }
  for (const n of e.noInput ?? []) {
    const s = step(n)
    const saved = Object.fromEntries(inputs.filter(i => s.inputs.includes(i.id)).map(i => [i.id, i.value]))
    if (Object.keys(saved).length) rewrite(s, fillInputs(s.argv, saved))
    s.inputs = []
  }
  if (e.retarget) {
    const s = file.steps.find(x => x.line === e.retarget!.line)
    const at = s?.argv.indexOf(e.retarget.from) ?? -1
    if (!s || at < 0) throw new Error(`line ${e.retarget.line} does not act on '${e.retarget.from}'`)
    rewrite(s, s.argv.with(at, e.retarget.to))
  }
  const dropped = new Set((e.drop ?? []).map(step))
  for (const s of dropped) for (const i of [...own(s), s.line - 1]) out[i] = []
  const left = file.steps.filter(s => !dropped.has(s))
  // One that only opens a page and checks it has none to begin with, and runs.
  if (dropped.size && !left.some(s => s.n)) throw new Error("that would leave a macro with no steps")
  inputs = inputs.filter(i => left.some(s => s.argv.some(w => w.includes(`{{${i.id}}}`))))

  const pick = <T,>(change: T | null | undefined, now: T | undefined): T | undefined => change === null ? undefined : change ?? now
  const header = headerLines({
    title: e.title ?? file.title, goal: pick(e.goal, file.goal), app: e.app ?? file.app, browser: pick(e.browser, file.browser), keep: e.keep ?? file.keep, network: e.network ?? file.network, inputs, doneWhen: pick(e.doneWhen, file.doneWhen),
  })
  // The header is written again in one place: after the last `# Macro:`-style line, before the first step.
  const first = file.steps[0].line - 1
  let last = -1
  for (let i = 0; i < first; i++) {
    if (HEADER.test(lines[i])) out[i] = []
    if (/^# (?:Macro|Start URL|Source session|Saved): /.test(lines[i])) last = i
  }
  if (last >= 0) out[last].push(...header)
  else out.unshift(header)
  return out.flat().join("\n")
}

/** What a command does: `click`, also of `macos click` and behind global flags. */
export const verbOf = (argv: string[]): string => { const words = buildFilteredArgs(argv), command = commandWord(words) ?? ""; return natives.has(command) ? words[words.indexOf(command) + 1] ?? "" : command }

/** A typed value turned into an input: named after its field, with an id no other input has. */
export function inputOf(argv: string[], taken: string[] = []): { input: MacroInput; argv: string[] } | undefined {
  const command = commandWord(argv) ?? "", verb = verbOf(argv)
  if (!["type", "select", "act"].includes(verb) || argv.some(a => /^--(?:secret|browser-login)/.test(a))) return undefined
  const from = argv.indexOf(verb) + 1
  const end = argv.indexOf("--")
  const words = argv.map((w, i) => ({ w, i })).slice(from).filter(({ w, i }) => {
    if (end >= 0 && i > end) return true
    return !w.startsWith("--") && !["--app", "--pid", "--window", "--context"].includes(argv[i - 1])
  })
  // Text typed into whatever has the cursor in a Mac app.
  if (words.length === 1 && natives.has(command) && verb === "type") words.unshift({ w: "text:Text", i: -1 })
  // Typed text left as several bare words is one value to the command, but not one word here.
  if (words.length !== 2) return undefined
  const [target, value] = words
  const label = short(nameOf(target.w))
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "value"
  let id = base
  for (let k = 2; taken.includes(id); k++) id = `${base}-${k}`
  return { input: { id, label, value: value.w }, argv: argv.with(value.i, `{{${id}}}`) }
}
