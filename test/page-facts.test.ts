// A page's HTTP status comes from the document itself, with the read, so it cannot be another page's.
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"
import { documentFacts } from "../extension/src/content/data/page-facts"
import { httpStatusNote, loadFailure, pageOfRead, pageRead as readFacts, redirectedTo, SPLIT_READ_NOTE } from "../cli/commands/compound"
// The page and whether the reads were of two documents; `named` has its own test.
const pageRead = (...reads: Parameters<typeof readFacts>) => { const { page, split } = readFacts(...reads); return { page, split } }

const doc = (href: string) => ({ location: { href } })
const perf = (entry: unknown, timeOrigin: unknown = 1000.5) => ({ timeOrigin: timeOrigin as number, getEntriesByType: (type: string) => type === "navigation" && entry !== undefined ? [entry] : [] })
const read = (facts: Record<string, unknown>) => ({ success: true, data: "x", ...facts }) as never

describe("what a document says about itself", () => {
  test("its address, an id of its own, and the status its own navigation got", () => {
    expect(documentFacts(doc("https://a.test/missing"), perf({ responseStatus: 404 }))).toEqual({ pageUrl: "https://a.test/missing", pageId: 1000.5, httpStatus: 404 })
    expect(documentFacts(doc("https://a.test/"), perf({ responseStatus: 200 }, 7))).toEqual({ pageUrl: "https://a.test/", pageId: 7, httpStatus: 200 })
  })

  test("that its tab is hidden, and nothing about one that is showing", () => {
    expect(documentFacts({ ...doc("https://a.test/"), hidden: true }, {})).toEqual({ pageUrl: "https://a.test/", hidden: true })
    expect(documentFacts({ ...doc("https://a.test/"), hidden: false }, {})).toEqual({ pageUrl: "https://a.test/" })
    expect(pageOfRead(read({ pageUrl: "https://a.test/", hidden: true }))).toEqual({ url: "https://a.test/", hidden: true })
    expect(pageOfRead(read({ pageUrl: "https://a.test/", hidden: "yes" }))).toEqual({ url: "https://a.test/" })
  })

  test("no status where the browser reports none (Safari), reports zero (about:blank, a file), or reports nonsense", () => {
    for (const entry of [undefined, {}, { responseStatus: 0 }, { responseStatus: "404" }, { responseStatus: 99 }, { responseStatus: 600 }, { responseStatus: 404.5 }, { responseStatus: NaN }]) {
      expect(documentFacts(doc("about:blank"), perf(entry))).toEqual({ pageUrl: "about:blank", pageId: 1000.5 })
    }
    expect(documentFacts(doc("https://a.test/"), {})).toEqual({ pageUrl: "https://a.test/" })
    expect(documentFacts(doc("https://a.test/"), { timeOrigin: NaN, getEntriesByType: () => { throw new Error("no timeline") } })).toEqual({ pageUrl: "https://a.test/" })
  })
})

