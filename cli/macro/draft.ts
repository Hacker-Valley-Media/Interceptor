/**
 * cli/macro/draft.ts: a stopped recording, waiting to be saved or thrown away.
 *
 * ~/.interceptor/drafts/<id>.json holds the macro as it would be saved, and what the review shows. It can still be
 * changed, so it is not part of the sealed record of the recording. One nobody saved goes after a week.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { formatMacro, macrosDir, parseMacroHeader, writeMacro } from "../../shared/macros"
import { planProblems } from "../../shared/plan-safety"
import { helper } from "./activity"
import { describeSteps, type Described } from "./describe"
import { writeFacts } from "./facts"
import { getSessionDir } from "../../shared/monitor-artifacts"
import { asksFirst, commandLine, editMacro, readMacroFile, type Level, type MacroEdits, type MacroInput } from "./macro-file"
import { dataDir, readRecord, type NetLine, type Spot } from "./sealed-records"
import type { Source } from "./settings"
import { sameNextTime } from "./steps"

export type DraftStep = {
  n: number; label: string; said?: string; command?: string; ask: boolean; input?: MacroInput; suggest?: Array<"input" | "ask" | "drop">
  picture?: string; problem?: string; net?: NetLine[]; notes?: string[]
  /** Where the control is in the picture, as parts of it. */
  shot?: Spot
}
export type Draft = {
  id: string; title: string; app: string; bundleId?: string; url?: string; source: Source; keep: Level; caller?: string; seconds: number
  goal?: string; doneWhen?: string; by: string; steps: DraftStep[]; record?: string; incomplete?: boolean
  /** The macro file as it stands. */
  text: string
  /** The browser it was recorded in, with or without a name. */
  recordedIn?: string
  /** The recorders' own sessions. They hold every key, so they go when the recording is thrown away. */
  sessions?: string[]
}

const WEEK = 7 * 86_400_000
const ID = /^r[0-9a-f]{8}$/
const folder = (): string => join(dataDir(), "drafts")
const pendingUpdates = (id: string): string => join(dataDir(), "draft-updates", id)

export function draftPath(id: string): string {
  if (!ID.test(id)) throw new Error(`'${id.slice(0, 40)}' is not the id of a recording`)
  return join(folder(), `${id}.json`)
}

function removeDraftFile(id: string): void {
  const path = draftPath(id)
  // Retire the rename source before removing the draft it could replace.
  rmSync(pendingUpdates(id), { recursive: true, force: true, maxRetries: 2 })
  rmSync(path, { force: true })
}

