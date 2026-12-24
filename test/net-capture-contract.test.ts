import { describe, expect, test } from "bun:test"
import {
  CAPTURE_CHUNK_BYTES, CAPTURE_DEFAULT_BYTES, CAPTURE_DEFAULT_MS, CAPTURE_MAX_BYTES, CAPTURE_MAX_MS,
  matchesCapture, matchesCaptureMime, validateCaptureConfig, validateCaptureRequest,
} from "../shared/net-capture"

const limits = { maxBytes: CAPTURE_DEFAULT_BYTES, timeoutMs: CAPTURE_DEFAULT_MS }
const id = crypto.randomUUID()
const config = { ...limits, filter: "/Song", domain: "media.example", mime: "audio/*" }

describe("net capture config", () => {
  test("both endpoints use the same byte and time limits", () => {
    expect(CAPTURE_CHUNK_BYTES).toBe(262144)
    expect(CAPTURE_DEFAULT_BYTES).toBe(67108864)
    expect(CAPTURE_MAX_BYTES).toBe(134217728)
    expect(CAPTURE_DEFAULT_MS).toBe(30000)
    expect(CAPTURE_MAX_MS).toBe(120000)
    for (const pair of [{ maxBytes: 1, timeoutMs: 1 }, { maxBytes: CAPTURE_MAX_BYTES, timeoutMs: CAPTURE_MAX_MS }]) {
      const input = { ...pair, filter: "/file" }
      expect(validateCaptureConfig(input)).toEqual(input)
    }
  })

  test("numeric limits are mandatory positive integers and cannot be coerced", () => {
    for (const bad of [0, -1, 1.5, Infinity, NaN, "1", true, null, undefined]) {
      expect(() => validateCaptureConfig({ ...config, maxBytes: bad })).toThrow("--max-bytes")
      expect(() => validateCaptureConfig({ ...config, timeoutMs: bad })).toThrow("--timeout")
    }
    expect(() => validateCaptureConfig({ ...config, maxBytes: CAPTURE_MAX_BYTES + 1 })).toThrow("--max-bytes")
    expect(() => validateCaptureConfig({ ...config, timeoutMs: CAPTURE_MAX_MS + 1 })).toThrow("--timeout")
  })

  test("requires a selector and rejects every invalid selector even alongside valid ones", () => {
    expect(() => validateCaptureConfig(limits)).toThrow("at least one")
    for (const key of ["filter", "domain", "mime"]) {
      for (const bad of [null, false, 1, {}, [], "", " ", "a\nb", "\0"]) {
        expect(() => validateCaptureConfig({ ...config, [key]: bad })).toThrow(`--${key}`)
      }
    }
  })

  test("preserves the literal filter and bounds it before crossing the document channel", () => {
    for (const raw of ["my file.mp4", "café", "/seg#part"]) {
      expect(() => validateCaptureConfig({ ...limits, filter: raw })).toThrow("encoded response URL")
    }
    const filter = "A?+.".repeat(1024)
    expect(validateCaptureConfig({ ...limits, filter, mime: undefined })).toStrictEqual({ ...limits, filter })
    expect(() => validateCaptureConfig({ ...config, filter: filter + "x" })).toThrow("4096")
  })

  test("only accepts a hostname, without credentials, wildcards, ports or URL syntax", () => {
    for (const domain of [
      "https://media.example", "user@media.example", "media.example:443", "media.example:", "[::1]:80",
      "media.example/", "media.example\\other", "media.example?q", "media.example#frag", "media%2eexample",
      "*.example", ".example", "two..dots", "bad host", "-bad.example", "bad-.example", "127.1",
      "a".repeat(64) + ".example", "abc.".repeat(64) + "test",
    ]) {
      expect(() => validateCaptureConfig({ ...config, domain })).toThrow("--domain")
    }
  })

  test("only accepts a MIME essence or a whole subtype wildcard", () => {
    for (const mime of [
      "audio", "/ogg", "audio/", "*/*", "*/ogg", "audio/*+ogg", "audio/og*", "audio/**", "audio/ogg/more",
      "audio/ogg; codecs=opus", "audio/ogg,video/mp4", "audio/ ogg", "audio/ogg ", "audio/" + "a".repeat(128),
    ]) {
      expect(() => validateCaptureConfig({ ...config, mime })).toThrow("--mime")
    }
  })
})

