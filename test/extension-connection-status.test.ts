import { afterEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { ConnectionSnapshot } from "../extension/src/background/transport"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

type RuntimeListener = (message: any, sender: any, sendResponse: (response: unknown) => void) => boolean | void

class FakePort {
  messageListeners: Array<(message: any) => void> = []
  disconnectListeners: Array<() => void> = []
  sent: unknown[] = []
  onMessage = { addListener: (listener: (message: any) => void) => this.messageListeners.push(listener) }
  onDisconnect = { addListener: (listener: () => void) => this.disconnectListeners.push(listener) }
  postMessage = (message: unknown) => { this.sent.push(message) }
  disconnect = () => { for (const listener of [...this.disconnectListeners]) listener() }
  receive(message: unknown): void { for (const listener of [...this.messageListeners]) listener(message) }
}

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void | Promise<void>) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(readonly url: string) { FakeWebSocket.instances.push(this) }
  send(data: string): void { this.sent.push(data) }
  close(): void { this.readyState = FakeWebSocket.CLOSED; this.onclose?.() }
}

const originalChrome = (globalThis as { chrome?: unknown }).chrome

function installChrome(options: { port?: FakePort; safariReply?: unknown } = {}): { listeners: RuntimeListener[]; chrome: Record<string, any> } {
  const listeners: RuntimeListener[] = []
  const addListener = () => {}
  const runtime: Record<string, any> = {
    id: "gomcpnagjjlhehnkoobkjgnkbleiooed",
    getManifest: () => ({ version: "0.26.6" }),
    onMessage: { addListener: (listener: RuntimeListener) => listeners.push(listener) },
  }
  if (options.port) runtime.connectNative = () => options.port
  if (options.safariReply) {
    runtime.sendNativeMessage = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return options.safariReply
    }
  }
  const chrome = {
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
    runtime,
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener },
    },
    scripting: { unregisterContentScripts: async () => {}, registerContentScripts: async () => {} },
    tabs: { onActivated: { addListener }, onCreated: { addListener }, onRemoved: { addListener } },
    webNavigation: { getFrame: async () => undefined, onCommitted: { addListener }, onCompleted: { addListener } },
  }
  ;(globalThis as { chrome: unknown }).chrome = chrome
  return { listeners, chrome }
}

async function transport() {
  return import("../extension/src/background/transport")
}

afterEach(async () => {
  ;(await transport()).resetTransportForTesting()
  FakeWebSocket.instances = []
  if (originalChrome === undefined) delete (globalThis as { chrome?: unknown }).chrome
  else (globalThis as { chrome?: unknown }).chrome = originalChrome
})

