/**
 * shared/plan-safety.ts — steps of a replay plan that cannot be replayed as
 * written, found from the plan's text before any step runs.
 *
 * A plan from `monitor export --plan` carries three kinds of step a replay
 * cannot honour: an action on a recorded element ref, which a fresh page can
 * number differently; a masked field (password, card number) whose value was
 * never recorded; and a step aimed at a recorded tab, group or context, which
 * does not exist in the run that replays it. Running past them would act on the
 * wrong element or report success without doing the step, so they stop the run
 * and name the line.
 */
import { splitLine } from "./plan-words"

export type PlanProblem = { line: number; kind: "ref" | "manual" | "scope" | "place"; message: string }

/** A saved macro is always checked strictly; a plain `run` script only where the text says it was recorded. */
export type PlanMode = "macro" | "recorded"

const REF_ACTIONS = new Set(["click", "dblclick", "rightclick", "type", "act", "check", "select", "focus", "hover", "drag"])
const REF_RE = /^\[?e\d+(?:_\d+)?(?:\]|\||$)/
const SCOPE_VALUE_FLAGS = new Set(["--tab", "--context", "--group", "--frame", "--group-color"])
const SCOPE_BOOL_FLAGS = new Set(["--any-tab", "--shared-group"])
const RECORDED_HEADER = /^# Replay plan for session /m

export const isRecordedPlan = (text: string): boolean => RECORDED_HEADER.test(text)

/** Words of a step with leading `interceptor` dropped; undefined when the line is not parseable. */
function words(line: string): string[] | undefined {
  try {
    const w = splitLine(line)
    return w[0] === "interceptor" ? w.slice(1) : w
  } catch { return undefined }
}

/** The command word and its arguments with the global flags taken out; `scoped` names the ones that aim the step. */
function stepShape(argv: string[]): { command?: string; args: string[]; scoped: string[] } {
  const args: string[] = []
  const scoped: string[] = []
  let command: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], name = a.split("=", 1)[0]
    // `--` ends the flags: what follows is text, even when it spells a flag.
    if (a === "--" && command !== undefined) { args.push(...argv.slice(i + 1)); break }
    if (SCOPE_VALUE_FLAGS.has(name)) { scoped.push(name); if (!a.includes("=")) i++; continue }
    if (SCOPE_BOOL_FLAGS.has(a)) { scoped.push(a); continue }
    if (a === "--json" || a === "--ws") continue
    if (command === undefined) command = a
    else args.push(a)
  }
  return { command, args, scoped }
}

/** The flags of these actions that take a value; the command line's own table (test/plan-safety.test.ts holds them together). */
const ACTION_VALUE_FLAGS = new Set(["--at", "--browser", "--browser-login", "--duration", "--from", "--secret", "--steps", "--times", "--to", "--nth", "--selector", "--filter", "--keys", "--limit", "--timeout", "--tree-format", "--until", "--dialog", "--dialog-text", "--dialog-match"])

const MAC_SCOPE = new Set(["--window", "--pid"])

/** A Mac step that would act on whatever is in that place, or under that number, the next time. */
function macProblem(args: string[]): { kind: PlanProblem["kind"]; why: string } | undefined {
  const [verb, target = ""] = args
  if (!["click", "type", "keys", "scroll", "drag", "act"].includes(verb)) return undefined
  if (verb === "drag" || (verb === "click" && (/^-?\d+(?:\.\d+)?,-?\d+/.test(target) || !target || target.startsWith("--")))) return { kind: "place", why: "acts on a place on the screen, where something else can be the next time; use the control's name, such as AXButton:Save" }
  // `type e3` types those two letters. With a saved secret, e3 is the field.
  if (REF_RE.test(target) && (verb !== "type" || args.some(a => /^--secret(?:=|$)/.test(a)) || (args[2] !== undefined && !args[2].startsWith("--"))) || args.includes("--ref")) return { kind: "ref", why: "acts on a recorded element ref, which can be a different element on replay; use the control's name, such as AXButton:Save" }
  if (args.some(a => MAC_SCOPE.has(a.split("=", 1)[0]))) return { kind: "scope", why: "aims at a recorded window or process, which does not exist in the run that replays it; use --app" }
  return undefined
}

/** The element a step acts on: the first word that is no flag and no flag's value, as the command line reads `click --trusted e3` and `type --secret=pw e3`. */
function targetOf(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (ACTION_VALUE_FLAGS.has(args[i])) i++
    else if (!args[i].startsWith("--")) return args[i]
  }
  return ""
}

export function planProblems(text: string, mode: PlanMode): PlanProblem[] {
  const out: PlanProblem[] = []
  const lines = text.split(/\r?\n/)
  let refMarker = false
  lines.forEach((raw, i) => {
    const line = i + 1
    const t = raw.trim()
    if (!t) return
    if (t.startsWith("#")) {
      refMarker = /^# ref e\d+(?:_\d+)? \(no accessible name\)/.test(t)
      const manual = /^# TODO: (type|enter) (.*)$/.exec(t)
      if (manual) out.push({ line, kind: "manual", message: `line ${line} needs input that was not recorded (${manual[2].slice(0, 120)}): a replay cannot supply it` })
      return
    }
    const fromMarker = refMarker
    refMarker = false
    const argv = words(t)
    if (!argv?.length) return
    const { command, args, scoped } = stepShape(argv)
    const target = command && REF_ACTIONS.has(command) ? targetOf(args) : ""
    if (target && REF_RE.test(target) && (mode === "macro" || fromMarker)) {
      out.push({ line, kind: "ref", message: `line ${line} (${command} ${target}) acts on a recorded element ref, which can match a different element on replay; record it again on a page where the element has an accessible name, or replace it with a role:name target` })
    }
    const mac = mode === "macro" && command === "macos" ? macProblem(args) : undefined
    if (mac) out.push({ line, kind: mac.kind, message: `line ${line} (${t.slice(0, 80)}) ${mac.why}` })
    const recordedTab = mode === "macro" ? scoped.length > 0 : scoped.includes("--tab")
    const tabCommand = command === "tab" && ["switch", "close", "keepalive", "duplicate"].includes(args[0] ?? "") && /^\d+$/.test(args[1] ?? "")
    if (recordedTab || tabCommand) {
      out.push({ line, kind: "scope", message: `line ${line} (${t.slice(0, 80)}) aims at a recorded tab, group or context, which does not exist in the run that replays it; a macro runs in the tab and group it is started in` })
    }
  })
  return out
}

/** The first problem as the error a run or save refuses with, or undefined for a clean plan. */
export function firstPlanProblem(text: string, mode: PlanMode, subject: string): string | undefined {
  const [first, ...rest] = planProblems(text, mode)
  if (!first) return undefined
  return `${subject} cannot run: ${first.message}${rest.length ? ` (and ${rest.length} more step${rest.length === 1 ? "" : "s"}: ${rest.slice(0, 3).map(p => `line ${p.line}`).join(", ")}${rest.length > 3 ? ", ..." : ""})` : ""}`
}
