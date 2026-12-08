// Requests of frames from another site (embedded widgets, ads, payment and
// video widgets) that the page hooks cannot see. The
// network hooks run in those frames too and log their fetch, XHR, and beacon
// calls with response bodies, so this observer keeps to what no page hook
// sees: the frame's own document load, scripts, CSP reports, WebSocket
// handshakes, and other loads, through non-blocking chrome.webRequest (URL,
// method, status, request and response headers, the request body, errors).
// Chrome extensions cannot read response bodies (Chromium issues 41174207 and
// 40114073 are still open; MDN: filterResponseData is Firefox-only), so these
// entries carry `body: ""` and `source: "webrequest"`.
//
// Each finished request is pushed into the requesting frame's own isolated
// net buffer (content/net-buffer.ts), so `net log`, `--since`, `net clear`,
// and the exports read it like any other entry. A third-party frame's own
// document load goes into its parent frame's buffer.
//
// ponytail: no 'extraHeaders' (Chrome documents a performance cost), so
// Cookie, Referer, Origin, and Set-Cookie are absent from these entries.

type Headers = chrome.webRequest.HttpHeader[] | undefined

export type FrameNetEntry = {
  url: string
  method: string
  status: number
  body: ""
  type: "webrequest"
  source: "webrequest"
  resourceType: string
  timestamp: number
  truncated: boolean
  contentType: string
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  initiator?: string
  requestBody?: string
  requestBodyBytes?: number
  requestBodyEncoding?: "base64"
  redirectUrl?: string
  fromCache?: boolean
  error?: string
}

type Pending = Omit<FrameNetEntry, "status" | "timestamp" | "contentType" | "responseHeaders"> & {
  tabId: number
  frameId: number
  parentFrameId: number
}

// Request types no page hook logs. xmlhttprequest and ping (fetch, XHR,
// sendBeacon) come from the frame's own hooks with their bodies. Images, fonts,
// media, and stylesheets carry no data worth a buffer slot.
// ponytail: a third-party frame's dedicated-worker fetches are xmlhttprequest
// too and are not logged, as in the top frame (page hooks never run in workers).
export const FRAME_NET_TYPES = ["sub_frame", "script", "csp_report", "websocket", "other"] as const

const REQUEST_BODY_CAP = 64 * 1024
const PENDING_CAP = 5000

export function originOf(url: string | undefined): string | null {
  if (!url) return null
  try { return new URL(url).origin } catch { return null }
}

/**
 * True when Interceptor's page hooks do not see this request: it comes from a
 * frame whose origin differs from the top frame's (the same rule the page
 * scripts use to stay out), or it is the document load of such a frame.
 */
export function isUnhookedFrameRequest(
  d: { frameId: number; type: string; url: string; initiator?: string },
  topOrigin: string | null,
): boolean {
  if (d.frameId <= 0 || !topOrigin) return false
  if (d.type === "sub_frame") {
    const own = originOf(d.url)
    return own !== null && own !== topOrigin
  }
  return d.initiator !== topOrigin
}

export function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of headers ?? []) {
    const name = h.name.toLowerCase()
    const value = h.value ?? (h.binaryValue ? String.fromCharCode(...new Uint8Array(h.binaryValue)) : "")
    out[name] = name in out ? `${out[name]}\n${value}` : value
  }
  return out
}

