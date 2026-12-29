// The daemon's connection to the helper app: one at a time, shared by its timers and every request.
// Each test runs the source daemon on private runtime paths, a temporary HOME and its own port, with
// a Unix socket server in this process standing in for the helper. A preload swaps every command
// that could reach the installed helper (launchctl, open, osascript) for /usr/bin/true.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
// Not the global: page tests in the same run replace that one with their own.
import { WebSocket as WsClient } from "ws"
import { readLockFile, wsCommandToken } from "../daemon/lifecycle"

type Conn = { socket: Bun.Socket<Conn>; open: boolean; buffer: Buffer }
type Request = { id: string; action: { type: string; sub?: string }; conn: Conn }
type Result = { success: boolean; error?: string; code?: string; data?: unknown }

const DAEMON = fileURLToPath(new URL("../daemon/index.ts", import.meta.url))
const PRELOAD = `
import { existsSync, appendFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
const cp = require("node:child_process")
for (const name of ["spawn", "spawnSync"]) {
  const real = cp[name]
  cp[name] = (command, args, options) => {
    if (!/(^|\\/)(launchctl|open|osascript)$/.test(command)) return real(command, args, options)
    appendFileSync(process.env.TEST_DIR + "/swapped", command + " " + args.join(" ") + "\\n")
    return real("/usr/bin/true", [], options)
  }
}
syncBuiltinESMExports()
// A write to a dead socket returns -1 in Bun. The file "dead" makes every write to the helper do that.
const connect = Bun.connect
Bun.connect = options => {
  const { open } = options.socket
  options.socket.open = socket => {
    const write = socket.write.bind(socket)
    socket.write = data => existsSync(process.env.TEST_DIR + "/dead") ? -1 : write(data)
    open(socket)
  }
  return connect(options)
}
`

const frame = (value: unknown) => {
  const body = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(4)
  head.writeUInt32LE(body.byteLength, 0)
  return Buffer.concat([head, body])
}
const ok = (request: Request, data: unknown = {}) => frame({ id: request.id, result: { success: true, data } })
async function until(done: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (done()) return true
  return done()
}

class Rig {
  // A Unix socket path is limited to about 104 bytes, so this is not under $TMPDIR.
  dir = mkdtempSync("/tmp/ic-conn-")
  sock = join(this.dir, "b", "interceptor-bridge.sock")
  conns: Conn[] = []
  onRequest = (request: Request): void => { request.conn.socket.write(ok(request)) }
  port = 0
  private server?: { stop(force?: boolean): void }
  private daemon?: Bun.Subprocess

  constructor() {
    for (const folder of ["b", "t", "home/Library/LaunchAgents"]) mkdirSync(join(this.dir, folder), { recursive: true })
    // A Full install, as far as the daemon can see: with no helper up, it asks launchd and waits.
    writeFileSync(join(this.dir, "home/Library/LaunchAgents/com.interceptor.bridge.plist"), "")
    writeFileSync(join(this.dir, "preload.ts"), PRELOAD)
  }

  helperUp() {
    const rig = this
    writeFileSync(join(this.dir, "b/interceptor-bridge.pid"), String(process.pid))
    this.server = Bun.listen<Conn>({
      unix: this.sock,
      socket: {
        open(socket) { socket.data = { socket, open: true, buffer: Buffer.alloc(0) }; rig.conns.push(socket.data) },
        data(socket, raw) {
          const conn = socket.data
          conn.buffer = Buffer.concat([conn.buffer, raw])
          while (conn.buffer.length >= 4 && conn.buffer.length >= 4 + conn.buffer.readUInt32LE(0)) {
            const end = 4 + conn.buffer.readUInt32LE(0)
            const { id, action } = JSON.parse(conn.buffer.subarray(4, end).toString())
            conn.buffer = conn.buffer.subarray(end)
            rig.onRequest({ id, action, conn })
          }
        },
        close(socket) { socket.data.open = false },
      },
    })
  }

  helperDown() {
    this.server?.stop(true)
    for (const file of ["interceptor-bridge.sock", "interceptor-bridge.pid"]) rmSync(join(this.dir, "b", file), { force: true })
  }

