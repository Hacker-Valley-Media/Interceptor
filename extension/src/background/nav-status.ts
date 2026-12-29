import { waitForTabLoad } from "./content-bridge"

/**
 * How each tab's last main-document load went. `open` printed nothing of this:
 * a 404 with an empty body showed as "content script unavailable", and a form
 * submit still waiting on its server read as "same page" (bench P10 and P8,
 * 2026-12-13). Kept in memory only; a restarted worker simply has no answer,
 * and callers treat a missing answer as "unknown".
 */
export type NavState = {
  requestId?: string
  /** The main-document request has started and no response has begun. */
  inFlight: boolean
  /** Where the request ended up, after redirects. */
  url?: string
  status?: number
  /** Chrome's net::ERR_… text when the request or the navigation failed. */
  netError?: string
  /** The browser replaced the page with its own error page. */
  errorPage?: boolean
}

type RequestDetails = { tabId: number; requestId?: string; url: string; statusCode?: number; error?: string }
type FrameDetails = { tabId: number; frameId: number; url?: string; error?: string }

// A navigation that was cancelled (a download started, another navigation
// replaced it) leaves the old page in place; it is not an error page.
const ABORTED = "net::ERR_ABORTED"

export function createNavStatus() {
  const tabs = new Map<number, NavState>()
  const stale = (d: RequestDetails) => {
    const current = tabs.get(d.tabId)?.requestId
    return current !== undefined && d.requestId !== current
  }
  const of = (tabId: number): NavState => {
    let state = tabs.get(tabId)
    if (!state) { state = { inFlight: false }; tabs.set(tabId, state) }
    return state
  }
  return {
    requestStarted(d: RequestDetails): void {
      if (d.tabId < 0) return
      tabs.set(d.tabId, { inFlight: true, url: d.url, ...(d.requestId ? { requestId: d.requestId } : {}) })
    },
    requestRedirected(d: RequestDetails & { redirectUrl?: string }): void {
      if (d.tabId < 0 || stale(d)) return
      const state = of(d.tabId)
      state.inFlight = true
      if (d.redirectUrl) state.url = d.redirectUrl
    },
    responseStarted(d: RequestDetails): void {
      if (d.tabId < 0 || stale(d)) return
      const state = of(d.tabId)
      state.inFlight = false
      state.url = d.url
      if (typeof d.statusCode === "number") state.status = d.statusCode
    },
    requestFailed(d: RequestDetails): void {
      if (d.tabId < 0 || stale(d)) return
      const state = of(d.tabId)
      state.inFlight = false
      if (d.error && d.error !== ABORTED) { state.netError = d.error; state.url = d.url }
    },
    navigationFailed(d: FrameDetails): void {
      if (d.tabId < 0 || d.frameId !== 0 || !d.error || d.error === ABORTED) return
      const state = of(d.tabId)
      // webNavigation has no request ID. Never let it settle a newer webRequest.
      if ((state.requestId && state.inFlight) || (state.url && d.url && state.url !== d.url)) return
      state.inFlight = false
      state.errorPage = true
      state.netError ??= d.error
      if (d.url) state.url ??= d.url
    },
    forget(tabId: number): void { tabs.delete(tabId) },
    get(tabId: number): NavState | undefined { return tabs.get(tabId) },
  }
}

const navStatus = createNavStatus()

// ── What navigation events say about a tab with no request record, or only the last page's ──
//
// 2.1.30 took any loading tab with no request record for a navigation. A page a service worker
// supplied, a page restored from the back/forward cache and every tab after a worker restart has no
// record, so `act` on one that was still loading a picture waited ten seconds and returned no result
// (2026-12-16). Navigation events say what is needed: whether a navigation was heard to start and not
// end, and whether the tab's document was heard to arrive and to be parsed. Nothing here is matched
// against request events, and the wait itself is 2.1.30's.
//
// This is used on Chromium only (a browser with request events and navigation events). Safari has no
// request record for any page and would gain the most, but its navigation events cannot carry the
// rule: it withholds them for websites the person has not allowed the extension on, so a start or an
// end can go unheard, and it reports DOMContentLoaded together with the commit, before the document
// is parsed. On Safari, and on a browser with no navigation events, 2.1.30's rule stands unchanged.

