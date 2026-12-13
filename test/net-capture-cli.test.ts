import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseCaptureArgs, runCapture } from "../cli/net-capture"
import {
  CAPTURE_CHUNK_BYTES, CAPTURE_DEFAULT_BYTES, CAPTURE_DEFAULT_MS, CAPTURE_MAX_BYTES, CAPTURE_MAX_MS,
  validateCaptureRequest, type CaptureReply, type CaptureRequest,
} from "../shared/net-capture"

let dir: string, out: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "interceptor-capture-test-"))
  out = join(dir, "selected response.bin")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const ready = { state: "ready" }
const waiting = { state: "waiting" }
const chunk = { state: "chunk", offset: 0, base64: "AA==" }
const done = { state: "done", bytes: 1, source: "fetch", status: 206, mime: "audio/ogg" }
const noop = () => {}
const never = () => new Promise<never>(() => {})

function capture(replies: unknown[], ...flags: string[]) {
  const options = parseCaptureArgs(["--out", out, "--filter", "/media", ...flags])
  const requests: CaptureRequest[] = []
  const controller = new AbortController()
  async function send(request: CaptureRequest): Promise<CaptureReply> {
    requests.push(validateCaptureRequest(request))
    if (request.op === "stop") return { state: "stopped" }
    const next = replies.shift()
    return typeof next === "function" ? next() : next as CaptureReply
  }
  const run = (onReady = noop) => runCapture(options, send, controller.signal, onReady)
  return { requests, controller, options, send, run }
}

describe("net capture flags", () => {
  test("applies defaults, normalizes selectors and keeps the path out of the config", () => {
    expect(parseCaptureArgs(["--filter", "/Media", "--out", out])).toEqual({
      out, config: { filter: "/Media", maxBytes: CAPTURE_DEFAULT_BYTES, timeoutMs: CAPTURE_DEFAULT_MS },
    })
    expect(parseCaptureArgs(["--out", out, "--mime", "Audio/*", "--domain", "EXAMPLE.com", "--filter", "/Media",
      "--max-bytes", String(CAPTURE_MAX_BYTES), "--timeout", String(CAPTURE_MAX_MS)])).toEqual({
      out, config: { filter: "/Media", mime: "audio/*", domain: "example.com", maxBytes: CAPTURE_MAX_BYTES, timeoutMs: CAPTURE_MAX_MS },
    })
  })

  test("rejects selectors that cannot match a binary response before arming", () => {
    for (const mime of ["text/*", "application/json", "image/svg+xml", "application/vnd.acme+json"]) {
      expect(() => parseCaptureArgs(["--out", out, "--mime", mime])).toThrow("binary MIME")
    }
    expect(parseCaptureArgs(["--out", out, "--mime", "application/*"]).config.mime).toBe("application/*")
  })
  test("rejects missing, unknown, duplicate and malformed arguments", () => {
    for (const args of [
      [], ["--out", out], ["--mime", "audio/*"], ["--out", "--filter", "x"], ["--out", out, "--filter"],
      ...["file", "~/file", dir + "/", dir + "/.", out + "\0", out + "\n"].map(path => ["--out", path, "--filter", "x"]),
      ...[["--out", out], ["--timeout", "10", "--timeout", "20"], ["--format", "har"], ["--tab", "8"],
        ["--filter", "twice"], ["--domain", "https://example.com"], ["--mime", "*/*"], ["stray"],
        ["--max-bytes", String(CAPTURE_MAX_BYTES + 1)], ["--timeout", String(CAPTURE_MAX_MS + 1)],
      ].map(extra => ["--out", out, "--filter", "x", ...extra]),
    ]) expect(() => parseCaptureArgs(args)).toThrow()
    for (const key of ["--timeout", "--max-bytes"]) {
      for (const bad of ["", "0", "-1", "+1", "1.5", "1e2", "2s", " 4", "0xff", "Infinity"]) {
        expect(() => parseCaptureArgs(["--out", out, "--mime", "image/png", key, bad])).toThrow(key)
      }
    }
  })
})

