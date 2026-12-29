// The one change to 2.1.30's navigation wait, on Chromium. A tab with no request record (a page a
// service worker supplied, a restored page, any tab after a worker restart) used to be taken
// for navigating whenever it was loading, so act on a page still loading a picture waited ten seconds and
// returned no result. Navigation events now say whether a navigation is under way, and whether the
// tab's document has arrived and been parsed. test/nav-status.test.ts
// is 2.1.30's own test file, unchanged, and covers everything else about the handler.
import { describe, expect, test } from "bun:test"
import { createNavHeard, createNavStatus, handleNavStatus, registerNavStatus } from "../extension/src/background/nav-status"

const NONE = "00000000000000000000000000000000"
const frame = (url: string, documentId?: string, tabId = 7) => ({ tabId, frameId: 0, url, ...(documentId ? { documentId } : {}) })
const abort = (url: string, tabId = 7) => ({ ...frame(url, NONE, tabId), error: "net::ERR_ABORTED" })

describe("what navigation events say about a tab", () => {
  test("a navigation is pending from its start until it is cancelled or a document arrives", () => {
    const h = createNavHeard()
    expect([h.pending(7), h.arrivals(7)]).toEqual([false, 0])
    h.navigationStarted(frame("http://a.test/one"))
    expect(h.pending(7)).toBe(true)
    h.navigationCommitted(frame("http://a.test/one", "D1"))
    expect([h.pending(7), h.arrivals(7)]).toEqual([false, 1])
    // A 204 or a download, as Chrome sends it: an abort that names no document. The page stays.
    h.navigationStarted(frame("http://a.test/file"))
    h.navigationFailed(abort("http://a.test/file"))
    expect([h.pending(7), h.arrivals(7)]).toEqual([false, 1])
    // Two overlapping starts: cancelling one leaves the other; one more end than starts changes nothing.
    h.navigationStarted(frame("http://a.test/a")); h.navigationStarted(frame("http://a.test/b"))
    h.navigationFailed(abort("http://a.test/a"))
    expect(h.pending(7)).toBe(true)
    h.navigationFailed(abort("http://a.test/b")); h.navigationFailed(abort("http://a.test/b"))
    expect(h.pending(7)).toBe(false)
    // The browser's own error page is a document that arrives.
    h.navigationStarted(frame("http://nope.invalid/"))
    h.navigationFailed({ ...frame("http://nope.invalid/", "E1"), error: "net::ERR_NAME_NOT_RESOLVED" })
    expect([h.pending(7), h.arrivals(7)]).toEqual([false, 2])
    // A browser that names no documents (Safari): every commit is an arrival.
    h.navigationCommitted(frame("http://a.test/two")); h.navigationCommitted(frame("http://a.test/three"))
    expect(h.arrivals(7)).toBe(4)
  })

  test("a start whose end is never heard cannot hold what comes after: an arrival ends it, and it goes stale", () => {
    const realNow = Date.now
    try {
      let now = 2_000_000
      Date.now = () => now
      const h = createNavHeard()
      // A lost end, then a navigation that starts and arrives: nothing is left pending.
      h.navigationStarted(frame("http://a.test/lost")); h.navigationStarted(frame("http://a.test/next"))
      h.navigationCommitted(frame("http://a.test/next", "D1"))
      expect(h.pending(7)).toBe(false)
      // Believed for longer than any wait a command can ask for (170 s), not for ever.
      h.navigationStarted(frame("http://a.test/lost"))
      now += 171_000
      expect(h.pending(7)).toBe(true)
      now += 600_000
      expect(h.pending(7)).toBe(false)
      // And it does not come back to life behind a later navigation that is then cancelled.
      h.navigationStarted(frame("http://a.test/file"))
      h.navigationFailed(abort("http://a.test/file"))
      expect(h.pending(7)).toBe(false)
      // 65 overlapping starts and 64 cancellations leave one.
      for (let i = 0; i < 65; i++) h.navigationStarted(frame("http://a.test/n"))
      for (let i = 0; i < 64; i++) h.navigationFailed(abort("http://a.test/n"))
      expect(h.pending(7)).toBe(true)
    } finally { Date.now = realNow }
  })

  test("a failure that names the document already in the tab is that document's own: nothing ends, nothing arrives; a body that broke off leaves it as parsed as it will be", () => {
    const h = createNavHeard()
    h.navigationStarted(frame("http://a.test/big")); h.navigationCommitted(frame("http://a.test/big", "A"))
    // A link is clicked while A's body is still coming in: A's own load is cut short (an abort naming A).
    h.navigationStarted(frame("http://a.test/next"))
    h.navigationFailed({ ...frame("http://a.test/big", "A"), error: "net::ERR_ABORTED" })
    // The click's navigation is still pending, and A stays unparsed (a loading tab with an unparsed document is waited for).
    expect([h.pending(7), h.arrivals(7), h.parsed(7)]).toEqual([true, 1, false])
    // A's body breaks off instead: no arrival, nothing ended, and A will never be parsed further.
    const broken = createNavHeard()
    broken.navigationStarted(frame("http://a.test/big")); broken.navigationCommitted(frame("http://a.test/big", "A"))
    broken.navigationFailed({ ...frame("http://a.test/big", "A"), error: "net::ERR_CONTENT_LENGTH_MISMATCH" })
    expect([broken.pending(7), broken.arrivals(7), broken.parsed(7)]).toEqual([false, 1, true])
    // With a navigation under way when the body breaks off: that navigation is still under way.
    const during = createNavHeard()
    during.navigationCommitted(frame("http://a.test/big", "A")); during.navigationStarted(frame("http://a.test/next"))
    during.navigationFailed({ ...frame("http://a.test/big", "A"), error: "net::ERR_CONTENT_LENGTH_MISMATCH" })
    expect([during.pending(7), during.arrivals(7), during.parsed(7)]).toEqual([true, 1, true])
    // The same error for another document is that document arriving as the browser's error page.
    broken.navigationFailed({ ...frame("http://a.test/next", "E1"), error: "net::ERR_CONTENT_LENGTH_MISMATCH" })
    expect([broken.arrivals(7), broken.parsed(7)]).toEqual([2, true])
  })

  test("parsed belongs to the document in the tab: its own DOMContentLoaded, an error page at once, or a tab the browser reports finished", () => {
    const h = createNavHeard()
    expect(h.parsed(7)).toBe(false)
    h.navigationCommitted(frame("http://a.test/two", "D2"))
    h.documentParsed(frame("http://a.test/one", "D1")) // a late DOMContentLoaded of the page before
    expect(h.parsed(7)).toBe(false)
    h.documentParsed(frame("http://a.test/two", "D2"))
    expect(h.parsed(7)).toBe(true)
    // A new document starts unparsed.
    h.navigationCommitted(frame("http://a.test/three", "D3"))
    expect(h.parsed(7)).toBe(false)
    // A browser that names no documents (Safari): the mark goes to the document showing.
    h.navigationCommitted(frame("http://a.test/four")); h.documentParsed(frame("http://a.test/four"))
    expect(h.parsed(7)).toBe(true)
    // The browser's own error page has nothing left to parse, and keeps that through a commit of the same document.
    h.navigationFailed({ ...frame("http://nope.invalid/", "E1"), error: "net::ERR_NAME_NOT_RESOLVED" })
    expect(h.parsed(7)).toBe(true)
    h.navigationCommitted(frame("http://nope.invalid/", "E1"))
    expect(h.parsed(7)).toBe(true)
    // A restored page fires no DOMContentLoaded. Its completion event marks it (the same handler), and so does a tab the browser reports finished.
    h.navigationCommitted(frame("http://a.test/two", "D2"))
    h.documentParsed(frame("http://a.test/two", "D2")) // onCompleted
    expect(h.parsed(7)).toBe(true)
    h.navigationCommitted(frame("http://a.test/nine", "D9"))
    expect(h.parsed(7)).toBe(false)
    h.tabComplete(7)
    expect(h.parsed(7)).toBe(true)
    h.tabComplete(8) // nothing heard for that tab: nothing to mark
    expect(h.parsed(8)).toBe(false)
  })

  test("a prerendered page, a child frame and a closed tab count for nothing; what is kept is per open tab", () => {
    const h = createNavHeard()
    h.navigationCommitted(frame("http://a.test/two", "D2"))
    for (const d of [{ ...frame("http://a.test/next", "P1"), documentLifecycle: "prerender" }, { tabId: 7, frameId: 4, url: "http://ads.test/", documentId: "C1" }]) {
      h.navigationStarted(d); h.navigationCommitted(d); h.documentParsed(d); h.navigationFailed({ ...d, error: "net::ERR_FAILED" })
    }
    expect([h.pending(7), h.arrivals(7), h.parsed(7)]).toEqual([false, 1, false])
    // 3,000 tabs navigate; the first tab's record is still there, not pushed out by the others.
    for (let tabId = 100; tabId < 3100; tabId++) { h.navigationStarted(frame("http://b.test/", undefined, tabId)); h.navigationCommitted(frame("http://b.test/", "B" + tabId, tabId)); h.navigationStarted(frame("http://b.test/x", undefined, tabId)) }
    expect(h.arrivals(7)).toBe(1)
    expect(h.sizes()).toEqual({ starts: 3000, showing: 3001, closed: 0 })
    // They close: nothing of them is left but the newest few hundred markers, and their late events bring nothing back.
    for (let tabId = 100; tabId < 3100; tabId++) { h.forget(tabId); h.navigationStarted(frame("http://b.test/late", undefined, tabId)); h.navigationCommitted(frame("http://b.test/late", "L", tabId)) }
    expect(h.sizes()).toEqual({ starts: 0, showing: 1, closed: 400 })
    h.forget(7)
    expect([h.pending(7), h.arrivals(7)]).toEqual([false, 0])
  })
})

