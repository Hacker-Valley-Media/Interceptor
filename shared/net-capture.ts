// Shared by the CLI, extension and page. Filesystem paths stay in the CLI.
export const CAPTURE_CHUNK_BYTES = 256 * 1024
export const CAPTURE_MAX_BYTES = 128 * 1024 * 1024
export const CAPTURE_DEFAULT_BYTES = 64 * 1024 * 1024
export const CAPTURE_MAX_MS = 120_000
export const CAPTURE_DEFAULT_MS = 30_000

export type CaptureConfig = {
  filter?: string
  domain?: string
  mime?: string
  maxBytes: number
  timeoutMs: number
}

export type CaptureRequest =
  | { op: "start"; id: string; config: CaptureConfig }
  | { op: "read"; id: string; offset: number }
  | { op: "stop"; id: string }

export type CaptureReply =
  | { state: "ready" | "waiting" | "stopped" }
  | { state: "error"; error: string }
  | { state: "chunk"; offset: number; base64: string }
  | { state: "done"; bytes: number; source: "fetch" | "xhr"; mime: string; status: number }

const NativeURL = URL
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MIME_SELECTOR = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/(?:[a-z0-9][a-z0-9!#$&^_.+-]{0,126}|\*)$/i

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a capture object")
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) throw new Error("Expected a plain capture object")
  return value as Record<string, unknown>
}

function checkFields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Unexpected capture field")
}

function hostname(value: unknown): string {
  const invalid = new Error("--domain requires an exact hostname without a scheme, port or path")
  // URL normalizes IDNs and IPv6, but would silently discard e.g. a default port.
  if (typeof value !== "string" || /[\s\x00-\x1f\x7f\/\\@?#%*]/.test(value)
    || (value.includes(":") && !value.endsWith("]"))) throw invalid
  let host: string
  try {
    host = new NativeURL(`https://${value}`).hostname
  } catch {
    throw invalid
  }
  if (host.startsWith("[")) return host
  // Do not silently turn a numeric shorthand like 127.1 into a different host.
  if (/^[0-9.]+$/.test(host) && host !== value) throw invalid
  const name = host.replace(/\.$/, "")
  if (name.length > 253 || name.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw invalid
  }
  return host
}

export function validateCaptureConfig(value: unknown): CaptureConfig {
  const input = record(value)
  checkFields(input, ["filter", "domain", "mime", "maxBytes", "timeoutMs"])
  const { filter, domain, mime, maxBytes, timeoutMs } = input
  if (filter === undefined && domain === undefined && mime === undefined) {
    throw new Error("net capture requires at least one of --filter, --domain or --mime")
  }
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > CAPTURE_MAX_BYTES) {
    throw new Error(`--max-bytes requires an integer from 1 to ${CAPTURE_MAX_BYTES}`)
  }
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CAPTURE_MAX_MS) {
    throw new Error(`--timeout requires an integer from 1 to ${CAPTURE_MAX_MS} milliseconds`)
  }
  const config: CaptureConfig = { maxBytes, timeoutMs }
  if (filter !== undefined) {
    if (typeof filter !== "string" || filter.length > 4096 || !filter.trim() || /[\x00-\x1f\x7f]/.test(filter)) {
      throw new Error("--filter requires a nonempty literal URL substring of at most 4096 characters")
    }
    if (/[^\x21-\x7e]|#/.test(filter)) {
      throw new Error("--filter uses the encoded response URL. Encode spaces and Unicode and omit the fragment.")
    }
    config.filter = filter
  }
  if (domain !== undefined) config.domain = hostname(domain)
  if (mime !== undefined) {
    if (typeof mime !== "string" || !MIME_SELECTOR.test(mime)) throw new Error("--mime requires type/subtype or type/*")
    config.mime = mime.toLowerCase()
  }
  return config
}

export function validateCaptureRequest(value: unknown): CaptureRequest {
  const input = record(value)
  const { op, id } = input
  if (typeof id !== "string" || !UUID_V4.test(id)) throw new Error("Invalid capture UUID")
  switch (op) {
    case "start":
      checkFields(input, ["op", "id", "config"])
      return { op, id, config: validateCaptureConfig(input.config) }
    case "read": {
      checkFields(input, ["op", "id", "offset"])
      const { offset } = input
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > CAPTURE_MAX_BYTES) {
        throw new Error("Invalid capture read offset")
      }
      return { op, id, offset }
    }
    case "stop":
      checkFields(input, ["op", "id"])
      return { op, id }
    default:
      throw new Error("Invalid capture operation")
  }
}

// The page and the CLI both require a concrete MIME essence, even when the
// selector is absent. Only a response header can carry additional parameters.
export function matchesCaptureMime(selector: string | undefined, essence: string): boolean {
  if (typeof essence !== "string" || !MIME_SELECTOR.test(essence) || essence.endsWith("/*")) return false
  if (selector === undefined) return true
  const actual = essence.toLowerCase()
  return selector.endsWith("/*") ? actual.startsWith(selector.slice(0, -1)) : actual === selector
}

// Call with the validated selectors and final response URL. The reader checks
// response status and binary eligibility separately before reading any bytes.
export function matchesCapture(config: CaptureConfig, url: string, mime: string): boolean {
  // Reject malformed authorities and controls before URL can repair them.
  if (!/^https?:\/\/[^/?#\\]+(?:[/?#]|$)/i.test(url) || /[\x00-\x20\x7f]/.test(url)) return false
  let final: URL
  try {
    final = new NativeURL(url)
  } catch {
    return false
  }
  if (config.filter !== undefined && !url.includes(config.filter)) return false
  if (config.domain !== undefined && final.hostname !== config.domain) return false
  return matchesCaptureMime(config.mime, mime.split(";", 1)[0].trim())
}
