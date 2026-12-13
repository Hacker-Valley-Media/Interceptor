import { expect, test } from "bun:test"
import { createBinaryCapture } from "../extension/src/inject-binary"
import { CAPTURE_CHUNK_BYTES, type CaptureConfig } from "../shared/net-capture"

const url = "https://media.test/item?private=omit"
const defaults = { domain: "media.test", filter: "/item", maxBytes: 2 * CAPTURE_CHUNK_BYTES, timeoutMs: 3000 }

function armed(options: Partial<CaptureConfig> = {}) {
  const capture = createBinaryCapture()
  const id = crypto.randomUUID()
  const config = { ...defaults, ...options }
  expect(capture.control({ op: "start", id, config })).toEqual({ state: "ready" })
  const read = (offset = 0) => capture.control({ op: "read", id, offset })
  async function next(offset = 0) {
    let reply = read(offset)
    while (reply.state === "waiting") {
      await Bun.sleep(1)
      reply = read(offset)
    }
    return reply
  }
  return { ...capture, id, read, next }
}

// Use a real Response and tee. Constructed responses have no final URL in Bun.
function response(bytes: Uint8Array<ArrayBuffer> | null, mime = "video/mp4", status = 200, final = url) {
  const res = new Response(bytes, { status, headers: { "content-type": mime } })
  Object.defineProperty(res, "url", { value: final })
  return res
}

function xhr(body: unknown, responseType: XMLHttpRequestResponseType, status = 200, responseURL = url) {
  return { response: body, responseType, responseURL, status } as XMLHttpRequest
}

// Control just the clone's stream so cancellation and late failures are observable.
function streamResponse(cancel?: () => void | Promise<void>) {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(c) { source = c }, cancel })
  const res = response(Uint8Array.of(42))
  res.clone = () => ({ body: stream } as Response)
  return { source, res, stream }
}

test("idle, nonmatching and already claimed responses never clone or read XHR data", async () => {
  const passive = createBinaryCapture()
  const c = armed({ mime: "video/*" })
  let accesses = 0
  const skip = (res: Response) => {
    res.clone = () => { accesses++; throw Error("unexpected clone") }
    return res
  }
  const bytes = Uint8Array.of(0, 255, 128, 1)
  const other = skip(response(bytes))
  const typed = xhr(bytes.buffer, "arraybuffer")
  Object.defineProperty(typed, "response", { get() { accesses++; return bytes.buffer } })
  passive.fetch(other)
  passive.xhr(typed, "video/mp4")
  c.xhr(typed, "application/octet-stream")
  c.fetch(skip(response(bytes, "video/mp4", 403)))
  c.fetch(skip(response(bytes, "video/mp4", 200, "")))
  c.fetch(skip(response(bytes, "video/mp4", 200, "https://redirect.test/item")))
  c.fetch(skip(response(bytes, "video/mp4", 200, "https://media.test/other")))
  c.fetch(skip(response(null, "video/mp4", 204)))
  const locked = skip(response(bytes))
  const lock = locked.body!.getReader()
  c.fetch(locked)
  lock.releaseLock()
  expect(c.read()).toEqual({ state: "waiting" })
  const selected = response(bytes, "VIDEO/MP4; name=private", 206)
  c.fetch(selected)
  c.fetch(other)
  c.xhr(typed, "video/mp4")
  expect(accesses).toBe(0)
  expect(new Uint8Array(await selected.arrayBuffer())).toEqual(bytes)
  expect(await c.next()).toEqual({ state: "chunk", offset: 0, base64: "AP+AAQ==" })
  expect(c.read(4)).toEqual({ state: "done", bytes: 4, mime: "video/mp4", status: 206, source: "fetch" })
  expect(c.control({ op: "start", id: crypto.randomUUID(), config: defaults }).state).toBe("ready")
  c.clear()
})

test("only successful binary responses qualify even without a MIME selector", async () => {
  const c = armed()
  const bytes = Uint8Array.of(9)
  for (const mime of ["image/svg+xml", "text/event-stream", "application/json", "text/html", "video/*", "video/invalid value"]) {
    c.fetch(response(bytes, mime))
    c.xhr(xhr(bytes.buffer, "arraybuffer"), mime)
  }
  for (const skip of [xhr("text", "text"), xhr(null, "blob"), xhr(bytes.buffer, "arraybuffer", 0),
    xhr(bytes.buffer, "arraybuffer", 500), xhr(bytes.buffer, "arraybuffer", 200, "https://other.test/item")]) {
    c.xhr(skip, "video/mp4")
  }
  expect(c.read()).toEqual({ state: "waiting" })
  c.fetch(response(new Uint8Array(0), "application/octet-stream"))
  expect(await c.next()).toEqual({ state: "done", bytes: 0, mime: "application/octet-stream", source: "fetch", status: 200 })
})

