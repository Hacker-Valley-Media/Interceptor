/**
 * cli/macro/target.ts: what is recorded. "The tab in front" is decided by the order of the windows on the screen,
 * which the helper app knows, and not by the browser's own idea of focus: the tray may have the keyboard.
 */
import { readDefaultContext } from "../../shared/user-config"
import { parseContextFlag } from "../parse"
import { sendCommand } from "../transport"
import { helper, helperHere } from "./activity"
import { ask, painting, saysPage } from "./pictures"
import { VERSION } from "../version"
import type { RecordOptions } from "./record"
import type { Source } from "./settings"
import { isBrowser } from "./steps-mac"

export type Bounds = { x: number; y: number; w: number; h: number }
export type MacWindow = { app: string; bundleId: string; pid: number; windowId: number; title: string; bounds: Bounds }
export type Front = { window?: MacWindow; windows: MacWindow[]; display?: { id: number; w: number; h: number } }
export type Target = { source: Source; what: string; app: string; url?: string; tab?: number; context?: string; window?: MacWindow; /** The browser's own number for `window`, when the recorded tab is in it. */ inWindow?: number; display?: number; screen?: { w: number; h: number }; notice?: string }

type Tab = { id: number; url?: string; title?: string; active: boolean; managed?: boolean }
type BrowserWindow = { id: number; type?: string; state?: string; focused?: boolean; left?: number; top?: number; width?: number; height?: number; tabs?: Tab[] }

export async function contexts(): Promise<string[]> {
  const list = (await sendCommand({ type: "contexts" }, undefined, undefined, true)).result.data
  return (Array.isArray(list) ? list.map(String) : []).filter(id => !/^(?:runtime|cdp|ios|app):/.test(id))
}

/** The browser a command goes to when it names none: the only one there is, or the person's saved default. */
const usual = (ids: string[]): string | undefined => ids.length === 1 ? ids[0] : ids.find(id => id === readDefaultContext())

const NO_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/**
 * The browser a macro names as its own. Not the only one there is while nobody has given it a name: it gets a new number
 * when the extension is installed again, and its macros would be refused although there is nowhere else they could go.
 */
export const browserToName = async (context: string | undefined): Promise<string | undefined> =>
  context && NO_NAME.test(context) && (await contexts()).length < 2 ? undefined : context

/** After a restart of the daemon the browsers come back one by one, and the first one back may be another one. */
const BACK_MS = 3000

/**
 * A macro runs in the browser it was recorded in, or in one named for this run. Never in another by itself: that one can be
 * signed in as somebody else. INTERCEPTOR_CONTEXT is set for a whole lane and not for this macro, so it does not count.
 * Said in the environment, so every step, picture and check of the run gets the same.
 */
export async function goToItsBrowser(name: string, recorded: string | undefined, rawArgs: string[]): Promise<void> {
  if (!recorded || parseContextFlag(rawArgs) !== undefined) return
  for (const until = Date.now() + BACK_MS; !(await contexts()).includes(recorded); await Bun.sleep(200)) {
    if (Date.now() >= until) throw new Error(`recorded in ${recorded}, which is not connected now; open it, pass --context <name>, or change it: interceptor macro set ${name} --browser <name>`)
  }
  process.env.INTERCEPTOR_CONTEXT = recorded
}

const windowsOf = async (context: string): Promise<BrowserWindow[]> => ((await ask({ type: "window_list" }, { context })).data ?? []) as BrowserWindow[]

/** What a person meets right after an update: the browser goes on with the extension, and the page with the script, it had. */
export class OldExtension extends Error {
  constructor(context: string | undefined) {
    // Safari's extension comes in a package of its own: neither a reload nor a restart makes it a newer one.
    super(context === "safari" ? `Safari still runs Interceptor's extension from before the update. Install the Interceptor Safari package that belongs to this version (Interceptor-Safari-${VERSION}.pkg), then reload the tab and record again`
      : "this browser still runs Interceptor's extension from before the update. Reload the extension (interceptor reload, or restart the browser), then reload the tab and record again")
  }
}

type Placed = { context: string; w: BrowserWindow }
/** The browser windows that stand where this window stands on the screen. */
export function samePlace(all: Placed[], front: MacWindow): Placed[] {
  const near = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) <= 2
  return all.filter(({ w }) => w.state !== "minimized" && near(w.left, front.bounds.x) && near(w.top, front.bounds.y) && near(w.width, front.bounds.w) && near(w.height, front.bounds.h))
}

/**
 * The browser window that is this window on the screen. Place and title are not enough: a browser that is not connected
 * can have a window of the same size, in the same place, with the same page, and the connected one lies behind it.
 * The one behind is fully covered, and a covered browser stops painting, which its page can be asked.
 */
async function sameWindow(all: Placed[], front: MacWindow): Promise<Placed | undefined> {
  const shown: Placed[] = [], silent: Placed[] = []
  // Another app's window can stand there too, and one that lets the browser shine through does not stop it from painting.
  for (const p of isBrowser(front.bundleId) ? samePlace(all, front) : []) {
    const tab = p.w.tabs?.find(t => t.active)
    const seen = tab && await painting({ tab: tab.id, context: p.context, anyTab: true })
    if (seen) shown.push(p)
    // A page of the browser's own has no script in it that could answer. Any other that does not answer has an old one.
    else if (tab && seen === undefined) silent.push(p)
  }
  if (!shown.length && silent.length) {
    const own = silent.find(({ w }) => !/^https?:/.test(w.tabs?.find(t => t.active)?.url ?? ""))
    if (own) return own
    throw new OldExtension(silent[0].context)
  }
  if (shown.length < 2) return shown[0]
  const titled = shown.filter(({ w }) => { const t = w.tabs?.find(t => t.active)?.title; return !!t && front.title.startsWith(t) })
  return titled.length === 1 ? titled[0] : undefined
}

