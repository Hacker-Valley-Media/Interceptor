import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"
import { createFrameNetCapture, headerRecord, isUnhookedFrameRequest, requestBodyText, type FrameNetEntry } from "../extension/src/background/frame-net"

// Third-party frame capture : requests from frames Interceptor
// puts no code into are observed with non-blocking webRequest and pushed into
// the frame's net buffer.

const TOP = "https://app.example.com"

describe("which requests the page hooks do not see", () => {
  test("top frame and same-origin frames are covered by the page hooks", () => {
    expect(isUnhookedFrameRequest({ frameId: 0, type: "xmlhttprequest", url: `${TOP}/x`, initiator: TOP }, TOP)).toBe(false)
    expect(isUnhookedFrameRequest({ frameId: 3, type: "xmlhttprequest", url: "https://cdn.example/x", initiator: TOP }, TOP)).toBe(false)
  })
  test("a cross-origin frame's own requests, wherever they go, are not", () => {
    expect(isUnhookedFrameRequest({ frameId: 3, type: "xmlhttprequest", url: "https://collector.vendor.example/api", initiator: "https://widget.vendor.example" }, TOP)).toBe(true)
    expect(isUnhookedFrameRequest({ frameId: 3, type: "ping", url: `${TOP}/beacon`, initiator: "https://widget.vendor.example" }, TOP)).toBe(true)
    expect(isUnhookedFrameRequest({ frameId: 4, type: "xmlhttprequest", url: "https://a.example/x", initiator: "null" }, TOP)).toBe(true)
  })
  test("a cross-origin frame's document load is logged; a same-origin frame's is not", () => {
    expect(isUnhookedFrameRequest({ frameId: 3, type: "sub_frame", url: "https://widget.vendor.example/index.html", initiator: TOP }, TOP)).toBe(true)
    expect(isUnhookedFrameRequest({ frameId: 3, type: "sub_frame", url: `${TOP}/preload/`, initiator: TOP }, TOP)).toBe(false)
  })
  test("unknown top origin records nothing", () => {
    expect(isUnhookedFrameRequest({ frameId: 3, type: "xmlhttprequest", url: "https://a.example/x", initiator: "https://a.example" }, null)).toBe(false)
  })
})

describe("request bodies and headers", () => {
  const raw = (s: string | Uint8Array) => ({ raw: [{ bytes: (typeof s === "string" ? new TextEncoder().encode(s) : s).buffer as ArrayBuffer }] })
  test("form data, UTF-8 text, and binary as base64", () => {
    expect(requestBodyText({ formData: { a: ["1", "2"] } })).toEqual({ requestBody: '{"a":["1","2"]}', requestBodyBytes: 15, truncated: false })
    expect(requestBodyText(raw('{"payload":"x"}'))?.requestBody).toBe('{"payload":"x"}')
    const bin = requestBodyText(raw(new Uint8Array([0xff, 0x00, 0xfe])))
    expect(bin).toEqual({ requestBody: "/wD+", requestBodyBytes: 3, requestBodyEncoding: "base64", truncated: false })
  })
  test("large bodies are capped and marked truncated; errors and empty bodies give nothing", () => {
    const big = requestBodyText(raw("x".repeat(70_000)))!
    expect(big.requestBody!.length).toBe(64 * 1024)
    expect(big.requestBodyBytes).toBe(70_000)
    expect(big.truncated).toBe(true)
    expect(requestBodyText({ error: "Unknown error" })).toBeNull()
    expect(requestBodyText(undefined)).toBeNull()
  })
  test("header names are lowercased and repeated headers joined", () => {
    expect(headerRecord([{ name: "Content-Type", value: "text/plain" }, { name: "X-A", value: "1" }, { name: "x-a", value: "2" }]))
      .toEqual({ "content-type": "text/plain", "x-a": "1\n2" })
  })
})

