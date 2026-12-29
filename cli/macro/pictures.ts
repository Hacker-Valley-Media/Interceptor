/**
 * cli/macro/pictures.ts: what a step left on the screen, and where that was.
 */
import { rmSync, writeFileSync } from "node:fs"
import { commandWord } from "../commands/run"
import { sendCommand, sendCommandWs, type Action, type DaemonResult } from "../transport"
import { helper, helperHere } from "./activity"
import type { Picture, Spot } from "./sealed-records"
import { isBrowser } from "./steps-mac"
import type { MacWindow } from "./target"

/**
 * The tab, tab group and browser a run's steps go to. The group is named in every question about the page: a session's
 * own group is only a preference otherwise, and with no tab in it a read answers from the tab the person is looking at.
 */
export type Scope = { tab?: number; context?: string; group?: string; /** The person said this tab, which is their own. */ anyTab?: boolean }

const NATIVE = new Set(["macos", "desktop", "ios"])
/** Commands that say or check something and touch no page. */
const NO_PAGE = new Set(["help", "tabs", "status", "contexts", "manifest", "verify", "expect", "skills", "setup", "research", "extensions", "diagnose", "daemon", "upgrade", "update", "init", "session", "sessions", "group", "delegate", "idle", "keepawake"])

/** Where a step acts: on a page, in an app, or nowhere a picture could show. */
export function placeOf(argv: string[]): { page: true } | { app: string } | undefined {
  const command = commandWord(argv) ?? ""
  if (NATIVE.has(command)) {
    const app = argv[argv.indexOf("--app") + 1]
    return command === "macos" && argv.includes("--app") && app ? { app } : undefined
  }
  return NO_PAGE.has(command) ? undefined : { page: true }
}

export async function ask(action: Action, scope: Scope, ws = false): Promise<DaemonResult> {
  if (scope.group && scope.tab === undefined && !action.type.startsWith("macos_")) action = { ...action, group: scope.group }
  if (scope.anyTab) action = { ...action, anyTab: true }
  try { return (await (ws ? sendCommandWs : sendCommand)(action, scope.tab, scope.context, ...(ws ? [] : [true] as const))).result } catch (err) { return { success: false, error: (err as Error).message } }
}

/** The address of the page the steps are on, and its tab. */
export async function pageNow(scope: Scope): Promise<{ url: string; tab?: number } | undefined> {
  const r = await ask({ type: "page_info" }, scope)
  const url = (r.data as { url?: unknown } | undefined)?.url
  return typeof url === "string" ? { url, ...(r.tabId === undefined ? {} : { tab: r.tabId }) } : undefined
}
export const address = async (scope: Scope): Promise<string | undefined> => (await pageNow(scope))?.url

/**
 * Closes the tab an earlier run opened. Only when the tab with that number is still in the group that run used and still
 * on the page it ended on: anything else has become somebody's.
 */
export async function closeOwnTab(own: { tab: number; url: string; group?: string }, scope: Scope): Promise<void> {
  if (own.group !== scope.group) return
  const r = await ask({ type: "tab_list" }, { context: scope.context })
  const it = (Array.isArray(r.data) ? r.data as Array<{ id: number; url?: string; managed?: boolean; group?: string | null }> : []).find(t => t.id === own.tab)
  if (it?.managed && (it.group ?? undefined) === own.group && it.url === own.url) await ask({ type: "tab_close", tabId: own.tab }, { ...scope, tab: own.tab })
}

/** A box on the screen as parts of a picture of `frame`. Undefined when it is not in it. */
export function spotIn(frame: Box, box: Box): Spot | undefined {
  const s = { x: (box.x - frame.x) / frame.w, y: (box.y - frame.y) / frame.h, w: box.w / frame.w, h: box.h / frame.h, across: Math.round(frame.w) }
  const seen = box.w > 0 && box.h > 0 && s.x > -0.02 && s.y > -0.02 && s.x < 1 && s.y < 1
  return seen && Object.values(s).every(Number.isFinite) ? s : undefined
}

