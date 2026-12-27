/**
 * cli/macro/native.ts: pictures and films of a real window or screen, through the helper app on a Mac.
 */
import { rmSync } from "node:fs"
import { DESKTOP_STREAM_MEDIA_MAX_BYTES } from "../../shared/desktop-contract"
import { sendCommand } from "../transport"
import { helperHere } from "./activity"
import { captureWindow, paints, windowOfTab, type Scope } from "./pictures"
import type { Picture } from "./sealed-records"
import { isBrowser } from "./steps-mac"
import type { Target } from "./target"

/** A picture, and which moment of its step it shows. */
export type Shot = Picture & { of: number }

export async function bridgeCall<T = Record<string, unknown>>(action: { type: string; [key: string]: unknown }): Promise<T> {
  const r = (await sendCommand(action, undefined, undefined, true)).result
  if (!r.success) throw new Error(r.error ?? "the Interceptor app did not answer")
  return (r.data ?? {}) as T
}

/** Whether the window that is recorded shows the recorded tab now. The tab can be in the front of another window by then. */
export async function showsTab(target: Target, scope: Scope): Promise<boolean> {
  const now = scope.tab === undefined ? undefined : await windowOfTab(scope.tab, scope)
  return !!now && (target.source === "screen" || now.id === target.inWindow)
}

const ANOTHER_TAB = "Another tab was in front at times. Pictures from then are drawn from the page."

/**
 * The real window or screen, or why there is no such picture. A browser window that something covers has stopped
 * painting, and its picture would show an old page; one that shows another tab shows somebody's own business.
 */
export async function photograph(path: string, target: Target, scope: Scope, justUsed = false): Promise<Shot | string> {
  const ofTab = target.tab !== undefined && target.source !== "screen"
  // Asked every time: an agent clicks in a tab that went to the background as well.
  if (ofTab && !await showsTab(target, scope)) return ANOTHER_TAB
  if (target.source === "tab" && !justUsed && !await paints(scope)) return "The browser window was covered at times. Pictures from then are drawn from the page."
  const where = target.source === "screen" ? { mode: "display", excludeSelf: true, ...(target.display ? { display: target.display } : {}) } : { window: target.window!.windowId }
  // A Mac app may have closed the window and opened another, a dialog for example. A browser's other window can be another person's profile.
  const shot = await captureWindow(path, where) ?? (target.source === "window" && !isBrowser(target.window!.bundleId) ? await captureWindow(path, { app: target.window!.app }) : undefined)
  // Someone can change tabs while the picture is taken.
  if (shot && ofTab && !await showsTab(target, scope)) { rmSync(path, { force: true }); return ANOTHER_TAB }
  return shot ? { ...shot, of: 0 } : "The Mac gave no picture of the window at times."
}

/** Measured on 2026-12-22: about 4.4 MB a minute for an ordinary page, so the 100 MiB limit is reached after 20 minutes. */
const FILM = { maxLongEdge: 1280, fps: 5 }

export type Film = { sid: string; began: number; size: () => Promise<{ bytes: number; seconds: number } | undefined>; stop: () => Promise<{ path: string; seconds: number } | undefined> }

/** How long a film can go on, in milliseconds, at the rate it has grown so far. Nothing can be said in its first seconds. */
export const filmLeft = (bytes: number, seconds: number, limit = DESKTOP_STREAM_MEDIA_MAX_BYTES): number => seconds < 20 || bytes <= 0 ? Infinity : (limit - bytes) / (bytes / seconds) * 1000

export async function film(target: Target): Promise<Film> {
  const source = target.source === "screen" ? { ...(target.display ? { display: target.display } : {}), excludeSelf: true } : target.window ? { window: target.window.windowId } : undefined
  if (!source) throw new Error(helperHere() ? "it is not certain which window on the screen shows this tab. One named by its number is never filmed; record the tab in front for a video" : "a video needs the full install on a Mac")
  const { sid } = await bridgeCall<{ sid: string }>({ type: "macos_stream", op: "start", ...source })
  try { await bridgeCall({ type: "macos_stream", op: "record", recordOp: "start", media: true, sid, ...FILM }) } catch (err) { await bridgeCall({ type: "macos_stream", op: "stop", sid }).catch(() => {}); throw err }
  type Media = { duration?: number; artifact?: { filePath?: string; bytes?: number } }
  const began = Date.now(), media = (recordOp: string): Promise<Media | undefined> => bridgeCall<Media>({ type: "macos_stream", op: "record", recordOp, sid }).catch(() => undefined)
  return {
    sid, began,
    size: async () => { const now = await media("status"); return now?.artifact ? { bytes: now.artifact.bytes ?? 0, seconds: now.duration ?? 0 } : undefined },
    stop: async () => {
      const ended = Date.now(), done = await media("stop")
      await bridgeCall({ type: "macos_stream", op: "stop", sid }).catch(() => {})
      return done?.artifact?.filePath ? { path: done.artifact.filePath, seconds: done.duration ?? (ended - began) / 1000 } : undefined
    },
  }
}