  async start() {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    this.port = probe.port
    probe.stop(true)
    this.daemon = Bun.spawn([process.execPath, "run", "--preload", join(this.dir, "preload.ts"), DAEMON, "--standalone"], {
      cwd: this.dir, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(this.dir, "home"), TMPDIR: join(this.dir, "t"), TEST_DIR: this.dir,
        INTERCEPTOR_TEMP: join(this.dir, "t"), INTERCEPTOR_BRIDGE_RUNTIME_DIR: join(this.dir, "b"), INTERCEPTOR_WS_PORT: String(this.port),
      },
    })
    // The file appears at bind(), a moment before listen(): ready means a connection is accepted.
    const accepts = () => Bun.connect({ unix: join(this.dir, "t/interceptor.sock"), socket: { data() {} } }).then(socket => { socket.end(); return true }, () => false)
    for (const end = Date.now() + 20_000; !await accepts(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`the daemon did not start: ${this.log()}`)
  }

  log = () => existsSync(join(this.dir, "t/interceptor.log")) ? readFileSync(join(this.dir, "t/interceptor.log"), "utf8") : ""

  /** One request over the CLI's socket. */
  async cli(sub: string, request: object = {}): Promise<Result> {
    const reply = Promise.withResolvers<Result>()
    let buffer = Buffer.alloc(0)
    const socket = await Bun.connect({
      unix: join(this.dir, "t/interceptor.sock"),
      socket: {
        data(_socket, raw) {
          buffer = Buffer.concat([buffer, raw])
          if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) reply.resolve(JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString()).result)
        },
        close() { reply.reject(new Error("the daemon closed the connection")) },
      },
    })
    socket.write(frame({ id: crypto.randomUUID(), action: { type: "macos_live", sub }, ...request }))
    try { return await reply.promise } finally { socket.end() }
  }

  /** One request over the WebSocket, as the CLI sends it. */
  async ws(sub: string): Promise<Result> {
    const reply = Promise.withResolvers<Result>()
    const token = wsCommandToken(readLockFile(join(this.dir, "t/interceptor.lock"))!.shutdownToken!)
    const socket = new WsClient(`ws://127.0.0.1:${this.port}`)
    socket.onopen = () => socket.send(JSON.stringify({ id: "one", action: { type: "macos_live", sub }, token }))
    socket.onmessage = event => { const got = JSON.parse(String(event.data)); if (got.id === "one") reply.resolve(got.result) }
    socket.onerror = () => reply.reject(new Error("WebSocket error"))
    try { return await reply.promise } finally { socket.close() }
  }

  /** One request that a command has a runtime agent delegate to the helper. */
  async delegate(sub: string): Promise<Result> {
    const contextId = "runtime:fixture", ready = Promise.withResolvers<void>()
    const agent = new WsClient(`ws://127.0.0.1:${this.port}`)
    let asked = ""
    agent.onopen = () => agent.send(JSON.stringify({ type: "native", contextId }))
    agent.onmessage = event => {
      const got = JSON.parse(String(event.data))
      if (got.type === "context_registered") ready.resolve()
      else if (got.action?.type === "native_delegate") { asked = got.id; agent.send(JSON.stringify({ type: "delegate", id: "two", action: got.action.action })) }
      else if (got.id === "two") agent.send(JSON.stringify({ id: asked, result: got.result }))
    }
    agent.onerror = () => ready.reject(new Error("WebSocket error"))
    try {
      await ready.promise
      return await this.cli(sub, { action: { type: "native_delegate", action: { type: "macos_live", sub } }, contextId })
    } finally {
      const closed = new Promise(resolve => { agent.onclose = resolve })
      agent.close()
      await closed
    }
  }

  async stop() {
    this.daemon?.kill("SIGTERM")
    if (this.daemon && !await until(() => this.daemon!.exitCode !== null || this.daemon!.signalCode !== null, 3000)) this.daemon.kill("SIGKILL")
    await this.daemon?.exited
    this.server?.stop(true)
    rmSync(this.dir, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform !== "darwin")("daemon connection to the helper", () => {
  let rig: Rig
  const setup = async (helper = true) => { rig = new Rig(); if (helper) rig.helperUp(); await rig.start() }
  afterEach(() => rig.stop())

  test("a request before the startup timer leaves one connection, and closing any other fails nothing", async () => {
    await setup()
    expect((await rig.cli("status")).success).toBe(true)
    await Bun.sleep(900) // the startup timer fires 500 ms after start
    rig.onRequest = request => {
      for (const conn of rig.conns) if (conn !== request.conn && conn.open) conn.socket.end()
      setTimeout(() => request.conn.socket.write(ok(request, { started: true })), 50)
    }
    expect(await rig.cli("start")).toEqual({ success: true, data: { started: true } })
    expect(rig.conns).toHaveLength(1)
  }, 40_000)

  test("requests that arrive together on a fresh daemon all succeed on one connection", async () => {
    await setup()
    const results = await Promise.all(Array.from({ length: 8 }, () => rig.cli("status")))
    expect(results.filter(result => result.success)).toHaveLength(8)
    await Bun.sleep(700)
    expect(rig.conns).toHaveLength(1)
  }, 40_000)

  test("a reply that is part-way in when the startup timer fires arrives whole", async () => {
    await setup()
    const text = "x".repeat(4000)
    rig.onRequest = request => {
      const reply = ok(request, { text })
      request.conn.socket.write(reply.subarray(0, 2000))
      setTimeout(() => request.conn.socket.write(reply.subarray(2000)), 1000)
    }
    expect(await rig.cli("status")).toEqual({ success: true, data: { text } })
  }, 40_000)

  test("a request that reconnected first leaves the reconnect timer nothing to do", async () => {
    await setup()
    await rig.cli("status")
    rig.conns[0].socket.end()
    expect(await until(() => rig.log().includes("bridge disconnected"))).toBe(true)
    expect((await rig.cli("status")).success).toBe(true)
    await Bun.sleep(2500) // the reconnect timer fires 2 s after the close
    expect(rig.conns).toHaveLength(2)
    expect(rig.conns.filter(conn => conn.open)).toHaveLength(1)
  }, 40_000)

  test("a helper that comes up while the daemon waits for it gets one connection", async () => {
    await setup(false)
    expect(await until(() => rig.log().includes("bridge recovery attempt"))).toBe(true)
    await Bun.sleep(125) // just past one 100 ms poll, so the request below lands before the next
    rig.helperUp()
    expect((await rig.cli("status")).success).toBe(true)
    await Bun.sleep(400)
    expect((await rig.cli("status")).success).toBe(true)
    expect(rig.conns).toHaveLength(1)
    expect(readFileSync(join(rig.dir, "swapped"), "utf8")).toContain("launchctl")
  }, 40_000)

  test("a socket file left by a dead helper still gets an answer, and the next helper is found", async () => {
    rig = new Rig()
    const dead = Bun.spawn([process.execPath, "-e", `Bun.listen({ unix: ${JSON.stringify(rig.sock)}, socket: { data() {} } }); setInterval(() => {}, 1000)`])
    expect(await until(() => existsSync(rig.sock))).toBe(true)
    dead.kill("SIGKILL")
    await dead.exited
    expect(existsSync(rig.sock)).toBe(true)
    await rig.start()
    expect(await rig.cli("status")).toMatchObject({ success: false, code: "bridge_unreachable" })
    rmSync(rig.sock)
    rig.helperUp()
    expect((await rig.cli("status")).success).toBe(true)
  }, 40_000)

  // The CLI, a WebSocket client and a runtime agent each get their answer from different code.
  test("a refusal, a lost request and an unreachable helper are told apart on every route", async () => {
    await setup()
    const routes: ((sub: string) => Promise<Result>)[] = [sub => rig.cli(sub), sub => rig.ws(sub), sub => rig.delegate(sub)]
    rig.onRequest = request => {
      if (request.action.sub === "status") request.conn.socket.write(ok(request))
      else if (request.action.sub === "refuse") request.conn.socket.write(frame({ id: request.id, result: { success: false, error: "bad key" } }))
      else request.conn.socket.end()
    }
    for (const send of routes) {
      const refused = await send("refuse")
      expect(refused).toEqual({ success: false, error: "bad key" })

      // Its own connection closes: it fails now, not at the 15 s timeout.
      const asked = Date.now()
      const lost = await send("start")
      expect(Date.now() - asked).toBeLessThan(10_000)
      expect(lost).toMatchObject({ success: false, code: "bridge_lost" })
      expect(lost.error).toStartWith("bridge disconnected while handling 'macos_live': no reply was received")
      expect(lost.error).not.toMatch(/exited or crashed|reconnects as soon as|restarts it/)

      // The helper itself never went away.
      expect((await send("status")).success).toBe(true)
    }
    rig.helperDown()
    expect(await until(() => rig.conns.every(conn => !conn.open))).toBe(true)
    for (const send of routes) expect(await send("start")).toMatchObject({ success: false, code: "bridge_unreachable" })
  }, 60_000)

  test("a write that fails says the outcome is not known, on every route", async () => {
    await setup()
    expect((await rig.cli("status")).success).toBe(true)
    writeFileSync(join(rig.dir, "dead"), "")
    for (const send of [() => rig.cli("start"), () => rig.ws("start"), () => rig.delegate("start")]) {
      expect(await send()).toEqual({ success: false, code: "bridge_lost", error: "bridge connection lost" })
    }
  }, 40_000)
})
