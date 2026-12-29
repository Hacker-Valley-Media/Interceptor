import { afterEach, describe, expect, test } from "bun:test"
import { RunnerChannel } from "../daemon/ios/channel"
import { callerExpired, withIosCaller } from "../daemon/ios/deadline"
import { IosManager, parseIosPoint } from "../daemon/ios/manager"
import { IosRefRegistry, formatWdaTree, frameCenter, type WdaSourceNode } from "../daemon/ios/tree"

test.skipIf(process.platform !== "darwin")("Swift accepts a live quit, refuses expired quit on its own socket and keeps receiving", async () => {
  const src = await Bun.file("ios/InterceptorRunner/Sources/InterceptorRunnerUITests.swift").text()
  const branch = src.slice(src.indexOf('if obj["op"] as? String == "quit"'), src.indexOf("// Verbs must run"))
  const helper = src.slice(src.indexOf("    private func rejectExpired("), src.indexOf("    private func handleDisconnect()"))
  const script = `
import Foundation
final class URLSessionWebSocketTask {}
enum Runner { static func err(_ msg: String) -> String { msg } }
class Helper {
    let socket = URLSessionWebSocketTask()
    func clock_gettime_nsec_np(_ clock: clockid_t) -> UInt64 { 100_000_000 }
    func receive() { print("receive") }
    func quit(id: String?) { print("quit") }
    func send(_ obj: [String: Any], on target: URLSessionWebSocketTask) {
        precondition(target === socket && obj["id"] as? String == "r1")
        print(obj["result"]!)
    }
    ${helper}
    func frame(_ bounds: [String: Any]) {
        let obj = bounds.merging(["op":"quit","id":"r1"]) { _, v in v }
        let received: UInt64 = 80_000_000, registeredAt: UInt64 = 0
        ${branch}
    }
}
let helper = Helper()
helper.frame(["expiresAfterRegistrationMs":100.0, "budgetMs":80.0])
helper.frame(["budgetMs":20.0])
helper.frame(["expiresAfterRegistrationMs":101.0, "budgetMs":21.0])
helper.frame([:])
`
  const r = Bun.spawnSync(["xcrun", "swift", "-"], { stdin: Buffer.from(script), timeout: 30000 })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  expect(r.stdout.toString()).toBe("expired before it ran; nothing was done\nreceive\n".repeat(2) + "quit\nquit\n")
}, 35000)

// The helper's own connection code, with XCTest stand-ins.
test.skipIf(process.platform !== "darwin")("slow dial and registration leave the later operation budget intact", async () => {
  const src = await Bun.file("ios/InterceptorRunner/Sources/InterceptorRunnerUITests.swift").text()
  const agent = src.slice(src.indexOf("struct RunnerConnection {"), src.indexOf("// MARK: - Verb dispatch"))
  const script = `
import Foundation
import CryptoKit
final class XCUIDevice { static let shared = XCUIDevice(); enum B { case home }; func press(_ b: B) {} }
final class FrameStreamer { static let shared = FrameStreamer(); var sender: ((Data, @escaping (Error?) -> Void) -> Void)? }
enum Runner {
    static func err(_ m: String) -> [String: Any] { ["success": false, "error": m] }
    static func run(op: String, args: [String: Any]) -> [String: Any] { ["success": true, "data": op] }
}
${agent}
let agent = WSAgent(connection: RunnerConnection.resolve()!)
agent.start()
while !agent.finished { RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1)) }
`
  const dialMs = 4000, registrationMs = 600, budgetMs = 400
  const manager = new IosManager({ emit() {}, wsPort: 0 })
  const connected = (manager as any).awaitRunner("U1", "token", 30_000) as Promise<RunnerChannel>
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, s) { await Bun.sleep(dialMs); s.upgrade(req); return undefined },
    websocket: { message(ws, raw) {
      const m = JSON.parse(String(raw))
      if (m.type === "ios") {
        setTimeout(() => ws.send(JSON.stringify({ type: "ios", ...manager.registerRunner(ws, m) })), registrationMs)
      } else manager.handleRunnerMessage(ws, m)
    } },
  })
  const helper = Bun.spawn(["xcrun", "swift", "-"], { stdin: Buffer.from(script), stdout: "ignore", stderr: "inherit", env: { ...process.env,
    INTERCEPTOR_WS_URL: `ws://127.0.0.1:${server.port}/`, INTERCEPTOR_WS_TOKEN: "token", INTERCEPTOR_UDID: "U1", INTERCEPTOR_CONTEXT_ID: "ios:u1" } })
  try {
    const ch = await connected
    for (let i = 0; i < 2; i++) expect(await withIosCaller(Date.now() + budgetMs, undefined, () => ch.rawOp("tap"))).toBe("tap")
    // An op that really is out of time is still refused, which is also how the Mac recognizes this helper.
    expect(await ch.checksTargets()).toBe(true)
  } finally {
    helper.kill("SIGKILL")
    server.stop(true)
  }
}, 60_000)