describe("net capture file transfer", () => {
  test("waits for ready, pulls at the exact offset and publishes verified private bytes at the cap", async () => {
    const full = Buffer.alloc(CAPTURE_CHUNK_BYTES, 0xff)
    const expected = Buffer.concat([full, Buffer.from([0, 1, 255])])
    const job = capture([
      ready, waiting, { ...chunk, base64: full.toString("base64") },
      { ...chunk, offset: full.length, base64: "AAH/" }, { ...done, bytes: expected.length },
    ], "--mime", "audio/*", "--max-bytes", String(expected.length))
    let armed = 0
    const result = await job.run(() => {
      armed++
      expect(job.requests.map(r => r.op)).toEqual(["start"])
      expect(existsSync(out)).toBe(false)
      const entries = readdirSync(dir)
      expect(entries).toHaveLength(1)
      expect(lstatSync(join(dir, entries[0])).mode & 0o777).toBe(0o600)
    })
    expect(armed).toBe(1)
    const id = job.requests[0].id
    expect(job.requests).toEqual([
      { op: "start", id, config: job.options.config },
      ...[0, 0, full.length, expected.length].map(offset => ({ op: "read" as const, id, offset })),
      { op: "stop", id },
    ])
    expect(result).toEqual({
      out, bytes: expected.length, sha256: new Bun.CryptoHasher("sha256").update(expected).digest("hex"),
      source: "fetch", mime: "audio/ogg", status: 206,
    })
    expect(readFileSync(out).equals(expected)).toBe(true)
    expect(lstatSync(out).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(["selected response.bin"])
  })

  test("allows an empty XHR at EOF and no data chunks", async () => {
    const result = await capture([ready, { ...done, bytes: 0, source: "xhr", status: 200 }]).run()
    expect(result.source).toBe("xhr")
    expect(readFileSync(out).length).toBe(0)
  })

  test("does not arm on a malformed acknowledgement and does not reflect arbitrary reader errors", async () => {
    for (const ack of [null, waiting, chunk, { ...ready, extra: true }, { state: "error", error: "secret bytes" }]) {
      const job = capture([ack])
      let armed = false
      await expect(job.run(() => { armed = true })).rejects.toThrow(/^(Invalid capture|Expected capture ready|Capture failed in the page$)/)
      expect(armed).toBe(false)
      expect(job.requests.map(r => r.op)).toEqual(["start", "stop"])
      expect(readdirSync(dir)).toEqual([])
    }
    await expect(capture([{ state: "error", error: "capture busy" }]).run()).rejects.toThrow("capture busy")
  })

  test("rejects malformed, oversized and noncanonical chunks, wrong offsets and premature completion", async () => {
    for (const reply of [
      null, [], false, ready, { state: "stopped" }, { ...waiting, base64: "AA==" },
      { ...chunk, offset: "0" }, { ...chunk, offset: 1 }, { ...chunk, out },
      ...[null, "", "AA", "AB==", "AA==\n", "AA==AA==", "****",
        Buffer.alloc(CAPTURE_CHUNK_BYTES + 1).toString("base64"),
        Buffer.alloc(CAPTURE_CHUNK_BYTES + 3).toString("base64"),
      ].map(base64 => ({ ...chunk, base64 })),
      done,
    ]) {
      const job = capture([ready, reply, done])
      await expect(job.run()).rejects.toThrow()
      expect(job.requests.map(r => r.op)).toEqual(["start", "read", "stop"])
      expect(readdirSync(dir)).toEqual([])
    }
  })

  test("rejects invalid terminal metadata, duplicate chunks and total overflow after a valid chunk", async () => {
    for (const reply of [
      chunk, { ...chunk, offset: 1 }, { ...done, bytes: 0 }, { ...done, bytes: "1" }, { ...done, bytes: 2 },
      { ...done, source: "other" }, { ...done, out }, { ...done, url: "unexpected" },
      ...[199, 300, 200.5, "200", null].map(status => ({ ...done, status })),
      ...["text/plain", "audio/*", "audio/a\n", "audio/ogg;key=value", null, 42].map(mime => ({ ...done, mime })),
      { state: "error", error: "capture not active" },
    ]) {
      const job = capture([ready, chunk, reply], "--max-bytes", "1")
      await expect(job.run()).rejects.toThrow()
      expect(job.requests.at(-1)?.op).toBe("stop")
      expect(readdirSync(dir)).toEqual([])
    }
    await expect(capture([ready, chunk, done], "--mime", "video/*").run()).rejects.toThrow("metadata")
    await expect(capture([ready, chunk, { ...chunk, offset: 1 }], "--max-bytes", "1").run()).rejects.toThrow("--max-bytes")
  })

  test("refuses a preexisting file or dangling symlink before sending start", async () => {
    const target = join(dir, "missing")
    symlinkSync(target, out)
    const link = capture([ready, chunk, done])
    await expect(link.run()).rejects.toThrow("exists")
    expect(link.requests).toHaveLength(0)
    expect(readlinkSync(out)).toBe(target)
    writeFileSync(target, "mine")
    out = target
    const existing = capture([ready, chunk, done])
    await expect(existing.run()).rejects.toThrow("exists")
    expect(existing.requests).toHaveLength(0)
    expect(readFileSync(target, "utf8")).toBe("mine")
  })

  for (const kind of ["file", "symlink"]) {
    test(`preserves a racing ${kind} created just before completion`, async () => {
      const target = join(dir, "untouched")
      const job = capture([ready, chunk, () => {
        if (kind === "file") writeFileSync(out, "mine")
        else symlinkSync(target, out)
        return done
      }])
      await expect(job.run()).rejects.toThrow()
      if (kind === "file") expect(readFileSync(out, "utf8")).toBe("mine")
      else expect(readlinkSync(out)).toBe(target)
      expect(readdirSync(dir)).toEqual(["selected response.bin"])
      expect(job.requests.at(-1)?.op).toBe("stop")
    })
  }

  test("rejects a truncated local file", async () => {
    const job = capture([ready, chunk, () => {
      truncateSync(join(dir, readdirSync(dir)[0]), 0)
      return done
    }])
    await expect(job.run()).rejects.toThrow("changed")
    expect(readdirSync(dir)).toEqual([])
  })

  test("refuses to publish a temporary file whose permissions became public", async () => {
    const job = capture([ready, chunk, () => {
      chmodSync(join(dir, readdirSync(dir)[0]), 0o644)
      return done
    }])
    await expect(job.run()).rejects.toThrow("changed")
    expect(readdirSync(dir)).toEqual([])
  })

  test("rejects an additional hard link to the temporary file without removing that link", async () => {
    const job = capture([ready, chunk, () => {
      linkSync(join(dir, readdirSync(dir)[0]), join(dir, "other"))
      return done
    }])
    await expect(job.run()).rejects.toThrow("changed")
    expect(readdirSync(dir)).toEqual(["other"])
  })

  test("leaves a replacement at the temporary name alone during cleanup", async () => {
    let temp = ""
    const target = join(dir, "absent")
    const job = capture([ready, chunk, () => {
      temp = join(dir, readdirSync(dir)[0])
      unlinkSync(temp)
      symlinkSync(target, temp)
      return done
    }])
    await expect(job.run()).rejects.toThrow("changed")
    expect(readlinkSync(temp)).toBe(target)
    expect(existsSync(out)).toBe(false)
    expect(readdirSync(dir)).toHaveLength(1)
  })

  test("cancellation before start does no work and cancellation at EOF never publishes", async () => {
    const cold = capture([])
    cold.controller.abort()
    await expect(cold.run()).rejects.toThrow("cancelled")
    expect(cold.requests).toEqual([])
    const job = capture([ready, chunk, () => { job.controller.abort(); return done }])
    await expect(job.run()).rejects.toThrow("cancelled")
    expect(job.requests.at(-1)?.op).toBe("stop")
    expect(readdirSync(dir)).toEqual([])
  })

  test("cancels a pending read and ignores its late completion", async () => {
    const late = Promise.withResolvers<CaptureReply>()
    const job = capture([ready, chunk, () => {
      queueMicrotask(() => job.controller.abort())
      return late.promise
    }])
    await expect(job.run()).rejects.toThrow("cancelled")
    late.resolve({ state: "done", bytes: 1, status: 200, mime: "image/png", source: "fetch" })
    await Bun.sleep(1)
    expect(job.requests.at(-1)?.op).toBe("stop")
    expect(readdirSync(dir)).toEqual([])
  })

  test("bounds a stalled start, waiting loop and stalled read with the same deadline", async () => {
    for (const replies of [[never], [ready, ...Array(30).fill(waiting)], [ready, chunk, never]]) {
      const job = capture(replies, "--timeout", "30")
      await expect(job.run()).rejects.toThrow("timed out")
      expect(job.requests.filter(r => r.op === "read").length).toBeLessThanOrEqual(2)
      expect(job.requests.at(-1)?.op).toBe("stop")
      expect(readdirSync(dir)).toEqual([])
    }
  })

  test("preserves transport errors, cleans up and bounds a stalled stop", async () => {
    const job = capture([ready, chunk, () => { throw new Error("Capture tab changed") }])
    let stopped = false
    await expect(runCapture(job.options, async req => {
      if (req.op !== "stop") return job.send(req)
      stopped = true
      return never()
    }, job.controller.signal, noop)).rejects.toThrow("Capture tab changed")
    expect(stopped).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  }, 2000)
})
