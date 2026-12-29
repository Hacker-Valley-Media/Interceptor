// Who may use the daemon's WebSocket port for what. An Origin header can be left out or made up, so it is no proof:
// a command needs a token from the daemon's lock file, a file is written only for a save that is running, and a request
// reaches the helper app only from a runtime agent that a command asked. The real CLI and daemon; the page and the
// helper app are played (helpers/macro-bed.ts).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { WebSocket } from "ws"
import { readLockFile, wsCommandToken } from "../daemon/lifecycle"
import { macroBed } from "./helpers/macro-bed"

const OURS = "chrome-extension://gomcpnagjjlhehnkoobkjgnkbleiooed"
const MAC = process.platform === "darwin"
const HERE = ["--context", "macro-bed", "--group", "proof"]
type Result = { success: boolean; code?: string; error?: string; data?: unknown }
let bed: Awaited<ReturnType<typeof macroBed>>
const helperGot: string[] = []

beforeAll(async () => {
  bed = await macroBed()
  bed.pill.also = a => { if (!a.type.startsWith("macos_macro")) { helperGot.push(a.type); return { success: true, data: `helper did ${a.type}` } } }
}, 40_000)
afterAll(async () => { await bed?.close() })

/** A connection to the port, as a browser with our Origin, or a program with none. */
async function connect(origin?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${bed.env.INTERCEPTOR_WS_PORT}`, origin ? { headers: { Origin: origin } } : {})
  const waiting = new Map<string, (result: Result) => void>(), heard: Array<(m: Record<string, any>) => void> = []
  ws.on("message", (raw: Buffer) => { const m = JSON.parse(String(raw)); waiting.get(m.id)?.(m.result); for (const each of heard) each(m) })
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject) })
  const ask = (message: Record<string, unknown>): Promise<Result> => new Promise(resolve => {
    const id = crypto.randomUUID()
    waiting.set(id, resolve)
    ws.send(JSON.stringify({ id, ...message }))
  })
  return { ws, ask, heard, close: () => ws.close() }
}
const chunk = (sinkId: string, seq: number, bytes: Buffer): Buffer => {
  const header = Buffer.from(JSON.stringify({ sinkId, seq })), length = Buffer.alloc(4)
  length.writeUInt32LE(header.length)
  return Buffer.concat([Buffer.from("IBS1"), length, header, bytes])
}

test("without the token a command gets nothing, whatever its Origin", async () => {
  const seen = bed.page.seen.length
  for (const origin of [OURS, undefined]) for (const token of [undefined, "0".repeat(64), readLockFile(join(bed.TEMP, "interceptor.lock"))!.shutdownToken]) {
    const it = await connect(origin)
    for (const action of [{ type: "extract_text" }, { type: "find_and_click", role: "button", name: "Meals" }, { type: "macos_click", x: 1, y: 1 }, { type: "contexts" }, { type: "binary_sink_save", out: join(bed.TEMP, "stolen"), code: "1" }]) {
      const answer = await it.ask({ action, contextId: "macro-bed", ...(token ? { token } : {}) })
      expect(answer).toMatchObject({ success: false, code: "permission_denied" })
      if (MAC || !action.type.startsWith("macos_")) expect(answer.error).toContain("use the installed interceptor command")
    }
    it.close()
  }
  expect(bed.page.seen.length).toBe(seen)
  expect(helperGot).toEqual([])
})

test("a file is written only while a save that asked for it is running", async () => {
  const it = await connect(OURS)
  const wanted = join(bed.TEMP, "wanted.bin"), other = join(bed.TEMP, "other", "stolen")
  const open = (path: string) => it.ask({ type: "binary_sink_open", sinkId: crypto.randomUUID(), path, expectedBytes: 0 })
  expect(await open(wanted)).toMatchObject({ success: false, code: "permission_denied" })
  let during: Result[] = []
  bed.page.also = a => a.type === "binary_sink_save" ? (async () => { during = [await open(other), await open(wanted)]; return { success: true, data: { path: a.out } } })() : undefined
  expect((await bed.cli(["save", "window.x", "--out", wanted, ...HERE])).code).toBe(0)
  bed.page.also = undefined
  expect(during).toMatchObject([{ success: false, code: "permission_denied" }, { success: true }])
  expect(await open(wanted)).toMatchObject({ success: false, code: "permission_denied" })
  expect(existsSync(join(bed.TEMP, "other"))).toBe(false)
  it.close()
})

test("save still writes a small file and one of more than 16 MB", async () => {
  for (const size of [12, 17 * 1024 * 1024]) {
    const out = join(bed.TEMP, `saved-${size}.bin`), bytes = Buffer.alloc(size, "interceptor")
    // What the extension does: a second connection, the file in pieces, and a check of its length at the end.
    bed.page.also = a => a.type !== "binary_sink_save" ? undefined : (async () => {
      const it = await connect(OURS), sinkId = crypto.randomUUID()
      const opened = await it.ask({ type: "binary_sink_open", sinkId, path: a.out, expectedBytes: size })
      if (!opened.success) return opened
      for (let at = 0, seq = 0; at < size; at += 4 << 20) it.ws.send(chunk(sinkId, seq++, bytes.subarray(at, at + (4 << 20))))
      const closed = await it.ask({ type: "binary_sink_close", sinkId })
      it.close()
      return closed
    })()
    const r = await bed.cli(["save", "window.x", "--out", out, ...HERE])
    bed.page.also = undefined
    expect(r).toMatchObject({ code: 0 })
    expect(statSync(out).size).toBe(size)
    expect(createHash("sha256").update(readFileSync(out)).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"))
  }
}, 40_000)

test("the CLI's own commands on this port still work: a click, a picture, and one for the Mac", async () => {
  bed.page.reset()
  expect(await bed.cli(["click", "button:Meals", "--ws", ...HERE])).toMatchObject({ code: 0 })
  expect(bed.page.log.filter(l => l.kind === "click")).toHaveLength(1)
  const picture = join(bed.TEMP, "picture.jpg")
  expect(await bed.cli(["screenshot", "--out", picture, ...HERE])).toMatchObject({ code: 0 })
  expect(existsSync(picture)).toBe(true)
  if (!MAC) return
  helperGot.length = 0
  expect(await bed.cli(["macos", "frontmost", "--ws"])).toMatchObject({ code: 0 })
  expect(helperGot).toEqual(["macos_frontmost"])
}, 40_000)

test.skipIf(!MAC)("the helper app gets a delegated request only from the runtime agent a command asked", async () => {
  helperGot.length = 0
  const action = { type: "macos_frontmost" }, stranger = await connect(OURS), agent = await connect()
  expect(await stranger.ask({ type: "delegate", action })).toMatchObject({ success: false, code: "permission_denied" })
  agent.ws.send(JSON.stringify({ type: "native", contextId: "runtime:fixture" }))
  await new Promise<void>(resolve => agent.heard.push(m => { if (m.type === "context_registered") resolve() }))
  // Registered, and nothing was asked of it.
  expect(await agent.ask({ type: "delegate", action })).toMatchObject({ success: false, code: "permission_denied" })
  expect(helperGot).toEqual([])
  let meanwhile: Result | undefined
  agent.heard.push(async m => {
    if (m.action?.type !== "native_delegate") return
    meanwhile = await stranger.ask({ type: "delegate", action })
    agent.ws.send(JSON.stringify({ id: m.id, result: await agent.ask({ type: "delegate", action: m.action.action }) }))
  })
  const asked = await bed.cli(["macos", "runtime", "delegate", "macos_frontmost", "--context", "runtime:fixture"])
  expect(asked).toMatchObject({ code: 0 })
  expect(asked.out).toContain("helper did macos_frontmost")
  expect(meanwhile).toMatchObject({ success: false, code: "permission_denied" })
  expect(helperGot).toEqual(["macos_frontmost"])
  stranger.close(); agent.close()
}, 40_000)

test("the token is not the one that opens the vault, and it is another one for each daemon", () => {
  const one = wsCommandToken("a".repeat(64))
  expect(one).toMatch(/^[0-9a-f]{64}$/)
  expect(one).not.toBe("a".repeat(64))
  expect(one).not.toBe(wsCommandToken("b".repeat(64)))
})
