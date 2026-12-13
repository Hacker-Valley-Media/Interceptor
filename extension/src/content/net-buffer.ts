import { CH } from "../page-channel"
import { CAPTURE_CHUNK_BYTES, validateCaptureRequest } from "../../../shared/net-capture"
import { ACTIVE_SSE_STREAM_CAP, BoundedLog, NET_BUFFER_BUDGET_BYTES, SSE_STREAM_CAP_BYTES, StreamWindow, capText, stringBytes } from "../net-capture-budget"
import { budgetNetLogEntries, NET_LOG_REPLY_MAX_BYTES } from "../net-log-budget"
const NET_BUFFER_CAP = 500
type PassiveCapturedEntry = {
  url: string
  method: string
  status: number
  body: string
  type: string
  timestamp: number
  tabUrl: string
  contentType?: string
  truncated?: boolean
  requestHeaders?: Record<string, string>
  responseHeaders?: Record<string, string>
  // Entries from the background's request observer (background/frame-net.ts)
  // for frames Interceptor puts no code into: no response body.
  source?: "webrequest"
  [key: string]: unknown
}
// Account for metadata separately so retiring a body preserves status, URL
// and headers. Include request bodies, the tab URL and frame-observer fields.
const NET_METADATA_BUDGET = 16 * 1024 * 1024
const METADATA_BUDGET = 4 * 1024 * 1024
const recordSize = (entry: unknown) => stringBytes(JSON.stringify(entry))
const netBuffer = new BoundedLog<PassiveCapturedEntry>(NET_BUFFER_CAP, NET_METADATA_BUDGET,
  entry => recordSize({ ...entry, body: "" }))

function recordNetEntry(entry: PassiveCapturedEntry): void {
  const capped = capText(typeof entry.body === "string" ? entry.body : "")
  const row = { ...entry, body: capped.body, truncated: entry.truncated === true || capped.truncated }
  // A data URL can contain the entire payload. Keep the request visible
  // without letting the URL or its repeated tab URL consume the history.
  for (const key of ["url", "tabUrl"] as const) {
    if (row[key]?.length > 65536) {
      row[key] = capText(row[key], 65536).body
      row.truncated = true
    }
  }
  netBuffer.push(row)
  if (!row.body) return
  // Reserve one slot for a body larger than the entire ordinary history.
  // A subsequent heartbeat must not erase a large exact-URL match.
  const rows = netBuffer.snapshot()
  let room = NET_BUFFER_BUDGET_BYTES
  let largeAvailable = true
  for (let i = rows.length - 1; i >= 0; i--) {
    const item = rows[i]
    if (!item.body) continue
    const size = stringBytes(item.body)
    if (size > NET_BUFFER_BUDGET_BYTES) {
      if (largeAvailable) {
        largeAvailable = false
        continue
      }
    } else if (size <= room) {
      room -= size
      continue
    }
    item.body = ""
    item.truncated = true
  }
}

type CapturedHeaderEntry = { url: string; method: string; headers: Record<string, string>; type: string; timestamp: number }
const capturedHeaders = new BoundedLog<CapturedHeaderEntry>(200, METADATA_BUDGET, recordSize)

type PageCommEntry = {
  type: "ws" | "beacon" | "broadcast" | string
  event: string
  timestamp: number
  tabUrl: string
  url?: string
  method?: string
  direction?: string
  socketId?: string
  channelId?: string
  channelName?: string
  payloadKind?: string
  payloadPreview?: string
  payloadBytes?: number
  payloadEncoding?: "base64"
  returnValue?: boolean
  truncated?: boolean
  [key: string]: unknown
}
const pageCommBuffer: PageCommEntry[] = []
const PAGE_COMM_CAP = 1000
const pageCommState = globalThis as typeof globalThis & {
  __interceptorPageCommSnapshot?: () => PageCommEntry[]
}
pageCommState.__interceptorPageCommSnapshot = () => pageCommBuffer.slice()

document.addEventListener(CH.net, ((e: CustomEvent) => {
  try {
    recordNetEntry({ ...e.detail, tabUrl: location.href })
  } catch {}
}) as EventListener)

document.addEventListener(CH.headers, ((e: CustomEvent) => {
  try {
    const entry: CapturedHeaderEntry = e.detail
    capturedHeaders.push(entry)
  } catch {}
}) as EventListener)

document.addEventListener(CH.pageComm, ((e: CustomEvent) => {
  try {
    const entry: PageCommEntry = { ...e.detail, tabUrl: location.href }
    if (pageCommBuffer.length >= PAGE_COMM_CAP) pageCommBuffer.shift()
    pageCommBuffer.push(entry)
  } catch {}
}) as EventListener)

