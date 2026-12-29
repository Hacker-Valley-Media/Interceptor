// The CLI's connection to the daemon carries a length and then the message. When a length cannot be right, where the next
// message begins is not known any more: the daemon answers if it can tell whom, reads nothing else, and closes the connection.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { macroBed } from "./helpers/macro-bed"

let bed: Awaited<ReturnType<typeof macroBed>>
beforeAll(async () => { bed = await macroBed() }, 40_000)
afterAll(async () => { await bed?.close() })

const frame = (message: unknown, length?: number): Buffer => {
  const body = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(4)
  head.writeUInt32LE(length ?? body.length)
  return Buffer.concat([head, body])
}
const click = (id: string) => ({ id, action: { type: "find_and_click", role: "button", name: "Meals" }, contextId: "macro-bed" })
const clicks = () => bed.page.log.filter(l => l.kind === "click").length

async function connect() {
  const it = { got: "", closed: false, write: (data: Buffer) => { socket.write(data) } }
  const handlers = { data(_: unknown, raw: Buffer) { it.got += raw.toString("latin1") }, close() { it.closed = true }, error() {} }
  const socket = process.platform === "win32"
    ? await Bun.connect({ hostname: "127.0.0.1", port: Number(bed.env.INTERCEPTOR_IPC_PORT), socket: handlers })
    : await Bun.connect({ unix: join(bed.TEMP, "interceptor.sock"), socket: handlers })
  return it
}

test("after a length that cannot be right nothing is read from that connection, and the next one works", async () => {
  for (const [length, answered] of [[0xffffffff, false], [0, false], [0x7fffffff, true]] as const) {
    const before = clicks(), it = await connect()
    it.write(answered ? frame(click("first"), length) : Buffer.concat([frame("", length).subarray(0, 4), Buffer.from("no id here")]))
    if (answered) expect(await bed.until(() => it.got.includes("payload too large"))).toBe(true)
    for (let i = 0; i < 3; i++) { await Bun.sleep(100); it.write(frame(click("later"))) }
    expect(await bed.until(() => it.closed, 5000)).toBe(true)
    expect(it.got.includes("first")).toBe(answered)
    expect(it.got).not.toContain("later")
    expect(clicks()).toBe(before)

    const next = await connect()
    next.write(frame(click("next")))
    expect(await bed.until(() => next.got.includes("next"))).toBe(true)
    expect(clicks()).toBe(before + 1)
  }
}, 30_000)

test("a request that is really too large is told so", async () => {
  const script = `const { sendCommand } = await import("./cli/transport.ts")
    const { result } = await sendCommand({ type: "input_text", ref: "e1", text: "x".repeat(65 * 1024 * 1024) }, undefined, "macro-bed")
    console.log(result.success, result.error); process.exit(0)`
  const said = Bun.spawnSync([process.execPath, "-e", script], { env: bed.env, timeout: 20_000 })
  expect(said.stdout.toString() + said.stderr).toStartWith("false payload too large: 68157")
  expect((await bed.cli(["click", "button:Meals", "--context", "macro-bed"])).code).toBe(0)
}, 40_000)

test("the browser's own connection ends when its framing breaks, and a new one is served", async () => {
  const host = () => Bun.spawn([process.execPath, "run", "daemon/index.ts"], { env: bed.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  const pongs = async (it: ReturnType<typeof host>): Promise<boolean> => {
    it.stdin.write(frame({ type: "ping" }))
    it.stdin.flush()
    const reader = it.stdout.getReader()
    const { value } = await reader.read()
    reader.releaseLock()
    return Buffer.from(value ?? []).toString().includes('"pong"')
  }
  const first = host()
  expect(await pongs(first)).toBe(true)
  first.stdin.write(frame({ id: "one", result: {} }, 0x7fffffff))
  first.stdin.flush()
  expect(await first.exited).toBe(0)
  const second = host()
  expect(await pongs(second)).toBe(true)
  second.kill()
  await second.exited
}, 30_000)
