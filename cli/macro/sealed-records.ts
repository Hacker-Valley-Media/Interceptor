/**
 * cli/macro/sealed-records.ts: the sealed record of a macro run or a recording.
 *
 *   ~/.interceptor/records/<date>-<time>-<name>-<id>/
 *     steps.jsonl, network.jsonl   one entry per line, each with the hash of the line before it
 *     pictures/, video.mp4
 *     manifest.json                every file with size and SHA-256; <id> starts this file's own SHA-256
 *   ~/.interceptor/records/index.jsonl   the list kept outside each record: what was sealed, kept and cleaned up
 *
 * While it is written the folder ends in `.partial` and holds open.json, from which a crash is sealed later.
 */
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { recordPage } from "./record-page"
import { VERSION } from "../version"
import { maskSecrets, maskUrl } from "../../shared/mask"
export { maskSecrets, maskUrl }
import { readZip, writeZip } from "../../shared/zip"

export type Level = "steps" | "pictures" | "video"
export type NetLine = { method: string; url: string; status: number }
/** `path` is relative to the record folder. */
/** Where a step's control is in its picture, as parts of the picture, and how many points wide the picture is on a screen. */
export type Spot = { x: number; y: number; w: number; h: number; across: number }
export type Picture = { path: string; kind: "window" | "page"; w?: number; h?: number; spot?: Spot }
/** What became of a step of a run. "unclear": it was sent and cut short, so it may or may not have finished. */
export type Outcome = "done" | "failed" | "not done" | "unclear"
/** The steps of a recording are what the person did, so they have no outcome. `why` is there when a step is not done. */
export type StepEntry = {
  outcome?: Outcome; why?: string
  n: number; at: string; label: string; said?: string; command: string; where?: string; code?: number; ms?: number
  answer?: string; net?: NetLine[]; picture?: Picture; before?: Picture; note?: string
}
/** `marks` and `covered` are milliseconds into the video. */
export type Video = { seconds: number; marks: number[]; covered: Array<{ from: number; to: number }> }
type Kind = "run" | "recording"
type Info = { kind: Kind; macro: string; title: string; text: string; level: Level; agent?: string; app?: string; user: string; start: string; version: string; notSeen: string[]; video?: Video; unique: string; /** How many steps the run set out to do. */ total?: number }
type SealedFile = { path: string; size: number; sha256: string }
type Manifest = Info & { format: 1; end: string; sealedAt: string; result: string; confirmed: boolean; claim?: string; /** Those that were done. */ steps: number; picture?: string; files: SealedFile[] }
/** One line of the outside list. A line with `folder` is a seal; the others say what happened to that record later. */
type ListLine = { id: string; sha256: string; at: string; folder?: string; keep?: true; removed?: string[]; changed?: string[]; gone?: true }

export type RecordDetail = Omit<Info, "text" | "unique"> & {
  id: string; sha256: string; folder: string; end: string; sealedAt: string; result: string; confirmed: boolean; claim?: string
  /** `status` says it in words when a step was not done. `tally` counts them all, also the ones a stop left out. */
  tally: string; steps: Array<StepEntry & { net: NetLine[]; status?: string }>; video?: Video & { path: string }
}
export type RecordRow = {
  id: string; folder: string; kind: Kind; macro: string; title: string; start: string; end: string; level: Level
  result: string; steps: number; total: number; bytes: number; kept: boolean; picture?: string
}
/** `changed` breaks the seal. `notes` are facts to know that do not. */
export type Verdict = { ok: boolean; id: string; sha256: string; checked: number; changed: Array<{ file: string; why: string }>; notes: string[] }

const DAY = 86_400_000
const PICTURE_DAYS = 30
const RECORD_DAYS = 365
const ANSWER_MAX = 2000
const MEDIA = /^(pictures\/|video\.mp4$)/
const SEALED_FOLDER = /^\d{4}-\d\d-\d\d-\d{6}-[a-z0-9-]+-[0-9a-f]{8}$/
// File browsers drop these into any folder a person opens.
const FILE_BROWSER_JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/

/** INTERCEPTOR_MACROS_DIR moves the macros folder, and what belongs beside it moves along: a test's runs leave no records in the person's folder. */
export function dataDir(env: Record<string, string | undefined> = process.env): string {
  return env.INTERCEPTOR_DATA_DIR || (env.INTERCEPTOR_MACROS_DIR ? dirname(resolve(env.INTERCEPTOR_MACROS_DIR)) : join(homedir(), ".interceptor"))
}
export function recordsDir(env: Record<string, string | undefined> = process.env): string {
  return join(dataDir(env), "records")
}