// Fetch and EventSource share one store. A URL alone cannot identify
// concurrent streams. Older senders without an id still use the URL.
type StreamKey = number | string
type StreamInfo = { url: string; method: string; status: number; startTime: number; totalChunks: number }
type ActiveStream = StreamInfo & { lastChunkTime: number; window: StreamWindow }
type CompletedStream = StreamInfo & {
  endTime: number; body: string; offset: number; totalBytes: number; utf8Bytes: number; duration: number
  truncated: boolean; interrupted: boolean; evicted: boolean
}
const activeStreams = new Map<StreamKey, ActiveStream>()
const completedStreams = new BoundedLog<CompletedStream>(50, 16 * 1024 * 1024, recordSize)
let lastStart = 0

function finishStream(key: StreamKey, reason: "complete" | "interrupted" | "evicted"): CompletedStream | undefined {
  const stream = activeStreams.get(key)
  if (!stream) return
  activeStreams.delete(key)
  const { window, lastChunkTime, ...info } = stream
  const endTime = Date.now()
  const body = window.text()
  const interrupted = reason !== "complete"
  const completed = {
    ...info, body, endTime, offset: window.offset,
    // Historical consumers slice JS text at totalBytes. Keep that cursor
    // stable for non-ASCII streams and expose the encoded size separately.
    totalBytes: window.offset, utf8Bytes: window.totalBytes, evicted: reason === "evicted",
    duration: Math.max(0, endTime - stream.startTime), truncated: interrupted || body.length < window.offset, interrupted
  }
  completedStreams.push(completed)
  return completed
}

document.addEventListener(CH.sse, ((e: CustomEvent) => {
  try {
    const d = e.detail
    if (typeof d?.url !== "string" || !d.url || typeof d.chunk !== "string") return
    const key = d.streamId ?? d.url
    let stream = activeStreams.get(key)
    if (!stream) {
      // A forgotten stream must not displace the next one with every chunk.
      if (d.seq > 0 || stringBytes(d.url) > METADATA_BUDGET / ACTIVE_SSE_STREAM_CAP) return
      if (activeStreams.size >= ACTIVE_SSE_STREAM_CAP) {
        const idle = activeStreams.keys().next().value
        if (idle !== undefined) finishStream(idle, "evicted")
      }
      // Preserve the numeric pin the CLI already sends. Two streams can
      // start in the same millisecond, even at the very same URL.
      lastStart = Math.max(d.timestamp || Date.now(), lastStart + 0.001)
      stream = { url: d.url, method: d.method || "GET", status: d.status || 0,
        startTime: lastStart, lastChunkTime: d.timestamp, totalChunks: 0, window: new StreamWindow(SSE_STREAM_CAP_BYTES) }
    }
    stream.lastChunkTime = d.timestamp
    stream.totalChunks++
    stream.window.append(d.chunk)
    activeStreams.delete(key)
    activeStreams.set(key, stream)
  } catch {}
}) as EventListener)

document.addEventListener(CH.sseDone, ((e: CustomEvent) => {
  const d = e.detail
  if (!d?.url) return
  const done = finishStream(d.streamId ?? d.url, d.interrupted ? "interrupted" : "complete")
  // Supply the same completion to net log and an armed monitor, without
  // accumulating a second copy of the stream in the page.
  if (d.metadata) document.dispatchEvent(new CustomEvent(CH.net, { detail: {
    ...d.metadata, timestamp: Date.now(), body: done?.body ?? "",
    truncated: done?.truncated ?? (d.interrupted || d.totalChunks > 0)
  } }))
}) as EventListener)

document.addEventListener(CH.sseClose, ((e: CustomEvent) => {
  if (e.detail?.url) finishStream(e.detail.streamId ?? e.detail.url, "complete")
}) as EventListener)