describe("event flow", () => {
  const base = { tabId: 7, timeStamp: 1000.6, documentLifecycle: "active", frameType: "sub_frame" } as const
  const setup = (lookupTop?: (tabId: number) => Promise<string | null>) => {
    const delivered: Array<{ tabId: number; frameId: number; entry: FrameNetEntry }> = []
    const capture = createFrameNetCapture(async (tabId, frameId, entry) => { delivered.push({ tabId, frameId, entry }) }, lookupTop)
    return { capture, delivered }
  }
  const before = (over: Record<string, unknown>) => ({ ...base, requestId: "r1", url: "https://collector.vendor.example/api/v2", method: "POST", frameId: 5, parentFrameId: 2, type: "xmlhttprequest", initiator: "https://widget.vendor.example", ...over }) as unknown as chrome.webRequest.OnBeforeRequestDetails

  test("a third-party frame's POST lands in that frame's buffer with its body and headers", async () => {
    const { capture, delivered } = setup()
    capture.setTopOrigin(7, `${TOP}/feed/`)
    await capture.onBeforeRequest(before({ requestBody: { raw: [{ bytes: new TextEncoder().encode("payload=1").buffer }] } }))
    capture.onSendHeaders({ ...base, requestId: "r1", frameId: 5, requestHeaders: [{ name: "Content-Type", value: "text/plain" }] } as unknown as chrome.webRequest.OnSendHeadersDetails)
    capture.onCompleted({ ...base, requestId: "r1", frameId: 5, statusCode: 200, fromCache: false, responseHeaders: [{ name: "Content-Type", value: "application/json" }] } as unknown as chrome.webRequest.OnCompletedDetails)
    expect(delivered).toHaveLength(1)
    const { tabId, frameId, entry } = delivered[0]
    expect([tabId, frameId]).toEqual([7, 5])
    expect(entry).toMatchObject({
      url: "https://collector.vendor.example/api/v2", method: "POST", status: 200, body: "", type: "webrequest", source: "webrequest",
      resourceType: "xmlhttprequest", timestamp: 1001, contentType: "application/json", requestBody: "payload=1",
      requestHeaders: { "content-type": "text/plain" }, responseHeaders: { "content-type": "application/json" }, initiator: "https://widget.vendor.example",
    })
    expect(capture.pendingCount()).toBe(0)
  })

  test("a third-party frame's document load goes to its parent frame's buffer", async () => {
    const { capture, delivered } = setup()
    capture.setTopOrigin(7, TOP)
    await capture.onBeforeRequest(before({ type: "sub_frame", method: "GET", url: "https://widget.vendor.example/index.html", initiator: TOP }))
    capture.onCompleted({ ...base, requestId: "r1", frameId: 5, statusCode: 200, responseHeaders: [] } as unknown as chrome.webRequest.OnCompletedDetails)
    expect(delivered.map((d) => d.frameId)).toEqual([2])
  })

  test("same-origin frames and the top frame are left to the page hooks", async () => {
    const { capture, delivered } = setup()
    capture.setTopOrigin(7, TOP)
    await capture.onBeforeRequest(before({ initiator: TOP }))
    await capture.onBeforeRequest(before({ requestId: "r2", frameId: 0 }))
    capture.onCompleted({ ...base, requestId: "r1", frameId: 5, statusCode: 200 } as unknown as chrome.webRequest.OnCompletedDetails)
    expect(delivered).toHaveLength(0)
    expect(capture.pendingCount()).toBe(0)
  })

  test("redirect hops and errors are recorded", async () => {
    const { capture, delivered } = setup()
    capture.setTopOrigin(7, TOP)
    await capture.onBeforeRequest(before({ method: "GET" }))
    capture.onBeforeRedirect({ ...base, requestId: "r1", frameId: 5, statusCode: 302, redirectUrl: "https://b.example/next", responseHeaders: [] } as unknown as chrome.webRequest.OnBeforeRedirectDetails)
    await capture.onBeforeRequest(before({ method: "GET", url: "https://b.example/next" }))
    capture.onErrorOccurred({ ...base, requestId: "r1", frameId: 5, error: "net::ERR_BLOCKED_BY_CLIENT" } as unknown as chrome.webRequest.OnErrorOccurredDetails)
    expect(delivered.map((d) => [d.entry.status, d.entry.redirectUrl ?? d.entry.error])).toEqual([[302, "https://b.example/next"], [0, "net::ERR_BLOCKED_BY_CLIENT"]])
  })

  test("headers that arrive while the tab's top origin is being looked up are kept", async () => {
    let release!: (v: string) => void
    const { capture, delivered } = setup(() => new Promise((r) => { release = r }))
    const started = capture.onBeforeRequest(before({}))
    capture.onSendHeaders({ ...base, requestId: "r1", frameId: 5, requestHeaders: [{ name: "X-Early", value: "yes" }] } as unknown as chrome.webRequest.OnSendHeadersDetails)
    release(TOP)
    await started
    capture.onCompleted({ ...base, requestId: "r1", frameId: 5, statusCode: 204 } as unknown as chrome.webRequest.OnCompletedDetails)
    expect(delivered[0].entry.requestHeaders).toEqual({ "x-early": "yes" })
  })
})

// net-buffer registers listeners on import, so it runs in its own process.
test("the frame's net buffer accepts entries only from the extension background, and net log returns them", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { GlobalRegistrator } from "@happy-dom/global-registrator";
    GlobalRegistrator.register({ url: "https://widget.vendor.example/index.html" });
    let handler;
    globalThis.chrome = { runtime: { id: "ext", onMessage: { addListener: (fn) => { handler = fn } } } };
    await import("./extension/src/content/net-buffer.ts");
    const call = (msg, sender) => new Promise((r) => { const sync = handler(msg, sender, r); if (sync === false) r("refused") });
    const entry = { url: "https://collector.vendor.example/api", method: "POST", status: 200, body: "", type: "webrequest", source: "webrequest", timestamp: Date.now(), requestBody: "p=1" };
    assert.equal(await call({ type: "net_buffer_push", entry }, { id: "other" }), "refused", "another extension");
    assert.equal(await call({ type: "net_buffer_push", entry }, { id: "ext", tab: { id: 1 } }), "refused", "a content script");
    assert.deepEqual(await call({ type: "net_buffer_push", entry }, { id: "ext" }), { success: true });
    const log = await call({ type: "get_net_log", filter: "collector.vendor" }, { id: "ext" });
    assert.equal(log.data.length, 1);
    assert.equal(log.data[0].source, "webrequest");
    assert.equal(log.data[0].requestBody, "p=1");
    assert.equal(log.data[0].tabUrl, "https://widget.vendor.example/index.html");
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe" })
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(0)
})
