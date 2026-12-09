export const CAPTURED_BODY_CAP_BYTES = 1024 * 1024
export const NET_BUFFER_BUDGET_BYTES = 32 * 1024 * 1024
export const SSE_STREAM_CAP_BYTES = 2 * 1024 * 1024
export const ACTIVE_SSE_STREAM_CAP = 20

const BINARY_CONTENT_TYPE = /^(video|audio|image|font)\/|octet-stream|application\/(wasm|pdf|zip|gzip|x-protobuf|protobuf|grpc|vnd\.yt-ump)/

export function isBinaryContentType(contentType: string): boolean {
  return BINARY_CONTENT_TYPE.test(contentType.toLowerCase())
}

export type CappedBody = { body: string; truncated: boolean }

export async function readCappedText(stream: ReadableStream<Uint8Array> | null, capBytes = CAPTURED_BODY_CAP_BYTES): Promise<CappedBody> {
  if (!stream) return { body: "", truncated: false }
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8")
  let body = ""
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { body: body + decoder.decode(), truncated: false }
    const room = capBytes - bytes
    if (value.byteLength > room) {
      body += decoder.decode(value.subarray(0, room))
      reader.cancel().catch(() => {})
      return { body, truncated: true }
    }
    bytes += value.byteLength
    body += decoder.decode(value, { stream: true })
  }
}

export function capText(text: string, capBytes = CAPTURED_BODY_CAP_BYTES): CappedBody {
  if (text.length * 3 <= capBytes) return { body: text, truncated: false }
  const encoded = new TextEncoder().encode(text)
  if (encoded.byteLength <= capBytes) return { body: text, truncated: false }
  return { body: new TextDecoder("utf-8").decode(encoded.subarray(0, capBytes)), truncated: true }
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
    this.entries.push(entry)
    this.sizes.push(size)
    this.bytes += size
    while (this.entries.length > this.maxEntries || (this.bytes > this.maxBytes && this.entries.length > 1)) {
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