describe("what the CLI takes from the reads of a page", () => {
  test("one read's own status, address and id, from a read that worked", () => {
    expect(pageOfRead(read({ httpStatus: 500, pageUrl: "https://a.test/landed", pageId: 3 }))).toEqual({ status: 500, url: "https://a.test/landed", id: 3 })
    expect(pageOfRead(read({}))).toEqual({})
    expect(pageOfRead({ success: false, error: "gone", httpStatus: 500 } as never)).toEqual({})
    expect(pageOfRead(undefined)).toEqual({})
    expect(pageOfRead(read({ httpStatus: "500", pageUrl: 7, pageId: "3" }))).toEqual({})
  })

  test("a tree and a text of one document give that document's facts: the text's, never a mix of the two reads", () => {
    const a = { httpStatus: 404, pageUrl: "https://a.test/x", pageId: 5 }
    expect(pageRead(read(a), read(a))).toEqual({ page: { status: 404, url: "https://a.test/x", id: 5 }, split: false })
    expect(pageRead(read(a), undefined)).toEqual({ page: { status: 404, url: "https://a.test/x", id: 5 }, split: false })
    expect(pageRead(undefined, read(a))).toEqual({ page: { status: 404, url: "https://a.test/x", id: 5 }, split: false })
    // An extension that cannot ask the page: no facts, and nothing invented.
    expect(pageRead(read({}), read({}))).toEqual({ page: {}, split: false })
    // The text read reports no status (a browser without one): the tree's status is not lent to it.
    expect(pageRead(read(a), read({ pageUrl: "https://a.test/x", pageId: 5 }))).toEqual({ page: { url: "https://a.test/x", id: 5 }, split: false })
  })

  test("two reads of which only one says what it read: nothing shows they are one document, so no status is given", () => {
    const a = { httpStatus: 500, pageUrl: "https://x.test/A", pageId: 5 }
    expect(pageRead(read(a), read({}))).toEqual({ page: {}, split: false })
    expect(pageRead(read({}), read(a))).toEqual({ page: {}, split: false })
    // A read that failed is not a second read: the one that worked stands.
    expect(pageRead(read(a), { success: false, error: "gone" } as never)).toEqual({ page: { status: 500, url: "https://x.test/A", id: 5 }, split: false })
  })

  test("a tree and a text of two documents have no one status or address to give", () => {
    const a = { httpStatus: 500, pageUrl: "https://x.test/A", pageId: 5 }
    // Another document at another address, or the same address loaded again: the id differs.
    for (const b of [{ pageUrl: "https://x.test/B", pageId: 6 }, { httpStatus: 200, pageUrl: "https://x.test/A", pageId: 6 }]) {
      expect(pageRead(read(a), read(b))).toEqual({ page: {}, split: true })
    }
    // Where a read carries no id, the address is all there is to go by.
    expect(pageRead(read({ httpStatus: 500, pageUrl: "https://x.test/A" }), read({ pageUrl: "https://x.test/B" }))).toEqual({ page: {}, split: true })
    expect(SPLIT_READ_NOTE).toContain("two documents")
  })

  test("one document whose address changed between the reads (a fragment, a history entry) is one document: its status stands", () => {
    const tree = { httpStatus: 404, pageUrl: "https://x.test/missing", pageId: 101 }
    for (const pageUrl of ["https://x.test/missing#top", "https://x.test/pushed"]) {
      expect(pageRead(read(tree), read({ httpStatus: 404, pageUrl, pageId: 101 }))).toEqual({ page: { status: 404, url: pageUrl, id: 101 }, split: false })
    }
  })

  test("named: whether any read said which document it read (an extension from before withPage never does)", () => {
    expect(readFacts(read({}), read({})).named).toBe(false)
    expect(readFacts(undefined, read({})).named).toBe(false)
    expect(readFacts(read({ pageUrl: "https://x.test/A", pageId: 1 }), read({})).named).toBe(true)
    expect(readFacts(undefined, read({ pageUrl: "https://x.test/A" })).named).toBe(true)
  })

  test("a status of 400 or more makes the note, and the page's own address tells a redirect", () => {
    expect(httpStatusNote({ status: 404 })).toBe("the page answered HTTP 404")
    expect(httpStatusNote({ status: 200 })).toBeUndefined()
    expect(httpStatusNote({ status: pageRead(read({}), read({})).page.status })).toBeUndefined()
    expect(redirectedTo("https://a.test/old", pageOfRead(read({ pageUrl: "https://a.test/new" })).url)).toBe("https://a.test/new")
    expect(redirectedTo("https://a.test/same", pageOfRead(read({ pageUrl: "https://a.test/same#top" })).url)).toBeUndefined()
    expect(redirectedTo("https://a.test/same", undefined)).toBeUndefined()
  })
})

describe("the browser's own error page", () => {
  test("with the status the worker is certain of, an empty HTTP error is named with its number", () => {
    expect(loadFailure({ errorPage: true, status: 404, netError: "net::ERR_HTTP_RESPONSE_CODE_FAILURE", url: "https://a.test/empty" }, "https://a.test/asked"))
      .toBe("the page answered HTTP 404 with nothing to show, so the browser displays its own error page (https://a.test/empty)")
  })

  test("an empty HTTP error is named as one, with the browser's error and no guessed number; a network failure keeps its own error", () => {
    expect(loadFailure({ errorPage: true, netError: "net::ERR_HTTP_RESPONSE_CODE_FAILURE", url: "https://a.test/x" }, "https://a.test/x"))
      .toBe("the page answered with an HTTP error status and nothing to show, so the browser displays its own error page: net::ERR_HTTP_RESPONSE_CODE_FAILURE (https://a.test/x)")
    expect(loadFailure({ errorPage: true, netError: "net::ERR_CONNECTION_REFUSED", url: "https://a.test/x" }, "https://a.test/x"))
      .toBe("the page did not load: net::ERR_CONNECTION_REFUSED (https://a.test/x)")
    expect(loadFailure({ errorPage: true }, "https://a.test/x")).toBe("the page did not load: the browser displays its own error page (https://a.test/x)")
    // The record a browser without navigation events keeps still names the status, as in 2.1.30.
    expect(loadFailure({ errorPage: true, status: 404, url: "https://a.test/x" }, "https://a.test/x")).toContain("answered HTTP 404 with nothing to show")
    expect(loadFailure({}, "https://a.test/x")).toBeUndefined()
  })
})

