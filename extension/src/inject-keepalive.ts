// Render keep-alive for hidden managed tabs.
//
// Chromium sends no compositor frames to a hidden tab, so requestAnimationFrame
// never fires there, and the page reads `document.hidden === true`. Apps that
// gate their rendering on either never draw, and agents used to `tab switch`
// the tab into view to make them. This installs, inert, on every page from the
// MAIN-world document_start script; `tab keepalive <id>` switches it on for one
// tab. While on and the tab is really hidden, the page reads visible and queued
// animation-frame callbacks run from a timer. Chromium still throttles
// background timers (one wake-up per second after 10 s hidden), and
// IntersectionObserver / ResizeObserver callbacks need a real lifecycle update,
// so those stay quiet; the CLI result says so.
//
// The hooks are shells (inject-native.ts) that always run the native function
// first, so a page sees the browser's text, descriptors, and errors.
// A page's animation-frame callback goes to the browser as it is: a stack taken
// inside it has no frame of ours. The state is
// returned to inject-net, which flips it when the background sends the
// keep-alive event; nothing is stored on the page.
import { natives, replaceMethod, wrapApply, wrapGetter } from "./inject-native"

export type KeepaliveState = {
  on: boolean
  set: (on: boolean) => boolean
}

const FRAME_MS = 16

type Found = { owner: object; desc: PropertyDescriptor }

// The override goes on the object that actually owns the getter (Document
// prototype in Chromium), not on a fixed prototype: a nearer definition on
// the chain would shadow it otherwise.
function inheritedDescriptor(obj: object, name: string): Found | undefined {
  let o: object | null = obj
  while (o) {
    const desc = Object.getOwnPropertyDescriptor(o, name)
    if (desc) return { owner: o, desc }
    o = Object.getPrototypeOf(o)
  }
  return undefined
}