function base64(bytes: Uint8Array): string {
  let s = ""
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

/** The request body as text (UTF-8, or base64 when it is not text), capped. */
export function requestBodyText(body: chrome.webRequest.OnBeforeRequestDetails["requestBody"] | null):
  Pick<FrameNetEntry, "requestBody" | "requestBodyBytes" | "requestBodyEncoding" | "truncated"> | null {
  if (!body || body.error) return null
  if (body.formData) {
    const text = JSON.stringify(body.formData)
    return { requestBody: text.slice(0, REQUEST_BODY_CAP), requestBodyBytes: text.length, truncated: text.length > REQUEST_BODY_CAP }
  }
  const parts: Uint8Array[] = []
  for (const p of body.raw ?? []) if (p.bytes) parts.push(new Uint8Array(p.bytes))
  if (parts.length === 0) return null
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const bytes = new Uint8Array(Math.min(total, REQUEST_BODY_CAP))
  let at = 0
  for (const p of parts) { if (at >= bytes.length) break; const take = p.subarray(0, bytes.length - at); bytes.set(take, at); at += take.length }
  const truncated = total > REQUEST_BODY_CAP
  try {
    return { requestBody: new TextDecoder("utf-8", { fatal: true }).decode(bytes), requestBodyBytes: total, truncated }
  } catch {
    return { requestBody: base64(bytes), requestBodyBytes: total, requestBodyEncoding: "base64", truncated }
  }
}

type Deliver = (tabId: number, frameId: number, entry: FrameNetEntry) => Promise<void>

/** Sends the entry to the frame's net buffer, falling back to the top frame. */
export const deliverToFrame: Deliver = async (tabId, frameId, entry) => {
  const send = (fid: number) => chrome.tabs.sendMessage(tabId, { type: "net_buffer_push", entry }, { frameId: fid })
  try { await send(frameId) } catch {
    if (frameId !== 0) { try { await send(0) } catch {} }
  }
}

/** Tracks top-frame origins and turns webRequest events into net log entries. */
export function createFrameNetCapture(deliver: Deliver = deliverToFrame, lookupTop?: (tabId: number) => Promise<string | null>) {
  const topOrigins = new Map<number, string>()
  const pending = new Map<string, Pending>()
  // Request headers that arrived while onBeforeRequest was still looking up the
  // tab's top origin (first request in a tab the background has not seen yet).
  const earlyHeaders = new Map<string, Record<string, string>>()

  const topOrigin = async (tabId: number): Promise<string | null> => {
    const known = topOrigins.get(tabId)
    if (known) return known
    const looked = lookupTop ? await lookupTop(tabId) : null
    if (looked) topOrigins.set(tabId, looked)
    return looked
  }

  const finish = (requestId: string, fields: Pick<FrameNetEntry, "status" | "timestamp"> & Partial<FrameNetEntry>, responseHeaders: Headers): void => {
    const p = pending.get(requestId)
    if (!p) return
    pending.delete(requestId)
    const { tabId, frameId, parentFrameId, ...rest } = p
    const headers = headerRecord(responseHeaders)
    const entry: FrameNetEntry = { ...rest, ...fields, timestamp: Math.round(fields.timestamp), contentType: (headers["content-type"] ?? "").toLowerCase(), responseHeaders: headers }
    // A frame's own document load is logged in its parent's buffer: the frame's
    // buffer does not exist until that document starts.
    void deliver(tabId, rest.resourceType === "sub_frame" ? Math.max(parentFrameId, 0) : frameId, entry)
  }

  return {
    setTopOrigin(tabId: number, url: string): void {
      const o = originOf(url)
      if (o) topOrigins.set(tabId, o)
    },
    forgetTab(tabId: number): void { topOrigins.delete(tabId) },
    async onBeforeRequest(d: chrome.webRequest.OnBeforeRequestDetails): Promise<void> {
      if (d.tabId < 0 || d.frameId <= 0) return
      const known = topOrigins.get(d.tabId)
      const unhooked = isUnhookedFrameRequest(d, known ?? await topOrigin(d.tabId))
      const early = earlyHeaders.get(d.requestId)
      earlyHeaders.delete(d.requestId)
      if (!unhooked) return
      if (pending.size >= PENDING_CAP) pending.delete(pending.keys().next().value as string)
      const body = requestBodyText(d.requestBody)
      pending.set(d.requestId, {
        url: d.url, method: d.method, body: "", type: "webrequest", source: "webrequest", resourceType: d.type,
        truncated: false, requestHeaders: early ?? {}, initiator: d.initiator,
        ...(body ?? {}),
        tabId: d.tabId, frameId: d.frameId, parentFrameId: d.parentFrameId,
      })
    },
    onSendHeaders(d: chrome.webRequest.OnSendHeadersDetails): void {
      if (d.tabId < 0 || d.frameId <= 0) return
      const p = pending.get(d.requestId)
      if (p) { p.requestHeaders = headerRecord(d.requestHeaders); return }
      if (topOrigins.has(d.tabId)) return
      if (earlyHeaders.size >= PENDING_CAP) earlyHeaders.delete(earlyHeaders.keys().next().value as string)
      earlyHeaders.set(d.requestId, headerRecord(d.requestHeaders))
    },
    onBeforeRedirect(d: chrome.webRequest.OnBeforeRedirectDetails): void {
      finish(d.requestId, { status: d.statusCode, timestamp: d.timeStamp, redirectUrl: d.redirectUrl, fromCache: d.fromCache }, d.responseHeaders)
    },
    onCompleted(d: chrome.webRequest.OnCompletedDetails): void {
      finish(d.requestId, { status: d.statusCode, timestamp: d.timeStamp, fromCache: d.fromCache }, d.responseHeaders)
    },
    onErrorOccurred(d: chrome.webRequest.OnErrorOccurredDetails): void {
      finish(d.requestId, { status: 0, timestamp: d.timeStamp, error: d.error }, undefined)
    },
    pendingCount(): number { return pending.size },
  }
}

/** Registers the observers. A browser package without webRequest skips it. */
export function registerFrameNetCapture(): void {
  const wr = (chrome as typeof chrome & { webRequest?: typeof chrome.webRequest }).webRequest
  if (!wr?.onBeforeRequest) return
  const capture = createFrameNetCapture(deliverToFrame, async (tabId) => {
    try { return originOf((await chrome.tabs.get(tabId)).url) } catch { return null }
  })
  const filter: chrome.webRequest.RequestFilter = { urls: ["<all_urls>"], types: [...FRAME_NET_TYPES] as chrome.webRequest.ResourceType[] }
  wr.onBeforeRequest.addListener((d) => { void capture.onBeforeRequest(d); return undefined }, filter, ["requestBody"])
  wr.onSendHeaders.addListener((d) => capture.onSendHeaders(d), filter, ["requestHeaders"])
  wr.onBeforeRedirect.addListener((d) => capture.onBeforeRedirect(d), filter, ["responseHeaders"])
  wr.onCompleted.addListener((d) => capture.onCompleted(d), filter, ["responseHeaders"])
  wr.onErrorOccurred.addListener((d) => capture.onErrorOccurred(d), filter)
  chrome.webNavigation?.onCommitted.addListener((d) => { if (d.frameId === 0) capture.setTopOrigin(d.tabId, d.url) })
  chrome.tabs.onRemoved.addListener((tabId) => capture.forgetTab(tabId))
}