// runOpen in its own process, so its transport mock stays out of other CLI tests. "text:<scenario>" prints as text.
function open(name: string, ...args: string[]) {
  const text = name.startsWith("text:"), scenario = text ? name.slice(5) : name
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    const scenario = ${JSON.stringify(scenario)}
    const transport = await import("./cli/transport.ts")
    const A = { httpStatus: 500, pageUrl: "https://x.test/A", pageId: 1 }, B = { httpStatus: 200, pageUrl: "https://x.test/B", pageId: 2 }
    const sent = []
    let texts = 0, trees = 0
    mock.module("./cli/transport.ts", () => ({ ...transport, sendCommand: async (a) => {
      sent.push(a.type + (a.withPage ? "+page" : ""))
      const result = { success: true, tabId: 7 }
      if (a.type === "tab_create") result.data = { tabId: 7, url: a.url, reused: scenario.startsWith("pending") }
      if (a.type === "wait_stable") result.data = { stable: true, elapsed: 5 }
      if (a.type === "nav_status") {
        result.data = { inFlight: scenario.startsWith("pending"), navigated: false }
        // An extension from before withPage: its navigation record carries the status and the landed address, its reads nothing.
        if (scenario.startsWith("oldext")) result.data = { inFlight: scenario === "oldext-pending", navigated: false, status: 404, url: "https://x.test/landed" }
        if (scenario === "lostnav") return { result: { success: false, error: "native port disconnected" } }
        if (scenario === "lostnav-thrown") throw Error("timeout: no response for 'nav_status' after 15s.")
      }
      if (a.type === "get_a11y_tree") {
        trees++
        result.data = '[e1] link "Home"'
        if (scenario === "late" || scenario === "latetreefails") {
          result.data = "no interactive elements"
          Object.assign(result, trees === 1 ? A : B)
          if (trees > 1 && scenario === "latetreefails") return { result: { success: false, error: "content script unavailable" } }
        } else if (scenario === "fragment") Object.assign(result, { httpStatus: 404, pageUrl: "https://x.test/B", pageId: 101 })
        else if (!scenario.startsWith("oldext")) Object.assign(result, A)
      }
      if (a.type === "extract_text") {
        texts++
        result.data = "the text of the page, long enough to count as the content of a page that was drawn"
        if (scenario === "late" || scenario === "latetreefails") {
          // A hidden tab: the first read is empty, and the page that is read later is another document.
          if (texts === 1) Object.assign(result, { data: "", hidden: true }, A)
          else Object.assign(result, { hidden: true }, B)
        } else if (scenario === "pendingsplit") Object.assign(result, B) // the page asked for arrived between the two reads
        else if (scenario === "fragment") Object.assign(result, { httpStatus: 404, pageUrl: "https://x.test/B#top", pageId: 101 }) // the page moved to a fragment between the reads
        else if (scenario.startsWith("oldext")) {}
        else if (scenario !== "onesided") Object.assign(result, A)
      }
      return { result }
    } }))
    const { runOpen } = await import("./cli/commands/compound.ts")
    await runOpen(${JSON.stringify(["open", "https://x.test/B", ...args])}, undefined, ${!text})
    console.error(JSON.stringify(sent))
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, INTERCEPTOR_NO_RESEARCH_HINT: "1", INTERCEPTOR_NO_SKILLS_HINT: "1" } })
  const err = child.stderr.toString().trim().split("\n")
  const out = child.stdout.toString()
  return { code: child.exitCode, out, json: text ? undefined : JSON.parse(out), sent: JSON.parse(err.at(-1)!) as string[], err: err.slice(0, -1).join("\n") }
}