describe("net capture request", () => {
  test("rebuilds sanitized, repeatable requests without mutating the input", () => {
    const raw = Object.freeze({ ...config, domain: "Media.EXAMPLE", mime: "Audio/*" })
    const start = validateCaptureRequest({ op: "start", id, config: raw })
    expect(start).toStrictEqual({ op: "start", id, config })
    expect(validateCaptureRequest(JSON.parse(JSON.stringify(start)))).toStrictEqual(start)
    for (const offset of [0, 1, CAPTURE_CHUNK_BYTES, CAPTURE_MAX_BYTES]) {
      expect(validateCaptureRequest({ op: "read", id, offset })).toStrictEqual({ op: "read", id, offset })
    }
    expect(validateCaptureRequest({ op: "stop", id })).toStrictEqual({ op: "stop", id })
  })

  test("checks the random UUID version, variant and complete string", () => {
    const wrongVersion = id.slice(0, 14) + "1" + id.slice(15)
    const wrongVariant = id.slice(0, 19) + "c" + id.slice(20)
    for (const bad of [null, 1, [id], "", id.slice(1), id + "x", wrongVersion, wrongVariant]) {
      expect(() => validateCaptureRequest({ op: "stop", id: bad })).toThrow("UUID")
    }
  })

  test("rejects malformed or cross-operation fields, including local output paths", () => {
    for (const request of [
      null, [], "start", Object.create({ op: "stop", id }), { op: "get", id }, { op: "start", id },
      { op: "start", id, config: limits }, { op: "start", id, config, offset: 0 },
      { op: "start", id, config: { ...config, out: "/private" } }, { op: "start", id, config, out: "/private" },
      { op: "read", id, config, offset: 0 }, { op: "stop", id, offset: 0 },
    ]) {
      expect(() => validateCaptureRequest(request)).toThrow(Error)
    }
  })

  test("refuses non-integer, missing and out-of-range reads", () => {
    for (const offset of [undefined, null, false, "0", -1, 0.5, NaN, Infinity, CAPTURE_MAX_BYTES + 1]) {
      expect(() => validateCaptureRequest({ op: "read", id, offset })).toThrow("offset")
    }
  })
})

describe("net capture match", () => {
  test("all selectors apply to the final URL and MIME essence", () => {
    const final = "https://MEDIA.example:8443/Song?part=2"
    expect(matchesCapture(config, final, " Audio/Ogg ; codecs=opus")).toBe(true)
    expect(matchesCapture(config, final, "video/mp4")).toBe(false)
    expect(matchesCapture(config, final, "audiobook/ogg")).toBe(false)
    expect(matchesCapture(config, final.replace("Song", "song"), "audio/ogg")).toBe(false)
    for (const host of ["cdn.media.example", "media.example.evil", "media.example@elsewhere.test"]) {
      expect(matchesCapture(config, `https://${host}/Song?from=media.example`, "audio/ogg")).toBe(false)
    }
  })

  test("a URL filter is literal, including metacharacters", () => {
    const selected = validateCaptureConfig({ ...limits, filter: "Track.*?n=+" })
    expect(matchesCapture(selected, "http://localhost/Track.*?n=+", "image/webp")).toBe(true)
    expect(matchesCapture(selected, "http://localhost/Track.mp4?n=1", "image/webp")).toBe(false)
  })

  test("normalizes IDNs and IP literals using the browser hostname", () => {
    for (const [domain, host] of [
      ["localhost", "localhost"], ["127.0.0.1", "127.0.0.1"], ["[0:0:0:0:0:0:0:1]", "[::1]"],
      ["bücher.example", "xn--bcher-kva.example"],
    ]) {
      const selected = validateCaptureConfig({ ...limits, domain })
      expect(matchesCapture(selected, `http://${host}:8080/`, "video/mp4")).toBe(true)
    }
  })

  test("even a MIME-only match requires a valid absolute HTTP(S) response URL", () => {
    const selected = validateCaptureConfig({ ...limits, mime: "Application/Vnd.Yt-Ump" })
    for (const url of [
      "", "http://", "/relative", "blob:https://media.example/x", "data:,test", "ftp://media.example/x",
      "http:///path", "https:////test", "https://a/\nfoo", "https://\\path", "https://a\\b",
    ]) {
      expect(matchesCapture(selected, url, "application/vnd.yt-ump")).toBe(false)
    }
    expect(matchesCapture(selected, "https://media.example", "application/vnd.yt-ump; x=y")).toBe(true)
    expect(matchesCapture(selected, "https://media.example", "application/vnd.yt-ump2")).toBe(false)
  })

  test("done replies require a concrete essence even without a MIME selector", () => {
    expect(matchesCaptureMime(undefined, "application/grpc-web+proto")).toBe(true)
    expect(matchesCaptureMime("audio/*", "audio/ogg")).toBe(true)
    expect(matchesCaptureMime("audio/mp4", "audio/ogg")).toBe(false)
    for (const mime of ["", "audio/", "audio/*", "audio/a/b", "audio/ogg; key=value", "audio/ogg\nsecret"]) {
      expect(matchesCaptureMime(undefined, mime)).toBe(false)
      expect(matchesCaptureMime("audio/*", mime)).toBe(false)
    }
    expect(matchesCapture({ ...limits, filter: "/x" }, "https://a/x", "video/*")).toBe(false)
  })
})