// Locks the InterceptorRunner WS protocol: the manager sends
// { id, op, ...args } and resolves on the runner's { id, result } reply. A fake
// socket captures the frames so the protocol cannot silently drift from the
// Swift runner (ios/InterceptorRunner/Sources/InterceptorRunnerUITests.swift).

function fakeSocket() {
  const sent: any[] = []
  return { sent, ws: { send: (d: string) => { sent.push(JSON.parse(d)) } } }
}

// A phone with a clock of its own. Both of its first two messages took `lateMs`, so the Mac thinks that clock began later than it did.
describe("an op the phone refuses as too late", () => {
  const TOO_LATE = "expired before it ran; nothing was done"
  const realNow = performance.now
  let slept = 0
  const phone = async (lateMs: number, how: { proof?: string; clockReady?: boolean; answers?: boolean } = {}) => {
    slept = 0
    performance.now = () => realNow.call(performance) + slept
    const manager = new IosManager({ emit() {}, wsPort: 0 })
    const connected = (manager as any).awaitRunner("U1", "token", 30_000) as Promise<RunnerChannel>
    const began = performance.now() - lateMs, asked: any[] = [], ops: any[] = [], ran: string[] = []
    const ws = { send(frame: string) {
      const m = JSON.parse(frame)
      if (m.type === "ios") { asked.push(m); if (how.answers !== false) setTimeout(() => manager.handleRunnerMessage(ws, { type: "ios-clock-ready", elapsedMs: performance.now() - began }), 5); return }
      ops.push(m)
      setTimeout(() => {
        const late = m.budgetMs <= 0 || performance.now() - began >= m.expiresAfterRegistrationMs
        if (!late) ran.push(m.op)
        manager.handleRunnerMessage(ws, { id: m.id, result: late ? { success: false, error: TOO_LATE } : { success: true, data: m.op } })
      }, 5)
    } }
    const ack = manager.registerRunner(ws, { udid: "U1", token: "token", clockReady: how.clockReady !== false })
    if (how.clockReady !== false) manager.handleRunnerMessage(ws, { type: "ios-clock-ready", elapsedMs: 0 })
    const channel = await connected
    const run = (op: string, budgetMs: number) => withIosCaller(Date.now() + budgetMs, undefined, () => channel.rawOp(op)).then(String, (e: Error) => e.message)
    return { manager, channel, ws, ack, asked, ops, ran, run }
  }
  afterEach(() => { performance.now = realNow })

  test("is sent again once when a new clock sample shows the registration was slow, and runs once", async () => {
    const it = await phone(670)
    expect(await it.run("tap", 310)).toBe("tap")
    expect(it.ran).toEqual(["tap"])
    // The very ack of the registration: a phone that was opened by hand checks the proof in it.
    expect(it.asked).toEqual([{ type: "ios", ...it.ack }])
    expect(await it.run("source", 310)).toBe("source")
    expect(it.asked).toHaveLength(1)
    expect(it.ops).toHaveLength(3)
  })

  test("the same on a connection that is ten minutes old", async () => {
    const it = await phone(670)
    slept = 600_000
    expect(await it.run("tap", 310)).toBe("tap")
    expect(it.ran).toEqual(["tap"])
  })

  test("stays refused when the clock was right, when the phone does not answer, and when no time is left", async () => {
    const right = await phone(0)
    right.channel.rawOp("probe").catch(() => {})
    await Bun.sleep(20)
    const { ws } = right, send = ws.send
    // The op itself is held up for longer than its caller waits.
    ws.send = frame => { if (JSON.parse(frame).op === "tap") setTimeout(() => send(frame), 150); else send(frame) }
    expect(await right.run("tap", 100)).toBe(TOO_LATE)
    expect(right.ran).toEqual(["probe"])
    expect(right.asked).toHaveLength(0)

    const silent = await phone(670, { answers: false }), began = performance.now()
    expect(await silent.run("tap", 200)).toBe(TOO_LATE)
    expect(performance.now() - began).toBeLessThan(400)
    expect(silent.asked).toHaveLength(1)
    expect(silent.ops).toHaveLength(1)
  })

  test("a helper that does not confirm its clock is never asked, and the probe for an older helper asks nothing", async () => {
    const old = await phone(670, { clockReady: false })
    expect(await old.run("tap", 310)).toBe(TOO_LATE)
    expect(old.asked).toHaveLength(0)
    const current = await phone(0)
    expect(await current.channel.checksTargets()).toBe(true)
    expect(current.asked).toHaveLength(0)
    expect(current.ops).toHaveLength(1)
  })

  test("a connection that ends meanwhile ends the wait, and its late sample changes nothing after a new dial", async () => {
    const it = await phone(6_000, { answers: false })
    const lost = it.run("tap", 5_000)
    for (let i = 0; i < 100 && !it.asked.length; i++) await Bun.sleep(5)
    it.channel.failInflight()
    expect(await lost).toBe(TOO_LATE)
    const next = { sent: [] as any[], send(frame: string) { next.sent.push(JSON.parse(frame)) } }
    it.channel.rebind(next)
    ;(it.manager as any).runnerByWs.delete(it.ws)
    it.manager.handleRunnerMessage(it.ws, { type: "ios-clock-ready", elapsedMs: 900_000 })
    it.channel.rawOp("tap").catch(() => {})
    expect(next.sent[0].expiresAfterRegistrationMs).toBeLessThan(61_000)
    it.channel.teardown()
  })
})

