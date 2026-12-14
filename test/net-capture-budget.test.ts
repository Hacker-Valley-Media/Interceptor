import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import {
  BoundedLog,
  CAPTURED_BODY_CAP_BYTES,
  NET_BUFFER_BUDGET_BYTES,
  capText,
  isBinaryContentType,
  readCappedText,
  stringBytes,
} from "../extension/src/net-capture-budget"

const root = fileURLToPath(new URL("..", import.meta.url))
const injectNet = readFileSync(`${root}/extension/src/inject-net.ts`, "utf-8")
const netBuffer = readFileSync(`${root}/extension/src/content/net-buffer.ts`, "utf-8")

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    },
  })
}

describe("net capture memory budget", () => {
  test("octet streams are still classified as binary for explicit capture", () => {
    for (const ct of ["video/mp4", "audio/webm", "application/vnd.yt-ump", "application/octet-stream", "image/webp", "font/woff2", "application/x-protobuf"]) {
      expect(isBinaryContentType(ct)).toBe(true)
    }
    for (const ct of ["application/json", "text/html; charset=utf-8", "text/event-stream", ""]) {
      expect(isBinaryContentType(ct)).toBe(false)
    }
  })

  test("a split UTF-8 BOM does not hide the JSON prefix at the probe boundary", async () => {
    const body = JSON.stringify({ text: "x".repeat(80) })
    const encoded = new TextEncoder().encode("\ufeff" + body)
    for (const split of [1, 2]) {
      const stream = streamOf([encoded.slice(0, split), encoded.slice(split)])
      expect(await readCappedText(stream, { structuredOnly: true })).toEqual({ body, truncated: false })
    }
  })

  test("a split octet prefix and UTF-8 survive, rejected or incomplete octets leave no preview", async () => {
    const text = '1:"$Sreact.fragment"\n0:{"data":"' + "x".repeat(80) + '😀"}\n'
    const bytes = new TextEncoder().encode(text)
    const rejected = { body: "", truncated: true }
    const structuredOnly = true
    const split = streamOf([bytes.slice(0, 1), bytes.slice(1, -5), bytes.slice(-5)])
    expect(await readCappedText(split, { structuredOnly })).toEqual({ body: text, truncated: false })
    expect(await readCappedText(streamOf([bytes]), { structuredOnly, capBytes: 64 })).toEqual(rejected)
    expect(await readCappedText(streamOf([bytes, new Uint8Array([255])]), { structuredOnly })).toEqual(rejected)
    const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes) } })
    expect(await readCappedText(stalled, { structuredOnly, idleMs: 20 })).toEqual(rejected)
    let cancelled = false
    const binary = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(64)) },
      cancel() { cancelled = true },
    })
    expect(await readCappedText(binary, { structuredOnly })).toEqual(rejected)
    expect(cancelled).toBe(true)
  })

  test("readCappedText stops at the cap and cancels the stream", async () => {
    let cancelled = false
    const chunk = new Uint8Array(256 * 1024).fill(0x61)
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(chunk) },
      cancel() { cancelled = true },
    })
    const out = await readCappedText(stream, { capBytes: CAPTURED_BODY_CAP_BYTES })
    expect(out.truncated).toBe(true)
    expect(out.body.length).toBe(CAPTURED_BODY_CAP_BYTES)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(8)
  })

  test("readCappedText returns small bodies whole, multibyte-safe across chunks", async () => {
    const bytes = new TextEncoder().encode("héllo 漢字")
    const out = await readCappedText(streamOf([bytes.subarray(0, 2), bytes.subarray(2, 9), bytes.subarray(9)]))
    expect(out).toEqual({ body: "héllo 漢字", truncated: false })
  })

  test("capText caps by UTF-8 bytes", () => {
    expect(capText("abc", 10)).toEqual({ body: "abc", truncated: false })
    const out = capText("漢".repeat(10), 9)
    expect(out.truncated).toBe(true)
    expect(out.body).toBe("漢漢漢")
  })

  test("BoundedLog evicts oldest entries once the byte budget is exceeded", () => {
    const log = new BoundedLog<string>(500, 1000, stringBytes)
    for (let i = 0; i < 100; i++) log.push("x".repeat(100))
    expect(log.byteSize).toBeLessThanOrEqual(1000)
    expect(log.length).toBe(5)
    log.clear()
    expect(log.length).toBe(0)
    expect(log.byteSize).toBe(0)
  })

  test("a long video session stays far under the 4 GB V8 heap", () => {
    const log = new BoundedLog<{ body: string }>(500, NET_BUFFER_BUDGET_BYTES, e => stringBytes(e.body))
    const segment = "x".repeat(CAPTURED_BODY_CAP_BYTES)
    for (let i = 0; i < 2000; i++) log.push({ body: capText(segment).body })
    expect(log.byteSize).toBeLessThanOrEqual(NET_BUFFER_BUDGET_BYTES)
  })

  test("capture paths use the budget instead of unbounded reads", () => {
    expect(injectNet).not.toContain("clone.text()")
    expect(injectNet).toContain("capText(text)")
    expect(injectNet).toContain("readCappedText(response.clone().body)")
    expect(injectNet).toContain("isBinaryContentType(contentType)")
    expect(injectNet).toContain("SSE_STREAM_CAP_BYTES")
    expect(netBuffer).toContain("new BoundedLog<PassiveCapturedEntry>")
    expect(netBuffer).toContain("ACTIVE_SSE_STREAM_CAP")
    expect(netBuffer).toContain("SSE_STREAM_CAP_BYTES")
  })
})
