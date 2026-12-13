import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { BoundedLog, capText, isBinaryContentType, isTextContentType, readCappedText, stringBytes } from "../extension/src/net-capture-budget"

test("MIME decisions use the type alone and keep textual subtypes", () => {
  for (const type of ["image/svg+xml", "application/grpc-web-text", "application/x-ndjson", 'text/plain; name="application/pdf"', "application/grpc+json", "application/zipper"]) {
    expect(isBinaryContentType(type)).toBe(false)
  }
  for (const type of [
    "application/x-json", "application/jsonl", "application/x-amz-json-1.1",
    "application/jsonlines", "application/x-jsonlines", "application/json5",
    "application/x-json-stream", "application/jsonrequest", "application/vnd.api+json"
  ]) {
    expect(isTextContentType(type)).toBe(true)
  }
  expect(isTextContentType("application/octet-stream; name=payload.json")).toBe(false)
  for (const type of ["binary/octet-stream", " IMAGE/AVIF; name=foo.json", "application/mp4", "model/gltf-binary", "application/grpc+proto", "application/vnd.yt-ump; x=1"]) {
    expect(isBinaryContentType(type)).toBe(true)
  }
})

test("caps stop before a split Unicode character in both text and streams", async () => {
  const bytes = new TextEncoder().encode("ab😀z")
  for (const limit of [2, 3, 4, 5, 6]) {
    const expected = { body: limit < 6 ? "ab" : "ab😀", truncated: true }
    expect(capText("ab😀z", limit)).toEqual(expected)
    const stream = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close() } })
    expect(await readCappedText(stream, limit)).toEqual(expected)
  }
  expect(capText("ab😀z", 7)).toEqual({ body: "ab😀z", truncated: false })
})

test("a single oversize row cannot exceed the byte budget or wipe valid history", () => {
  const log = new BoundedLog<string>(2, 10, stringBytes)
  for (const item of ["a", "b", "c", "123456"]) log.push(item)
  expect(log.snapshot()).toEqual(["b", "c"])
  expect(log.byteSize).toBe(4)
})

// Run the actual event listeners together, isolated from the test runner's globals.
async function inFrame(body: string) {
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict"
    import { GlobalRegistrator } from "@happy-dom/global-registrator"
    GlobalRegistrator.register({ url: "https://page.test/" })
    let handler, respond
    globalThis.chrome = { runtime: { id: "test", onMessage: { addListener(fn) { handler = fn } } } }
    window.fetch = async req => respond(req)
    const { CH } = await import("./extension/src/page-channel.ts")
    await import("./extension/src/content/net-buffer.ts")
    await import("./extension/src/inject-net.ts")
    function ask(type, msg = {}) {
      let result
      handler({ type, ...msg }, { id:"test" }, r => result = r)
      assert.equal(result?.success, true)
      return result.data
    }
    const emit = (type, detail) => document.dispatchEvent(new CustomEvent(type, { detail }))
    const net = (filter) => ask("get_net_log", {filter})
    const tail = (msg) => ask("get_sse_chunk", msg)
    const bytes = text => new TextEncoder().encode(text)
    const endpoint = "https://page.test/events"
    const MiB = 1024 * 1024
    const logged = () => new Promise(resolve => document.addEventListener(CH.net, resolve, {once:true}))
    ${body}
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "ignore", stderr: "pipe", timeout: 12000 })
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(0)
}

test("media skips cloning even on an SSE request, text and status survive, and filtering precedes budgeting", () => inFrame(`
  let clones = 0
  respond = () => {
    const res = new Response(new Uint8Array([0xff, 42]), { status: 206, headers: { "content-type": "application/vnd.yt-ump", "x-test": "ok" } })
    res.clone = () => { clones++; throw Error("media was cloned") }
    return res
  }
  for (let i = 0; i < 505; i++) {
    const response = await window.fetch(endpoint + "/" + i, {headers: {accept:"text/event-stream"}})
    assert.equal(new Uint8Array(await response.arrayBuffer())[1], 42)
  }
  assert.equal(clones, 0)
  const rows = net()
  assert.equal(rows.length, 500)
  assert.ok(rows.every(e => e.body === "" && e.truncated && e.status === 206 && e.responseHeaders["x-test"] === "ok"))
  assert.equal(ask("get_sse_log").length, 0)
  assert.equal(ask("get_captured_headers").length, 200)
  const body = "x".repeat(7_399_996) + "DONE"
  respond = () => new Response(body, { headers: { "content-type": "text/x-component" } })
  const ready = logged()
  assert.equal(await (await window.fetch(endpoint + "/rsc")).text(), body)
  await ready
  emit(CH.net, { url: "/newer", body: "z".repeat(2*MiB), timestamp: Date.now() })
  assert.equal(net("/rsc")[0].body, body)
  assert.equal(net("/rsc")[0].truncated, false)
  assert.equal(net().find(e => e.url.endsWith("/rsc")).truncated, true)
  ask("clear_net_log")
  assert.equal(net().length, 0)
  assert.equal(ask("get_captured_headers").length, 0)
`), 15000)

