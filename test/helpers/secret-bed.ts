// The real daemon in a folder of its own. The vault, the approval window, the registration box and the browsers are played
// by the test: no keychain is read or written, and nothing here can reach the installed helper app or ~/.interceptor.
import { createConnection, createServer } from "node:net"
// Not the global one: a test file that ran before may have put a DOM emulator's in its place.
import { WebSocket } from "ws"
import { browserProof } from "../../daemon/lifecycle"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

type Json = Record<string, any>
const DAEMON = fileURLToPath(new URL("../../daemon/index.ts", import.meta.url))
const freePort = (): number => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port as number; s.stop(true); return p }
const frame = (value: unknown): Buffer => { const body = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(4); head.writeUInt32LE(body.length); return Buffer.concat([head, body]) }
/** Calls `each` for every whole message that arrives. */
const frames = (each: (message: Json) => void) => { let buffer = Buffer.alloc(0); return (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) { const end = 4 + buffer.readUInt32LE(), message = JSON.parse(buffer.subarray(4, end).toString()); buffer = buffer.subarray(end); each(message) } } }

export async function secretBed() {
  // Short: a Unix socket path has a limit of 104 characters.
  const root = mkdtempSync("/tmp/ic-secret-"), port = freePort()
  const vault = new Map<string, string>()
  const play = {
    /** What the person does in the approval window, and in the registration box. */
    gate: async (_: Json): Promise<Json> => ({ ok: true }),
    box: (_: Json): Json => ({ cancelled: true }),
    /** While the vault is being read. */
    onRead: async (): Promise<void> => {},
    /** After the vault has a new value, and before it says so. */
    slowSet: async (): Promise<void> => {},
    url: "https://site.example/login",
    /** The tab that every look finds, and the origin of the frame that is asked. */
    tab: undefined as number | undefined,
    /** What the browser and the helper app say to a delivery; undefined is no answer at all. */
    says: { success: true, data: {} } as Json | undefined,
    frame: undefined as string | undefined,
    /** An extension from before the origin was part of the answer. */
    older: false,
  }
  const answer = async (a: Json): Promise<Json> => {
    if (a.type === "macos_auth") return { success: true, data: await play.gate(a) }
    if (a.type === "macos_apps") return { success: true, data: [{ pid: 4242, name: "Notes", bundleId: "com.example.notes" }] }
    if (a.type === "macos_type") return play.says ?? new Promise(() => {})
    if (a.type !== "macos_secrets") return { success: false, error: "not played by this test" }
    const missing = { success: false, error: `secret '${a.name}' not found` }
    switch (a.sub) {
      case "register": return { success: true, data: play.box(a) }
      case "set": vault.set(a.name, a.value); await play.slowSet(); return { success: true, data: { stored: true } }
      case "get": await play.onRead(); return vault.has(a.name) ? { success: true, data: { value: vault.get(a.name) } } : missing
      case "delete": return vault.delete(a.name) ? { success: true, data: { deleted: true } } : missing
      default: return { success: true, data: { dataProtection: true } }
    }
  }
  const bridge = createServer(socket => { socket.on("error", () => {}); socket.on("data", frames(({ id, action }) => { void answer(action).then(result => socket.write(frame({ id, result }))) })) })
  await new Promise<void>(resolve => bridge.listen(join(root, "interceptor-bridge.sock"), resolve))
  writeFileSync(join(root, "interceptor-bridge.pid"), String(process.pid))
  // The login keychain is the daemon's second vault; here it is always empty. And there is no phone: the first answer of the real
  // simctl or devicectl can take longer than a test may.
  const boot = `process.argv.push("--standalone");const spawn=Bun.spawn;Bun.spawn=(a,...more)=>spawn(a[0]==="/usr/bin/xcrun"?["/usr/bin/false"]:a,...more);Object.defineProperty(Bun,"secrets",{value:{set:async()=>{},get:async()=>null,delete:async()=>false}});await import(${JSON.stringify(DAEMON)})`
  const env: Record<string, string | undefined> = { ...process.env, HOME: root, INTERCEPTOR_TEMP: root, INTERCEPTOR_BRIDGE_RUNTIME_DIR: root, INTERCEPTOR_WS_PORT: String(port), INTERCEPTOR_IPC_PORT: String(freePort()), INTERCEPTOR_DATA_DIR: root, INTERCEPTOR_CONFIG: join(root, "config.json"), INTERCEPTOR_SECRETS_META: join(root, "secrets.json"), INTERCEPTOR_EVENTS_PATH: join(root, "events.jsonl") }
  const daemon = Bun.spawn([process.execPath, "-e", boot], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env })
  const token = (): string => JSON.parse(readFileSync(join(root, "interceptor.lock"), "utf8")).shutdownToken
  for (const end = Date.now() + 15_000; !existsSync(join(root, "interceptor.sock")); await Bun.sleep(20)) if (daemon.exitCode !== null || Date.now() > end) throw new Error("the daemon did not start")

  return {
    root, vault, play, env,
    /** A browser profile under this name, which has proven itself unless the test says no. `got` is every action it was sent. */
    async browser(contextId: string, proven = true) {
      const got: Json[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}`)
      await new Promise<void>((resolve, reject) => {
        ws.onerror = () => reject(new Error("the browser could not connect"))
        ws.onopen = () => ws.send(JSON.stringify({ type: "extension", contextId, version: "0.0.0-test", ...(proven ? { proof: browserProof(token()) } : {}) }))
        ws.onmessage = (event: { data: unknown }) => {
          const m = JSON.parse(String(event.data))
          if (m.type === "context_registered") resolve()
          if (!m.id || !m.action) return
          got.push(m.action)
          if (m.action.type === "input_text") { if (play.says) ws.send(JSON.stringify({ id: m.id, result: play.says })); return }
          ws.send(JSON.stringify({ id: m.id, result: { success: true, data: m.action.type === "page_info" ? { url: play.url, ...(play.older ? {} : { origin: m.action.frameId ? play.frame : new URL(play.url).origin }) } : {}, tabId: play.tab } }))
        }
      })
      return { got, ws, close: () => new Promise<void>(resolve => { ws.on("close", () => resolve()); ws.close() }) }
    },
    /** One command, the way the CLI sends it. */
    send: (action: Json, contextId?: string) => new Promise<Json>((resolve, reject) => {
      const socket = createConnection(join(root, "interceptor.sock"))
      socket.on("error", reject)
      socket.on("connect", () => socket.write(frame({ id: "t", action, contextId, vaultToken: token() })))
      socket.on("data", frames(message => { resolve(message.result); socket.destroy() }))
    }),
    /** What the daemon wrote about its secrets; nothing before it stored one. */
    meta: (): Json => existsSync(join(root, "secrets.json")) ? JSON.parse(readFileSync(join(root, "secrets.json"), "utf8")).secrets : {},
    async close() { daemon.kill("SIGTERM"); await daemon.exited; bridge.close(); rmSync(root, { recursive: true, force: true }) },
  }
}
