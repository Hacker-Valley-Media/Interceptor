import { afterEach, describe, expect, spyOn, test } from "bun:test"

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

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }
}

const hadOriginalChrome = Object.prototype.hasOwnProperty.call(globalThis, "chrome")
const originalChrome = (globalThis as { chrome?: unknown }).chrome

function installFakeChrome(): void {
  const addListener = () => {}
  ;(globalThis as { chrome: unknown }).chrome = {
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
    },
    runtime: {
      onMessage: { addListener },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => { throw new Error("Safari storage unavailable during bootstrap") },
      },
    },
    scripting: {
      unregisterContentScripts: async () => {},
      registerContentScripts: async () => {},
    },
    tabs: {
      onActivated: { addListener },
      onCreated: { addListener },
      onRemoved: { addListener },
    },
    webNavigation: {
      getFrame: async () => undefined,
      onCommitted: { addListener },
      onCompleted: { addListener },
    },
  }
}

afterEach(async () => {
  const { resetTransportForTesting } = await import("../extension/src/background/transport")
  resetTransportForTesting()
  if (hadOriginalChrome) {
    ;(globalThis as { chrome?: unknown }).chrome = originalChrome
  } else {
    delete (globalThis as { chrome?: unknown }).chrome
  }
  FakeWebSocket.instances = []
})

describe("extension websocket lifecycle", () => {
  test("Safari-shaped startup registers the explicit context once without storage", async () => {
    installFakeChrome()

    const { configureTransport, connectWsChannel } = await import("../extension/src/background/transport")
    const { initializeActionRouter } = await import("../extension/src/background/router")

    expect(() => initializeActionRouter()).not.toThrow()
    configureTransport({
      contextId: "safari",
      forceWebSocket: true,
      webSocketImpl: FakeWebSocket as unknown as typeof WebSocket
    })

    connectWsChannel()
    connectWsChannel()

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0].url).toBe("ws://127.0.0.1:19222")
    expect(FakeWebSocket.instances[0].sent).toEqual([])

    FakeWebSocket.instances[0].readyState = FakeWebSocket.OPEN
    await FakeWebSocket.instances[0].onopen?.()

    expect(FakeWebSocket.instances[0].sent).toEqual([
      JSON.stringify({ type: "extension", contextId: "safari" }),
    ])
  })

  test("registration carries version, extension id, and install type when the host exposes them", async () => {
    installFakeChrome()
    const c = (globalThis as { chrome: Record<string, any> }).chrome
    c.runtime.id = "gomcpnagjjlhehnkoobkjgnkbleiooed"
    c.runtime.getManifest = () => ({ version: "0.25.0" })
    c.management = { getSelf: async () => ({ installType: "normal" }) }

    const { configureTransport, connectWsChannel } = await import("../extension/src/background/transport")
    configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
    connectWsChannel()
    FakeWebSocket.instances[0].readyState = FakeWebSocket.OPEN
    await FakeWebSocket.instances[0].onopen?.()

    expect(FakeWebSocket.instances[0].sent).toHaveLength(1)
    expect(JSON.parse(FakeWebSocket.instances[0].sent[0])).toEqual({
      type: "extension",
      contextId: "main",
      version: "0.25.0",
      builtVersion: "0.25.0",
      extensionId: "gomcpnagjjlhehnkoobkjgnkbleiooed",
      installType: "normal",
    })
  })

  test("the worker's console names a message, never what is in it", async () => {
    installFakeChrome()
    const { configureTransport, connectWsChannel, sendToHost } = await import("../extension/src/background/transport")
    configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
    connectWsChannel()
    const value = "made-up-vault-value"
    const spies = (["log", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation(() => {}))
    try {
      // An action type without a handler: the message is shown on arrival, nothing is typed anywhere.
      FakeWebSocket.instances[0].onmessage?.({ data: JSON.stringify({ id: "delivery-1", action: { type: "made_up_action", ref: "e1", sensitive: true, text: value }, tabId: 7 }) })
      // Nothing is connected: the queue fills and drops its oldest.
      for (let i = 0; i < 51; i++) sendToHost({ id: `answer-${i}`, result: { success: false, error: value } }, true, true)
      await new Promise((r) => setTimeout(r, 0))
      const printed = spies.flatMap((spy) => spy.mock.calls).map((call) => call.join(" "))
      expect(printed).toContain('ws onmessage: {"id":"delivery-1","action":"made_up_action"}')
      expect(printed.filter((line) => line.includes("final delivery failure")).length).toBeGreaterThan(0)
      expect(printed.join("\n")).not.toContain(value)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })

  test("the built version comes from the worker's own file name, and from the manifest where the name has none", async () => {
    installFakeChrome()
    const c = (globalThis as { chrome: Record<string, any> }).chrome
    c.runtime.getManifest = () => ({ version: "2.1.37" })
    const { extensionIdentity } = await import("../extension/src/background/transport")
    const before = Object.getOwnPropertyDescriptor(globalThis, "location")
    try {
      for (const [pathname, built] of [
        ["/background-2.1.36.js", "2.1.36"],
        ["/background.js", "2.1.37"],
        ["/background-safari.js", "2.1.37"],
        ["/_generated_background_page.html", "2.1.37"],
      ]) {
        Object.defineProperty(globalThis, "location", { value: { pathname }, configurable: true })
        expect(await extensionIdentity()).toMatchObject({ version: "2.1.37", builtVersion: built })
      }
    } finally {
      if (before) Object.defineProperty(globalThis, "location", before)
      else delete (globalThis as { location?: unknown }).location
    }
  })

  test("a registration overtaken during the identity lookup does not send its stale context", async () => {
    installFakeChrome()
    const c = (globalThis as { chrome: Record<string, any> }).chrome
    c.runtime.id = "gomcpnagjjlhehnkoobkjgnkbleiooed"
    c.runtime.getManifest = () => ({ version: "0.25.0" })
    const resolvers: Array<(info: { installType: string }) => void> = []
    c.management = { getSelf: () => new Promise((resolve) => { resolvers.push(resolve) }) }
    let onStorageChanged: ((changes: Record<string, { newValue?: unknown }>, area: string) => void) | undefined
    c.storage.onChanged = { addListener: (fn: typeof onStorageChanged) => { onStorageChanged = fn } }

    const { configureTransport, connectWsChannel, registerStorageContextListener } = await import("../extension/src/background/transport")
    configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: FakeWebSocket as unknown as typeof WebSocket })
    registerStorageContextListener()
    connectWsChannel()
    const ws = FakeWebSocket.instances[0]
    ws.readyState = FakeWebSocket.OPEN
    const first = ws.onopen?.()
    while (resolvers.length < 1) await new Promise((r) => setTimeout(r, 0))

    // Rename lands while the first registration still waits on getSelf().
    onStorageChanged?.({ contextId: { newValue: "renamed" } }, "local")
    while (resolvers.length < 2) await new Promise((r) => setTimeout(r, 0))
    resolvers[1]({ installType: "development" })
    await new Promise((r) => setTimeout(r, 0))
    resolvers[0]({ installType: "development" })
    await first
    await new Promise((r) => setTimeout(r, 0))

    expect(ws.sent.map((m) => JSON.parse(m).contextId)).toEqual(["renamed"])
  })
})
