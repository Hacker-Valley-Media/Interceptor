// Stand-in for the browser extension in test/macro-daemon.test.ts. It registers with the daemon and answers
// every forwarded action with success after FAKE_EXT_DELAY_MS, so a macro step stays in flight for a known
// time. Writes {"ready":true} when registered and {"action": <type>, "payload": <the whole action>} for each action it answers.
const port = process.env.FAKE_EXT_WS_PORT
if (!port) throw new Error("FAKE_EXT_WS_PORT is required")
const delay = Number(process.env.FAKE_EXT_DELAY_MS ?? 1500)
const out = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + "\n") }

let registered = false
// The daemon's socket file appears before its WebSocket listener, so keep connecting until it answers.
const connect = (): void => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  ws.onerror = () => {}
  ws.onclose = () => { if (!registered) setTimeout(connect, 200); else process.exit(0) }
  ws.onopen = () => ws.send(JSON.stringify({ type: "extension", contextId: "macro-test", version: "0.0.0-test" }))
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data))
    if (m.type === "context_registered") { registered = true; out({ ready: true }); return }
    if (m.id && m.action) {
      out({ action: m.action.type, payload: m.action })
      setTimeout(() => ws.send(JSON.stringify({ id: m.id, result: { success: true, data: [] } })), delay)
    }
  }
}
connect()