test("a nested response during metadata access cannot claim two bodies", async () => {
  const c = armed()
  const outer = response(Uint8Array.of(1))
  const inner = response(Uint8Array.of(2))
  let outerClones = 0
  outer.headers.get = () => {
    c.fetch(inner)
    return "video/mp4"
  }
  outer.clone = () => { outerClones++; throw Error("second clone") }
  c.fetch(outer)
  expect(outerClones).toBe(0)
  expect(await c.next()).toEqual({ state: "chunk", offset: 0, base64: "Ag==" })
  expect(c.read(1)).toEqual({ state: "done", bytes: 1, source: "fetch", status: 200, mime: "video/mp4" })
})

test("inaccessible XHR responses are skipped and a stop during clone creation cancels that branch", () => {
  const c = armed()
  const inaccessible = xhr(null, "blob")
  Object.defineProperty(inaccessible, "response", { get() { throw Error("private") } })
  c.xhr(inaccessible, "video/mp4")
  expect(c.read()).toEqual({ state: "waiting" })
  let cancelled = false
  const { res, stream } = streamResponse(() => { cancelled = true })
  res.clone = () => {
    c.clear()
    return { body: stream } as Response
  }
  c.fetch(res)
  expect(cancelled).toBe(true)
  expect(stream.locked).toBe(false)
  expect(c.read()).toEqual({ state: "error", error: "capture not active" })
})

test("drains tiny reads before polling, packs chunks, and requires EOF even at the exact limit", async () => {
  const n = CAPTURE_CHUNK_BYTES
  const c = armed({ maxBytes: n + 3 })
  const { res, source } = streamResponse()
  res.headers.set("content-length", "1")
  c.fetch(res)
  for (let i = 0; i < 4096; i++) source.enqueue(Uint8Array.of(i & 255))
  source.enqueue(new Uint8Array(n - 4096 + 2).fill(222))
  await Bun.sleep(0)
  const first = c.read()
  if (first.state !== "chunk") throw Error("expected a complete chunk at the first poll")
  const data = Buffer.from(first.base64, "base64")
  expect(data.length).toBe(n)
  expect(data.subarray(0, 4096)).toEqual(Buffer.from(Array.from({ length: 4096 }, (_, i) => i & 255)))
  expect(data.subarray(4096).every(b => b === 222)).toBe(true)
  expect(c.read()).toEqual({ state: "error", error: "invalid capture offset" })
  source.enqueue(Uint8Array.of(255))
  await Bun.sleep(0)
  expect(c.read(n)).toEqual({ state: "waiting" })
  source.close()
  expect(await c.next(n)).toEqual({ state: "chunk", offset: n, base64: "3t7/" })
  expect(c.read(n + 3)).toEqual({ state: "done", bytes: n + 3, mime: "video/mp4", status: 200, source: "fetch" })
})

test("no success after a late overrun or transport error, even after a chunk was consumed", async () => {
  for (const overrun of [true, false]) {
    const c = armed({ maxBytes: CAPTURE_CHUNK_BYTES })
    let cancelled = false
    const { res, source } = streamResponse(() => { cancelled = true })
    c.fetch(res)
    source.enqueue(new Uint8Array(CAPTURE_CHUNK_BYTES))
    expect((await c.next()).state).toBe("chunk")
    if (overrun) source.enqueue(Uint8Array.of(1))
    else source.error(Error("private data"))
    expect(await c.next(CAPTURE_CHUNK_BYTES)).toEqual({
      state: "error", error: overrun ? "capture exceeds maxBytes" : "capture read failed",
    })
    expect(cancelled).toBe(overrun)
    expect(await res.arrayBuffer()).toEqual(Uint8Array.of(42).buffer)
    expect(c.control({ op: "start", id: crypto.randomUUID(), config: defaults }).state).toBe("ready")
    c.clear()
  }
})

test("cancelling the real fetch clone at maxBytes leaves the original stream readable", async () => {
  const c = armed({ maxBytes: 2 })
  let source!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const original = new Response(new ReadableStream<Uint8Array>({
    start(controller) { source = controller },
    cancel() { cancelled = true },
  }), { headers: { "content-type": "video/mp4", "content-length": "1" } })
  Object.defineProperty(original, "url", { value: url })
  c.fetch(original)
  source.enqueue(Uint8Array.of(1, 2, 3))
  expect(await c.next()).toEqual({ state: "error", error: "capture exceeds maxBytes" })
  source.enqueue(Uint8Array.of(4, 5))
  source.close()
  expect(new Uint8Array(await original.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3, 4, 5))
  expect(cancelled).toBe(false)
})

test("XHR ArrayBuffer is copied at load and cannot be replaced by a later response", () => {
  const c = armed({ maxBytes: 3 })
  const bytes = Uint8Array.of(0, 255, 42)
  const request = xhr(bytes.buffer, "arraybuffer", 206)
  c.xhr(request, "APPLICATION/OCTET-STREAM; name=private")
  bytes.fill(0)
  Object.assign(request, { status: 500, response: null })
  c.fetch(response(bytes))
  expect(c.read()).toEqual({ state: "chunk", offset: 0, base64: "AP8q" })
  expect(c.read(3)).toEqual({ state: "done", bytes: 3, source: "xhr", status: 206, mime: "application/octet-stream" })
})

