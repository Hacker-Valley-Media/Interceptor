// How a tab's last main-document load went, and what open and act say about it.
import { describe, expect, test } from "bun:test"
import { createNavStatus, handleNavStatus } from "../extension/src/background/nav-status"
import { httpStatusNote, loadFailure, redirectedTo } from "../cli/commands/compound"

describe("navigation state per tab", () => {
  test("late events from a replaced request cannot settle or redirect its successor", () => {
    const nav = createNavStatus()
    const a = { tabId: 7, requestId: "A", url: "https://a.test/" }
    const b = { ...a, requestId: "B", url: "https://b.test/" }
    nav.requestStarted(a)
    nav.requestStarted(b)
    nav.requestRedirected({ ...a, redirectUrl: "https://c.test/" })
    nav.responseStarted({ ...a, statusCode: 404 })
    nav.requestFailed({ ...a, error: "net::ERR_ABORTED" })
    nav.navigationFailed({ ...a, frameId: 0, error: "net::ERR_FAILED" })
    expect(nav.get(7)).toMatchObject({ inFlight: true, url: b.url })
    expect(nav.get(7)?.status).toBeUndefined()
    nav.responseStarted({ ...b, statusCode: 200 })
    nav.requestFailed({ ...a, url: b.url, error: "net::ERR_FAILED" })
    expect(nav.get(7)?.netError).toBeUndefined()
  })

  test("a request is in flight until its response starts, and the status is kept", () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 7, url: "https://a.test/search?q=x" })
    expect(nav.get(7)).toEqual({ inFlight: true, url: "https://a.test/search?q=x" })
    nav.responseStarted({ tabId: 7, url: "https://a.test/search?q=x", statusCode: 404 })
    expect(nav.get(7)).toEqual({ inFlight: false, url: "https://a.test/search?q=x", status: 404 })
  })

  test("a redirect keeps the request in flight and moves the address", () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 1, url: "http://a.test/old" })
    nav.requestRedirected({ tabId: 1, url: "http://a.test/old", redirectUrl: "http://a.test/new" })
    expect(nav.get(1)).toEqual({ inFlight: true, url: "http://a.test/new" })
    nav.responseStarted({ tabId: 1, url: "http://a.test/new", statusCode: 200 })
    expect(nav.get(1)?.status).toBe(200)
  })

  test("a failed request and a failed navigation mark the error page", () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 2, url: "http://nope.invalid/" })
    nav.requestFailed({ tabId: 2, url: "http://nope.invalid/", error: "net::ERR_NAME_NOT_RESOLVED" })
    nav.navigationFailed({ tabId: 2, frameId: 0, url: "http://nope.invalid/", error: "net::ERR_NAME_NOT_RESOLVED" })
    expect(nav.get(2)).toEqual({ inFlight: false, url: "http://nope.invalid/", netError: "net::ERR_NAME_NOT_RESOLVED", errorPage: true })
  })

  test("a cancelled navigation and a failed child frame are not an error page", () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 3, url: "http://a.test/file.zip" })
    nav.requestFailed({ tabId: 3, url: "http://a.test/file.zip", error: "net::ERR_ABORTED" })
    nav.navigationFailed({ tabId: 3, frameId: 0, error: "net::ERR_ABORTED" })
    nav.navigationFailed({ tabId: 3, frameId: 4, error: "net::ERR_CONNECTION_REFUSED" })
    expect(nav.get(3)).toEqual({ inFlight: false, url: "http://a.test/file.zip" })
  })

  test("a new request forgets the last load, and a closed tab is forgotten", () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 4, url: "http://a.test/404" })
    nav.responseStarted({ tabId: 4, url: "http://a.test/404", statusCode: 404 })
    nav.requestStarted({ tabId: 4, url: "http://a.test/ok" })
    expect(nav.get(4)).toEqual({ inFlight: true, url: "http://a.test/ok" })
    nav.forget(4)
    expect(nav.get(4)).toBeUndefined()
  })
})