/** Where the control a step names is, in a picture just taken of its page. Nothing when it is not there any more, as after a click that opened another page. */
export async function spotOf(argv: string[], picture: Picture, scope: Scope): Promise<Spot | undefined> {
  const named = argv.map(w => /^([a-z][\w-]*):(?!\/\/)(.+)$/s.exec(w)).find(Boolean), at = argv.indexOf("--selector")
  if (!named && at < 0) return undefined
  const found = named ? (await ask({ type: "semantic_resolve", role: named[1], name: named[2] }, scope)).data as { ref?: string } | undefined : undefined
  if (named && !found?.ref) return undefined
  const [rect, page] = await Promise.all([ask({ type: "rect", ...(named ? { ref: found!.ref } : { selector: argv[at + 1] }) }, scope), ask({ type: "get_page_dimensions" }, scope)])
  const r = rect.data as { left: number; top: number; width: number; height: number } | undefined, p = page.data as { viewportWidth: number; viewportHeight: number } | undefined
  if (!rect.success || !r || !p) return undefined
  const frame = { x: 0, y: 0, w: p.viewportWidth, h: p.viewportHeight }
  if (picture.kind === "window") {
    const tab = rect.tabId ?? scope.tab, window = tab === undefined ? undefined : (await windowOfTab(tab, scope))?.bounds
    if (!window) return undefined
    Object.assign(frame, { x: (p.viewportWidth - window.w) / 2, y: p.viewportHeight - window.h, w: window.w, h: window.h })
  }
  return spotIn(frame, { x: r.left, y: r.top, w: r.width, h: r.height })
}

const near = (a: Box, b: Box): boolean => [a.x - b.x, a.y - b.y, a.w - b.w, a.h - b.h].every(d => Math.abs(d) <= 4)
export type Box = { x: number; y: number; w: number; h: number }

/** Whether a window on the screen is a browser's and says this page's title. A page without a title is in no window for sure. */
export const saysPage = (w: MacWindow, title: string): boolean => isBrowser(w.bundleId) && !!title.trim() && w.title.startsWith(title.trim().slice(0, 40))

/**
 * The one window on the screen that is this browser window. Any app's window can stand in the same place, and what is in
 * it would be sealed in a record, so the place alone is never enough, and neither is a title.
 */
export function onScreen(windows: MacWindow[], mine: { title: string; bounds: Box }): MacWindow | undefined {
  const same = windows.filter(w => near(w.bounds, mine.bounds) && saysPage(w, mine.title))
  return same.length === 1 ? same[0] : undefined
}
/** A page that is on screen paints 60 times a second or so. A covered one was seen to paint once in three seconds. */
const PAINTING = 3

/** The browser window that shows the run's tab now, as the browser describes it. Undefined while it shows another tab. */
export async function windowOfTab(tab: number, scope: Scope): Promise<{ id: number; title: string; bounds: Box } | undefined> {
  const r = await ask({ type: "window_list" }, { context: scope.context })
  for (const w of Array.isArray(r.data) ? r.data as Array<Record<string, any>> : []) {
    const t = w.tabs?.find((x: { id: number }) => x.id === tab)
    if (t) return t.active && w.state !== "minimized" ? { id: w.id, title: String(t.title ?? ""), bounds: { x: w.left, y: w.top, w: w.width, h: w.height } } : undefined
  }
  return undefined
}

/** Whether the tab is really being drawn on the screen now. Its own word for it (`visibilityState`) can be wrong. */
export const paints = async (scope: Scope): Promise<boolean> => await painting(scope) === true

/** The same, and undefined when the page could not say: one of the browser's own pages, or a script from an older version. */
export async function painting(scope: Scope): Promise<boolean | undefined> {
  const painted = await ask({ type: "painted_frames", ms: 300 }, scope)
  const frames = (painted.data as { frames?: unknown } | undefined)?.frames
  return painted.success && typeof frames === "number" ? frames >= PAINTING : undefined
}

export async function captureWindow(path: string, target: Record<string, unknown>): Promise<Picture | undefined> {
  const r = await ask({ type: "macos_screenshot", format: "jpeg", quality: 85, save: false, cwd: process.cwd(), ...target }, {})
  const data = r.data as { dataUrl?: string; width?: number; height?: number } | undefined
  if (!r.success || !data?.dataUrl?.startsWith("data:image/jpeg;base64,")) return undefined
  writeFileSync(path, Buffer.from(data.dataUrl.slice(data.dataUrl.indexOf(",") + 1), "base64"), { mode: 0o600 })
  return { path, kind: "window", w: data.width, h: data.height }
}

