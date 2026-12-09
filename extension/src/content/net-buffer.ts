import { CH } from "../page-channel"
import { ACTIVE_SSE_STREAM_CAP, BoundedLog, NET_BUFFER_BUDGET_BYTES, SSE_STREAM_CAP_BYTES, capText, stringBytes } from "../net-capture-budget"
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
const netBuffer = new BoundedLog<PassiveCapturedEntry>(NET_BUFFER_CAP, NET_BUFFER_BUDGET_BYTES, entry => stringBytes(entry.body) + stringBytes(entry.url))

function recordNetEntry(entry: PassiveCapturedEntry): void {
  const capped = capText(typeof entry.body === "string" ? entry.body : "")
  netBuffer.push({ ...entry, body: capped.body, truncated: entry.truncated === true || capped.truncated })
}

type CapturedHeaderEntry = { url: string; method: string; headers: Record<string, string>; type: string; timestamp: number }
const capturedHeaders: CapturedHeaderEntry[] = []
const HEADER_CAP = 200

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
    if (capturedHeaders.length >= HEADER_CAP) capturedHeaders.shift()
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

// SSE stream buffer
type SseStreamEntry = { url: string; method: string; status: number; chunks: string[]; startTime: number; lastChunkTime: number; totalBytes: number; bufferedBytes: number; truncated: boolean }
type CompletedSseEntry = { url: string; method: string; status: number; body: string; startTime: number; endTime: number; totalChunks: number; totalBytes: number; duration: number; truncated: boolean }

const activeStreams = new Map<string, SseStreamEntry>()
const completedStreams: CompletedSseEntry[] = []
const COMPLETED_SSE_CAP = 50

document.addEventListener(CH.sse, ((e: CustomEvent) => {
  try {
    const d = e.detail as { url: string; method?: string; status?: number; chunk: string; seq: number; timestamp: number }
    if (!d || !d.url) return
    const key = d.url
    let stream = activeStreams.get(key)
    if (!stream) {
      if (activeStreams.size >= ACTIVE_SSE_STREAM_CAP) {
        const oldest = activeStreams.keys().next().value
        if (oldest !== undefined) activeStreams.delete(oldest)
      }
      stream = { url: d.url, method: d.method || "GET", status: d.status || 0, chunks: [], startTime: d.timestamp, lastChunkTime: d.timestamp, totalBytes: 0, bufferedBytes: 0, truncated: false }
      activeStreams.set(key, stream)
    }
    const chunk = typeof d.chunk === "string" ? d.chunk : ""
    stream.lastChunkTime = d.timestamp
    stream.totalBytes += chunk.length
    if (stream.bufferedBytes + chunk.length > SSE_STREAM_CAP_BYTES) {
      stream.truncated = true
      return
    }
    stream.chunks.push(chunk)
    stream.bufferedBytes += chunk.length
  } catch {}
}) as EventListener)

document.addEventListener(CH.sseDone, ((e: CustomEvent) => {
  try {
    const d = e.detail as { url: string; method?: string; status?: number; totalChunks: number; totalBytes: number; duration: number }
    if (!d || !d.url) return
    const stream = activeStreams.get(d.url)
    if (stream) {
      const completed: CompletedSseEntry = {
        url: stream.url,
        method: stream.method,
        status: stream.status,
        body: stream.chunks.join(""),
        startTime: stream.startTime,
        endTime: Date.now(),
        totalChunks: stream.chunks.length,
        totalBytes: stream.totalBytes,
        duration: d.duration,
        truncated: stream.truncated
      }
      if (completedStreams.length >= COMPLETED_SSE_CAP) completedStreams.shift()
      completedStreams.push(completed)
      activeStreams.delete(d.url)
    }
  } catch {}
}) as EventListener)

document.addEventListener(CH.sseClose, ((e: CustomEvent) => {
  try {
    const d = e.detail as { url: string }
    if (d?.url) {
      const stream = activeStreams.get(d.url)
      if (stream) {
        const completed: CompletedSseEntry = {
          url: stream.url, method: stream.method, status: stream.status,
          body: stream.chunks.join(""), startTime: stream.startTime, endTime: Date.now(),
          totalChunks: stream.chunks.length, totalBytes: stream.totalBytes,
          duration: Date.now() - stream.startTime,
          truncated: stream.truncated
        }
        if (completedStreams.length >= COMPLETED_SSE_CAP) completedStreams.shift()
        completedStreams.push(completed)
        activeStreams.delete(d.url)
      }
    }
  } catch {}
}) as EventListener)

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
      sendResponse({ success: true, data: entries })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "clear_net_log") {
    netBuffer.clear()
    capturedHeaders.length = 0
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
      let headers = capturedHeaders.slice()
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
      let entries = completedStreams.slice()
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase()
        entries = entries.filter(e => e.url.toLowerCase().includes(pattern))
      }
      const limit = msg.limit || 50
      entries = entries.slice(-limit)
      sendResponse({ success: true, data: entries })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "get_sse_streams") {
    try {
      const streams: Array<{ url: string; method: string; status: number; chunkCount: number; totalBytes: number; startTime: number; lastChunkTime: number; duration: number; currentText: string }> = []
      for (const [, s] of activeStreams) {
        streams.push({
          url: s.url, method: s.method, status: s.status,
          chunkCount: s.chunks.length, totalBytes: s.totalBytes,
          startTime: s.startTime, lastChunkTime: s.lastChunkTime,
          duration: Date.now() - s.startTime,
          currentText: s.chunks.join("").slice(-2000)
        })
      }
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
      let found: { url: string; startTime: number; text: string; active: boolean; chunkCount: number; totalBytes: number } | undefined
      for (const [, s] of activeStreams) {
        if (hit(s.url) && (pinned === undefined || s.startTime === pinned)) {
          found = { url: s.url, startTime: s.startTime, text: s.chunks.join(""), active: true, chunkCount: s.chunks.length, totalBytes: s.totalBytes }
          break
        }
      }
      if (!found && (pinned !== undefined || after > 0)) {
        // The stream ended between polls: hand back its tail so the last chunk is not lost.
        const done = completedStreams.slice().reverse().find((s) =>
          hit(s.url) && (pinned !== undefined ? s.startTime === pinned : s.endTime >= after))
        if (done) found = { url: done.url, startTime: done.startTime, text: done.body, active: false, chunkCount: done.totalChunks, totalBytes: done.totalBytes }
      }
      if (!found) {
        sendResponse({ success: true, data: { active: false, text: "", chunkCount: 0 } })
      } else {
        const since = msg.since || 0
        sendResponse({ success: true, data: { active: found.active, url: found.url, stream: found.startTime, text: found.text.slice(since), offset: found.text.length, chunkCount: found.chunkCount, totalBytes: found.totalBytes } })
      }
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
})