test("the newest large exact match survives intervening small traffic and the next large body replaces it", () => inFrame(`
  const huge = "x".repeat(20*MiB) + "tail"
  emit(CH.net, { url: "/huge", body: huge, status: 200 })
  emit(CH.net, { url: "/tiny", body: "done", status: 200 })
  assert.ok(net("/huge")[0].body.endsWith("tail"))
  emit(CH.net, { url: "/replacement", body: huge, status: 200 })
  assert.equal(net("/huge")[0].truncated, true)
  assert.equal(net("/replacement")[0].body.length, huge.length)
  assert.equal(net("/tiny")[0].body, "done")
`), 15000)

test("fetch preserves SVG and the page keeps all bytes after its clone is capped", () => inFrame(`
  for (const [type, text] of [["image/svg+xml", "<svg/>"], ["application/unknown", "x".repeat(2*MiB)]]) {
    respond = () => new Response(text, { headers: { "content-type": type } })
    const ready = logged()
    const response = await window.fetch(endpoint)
    assert.equal(response.bodyUsed, false)
    assert.equal(await response.text(), text)
    await ready
    const entry = net().at(-1)
    assert.equal(entry.body, text.slice(0, MiB))
    assert.equal(entry.truncated, text.length > MiB)
  }
`))

test("retiring text preserves metadata, oversized metadata cannot displace the log", () => inFrame(`
  for (let i=0; i<18; i++) emit(CH.net, {url: "/item/" + i, status: 200, responseHeaders: {tag: String(i)}, body: String(i % 10).repeat(MiB)})
  const first = net("/item/0")[0]
  assert.equal(first.body, "")
  assert.equal(first.status, 200)
  assert.equal(first.responseHeaders.tag, "0")
  assert.equal(first.truncated, true)
  assert.equal(net("/item/17")[0].body.length, MiB)
  emit(CH.net, {url: "/oversize", responseHeaders: {huge: "h".repeat(3*MiB)}, body:"test"})
  assert.equal(net("/oversize")[0].body, "test")
  assert.equal(net("/item/").length, 18)
  emit(CH.headers, {url: "/header", headers: {ok:"1"}})
  assert.equal(ask("get_captured_headers")[0].headers.ok, "1")
`))

test("keep 500 typical media headers, 64 KiB POSTs and a bounded record for a data URL", () => inFrame(`
  for (let i = 0; i < 500; i++) emit(CH.net, { url: "/media/" + i, responseHeaders:{ tag:"h".repeat(6000) }, body:"" })
  assert.equal(net().length, 500)
  ask("clear_net_log")
  for (let i = 0; i < 140; i++) emit(CH.net, {url: "/frame/" + i, requestBody: i < 40 ? "p".repeat(65536) : "", body:""})
  emit(CH.net, { url:"data:video/mp4," + "z".repeat(3*MiB), status:200, body:"" })
  assert.equal(net().length, 141)
  const data = net("data:")[0]
  assert.equal(data.status, 200)
  assert.ok(data.url.length <= 65536 && data.truncated)
`))

test("SSE totalBytes stays a string cursor on all three API responses", () => inFrame(`
  const chunk = 'data: {"from":"Zoë","text":"olá 漢字 😀"}\\n\\n'
  emit(CH.sse, {url:endpoint, chunk, seq:0, timestamp:100})
  const active = ask("get_sse_streams")[0]
  const read = tail({})
  emit(CH.sseClose, {url:endpoint})
  for (const row of [active, read, tail({stream:100}), ask("get_sse_log")[0]]) {
    assert.equal(row.totalBytes, chunk.length)
    assert.equal(row.utf8Bytes, bytes(chunk).length)
    assert.ok(chunk.slice(0, row.totalBytes).endsWith(active.currentText))
  }
`))

