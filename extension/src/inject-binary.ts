import {
  CAPTURE_CHUNK_BYTES, matchesCapture, validateCaptureRequest,
  type CaptureConfig, type CaptureReply, type CaptureRequest,
} from "../../shared/net-capture"
import { isBinaryContentType, mediaType } from "../../shared/net-content-type"

// Take these at document_start, before the page can install fake timers.
const { setTimeout: schedule, clearTimeout: unschedule, btoa: encode } = globalThis
const { now } = Date
const { fromCharCode } = String

type Capture = {
  id: string
  config: CaptureConfig
  deadline: number
  timer?: ReturnType<typeof schedule>
  match?: { source: "fetch" | "xhr"; mime: string; status: number }
  reader?: ReadableStreamDefaultReader<Uint8Array>
  chunks: Uint8Array[]
  bytes: number
  offset: number
  eof: boolean
}

function base64(bytes: Uint8Array): string {
  let binary = ""
  // Stay below argument limits, including on browsers without Uint8Array.toBase64.
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += Reflect.apply(fromCharCode, null, bytes.subarray(i, i + 8192))
  }
  return encode(binary)
}

export function createBinaryCapture() {
  let active: Capture | undefined
  let failure: { id: string; error: string } | undefined

  function release(c: Capture, error?: string) {
    if (active !== c) return
    active = undefined
    failure = error ? { id: c.id, error } : undefined
    unschedule(c.timer)
    c.chunks.length = 0
    // Only cancel our branch. This promise can wait for the page's branch.
    try { void c.reader?.cancel().catch(() => {}) } catch {}
  }

  function current() {
    // Timers can be delayed in a background tab. Reads never extend the deadline.
    if (active && now() >= active.deadline) release(active, "capture timed out")
    return active
  }

  // Copy even small views, which can pin a much larger backing store. Only the
  // last chunk can be partial, so at most ceil(maxBytes / chunk size) are held.
  function append(c: Capture, bytes: Uint8Array) {
    if (bytes.byteLength > c.config.maxBytes - c.bytes) {
      release(c, "capture exceeds maxBytes")
      return
    }
    for (let i = 0; i < bytes.byteLength;) {
      const pos = c.bytes % CAPTURE_CHUNK_BYTES
      if (!pos) c.chunks.push(new Uint8Array(Math.min(CAPTURE_CHUNK_BYTES, c.config.maxBytes - c.bytes)))
      const take = Math.min(CAPTURE_CHUNK_BYTES - pos, bytes.byteLength - i)
      c.chunks[c.chunks.length - 1].set(bytes.subarray(i, i + take), pos)
      c.bytes += take
      i += take
    }
  }

  // Drain independently of CLI polling so a fast page does not queue data on
  // the capture side of the tee. A late read must never feed a newer capture.
  async function drain(c: Capture, stream: ReadableStream<Uint8Array>) {
    try {
      const reader = stream.getReader()
      c.reader = reader
      if (active !== c) {
        // The page may have stopped capture while creating the clone.
        void reader.cancel().catch(() => {})
        return
      }
      while (current() === c) {
        const part = await reader.read()
        if (current() !== c) return
        if (part.done) {
          c.eof = true
          return
        }
        append(c, part.value)
      }
    } catch {
      release(c, "capture read failed")
    } finally {
      try { c.reader?.releaseLock() } catch {}
      c.reader = undefined
    }
  }

  function eligible(c: Capture, status: number, url: string, mime: string) {
    return Number.isInteger(status) && status >= 200 && status < 300 &&
      isBinaryContentType(mime) && matchesCapture(c.config, url, mime)
  }

  function claim(c: Capture, match: NonNullable<Capture["match"]>, read: () => void) {
    // A page getter can synchronously deliver another response while we check
    // eligibility. Only the first to claim this capture may clone or copy.
    if (current() !== c || c.match) return
    c.match = match
    try { read() } catch { release(c, "capture read failed") }
  }

  function fetch(response: Response) {
    const c = current()
    if (!c || c.match) return
    try {
      const { status, url } = response
      const mime = mediaType(response.headers.get("content-type") || "")
      if (!eligible(c, status, url, mime) || response.bodyUsed || !response.body || response.body.locked) return
      claim(c, { source: "fetch", mime, status }, () => {
        const stream = response.clone().body
        if (stream) void drain(c, stream)
        else release(c, "capture read failed")
      })
    } catch { /* Inaccessible metadata cannot identify a match. */ }
  }

  function xhr(xhr: XMLHttpRequest, contentType?: string) {
    const c = current()
    if (!c || c.match) return
    try {
      const { status, responseURL, responseType } = xhr
      const mime = mediaType(contentType ?? xhr.getResponseHeader("content-type") ?? "")
      if (!eligible(c, status, responseURL, mime) || (responseType !== "arraybuffer" && responseType !== "blob")) return
      // Snapshot at DONE. The page can reuse the XHR or transfer its
      // ArrayBuffer immediately afterwards. Blob contents are immutable.
      const body: unknown = xhr.response
      if (responseType === "arraybuffer" && body instanceof ArrayBuffer) {
        claim(c, { source: "xhr", mime, status }, () => {
          append(c, new Uint8Array(body))
          c.eof = true
        })
      } else if (responseType === "blob" && body instanceof Blob) {
        claim(c, { source: "xhr", mime, status }, () => {
          if (body.size > c.config.maxBytes) release(c, "capture exceeds maxBytes")
          else void drain(c, body.stream())
        })
      }
    } catch { /* Skip inaccessible XHR responses. */ }
  }

  function control(request: CaptureRequest): CaptureReply {
    try { request = validateCaptureRequest(request) }
    catch { return { state: "error", error: "invalid capture request" } }
    const c = current()
    if (request.op === "start") {
      if (c) return { state: "error", error: "capture busy" }
      const { id, config } = request
      const next: Capture = { id, config, deadline: now() + config.timeoutMs, bytes: 0, offset: 0, chunks: [], eof: false }
      next.timer = schedule(() => release(next, "capture timed out"), config.timeoutMs)
      failure = undefined
      active = next
      return { state: "ready" }
    }
    if (!c || c.id !== request.id) {
      return { state: "error", error: failure?.id === request.id ? failure.error : "capture not active" }
    }
    if (request.op === "stop") {
      release(c)
      return { state: "stopped" }
    }
    if (request.offset !== c.offset) return { state: "error", error: "invalid capture offset" }
    const pending = c.bytes - c.offset
    if (pending >= CAPTURE_CHUNK_BYTES || (c.eof && pending > 0)) {
      try {
        const chunk = c.chunks.shift()!.subarray(0, pending)
        const data = base64(chunk)
        c.offset += chunk.byteLength
        return { state: "chunk", offset: request.offset, base64: data }
      } catch {
        release(c, "capture read failed")
        return { state: "error", error: "capture read failed" }
      }
    }
    if (!c.match || !c.eof) return { state: "waiting" }
    release(c)
    return { state: "done", bytes: c.bytes, ...c.match }
  }

  function clear() {
    if (active) release(active)
    failure = undefined
  }

  return { control, fetch, xhr, clear }
}