document.addEventListener(CH.sseError, ((e: CustomEvent) => {
  // A temporary EventSource disconnect can reconnect on its own.
  if (e.detail?.closed) finishStream(e.detail.streamId ?? e.detail.url, "interrupted")
}) as EventListener)

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "net_capture") {
    if (sender.id !== chrome.runtime.id || sender.tab || window !== window.top) return false
    // One synchronous exchange. Ignore unsolicited replies and never forward
    // an object from the page (including getters) to the extension runtime.
    let reply = ""
    let replies = 0
    const receive = (event: Event) => {
      if (++replies > 1) return
      const data = (event as CustomEvent).detail
      if (typeof data === "string" && data.length <= 4 * Math.ceil(CAPTURE_CHUNK_BYTES / 3) + 1024) reply = data
    }
    try {
      const request = validateCaptureRequest(msg.request)
      document.addEventListener(CH.captureReply, receive)
      document.dispatchEvent(new CustomEvent(CH.captureRequest, { detail: JSON.stringify(request) }))
      if (replies > 1) throw new Error("Conflicting capture replies")
      if (reply) sendResponse({ success: true, data: JSON.parse(reply) })
      else sendResponse({ success: false, error: "No capture hook in this document. Reload the tab before arming capture." })
    } catch {
      sendResponse({ success: false, error: "Invalid capture exchange" })
    } finally {
      document.removeEventListener(CH.captureReply, receive)
    }
    return true
  }
  // A third-party frame's request, observed by the background (frame-net.ts).
  if (msg.type === "net_buffer_push") {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg.entry || typeof msg.entry.url !== "string") return false
    recordNetEntry({ ...msg.entry, tabUrl: location.href })
    sendResponse({ success: true })
    return true
  }
  if (msg.type === "get_net_log") {
    try {
      let entries = netBuffer.snapshot()
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase()
        entries = entries.filter(e => e.url.toLowerCase().includes(pattern))
      }
      if (msg.since) {
        entries = entries.filter(e => e.timestamp >= msg.since)
      }
      sendResponse({ success: true, data: budgetNetLogEntries(entries) })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "clear_net_log") {
    netBuffer.clear()
    capturedHeaders.clear()
    pageCommBuffer.length = 0
    sendResponse({ success: true })
    return true
  }
  if (msg.type === "get_page_comm_log") {
    try {
      let entries = pageCommBuffer.slice()
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase()
        entries = entries.filter(e => {
          const url = typeof e.url === "string" ? e.url : ""
          const channel = typeof e.channelName === "string" ? e.channelName : ""
          const event = typeof e.event === "string" ? e.event : ""
          return url.toLowerCase().includes(pattern) ||
            channel.toLowerCase().includes(pattern) ||
            event.toLowerCase().includes(pattern)
        })
      }
      if (msg.entryType) {
        const entryType = String(msg.entryType).toLowerCase()
        entries = entries.filter(e => String(e.type || "").toLowerCase() === entryType)
      }
      if (msg.since) {
        entries = entries.filter(e => e.timestamp >= msg.since)
      }
      const limit = msg.limit || 100
      entries = entries.slice(-limit)
      sendResponse({ success: true, data: entries })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "clear_page_comm_log") {
    pageCommBuffer.length = 0
    sendResponse({ success: true })
    return true
  }
  if (msg.type === "get_captured_headers") {
    try {
      let headers = capturedHeaders.snapshot()
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase()
        headers = headers.filter(h => h.url.toLowerCase().includes(pattern))
      }
      sendResponse({ success: true, data: headers })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "set_net_overrides") {
    try {
      document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: msg.rules || [] }))
      sendResponse({ success: true })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "clear_net_overrides") {
    try {
      document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: [] }))
      sendResponse({ success: true })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "get_sse_log") {
    try {
      let entries = completedStreams.snapshot()
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase()
        entries = entries.filter(e => e.url.toLowerCase().includes(pattern))
      }
      const limit = msg.limit || 50
      sendResponse({ success: true, data: budgetNetLogEntries(entries.slice(-limit), NET_LOG_REPLY_MAX_BYTES) })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "get_sse_streams") {
    try {
      const streams = Array.from(activeStreams.values(), s => ({
        url: s.url, method: s.method, status: s.status,
        chunkCount: s.totalChunks, totalBytes: s.window.offset, utf8Bytes: s.window.totalBytes,
        startTime: s.startTime, lastChunkTime: s.lastChunkTime,
        duration: Math.max(0, Date.now() - s.startTime),
        currentText: s.window.text().slice(-2000), truncated: s.window.totalBytes > SSE_STREAM_CAP_BYTES
      }))
      sendResponse({ success: true, data: streams })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "get_sse_chunk") {
    try {
      const filter = (msg.filter || "").toLowerCase()
      const hit = (url: string) => !filter || url.toLowerCase().includes(filter)
      // A tail pins one stream by its startTime; `after` is when the tail began.
      const pinned = typeof msg.stream === "number" ? msg.stream : undefined
      const after = typeof msg.after === "number" ? msg.after : 0
      const matches = (s: StreamInfo) => hit(s.url) && (pinned === undefined || s.startTime === pinned)
      const live = Array.from(activeStreams.values()).filter(matches).sort((a,b) => a.startTime - b.startTime)[0]
      const done = !live && (pinned !== undefined || after > 0)
        ? completedStreams.snapshot().reverse().find(s => matches(s) && (pinned !== undefined || s.endTime >= after))
        : undefined
      const found = live ?? done
      if (!found) {
        sendResponse({ success: true, data: { active: false, text: "", chunkCount: 0, truncated: pinned !== undefined } })
      } else {
        const text = live ? live.window.text() : done!.body
        const offset = live ? live.window.offset : done!.offset
        const start = offset - text.length
        const since = msg.since || 0
        sendResponse({ success: true, data: {
          active: !!live, url: found.url, stream: found.startTime, offset,
          text: text.slice(Math.max(0, since - start)), chunkCount: found.totalChunks,
          totalBytes: offset, utf8Bytes: live ? live.window.totalBytes : done!.utf8Bytes,
          gap: since < start, evicted: !!done?.evicted, interrupted: !!done?.interrupted,
          truncated: since < start || !!done?.interrupted
        } })
      }
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
})
