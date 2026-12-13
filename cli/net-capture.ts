import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, unlinkSync, writeSync,
  type BigIntStats,
} from "node:fs"
import { basename, dirname, isAbsolute, join, sep } from "node:path"
import { isBinaryContentType } from "../shared/net-content-type"
import {
  CAPTURE_CHUNK_BYTES, CAPTURE_DEFAULT_BYTES, CAPTURE_DEFAULT_MS, matchesCaptureMime, validateCaptureConfig,
  type CaptureConfig, type CaptureReply, type CaptureRequest,
} from "../shared/net-capture"

export type CaptureOptions = { out: string; config: CaptureConfig }
type Send = (request: CaptureRequest) => Promise<CaptureReply>

function checkPath(out: string | undefined): asserts out is string {
  if (!out || !isAbsolute(out) || out.endsWith(sep) || out.endsWith("/") ||
      /[\x00-\x1f\x7f]/.test(out) || [".", ".."].includes(basename(out))) {
    throw new Error("net capture requires --out <absolute path to a new file>")
  }
}

export function parseCaptureArgs(args: string[]): CaptureOptions {
  const flags = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1]
    if (!["--out", "--filter", "--domain", "--mime", "--max-bytes", "--timeout"].includes(key)) {
      throw new Error("Unexpected net capture argument. See interceptor help net capture.")
    }
    if (flags.has(key)) throw new Error(`Duplicate ${key}`)
    if (!value || value.startsWith("--")) throw new Error(`${key} requires a value`)
    flags.set(key, value)
  }
  const out = flags.get("--out")
  checkPath(out)
  function integer(flag: string, fallback: number) {
    const value = flags.get(flag)
    if (value === undefined) return fallback
    if (!/^\d+$/.test(value)) throw new Error(`${flag} requires a positive integer`)
    return Number(value)
  }
  const config = validateCaptureConfig({
    filter: flags.get("--filter"), domain: flags.get("--domain"), mime: flags.get("--mime"),
    maxBytes: integer("--max-bytes", CAPTURE_DEFAULT_BYTES),
    timeoutMs: integer("--timeout", CAPTURE_DEFAULT_MS),
  })
  if (config.mime && !isBinaryContentType(config.mime) &&
      !["application/*", "model/*", "binary/*"].includes(config.mime)) {
    throw new Error("Capture requires a binary MIME type. For text responses use net log.")
  }
  return { out, config }
}

// The page can supply arbitrary strings. Only echo known reader errors.
const readerErrors = new Set([
  "capture busy", "capture exceeds maxBytes", "capture timed out", "capture not active",
  "capture read failed", "invalid capture offset", "invalid capture request",
])

function checkReply(reply: CaptureReply, ...fields: string[]) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply) || !Object.hasOwn(reply, "state")) {
    throw new Error("Invalid capture reply")
  }
  if (reply.state === "error") {
    throw new Error(readerErrors.has(reply.error) ? reply.error : "Capture failed in the page")
  }
  if (Object.keys(reply).length !== fields.length + 1 || fields.some(key => !Object.hasOwn(reply, key))) {
    throw new Error("Invalid capture reply fields")
  }
}

function decodeChunk(base64: string): Buffer {
  if (typeof base64 !== "string" || !base64.length || base64.length > 4 * Math.ceil(CAPTURE_CHUNK_BYTES / 3)) {
    throw new Error("Invalid capture chunk size")
  }
  // Buffer.from alone accepts truncated, noncanonical or junk-containing input.
  const chunk = Buffer.from(base64, "base64")
  if (chunk.length > CAPTURE_CHUNK_BYTES || chunk.toString("base64") !== base64) {
    throw new Error("Invalid capture chunk encoding or size")
  }
  return chunk
}

const timeoutMessage = "Capture timed out. Check the final URL, binary Content-Type and 2xx status, or allow more time for transfer."

function checkDeadline(deadline: number, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Capture cancelled")
  if (performance.now() >= deadline) throw new Error(timeoutMessage)
}

// Race only the transport. A late reply cannot resume the writer after cleanup.
async function exchange(send: Send, request: CaptureRequest, deadline: number, signal?: AbortSignal) {
  checkDeadline(deadline, signal)
  const interrupted = Promise.withResolvers<never>()
  const cancel = () => interrupted.reject(new Error("Capture cancelled"))
  const timer = setTimeout(() => interrupted.reject(new Error(timeoutMessage)), Math.ceil(deadline - performance.now()))
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const reply = await Promise.race([send(request), interrupted.promise])
    checkDeadline(deadline, signal)
    return reply
  } finally {
    signal?.removeEventListener("abort", cancel)
    clearTimeout(timer)
  }
}