/** "Harbor" for a page: the last part of its title after a separator, else its site. */
export function appName(tab: Pick<Tab, "title" | "url">): string {
  let site = ""
  try { site = new URL(tab.url ?? "").host.replace(/^www\./, "") } catch {}
  const parts = (tab.title ?? "").split(/\s+[-–|·:]\s+/).map(s => s.trim()).filter(Boolean)
  return (parts.length > 1 && parts.at(-1)!.length <= 40 ? parts.at(-1)! : site || parts[0] || "the browser").slice(0, 60)
}

function pageTarget(tab: Tab, context: string, shown: Pick<Target, "window" | "inWindow"> = {}): Target {
  if (!/^https?:/.test(tab.url ?? "")) throw new Error(`this tab (${(tab.url ?? "").slice(0, 60) || "a new tab"}) is one of the browser's own pages, which cannot be recorded; open the page you want first`)
  const app = appName(tab)
  return { source: "tab", what: (tab.title || app).slice(0, 80), app, url: tab.url, tab: tab.id, context, ...shown }
}

/** The tab someone is looking at, in whichever connected browser that is. */
async function frontTab(o: RecordOptions, front: Front | undefined): Promise<Target> {
  const ids = o.context ? [o.context] : await contexts()
  if (!ids.length) throw new Error("no browser is connected (see: interceptor status)")
  const all = (await Promise.all(ids.map(async context => (await windowsOf(context)).map(w => ({ context, w }))))).flat()
  let found: { context: string; w: BrowserWindow } | undefined
  if (front?.window) {
    found = await sameWindow(all, front.window)
    if (!found) throw new Error(`the window in front is ${front.window.app}${front.window.title ? ` (${front.window.title.slice(0, 60)})` : ""}, which is not a connected browser. Bring the browser tab to the front, or record the window`)
  } else {
    const focused = all.filter(({ w }) => w.focused && w.type !== "devtools")
    if (focused.length !== 1) throw new Error(focused.length ? "more than one browser is in front; name one with --context" : "no browser window is in front; name a tab with --tab <id>")
    found = focused[0]
  }
  const tab = found.w.tabs?.find(t => t.active)
  if (!tab) throw new Error("the browser window in front shows no tab")
  // Its pictures and its film are of a window only when that one says the page's title too. Else the page is drawn.
  return pageTarget(tab, found.context, { inWindow: found.w.id, window: front?.window && saysPage(front.window, tab.title ?? "") ? front.window : undefined })
}

async function managed(tab: number, context: string | undefined): Promise<Tab> {
  const r = await ask({ type: "tab_list" }, { context })
  if (!r.success) throw new Error(r.error ?? "the browser did not answer")
  const found = ((r.data ?? []) as Tab[]).find(t => t.id === tab)
  if (!found) throw new Error(`there is no tab ${tab}${context ? ` in ${context}` : ""} (see: interceptor tabs)`)
  return found
}

export async function findTarget(o: RecordOptions): Promise<Target> {
  const front = helperHere() ? await helper<Front>("front") : undefined
  if (o.screen || o.window) {
    if (!front) throw new Error("recording a window or the screen needs the full install on a Mac (interceptor upgrade --full), with the Interceptor app running")
    // A browser tab in front is recorded by the page's own recorder too: it knows the page's controls. The person's own
    // tab only when that was said, as for a tab alone.
    let theirs = false
    const tabInFront = async (): Promise<Target | undefined> => {
      const page = await frontTab(o, front).catch((err: Error) => { if (err instanceof OldExtension) throw err; return undefined })
      if (!page || o.anyTab || (await managed(page.tab!, page.context)).managed) return page
      theirs = true
      return undefined
    }
    const notice = (page: Target | undefined, window: MacWindow | undefined): { notice?: string } => page || !window || !isBrowser(window.bundleId) ? {}
      : { notice: `Clicks inside this page in ${window.app} are kept without names. ${theirs ? "Add --any-tab if the person agrees that their own tab is recorded." : "That browser is not connected to Interceptor, or shows a page of its own."}` }
    if (o.screen) {
      const page = await tabInFront()
      return { ...page, source: "screen", what: "Full screen", app: page?.app ?? "This Mac", window: front.window, display: front.display?.id, screen: front.display, ...notice(page, front.window) }
    }
    const window = o.window === "front" ? front.window : front.windows.find(w => String(w.windowId) === o.window)
    if (!window) throw new Error(o.window === "front" ? "there is no window in front" : `there is no window ${o.window} (see: interceptor macos windows)`)
    const page = window === front.window ? await tabInFront() : undefined
    return { ...page, source: "window", what: (window.title || window.app).slice(0, 80), app: page?.app ?? window.app, window, ...notice(page, window) }
  }
  const target = o.tab === undefined || o.tab === "front" ? await frontTab(o, front) : undefined
  const context = target?.context ?? o.context ?? usual(await contexts())
  const tab = await managed(target?.tab ?? Number(o.tab), context)
  // From a command line, a tab outside Interceptor's groups needs the same word as everywhere else. In the tray the person pressed the button.
  if (!tab.managed && !o.anyTab) throw new Error(`tab ${tab.id} is the person's own, outside Interceptor's tab groups. Recording it needs their explicit go-ahead: add --any-tab`)
  if (target) return target
  const page = pageTarget(tab, context ?? "")
  if (!context) delete page.context
  // No window: a tab named by its number can be behind anything, and a picture of what stands in its place is somebody's own business.
  return page
}