describe("extension connection snapshots", () => {
  test("reports initial native connection work as connecting", async () => {
    installChrome({ port: new FakePort() })
    const module = await transport()
    module.connectToHost()
    expect(module.connectionSnapshot()).toEqual({ state: "connecting" })
  })

  test("reports a native handshake as connected", async () => {
    const port = new FakePort()
    installChrome({ port })
    const module = await transport()
    module.connectToHost()
    port.receive({ type: "pong" })
    expect(module.connectionSnapshot()).toEqual({ state: "connected", transport: "native" })
  })

  test("reports a registered WebSocket as connected and clears native failure", async () => {
    const { chrome } = installChrome({ port: new FakePort() })
    const module = await transport()
    module.connectToHost()
    chrome.runtime.lastError = { message: "native host failed" }
    module.nativePort?.disconnect()
    module.configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
    module.connectWsChannel()
    const socket = FakeWebSocket.instances[0]
    socket.readyState = FakeWebSocket.OPEN
    await socket.onopen?.()
    socket.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main" }) })
    expect(module.connectionSnapshot()).toEqual({ state: "connected", transport: "websocket" })
  })

  test("reports a registered Safari native relay as connected", async () => {
    installChrome({ safariReply: { connected: true, messages: [{ type: "context_registered", contextId: "safari" }] } })
    const module = await transport()
    module.configureTransport({ contextId: "safari", safariNativeRelay: true })
    module.connectSafariNativeRelayChannel()
    for (let i = 0; i < 20 && module.connectionSnapshot().state !== "connected"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    expect(module.connectionSnapshot()).toEqual({ state: "connected", transport: "safari-native" })
  })

  test("reports a generic native disconnect", async () => {
    const port = new FakePort()
    const { chrome } = installChrome({ port })
    const module = await transport()
    module.connectToHost()
    port.receive({ type: "pong" })
    chrome.runtime.lastError = { message: "Native host exited." }
    port.disconnect()
    expect(module.connectionSnapshot()).toEqual({ state: "disconnected", nativeError: "Native host exited." })
  })

  test("a native port that closes before its handshake leaves WebSocket requests in flight; one that had connected fails them", async () => {
    const { pendingRequests } = await import("../extension/src/background/message-dispatch")
    for (const connected of [false, true]) {
      const port = new FakePort()
      const { chrome } = installChrome({ port })
      const module = await transport()
      module.configureTransport({ contextId: "main", webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
      module.connectWsChannel()
      const socket = FakeWebSocket.instances.at(-1)!
      socket.readyState = FakeWebSocket.OPEN
      await socket.onopen?.()
      socket.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main" }) })
      module.connectToHost()
      if (connected) port.receive({ type: "pong" })
      const timer = setTimeout(() => {}, 60_000)
      pendingRequests.set("r1", { action: "click", timer } as never)
      chrome.runtime.lastError = { message: "Specified native messaging host not found." }
      port.disconnect()
      expect(pendingRequests.has("r1")).toBe(!connected)
      expect(socket.sent.some(frame => frame.includes("native port disconnected"))).toBe(connected)
      // Either way the WebSocket carries on.
      expect(module.connectionSnapshot()).toEqual({ state: "connected", transport: "websocket" })
      clearTimeout(timer)
      pendingRequests.clear()
      module.resetTransportForTesting()
    }
  })

  test("retains the native-host-not-found result", async () => {
    const port = new FakePort()
    const { chrome } = installChrome({ port })
    const module = await transport()
    module.connectToHost()
    chrome.runtime.lastError = { message: "Specified native messaging host not found." }
    port.disconnect()
    expect(module.connectionSnapshot()).toEqual({
      state: "disconnected",
      nativeError: "Specified native messaging host not found.",
    })
  })

  test("answers the namespaced runtime status request", async () => {
    const port = new FakePort()
    const { listeners } = installChrome({ port })
    const module = await transport()
    module.registerSwKeepaliveListener()
    module.connectToHost()
    port.receive({ type: "pong" })
    let response: unknown
    listeners[0]({ type: "interceptor_connection_status" }, {}, (value) => { response = value })
    expect(response).toEqual({ state: "connected", transport: "native" })
  })
})

describe("what a browser registers with", () => {
  const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
  const sent = (socket: FakeWebSocket) => socket.sent.map((frame) => JSON.parse(frame)).filter((m) => m.type === "extension")
  /** A worker that has just started, with a native host, and its connection to the port open. */
  async function started(session: Record<string, unknown> = {}, slowIdentity = false) {
    const port = new FakePort()
    const { chrome } = installChrome({ port })
    let identify = (_: unknown) => {}
    if (slowIdentity) chrome.management = { getSelf: () => new Promise((resolve) => { identify = resolve }) }
    chrome.storage.local.get = async () => ({ contextId: "main" })
    chrome.storage.session = { get: async () => session, set: async (v: Record<string, unknown>) => { Object.assign(session, v) } }
    const module = await transport()
    module.configureTransport({ webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
    ;(await import("../extension/src/background/ws-endpoint")).restoreWsPort()
    module.connectToHost()
    module.connectWsChannel()
    const socket = FakeWebSocket.instances.at(-1)!
    socket.readyState = FakeWebSocket.OPEN
    void socket.onopen?.()
    await wait(20)
    return { port, chrome, module, session, socket, identify }
  }

  test("it waits for the first pong, sends the proof in it once, and keeps it for a restarted worker", async () => {
    const it = await started()
    expect(sent(it.socket)).toEqual([])
    it.port.receive({ type: "pong", proof: "one" })
    await wait(20)
    expect(sent(it.socket)).toMatchObject([{ contextId: "main", proof: "one" }])
    // The pong of every minute changes nothing.
    it.port.receive({ type: "pong", proof: "one" })
    await wait(20)
    expect(sent(it.socket)).toHaveLength(1)
    expect(it.session.browserProof).toBe("one")
    it.module.resetTransportForTesting()
    expect(sent((await started({ browserProof: "one" })).socket)).toMatchObject([{ proof: "one" }])
  })

  test("a new daemon's proof is registered again on the open connection, and awaited on a new one", async () => {
    const it = await started({ browserProof: "old" })
    it.port.receive({ type: "pong", proof: "new" })
    await wait(20)
    expect(sent(it.socket).map((m) => m.proof)).toEqual(["old", "new"])
    // The daemon ends: the native host goes with it, and what it told may not hold any more.
    it.port.disconnect()
    it.socket.close()
    it.module.connectWsChannel()
    const next = FakeWebSocket.instances.at(-1)!
    next.readyState = FakeWebSocket.OPEN
    void next.onopen?.()
    await wait(20)
    expect(sent(next)).toEqual([])
  })

  test("a new daemon's proof that comes while the browser looks up its identity is the one that is sent", async () => {
    const it = await started({ browserProof: "old" }, true)
    expect(sent(it.socket)).toEqual([])
    it.port.receive({ type: "pong", proof: "new" })
    it.identify({ installType: "normal" })
    await wait(20)
    expect(sent(it.socket).map((m) => m.proof)).toEqual(["new"])
  })

  test("a daemon from before 2.1.36 gives no proof, and nothing is waited for after its pong", async () => {
    const it = await started()
    it.port.receive({ type: "pong", wsPort: 19222 })
    await wait(20)
    expect(sent(it.socket)).toHaveLength(1)
    expect(sent(it.socket)[0]).not.toHaveProperty("proof")
  })

  test("without a native host it registers when the look for one fails, and after two seconds when nothing is heard", async () => {
    const none = await started()
    none.port.disconnect()
    await wait(20)
    expect(sent(none.socket)).toHaveLength(1)
    none.module.resetTransportForTesting()
    const silent = await started()
    await wait(1_500)
    expect(sent(silent.socket)).toHaveLength(0)
    await wait(700)
    expect(sent(silent.socket)).toHaveLength(1)
    // It comes late: the browser proves itself then.
    silent.port.receive({ type: "pong", proof: "late" })
    await wait(20)
    expect(sent(silent.socket).map((m) => m.proof)).toEqual([undefined, "late"])
  })

  test("the copy in a desktop app has no native messaging: it registers at once, with the proof from its own config", async () => {
    installChrome()
    const world = globalThis as { INTERCEPTOR_BROWSER_PROOF?: unknown }
    world.INTERCEPTOR_BROWSER_PROOF = "from the config"
    try {
      const module = await transport()
      module.configureTransport({ contextId: "app:notes", webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
      module.connectWsChannel()
      const socket = FakeWebSocket.instances.at(-1)!
      socket.readyState = FakeWebSocket.OPEN
      void socket.onopen?.()
      await wait(20)
      expect(sent(socket)).toMatchObject([{ contextId: "app:notes", proof: "from the config" }])
    } finally { delete world.INTERCEPTOR_BROWSER_PROOF }
  })
})

async function popupRenderer() {
  document.body.innerHTML = '<label for="contextId">Context ID</label><input id="contextId"><button id="save"></button><button id="reset"></button><div id="status"></div>'
  const { chrome } = installChrome()
  chrome.runtime.sendMessage = async () => ({ state: "connected", transport: "native" })
  chrome.storage.local.remove = async () => {}
  const module = await import("../extension/src/popup")
  await new Promise((resolve) => setTimeout(resolve, 0))
  const health = document.createElement("div")
  document.body.appendChild(health)
  return { health, render: module.renderConnectionHealth, terminal: module.terminalConnectionSnapshot }
}

async function render(snapshot: ConnectionSnapshot) {
  const popup = await popupRenderer()
  popup.render(popup.health, snapshot)
  return popup
}

describe("popup connection health", () => {
  test("ends 21 consecutive connecting snapshots as disconnected", async () => {
    const { terminal } = await popupRenderer()
    let snapshot: ConnectionSnapshot = { state: "connecting" }
    for (let attempt = 0; attempt <= 20; attempt += 1) {
      snapshot = terminal({ state: "connecting" }, attempt === 20)
    }
    expect(snapshot).toEqual({ state: "disconnected" })
  })

  test("renders the connecting state", async () => {
    const { health } = await render({ state: "connecting" })
    expect(health.textContent).toContain("Checking Interceptor daemon...")
  })

  test("renders the native-connected state", async () => {
    const { health } = await render({ state: "connected", transport: "native" })
    expect(health.textContent).toContain("Interceptor daemon is healthy")
    expect(health.textContent).toContain("Native messaging")
  })

  test("renders the WebSocket-connected state", async () => {
    const { health } = await render({ state: "connected", transport: "websocket" })
    expect(health.textContent).toContain("WebSocket")
    expect(health.querySelector("a")).toBeNull()
  })

  test("renders the Safari-native-connected state", async () => {
    const { health } = await render({ state: "connected", transport: "safari-native" })
    expect(health.textContent).toContain("Safari native")
    expect(health.querySelector("a")).toBeNull()
  })

  test("renders a generic disconnected warning without a reinstall link", async () => {
    const { health } = await render({ state: "disconnected", nativeError: "Native host exited." })
    expect(health.getAttribute("role")).toBe("alert")
    expect(health.textContent).toContain("Interceptor is not answering")
    // For people who never open a terminal.
    expect(health.textContent).toContain("Quit the browser and open it again")
    expect(health.textContent).not.toMatch(/command|daemon/)
    expect(health.querySelector("a")).toBeNull()
  })

  test("renders the missing-or-repair warning for native-host-not-found", async () => {
    const { health } = await render({ state: "disconnected", nativeError: "Specified native messaging host not found." })
    expect(health.textContent).toContain("Interceptor may not be installed")
    expect(health.querySelector("a")?.textContent).toBe("Download latest Interceptor")
  })

  test("uses a keyboard-focusable Releases link", async () => {
    const { health } = await render({ state: "disconnected", nativeError: "Specified native messaging host not found." })
    const link = health.querySelector("a")
    expect(link?.href).toBe("https://github.com/Hacker-Valley-Media/Interceptor/releases/latest")
    expect(link?.tabIndex).toBe(0)
    expect(link?.target).toBe("_blank")
  })

  test("the fonts it names are the brand's, and are there", async () => {
    const html = await Bun.file(new URL("../extension/popup.html", import.meta.url)).text()
    const fonts = Array.from(html.matchAll(/url\("fonts\/([^"]+)"\)/g), (m) => m[1])
    expect(fonts).toHaveLength(2)
    for (const font of fonts) {
      const [ours, brand] = await Promise.all(["extension/fonts", "assets/brand"].map((dir) => Bun.file(new URL(`../${dir}/${font}`, import.meta.url)).bytes()))
      expect(ours.length > 0 && Bun.deepEquals(ours, brand), font).toBe(true)
    }
    // The build closes every folder of a copy with its files, and opens again those it names.
    const build = await Bun.file(new URL("../scripts/build.sh", import.meta.url)).text()
    for (const folder of Array.from(build.matchAll(/cp -R extension\/\w+ (extension\/dist[\w-]*\/\w+)/g), (m) => m[1])) expect(build).toMatch(new RegExp(`chmod -R [^\\n]* ${folder} `))
  })

  test("keeps the health block and existing settings in the static popup", () => {
    const popupHtml = Bun.file(new URL("../extension/popup.html", import.meta.url)).text()
    return popupHtml.then((html) => {
      expect(html).toContain('id="connectionHealth"')
      expect(html).toContain('id="contextId"')
      expect(html).toContain('id="save"')
      expect(html).toContain('id="reset"')
      expect(html).toContain("prefers-color-scheme: dark")
    })
  })

  test("builds popup.js as a classic IIFE script", async () => {
    const build = await Bun.file(new URL("../scripts/build.sh", import.meta.url)).text()
    expect(build).toMatch(/popup\.ts[^\n]*--format=iife/)
  })

  test("keeps settings and live health in the Electron MV2 popup", async () => {
    const html = await Bun.file(new URL("../extension/dist-mv2/popup.html", import.meta.url)).text()
    expect(html).toContain('id="connectionHealth"')
    expect(html).toContain('<script src="popup.js"></script>')
    expect(await Bun.file(new URL("../extension/dist-mv2/popup.js", import.meta.url)).exists()).toBe(true)
    expect(html).toContain('id="contextId"')
  })
})

describe("the popup asks about the AI apps", () => {
  const ID = "gomcpnagjjlhehnkoobkjgnkbleiooed", POPUP = `chrome-extension://${ID}/popup.html`
  const own = { id: ID, url: POPUP }

  /** A worker with a native host whose connection to the port the daemon has answered with `word`. */
  async function worker(word?: unknown, transportConfig: object = {}) {
    const { listeners, chrome } = installChrome({ port: new FakePort() })
    chrome.runtime.getURL = (path: string) => `chrome-extension://${ID}/${path}`
    const module = await transport()
    module.configureTransport({ contextId: "main", webSocketImpl: FakeWebSocket as unknown as typeof WebSocket, ...transportConfig })
    module.registerSwKeepaliveListener()
    const register = async (setup: unknown) => {
      module.connectWsChannel()
      const socket = FakeWebSocket.instances.at(-1)!
      socket.readyState = FakeWebSocket.OPEN
      await socket.onopen?.()
      socket.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main", setup }) })
      return socket
    }
    module.connectToHost()
    ;(module.nativePort as unknown as FakePort | null)?.receive({ type: "pong", proof: "p" })
    const socket = word === null ? undefined : await register(word)
    /** The answer, or "ignored" when the background does not take the message at all. */
    const ask = (message: object, sender: unknown = own) => new Promise<any>((resolve) => {
      if (listeners[0]({ type: "interceptor_setup", ...message }, sender, resolve) !== true) resolve("ignored")
    })
    const asked = (at = socket) => at!.sent.map((frame) => JSON.parse(frame)).filter((m) => m.type === "setup")
    return { ask, asked, socket: socket!, register }
  }
  const answer = (socket: FakeWebSocket, id: string, result: unknown) => socket.onmessage?.({ data: JSON.stringify({ type: "setup_result", id, result }) })

  test("only our own popup is heard, and nothing goes out for anyone else", async () => {
    const it = await worker("ready")
    for (const [who, sender] of [
      ["a web page's content script", { id: ID, url: "https://example.com/", tab: { id: 1 } }],
      ["a content script that says it is the popup", { id: ID, url: POPUP, tab: { id: 1 } }],
      ["the popup's page in a tab", { id: ID, url: POPUP, tab: { id: 2 } }],
      ["another page of ours", { id: ID, url: `chrome-extension://${ID}/offscreen.html` }],
      ["the popup's page with something added", { id: ID, url: `${POPUP}?install=claude` }],
      ["another extension", { id: "a".repeat(32), url: `chrome-extension://${"a".repeat(32)}/popup.html` }],
      ["another extension with our address", { id: "a".repeat(32), url: POPUP }],
      ["nobody", null], ["no address", { id: ID }],
    ] as const) for (const message of [{}, { install: "claude" }]) expect(await it.ask(message, sender), who).toBe("ignored")
    expect(it.asked()).toEqual([])
  })

  test("it hears why there is no button, and an older Interceptor is not asked", async () => {
    for (const [word, state] of [[undefined, "old"], ["unconfirmed", "unconfirmed"], ["unavailable", "unavailable"], ["something new", "unavailable"]] as const) {
      const it = await worker(word)
      expect(await it.ask({ install: "claude" })).toEqual({ state })
      expect(it.asked()).toEqual([])
      ;(await transport()).resetTransportForTesting()
    }
    expect(await (await worker(null)).ask({})).toEqual({ state: "connecting" })
    ;(await transport()).resetTransportForTesting()
    // A desktop app's copy of the extension.
    expect(await (await worker("ready", { forceWebSocket: true })).ask({})).toEqual({ state: "none" })
  })

  test("one request goes out, and its answer comes back", async () => {
    const it = await worker("ready")
    const reply = it.ask({ install: "claude-desktop" })
    expect(it.asked()).toEqual([{ type: "setup", id: expect.any(String), install: "claude-desktop" }])
    answer(it.socket, "another id", { success: false })
    answer(it.socket, it.asked()[0].id, { success: true, added: ["MCP server"] })
    expect(await reply).toEqual({ state: "ready", result: { success: true, added: ["MCP server"] } })
  })

  test("an answer that went down with the connection is lost, and the install is not sent again", async () => {
    const it = await worker("ready")
    const reply = it.ask({ install: "claude" })
    it.socket.close()
    const next = await it.register("ready")
    expect(await reply).toEqual({ state: "ready", result: null })
    expect([it.asked().length, it.asked(next).length]).toEqual([1, 0])
  })
})

describe("the popup's list of AI apps", () => {
  const claude = { id: "claude-desktop", ids: ["claude-desktop"], label: "Claude", missing: true, mcp: { state: "missing" }, skills: { state: "missing", there: 0, total: 5, yours: [], onlyIn: "Code tab" } } as const
  const ready = { ...claude, missing: false, mcp: { state: "there" }, skills: { ...claude.skills, state: "there", there: 5 } } as const
  const popup = async () => {
    await popupRenderer()
    const module = await import("../extension/src/popup")
    return { module, box: document.createElement("section") }
  }
  const click = (button: Element, trusted: boolean) => {
    const event = new Event("click")
    Object.defineProperty(event, "isTrusted", { value: trusted })
    button.dispatchEvent(event)
  }

  const cursor = { ...ready, id: "cursor", ids: ["cursor"], label: "Cursor", skills: undefined } as const
  const both = { ...claude, id: "chatgpt", ids: ["chatgpt", "codex"], label: "ChatGPT and Codex", skills: { ...claude.skills, onlyIn: undefined } } as const
  const list = (...apps: unknown[]) => ({ state: "ready", result: { success: true, apps } })
  const notes = (box: Element) => [...Array.from(box.querySelectorAll("[role=status] p"), (p) => p.textContent)]
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 2)) }

  test("each app shows both parts with their own state, and one button adds all that is missing", async () => {
    const { module: { partsOf, renderSetup }, box } = await popup()
    const seen = (app: unknown) => partsOf(app as never).map(({ name, mark, text }) => [name, mark, text])
    expect(seen(claude)).toEqual([["Tools (MCP)", "missing", "Missing"], ["Skills (Code tab)", "missing", "Missing"]])
    expect(seen({ ...both, mcp: { state: "there" } })).toEqual([["Tools (MCP)", "ready", "Ready"], ["Skills", "missing", "Missing"]])
    expect(seen(cursor)).toEqual([["Tools (MCP)", "ready", "Ready"]])
    const skills = (state: string, there: number, yours: string[]) => seen({ ...both, mcp: { state: "yours" }, skills: { state, there, total: 5, yours } })
    expect(skills("yours", 4, ["a"])).toEqual([["Tools (MCP)", "own", "Your own"], ["Skills", "ready", "Ready, 1 your own"]])
    expect(skills("yours", 0, ["a", "b"])[1]).toEqual(["Skills", "own", "Your own"])
    expect(skills("unavailable", 0, [])[1]).toEqual(["Skills", "stuck", "Not in this copy"])
    expect(seen({ ...ready, mcp: { state: "unreadable" } })[0]).toEqual(["Tools (MCP)", "stuck", "Cannot be read"])
    renderSetup(box, list(claude, both, cursor) as never)
    expect(Array.from(box.querySelectorAll("button"), (b) => b.textContent)).toEqual(["Add what is missing"])
    renderSetup(box, list(ready, cursor) as never)
    expect(box.querySelector("button")).toBeNull()
  })

  test("nobody reads a command, a path or an error code in it", async () => {
    const { module: { outcome, renderSetup }, box } = await popup()
    const texts: string[] = []
    for (const answer of [{ state: "old" }, { state: "unconfirmed" }, { state: "unavailable" }, { state: "connecting" }, { state: "ready", result: null }, list(), list(claude, ready)]) {
      renderSetup(box, answer as never)
      expect(box.hidden).toBe(false)
      expect(box.textContent!.length).toBeGreaterThan(20)
      texts.push(box.textContent!)
    }
    const failed = ["MCP server: /Users/x/.claude.json is not valid JSON; run interceptor mcp install --print", "skill interceptor: EACCES"]
    texts.push(...outcome([{ before: claude, result: { success: false, added: [], failed } }] as never, [claude] as never), ...outcome([{ before: claude, result: { success: false, error: "ENOENT" } }] as never, undefined))
    for (const text of texts) expect(text).not.toMatch(/interceptor (mcp|skills|setup)|--|\/Users|E[A-Z]{4,}|daemon/)
    renderSetup(box, { state: "none" })
    expect(box.hidden).toBe(true)
  })

  test("only a real click installs, one app after the other, once each, and the list is read again after it", async () => {
    const { module: { renderSetup }, box } = await popup()
    const asked: unknown[] = []
    let installed: unknown[] = [], busy = 0
    const ask = async (install?: string) => {
      asked.push(install)
      expect(busy).toBe(0)
      busy += 1; await new Promise((resolve) => setTimeout(resolve, 3)); busy -= 1
      if (install) { installed.push(install); return { state: "ready", result: { success: true, added: ["MCP server"], failed: [] } } }
      return list(ready, { ...both, missing: false, mcp: { state: "there" }, skills: { ...both.skills, state: "there", there: 5 } }, cursor)
    }
    renderSetup(box, list(claude, both, cursor) as never, [], ask as never, 0)
    const button = box.querySelector("button")!
    click(button, false)
    button.click()
    expect(asked).toEqual([])
    click(button, true)
    click(button, true)
    expect([button.disabled, button.textContent]).toEqual([true, "Adding to Claude…"])
    await until(() => notes(box).length > 0)
    expect(asked).toEqual(["claude-desktop", "chatgpt", undefined])
    expect(box.querySelector("button")).toBeNull()
    expect(notes(box)).toEqual(["Claude: Tools and skills added.", "ChatGPT and Codex: Tools and skills added.", "Now quit Claude, ChatGPT and Codex and open them again."])
  })

  test("only what is there afterwards is called added, whatever the answer said", async () => {
    const { module: { outcome } } = await popup()
    const said = { success: true, added: ["MCP server"], failed: [] }, reopen = "Now quit Claude and open it again."
    const lines = (result: unknown, ...now: unknown[]) => outcome([{ before: claude, result }] as never, now as never)
    for (const result of [said, null, undefined, { success: false, error: "x" }]) {
      expect(lines(result, ready)).toEqual(["Claude: Tools and skills added.", reopen])
      expect(lines(result, claude)).toEqual(["Claude: The tools and skills could not be added."])
      expect(lines(result, { ...ready, mcp: { state: "unreadable" } })).toEqual(["Claude: Skills added. The tools could not be added, because its settings file could not be read.", reopen])
      expect(lines(result, { ...ready, mcp: { state: "yours" }, skills: { ...ready.skills, state: "yours", there: 4, yours: ["interceptor"] } })).toEqual(["Claude: Skills added. Your own tools and skills stay.", reopen])
      expect(lines(result, { ...ready, mcp: { state: "yours" }, skills: { ...ready.skills, state: "yours", there: 0, yours: ["a"] } })).toEqual(["Claude: Your own tools and skills stay."])
    }
    // Some skills are missing still: that is said, whoever's the others are, and whether it is the list that says so or the command.
    const some = { ...claude, mcp: { state: "there" }, skills: { ...claude.skills, there: 3, yours: ["interceptor"] } }
    const partly = ["Claude: Tools added. Not all skills could be added. Your own skills stay.", reopen]
    expect(lines({ success: true, added: ["MCP server"] }, some)).toEqual(partly)
    expect(outcome([{ before: claude, result: { success: false, app: some, added: ["MCP server"], failed: ["skill interceptor-ios: EACCES"] } }] as never, undefined)).toEqual(partly)
    expect(lines(said, { ...some, skills: { ...some.skills, there: 0 } })).toEqual(["Claude: Tools added. The skills could not be added. Your own skills stay.", reopen])
    const before = { ...some, skills: { ...some.skills, there: 1 } }
    expect(outcome([{ before, result: null }] as never, [some] as never)).toEqual(["Claude: Not all skills could be added. Your own skills stay.", reopen])
    expect(outcome([{ before: some, result: null }] as never, [some] as never)).toEqual(["Claude: Not all skills could be added. Your own skills stay."])
    // Nobody can look: what is known is said, and nothing more.
    expect(outcome([{ before: claude, result: { ...said, app: ready } }] as never, undefined)).toEqual(["Claude: Tools and skills added.", reopen])
    expect(outcome([{ before: claude, result: said }] as never, undefined)).toEqual(["Claude: It is not known whether that worked.", reopen])
    expect(outcome([{ before: claude, result: null }] as never, undefined)).toEqual(["Claude: It is not known whether that worked.", "Close this window, open it again and look at the list."])
  })

  test("a connection that went down with an answer is waited for; no install is sent again, and the notes stay", async () => {
    const { module: { renderSetup }, box } = await popup()
    for (const [last, words] of [
      [list(ready, both), ["Claude: Tools and skills added.", "ChatGPT and Codex: The tools and skills could not be added.", "Now quit Claude and open it again."]],
      ...[{ state: "ready", result: null }, list(), { state: "none" }, { state: "connecting" }].map((gone) => [gone, ["Claude: It is not known whether that worked.", "ChatGPT and Codex: Tools and skills added.", "Now quit ChatGPT and Codex and open them again."]]),
    ] as const) {
      const asked: unknown[] = []
      // Claude's answer is lost, the connection is away for two looks, and the second app goes out only then.
      let away = 0
      const ask = async (install?: string) => {
        asked.push(install)
        if (install === "claude-desktop") { away = 2; return { state: "ready", result: null } }
        if (away-- > 0) return { state: "connecting" }
        return install ? { state: "ready", result: { success: true, app: { ...both, missing: false, mcp: { state: "there" }, skills: { ...both.skills, state: "there", there: 5 } }, added: ["MCP server"], failed: [] } } : last
      }
      renderSetup(box, list(claude, both) as never, [], ask as never, 0)
      click(box.querySelector("button")!, true)
      await until(() => notes(box).length > 0)
      expect(box.hidden).toBe(false)
      expect(notes(box)).toEqual(words as never)
      expect(asked.filter(Boolean)).toEqual(["claude-desktop", "chatgpt"])
      expect(asked.slice(0, 4)).toEqual(["claude-desktop", undefined, undefined, undefined])
    }
  })

  // The popup's own start, with the clock run fast. `up`: the look at the connection from which on it is there.
  for (const [what, up, title] of [["at once", 1, "healthy"], ["at the last look", 21, "healthy"], ["after the box has given up", 24, "healthy"], ["never", Infinity, "not answering"]] as const) {
    test(`a connection that is there ${what}`, async () => {
      document.body.innerHTML = '<div id="connectionHealth"></div><section id="setup" hidden></section><input id="contextId"><button id="save"></button><button id="reset"></button><div id="status"></div>'
      const { chrome } = installChrome(), realTimeout = globalThis.setTimeout
      let looks = 0, asks = 0
      chrome.storage.local.remove = async () => {}
      chrome.runtime.sendMessage = async (message: { type: string }) => {
        // Both ask about the same connection, so either of them moves its clock on.
        if (message.type === "interceptor_connection_status") return ++looks >= up ? { state: "connected", transport: "websocket" } : { state: "connecting" }
        asks += 1
        return looks + (looks >= 21 ? asks : 0) >= up ? (looks = Math.max(looks, up), list(claude)) : { state: "connecting" }
      }
      globalThis.setTimeout = ((run: () => void, _ms?: number) => realTimeout(run, 0)) as typeof setTimeout
      try {
        await import(`../extension/src/popup.ts?start=${up}`)
        for (let i = 0; i < 400 && (looks < 21 && up > 1 || asks < 20 && !document.querySelector("#setup .app")); i += 1) await new Promise((resolve) => realTimeout(resolve, 1))
        await new Promise((resolve) => realTimeout(resolve, 20))
      } finally { globalThis.setTimeout = realTimeout }
      expect(document.getElementById("connectionHealth")!.textContent).toContain(title)
      expect(document.querySelectorAll("#setup .app").length).toBe(up === Infinity ? 0 : 1)
      expect(document.getElementById("setup")!.hidden).toBe(up === Infinity)
    })
  }
})