/**
 * The real window, only while it shows the run's tab and really paints. Anything less certain gives nothing, and the
 * page is drawn instead: a picture of another tab, or of an old screen, would be worse than a drawn one.
 */
export async function shootBrowserWindow(path: string, scope: Scope): Promise<Picture | undefined> {
  if (!helperHere()) return undefined
  const info = await ask({ type: "page_info" }, scope)
  const tab = info.tabId ?? scope.tab
  if (!info.success || tab === undefined) return undefined
  const before = await windowOfTab(tab, scope)
  if (!before) return undefined
  if (!await paints({ ...scope, tab })) return undefined
  const mine = onScreen((await helper<{ windows?: MacWindow[] }>("front"))?.windows ?? [], before)
  if (!mine) return undefined
  const shot = await captureWindow(path, { window: mine.windowId })
  const after = shot && await windowOfTab(tab, scope)
  if (after?.id === before.id && near(after.bounds, before.bounds)) return shot
  // It may show another tab, and every file in a record's folder is sealed with it.
  rmSync(path, { force: true })
  return undefined
}

/** The front window of an app, which macOS keeps drawing while it is covered. */
export async function shootApp(path: string, app: string): Promise<Picture | string> {
  if (!helperHere()) return "pictures of Mac apps need the helper app"
  return await captureWindow(path, { app }) ?? `no picture of ${app}'s window could be taken`
}

/**
 * The page drawn again from its own content. It is true to the page also when the browser window is covered and has
 * stopped painting. `no_fallback`: the other way to a picture would borrow the tab the person is looking at.
 */
export async function drawPage(path: string, scope: Scope): Promise<Picture | string> {
  const r = await ask({ type: "screenshot", format: "jpeg", quality: 85, no_fallback: true }, scope, true)
  const data = r.data as { dataUrl?: string; width?: number; height?: number } | undefined
  if (!r.success || !data?.dataUrl) return r.error ?? "the page gave no picture"
  writeFileSync(path, Buffer.from(data.dataUrl.slice(data.dataUrl.indexOf(",") + 1), "base64"), { mode: 0o600 })
  return { path, kind: "page", w: data.width, h: data.height }
}

/** Every control on the page as `role:name`, the way a step names its target. */
export async function pageControls(scope: Scope): Promise<string[]> {
  const r = await ask({ type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: 100_000 }, scope)
  const tree = typeof r.data === "string" ? r.data : (r.data as { tree?: string } | undefined)?.tree ?? ""
  return readControls(tree)
}

/** The same for a Mac app, in the spelling its steps use: `AXButton:Save`. The app's own words for a role come without the AX. */
export async function appControls(app: string, role: string): Promise<string[]> {
  const r = await ask({ type: "macos_tree", app, filter: "interactive", depth: 10, maxChars: 100_000 }, {})
  const tree = typeof r.data === "string" ? r.data : (r.data as { tree?: string } | undefined)?.tree ?? ""
  return readControls(tree).map(c => {
    const at = c.indexOf(":"), said = c.slice(0, at)
    return (role.toLowerCase() === `ax${said}` ? role : `AX${said[0].toUpperCase()}${said.slice(1)}`) + c.slice(at)
  })
}

// A name can have quotes in it, and the tree writes them as they are: it ends at the quote with nothing, or a word of the tree's own, behind it.
const CONTROL = /^\s*\[e\d+(?:_\d+)?\] ([\w-]+) "(.*?)"(?=\s*$| [\w-]+=| (?:checked|disabled|selected|required|invalid|aria-hidden)(?: |$))/

export function readControls(tree: string): string[] {
  const out = new Set<string>()
  for (const line of tree.split("\n")) {
    const m = CONTROL.exec(line)
    if (m?.[2]) out.add(`${m[1]}:${m[2]}`)
  }
  return [...out]
}
