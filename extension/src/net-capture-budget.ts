import { NET_LOG_SINGLE_ENTRY_MAX_BYTES } from "./net-log-budget"

// Small fallback for unrecognized application data. Text can fill the entire
// single-entry allowance. The reply budget also counts JSON escaping and headers.
export const CAPTURED_BODY_CAP_BYTES = 1024 * 1024
export const NET_BUFFER_BUDGET_BYTES = 32 * 1024 * 1024
export const SSE_STREAM_CAP_BYTES = 2 * 1024 * 1024
export const ACTIVE_SSE_STREAM_CAP = 20

export { mediaType, isTextContentType, isBinaryContentType } from "../../shared/net-content-type"

export type CappedBody = { body: string; truncated: boolean }
export const omittedBody = (): CappedBody => ({ body: "", truncated: true })

// All clone readers in this frame share one in-flight allowance. A page
// starting many large downloads cannot multiply the per-response limit.
// Use the original clock even if a page later installs fake timers.
const { setTimeout: scheduleExpiry, clearTimeout: cancelExpiry } = globalThis
let pendingBytes = 0
let readers = 0
export function canReadBody(): boolean {
  return readers < 64 && pendingBytes < NET_LOG_SINGLE_ENTRY_MAX_BYTES
}

// Some servers label JSON and React Flight rows as octet streams. A MIME
// parameter or a printable string alone is not evidence of either format.
const PROBE_BYTES = 64
function structuredPrefix(text: string): boolean {
  const start = text.slice(0, PROBE_BYTES).trimStart()
  return /^\{\s*["}]/.test(start) ||
    /^\[\s*(?:\]|["[{\d-]|true|false|null)/.test(start) ||
    /^[\da-f]{1,8}:(?:I\[|["[{])/.test(start) || /^:H[a-zA-Z]\[/.test(start)
}

export function probeOctets(bytes: Uint8Array): boolean {
  return structuredPrefix(new TextDecoder().decode(bytes.subarray(0, PROBE_BYTES)))
}

export function isStructuredText(text: string): boolean {
  if (!structuredPrefix(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(text)) return false
  const first = text.trimStart()[0]
  if (first === "{") return text.trimEnd().endsWith("}")
  if (first === "[") return text.trimEnd().endsWith("]")
  return true
}

export async function readCappedText(stream: ReadableStream<Uint8Array> | null, {
  capBytes = NET_LOG_SINGLE_ENTRY_MAX_BYTES, idleMs = 15000, structuredOnly = false
}: { capBytes?: number; idleMs?: number; structuredOnly?: boolean } = {}): Promise<CappedBody> {
  if (!stream) return { body: "", truncated: false }
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  // A UTF-8 BOM can span chunks. Probe the raw prefix with one decoder.
  const prefix = structuredOnly ? new Uint8Array(PROBE_BYTES) : null
  let body = ""
  let bytes = 0
  // A connection can remain open after consuming the entire allowance.
  // Cancelling just this reader settles its pending read immediately. The
  // tee's cancellation promise can wait for the page, so never await it.
  let expired = false
  const expire = () => {
    expired = true
    void reader.cancel().catch(() => {})
  }
  let timer = scheduleExpiry(expire, idleMs)
  readers++
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (expired) return structuredOnly ? omittedBody() : { body, truncated: true }
      if (done) {
        body += decoder.decode()
        return structuredOnly && !isStructuredText(body) ? omittedBody() : { body, truncated: false }
      }
      if (!value.byteLength) continue
      cancelExpiry(timer)
      timer = scheduleExpiry(expire, idleMs)
      const room = Math.min(capBytes - bytes, NET_LOG_SINGLE_ENTRY_MAX_BYTES - pendingBytes)
      if (prefix && bytes < PROBE_BYTES) {
        prefix.set(value.subarray(0, PROBE_BYTES - bytes), bytes)
        if (bytes + value.byteLength >= PROBE_BYTES && !probeOctets(prefix)) {
          void reader.cancel().catch(() => {})
          return omittedBody()
        }
      }
      if (value.byteLength > room) {
        // Do not flush a partial code point or wait for the page's tee branch.
        if (!structuredOnly) body += decoder.decode(value.subarray(0, room), { stream: true })
        void reader.cancel().catch(() => {})
        return structuredOnly ? omittedBody() : { body, truncated: true }
      }
      bytes += value.byteLength
      pendingBytes += value.byteLength
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    cancelExpiry(timer)
    readers--
    pendingBytes -= bytes
    reader.releaseLock()
  }
}

export function capText(text: string, capBytes = NET_LOG_SINGLE_ENTRY_MAX_BYTES): CappedBody {
  if (text.length * 3 <= capBytes || (text.length <= capBytes && !/[^\x00-\x7f]/.test(text))) return { body: text, truncated: false }
  // encodeInto stops at a code point boundary. Decode a fresh copy so a
  // substring cannot keep the uncapped response's backing store alive.
  const bytes = new Uint8Array(capBytes)
  const { read, written } = new TextEncoder().encodeInto(text, bytes)
  if (read === text.length) return { body: text, truncated: false }
  return { body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, written)), truncated: true }
}

export function stringBytes(value: unknown): number {
  return typeof value === "string" ? value.length * 2 : 0
}

export class BoundedLog<T> {
  private readonly entries: T[] = []
  private readonly sizes: number[] = []
  private bytes = 0

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly sizeOf: (entry: T) => number
  ) {}

  push(entry: T): void {
    const size = this.sizeOf(entry)
    if (size > this.maxBytes || !Number.isFinite(size)) return
    this.entries.push(entry)
    this.sizes.push(size)
    this.bytes += size
    while (this.entries.length > this.maxEntries || this.bytes > this.maxBytes) {
      this.entries.shift()
      this.bytes -= this.sizes.shift() ?? 0
    }
  }

  snapshot(): T[] {
    return this.entries.slice()
  }

  clear(): void {
    this.entries.length = 0
    this.sizes.length = 0
    this.bytes = 0
  }

  get length(): number {
    return this.entries.length
  }

  get byteSize(): number {
    return this.bytes
  }
}

// A byte ring avoids a growing array of tiny SSE strings and repeated copies
// of a full window. CLI cursors count UTF-16 units so they can slice JS text.
export class StreamWindow {
  private buffer = new Uint8Array(0)
  private position = 0
  totalBytes = 0
  offset = 0

  constructor(private readonly capacity: number) {}

  append(text: string): void {
    this.offset += text.length
    const encoder = new TextEncoder()
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + 65536)
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
      const bytes = encoder.encode(text.slice(start, end))
      start = end
      const needed = Math.min(this.capacity, this.totalBytes + bytes.length)
      if (needed > this.buffer.length) {
        const grown = new Uint8Array(Math.min(this.capacity, Math.max(4096, needed, 2 * this.buffer.length)))
        grown.set(this.buffer)
        this.buffer = grown
      }
      const take = bytes.subarray(Math.max(0, bytes.length - this.capacity))
      const first = Math.min(take.length, this.capacity - this.position)
      this.buffer.set(take.subarray(0, first), this.position)
      if (take.length > first) this.buffer.set(take.subarray(first))
      this.position = (this.position + take.length) % this.capacity
      this.totalBytes += bytes.length
    }
  }

  text(): string {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
    if (this.totalBytes < this.capacity) return decoder.decode(this.buffer.subarray(0, this.position))
    const bytes = new Uint8Array(this.capacity)
    bytes.set(this.buffer.subarray(this.position))
    bytes.set(this.buffer.subarray(0, this.position), this.capacity - this.position)
    let start = 0
    while ((bytes[start] & 0xc0) === 0x80) start++
    return decoder.decode(bytes.subarray(start))
  }
}