test("a live fetch tail receives the end past 2 MiB and a late reader learns of the gap", () => inFrame(`
  let source
  const response = new Response(new ReadableStream({ start(c){ source = c } }), {headers: {"content-type": "text/event-stream"}})
  respond = () => response
  const reader = (await window.fetch(endpoint)).body.getReader()
  const prefix = "é".repeat(MiB)
  source.enqueue(bytes(prefix))
  await reader.read()
  const first = tail({})
  assert.equal(first.text, prefix)
  assert.equal(first.offset, MiB)
  assert.equal(first.totalBytes, MiB)
  assert.equal(first.utf8Bytes, 2*MiB)
  const last = "data: FINAL\\n\\n"
  source.enqueue(bytes(last))
  source.close()
  while (!(await reader.read()).done) {}
  const end = tail({ stream: first.stream, since: first.offset })
  assert.equal(end.text, last)
  assert.equal(end.active, false)
  assert.equal(end.offset, prefix.length + last.length)
  assert.equal(end.truncated, false)
  const late = tail({ stream: first.stream, since: 0 })
  assert.equal(late.truncated, true)
  assert.ok(late.text.endsWith(last) && !late.text.includes("�"))
  const done = ask("get_sse_log")[0]
  assert.equal(done.totalBytes, prefix.length + last.length)
  assert.equal(done.utf8Bytes, 2*MiB + bytes(last).length)
  assert.equal(done.totalChunks, 2)
  assert.equal(done.truncated, true)
  assert.ok(bytes(done.body).length <= 2*MiB)
  assert.equal(net()[0].truncated, true)
`))

test("a page replacing its timers cannot prevent a capture from expiring", () => inFrame(`
  const { readCappedText } = await import("./extension/src/net-capture-budget.ts")
  const stream = new ReadableStream({ start(c) { c.enqueue(bytes("partial")) } })
  const schedule = globalThis.setTimeout
  const stop = globalThis.clearTimeout
  try {
    globalThis.setTimeout = () => { throw Error("page clock is paused") }
    globalThis.clearTimeout = () => { throw Error("page clock is paused") }
    const result = await Promise.race([readCappedText(stream, MiB, 30), Bun.sleep(1000)])
    assert.deepEqual(result, {body:"partial", truncated:true})
  } finally {
    globalThis.setTimeout = schedule
    globalThis.clearTimeout = stop
  }
`))

test("a stalled clone releases the frame allowance and leaves the page branch readable", () => inFrame(`
  const { readCappedText, canReadBody } = await import("./extension/src/net-capture-budget.ts")
  let controller
  const stream = new ReadableStream({ start(c) { controller = c } })
  const [capture, page] = stream.tee()
  const reader = page.getReader()
  const limit = 48 * MiB
  const reading = readCappedText(capture, limit, 100)
  controller.enqueue(new Uint8Array(limit).fill(65))
  assert.equal((await reader.read()).value.length, limit)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(canReadBody(), false)
  const saved = await Promise.race([reading, Bun.sleep(750)])
  assert.equal(saved?.truncated, true)
  assert.equal(saved.body.length, limit)
  assert.equal(canReadBody(), true)
  const ready = logged()
  respond = () => new Response("other")
  await window.fetch(endpoint + "/later")
  await ready
  assert.equal(net("/later")[0].body, "other")
  controller.enqueue(bytes("end"))
  controller.close()
  assert.equal(new TextDecoder().decode((await reader.read()).value), "end")
  assert.ok((await reader.read()).done)
`))

test("read a synthetic nonempty response even with a zero content length", () => inFrame(`
  respond = () => new Response("hello world", {headers: {"content-length":"0"}})
  const ready = logged()
  assert.equal(await (await window.fetch(endpoint)).text(), "hello world")
  await ready
  assert.equal(net()[0].body, "hello world")
  assert.equal(net()[0].truncated, false)
`))

test("a UTF-8 signature does not make the SSE byte count jump at EOF", () => inFrame(`
  let source
  respond = () => new Response(new ReadableStream({ start(c) { source = c } }), {headers: {"content-type":"text/event-stream"}})
  const reader = (await window.fetch(endpoint)).body.getReader()
  source.enqueue(new Uint8Array([239,187,191,65]))
  await reader.read()
  const live = tail({})
  assert.equal(live.utf8Bytes, 1)
  source.close()
  while (!(await reader.read()).done) {}
  const result = tail({stream:live.stream})
  assert.equal(result.text, "A")
  assert.equal(result.utf8Bytes, live.utf8Bytes)
  assert.equal(ask("get_sse_log")[0].utf8Bytes, live.utf8Bytes)
`))