export function installRenderKeepalive(win: Window & typeof globalThis): KeepaliveState | null {
  const doc = win.document
  const vis = inheritedDescriptor(doc, "visibilityState")
  const hidden = inheritedDescriptor(doc, "hidden")
  const hasFocus = inheritedDescriptor(doc, "hasFocus")
  const nativeRaf = win.requestAnimationFrame
  const nativeCaf = win.cancelAnimationFrame
  if (!vis?.desc.get || !hidden?.desc.get || typeof hasFocus?.desc.value !== "function" ||
      typeof nativeRaf !== "function" || typeof nativeCaf !== "function") return null
  const origHidden = hidden.desc.get
  const origHasFocus = hasFocus.desc.value as (this: Document) => boolean

  const realHidden = (): boolean => {
    try { return !!natives.apply(origHidden, doc, []) } catch { return false }
  }
  // Taken now: a page that replaces performance.now later does not see our calls.
  const perf = win.performance
  const perfNow = perf.now
  const now = (): number => natives.apply(perfNow, perf, []) as number

  // Requests the browser has not delivered yet, with the time each was made.
  // A page's callback is handed to the browser unwrapped, so it runs as its own
  // function; the drain cancels the native request before calling it, so it
  // never runs twice. Tracked: every request made while the tab is hidden (a
  // hidden tab never delivers it), and while keep-alive is on also the ones made
  // while visible, since the tab may hide before the browser paints them. Those
  // are dropped once delivered: a frame delivers every request made before it
  // started, and one internal frame callback per frame (keep-alive on only)
  // reads that start time.
  const pending = new Map<number, { cb: FrameRequestCallback; at: number }>()
  let sentinel = 0
  const armSentinel = (): void => {
    if (sentinel || !state.on || realHidden() || pending.size === 0) return
    sentinel = natives.apply(nativeRaf, win, [(frameStart: number) => {
      sentinel = 0
      for (const [id, entry] of pending) if (entry.at < frameStart) pending.delete(id)
      armSentinel()
    }]) as number
  }
  let timer: number | null = null

  const state: KeepaliveState = {
    on: false,
    set(on: boolean): boolean {
      if (state.on === on) return on
      state.on = on
      try { doc.dispatchEvent(new win.Event("visibilitychange")) } catch {}
      ensureDrain()
      return on
    }
  }

  // Tick source while really hidden. Chromium aligns a hidden page's own
  // timers to one wake-up per second (3 ticks in 2 s measured), so a
  // setTimeout-driven drain gives about one frame per second. A dedicated
  // worker's timer is not aligned (186 ticks in 2 s measured on the same tab),
  // so the ticks come from a Blob worker and setTimeout is only the fallback
  // for pages whose CSP forbids blob: workers. One drain per tick, only while
  // callbacks are pending; a re-queuing callback is picked up by the next tick,
  // never by a re-entrant drain (that burst until the stack overflowed).
  const drain = (): void => {
    if (!state.on || !realHidden() || pending.size === 0) return
    const batch = Array.from(pending.entries())
    pending.clear()
    const frameTime = now()
    for (const [id, { cb }] of batch) {
      // The native request is cancelled too: a hidden tab never delivers it,
      // so without this every drained frame would stay queued in Chromium
      // (about 60 closures per second) and all fire at once on the next paint.
      natives.apply(nativeCaf, win, [id])
      try { cb(frameTime) } catch {}
    }
  }
  let worker: Worker | null = null
  let workerBlocked = false
  const startTicker = (): void => {
    if (worker || timer !== null) return
    if (workerBlocked) { scheduleFallback(); return }
    try {
      const src = "setInterval(function(){postMessage(0)}," + FRAME_MS + ")"
      worker = new win.Worker(win.URL.createObjectURL(new win.Blob([src], { type: "text/javascript" })))
      worker.onmessage = drain
      worker.onerror = () => { workerBlocked = true; stopTicker(); scheduleFallback() }
    } catch {
      workerBlocked = true
      scheduleFallback()
    }
  }
  const scheduleFallback = (): void => {
    if (timer !== null) return
    timer = win.setTimeout(() => { timer = null; drain(); if (state.on && realHidden() && pending.size > 0) scheduleFallback() }, FRAME_MS)
  }
  const stopTicker = (): void => {
    if (worker) { try { worker.terminate() } catch {} worker = null }
    if (timer !== null) { win.clearTimeout(timer); timer = null }
  }
  const ensureDrain = (): void => {
    // Visible with keep-alive off: the browser delivers everything itself.
    if (!realHidden() && !state.on) pending.clear()
    if (state.on && realHidden()) startTicker()
    else { stopTicker(); armSentinel() }
  }

  // A non-function callback goes straight to the native call, which throws its own TypeError.
  replaceMethod(win, "requestAnimationFrame", () => wrapApply(nativeRaf, (raf, self, args) => {
    const id = natives.apply(raf, self, args) as number
    const cb = args[0]
    if (typeof cb === "function" && (state.on || realHidden())) {
      pending.set(id, { cb: cb as FrameRequestCallback, at: now() })
      ensureDrain()
    }
    return id
  }))
  replaceMethod(win, "cancelAnimationFrame", () => wrapApply(nativeCaf, (caf, self, args) => {
    pending.delete(args[0] as number)
    return natives.apply(caf, self, args)
  }))

  // The native getter runs first in every case, so a wrong receiver still throws.
  wrapGetter(vis.owner, "visibilityState", (get, self) => {
    const real = natives.apply(get, self, [])
    return state.on ? "visible" : real
  })
  wrapGetter(hidden.owner, "hidden", (get, self) => {
    const real = natives.apply(get, self, [])
    return state.on ? false : real
  })
  Object.defineProperty(hasFocus.owner, "hasFocus", {
    ...hasFocus.desc,
    value: wrapApply(origHasFocus, (focus, self, args) => {
      const real = natives.apply(focus, self, args)
      return state.on ? true : real
    }),
  })

  // A tab that was visible and then hidden again needs the drain restarted.
  // Called at document_start, before page scripts can replace addEventListener.
  doc.addEventListener("visibilitychange", ensureDrain)

  return state
}
