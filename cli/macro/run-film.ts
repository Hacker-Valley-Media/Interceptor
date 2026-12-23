/**
 * cli/macro/run-film.ts: the video of a run.
 *
 * A browser run gets a window of its own, behind the person's: a hidden tab shows nothing. Its size keeps small text
 * readable in the finished movie (measured, see FILM). A window that something covers stops painting, so
 * the page is asked every second whether it still does, and the stretches where it did not are written down.
 */
import { copyFileSync, rmSync } from "node:fs"
import { helper, helperHere } from "./activity"
import { bridgeCall } from "./native"
import { ask, onScreen, paints, windowOfTab, type Scope } from "./pictures"
import type { RecordWriter } from "./sealed-records"
import type { MacWindow } from "./target"

/** The same for every film of a macro (native.ts). */
const FILM = { maxLongEdge: 1280, fps: 5 }
/** As wide as the movie, so nothing is made smaller. */
const WINDOW = { width: 1280, height: 860 }
const LOOK_MS = 1000

export class RunFilm {
  private began = Date.now()
  private covered: Array<{ from: number; to: number }> = []
  private since: number | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private looking = false
  /** One mark for each entry of the record, in its order. */
  private constructor(readonly sid: string, private scope: Scope | undefined, private marks: number[]) {}

  /** The film, or why there is none. */
  static async start(place: { page: true } | { app: string }, scope: Scope, earlier: number): Promise<RunFilm | string> {
    if (!helperHere()) return "a video needs the full install on a Mac"
    try {
      const window = "app" in place ? (await windows()).find(w => w.app === place.app) : await ownWindow(scope)
      if (typeof window === "string") return window
      if (!window) return "app" in place ? `${place.app} has no window on screen` : "the run's window could not be told apart from another"
      const it = new RunFilm(await roll(window.windowId), "app" in place ? undefined : scope, Array(earlier).fill(0))
      if (it.scope) it.timer = setInterval(() => void it.look(), LOOK_MS)
      return it
    } catch (err) { return (err as Error).message }
  }

  private now(): number { return Date.now() - this.began }
  mark(): void { this.marks.push(this.now()) }

  private async look(): Promise<void> {
    if (this.looking) return
    this.looking = true
    const at = this.now()
    if (await paints(this.scope!)) { if (this.since !== undefined) this.covered.push({ from: this.since, to: at }); this.since = undefined } else this.since ??= at
    this.looking = false
  }

  /** Ends the film and gives it to the record. */
  async stop(record: RecordWriter): Promise<void> {
    clearInterval(this.timer)
    const length = this.now()
    if (this.since !== undefined) this.covered.push({ from: this.since, to: length })
    const made = await cut(this.sid)
    if (!made) { record.notSeen("The video could not be saved."); return }
    // A step after the film reached its limit has no place in it.
    const seconds = made.seconds ?? length / 1000, end = seconds * 1000
    copyFileSync(made.path, record.video({ seconds, marks: this.marks.filter(ms => ms <= end), covered: this.covered.filter(c => c.from < end).map(c => ({ from: c.from, to: Math.min(c.to, end) })) }))
    rmSync(made.path, { force: true })
    if (length - end > 5000) record.notSeen(`The video reached its limit after ${Math.round(seconds / 60)} minutes. The steps after that are in the list and the pictures only.`)
    if (this.covered.length) record.notSeen("The run's window was covered at times. The video does not show the page then; the pictures do.")
  }
}

async function roll(window: number): Promise<string> {
  const { sid } = await bridgeCall<{ sid: string }>({ type: "macos_stream", op: "start", window })
  try { await bridgeCall({ type: "macos_stream", op: "record", recordOp: "start", media: true, sid, ...FILM }) } catch (err) { await bridgeCall({ type: "macos_stream", op: "stop", sid }).catch(() => {}); throw err }
  return sid
}

async function cut(sid: string): Promise<{ path: string; seconds?: number } | undefined> {
  const done = await bridgeCall<{ duration?: number; artifact?: { filePath?: string } }>({ type: "macos_stream", op: "record", recordOp: "stop", sid }).catch(() => undefined)
  await bridgeCall({ type: "macos_stream", op: "stop", sid }).catch(() => {})
  return done?.artifact?.filePath ? { path: done.artifact.filePath, seconds: done.duration } : undefined
}

const windows = async (): Promise<MacWindow[]> => (await helper<{ windows?: MacWindow[] }>("front"))?.windows ?? []

/** The window with the run's tab and no other tab in it, made when there is none. It opens behind the others. */
async function ownWindow(scope: Scope): Promise<MacWindow | string | undefined> {
  const info = await ask({ type: "page_info" }, scope)
  const tab = info.tabId ?? scope.tab
  if (!info.success || tab === undefined) return `the run has no tab of its own (${info.error ?? "no answer"})`
  const list = await ask({ type: "window_list" }, { context: scope.context })
  const at = (Array.isArray(list.data) ? list.data as Array<{ id: number; tabs?: Array<{ id: number }> }> : []).find(w => w.tabs?.some(t => t.id === tab))
  if (at?.tabs?.length !== 1) {
    const moved = await ask({ type: "window_create", moveTabId: tab, focused: false }, scope)
    const windowId = (moved.data as { windowId?: number } | undefined)?.windowId
    if (!moved.success || windowId === undefined) return `the run's window could not be opened: ${moved.error ?? "no answer"}`
    // A window made around a tab takes the last window's size and place, which is just where another run's window is. A place
    // of its own is what tells them apart on the screen.
    const taken = (await windows()).map(w => w.bounds)
    let place = { left: 120, top: 80 }
    while (taken.some(b => Math.abs(b.x - place.left) <= 8 && Math.abs(b.y - place.top) <= 8) && place.left < 600) place = { left: place.left + 24, top: place.top + 12 }
    await ask({ type: "window_resize", windowId, ...WINDOW, ...place }, { context: scope.context })
  }
  for (const until = Date.now() + 4000; Date.now() < until; await Bun.sleep(200)) {
    const mine = await windowOfTab(tab, scope)
    const same = mine && onScreen(await windows(), mine)
    if (same) return same
  }
  return undefined
}