// A cancelled navigation names no document: Chrome reports an all-zero id.
const NO_DOCUMENT = /^[0-]*$/
const realDocument = (id: unknown): id is string => typeof id === "string" && !NO_DOCUMENT.test(id)
// A navigation heard to start this long ago with no end heard is taken as lost. Longer than any wait a command may ask for.
const START_STALE_MS = 600_000
// How many closed tabs are remembered, so that their late events are dropped. The oldest go first.
const CLOSED_REMEMBERED = 400

type HeardFrame = FrameDetails & { documentId?: string; documentLifecycle?: string }

export function createNavHeard() {
  // Per open tab; an entry goes when its tab closes.
  // Main-frame navigations heard to start and not yet to commit or fail: how many, and when the last one started.
  const starts = new Map<number, { open: number; at: number }>()
  // The document last heard to arrive (its id, or `local-N` when the browser gave none), how many have
  // arrived, and whether this one has been parsed (DOMContentLoaded, whatever its pictures are doing).
  const showing = new Map<number, { id: string; arrivals: number; parsed: boolean }>()
  const closed = new Set<number>()
  let serial = 0

  // A prerendered page loads in the tab's name while another document is showing; a closed tab's late events are nobody's.
  const mainFrame = (d: HeardFrame) =>
    d.tabId >= 0 && !closed.has(d.tabId) && d.frameId === 0 && (d.documentLifecycle === undefined || d.documentLifecycle === "active")
  /**
   * A document arrived: a commit, or the browser's own error page (which has nothing left to parse).
   * The navigations heard to start before it are over.
   */
  const arrive = (tabId: number, documentId: string | undefined, parsed: boolean) => {
    const was = showing.get(tabId)
    const id = realDocument(documentId) ? documentId : `local-${++serial}`
    // The same document heard again (its commit after its error) keeps its mark.
    showing.set(tabId, { id, arrivals: (was?.arrivals ?? 0) + 1, parsed: parsed || (was?.id === id && was.parsed) })
    starts.delete(tabId)
  }
  return {
    navigationStarted(d: HeardFrame): void {
      if (!mainFrame(d)) return
      const now = Date.now(), s = starts.get(d.tabId)
      // A start that went stale with no end heard is not counted again behind a new one.
      starts.set(d.tabId, { open: (s !== undefined && now - s.at <= START_STALE_MS ? s.open : 0) + 1, at: now })
    },
    navigationCommitted(d: HeardFrame): void {
      if (mainFrame(d)) arrive(d.tabId, d.documentId, false)
    },
    documentParsed(d: HeardFrame): void {
      if (!mainFrame(d)) return
      const doc = showing.get(d.tabId)
      // The mark belongs to the document in the tab; a late one for the page before it marks nothing.
      if (doc && (!realDocument(d.documentId) || d.documentId === doc.id)) doc.parsed = true
    },
    /** The browser reports the tab finished loading: whatever document is in it has been parsed. */
    tabComplete(tabId: number): void {
      const doc = showing.get(tabId)
      if (doc) doc.parsed = true
    },
    navigationFailed(d: HeardFrame): void {
      if (!mainFrame(d)) return
      // The event names the document already in the tab: that document's own load did not finish. No
      // navigation ended and no document arrived. If its body broke off, it is as parsed as it will
      // ever be, and is marked so (left unparsed it would count as still arriving on every later
      // question). If it was cut short (an abort: a new navigation, or the load was stopped), it stays
      // unparsed until the tab reports it finished loading, and a loading tab with an unparsed document
      // is waited for, as before.
      const doc = showing.get(d.tabId)
      if (doc && realDocument(d.documentId) && d.documentId === doc.id) {
        if (d.error && d.error !== ABORTED) doc.parsed = true
        return
      }
      // Cancelled (a download, a 204, one navigation replaced by another): one navigation ended, and the old page stays.
      if (!d.error || d.error === ABORTED) {
        const s = starts.get(d.tabId)
        if (s && s.open > 1) s.open--
        else starts.delete(d.tabId)
        return
      }
      // The browser shows its own error page: a document of its own.
      arrive(d.tabId, d.documentId, true)
    },
    forget(tabId: number): void {
      starts.delete(tabId); showing.delete(tabId)
      closed.add(tabId)
      if (closed.size > CLOSED_REMEMBERED) closed.delete(closed.values().next().value as number)
    },
    /** A main-frame navigation was heard to start and has not been heard to end. */
    pending(tabId: number): boolean { const s = starts.get(tabId); return s !== undefined && Date.now() - s.at <= START_STALE_MS },
    /** How many documents were heard to arrive in the tab; 0 when none was (the worker restarted, or the tab is older than it). */
    arrivals(tabId: number): number { return showing.get(tabId)?.arrivals ?? 0 },
    /** The tab's document was heard to arrive and to be parsed. */
    parsed(tabId: number): boolean { return showing.get(tabId)?.parsed === true },
    /** How much is kept: open tabs only, and a bounded number of closed-tab markers. */
    sizes() { return { starts: starts.size, showing: showing.size, closed: closed.size } },
  }
}

