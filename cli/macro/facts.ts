/**
 * cli/macro/facts.ts: what changes with every run, kept beside the macro so that running never rewrites it,
 * and the rows `macro list` and `macro show` give.
 *
 *   <name>.json   how often it ran, when, with what result; <name>.jpg   the last picture
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { listMacros, macroPath, macrosDir, readMacro } from "../../shared/macros"
import { asksFirst, commandLine, fillInputs, readMacroFile, stepLabel, type Level, type MacroFile, type MacroInput } from "./macro-file"
import { happened, readRecord, type Picture, type Spot } from "./sealed-records"

export type RunResult = "done" | "finished" | "not confirmed" | "stopped" | "failed"
export type Facts = {
  uses: number
  /** A run reached its finish check, or the person said a result was right. */
  tried: boolean
  lastRun?: string
  lastResult?: RunResult
  lastRecord?: string
  /** The record of the recording it was made from. */
  recording?: string
  bundleId?: string
  /** Where the last step's control is in the last picture. */
  shot?: Spot
  /** The tab a run that ended done opened. The next run closes it before it opens its own. */
  lastTab?: { tab: number; url: string; group?: string; context?: string }
  /** The tab a run that failed or was stopped was in. `--from` goes on there and nowhere else. */
  leftTab?: { tab: number; group?: string }
  /** The browser it was recorded in, also one that has no name and so is not in the macro. */
  recordedIn?: string
}

const factsPath = (name: string): string => join(macrosDir(), `${name}.json`)
const picturePath = (name: string): string => join(macrosDir(), `${name}.jpg`)

export function readFacts(name: string): Facts {
  let saved: Partial<Facts> = {}
  try { saved = JSON.parse(readFileSync(factsPath(name), "utf8")) ?? {} } catch {}
  return { ...saved, uses: Number.isSafeInteger(saved.uses) ? saved.uses! : 0, tried: saved.tried === true }
}

/** A macro removed or renamed while it ran gets nothing: its facts would belong to no macro. */
export function writeFacts(name: string, change: Partial<Facts>, picture?: string): void {
  if (!existsSync(macroPath(name))) return
  const write = (path: string, make: (tmp: string) => void): void => { const tmp = `${path}.${process.pid}.tmp`; make(tmp); renameSync(tmp, path) }
  write(factsPath(name), tmp => writeFileSync(tmp, `${JSON.stringify({ ...readFacts(name), ...change }, null, 2)}\n`, { mode: 0o600 }))
  if (picture?.endsWith(".jpg") && existsSync(picture)) write(picturePath(name), tmp => copyFileSync(picture, tmp))
}

/** "Ran today", "Ran Friday", "Ran Dec 3", "Not tried yet", "Needs a look". */
export function ranWords(f: Pick<Facts, "tried" | "lastRun" | "lastResult">, now = new Date()): string {
  if (f.lastResult === "failed" || f.lastResult === "not confirmed") return "Needs a look"
  const at = new Date(f.lastRun ?? NaN)
  if (!f.tried || Number.isNaN(at.getTime())) return "Not tried yet"
  const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000)
  if (days <= 0) return "Ran today"
  if (days === 1) return "Ran yesterday"
  if (days < 7) return `Ran ${at.toLocaleDateString("en-US", { weekday: "long" })}`
  return `Ran ${at.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) })}`
}

export type Row = Facts & {
  name: string; title: string; app?: string; browser?: string; site?: string; startUrl?: string; steps: number; saved?: string
  keep: Level; inputs: MacroInput[]; asks: number; ran: string; picture?: string
  /** Why the file cannot be read as steps. */
  problem?: string
}

/** How much a run keeps when nobody says. A file that names no level is an older one or written by hand, and runs as it did: with its steps only. */
export const levelOf = (file: Pick<MacroFile, "keep">): Level => file.keep ?? "steps"

const saved = (file: MacroFile): Record<string, string> => Object.fromEntries(file.inputs.map(i => [i.id, i.value]))
/** The words a step has with the saved values. A value that cannot be filled in is the run's to refuse, not the list's. */
function asSaved(argv: string[], file: MacroFile): string[] {
  try { return fillInputs(argv, saved(file)) } catch { return argv }
}

function row(name: string, site: string | undefined, file: MacroFile, facts: Facts): Row {
  const steps = file.steps.filter(s => s.n)
  return {
    ...facts, name, title: file.title ?? name, app: file.app, browser: file.browser, site, startUrl: file.startUrl, steps: steps.length, saved: file.saved, keep: levelOf(file), inputs: file.inputs,
    asks: steps.filter(s => asksFirst(s, asSaved(s.argv, file))).length,
    ran: steps.some(s => s.problem) ? "Needs a look" : ranWords(facts), picture: existsSync(picturePath(name)) ? picturePath(name) : undefined,
  }
}

/** Most used first, then the one that ran or was saved last. */
export function macroRows(): Row[] {
  const out: Row[] = []
  for (const m of listMacros()) {
    const facts = readFacts(m.name)
    try { out.push(row(m.name, m.site, readMacroFile(readMacro(m.name)), facts)) }
    catch (err) { out.push({ ...facts, name: m.name, title: m.name, site: m.site, startUrl: m.startUrl, steps: m.steps, saved: m.saved, keep: "steps", inputs: [], asks: 0, ran: "Needs a look", problem: (err as Error).message }) }
  }
  const last = (r: Row): string => r.lastRun ?? r.saved ?? ""
  return out.sort((a, b) => b.uses - a.uses || last(b).localeCompare(last(a)) || a.name.localeCompare(b.name))
}

/** The pictures of a macro's steps, by step number: from its last run, else from its recording. */
export function stepPictures(facts: Facts): Map<number, Picture> {
  for (const id of [facts.lastRecord, facts.recording]) {
    if (!id) continue
    try {
      const found = new Map(readRecord(id).steps.flatMap(s => s.picture && happened(s) ? [[s.n, s.picture] as const] : []))
      if (found.size) return found
    } catch {} // cleaned up
  }
  return new Map()
}

/** `macro show --json`. */
export function macroDetail(name: string): Omit<Row, "steps"> & Record<string, unknown> {
  const text = readMacro(name)
  const file = readMacroFile(text), facts = readFacts(name)
  const site = listMacros().find(m => m.name === name)?.site
  const pictures = stepPictures(facts)
  return {
    ...row(name, site, file, facts), text, goal: file.goal, doneWhen: file.doneWhen,
    steps: file.steps.filter(s => s.n).map(s => ({
      n: s.n, line: s.line, label: stepLabel(s, file.inputs), said: s.said, ask: !!asksFirst(s, asSaved(s.argv, file)),
      input: file.inputs.find(i => s.inputs.includes(i.id)), command: s.argv.length ? commandLine(s.argv).slice("interceptor ".length) : "",
      picture: pictures.get(s.n!)?.path, shot: pictures.get(s.n!)?.spot, problem: s.problem,
    })),
  }
}