/** `onlyIfThere`: not when the draft was saved or thrown away meanwhile, and says so. */
export function writeDraft(draft: Draft, onlyIfThere = false): boolean {
  mkdirSync(folder(), { recursive: true, mode: 0o700 })
  for (const file of readdirSync(folder())) {
    const path = join(folder(), file)
    if (Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) <= WEEK) continue
    const id = file.slice(0, -5)
    if (file.endsWith(".json") && ID.test(id)) removeDraftFile(id)
    else rmSync(path, { force: true })
  }
  const path = draftPath(draft.id)
  const text = `${JSON.stringify(draft, null, 1)}\n`
  const updates = pendingUpdates(draft.id)
  if (!onlyIfThere) mkdirSync(updates, { recursive: true, mode: 0o700 })
  const tempName = `${crypto.randomUUID()}.tmp`
  const tmp = onlyIfThere ? join(updates, tempName) : `${path}.${tempName}`
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" })
    if (onlyIfThere && !existsSync(path)) return false
    renameSync(tmp, path)
    return true
  } catch (err) {
    if (onlyIfThere && (err as NodeJS.ErrnoException).code === "ENOENT") return false
    throw err
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** The draft as the review shows it: commands, questions and pictures from what is on disk now. */
export function readDraft(id: string): Draft {
  let draft: Draft
  try { draft = JSON.parse(readFileSync(draftPath(id), "utf8")) as Draft } catch { throw new Error(`there is no recording ${id} to keep; it was saved, thrown away, or is older than a week`) }
  const file = readMacroFile(draft.text), numbered = file.steps.filter(s => s.n)
  const pictures = new Map<number, string>()
  if (draft.record) { try { for (const s of readRecord(draft.record).steps) if (s.picture) pictures.set(s.n, s.picture.path) } catch {} }
  return { ...draft, steps: draft.steps.map((s, i) => {
    const step = numbered[i]
    return { ...s, ...(step ? { command: step.argv.length ? commandLine(step.argv).slice("interceptor ".length) : "", ask: !!asksFirst(step, step.argv), problem: s.problem ?? step.problem } : {}), picture: pictures.get(s.n) }
  }) }
}

export function newestDraft(caller?: string): Draft | undefined {
  if (!existsSync(folder())) return undefined
  const files = readdirSync(folder()).filter(f => f.endsWith(".json")).map(f => join(folder(), f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  // Never another caller's: the newest can be another agent's recording.
  for (const path of files) { try { const d = JSON.parse(readFileSync(path, "utf8")) as Draft; if (d.caller === caller) return d } catch {} }
  return undefined
}

/** Only by a whole id: an empty one would name the folder of all sessions. */
export function forgetSessions(sids: string[]): void {
  for (const sid of sids) if (/^[A-Za-z0-9-]{4,64}$/.test(sid)) rmSync(getSessionDir(sid), { recursive: true, force: true })
}

export function deleteDraft(id: string, withRecord = false): void {
  const path = draftPath(id)
  if (!existsSync(path)) throw new Error(`there is no recording ${id}`)
  if (withRecord) {
    const { record, sessions } = JSON.parse(readFileSync(path, "utf8")) as Draft
    if (record) { try { rmSync(readRecord(record).folder, { recursive: true, force: true }) } catch {} }
    forgetSessions(sessions ?? [])
  }
  removeDraftFile(id)
}

/** "File an expense" is kept as file-an-expense; a second one as file-an-expense-2. */
const slug = (title: string): string => title.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "macro"
export function nameFor(title: string, dir = macrosDir()): string {
  const base = slug(title)
  let name = base
  for (let k = 2; existsSync(join(dir, `${name}.plan`)); k++) name = `${base}-${k}`
  return name
}

export function saveDraft(draft: Draft, name: string, edits: MacroEdits, force: boolean): { name: string; title: string; warnings: string[] } {
  const title = edits.title ?? (slug(draft.title) === name.replace(/-\d+$/, "") ? draft.title : name)
  const labels = Object.fromEntries(draft.steps.map(s => [s.n, s.label])), inputLabels = Object.fromEntries(draft.steps.flatMap(s => s.input ? [[s.n, s.input.label]] : []))
  let text = editMacro(draft.text, { ...edits, title, labels, inputLabels, ...(edits.goal === undefined && draft.goal ? { goal: draft.goal } : {}), ...(edits.doneWhen === undefined ? { doneWhen: draft.doneWhen ?? null } : {}) })
  const old = parseMacroHeader(text)
  // The first lines again, now with its name.
  const first = formatMacro({ name, startUrl: old.startUrl, session: old.session }, "x").split("\n").filter(l => l.startsWith("# "))
  text = [...first, ...text.split("\n").filter(l => !/^# (?:Macro|Start URL|Source session|Saved): /.test(l))].join("\n")
  writeMacro(name, text, { force })
  const last = draft.record ? readDraft(draft.id).steps.findLast(s => s.picture) : undefined
  // A macro of that name that was replaced leaves none of its runs behind: their pictures are of other steps.
  writeFacts(name, { recording: draft.record, bundleId: draft.bundleId, uses: 0, tried: false, shot: last?.shot, lastRecord: undefined, lastRun: undefined, lastResult: undefined, lastTab: undefined, leftTab: undefined, recordedIn: edits.browser === null ? undefined : draft.recordedIn }, last?.picture)
  removeDraftFile(draft.id)
  return { name, title: readMacroFile(text).title ?? name, warnings: planProblems(text, "macro").map(p => p.message) }
}

/** The agent's words, put into the draft. They never change a command, or take a question away. */
export function applyWords(draft: Draft, by: string, d: Described): Draft {
  const steps = draft.steps.map(s => {
    const suggest = [...(d.inputs.some(i => i.n === s.n) && s.input ? ["input" as const] : []), ...(d.ask.includes(s.n) && !s.ask ? ["ask" as const] : []), ...(d.slips.includes(s.n) ? ["drop" as const] : [])]
    const field = d.inputs.find(i => i.n === s.n)?.label
    return { ...s, label: d.labels[s.n] ?? s.label, ...(suggest.length ? { suggest } : {}), ...(s.input && field ? { input: { ...s.input, label: field } } : {}) }
  })
  const doneWhen = d.doneWhen && sameNextTime(d.doneWhen)
  // An answer with nothing in it named nothing: the review must not say that it did.
  if (!d.title && !d.goal && !doneWhen && !Object.keys(d.labels).length && !steps.some(s => s.suggest)) return draft
  return { ...draft, by, title: d.title ?? draft.title, goal: d.goal ?? draft.goal, doneWhen: doneWhen || draft.doneWhen, steps }
}

/** After a stop. The steps are ready already; this only improves their words, and nothing is said when it cannot. */
export async function describeInBackground(draft: Draft, pageText: string): Promise<void> {
  const shown = readDraft(draft.id)
  const words = await describeSteps({
    app: draft.app, url: draft.url, notes: draft.steps.flatMap(s => s.said ? [s.said] : []), pageText,
    steps: shown.steps.map(s => ({ n: s.n, label: s.label, command: s.command ?? "", said: s.said, value: s.input?.value })),
  }).catch(() => null)
  if (!words || !existsSync(draftPath(draft.id))) return // saved or thrown away meanwhile
  if (!writeDraft(applyWords(draft, words.by, words.described), true)) return
  const now = readDraft(draft.id)
  await helper("draft", { id: draft.id, draft: { name: nameFor(now.title), ...now } })
}