export type NavHeard = Pick<ReturnType<typeof createNavHeard>, "pending" | "arrivals" | "parsed" | "tabComplete">
// Set on Chromium. Undefined on Safari and where the browser reports no navigations: there 2.1.30's rule stands.
let navHeard: ReturnType<typeof createNavHeard> | undefined

/** Registers the observers. A browser package without webRequest skips it. */
export function registerNavStatus(): void {
  const wr = (chrome as typeof chrome & { webRequest?: typeof chrome.webRequest }).webRequest
  navHeard = undefined
  if (!wr?.onBeforeRequest) return
  // Navigation events, on Chromium (request events and navigation events both). Not Safari; see above.
  const wn = (chrome as typeof chrome & { webNavigation?: Partial<typeof chrome.webNavigation> }).webNavigation
  if (wn?.onBeforeNavigate?.addListener && wn.onCommitted?.addListener && wn.onErrorOccurred?.addListener && wn.onDOMContentLoaded?.addListener) {
    const heard = navHeard = createNavHeard()
    wn.onBeforeNavigate.addListener((d) => heard.navigationStarted(d))
    wn.onCommitted.addListener((d) => heard.navigationCommitted(d))
    wn.onErrorOccurred.addListener((d) => heard.navigationFailed(d))
    wn.onDOMContentLoaded.addListener((d) => heard.documentParsed(d))
    // A page restored from the back/forward cache fires no DOMContentLoaded; its completion says as much.
    wn.onCompleted?.addListener((d) => heard.documentParsed(d))
    // A document stopped before it was parsed, and a kind of page that sends no navigation completion
    // (a blob page), is as parsed as it will be once the tab finishes loading. Left unparsed it would
    // count as still arriving on every later question. A report that comes after a navigation has
    // started is for the page before it, and marks nothing.
    chrome.tabs.onUpdated?.addListener((tabId, info) => { if (info.status === "complete" && !heard.pending(tabId)) heard.tabComplete(tabId) })
    chrome.tabs.onRemoved.addListener((tabId) => heard.forget(tabId))
  }
  // 2.1.30's registration, unchanged.
  const filter: chrome.webRequest.RequestFilter = { urls: ["<all_urls>"], types: ["main_frame"] }
  wr.onBeforeRequest.addListener((d) => { navStatus.requestStarted(d); return undefined }, filter)
  wr.onBeforeRedirect.addListener((d) => navStatus.requestRedirected(d), filter)
  wr.onResponseStarted.addListener((d) => navStatus.responseStarted(d), filter)
  wr.onErrorOccurred.addListener((d) => navStatus.requestFailed(d), filter)
  chrome.webNavigation?.onErrorOccurred.addListener((d) => navStatus.navigationFailed(d))
  chrome.tabs.onRemoved.addListener((tabId) => navStatus.forget(tabId))
}

type ActionResult = { success: boolean; error?: string; data?: unknown }

/**
 * `nav_status`: the tab's last main-document load. With `wait` (ms), a load
 * still waiting on its server or parsing is waited for first, so
 * `act` prints the page the action led to and not the one it left.
 */