describe("RunnerChannel WS protocol", () => {
  test("the clock sample can only tighten the bound before the original deadline", async () => {
    const realNow = performance.now
    let now = 1000
    performance.now = () => now
    try {
      const { sent, ws } = fakeSocket()
      const dispatched = Promise.withResolvers<void>()
      const socket = { send(frame: string) { ws.send(frame); dispatched.resolve() } }
      const channel = new RunnerChannel(socket, 1000, 1600)
      const pending = channel.status()
      expect(sent).toHaveLength(0)
      channel.confirmClock(-1)
      expect(sent).toHaveLength(0)
      now = 1250
      channel.confirmClock(850)
      await dispatched.promise
      expect(sent[0]).toMatchObject({ op: "ping", expiresAfterRegistrationMs: 1850 })
      channel.handleResponse(sent[0].id, { success: true })
      await pending
      now = 1600
      channel.rebind(socket, 1600)
      channel.confirmClock(600)
      await expect(channel.status()).rejects.toThrow("did not finish clock registration")
      expect(sent).toHaveLength(1)
    } finally { performance.now = realNow }
  })

  test("a caller lost during frame encoding prevents the send", async () => {
    const { sent, ws } = fakeSocket()
    const channel = new RunnerChannel(ws, 100)
    const caller = { readyState: 1 }
    const script = { toJSON() { caller.readyState = 3; return "null" } }
    await expect(withIosCaller(Date.now() + 1000, caller, () => channel.rawOp("eval", { script }))).rejects.toThrow("nothing was sent")
    expect(sent).toEqual([])
  })

  test("coordinate drags accept x,y points without mistaking refs for points", () => {
    expect(parseIosPoint("120.5,330")).toEqual({ x: 120.5, y: 330 })
    expect(parseIosPoint("e12")).toBeUndefined()
  })

  test("a new channel ignores an old reply and only finite deadlines carry a remaining budget", async () => {
    const { sent, ws } = fakeSocket()
    const first = new RunnerChannel(ws)
    const next = new RunnerChannel(ws)
    const p = first.tap(1, 2)
    first.handleResponse(sent[0].id, { success: true })
    await p
    expect(sent[0]).not.toHaveProperty("budgetMs")
    const keys = withIosCaller(Date.now() + 1234, undefined, () => next.sendKeys("text", undefined, "app.A"))
    next.handleResponse(sent[0].id, { success: true })
    next.handleResponse(sent[1].id, { success: false, error: "foreground changed" })
    await expect(keys).rejects.toThrow("foreground changed")
    expect(sent[1].id).not.toBe(sent[0].id)
    expect(sent[1].expectedBundleId).toBe("app.A")
    expect(sent[1].budgetMs).toBeGreaterThan(0)
    expect(sent[1].budgetMs).toBeLessThanOrEqual(1234)
  })

  test("a deadline includes transit time and starts from the current registration", async () => {
    const original = Date.now
    const monotonic = performance.now
    let now = 1000, adjustment = 0
    Date.now = () => now + adjustment
    performance.now = () => now
    try {
      const { sent, ws } = fakeSocket()
      const ch = new RunnerChannel(ws)
      for (const start of [1000, 8000, 15000]) {
        now = start
        if (start !== 1000) ch.rebind(ws)
        now += 250
        if (start === 8000) adjustment += 1000
        const p = withIosCaller(Date.now() + 100, undefined, () => ch.tap(10, 20))
        const frame = sent.at(-1)
        ch.handleResponse(frame.id, { success: true })
        await p
        expect(frame.budgetMs).toBe(100)
        expect(frame.expiresAfterRegistrationMs).toBe(350)
        // 80 ms in transit and 50 ms in the main queue exceeds that deadline.
        expect(250 + 80 + 50).toBeGreaterThan(frame.expiresAfterRegistrationMs)
      }
      withIosCaller(Date.now() + 100, undefined, () => {
        now += 120
        adjustment -= 1000
        expect(callerExpired()).toBe(true)
      })
    } finally { Date.now = original; performance.now = monotonic }
  })

  test("each connection is asked once whether its helper checks targets", async () => {
    const answers = { old: { success: true, data: { alive: true } }, current: { success: false, error: "expired before it ran; nothing was done" } }
    for (const [helper, checks] of [["old", false], ["current", true]] as const) {
      const { sent, ws } = fakeSocket()
      const ch = new RunnerChannel(ws)
      const asked = [ch.checksTargets(), ch.checksTargets()]
      expect(sent).toEqual([expect.objectContaining({ op: "ping", budgetMs: 0 })])
      ch.handleResponse(sent[0].id, answers[helper])
      expect(await Promise.all([...asked, ch.checksTargets()])).toEqual([checks, checks, checks])
      expect(sent).toHaveLength(1)
      // The phone may have been set up again before it dialed back.
      const next = fakeSocket()
      ch.rebind(next.ws)
      const again = ch.checksTargets()
      ch.handleResponse(next.sent[0].id, answers.current)
      expect(await again).toBe(true)
      expect([sent.length, next.sent.length]).toEqual([1, 1])
    }
  })

  test("a check whose answer was lost is asked again, never remembered as an answer", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const lost = ch.checksTargets()
    ch.failInflight()
    await expect(lost).rejects.toThrow("disconnected")
    const again = ch.checksTargets()
    ch.handleResponse(sent[1].id, { success: true, data: { alive: true } })
    expect(await again).toBe(false)
  })

  test("fresh daemon processes cannot reuse the same request id", () => {
    const module = new URL("../daemon/ios/channel.ts", import.meta.url).href
    const script = `import { RunnerChannel } from "${module}"
      const ch = new RunnerChannel({send(frame) {
        const {id} = JSON.parse(frame)
        console.log(id)
        ch.handleResponse(id, { success: true })
      }})
      await ch.status()`
    const firstId = () => {
      const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 3000 })
      expect(child.exitCode).toBe(0)
      return child.stdout.toString().trim()
    }
    expect(firstId()).not.toBe(firstId())
  })

  test("tap sends an op frame with coordinates and resolves on success", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.tap(10, 20)
    expect(sent).toHaveLength(1)
    expect(sent[0].op).toBe("tap")
    expect(sent[0].x).toBe(10)
    expect(sent[0].y).toBe(20)
    expect(typeof sent[0].id).toBe("string")
    ch.handleResponse(sent[0].id, { success: true })
    await p // resolves without throwing
  })

  test("drag carries from/to/duration", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.drag(1, 2, 3, 4, 0.7)
    expect(sent[0]).toMatchObject({ op: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4, duration: 0.7 })
    ch.handleResponse(sent[0].id, { success: true })
    await p
  })

  test("an error result rejects with the runner's message", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.screenshot()
    ch.handleResponse(sent[0].id, { success: false, error: "boom" })
    await expect(p).rejects.toThrow("boom")
  })

  test("source returns the raw snapshot data", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.source()
    expect(sent[0].op).toBe("source")
    ch.handleResponse(sent[0].id, { success: true, data: { type: "XCUIElementTypeApplication" } })
    expect(await p).toEqual({ type: "XCUIElementTypeApplication" })
  })

  test("windowSize maps {width,height} into the channel's rect shape", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.windowSize()
    expect(sent[0].op).toBe("windowSize")
    ch.handleResponse(sent[0].id, { success: true, data: { width: 390, height: 844 } })
    expect(await p).toEqual({ x: 0, y: 0, width: 390, height: 844 })
  })

  test("pressButton returns the runner's observed device result", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.pressButton("lock")
    expect(sent[0]).toMatchObject({ op: "press", name: "lock" })
    ch.handleResponse(sent[0].id, { success: true, data: { via: "iohid", locked: false } })
    expect(await p).toEqual({ via: "iohid", locked: false })
  })

  test("app launch is an 'app' op with action+bundleId", async () => {
    const { sent, ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.launchApp("com.openai.chatgpt")
    expect(sent[0]).toMatchObject({ op: "app", action: "launch", bundleId: "com.openai.chatgpt" })
    ch.handleResponse(sent[0].id, { success: true })
    await p
  })

  test("teardown rejects all in-flight ops", async () => {
    const { ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    const p = ch.status()
    ch.teardown()
    await expect(p).rejects.toThrow("disconnected")
  })

  test("a stale/unknown response id is ignored (no throw)", () => {
    const { ws } = fakeSocket()
    const ch = new RunnerChannel(ws)
    expect(() => ch.handleResponse("nope", { success: true })).not.toThrow()
  })
})

describe("runner snapshot shape feeds the existing tree formatter", () => {
  // The Swift runner emits exactly this WdaSourceNode shape (type carries the
  // XCUIElementType prefix; rect is x/y/width/height). Prove tree.ts consumes it.
  test("a runner-shaped node registers a ref and computes the tap center", () => {
    const root: WdaSourceNode = {
      type: "XCUIElementTypeApplication",
      rect: { x: 0, y: 0, width: 390, height: 844 },
      children: [
        {
          type: "XCUIElementTypeButton",
          label: "Send",
          name: "send-btn",
          rawIdentifier: "send-btn",
          isEnabled: true,
          isVisible: true,
          rect: { x: 100, y: 200, width: 80, height: 40 },
          children: [],
        },
      ],
    }
    const reg = new IosRefRegistry()
    const text = formatWdaTree(root, reg, { filter: "interactive" })
    expect(text).toContain('button "Send"')
    const btn = reg.all().find((e) => e.type === "Button")
    expect(btn).toBeDefined()
    expect(frameCenter(btn!)).toEqual({ x: 140, y: 220 })
  })
})