// ---- what became of the steps, in words ------------------------------------

/** Whether a step may be shown as something that happened. */
export const happened = (s: Pick<StepEntry, "outcome">): boolean => s.outcome === undefined || s.outcome === "done"

function statusOf(s: StepEntry): string | undefined {
  if (happened(s)) return undefined
  const word = s.outcome === "failed" ? "Failed" : s.outcome === "unclear" ? "May or may not have finished" : "Not done"
  return s.why ? `${word}: ${s.why}` : word
}

/** "3 of 5 steps done, 1 not done, 1 step not run" */
function tallyOf(kind: Kind, steps: StepEntry[], total: number, result: string): string {
  const count = (n: number): string => `${n} step${n === 1 ? "" : "s"}`
  if (kind === "recording") return count(steps.length)
  const many = (o: Outcome, words: string): string[] => { const n = steps.filter(s => s.outcome === o).length; return n ? [`${n} ${words}`] : [] }
  const rest = total - steps.length
  return [
    `${steps.filter(happened).length} of ${count(total)} done`, ...many("failed", "failed"), ...many("not done", "not done"), ...many("unclear", "may or may not have finished"),
    // After a crash nobody knows about the rest.
    ...(rest > 0 ? [`${count(rest)} ${result === "incomplete" ? "not in this record" : "not run"}`] : []),
  ].join(", ")
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")

/** Local time with its zone: 2026-12-22T21:29:19-06:00 */
export function stamp(d: Date): string {
  const away = -d.getTimezoneOffset()
  const two = (n: number): string => String(n).padStart(2, "0")
  return `${new Date(d.getTime() + away * 60_000).toISOString().slice(0, 19)}${away < 0 ? "-" : "+"}${two(Math.floor(Math.abs(away) / 60))}:${two(Math.abs(away) % 60)}`
}
const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "recording"
/** 2026-12-22-212919-<name>, from the zoned start time. */
const stem = (start: string, macro: string): string => `${start.slice(0, 10)}-${start.slice(11, 19).replaceAll(":", "")}-${slug(macro)}`

const masked = (s: string | undefined): string | undefined => s === undefined ? undefined : maskSecrets(s)
const cutTo = (s: string, max: number): string => s.length > max ? `${s.slice(0, max - 1)}…` : s
/** Only these three facts, whatever the caller's object also holds. */
const netLine = (l: NetLine): NetLine => ({ method: l.method, url: cutTo(maskUrl(l.url), ANSWER_MAX), status: l.status })

// ---- files -----------------------------------------------------------------

/** Every file under `dir`, as "pictures/1.png". A link is listed and never followed. */
function walk(dir: string, under = ""): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(dir, `${under}${e.name}/`) : FILE_BROWSER_JUNK.test(e.name) ? [] : [under + e.name]).sort()
}

function writePrivate(path: string, value: unknown): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

function folders(suffix: RegExp = SEALED_FOLDER): string[] {
  return existsSync(recordsDir()) ? readdirSync(recordsDir()).filter(f => suffix.test(f)).sort() : []
}

/** Beside the records and outside each of them, in the folder an uninstall keeps. */
const listPath = (): string => join(recordsDir(), "index.jsonl")

function listLines(): ListLine[] {
  if (!existsSync(listPath())) return []
  return readFileSync(listPath(), "utf8").split("\n").flatMap(line => { try { return [JSON.parse(line) as ListLine] } catch { return [] } })
}

function addToList(line: ListLine): void {
  appendFileSync(listPath(), `${JSON.stringify(line)}\n`, { mode: 0o600 })
}

// ---- the chain -------------------------------------------------------------

const FIRST = "0".repeat(64)
const CHAINED = ["steps.jsonl", "network.jsonl"]

function chained(entry: object, prev: string): { line: string; hash: string } {
  const body = JSON.stringify({ ...entry, prev })
  const hash = sha256(body)
  return { line: `${body.slice(0, -1)},"hash":"${hash}"}\n`, hash }
}