describe("nav_status with no request record", () => {
  type Tab = { status?: string; pendingUrl?: string }
  /** Asks with 2.1.30's own dependencies plus what was heard; the wait is a stub that says whether it was entered and runs the poll once. */
  const ask = async (tab: Tab, heard: ReturnType<typeof createNavHeard> | undefined, o: { wait?: number; during?: () => void; settledOn?: "dom" | "complete" | "timeout" } = {}) => {
    const previous = (globalThis as any).chrome
    ;(globalThis as any).chrome = { tabs: { get: async () => tab }, webNavigation: { getFrame: async () => ({ errorOccurred: false }) } }
    let waited = false
    const polled: (boolean | undefined)[] = []
    try {
      const result = await handleNavStatus({ type: "nav_status", wait: o.wait ?? 5000 }, 7, {
        state: () => undefined, heard,
        waitForTabLoad: (async (_tab: number, _ms?: number, _nav?: unknown, poll?: () => Promise<boolean>) => {
          waited = true
          polled.push(await poll?.())
          o.during?.()
          polled.push(await poll?.())
          return { ready: true, elapsed: 5, settledOn: o.settledOn ?? "complete" }
        }) as never,
      })
      return { data: result.data, waited, polled }
    } finally { (globalThis as any).chrome = previous }
  }
  /** A document heard to arrive and to be parsed in tab 7. */
  const settled = () => { const h = createNavHeard(); h.navigationStarted(frame("http://a.test/hub")); h.navigationCommitted(frame("http://a.test/hub", "D1")); h.documentParsed(frame("http://a.test/hub", "D1")); return h }

  test("a tab whose document was heard to arrive and to be parsed, and that is only still loading, is not navigating (the reported defect)", async () => {
    const answer = await ask({ status: "loading" }, settled())
    expect(answer.waited).toBe(false)
    expect(answer.data).toEqual({ inFlight: false, navigated: false })
    // 2.1.30 on the same tab (nothing heard, or a browser with no navigation events): waited, and called it in flight.
    for (const heard of [undefined, createNavHeard()]) {
      const before = await ask({ status: "loading" }, heard, { settledOn: "timeout" })
      expect(before.waited).toBe(true)
      expect(before.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    }
  })

  test("a navigation heard to start is waited for, and its page is the answer", async () => {
    const h = settled()
    h.navigationStarted(frame("http://a.test/next"))
    const tab: Tab = { status: "loading" }
    const answer = await ask(tab, h, { during: () => { h.navigationCommitted(frame("http://a.test/next", "D2")); tab.status = "complete" } })
    expect(answer.waited).toBe(true)
    // While it was pending the poll said "not loaded"; with the page arrived and the tab finished, "loaded".
    expect(answer.polled).toEqual([false, true])
    expect(answer.data).toEqual({ inFlight: false, navigated: true })
    // The same on a tab that stays "complete" through the navigation (not known for Safari either way): still waited for.
    const quiet = settled()
    quiet.navigationStarted(frame("http://a.test/next"))
    const still = await ask({ status: "complete" }, quiet, { during: () => quiet.navigationCommitted(frame("http://a.test/next", "D2")) })
    expect([still.waited, still.polled[0]]).toEqual([true, false])
    expect(still.data).toEqual({ inFlight: false, navigated: true })
  })

  test("a document that arrived just before the question and is not parsed yet is waited for, as before, until it is parsed: not until its last picture", async () => {
    // The action's page committed in the moment between the click and this question (a fast server). No request record.
    for (const withIds of [true, false]) {
      const h = settled()
      h.navigationStarted(frame("http://a.test/next")); h.navigationCommitted(frame("http://a.test/next", withIds ? "D2" : undefined))
      // The tab never stops loading: the new page has a picture that never finishes.
      const answer = await ask({ status: "loading" }, h, { during: () => h.documentParsed(frame("http://a.test/next", withIds ? "D2" : undefined)) })
      expect(answer.waited).toBe(true) // 2.1.30 waits here too (the tab is loading)
      // Not loaded while unparsed; loaded once parsed, though the tab still says loading.
      expect(answer.polled).toEqual([false, true])
      // It is the page this action led to.
      expect(answer.data).toEqual({ inFlight: false, navigated: true })
    }
    // The same document, asked about again later: parsed, only still loading its picture. No wait.
    const h = settled()
    h.navigationStarted(frame("http://a.test/next")); h.navigationCommitted(frame("http://a.test/next", "D2")); h.documentParsed(frame("http://a.test/next", "D2"))
    const later = await ask({ status: "loading" }, h)
    expect(later.waited).toBe(false)
    expect(later.data).toEqual({ inFlight: false, navigated: false })
    // A restored page (no DOMContentLoaded) in a finished tab: nothing to wait for.
    const restored = createNavHeard()
    restored.navigationCommitted(frame("http://a.test/back", "D1"))
    const back = await ask({ status: "complete" }, restored)
    expect(back.waited).toBe(false)
    expect(restored.parsed(7)).toBe(true)
  })

  test("a navigation that was cancelled (a 204, a download) left the page where it was: waited for, and not reported as a navigation", async () => {
    const h = settled()
    h.navigationStarted(frame("http://a.test/file"))
    const tab: Tab = { status: "loading" }
    const answer = await ask(tab, h, { during: () => { h.navigationFailed(abort("http://a.test/file")); tab.status = "complete" } })
    expect(answer.waited).toBe(true)
    expect(answer.data).toEqual({ inFlight: false, navigated: false })
    // 2.1.30's own answer for the same wait (no arrivals heard): the tab finished, so it calls it a navigation.
    const baselineTab: Tab = { status: "loading" }
    const before = await ask(baselineTab, undefined, { during: () => { baselineTab.status = "complete" }, settledOn: "complete" })
    expect(before.waited).toBe(true)
    expect(before.data).toEqual({ inFlight: false, navigated: true })
    // A page restored from the back/forward cache (completed, no DOMContentLoaded) and then a 204: not a navigation either.
    const restored = createNavHeard()
    restored.navigationCommitted(frame("http://a.test/back", "D1")); restored.documentParsed(frame("http://a.test/back", "D1")) // its onCompleted
    restored.navigationStarted(frame("http://a.test/file"))
    const restoredTab: Tab = { status: "loading" }
    const after204 = await ask(restoredTab, restored, { during: () => { restored.navigationFailed(abort("http://a.test/file")); restoredTab.status = "complete" } })
    expect(after204.data).toEqual({ inFlight: false, navigated: false })
    // A tab that closes during the wait: its record goes, and that is not a document arriving.
    const closing = settled()
    closing.navigationStarted(frame("http://a.test/next"))
    const closed = await ask({ status: "loading" }, closing, { during: () => closing.forget(7) })
    expect(closed.waited).toBe(true)
    expect((closed.data as { navigated: boolean }).navigated).toBe(false)
  })

  test("the browser's pending address is believed whatever was heard, and a navigation still pending after the wait is in flight", async () => {
    const pendingAddress = await ask({ status: "loading", pendingUrl: "http://a.test/next" }, settled(), { settledOn: "timeout" })
    expect(pendingAddress.waited).toBe(true)
    expect(pendingAddress.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    const h = settled()
    h.navigationStarted(frame("http://a.test/slow"))
    const stillPending = await ask({ status: "complete" }, h, { settledOn: "timeout" })
    expect(stillPending.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
  })

  test("a question with no wait never waits, and calls nothing in flight on what it heard", async () => {
    const h = settled()
    h.navigationStarted(frame("http://a.test/next"))
    const previous = (globalThis as any).chrome
    ;(globalThis as any).chrome = { tabs: { get: async () => ({ status: "loading" }) }, webNavigation: { getFrame: async () => ({ errorOccurred: false }) } }
    try {
      const result = await handleNavStatus({ type: "nav_status" }, 7, { state: () => undefined, heard: h, waitForTabLoad: (async () => { throw new Error("must not wait") }) as never })
      expect(result.data).toEqual({ inFlight: false, navigated: false })
    } finally { (globalThis as any).chrome = previous }
  })
})

describe("nav_status with the finished request record of the page before", () => {
  /** Tab 7 holds a page that came from the network: its request was answered, it arrived and was parsed. */
  const ask = async (then: (h: ReturnType<typeof createNavHeard>) => void, during: (h: ReturnType<typeof createNavHeard>) => void, settledOn: "dom" | "timeout" = "dom") => {
    const previous = (globalThis as any).chrome
    ;(globalThis as any).chrome = { tabs: { get: async () => ({ status: "complete" }) }, webNavigation: { getFrame: async () => ({ errorOccurred: false }) } }
    const nav = createNavStatus(), h = createNavHeard()
    nav.requestStarted({ tabId: 7, requestId: "1", url: "http://a.test/" }); h.navigationStarted(frame("http://a.test/"))
    nav.responseStarted({ tabId: 7, requestId: "1", url: "http://a.test/", statusCode: 200 })
    h.navigationCommitted(frame("http://a.test/", "D1")); h.documentParsed(frame("http://a.test/", "D1"))
    then(h)
    const polled: (boolean | undefined)[] = []
    try {
      const { data } = await handleNavStatus({ type: "nav_status", wait: 5000 }, 7, { state: nav.get, heard: h,
        waitForTabLoad: (async (_tab: number, _ms?: number, _nav?: unknown, poll?: () => Promise<boolean>) => {
          polled.push(await poll?.()); during(h); polled.push(await poll?.())
          return { ready: true, elapsed: 5, settledOn }
        }) as never })
      return { data: data as { inFlight: boolean; navigated: boolean; timedOut?: boolean }, polled }
    } finally { (globalThis as any).chrome = previous }
  }

  test("a page a service worker supplies makes no request: the navigation heard to start is waited for", async () => {
    const answer = await ask((h) => h.navigationStarted(frame("http://a.test/orders")),
      (h) => { h.navigationCommitted(frame("http://a.test/orders", "D2")); h.documentParsed(frame("http://a.test/orders", "D2")) })
    expect(answer.polled).toEqual([false, true])
    expect(answer.data).toMatchObject({ inFlight: false, navigated: true })
  })

  test("one that is still under way when the wait ends is said to have timed out", async () => {
    const answer = await ask((h) => h.navigationStarted(frame("http://a.test/orders")), () => {}, "timeout")
    expect(answer.polled).toEqual([false, false])
    expect(answer.data).toMatchObject({ navigated: false, timedOut: true })
  })

  test("one that ended with a download or a 204, before the question or during it, is not a navigation", async () => {
    const before = await ask((h) => { h.navigationStarted(frame("http://a.test/file")); h.navigationFailed(abort("http://a.test/file")) }, () => {})
    expect(before.polled).toEqual([])
    expect(before.data).toMatchObject({ inFlight: false, navigated: false })
    const during = await ask((h) => h.navigationStarted(frame("http://a.test/file")), (h) => h.navigationFailed(abort("http://a.test/file")))
    expect(during.polled).toEqual([false, true])
    expect(during.data).toMatchObject({ inFlight: false, navigated: false })
  })
})

describe("registerNavStatus, and the registered handler", () => {
  const event = () => {
    const fns: ((...args: any[]) => void)[] = []
    return { addListener: (fn: (...args: any[]) => void) => { fns.push(fn) }, removeListener: (fn: (...args: any[]) => void) => { const at = fns.indexOf(fn); if (at >= 0) fns.splice(at, 1) }, fire: (...args: any[]) => fns.slice().forEach(fn => fn(...args)), count: () => fns.length }
  }
  type Browser = { wn: any; wr: any; removed: ReturnType<typeof event>; updated: ReturnType<typeof event>; tab: { status: string; gone?: boolean }; waitsEntered: () => number }
  /** Installs a browser with the given events, registers, runs the body, and restores the global. */
  const withBrowser = async (o: { webRequest: boolean; navigation: "all" | "errorOnly" | "none" }, body: (b: Browser) => Promise<void>) => {
    const previous = (globalThis as any).chrome
    const wr = o.webRequest ? { onBeforeRequest: event(), onBeforeRedirect: event(), onResponseStarted: event(), onErrorOccurred: event() } : undefined
    const wn = o.navigation === "all"
      ? { onBeforeNavigate: event(), onCommitted: event(), onDOMContentLoaded: event(), onCompleted: event(), onErrorOccurred: event(), getFrame: async () => ({ errorOccurred: false }) }
      : o.navigation === "errorOnly" ? { onErrorOccurred: event(), getFrame: async () => ({ errorOccurred: false }) } : undefined
    const removed = event(), tab = { status: "loading" } as Browser["tab"]
    // The load wait attaches a tabs.onUpdated listener when it starts: counting those, from after
    // registration (which attaches one of its own on Chromium), says how many waits were entered.
    let waits = 0
    const updated = event(), attach = updated.addListener
    updated.addListener = (fn) => { waits++; attach(fn) }
    ;(globalThis as any).chrome = { ...(wr ? { webRequest: wr } : {}), ...(wn ? { webNavigation: wn } : {}), runtime: {},
      tabs: { onRemoved: removed, onUpdated: updated, get: async () => { if (tab.gone) throw new Error("No tab with id"); return { status: tab.status } } } }
    try { registerNavStatus(); waits = 0; await body({ wn, wr, removed, updated, tab, waitsEntered: () => waits }) } finally { (globalThis as any).chrome = previous }
  }
  const NONE_ID = "00000000000000000000000000000000"
  const later = (ms: number, fn: () => void) => { setTimeout(fn, ms) }

  test("Chromium: both sets of listeners are registered; a page with no request record that is only still loading is not waited for", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, removed, updated, waitsEntered }) => {
      expect([wr.onBeforeRequest.count(), wr.onBeforeRedirect.count(), wr.onResponseStarted.count(), wr.onErrorOccurred.count()]).toEqual([1, 1, 1, 1])
      // onErrorOccurred has two listeners: this record's and 2.1.30's own. onRemoved likewise.
      expect([wn.onBeforeNavigate.count(), wn.onCommitted.count(), wn.onDOMContentLoaded.count(), wn.onCompleted.count(), wn.onErrorOccurred.count(), removed.count(), updated.count()]).toEqual([1, 1, 1, 1, 2, 2, 1])
      // A page a service worker supplied: navigation events and no request events. Still loading a picture.
      const tabId = 90211
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/app/home" })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/app/home", documentId: "SW" })
      wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/app/home", documentId: "SW" })
      const started = Date.now()
      expect((await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)).data).toEqual({ inFlight: false, navigated: false })
      expect(waitsEntered()).toBe(0)
      expect(Date.now() - started).toBeLessThan(80)
    })
  })

  test("Chromium: a response and commit heard before the wait still need parsing", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, waitsEntered }) => {
      const tabId = 90227, url = "https://x.test/stream"
      const page = frame(url, "STREAM", tabId), request = { tabId, requestId: "stream", url }
      wn.onBeforeNavigate.fire(page)
      wr.onBeforeRequest.fire(request)
      wr.onResponseStarted.fire({ ...request, statusCode: 200 })
      wn.onCommitted.fire(page)

      const action = { type: "nav_status", wait: 40 }
      const response = { inFlight: false, url, status: 200 }
      expect((await handleNavStatus(action, tabId)).data)
        .toEqual({ ...response, navigated: false, timedOut: true })

      // Only the parsing event arrives during this wait. The tab keeps loading a resource.
      later(20, () => wn.onDOMContentLoaded.fire(page))
      expect((await handleNavStatus({ ...action, wait: 1000 }, tabId)).data)
        .toEqual({ ...response, navigated: true })
      expect((await handleNavStatus(action, tabId)).data)
        .toEqual({ ...response, navigated: false })
      expect(waitsEntered()).toBe(2)
    })
  })

  test("Chromium: a cancelled navigation (a 204) is waited for and is not a navigation, on a restored page with no request record and on a page with one", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, tab, waitsEntered }) => {
      // A page restored from the back/forward cache: a commit and a completion, no DOMContentLoaded, no request.
      const restored = 90213
      wn.onCommitted.fire({ tabId: restored, frameId: 0, url: "https://x.test/back", documentId: "R" })
      wn.onCompleted.fire({ tabId: restored, frameId: 0, url: "https://x.test/back", documentId: "R" })
      // Asked while the tab still reports loading, with nothing under way: the completion marked the page, so it is not waited for.
      tab.status = "loading"
      expect((await handleNavStatus({ type: "nav_status", wait: 5000 }, restored)).data).toEqual({ inFlight: false, navigated: false })
      expect(waitsEntered()).toBe(0)
      tab.status = "complete"
      // A link on it answers 204 two beats later.
      wn.onBeforeNavigate.fire({ tabId: restored, frameId: 0, url: "https://x.test/file" })
      tab.status = "loading"
      later(60, () => { wn.onErrorOccurred.fire({ tabId: restored, frameId: 0, url: "https://x.test/file", documentId: NONE_ID, error: "net::ERR_ABORTED" }); tab.status = "complete" })
      let started = Date.now()
      const noRecord = await handleNavStatus({ type: "nav_status", wait: 5000 }, restored)
      expect(waitsEntered()).toBe(1)
      expect(Date.now() - started).toBeGreaterThanOrEqual(55)
      expect(noRecord.data).toEqual({ inFlight: false, navigated: false })

      // A normally loaded page (a request record, as Chrome sends a reused tab), then the same 204.
      const tabId = 90214
      tab.status = "loading"
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/hub" })
      wr.onBeforeRequest.fire({ tabId, requestId: "1", url: "https://x.test/hub" })
      wr.onResponseStarted.fire({ tabId, requestId: "1", url: "https://x.test/hub", statusCode: 404 })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      tab.status = "complete"
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/file" })
      wr.onBeforeRequest.fire({ tabId, requestId: "2", url: "https://x.test/file" })
      tab.status = "loading"
      later(60, () => {
        wr.onResponseStarted.fire({ tabId, requestId: "2", url: "https://x.test/file", statusCode: 204 })
        wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/file", documentId: NONE_ID, error: "net::ERR_ABORTED" })
        tab.status = "complete"
      })
      started = Date.now()
      const withRecord = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
      expect(waitsEntered()).toBe(2)
      expect(Date.now() - started).toBeGreaterThanOrEqual(55)
      // 2.1.30 calls this a navigation. Nothing arrived: it is not one. The request record is 2.1.30's, with the 204.
      expect(withRecord.data).toEqual({ inFlight: false, navigated: false, url: "https://x.test/file", status: 204 })
      // And a real arrival on the same tab is one.
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/next" })
      wr.onBeforeRequest.fire({ tabId, requestId: "3", url: "https://x.test/next" })
      tab.status = "loading"
      later(60, () => {
        wr.onResponseStarted.fire({ tabId, requestId: "3", url: "https://x.test/next", statusCode: 200 })
        wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/next", documentId: "NEXT" })
        wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/next", documentId: "NEXT" })
        tab.status = "complete"
      })
      expect((await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)).data).toEqual({ inFlight: false, navigated: true, url: "https://x.test/next", status: 200 })
    })
  }, 30_000)

  test("Chromium: a download (the server answers 200 and the navigation is cancelled) is not a navigation", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, updated, tab, waitsEntered }) => {
      const tabId = 90226
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/hub" })
      wr.onBeforeRequest.fire({ tabId, requestId: "1", url: "https://x.test/hub" })
      wr.onResponseStarted.fire({ tabId, requestId: "1", url: "https://x.test/hub", statusCode: 200 })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" }); wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      tab.status = "complete"; updated.fire(tabId, { status: "complete" })
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/report.zip" })
      wr.onBeforeRequest.fire({ tabId, requestId: "2", url: "https://x.test/report.zip" })
      tab.status = "loading"
      later(60, () => {
        wr.onResponseStarted.fire({ tabId, requestId: "2", url: "https://x.test/report.zip", statusCode: 200 })
        wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/report.zip", documentId: NONE_ID, error: "net::ERR_ABORTED" })
        tab.status = "complete"; updated.fire(tabId, { status: "complete" })
      })
      const result = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: false, navigated: false, url: "https://x.test/report.zip", status: 200 })
    })
  }, 30_000)

  test("Chromium: a tab that closes during the wait is not a navigation", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, removed, tab, waitsEntered }) => {
      const tabId = 90215
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/app" }); wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/app", documentId: "A" }); wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/app", documentId: "A" })
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/next" })
      // 60 ms into the wait the tab is closed: the browser says so, and no longer finds the tab.
      later(60, () => { tab.gone = true; removed.fire(tabId) })
      const result = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: false, navigated: false })
      // The closed tab's record is gone and its late events bring nothing back: asked about again (as if
      // it were loading), nothing is known of it, so 2.1.30's rule applies and it is waited for.
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/late", documentId: "L" }); wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/late", documentId: "L" })
      tab.gone = false; tab.status = "loading"
      const after = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(2)
      expect(after.data).toMatchObject({ inFlight: true, navigated: false })
    })
  }, 30_000)

  // A 204 link on the page in `tabId`, with a request record, answered 60 ms into the question.
  // With `requestFirst` the request is heard before the navigation start, which comes 20 ms into the
  // question (the two kinds of event have no fixed order): nothing is under way when the question opens,
  // so a document in the tab that is not marked parsed would count as this question's arrival.
  const click204 = async ({ wn, wr, updated, tab }: Browser, tabId: number, requestId: string, requestFirst = false) => {
    const start = () => wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/file" })
    if (requestFirst) later(20, start); else start()
    wr.onBeforeRequest.fire({ tabId, requestId, url: "https://x.test/file" })
    tab.status = "loading"
    later(60, () => {
      wr.onResponseStarted.fire({ tabId, requestId, url: "https://x.test/file", statusCode: 204 })
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/file", documentId: NONE_ID, error: "net::ERR_ABORTED" })
      tab.status = "complete"; updated.fire(tabId, { status: "complete" })
    })
    const started = Date.now()
    const result = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
    expect(Date.now() - started).toBeGreaterThanOrEqual(55)
    return result.data
  }
  const nothingArrived = { inFlight: false, navigated: false, url: "https://x.test/file", status: 204 }

  test("Chromium: a document stopped before it was parsed is not an arrival on later questions (a request record present)", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async (b) => {
      const { wn, wr, updated, tab, waitsEntered } = b, tabId = 90216
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/hub" })
      wr.onBeforeRequest.fire({ tabId, requestId: "1", url: "https://x.test/hub" })
      wr.onResponseStarted.fire({ tabId, requestId: "1", url: "https://x.test/hub", statusCode: 404 })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      // window.stop(), or the Stop button: Chrome fails the unfinished document with an abort that names it, and the tab finishes loading.
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB", error: "net::ERR_ABORTED" })
      tab.status = "complete"; updated.fire(tabId, { status: "complete" })
      // 2.1.30 calls each of these a navigation; before the tab-finished mark, so did this.
      // Each with the request heard first: only the mark made when the tab finished makes these right, the first one included.
      for (const id of ["2", "3", "4"]) expect(await click204(b, tabId, id, true)).toEqual(nothingArrived)
      expect(waitsEntered()).toBe(3)
    })
  }, 30_000)

  test("Chromium: a blob page (a commit, no DOMContentLoaded and no completion event) is not an arrival on later questions", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async (b) => {
      const { wn, updated, tab, waitsEntered } = b, tabId = 90217
      wn.onCommitted.fire({ tabId, frameId: 0, url: "blob:https://x.test/3f6c", documentId: "BLOB" })
      tab.status = "complete"; updated.fire(tabId, { status: "complete" })
      for (const id of ["1", "2"]) expect(await click204(b, tabId, id, id === "2")).toEqual(nothingArrived)
      expect(waitsEntered()).toBe(2)
    })
  }, 30_000)

  test("Chromium: a 204 clicked while a blob page is still loading its picture is not a navigation, and nor are the ones after it", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async (b) => {
      const { wn, tab, waitsEntered } = b, tabId = 90222
      // The blob page committed and its picture is still coming in: the tab is loading and no tab-finished report has come.
      wn.onCommitted.fire({ tabId, frameId: 0, url: "blob:https://x.test/77aa", documentId: "BLOB" })
      tab.status = "loading"
      // The 204 is cancelled and only then does the tab report it finished (click204 fires both, in that order).
      for (const id of ["1", "2", "3"]) expect(await click204(b, tabId, id)).toEqual(nothingArrived)
      expect(waitsEntered()).toBe(3)
    })
  }, 30_000)

  test("Chromium: a tab update that is not a finished report (a new title) marks nothing", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, updated, tab, waitsEntered }) => {
      const tabId = 90224
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/big", documentId: "A" })
      updated.fire(tabId, { title: "A new title" }); updated.fire(tabId, { status: "loading" })
      // A is still not parsed and the tab is loading: waited for, as in 2.1.30.
      tab.status = "loading"
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    })
  }, 30_000)

  test("Chromium: a body that breaks off while a navigation is under way marks its document, is no arrival, and leaves the navigation under way", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, tab, waitsEntered }) => {
      const tabId = 90223
      // HUB committed and is still coming in when a link on it is clicked.
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/file" })
      tab.status = "loading"
      // 40 ms in, HUB's body breaks off (2.1.30's own listener starts a record for the tab on that error).
      // 150 ms in, the click's navigation is cancelled and the tab is finished. No tab-finished report is
      // fired in this test, so only the failure listener can mark HUB.
      later(40, () => wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB", error: "net::ERR_CONTENT_LENGTH_MISMATCH" }))
      later(150, () => { wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/file", documentId: NONE_ID, error: "net::ERR_ABORTED" }); tab.status = "complete" })
      let started = Date.now()
      const first = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(Date.now() - started).toBeGreaterThanOrEqual(145)
      // Nothing arrived: the broken body is HUB's own failure, not the browser's error page arriving.
      expect(first.data).toMatchObject({ inFlight: false, navigated: false })
      // HUB is marked as parsed as it will be. A later 204 shows it: its request is heard before its
      // navigation start (the two kinds of event have no fixed order), so nothing is under way when the
      // question opens, and an unmarked HUB would count as this question's arrival.
      wr.onBeforeRequest.fire({ tabId, requestId: "5", url: "https://x.test/file" })
      tab.status = "loading"
      later(20, () => wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/file" }))
      later(60, () => {
        wr.onResponseStarted.fire({ tabId, requestId: "5", url: "https://x.test/file", statusCode: 204 })
        wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/file", documentId: NONE_ID, error: "net::ERR_ABORTED" })
        tab.status = "complete"
      })
      started = Date.now()
      const second = await handleNavStatus({ type: "nav_status", wait: 5000 }, tabId)
      expect(waitsEntered()).toBe(2)
      expect(Date.now() - started).toBeGreaterThanOrEqual(55)
      expect(second.data).toEqual(nothingArrived)
    })
  }, 30_000)

  test("Chromium: a document whose body broke off is not an arrival on later questions, by the failure alone (a request record present)", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async (b) => {
      const { wn, wr } = b, tabId = 90218
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/hub" })
      wr.onBeforeRequest.fire({ tabId, requestId: "1", url: "https://x.test/hub" })
      wr.onResponseStarted.fire({ tabId, requestId: "1", url: "https://x.test/hub", statusCode: 404 })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB" })
      // The body ends short of its length. No tab-finished report is fired here, so the failure listener alone has to mark the document.
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/hub", documentId: "HUB", error: "net::ERR_CONTENT_LENGTH_MISMATCH" })
      // Each 204's request is heard before its start, so nothing is under way as the question opens and an unmarked HUB would count.
      for (const id of ["2", "3", "4"]) expect(await click204(b, tabId, id, true)).toEqual(nothingArrived)
    })
  }, 30_000)

  test("Chromium: an abort that names the document in the tab does not end the navigation that cut it short", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, tab, waitsEntered }) => {
      const tabId = 90219
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/big", documentId: "A" })
      // A link is clicked while A is still coming in: the new navigation starts, and A's own load is aborted.
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/next" })
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/big", documentId: "A", error: "net::ERR_ABORTED" })
      // Whatever the tab reports meanwhile, the navigation heard to start is waited for.
      tab.status = "complete"
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
      // And that finished report, looked up while the navigation was under way, marked nothing: once the
      // navigation is cancelled, A is still not parsed, and a loading tab is waited for, as in 2.1.30.
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/next", documentId: NONE_ID, error: "net::ERR_ABORTED" })
      tab.status = "loading"
      const after = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(2)
      expect(after.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    })
  }, 30_000)

  test("Chromium: a tab-finished report that comes after a navigation started marks nothing", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, updated, tab, waitsEntered }) => {
      const tabId = 90220
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/big", documentId: "A" })
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/next" })
      updated.fire(tabId, { status: "complete" })
      // The navigation is cancelled. A was never heard to be parsed, the tab is loading: waited for, as in 2.1.30.
      wn.onErrorOccurred.fire({ tabId, frameId: 0, url: "https://x.test/next", documentId: NONE_ID, error: "net::ERR_ABORTED" })
      tab.status = "loading"
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    })
  }, 30_000)

  test("Chromium: a closed tab's record goes when the tab had a request record too", async () => {
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn, wr, removed, tab, waitsEntered }) => {
      const tabId = 90221
      wn.onBeforeNavigate.fire({ tabId, frameId: 0, url: "https://x.test/app" })
      wr.onBeforeRequest.fire({ tabId, requestId: "1", url: "https://x.test/app" })
      wr.onResponseStarted.fire({ tabId, requestId: "1", url: "https://x.test/app", statusCode: 200 })
      wn.onCommitted.fire({ tabId, frameId: 0, url: "https://x.test/app", documentId: "A" }); wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "https://x.test/app", documentId: "A" })
      removed.fire(tabId)
      // Asked about again as a loading tab: nothing is known of it (no parsed document), so it is waited for.
      tab.status = "loading"
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
      // The same for a tab closed while its request was still in flight: no address is left from the old record.
      const other = 90225
      wn.onBeforeNavigate.fire({ tabId: other, frameId: 0, url: "https://x.test/slow" })
      wr.onBeforeRequest.fire({ tabId: other, requestId: "9", url: "https://x.test/slow" })
      removed.fire(other)
      expect((await handleNavStatus({ type: "nav_status", wait: 120 }, other)).data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    })
  }, 30_000)

  test("Safari's event set (navigation events, no request events): nothing is registered and 2.1.30's rule stands, as in 2.1.30", async () => {
    // First Chromium, so the module holds a record that says this tab's document arrived and was parsed.
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn }) => { wn.onCommitted.fire({ tabId: 90210, frameId: 0, url: "http://a.test/app", documentId: "A" }); wn.onDOMContentLoaded.fire({ tabId: 90210, frameId: 0, url: "http://a.test/app", documentId: "A" }) })
    await withBrowser({ webRequest: false, navigation: "all" }, async ({ wn, removed, updated, waitsEntered }) => {
      expect([wn.onBeforeNavigate.count(), wn.onCommitted.count(), wn.onDOMContentLoaded.count(), wn.onCompleted.count(), wn.onErrorOccurred.count(), removed.count(), updated.count()]).toEqual([0, 0, 0, 0, 0, 0, 0])
      // A loading tab is waited for, whatever navigation events said about it (they are not heard).
      const tabId = 90210
      wn.onCommitted.fire({ tabId, frameId: 0, url: "http://a.test/app", documentId: "A" }); wn.onDOMContentLoaded.fire({ tabId, frameId: 0, url: "http://a.test/app", documentId: "A" })
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, tabId)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
    })
  }, 30_000)

  test("the Electron bundle's event set (request events, no navigation events): 2.1.30's registration and rule, also when registered after Chromium", async () => {
    // First Chromium, so the module holds a record that says the tab's document arrived and was parsed.
    await withBrowser({ webRequest: true, navigation: "all" }, async ({ wn }) => { wn.onCommitted.fire({ tabId: 90212, frameId: 0, url: "http://a.test/", documentId: "A" }); wn.onDOMContentLoaded.fire({ tabId: 90212, frameId: 0, url: "http://a.test/", documentId: "A" }) })
    await withBrowser({ webRequest: true, navigation: "errorOnly" }, async ({ wr, removed, waitsEntered }) => {
      expect([wr.onBeforeRequest.count(), removed.count()]).toEqual([1, 1])
      // The same tab id, loading, no request record: 2.1.30's rule (a loading tab is waited for), not the earlier record.
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, 90212)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toMatchObject({ inFlight: true, navigated: false })
    })
    // And a browser with no webNavigation object at all: the same four request listeners, the same rule.
    await withBrowser({ webRequest: true, navigation: "none" }, async ({ wr, removed, updated, waitsEntered }) => {
      expect([wr.onBeforeRequest.count(), wr.onBeforeRedirect.count(), wr.onResponseStarted.count(), wr.onErrorOccurred.count(), removed.count(), updated.count()]).toEqual([1, 1, 1, 1, 1, 0])
      const result = await handleNavStatus({ type: "nav_status", wait: 120 }, 90212)
      expect(waitsEntered()).toBe(1)
      expect(result.data).toEqual({ inFlight: true, navigated: false, timedOut: true })
      // And the request listeners it registered keep 2.1.30's record: a request that started is in flight until it is answered.
      wr.onBeforeRequest.fire({ tabId: 90230, requestId: "1", url: "http://a.test/slow" })
      expect((await handleNavStatus({ type: "nav_status" }, 90230)).data).toMatchObject({ inFlight: true, navigated: false })
      wr.onResponseStarted.fire({ tabId: 90230, requestId: "1", url: "http://a.test/slow", statusCode: 200 })
      expect((await handleNavStatus({ type: "nav_status" }, 90230)).data).toMatchObject({ inFlight: false, navigated: false, status: 200 })
      // A redirect keeps the request in flight at its new address, and a request that fails ends it with the browser's reason.
      wr.onBeforeRequest.fire({ tabId: 90231, requestId: "2", url: "http://a.test/old" })
      wr.onBeforeRedirect.fire({ tabId: 90231, requestId: "2", url: "http://a.test/old", redirectUrl: "http://a.test/new" })
      expect((await handleNavStatus({ type: "nav_status" }, 90231)).data).toMatchObject({ inFlight: true, url: "http://a.test/new" })
      wr.onErrorOccurred.fire({ tabId: 90231, requestId: "2", url: "http://a.test/new", error: "net::ERR_CONNECTION_REFUSED" })
      expect((await handleNavStatus({ type: "nav_status" }, 90231)).data).toMatchObject({ inFlight: false, netError: "net::ERR_CONNECTION_REFUSED" })
    })
  }, 30_000)
})