describe("open reports the page it read", () => {
  test("every read asks the page for its own facts, and one document's status and address are what is printed", () => {
    const result = open("ok")
    expect(result.sent.filter(s => /^(get_a11y_tree|extract_text)/.test(s))).toEqual(["get_a11y_tree+page", "extract_text+page"])
    expect(result.json.data).toMatchObject({ status: 500, finalUrl: "https://x.test/A" })
    expect(result.json.warning).toContain("the page answered HTTP 500")
  })

  test("open's text output names the landed address after a redirect, and only then; the tab id and the address asked for stay where scripts read them", () => {
    const first = (scenario: string) => open("text:" + scenario).out.split("\n")[0]
    expect(first("ok")).toBe("Tab: 7 | https://x.test/B -> https://x.test/A")
    expect(first("pending")).toBe("Tab: 7 | https://x.test/B (reused)")
    expect(first("fragment")).toBe("Tab: 7 | https://x.test/B")
    expect(first("oldext")).toBe("Tab: 7 | https://x.test/B -> https://x.test/landed")
    // The pattern other tools take the tab id and the address with.
    for (const line of [first("ok"), first("fragment"), "Tab: 7 | https://x.test/B -> https://x.test/A (reused)"]) {
      expect(line.match(/^Tab: (\d+)( \| (\S+))?/)?.slice(1)).toEqual(["7", " | https://x.test/B", "https://x.test/B"])
    }
  })

  test("a hidden tab that drew late: the reads made after the wait replace the first ones, and the status is the later page's own", () => {
    const result = open("late")
    // The first two reads, the polls of the wait, then the two replacement reads: all ask for the page's facts.
    expect(result.sent.filter(s => /^(get_a11y_tree|extract_text)$/.test(s))).toEqual([])
    expect(result.sent.filter(s => s === "get_a11y_tree+page").length).toBe(2)
    expect(result.sent.filter(s => s === "extract_text+page").length).toBeGreaterThanOrEqual(3)
    expect(result.json.data.status).toBe(200)
    expect(result.json.data.finalUrl).toBeUndefined()
    expect(result.json.warning ?? "").not.toContain("HTTP 500")
  })

  test("when only the text could be read again, the tree and the text are two documents: no status, and a warning that says so", () => {
    const result = open("latetreefails")
    expect(result.json.data.status).toBeUndefined()
    expect(result.json.data.finalUrl).toBeUndefined()
    expect(result.json.warning).toContain(SPLIT_READ_NOTE)
  })

  test("a tree that names its document beside a text that does not: no status", () => {
    const result = open("onesided")
    expect(result.json.data.status).toBeUndefined()
    expect(result.json.data.finalUrl).toBeUndefined()
  })

  test("while the page asked for is still on its way, the page the tab held before it lends no status and no address", () => {
    const result = open("pending")
    expect(result.code).toBe(0)
    expect(result.json.data.status).toBeUndefined()
    expect(result.json.data.finalUrl).toBeUndefined()
    expect(result.json.warning ?? "").not.toContain("HTTP 500")
  })

  test("and if it arrives between the tree and the text, the two documents are still reported as two", () => {
    const result = open("pendingsplit")
    expect(result.json.data.status).toBeUndefined()
    expect(result.json.data.finalUrl).toBeUndefined()
    expect(result.json.warning).toContain(SPLIT_READ_NOTE)
  })

  test("a page that moved to a fragment between the tree and the text is one document: its 404 is reported, with no two-documents warning", () => {
    const result = open("fragment")
    expect(result.json.data.status).toBe(404)
    expect(result.json.warning).toContain("the page answered HTTP 404")
    expect(result.json.warning).not.toContain("two documents")
  })

  test("an extension from before withPage: its navigation record's status and landed address are used, as in 2.1.30, and not while a page is on its way", () => {
    const old = open("oldext")
    expect(old.json.data).toMatchObject({ status: 404, finalUrl: "https://x.test/landed" })
    expect(old.json.warning).toContain("the page answered HTTP 404")
    const pending = open("oldext-pending")
    expect(pending.json.data.status).toBeUndefined()
    expect(pending.json.data.finalUrl).toBeUndefined()
  })

  test("a navigation check that got no answer lends the read no status and no address either", () => {
    for (const scenario of ["lostnav", "lostnav-thrown"]) {
      const result = open(scenario)
      expect(result.code).toBe(0)
      expect(result.json.data.status).toBeUndefined()
      expect(result.json.data.finalUrl).toBeUndefined()
      expect(result.json.warning ?? "").not.toContain("HTTP 500")
    }
  })
})