/** The number of the first line that does not follow from the one before it, or 0 when all do. */
function brokenLine(text: string): number {
  const lines = text.split("\n")
  const rest = lines.pop()
  let prev = FIRST
  for (const [i, line] of lines.entries()) {
    const m = /^(.*,"prev":"([0-9a-f]{64})"),"hash":"([0-9a-f]{64})"\}$/s.exec(line)
    if (!m || m[2] !== prev || sha256(`${m[1]}}`) !== m[3]) return i + 1
    prev = m[3]
  }
  return rest ? lines.length + 1 : 0
}

// ---- writing ---------------------------------------------------------------

export class RecordWriter {
  private last: Record<string, string> = {}
  private constructor(readonly dir: string, private info: Info, private now: () => Date) {}

  static open(o: { kind: Kind; macro: string; title: string; text: string; level: Level; agent?: string; app?: string; total?: number; start?: Date; now?: () => Date }): RecordWriter {
    const now = o.now ?? (() => new Date())
    const start = stamp(o.start ?? now())
    let user = process.env.USER ?? process.env.USERNAME ?? "unknown"
    try { user = userInfo().username } catch {} // an account without a passwd entry, as in some containers
    // The process id is how a later start tells a crash from a record still being written.
    const unique = randomBytes(8).toString("hex") // two runs that did the same in the same second are still two records
    const dir = join(recordsDir(), `${stem(start, o.macro)}-${process.pid}-${unique}.partial`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const w = new RecordWriter(dir, {
      kind: o.kind, macro: o.macro, title: o.title, text: maskSecrets(o.text), level: o.level, agent: o.agent, app: o.app, user, start, version: VERSION, notSeen: [], unique, total: o.total,
    }, now)
    w.save()
    return w
  }

  private save(): void { writePrivate(join(this.dir, "open.json"), this.info) }

  private append(file: string, entry: object): void {
    const { line, hash } = chained(entry, this.last[file] ?? FIRST)
    appendFileSync(join(this.dir, file), line, { mode: 0o600 })
    this.last[file] = hash
  }

  private time(at: string): string {
    const d = new Date(at)
    return stamp(Number.isNaN(d.getTime()) ? this.now() : d)
  }

  picturePath(n: number, ext: "png" | "jpg", which?: "before"): string {
    mkdirSync(join(this.dir, "pictures"), { recursive: true, mode: 0o700 })
    return join(this.dir, "pictures", `${n}${which ? `-${which}` : ""}.${ext}`)
  }

  /** The picture files must be in place first: a step never claims one that is not there. */
  addStep(e: StepEntry): void {
    let lost = ""
    const picture = (p?: Picture): Picture | undefined => {
      if (!p) return undefined
      const path = relative(this.dir, resolve(this.dir, p.path)).replaceAll("\\", "/")
      if (/^pictures\/[\w-]+\.(png|jpg)$/.test(path) && existsSync(join(this.dir, path))) return { path, kind: p.kind, w: p.w, h: p.h, spot: p.spot }
      lost = "A picture of this step could not be saved."
      return undefined
    }
    const pictures = { picture: picture(e.picture), before: picture(e.before) }
    this.append("steps.jsonl", {
      n: e.n, outcome: e.outcome, why: e.why === undefined ? undefined : cutTo(maskSecrets(e.why), 300), at: this.time(e.at), label: maskSecrets(e.label), said: masked(e.said), command: maskSecrets(e.command), where: masked(e.where), code: e.code, ms: e.ms,
      // Masked before it is cut, so a cut cannot split a secret from its name.
      answer: e.answer === undefined ? undefined : cutTo(maskSecrets(e.answer.slice(0, 10 * ANSWER_MAX)), ANSWER_MAX),
      net: e.net?.map(netLine), ...pictures, note: [masked(e.note), lost].filter(Boolean).join(" ") || undefined,
    })
  }

  addNetwork(line: NetLine & { at: string; step?: number }): void {
    this.append("network.jsonl", { at: this.time(line.at), step: line.step, ...netLine(line) })
  }

  notSeen(sentence: string): void {
    this.info.notSeen.push(sentence)
    this.save()
  }

  /** Returns where the finished video file must be moved to. */
  video(v: Video): string {
    this.info.video = { seconds: v.seconds, marks: v.marks, covered: v.covered }
    this.save()
    return join(this.dir, "video.mp4")
  }

  seal(o: { result: string; confirmed?: boolean; claim?: string; end?: Date }): { id: string; dir: string } {
    const now = this.now()
    const sealed = sealFolder(this.dir, this.info, { ...o, end: stamp(o.end ?? now) }, now)
    try { cleanup(now) } catch {} // the next record tries again
    return sealed
  }

  abandon(): void { rmSync(this.dir, { recursive: true, force: true }) }
}

function sealFolder(dir: string, info: Info, o: { result: string; confirmed?: boolean; claim?: string; end: string }, now: Date): { id: string; dir: string } {
  // Left by a process that ended while it wrote: in a sealed folder it would count as added later.
  for (const left of ["open.json.tmp", "manifest.json.tmp"]) rmSync(join(dir, left), { force: true })
  const files = walk(dir).filter(p => !/^(open|manifest)\.json/.test(p)).map(path => {
    const full = join(dir, path)
    chmodSync(full, 0o600)
    const data = readFileSync(full)
    return { path, size: data.length, sha256: sha256(data) }
  })
  const notSeen = [...info.notSeen]
  let video = info.video
  if (video && !files.some(f => f.path === "video.mp4")) {
    video = undefined
    notSeen.push("The video could not be saved.")
  }
  const steps = entries(join(dir, "steps.jsonl"))
  const manifest: Manifest = {
    format: 1, ...info, end: o.end, sealedAt: stamp(now), result: o.result, confirmed: o.confirmed ?? false, claim: masked(o.claim),
    steps: steps.filter(happened).length, total: info.total ?? steps.length, picture: steps.findLast(s => happened(s) && s.picture)?.picture?.path, notSeen, video, files,
  }
  writePrivate(join(dir, "manifest.json"), manifest)
  return finishSeal(dir, now)
}

/** The manifest is written: what is left can be done again after a crash. */
function finishSeal(dir: string, now: Date): { id: string; dir: string } {
  const bytes = readFileSync(join(dir, "manifest.json"))
  const m = JSON.parse(bytes.toString()) as Manifest
  const sha = sha256(bytes)
  const id = sha.slice(0, 8)
  const folder = `${stem(m.start, m.macro)}-${id}`
  // The list first: there is never a sealed record the list does not know.
  if (!listLines().some(l => l.sha256 === sha)) addToList({ id, sha256: sha, at: stamp(now), folder })
  rmSync(join(dir, "open.json"), { force: true })
  const sealed = join(recordsDir(), folder)
  renameSync(dir, sealed)
  return { id, dir: sealed }
}

function writerRuns(dir: string): boolean {
  try { process.kill(Number(/-(\d+)-[0-9a-f]+\.partial$/.exec(dir)?.[1]), 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM" }
}

/** Seals what a crash left behind, with the result "incomplete". Returns the ids. */
export function sealLeftovers(isAlive: (dir: string) => boolean = writerRuns, now = new Date()): string[] {
  const sealed: string[] = []
  for (const name of folders(/\.partial$/)) {
    const dir = join(recordsDir(), name)
    if (isAlive(dir)) continue
    try {
      if (existsSync(join(dir, "manifest.json"))) sealed.push(finishSeal(dir, now).id)
      else if (!existsSync(join(dir, "open.json"))) rmSync(dir, { recursive: true }) // it ended before anything was recorded
      else {
        const info = JSON.parse(readFileSync(join(dir, "open.json"), "utf8")) as Info
        for (const file of CHAINED.map(f => join(dir, f)).filter(existsSync)) {
          const text = readFileSync(file, "utf8")
          if (!text.endsWith("\n")) writeFileSync(file, text.slice(0, text.lastIndexOf("\n") + 1)) // a line cut short by the crash
        }
        info.notSeen.push("Interceptor stopped before this record was finished, so what came after the last entry is not in it.")
        sealed.push(sealFolder(dir, info, { result: "incomplete", end: entries(join(dir, "steps.jsonl")).at(-1)?.at ?? info.start }, now).id)
      }
    } catch {} // left as it is for the next start
  }
  return sealed
}

// ---- reading ---------------------------------------------------------------

/** A record in its folder or in an exported zip. `dir` is set only for a folder. */
type Source = { folder: string; dir?: string; files: Map<string, () => Uint8Array>; page?: Uint8Array; extra: string[] }

const text = (data: Uint8Array): string => new TextDecoder().decode(data)

function parseEntries(jsonl: string): StepEntry[] {
  return jsonl.split("\n").flatMap(line => { try { const { prev: _p, hash: _h, ...e } = JSON.parse(line); return [e as StepEntry] } catch { return [] } })
}
const entries = (path: string): StepEntry[] => existsSync(path) ? parseEntries(readFileSync(path, "utf8")) : []

function openFolder(dir: string): Source {
  const read = (path: string) => (): Uint8Array => {
    if (!lstatSync(path).isFile()) throw new Error("not a plain file")
    return readFileSync(path)
  }
  return { folder: basename(resolve(dir)), dir: resolve(dir), files: new Map(walk(dir).map(p => [p, read(join(dir, p))])), extra: [] }
}

function openZip(path: string): Source {
  const all = readZip(path)
  const folder = [...all.keys()].find(n => n.includes("/"))?.split("/")[0] ?? ""
  const files = new Map<string, () => Uint8Array>()
  const extra: string[] = []
  for (const [name, data] of all) {
    if (name.startsWith(`${folder}/`)) files.set(name.slice(folder.length + 1), () => data)
    else if (name !== "index.html") extra.push(name)
  }
  return { folder, files, page: all.get("index.html") ?? new Uint8Array(), extra }
}

function openRecord(idOrPath: string): Source {
  if (/^[0-9a-f]{8}$/.test(idOrPath)) {
    const folder = folders().find(f => f.endsWith(`-${idOrPath}`))
    if (folder) return openFolder(join(recordsDir(), folder))
    const lines = listLines().filter(l => l.id === idOrPath)
    const gone = lines.find(l => l.gone)
    if (gone) throw new Error(`record ${idOrPath} was deleted by cleanup on ${gone.at.slice(0, 10)}, a year after it was made`)
    if (lines.length) throw new Error(`record ${idOrPath} was sealed on ${lines[0].at.slice(0, 10)}, but its folder is gone and cleanup did not delete it`)
  }
  if (!existsSync(idOrPath)) throw new Error(`no record '${idOrPath}' (see: interceptor macro records)`)
  return statSync(idOrPath).isDirectory() ? openFolder(idOrPath) : openZip(idOrPath)
}

function manifestBytes(s: Source): Uint8Array {
  const read = s.files.get("manifest.json")
  if (!read) throw new Error(`'${s.folder}' is not a record: it has no manifest.json`)
  return read()
}

/** The record as `macro record show` prints it, with paths relative to the record folder. */
function detail(s: Source): RecordDetail {
  const bytes = manifestBytes(s)
  const { format: _f, text: _t, unique: _u, files, steps: _s, picture: _p, video, notSeen, ...m } = JSON.parse(text(bytes)) as Manifest
  const sha = sha256(bytes)
  const here = (p?: Picture): Picture | undefined => p && s.files.has(p.path) ? p : undefined
  const entries = (file: string) => parseEntries(text(s.files.get(file)?.() ?? new Uint8Array()))
  // A run writes a request down when its answer comes, which can be after the entry of its step.
  const requests = entries("network.jsonl") as unknown as Array<NetLine & { step?: number }>
  const steps = entries("steps.jsonl")
    .map(e => ({ ...e, status: statusOf(e), net: e.net ?? requests.filter(l => l.step === e.n).map(l => ({ method: l.method, url: l.url, status: l.status })), picture: here(e.picture), before: here(e.before) }))
  const gone = files.filter(f => MEDIA.test(f.path) && !s.files.has(f.path)).length
  return {
    ...m, id: sha.slice(0, 8), sha256: sha, folder: s.folder, steps, tally: tallyOf(m.kind, steps, m.total ?? steps.length, m.result),
    notSeen: gone ? [...notSeen, `${gone} of its pictures and videos are no longer here. Interceptor deletes them after ${PICTURE_DAYS} days unless the record is kept.`] : notSeen,
    video: video && s.files.has("video.mp4") ? { path: "video.mp4", ...video } : undefined,
  }
}

export function readRecord(idOrPath: string): RecordDetail {
  const s = openRecord(idOrPath)
  const r = detail(s)
  if (!s.dir) return r
  const full = <T extends { path: string }>(p?: T): T | undefined => p && { ...p, path: join(s.dir!, p.path) }
  return { ...r, folder: s.dir, video: full(r.video), steps: r.steps.map(e => ({ ...e, picture: full(e.picture), before: full(e.before) })) }
}

/** Newest first. `bytes` is the space the listed records use. */
export function listRecords(macro?: string): { bytes: number; records: RecordRow[] } {
  const kept = new Set(listLines().filter(l => l.keep).map(l => l.id))
  const records: RecordRow[] = []
  for (const folder of folders().reverse()) {
    const dir = join(recordsDir(), folder)
    try {
      const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest
      if (macro !== undefined && m.macro !== macro) continue
      const id = folder.slice(-8)
      const files = walk(dir)
      records.push({
        id, folder: dir, kind: m.kind, macro: m.macro, title: m.title, start: m.start, end: m.end, level: m.level, result: m.result, steps: m.steps, total: m.total ?? m.steps,
        bytes: files.reduce((sum, f) => sum + lstatSync(join(dir, f)).size, 0), kept: kept.has(id),
        picture: m.picture && files.includes(m.picture) ? join(dir, m.picture) : undefined,
      })
    } catch {} // `macro verify` says what is wrong with it
  }
  return { bytes: records.reduce((sum, r) => sum + r.bytes, 0), records }
}

// ---- checking --------------------------------------------------------------

/** Checks a record by id, folder or exported zip: every file, the chain, the id, and the list kept outside the records. */
export function verifyRecord(target: string): Verdict {
  let s: Source
  try { s = openRecord(target) } catch (err) {
    if (/^[0-9a-f]{8}$/.test(target) || !existsSync(target)) throw err
    return { ok: false, id: "", sha256: "", checked: 0, changed: [{ file: basename(target), why: (err as Error).message }], notes: [] }
  }
  return verifySource(s)
}

function verifySource(s: Source): Verdict {
  const bytes = manifestBytes(s)
  const sha = sha256(bytes)
  const id = sha.slice(0, 8)
  const changed = new Map<string, string>()
  const notes: string[] = []
  const say = (file: string, why: string): void => { if (!changed.has(file)) changed.set(file, why) }
  let checked = 1
  const done = (): Verdict => ({ ok: changed.size === 0, id, sha256: sha, checked, changed: [...changed].map(([file, why]) => ({ file, why })), notes })

  if (!s.folder.endsWith(`-${id}`)) say("manifest.json", `changed after it was sealed, or its folder was renamed: the id is ${id} and the folder is ${s.folder}`)
  const list = listLines()
  const mine = list.filter(l => l.sha256 === sha)
  if (!mine.some(l => l.folder)) {
    const sealed = list.find(l => l.folder?.slice(0, -8) === s.folder.slice(0, -8))
    if (sealed) say("manifest.json", `not what this computer sealed: its list has ${sealed.id}, made at ${sealed.at}. The record was changed and sealed again`)
    else if (s.dir && realpathSync(dirname(s.dir)) === (existsSync(recordsDir()) && realpathSync(recordsDir()))) say("manifest.json", "in this computer's records folder, but not on its list of sealed records")
    else notes.push("This record is not on this computer's list, so it was sealed on another one. Its files, its entries and its id fit together.")
  }

  let m: Manifest
  try {
    m = JSON.parse(text(bytes)) as Manifest
    if (!m.files.every(f => typeof f.path === "string")) throw new Error()
  } catch {
    say("manifest.json", "cannot be read as a list of files")
    return done()
  }

  const cleaned = new Map<string, number>()
  for (const f of m.files) {
    checked++
    const read = s.files.get(f.path)
    if (!read) {
      // Only the outside list can say that cleanup did it, and only for a time when cleanup was due.
      const due = (l: ListLine): boolean => Date.parse(l.at) - Date.parse(m.end) >= PICTURE_DAYS * DAY && Date.parse(l.at) <= Date.now()
      const by = mine.find(l => due(l) && l.removed?.includes(f.path))
      const spoiled = mine.find(l => due(l) && l.changed?.includes(f.path))
      if (spoiled) say(f.path, `had been changed already when cleanup deleted it on ${spoiled.at.slice(0, 10)}`)
      else if (by) cleaned.set(by.at.slice(0, 10), (cleaned.get(by.at.slice(0, 10)) ?? 0) + 1)
      else say(f.path, "missing, and this computer's list does not say that cleanup deleted it")
      continue
    }
    let data: Uint8Array
    try { data = read() } catch (err) { say(f.path, `cannot be read (${(err as Error).message})`); continue }
    const broken = CHAINED.includes(f.path) ? brokenLine(text(data)) : 0
    if (broken) say(f.path, `entry ${broken} was changed, added or taken out`)
    else if (sha256(data) !== f.sha256) say(f.path, `changed after it was sealed (${f.size} bytes then, ${data.length} now)`)
  }
  for (const [day, n] of cleaned) notes.push(`${n} of its pictures and videos removed after ${PICTURE_DAYS} days, by cleanup on ${day}.`)

  const listed = new Set(["manifest.json", ...m.files.map(f => f.path)])
  for (const name of [...[...s.files.keys()].filter(p => !listed.has(p)), ...s.extra]) say(name, "added after the record was sealed")

  // The page in a zip is outside the seal, so it is written again from the sealed files and compared.
  if (s.page && changed.size === 0) {
    const page = text(s.page)
    const by = /content="Interceptor ([\w.-]+)"/.exec(page)?.[1]
    if (by && by !== VERSION) notes.push(`index.html was written by Interceptor ${by} and is not covered by the seal, so this version did not check it. The files in the folder are what was sealed.`)
    else if (page !== recordPage(detail(s))) say("index.html", "not the page Interceptor writes for this record")
  }
  return done()
}

// ---- export, keep, cleanup -------------------------------------------------

/** One zip with the record folder and an index.html that opens without a network. */
export function exportRecord(id: string, out?: string): { path: string; bytes: number } {
  const s = openRecord(id)
  if (!s.dir) throw new Error(`'${id}' is an export already`)
  const v = verifySource(s)
  if (!v.ok) throw new Error(`record ${s.folder} is not as it was sealed, so nothing was exported: ${v.changed.map(c => `${c.file}: ${c.why}`).join("; ")}`)
  const r = detail(s)
  const name = `${slug(r.macro)}-${r.start.slice(0, 10)}-${r.id}.zip`
  let path = join(dataDir(), "proof", name)
  if (out === undefined) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  else {
    path = resolve(out)
    if (existsSync(path) && statSync(path).isDirectory()) path = join(path, name)
    if (existsSync(path)) throw new Error(`${path} already exists; choose another name`)
  }
  writeZip(path, [["index.html", () => new TextEncoder().encode(recordPage(r))], ...[...s.files].map(([p, read]): [string, () => Uint8Array] => [`${s.folder}/${p}`, read])], new Date(r.end))
  return { path, bytes: statSync(path).size }
}

/** Exempts a record from cleanup. */
export function keepRecord(id: string): { id: string; kept: true } {
  const s = openRecord(id)
  const sha = sha256(manifestBytes(s))
  const mine = listLines().filter(l => l.sha256 === sha)
  if (!mine.some(l => l.folder)) throw new Error(`record '${id}' is not on this computer's list, so cleanup never touches it`)
  if (!mine.some(l => l.keep)) addToList({ id: sha.slice(0, 8), sha256: sha, at: stamp(new Date()), keep: true })
  return { id: sha.slice(0, 8), kept: true }
}

/**
 * Deletes pictures and videos after 30 days and whole records after a year, never a kept one. The outside
 * list gets its line before anything is deleted. A record whose seal is not on the list is left alone:
 * it was changed, or the list (and with it what the person kept) was lost.
 */
export function cleanup(now = new Date()): void {
  const list = listLines()
  for (const folder of folders()) {
    if (now.getTime() - Date.parse(folder.slice(0, 10)) < PICTURE_DAYS * DAY) break // sorted by date
    const dir = join(recordsDir(), folder)
    try {
      const bytes = readFileSync(join(dir, "manifest.json"))
      const sha = sha256(bytes)
      const mine = list.filter(l => l.sha256 === sha)
      if (!mine.some(l => l.folder) || mine.some(l => l.keep)) continue
      const line = { id: sha.slice(0, 8), sha256: sha, at: stamp(now) }
      const m = JSON.parse(bytes.toString()) as Manifest
      const age = now.getTime() - Date.parse(m.end)
      if (age >= RECORD_DAYS * DAY) {
        addToList({ ...line, gone: true })
        rmSync(dir, { recursive: true, force: true })
        continue
      }
      const here = new Set(walk(dir))
      const media = age >= PICTURE_DAYS * DAY ? m.files.filter(f => MEDIA.test(f.path) && here.has(f.path)) : []
      if (!media.length) continue
      // A file that was changed before today must not pass as "removed after 30 days".
      const intact = media.filter(f => sha256(readFileSync(join(dir, f.path))) === f.sha256)
      addToList({ ...line, removed: intact.map(f => f.path), changed: media.filter(f => !intact.includes(f)).map(f => f.path) })
      for (const f of media) rmSync(join(dir, f.path), { force: true })
    } catch {} // a record that cannot be read is left alone
  }
}
