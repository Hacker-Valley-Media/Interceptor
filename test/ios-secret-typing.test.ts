import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { captureShell } from "./helpers/shell-capture"

const path = (file: string) => JSON.stringify(fileURLToPath(new URL("../" + file, import.meta.url)))

// A real daemon in its own folder, a stand-in phone on its WebSocket, and a vault that records every read.
// Both ends report themselves as Linux, so the daemon never looks for the installed Mac helper.
test.skipIf(process.platform === "win32")("a secret typed by ref stays in the vault for an outdated helper, and never reaches an element the ref came to name later", () => {
  const root = mkdtempSync(join(tmpdir(), "ios-secret-"))
  try {
    const script = `
      const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs")
      const { createServer } = await import("node:net")
      Object.defineProperty(process, "platform", { value: "linux" })
      const root = ${JSON.stringify(root)}, udid = "00000000-0000000000000001", device = "ios:" + udid
      const probe = createServer(); await new Promise(r => probe.listen(0, "127.0.0.1", r)); const port = probe.address().port; await new Promise(r => probe.close(r))
      Object.assign(process.env, { HOME: root, INTERCEPTOR_TEMP: root, INTERCEPTOR_BRIDGE_RUNTIME_DIR: root, INTERCEPTOR_WS_PORT: String(port),
        INTERCEPTOR_SECRETS_META: root + "/metadata.json", INTERCEPTOR_IOS_STATE_PATH: root + "/state.json", INTERCEPTOR_IOS_SECRETS_PATH: root + "/runner-secrets.json" })
      writeFileSync(root + "/metadata.json", JSON.stringify({ version: 1, secrets: { fixture: { createdAt: 1, gate: "none", reuseSeconds: 0, targets: ["ios"], releases: 0 } } }))
      const daemonCode = 'process.argv.push("--standalone"); Object.defineProperty(process, "platform", { value: "linux" });'
        + 'const { appendFileSync, existsSync } = await import("node:fs"); Object.defineProperty(Bun, "secrets", { value: { async get() { appendFileSync(' + JSON.stringify(root + "/vault-reads") + ', "read "); while (existsSync(' + JSON.stringify(root + "/vault-slow") + ')) await Bun.sleep(10); return "synthetic" } } });'
        + "await import(" + JSON.stringify(${path("daemon/index.ts")}) + ")"
      const daemon = Bun.spawn([process.execPath, "-e", daemonCode], { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "inherit" })
      try {
        for (let i = 0; i < 400 && !existsSync(root + "/interceptor.sock"); i++) { if (daemon.exitCode !== null) throw Error("daemon exited " + daemon.exitCode); await Bun.sleep(25) }
        const { sendCommand } = await import(${path("cli/transport.ts")})
        const { getOrCreateRunnerSecret, runnerProof } = await import(${path("daemon/ios/state.ts")})
        // The device's secret is made after the daemon started, so the daemon opens no listener on this Mac's VPN address.
        const secret = getOrCreateRunnerSecret(udid)
        let target = { bundleId: "com.example.fixture", type: 49, label: "Passcode", identifier: "code" }
        // "current" refuses a ping that has already expired; "old" answers it.
        const phone = (helper) => new Promise((resolve, reject) => {
          const ops = [], ws = new WebSocket("ws://127.0.0.1:" + port)
          ws.onerror = () => reject(Error("phone could not connect"))
          ws.onopen = () => { const ts = Date.now(), nonce = crypto.randomUUID()
            ws.send(JSON.stringify({ type: "ios", udid, launchedBy: "device", ts, nonce, proof: runnerProof(secret, udid, ts, nonce) })) }
          ws.onmessage = (event) => {
            const m = JSON.parse(event.data)
            if (m.type === "ios") { m.ok ? resolve({ ws, ops }) : reject(Error(m.error)); return }
            ops.push(m.text === undefined ? m.op : m.op + " " + m.text)
            const result = m.op === "source" ? { success: true, data: { type: "SecureTextField", label: "Passcode", enabled: true, visible: true, rect: { x: 0, y: 0, width: 10, height: 10 }, target } }
              : m.op === "ping" && helper === "current" ? { success: false, error: "expired before it ran; nothing was done" } : { success: true }
            ws.send(JSON.stringify({ id: m.id, result }))
          }
        })
        const send = async (action) => (await sendCommand(action, undefined, device)).result
        const reads = () => existsSync(root + "/vault-reads") ? readFileSync(root + "/vault-reads", "utf8") : ""
        const old = await phone("old")
        const tree = await send({ type: "ios_tree" })
        const byRef = { type: "ios_type", ref: "e1", secret: "fixture" }
        const refused = [await send(byRef), await send({ ...byRef, bundleId: target.bundleId })]
        const readsWhenRefused = reads(), oldOps = [...old.ops]
        // The phone drops its connection, and dials back with a current helper while the caller waits.
        old.ws.close()
        for (let i = 0; i < 400 && !readFileSync(root + "/interceptor-events.jsonl", "utf8").includes("ios_reconnecting"); i++) await Bun.sleep(25)
        const waiting = send(byRef)
        await Bun.sleep(200)
        const readsWhileAway = reads(), current = await phone("current")
        const typed = await waiting
        const readsWhenTyped = reads(), ops = current.ops.splice(0)
        // While the vault is being read, another tree read gives e1 to a field in a second app.
        writeFileSync(root + "/vault-slow", "")
        const moved = send(byRef)
        for (let i = 0; i < 400 && reads() === readsWhenTyped; i++) await Bun.sleep(25)
        target = { ...target, bundleId: "com.example.second" }
        await send({ type: "ios_tree" })
        rmSync(root + "/vault-slow")
        writeFileSync(root + "/result.json", JSON.stringify({ tree, refused, readsWhenRefused, oldOps, readsWhileAway, typed, readsWhenTyped, ops, moved: await moved, opsWhenMoved: current.ops }))
        current.ws.close()
      } finally { daemon.kill("SIGTERM"); await daemon.exited }
      process.exit(0)
    `
    const child = captureShell(process.execPath, ["-e", script], { timeout: 50_000 })
    expect(child.status, child.stderr).toBe(0)
    const r = JSON.parse(readFileSync(join(root, "result.json"), "utf8"))
    expect(r.tree).toMatchObject({ success: true })
    for (const reply of r.refused) {
      expect(reply.success).toBe(false)
      expect(reply.error).toContain("interceptor ios setup")
    }
    expect(r.readsWhenRefused).toBe("")
    expect(r.oldOps).toEqual(["source", "ping"])
    expect(r.readsWhileAway).toBe("")
    expect(r.typed).toEqual({ success: true, data: { typed: "synthetic".length } })
    expect(r.readsWhenTyped).toBe("read ")
    expect(r.ops).toEqual(["ping", "element", "keys synthetic"])
    expect(r.moved.success).toBe(false)
    expect(r.moved.error).toContain("different element")
    expect(r.opsWhenMoved).toEqual(["source"])
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 60_000)