test("one large XHR snapshot splits into bounded, ordered chunks with the original digest", async () => {
  const n = 3 * CAPTURE_CHUNK_BYTES + 17
  const bytes = new Uint8Array(n)
  for (let i = 0; i < n; i++) bytes[i] = (i * 31 + (i >> 16)) & 255
  const expected = Bun.CryptoHasher.hash("sha256", bytes, "hex")
  for (const req of [xhr(bytes.buffer, "arraybuffer"), xhr(new Blob([bytes]), "blob")]) {
    const c = armed({ maxBytes: n })
    c.xhr(req, "application/pdf")
    const hash = new Bun.CryptoHasher("sha256")
    let offset = 0
    while (offset < n) {
      const reply = await c.next(offset)
      if (reply.state !== "chunk") throw Error("expected another XHR chunk")
      expect(reply.offset).toBe(offset)
      const chunk = Buffer.from(reply.base64, "base64")
      expect(chunk.length).toBe(Math.min(n - offset, CAPTURE_CHUNK_BYTES))
      hash.update(chunk)
      offset += chunk.length
    }
    expect(await c.next(offset)).toEqual({ state: "done", bytes: n, source: "xhr", status: 200, mime: "application/pdf" })
    expect(hash.digest("hex")).toBe(expected)
  }
})

test("XHR Blob survives XHR reuse and both snapshot types enforce maxBytes", async () => {
  const bytes = Uint8Array.of(255, 0, 1)
  const blob = new Blob([bytes])
  const request = xhr(blob, "blob")
  const c = armed({ maxBytes: 3 })
  c.xhr(request, "audio/ogg")
  Object.assign(request, { status: 404, response: null })
  expect(await c.next()).toEqual({ state: "chunk", offset: 0, base64: "/wAB" })
  expect(c.read(3)).toEqual({ state: "done", bytes: 3, source: "xhr", status: 200, mime: "audio/ogg" })
  for (const req of [xhr(blob, "blob"), xhr(bytes.buffer, "arraybuffer")]) {
    const small = armed({ maxBytes: 2 })
    small.xhr(req, "audio/ogg")
    expect(small.read()).toEqual({ state: "error", error: "capture exceeds maxBytes" })
  }
})

test("busy, malformed, stale and out-of-order requests cannot take over a pending capture", () => {
  const c = armed()
  const id = crypto.randomUUID()
  expect(c.control({ op: "start", id, config: defaults })).toEqual({ state: "error", error: "capture busy" })
  expect(c.control({ op: "stop", id }).state).toBe("error")
  expect(c.control({ op: "read", id, offset: 0 }).state).toBe("error")
  expect(c.read(1).state).toBe("error")
  expect(c.control(null as never)).toEqual({ state: "error", error: "invalid capture request" })
  expect(c.read()).toEqual({ state: "waiting" })
  c.clear()
  expect(c.read()).toEqual({ state: "error", error: "capture not active" })
})

test("stop and clear cancel only the clone, never wait for tee cancellation, and isolate retries", async () => {
  for (const stop of [true, false]) {
    let cancelled = false
    const { res, stream } = streamResponse(() => { cancelled = true; return new Promise<void>(() => {}) })
    const c = armed()
    c.fetch(res)
    if (stop) expect(c.control({ op: "stop", id: c.id })).toEqual({ state: "stopped" })
    else c.clear()
    expect(cancelled).toBe(true)
    const id = crypto.randomUUID()
    expect(c.control({ op: "start", id, config: defaults })).toEqual({ state: "ready" })
    await Bun.sleep(0)
    expect(stream.locked).toBe(false)
    expect(c.control({ op: "stop", id: c.id }).state).toBe("error")
    expect(c.control({ op: "read", id, offset: 0 })).toEqual({ state: "waiting" })
    c.clear()
  }
})

test("absolute expiry cancels a pending reader without another poll and permits retry", async () => {
  let cancelled = false
  const { res, source } = streamResponse(() => { cancelled = true })
  const c = armed({ timeoutMs: 20 })
  c.fetch(res)
  source.enqueue(Uint8Array.of(0))
  await Bun.sleep(45)
  expect(cancelled).toBe(true)
  expect(c.read()).toEqual({ state: "error", error: "capture timed out" })
  expect(c.control({ op: "start", id: crypto.randomUUID(), config: defaults }).state).toBe("ready")
  c.clear()
})

test("exceptions in capture do not reach the page or include its data in errors", () => {
  const c = armed()
  const res = response(Uint8Array.of(1))
  res.clone = () => { throw Error("private data") }
  c.fetch(res)
  expect(c.read()).toEqual({ state: "error", error: "capture read failed" })
})