export async function handleNavStatus(
  action: { type: string; [key: string]: unknown },
  tabId: number,
  deps: { state: (tabId: number) => NavState | undefined; waitForTabLoad: typeof waitForTabLoad; heard?: NavHeard } = { state: navStatus.get, waitForTabLoad, heard: navHeard }
): Promise<ActionResult> {
  const wait = typeof action.wait === "number" && action.wait > 0 ? action.wait : 0
  let navigated = false, timedOut = false
  const heard = deps.heard
  // The documents heard to arrive before this question. One that arrived and is not parsed yet is still
  // on its way in: it counts as arriving during the question, as it does for 2.1.30, which waits for it.
  // Not when a newer navigation has already started: that navigation is what the question is about,
  // and the document in the tab arrived before it (a blob page still loading a picture, say).
  const arrivals = heard?.arrivals(tabId) ?? 0
  const arrivedUnparsed = arrivals > 0 && !heard?.parsed(tabId) && !heard?.pending(tabId)
  const arrivedBefore = arrivals - Number(arrivedUnparsed)
  // Safari has no webRequest record. A worker restart can also lose it.
  // The old document can answer content messages until the new one commits.
  // Where navigations are heard, a loading tab is not a navigation when its document was heard
  // to arrive and to be parsed and nothing was heard to start since: it is only still loading its
  // pictures. A navigation heard to start and not end is one whatever the tab's status says. In every
  // other case (the document not heard to arrive, or not parsed yet) loading is taken for a navigation,
  // as before. The browser's pending address is believed either way.
  const loading = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (tab?.pendingUrl) return true
    if (!heard) return tab?.status === "loading"
    if (heard.pending(tabId)) return true
    if (tab?.status === "complete") heard.tabComplete(tabId)
    if (heard.parsed(tabId)) return false
    return tab?.status === "loading"
  }
  // A response can have started for a document that is still being parsed.
  const request = deps.state(tabId)
  if (wait && (request?.inFlight || heard?.pending(tabId) || ((!request || arrivedUnparsed) && await loading()))) {
    // The response can arrive, and the new document finish, before the load
    // listeners attach; the poll ends the wait in that case.
    const load = await deps.waitForTabLoad(tabId, wait, undefined, async () => {
      if (deps.state(tabId)?.inFlight) return false
      // A navigation heard to start and not end is not loaded, whatever the tab's status says meanwhile.
      if (heard?.pending(tabId)) return false
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      // The wait's DOMContentLoaded listener can miss an earlier commit. Use the
      // registered observer, without letting a previous document settle a request.
      const parsed = heard?.parsed(tabId) === true && (!deps.state(tabId) || heard.arrivals(tabId) > arrivedBefore)
      return !tab || ((tab.status === "complete" || parsed) && !tab.pendingUrl)
    })
    timedOut = load.settledOn === "timeout"
    navigated = !timedOut && !deps.state(tabId)?.inFlight
  }
  const beforeFrame = deps.state(tabId)
  // The frame itself is the authority on an error page: it also knows after a
  // worker restart dropped what the listeners saw.
  let frameError: boolean | undefined
  try {
    const frame = await chrome.webNavigation?.getFrame({ tabId, frameId: 0 })
    if (frame && typeof frame.errorOccurred === "boolean") frameError = frame.errorOccurred
  } catch {}
  // A new load can start while the browser answers getFrame.
  const tabLoading = wait > 0 && !deps.state(tabId) && await loading()
  const state = deps.state(tabId)
  const inFlight = tabLoading || state?.inFlight === true
  if (state !== beforeFrame || inFlight) { frameError = undefined; navigated = false }
  // A wait can end because the navigation was cancelled (a download, a 204): the page never
  // left. Where arrivals are heard, only a document heard to arrive while this question was open counts.
  if (navigated && heard && heard.arrivals(tabId) <= arrivedBefore) navigated = false
  const errorPage = !inFlight && (frameError ?? state?.errorPage)
  return {
    success: true,
    data: {
      inFlight,
      navigated,
      ...(timedOut ? { timedOut } : {}),
      ...(state?.url ? { url: state.url } : {}),
      ...(typeof state?.status === "number" ? { status: state.status } : {}),
      ...(state?.netError ? { netError: state.netError } : {}),
      ...(errorPage ? { errorPage: true } : {}),
    },
  }
}