describe("nav_status action", () => {
  test("a request started during frame inspection supersedes the old frame and status", async () => {
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 7, requestId: "a", url: "https://a.test/" })
    nav.responseStarted({ tabId: 7, requestId: "a", url: "https://a.test/", statusCode: 200 })
    ;(globalThis as any).chrome = { webNavigation: { getFrame: async () => {
      nav.requestStarted({ tabId: 7, requestId: "b", url: "https://b.test/" })
      return { errorOccurred: true }
    } } }
    const result = await handleNavStatus({ type: "nav_status" }, 7, { state: nav.get, waitForTabLoad: (async () => ({})) as never })
    expect(result.data).toEqual({ inFlight: true, navigated: false, url: "https://b.test/" })
  })

  test("an expired navigation wait is unresolved even if the old document still answers", async () => {
    const result = await handleNavStatus({ type: "nav_status", wait: 10 }, 7, {
      state: () => ({ inFlight: true }),
      waitForTabLoad: async () => ({ ready: true, elapsed: 10, settledOn: "timeout" }),
    })
    expect(result.data).toMatchObject({ navigated: false, inFlight: true, timedOut: true })
  })

  const chromeStub = (frame: unknown) => {
    ;(globalThis as { chrome?: unknown }).chrome = {
      tabs: { get: async () => ({ status: "complete" }) },
      webNavigation: { getFrame: async () => frame },
    }
  }

  test("with wait, a load still waiting on its server is waited for", async () => {
    chromeStub({ errorOccurred: false })
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 9, url: "http://a.test/results" })
    let waited = 0
    const result = await handleNavStatus({ type: "nav_status", wait: 5000 }, 9, {
      state: nav.get,
      waitForTabLoad: (async (_tab: number, ms?: number) => {
        waited = ms ?? 0
        nav.responseStarted({ tabId: 9, url: "http://a.test/results", statusCode: 200 })
        return { ready: true, elapsed: 1 }
      }) as never,
    })
    expect(waited).toBe(5000)
    expect(result.data).toEqual({ inFlight: false, navigated: true, url: "http://a.test/results", status: 200 })
  })

  test("without a pending load nothing is waited for", async () => {
    chromeStub({ errorOccurred: false })
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 9, url: "http://a.test/" })
    nav.responseStarted({ tabId: 9, url: "http://a.test/", statusCode: 200 })
    const result = await handleNavStatus({ type: "nav_status", wait: 5000 }, 9, {
      state: nav.get,
      waitForTabLoad: (async () => { throw new Error("must not wait") }) as never,
    })
    expect(result.data).toEqual({ inFlight: false, navigated: false, url: "http://a.test/", status: 200 })
  })

  test("the frame says whether the browser shows its own error page", async () => {
    chromeStub({ errorOccurred: true })
    const nav = createNavStatus()
    nav.requestStarted({ tabId: 5, url: "http://a.test/gone" })
    nav.responseStarted({ tabId: 5, url: "http://a.test/gone", statusCode: 404 })
    const result = await handleNavStatus({ type: "nav_status" }, 5, { state: nav.get, waitForTabLoad: (async () => ({})) as never })
    expect(result.data).toEqual({ inFlight: false, navigated: false, url: "http://a.test/gone", status: 404, errorPage: true })
  })

  test("a tab still loading without a webRequest record cannot return old refs", async () => {
    const previous = (globalThis as any).chrome
    try {
      for (const tab of [{ status: "loading" }, { status: "complete", pendingUrl: "https://a.test/next" }]) {
        ;(globalThis as any).chrome = { tabs: { get: async () => tab } }
        const result = await handleNavStatus({ type: "nav_status", wait: 10 }, 7, {
          state: () => undefined,
          waitForTabLoad: async (_id, _ms, _nonce, settled) => {
            expect(await settled?.()).toBe(false)
            return { ready: true, elapsed: 10, settledOn: "timeout" }
          },
        })
        expect(result.data).toMatchObject({ navigated: false, timedOut: true })
      }
      let status = "loading"
      ;(globalThis as any).chrome = { tabs: { get: async () => ({ status }) } }
      const result = await handleNavStatus({ type: "nav_status", wait: 500 }, 7, {
        state: () => undefined,
        waitForTabLoad: async () => {
          status = "complete"
          return { ready: true, elapsed: 5, settledOn: "complete" }
        },
      })
      expect(result.data).toEqual({ navigated: true, inFlight: false })
    } finally { (globalThis as any).chrome = previous }
  })

  test("a Safari navigation can start during the last frame lookup", async () => {
    const previous = (globalThis as any).chrome
    try {
      let status = "complete"
      ;(globalThis as any).chrome = {
        tabs: { get: async () => ({ status }) },
        webNavigation: { getFrame: async () => { status = "loading"; return { errorOccurred: true } } },
      }
      const result = await handleNavStatus({ type: "nav_status", wait: 500 }, 7, {
        state: () => undefined,
        waitForTabLoad: async () => { throw new Error("the first check saw no request") },
      })
      expect(result.data).toEqual({ navigated: false, inFlight: true })
    } finally { (globalThis as any).chrome = previous }
  })

  test("a tab nothing is known about answers with no claims", async () => {
    chromeStub(null)
    const result = await handleNavStatus({ type: "nav_status" }, 11, { state: () => undefined, waitForTabLoad: (async () => ({})) as never })
    expect(result).toEqual({ success: true, data: { inFlight: false, navigated: false } })
  })
})

describe("what open and act print", () => {
  test("an error page names the status or the network error, never a missing content script", () => {
    expect(loadFailure({ errorPage: true, status: 404, url: "https://a.test/x" }, "https://a.test/x"))
      .toBe("the page answered HTTP 404 with nothing to show, so the browser displays its own error page (https://a.test/x)")
    expect(loadFailure({ errorPage: true, netError: "net::ERR_NAME_NOT_RESOLVED" }, "http://nope.invalid/"))
      .toBe("the page did not load: net::ERR_NAME_NOT_RESOLVED (http://nope.invalid/)")
  })

  test("a page that loaded is not a failure, whatever its status", () => {
    expect(loadFailure({ status: 404, url: "https://a.test/x" }, "https://a.test/x")).toBeUndefined()
    expect(loadFailure({}, "https://a.test/x")).toBeUndefined()
  })

  test("only an error status gets a note", () => {
    expect(httpStatusNote({ status: 404 })).toBe("the page answered HTTP 404")
    expect(httpStatusNote({ status: 503 })).toBe("the page answered HTTP 503")
    expect(httpStatusNote({ status: 200 })).toBeUndefined()
    expect(httpStatusNote({ status: 304 })).toBeUndefined()
    expect(httpStatusNote({})).toBeUndefined()
  })

  test("finalUrl appears only when the page landed somewhere else", () => {
    expect(redirectedTo("https://a.test", "https://a.test/")).toBeUndefined()
    expect(redirectedTo("https://a.test/page#top", "https://a.test/page")).toBeUndefined()
    expect(redirectedTo("http://a.test/old", "https://a.test/new")).toBe("https://a.test/new")
    expect(redirectedTo("https://a.test/", undefined)).toBeUndefined()
  })
})