test("capacity evicts the idle stream, not the oldest stream still receiving", () => inFrame(`
  const put = (i, seq) => emit(CH.sse, {url: "/stream/" + i, streamId:i, seq, timestamp: 100 + i + 20 * seq, chunk: "x"})
  for (let i=0; i<20; i++) put(i, 0)
  put(0, 1)
  put(20, 0)
  assert.equal(tail({stream:100}).text, "xx")
  assert.equal(tail({stream:100}).active, true)
  assert.equal(tail({stream:101}).active, false)
  assert.equal(tail({stream:101}).truncated, true)
  assert.equal(tail({stream:101,since:1}).evicted, true)
  assert.equal(ask("get_sse_log")[0].evicted, true)
  put(1, 1)
  assert.equal(ask("get_sse_streams").some(s=>s.url==="/stream/1"), false)
`))

test("overlapping streams at one URL keep separate cursors and release slots on cancellation", () => inFrame(`
  const readers = []
  for (let i = 0; i < 21; i++) {
    respond = () => new Response(new ReadableStream({start(c){ c.enqueue(bytes("data: " + i)) }}), {headers: {"content-type":"text/event-stream"}})
    const reader = (await window.fetch(endpoint)).body.getReader()
    readers.push(reader)
    await reader.read()
  }
  const streams = ask("get_sse_streams")
  assert.equal(streams.length, 20)
  assert.equal(new Set(streams.map(s => s.currentText)).size, 20)
  for (const r of readers) await r.cancel()
  assert.equal(ask("get_sse_streams").length, 0)
  assert.ok(ask("get_sse_log").every(s => s.truncated))
  assert.equal(ask("get_sse_log").filter(s => s.evicted).length, 1)
`))

test("a split UTF-8 stream, normal EventSource close and a failed reader have distinct endings", () => inFrame(`
  emit(CH.sse, {url: "/es", chunk: "漢".repeat(800000), seq: -1, timestamp: 100})
  emit(CH.sse, {url: "/es", chunk: "end", seq: -1, timestamp: 101})
  emit(CH.sseClose, {url: "/es"})
  const es = ask("get_sse_log")[0]
  assert.equal(es.totalBytes, 800003)
  assert.equal(es.utf8Bytes, 2400003)
  assert.ok(es.truncated && es.body.endsWith("end") && !es.body.includes("�"))
  let source
  respond = () => new Response(new ReadableStream({ start(c) { source = c } }), {headers: {"content-type":"text/event-stream"}})
  const reader = (await window.fetch(endpoint)).body.getReader()
  const b = bytes("🙂")
  source.enqueue(b.slice(0,2))
  await reader.read()
  source.enqueue(b.slice(2))
  await reader.read()
  const first = tail({})
  assert.equal(first.text, "🙂")
  source.error(new Error("disconnected"))
  await assert.rejects(reader.read())
  assert.equal(ask("get_sse_streams").length, 0)
  assert.equal(tail({stream:first.stream,since:first.offset}).truncated, true)
`))

test("sse tail drains the final pipe and only fails for data lost while following", async () => {
  for (const mode of ["full", "late", "cancelled", "gap", "lost", "evicted"]) {
    const child = Bun.spawn([process.execPath, "-e", `
      import { mock } from "bun:test"
      const transport = await import("./cli/transport.ts")
      const mode = ${JSON.stringify(mode)}
      const stream = mode === "late" ? 1 : Date.now() + 10000
      let first = true
      mock.module("./cli/transport.ts", () => ({...transport, sendCommandWs: async () => {
        const start = ["lost", "evicted"].includes(mode) && first
        first = false
        return { result: { success:true, data: start ? { active:true, stream, offset:1, text:"a" } :
          mode === "lost" ? { active:false, truncated:true } :
          mode === "evicted" ? { active:false, stream, truncated:true, evicted:true, gap:false } : {
            active:false, stream, truncated:mode !== "full", interrupted:mode === "cancelled",
            gap:mode === "late" || mode === "gap", text:"é".repeat(1048500) + "FINAL"
          } } }
      }}))
      process.argv = [process.execPath, "cli/index.ts", "--ws", "sse", "tail", "--timeout", "2000"]
      await import("./cli/index.ts")
    `], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000 })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const missing = ["lost", "evicted"].includes(mode)
    expect(out.length, mode + " " + err).toBe(missing ? 1 : 1048505)
    expect(out.endsWith("FINAL")).toBe(!missing)
    expect(code, mode).toBe(mode === "gap" || missing ? 1 : 0)
    expect(err.includes("incomplete")).toBe(mode !== "full")
  }
}, 15000)
