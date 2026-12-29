// A place to run macros for real: the real CLI and daemon in a folder of their own, with a page, a helper app with a
// pill, and an agent that are played by the test. Nothing here can reach the installed helper app or ~/.interceptor.
import { connect as connectTo, createServer, type Server } from "node:net"
// Not the global one: a test file that ran before may have put a DOM emulator's in its place.
import { WebSocket } from "ws"
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="
const GONE = { success: false, delivered: false, error: "no control has exactly that role and name; nothing was sent. Use the control's full name as the page read shows it, or its ref." }
const freePort = (): number => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port as number; s.stop(true); return p }

export type Show = { id: string; pid: number; control: string; phase: string; line: string; step: number; steps?: number; total: number; record?: string; ask?: { id: string; kind: string; line: string; yes: string; detail?: string; fields?: Array<{ id: string; label: string; value: string }>; now?: { picture?: string } } }
export type Ran = { code: number; out: string; err: string; all: string }

/** `daemonArgs` are for the program that runs the daemon, before its file. */
export async function macroBed(daemonArgs: string[] = []) {
  // Short: a Unix socket path has a limit of 104 characters.
  const TEMP = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "ic-macro-"))
  const DATA = join(TEMP, "data"), MACROS = join(DATA, "macros"), BIN = join(TEMP, "bin")
  for (const dir of [MACROS, BIN]) mkdirSync(dir, { recursive: true })
  const wsPort = freePort()
  const env: Record<string, string | undefined> = {
    ...process.env, INTERCEPTOR_TEMP: TEMP, INTERCEPTOR_BRIDGE_RUNTIME_DIR: TEMP, INTERCEPTOR_WS_PORT: String(wsPort), INTERCEPTOR_IPC_PORT: String(freePort()), INTERCEPTOR_DATA_DIR: DATA,
    INTERCEPTOR_CONFIG: join(DATA, "config.json"), INTERCEPTOR_TIMEOUT: "10000", INTERCEPTOR_GROUP: undefined, PATH: `${BIN}${delimiter}${process.env.PATH}`,
  }
  // The shell that runs the tests may belong to an agent session.
  for (const key of ["INTERCEPTOR_SESSION_ID", "MAESTRO_COWORKING_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID", "CODEX_THREAD_ID"]) env[key] = undefined
  writeFileSync(join(DATA, "config.json"), JSON.stringify({ live: { harness: "claude" } }))

  // ---- the page
  const page = {
    url: "https://harbor.example/expenses/new", text: "New expense", controls: [] as string[], log: [] as Array<{ kind: string; on?: string; text?: string; at: number }>,
    /** How long the page takes for a click or a typed value. */
    slowMs: 0, screenshots: true,
    /** Frames the page paints in 300 ms: 0 while its window is covered. */
    frames: 0, tabs: [7, 8], showing: 7, tab: 7, managed: [] as Array<{ id: number; url: string; managed: boolean; group: string | null }>, seen: [] as string[], actions: [] as Array<Record<string, any>>,
    /** Answers the test plays itself, before the ones below. */
    also: undefined as undefined | ((a: Record<string, any>, tab?: number) => unknown),
    /** Which connected browser each action went to, in order. */
    went: [] as string[],
    reset() { this.controls = ["textbox:Merchant", "textbox:Amount", "button:Meals", "button:Submit expense"]; this.text = "New expense"; this.log = []; this.slowMs = 0; this.screenshots = true; this.frames = 0; this.tabs = [7, 8]; this.showing = 7; this.tab = 7; this.managed = []; this.seen = []; this.actions = []; this.went = [] },
  }
  page.reset()
  async function act(a: Record<string, any>, tab?: number): Promise<unknown> {
    page.seen.push(a.type)
    const own = page.also?.(a, tab)
    if (own !== undefined) return own
    page.actions.push(a)
    const target = `${a.role}:${a.name}`
    switch (a.type) {
      case "find_and_click": case "find_and_type":
        if (!page.controls.includes(target)) return GONE
        await Bun.sleep(page.slowMs)
        page.log.push({ kind: a.type === "find_and_click" ? "click" : "type", on: target, text: a.inputText, at: Date.now() })
        if (/Submit|Send for/.test(target)) page.text = "Sent for approval. Report 2291"
        return { success: true, data: "done" }
      case "page_info": return { success: true, data: { url: page.url }, tabId: page.tab }
      case "screenshot": return page.screenshots ? { success: true, data: { dataUrl: `data:image/jpeg;base64,${JPEG}`, width: 1, height: 1 } } : { success: false, error: "dom render returned no data" }
      case "wait_condition": { const met = page.text.includes(a.text); return met ? { success: true, data: { met, observed: "found" } } : { success: false, error: "timed out", data: { met: false } } }
      case "get_a11y_tree": return { success: true, data: page.controls.map((c, i) => `[e${i + 1}] ${c.split(":")[0]} "${c.slice(c.indexOf(":") + 1)}"`).join("\n") }
      case "painted_frames": return { success: true, data: { frames: page.frames, ms: 300 } }
      case "window_list": return { success: true, data: [{ id: 1, state: "normal", left: 10, top: 20, width: 1280, height: 860, tabs: page.tabs.map(id => ({ id, title: "New expense", active: id === page.showing })) }] }
      case "window_create": page.tabs = [a.moveTabId]; return { success: true, data: { windowId: 1 } }
      case "tab_list": return { success: true, data: page.managed }
      case "tab_close": page.managed = page.managed.filter(t => t.id !== a.tabId); return { success: true }
      case "tab_create": page.log.push({ kind: "open", text: a.url, at: Date.now() }); return { success: true, data: { tabId: 7, url: a.url } }
      default: return { success: true, data: [] }
    }
  }

  // ---- the helper app
  const pill = {
    /** False: the helper app answers that it cannot show a pill. */
    /** The helper app sees the browser's window, 55, and can take its picture. */
    screen: false, films: [] as Array<Record<string, any>>, onShot: undefined as undefined | (() => void),
    up: true, liveAnswering: false as boolean | undefined, shows: [] as Show[],
    /** It is there and gives no answer to what it is shown. */
    mute: false,
    /** Answers the test plays itself, before the ones below. */
    also: undefined as undefined | ((a: Record<string, any>) => unknown),
    /** What the person clicks when a question comes up. */
    click: undefined as undefined | ((q: NonNullable<Show["ask"]>, s: Show) => Record<string, unknown> | undefined),
    reset() { this.screen = false; this.films = []; this.onShot = undefined; this.up = true; this.mute = false; this.liveAnswering = false; this.shows = []; this.click = undefined },
    last(): Show | undefined { return this.shows.at(-1) },
  }
  const asked = new Set<string>()
  const order = (s: Pick<Show, "control">, line: Record<string, unknown>): void => appendFileSync(s.control, `${JSON.stringify(line)}\n`)
  const bridge: Server = createServer(socket => {
    let buffer = Buffer.alloc(0)
    socket.on("error", () => {})
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
        const length = buffer.readUInt32LE(), { id, action } = JSON.parse(buffer.subarray(4, 4 + length).toString())
        buffer = buffer.subarray(4 + length)
        let result: unknown = { success: false, error: "not played by this test" }
        if (action.type === "macos_macro" && action.sub === "status") result = { success: true, data: { liveAnswering: pill.liveAnswering } }
        if (action.type === "macos_macro" && action.sub === "show") {
          pill.shows.push(action)
          if (pill.mute) continue
          result = { success: true, data: { shown: pill.up } }
          if (pill.up && action.ask && !asked.has(action.ask.id) && pill.click) {
            asked.add(action.ask.id)
            const line = pill.click(action.ask, action)
            if (line) setTimeout(() => order(action, { ask: action.ask.id, ...line }), 30)
          }
        }
        if (pill.screen && action.type === "macos_macro" && action.sub === "front") result = { success: true, data: { windows: [{ app: "Google Chrome", bundleId: "com.google.Chrome", pid: 9, windowId: 55, title: "New expense - Google Chrome", bounds: { x: 10, y: 20, w: 1280, h: 860 } }] } }
        if (pill.screen && action.type === "macos_screenshot") { pill.onShot?.(); result = { success: true, data: { dataUrl: `data:image/jpeg;base64,${JPEG}`, width: 1, height: 1 } } }
        if (action.type === "macos_stream") {
          pill.films.push(action)
          const filePath = join(TEMP, "film.mp4")
          if (action.recordOp === "stop") writeFileSync(filePath, "not really a film")
          result = { success: true, data: action.recordOp === "stop" ? { sid: "s1", duration: 60, artifact: { filePath } } : { sid: "s1" } }
        }
        void Promise.resolve(pill.also?.(action) ?? result).then(answer => {
          const body = Buffer.from(JSON.stringify({ id, result: answer })), header = Buffer.alloc(4)
          header.writeUInt32LE(body.length)
          socket.write(Buffer.concat([header, body]))
        })
      }
    })
  })
  if (process.platform !== "win32") await new Promise<void>(resolve => bridge.listen(join(TEMP, "interceptor-bridge.sock"), resolve))
  writeFileSync(join(TEMP, "interceptor-bridge.pid"), String(process.pid))

  // ---- the agent: it answers with `target`, and leaves a mark when it is asked
  const agent = (target: string | null, words?: Record<string, unknown>): void => {
    const said = JSON.stringify(JSON.stringify(words ?? { target }))
    writeFileSync(join(BIN, "claude"), `#!/bin/sh\ncat > "${TEMP}/asked"\necho '{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}'\nprintf '%s\\n' '{"type":"result","is_error":false,"result":${said}}'\n`)
    chmodSync(join(BIN, "claude"), 0o755)
    rmSync(join(TEMP, "asked"), { force: true })
  }
  agent(null)

  // ---- the daemon, and the page's connection to it
  const daemon = Bun.spawn(["bun", "run", ...daemonArgs, "daemon/index.ts", "--", "--standalone"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  const until = async (is: () => unknown, ms = 15_000): Promise<boolean> => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (is()) return true; return !!is() }
  if (!await until(() => existsSync(join(TEMP, "interceptor.pid")) || daemon.exitCode !== null) || daemon.exitCode !== null) throw new Error("the daemon did not start")
  /** What the daemon answers a ping that comes in over native messaging from this origin. */
  const pong = async (origin?: string): Promise<Record<string, unknown>> => {
    const host = process.platform === "win32" ? connectTo(Number(env.INTERCEPTOR_IPC_PORT), "127.0.0.1") : connectTo(join(TEMP, "interceptor.sock"))
    const frame = (message: unknown): Buffer => { const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4); header.writeUInt32LE(body.length); return Buffer.concat([header, body]) }
    try {
      return await new Promise((resolve, reject) => {
        host.on("error", reject)
        host.on("data", (raw: Buffer) => resolve(JSON.parse(raw.subarray(4).toString())))
        host.write(Buffer.concat([frame({ type: "native-relay", origin }), frame({ type: "ping" })]))
      })
    } finally { host.destroy() }
  }
  /** A browser profile that is connected under this name. All of them show the one page. It proves that it runs our extension only with `proof`. */
  const browser = async (contextId: string, proof?: unknown): Promise<WebSocket> => {
    let ws: WebSocket, ready = false
    const connect = (): void => {
      ws = new WebSocket(`ws://127.0.0.1:${wsPort}`)
      ws.onclose = () => { if (!ready) setTimeout(connect, 100) }
      ws.onopen = () => ws.send(JSON.stringify({ type: "extension", contextId, version: "0.0.0-test", proof }))
      ws.onmessage = async (event: { data: unknown }) => {
        const m = JSON.parse(String(event.data))
        if (m.type === "context_registered") { ready = true; return }
        if (!m.id || !m.action) return
        page.went.push(contextId)
        ws.send(JSON.stringify({ id: m.id, result: await act(m.action, m.tabId) }))
      }
    }
    connect()
    if (!await until(() => ready)) throw new Error("the page never connected")
    return ws!
  }
  const gone = (it: WebSocket): Promise<unknown> => { it.close(); return new Promise(r => { if (it.readyState === 3) r(0); else it.on("close", r) }) }
  let ws = await browser("macro-bed")

  const start = (args: string[], extra: Record<string, string | undefined> = {}) => Bun.spawn([process.execPath, "run", "cli/index.ts", ...args], { env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const ended = async (p: ReturnType<typeof start>): Promise<Ran> => {
    const [out, err] = await Promise.all([Bun.readableStreamToText(p.stdout), Bun.readableStreamToText(p.stderr)])
    return { code: await p.exited, out, err, all: out + err }
  }
  return {
    TEMP, DATA, MACROS, env, page, pill, agent, order, daemon, until, start, ended,
    pong, browser, gone,
    /** One more browser, for as long as `during` takes. */
    async with(contextId: string, during: () => Promise<void>, proof?: unknown) { const other = await browser(contextId, proof); try { await during() } finally { await gone(other) } },
    /** Another browser in place of the usual one. */
    async alone(contextId: string, during: () => Promise<void>, proof?: unknown) { await gone(ws); ws = await browser(contextId, proof); try { await during() } finally { await gone(ws); ws = await browser("macro-bed") } },
    /** Something the page's recorder saw. */
    tell: (event: Record<string, unknown>) => ws.send(JSON.stringify({ type: "event", ...event })),
    cli: (args: string[], extra?: Record<string, string | undefined>) => ended(start(args, extra)),
    write: (name: string, text: string) => writeFileSync(join(MACROS, `${name}.plan`), text, { mode: 0o600 }),
    read: (name: string) => readFileSync(join(MACROS, name), "utf8"),
    askedAgent: () => existsSync(join(TEMP, "asked")) ? readFileSync(join(TEMP, "asked"), "utf8") : undefined,
    records: () => existsSync(join(DATA, "records")) ? readdirSync(join(DATA, "records")).filter(f => /-[0-9a-f]{8}$/.test(f)).sort() : [],
    active: () => existsSync(join(DATA, "active")) ? readdirSync(join(DATA, "active")) : [],
    async close() {
      ws.close()
      daemon.kill("SIGTERM")
      await daemon.exited
      bridge.close()
      rmSync(TEMP, { recursive: true, force: true })
    },
  }
}
