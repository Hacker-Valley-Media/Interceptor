// Stand-in for the browser extension in test/macro-daemon.test.ts. A separate
// process, so the test file's DOM shims never touch the socket. Registers as an
// extension, answers every forwarded action with success, and speaks JSON lines:
//   stdin  {"send": <frame>}      send a frame on the registered socket
//          {"stranger": <frame>}  send a frame on a socket that never registered
//   stdout {"ready":true} | {"reply": <macro_reply frame>} | {"forwarded": {action, tabId}} | {"stranger": <first reply>}
const port = process.env.FAKE_EXT_WS_PORT
if (!port) throw new Error("FAKE_EXT_WS_PORT is required")
const out = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + "\n") }

let ws: WebSocket
let registered = false
// The daemon's socket file appears before its WebSocket listener, so keep connecting until it answers.
const connect = (): void => {
  ws = new WebSocket(`ws://127.0.0.1:${port}`)
  ws.onerror = () => {}
  ws.onclose = () => { if (!registered) setTimeout(connect, 200); else process.exit(0) }
  ws.onopen = () => ws.send(JSON.stringify({ type: "extension", contextId: "macro-test", version: "0.0.0-test" }))
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data))
    if (m.type === "context_registered") { registered = true; out({ ready: true }); return }
    if (m.type === "macro_reply") { out({ reply: m }); return }
    if (m.id && m.action) {
      out({ forwarded: { action: m.action, tabId: m.tabId } })
      ws.send(JSON.stringify({ id: m.id, result: { success: true, data: [] } }))
    }
  }
}
connect()

const lines = require("node:readline").createInterface({ input: process.stdin })
lines.on("line", (line: string) => {
  const cmd = JSON.parse(line)
  if (cmd.send) ws.send(JSON.stringify(cmd.send))
  if (cmd.stranger) {
    const s = new WebSocket(`ws://127.0.0.1:${port}`)
    s.onerror = () => {}
    s.onopen = () => s.send(JSON.stringify(cmd.stranger))
    s.onmessage = (e) => { out({ stranger: JSON.parse(String(e.data)) }); s.close() }
  }
})