async function writeCapture(
  fd: number, config: CaptureConfig, deadline: number, read: (offset: number) => Promise<CaptureReply>,
) {
  const hash = createHash("sha256")
  let bytes = 0
  let delay = 40
  for (;;) {
    const reply = await read(bytes)
    if (reply?.state === "waiting") {
      checkReply(reply)
      // Bun truncates fractional milliseconds. A zero delay can spin through
      // dozens of extra requests in the last fraction of a millisecond.
      await Bun.sleep(Math.min(delay, Math.max(1, Math.ceil(deadline - performance.now()))))
      delay = Math.min(delay * 2, 250)
      continue
    }
    if (reply?.state === "chunk") {
      delay = 40
      checkReply(reply, "offset", "base64")
      if (reply.offset !== bytes) throw new Error("Unexpected capture chunk offset")
      const chunk = decodeChunk(reply.base64)
      if (bytes + chunk.length > config.maxBytes) throw new Error("Capture exceeds --max-bytes")
      let written = 0
      while (written < chunk.length) {
        const n = writeSync(fd, chunk, written, chunk.length - written)
        if (!n) throw new Error("Short capture file write")
        written += n
      }
      hash.update(chunk)
      bytes += chunk.length
      continue
    }

    checkReply(reply, "bytes", "source", "mime", "status")
    if (reply.state !== "done" || reply.bytes !== bytes) throw new Error("Invalid capture completion or byte count")
    const { source, mime, status } = reply
    if ((source !== "fetch" && source !== "xhr") || !Number.isInteger(status) || status < 200 || status >= 300 ||
        !matchesCaptureMime(config.mime, mime) || !isBinaryContentType(mime)) {
      throw new Error("Invalid capture response metadata")
    }
    return { bytes, sha256: hash.digest("hex"), source, mime, status }
  }
}

export async function runCapture(
  { out, config }: CaptureOptions, send: Send, signal: AbortSignal, ready: () => void,
) {
  checkPath(out)
  config = validateCaptureConfig(config)
  const deadline = performance.now() + config.timeoutMs
  checkDeadline(deadline, signal)
  const parent = realpathSync(dirname(out))
  const destination = join(parent, basename(out))
  // lstat catches dangling symlinks too. Only link below decides the race.
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error("--out already exists")
  const id = randomUUID()
  const temp = join(parent, `.interceptor-${randomUUID()}.part`)
  const fd = openSync(temp, "wx", 0o600)
  let file: BigIntStats | undefined
  let attempted = false
  try {
    let result
    try {
      file = fstatSync(fd, { bigint: true })
      if (!file.isFile() || (file.mode & 0o077n)) throw new Error("Cannot create a private capture file")
      // Probe while the file is empty. exFAT has no hard links and can
      // change the file ID on first write, which prevents safe cleanup.
      const probe = temp + ".check"
      try {
        linkSync(temp, probe)
      } catch {
        throw new Error("Cannot publish a capture here. Choose a private directory with hard-link support.")
      }
      unlinkSync(probe)
      attempted = true
      const start = await exchange(send, { op: "start", id, config }, deadline, signal)
      checkReply(start)
      if (start.state !== "ready") throw new Error("Expected capture ready")
      ready()
      result = await writeCapture(fd, config, deadline, offset =>
        exchange(send, { op: "read", id, offset }, deadline, signal))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    const entry = lstatSync(temp, { bigint: true })
    if (!entry.isFile() || entry.size !== BigInt(result.bytes) || entry.ino !== file.ino || entry.dev !== file.dev ||
        entry.mode !== file.mode || entry.nlink !== 1n || realpathSync(dirname(out)) !== parent) {
      throw new Error("Capture file changed during transfer")
    }
    checkDeadline(deadline, signal)
    // A hard link creates the final name atomically and never replaces any
    // existing entry, even a symlink installed after the initial check.
    linkSync(temp, destination)
    return { out, ...result }
  } finally {
    try {
      // Leave a replacement entry alone, including a dangling symlink.
      const entry = lstatSync(temp, { bigint: true, throwIfNoEntry: false })
      if (entry && file && entry.ino === file.ino && entry.dev === file.dev) unlinkSync(temp)
    } finally {
      // Attempt stop even if start was never acknowledged or the signal fired.
      if (attempted) await exchange(send, { op: "stop", id }, performance.now() + 500).catch(() => {})
    }
  }
}
