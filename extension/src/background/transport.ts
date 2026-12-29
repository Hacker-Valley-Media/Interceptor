import { handleDaemonMessage, drainMessageQueue, pendingRequests } from "./message-dispatch"
import type { ExtensionInstallType } from "../../../shared/extension-identity"
import { safeNativePortDisconnect, safeNativePortPing, safeNativePortPost, shouldSkipNativeKeepalive } from "./native-port-lifecycle"
import { recoverPendingRequestsAfterNativeDisconnect } from "./pending-request-recovery"
import { INITIAL_RECONNECT_DELAY_MS, delayWithJitter, nextReconnectDelay } from "./reconnect-lifecycle"
import { clearContextConflictBadge, registrationControlType, setContextConflictBadge } from "./context-registration"
import type { SetupAnswer } from "../../../shared/setup-apps"
import { SafariNativeRelayClient, type SafariNativeRelayRuntime } from "./safari-native-relay"
import { adoptProof, adoptWsPort, currentProof, doubtProof, onWsPortChange, restoreWsPort, settleProof, wsEndpoint } from "./ws-endpoint"

type ActiveTransport = "none" | "native" | "websocket" | "safari-native"
export type HostDeliveryResult = "sent" | "queued" | "failed"
export type ConnectionSnapshot = {
  state: "connecting" | "connected" | "disconnected"
  transport?: Exclude<ActiveTransport, "none">
  nativeError?: string
}

export let nativePort: chrome.runtime.Port | null = null
export let activeTransport: ActiveTransport = "none"
let isConnecting = false
let nativeReconnectDelay = INITIAL_RECONNECT_DELAY_MS
let wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS
let nativeReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null

let wsChannel: WebSocket | null = null
let wsReady = false
let lastNativeError: string | undefined
let safariNativeConnecting = false
// Half-open detection state: keepalives sent since the last inbound ws frame,
// and whether this connection's daemon has acked one (older daemons never do).
// All transitions go through the pure reducers below (wsStateOn*) so the
// stateful behavior — send increments, inbound resets, ack arms, open clears —
// is unit-testable without a live socket.
let wsKeepalive: WsKeepaliveState = { keepalivesSinceAck: 0, ackSupported: false }
let wsKeepAliveTimer: ReturnType<typeof setInterval> | null = null
let keepalivePongTimer: ReturnType<typeof setTimeout> | null = null
let pendingHandshakePort: chrome.runtime.Port | null = null
let lastNativeActivityAt = 0
// A pong that names a different port (this user is not the primary account)
// moves the WebSocket lane there; the socket dialed on the default port is
// closed so the reconnect lands on this user's daemon.
onWsPortChange(() => { if (wsChannel) closeWsForReconnect(wsChannel) })
restoreWsPort()
let configuredContextId: string | null = null
let forceWebSocketTransport = false
let WebSocketImpl = globalThis.WebSocket
let safariNativeRelayEnabled = false
let safariNativeRelayClient: SafariNativeRelayClient | null = null
export const NATIVE_KEEPALIVE_PONG_TIMEOUT_MS = 15_000
export const RECENT_NATIVE_ACTIVITY_GRACE_MS = 10_000
/** How long a registration waits for the native host's first pong, and the proof in it. */
const FIRST_PONG_WAIT_MS = 2_000
// After this many consecutive keepalives sent with no inbound frame in reply
// (~40s at the 20s interval), treat the ws as half-open and force a reconnect.
export const WS_KEEPALIVE_MISS_LIMIT = 2
const OUTBOUND_RECOVERY_QUEUE_CAP = 50
const outboundRecoveryQueue: unknown[] = []

export type ExtensionTransportConfig = {
  contextId?: string
  forceWebSocket?: boolean
  safariNativeRelay?: boolean
  /** Test/host injection; production entrypoints use the runtime WebSocket. */
  webSocketImpl?: typeof WebSocket
}

/** Configure an entrypoint before it registers listeners or opens a channel. */
export function configureTransport(config: ExtensionTransportConfig): void {
  if (typeof config.contextId === "string" && config.contextId.trim().length > 0) {
    configuredContextId = config.contextId.trim()
  }
  forceWebSocketTransport = config.forceWebSocket === true
  safariNativeRelayEnabled = config.safariNativeRelay === true
  if (config.webSocketImpl) WebSocketImpl = config.webSocketImpl
}

export const isSafariBuild = (): boolean => safariNativeRelayEnabled

/** Restore injected entrypoint configuration between tests. */
export function resetTransportForTesting(): void {
  const channel = wsChannel
  wsChannel = null
  if (channel) {
    channel.onopen = null
    channel.onmessage = null
    channel.onclose = null
    channel.onerror = null
    try { channel.close() } catch {}
  }
  stopWsKeepAlive()
  disconnectNativePort(nativePort)
  adoptProof(undefined)
  doubtProof()
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer)
  wsReconnectTimer = null
  if (nativeReconnectTimer) clearTimeout(nativeReconnectTimer)
  nativeReconnectTimer = null
  wsReady = false
  wsKeepalive = wsStateOnOpen()
  wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS
  isConnecting = false
  lastNativeError = undefined
  safariNativeConnecting = false
  safariNativeRelayClient?.stop()
  safariNativeRelayClient = null
  activeTransport = "none"
  configuredContextId = null
  forceWebSocketTransport = false
  safariNativeRelayEnabled = false
  cachedInstallType = undefined
  WebSocketImpl = globalThis.WebSocket
}

export function connectionSnapshot(): ConnectionSnapshot {
  if (activeTransport !== "none") {
    return { state: "connected", transport: activeTransport }
  }
  const wsConnecting = !!wsChannel && wsChannel.readyState === WebSocketImpl.CONNECTING
  if (isConnecting || wsConnecting || safariNativeConnecting) return { state: "connecting" }
  return { state: "disconnected", ...(lastNativeError ? { nativeError: lastNativeError } : {}) }
}

function nativeErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message
  }
  return undefined
}

function markTransportSucceeded(transport: Exclude<ActiveTransport, "none">): void {
  activeTransport = transport
  lastNativeError = undefined
}

/** For the console: which message, never what is in it. A delivery can carry a vault value. */
function describeMessage(msg: unknown): string {
  const it = msg as { type?: unknown; id?: unknown; action?: { type?: unknown } } | null
  return JSON.stringify({ type: it?.type, id: it?.id, action: it?.action?.type })
}

export function emitEvent(event: string, data: Record<string, unknown> = {}) {
  sendToHost({ type: "event", event, ...data })
}

function clearNativeStateFor(port: chrome.runtime.Port | null): void {
  if (port && pendingHandshakePort === port) settleProof()
  else if (port && nativePort === port) doubtProof()
  if (nativePort === port) nativePort = null
  if (pendingHandshakePort === port) pendingHandshakePort = null
  if (activeTransport === "native") activeTransport = "none"
}

function disconnectNativePort(port: chrome.runtime.Port | null): void {
  if (!port) return
  safeNativePortDisconnect(port)
  if (keepalivePongTimer) {
    clearTimeout(keepalivePongTimer)
    keepalivePongTimer = null
  }
  clearNativeStateFor(port)
}

function hasNativeMessaging(): boolean {
  // Some extension hosts expose connectNative with semantics that do not target
  // our Chromium native host. Entrypoints may explicitly select plain WebSocket;
  // Safari's selected native-relay path is handled before this predicate.
  if (forceWebSocketTransport) return false
  // Keep the generated MV2/Electron bootstrap global as a compatibility path.
  if ((globalThis as { INTERCEPTOR_FORCE_WS?: unknown }).INTERCEPTOR_FORCE_WS) return false
  return typeof chrome.runtime.connectNative === "function"
}

function postNative(msg: unknown, port = nativePort): boolean {
  if (!port) return false
  const res = safeNativePortPost(port, msg)
  if (res.posted) return true
  console.error("nativePort.postMessage threw (port disconnected before onDisconnect fired):", res.error)
  clearNativeStateFor(port)
  scheduleNativeReconnect()
  return false
}

function isWsOpen(): boolean {
  if (!wsReady || !wsChannel || wsChannel.readyState !== WebSocketImpl.OPEN) return false
  return true
}

function markWsUnregistered(): void {
  wsReady = false
  if (activeTransport === "websocket") activeTransport = "none"
}

function markWsRegistered(): void {
  wsReady = true
  clearContextConflictBadge(chrome)
  if (activeTransport !== "native") {
    markTransportSucceeded("websocket")
    wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS
    isConnecting = false
    console.log("connection ready via ws channel")
    drainMessageQueue()
  }
  drainOutboundRecoveryQueue()
}

function sendWs(msg: unknown): boolean {
  const channel = wsChannel
  if (!wsReady || !channel || channel.readyState !== WebSocketImpl.OPEN) return false
  try {
    channel.send(JSON.stringify(msg))
    return true
  } catch {
    return false
  }
}

function extensionVersion(): string | undefined {
  try { return chrome.runtime.getManifest().version } catch { return undefined }
}

/** The version this worker was built as. A browser can run an old worker under the manifest of a newer one, so it comes
 *  from the worker's own file name (scripts/build.sh). A Safari, MV2 or source build has no version in the name. */
function builtVersion(): string | undefined {
  return globalThis.location?.pathname.match(/\/background-(\d[\d.]*)\.js$/)?.[1] ?? extensionVersion()
}

let cachedInstallType: ExtensionInstallType | undefined

/** Chrome honors the callback form of its APIs in every manifest version; the
 *  promise form is MV3-only, so the MV2 (Electron) bundle would get undefined
 *  back. Call with a callback and also accept a returned promise (MV3 doubles).
 *  Rejects on chrome.runtime.lastError so callers keep their try/catch. */
export function chromeCall<T>(
  invoke: (cb: (...args: unknown[]) => void) => unknown,
  map: (...args: unknown[]) => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const ret = invoke((...args) => {
      const err = (chrome.runtime as { lastError?: { message?: string } } | undefined)?.lastError?.message
      if (err) reject(new Error(err))
      else resolve(map(...args))
    })
    if (ret && typeof (ret as Promise<unknown>).then === "function") {
      ;(ret as Promise<unknown>).then((v) => resolve(map(v)), reject)
    }
  })
}

/** chrome.management.getSelf() needs no permission. Once the store install and
 *  the unpacked copy share the store ID, installType is what tells them apart
 *  (development = unpacked, normal = store), so the daemon and `diagnose` can
 *  offer the fix that fits the copy. */
export async function detectInstallType(): Promise<ExtensionInstallType | undefined> {
  if (cachedInstallType) return cachedInstallType
  const management = (chrome as unknown as {
    management?: { getSelf?: (cb?: (info: { installType?: string }) => void) => unknown }
  }).management
  const getSelf = management?.getSelf
  if (typeof getSelf !== "function") return undefined
  try {
    const info = await chromeCall((cb) => getSelf.call(management, cb), (i) => i as { installType?: string } | undefined)
    if (typeof info?.installType === "string") cachedInstallType = info.installType as ExtensionInstallType
  } catch {}
  return cachedInstallType
}

export type ExtensionIdentity = { version?: string; builtVersion?: string; extensionId?: string; installType?: ExtensionInstallType }

/** Identity both transports report so the daemon knows which copy connected. */
export async function extensionIdentity(): Promise<ExtensionIdentity> {
  let extensionId: string | undefined
  try { extensionId = typeof chrome.runtime.id === "string" ? chrome.runtime.id : undefined } catch {}
  return { version: extensionVersion(), builtVersion: builtVersion(), extensionId, installType: await detectInstallType() }
}

let wsRegistrationSeq = 0
/** The last registration that went out. */
let registered: { ws: WebSocket; proof: unknown } | undefined

async function sendWsRegistration(ws: WebSocket, contextId: string): Promise<boolean> {
  markWsUnregistered()
  const seq = ++wsRegistrationSeq
  // Issue #241: the daemon records which extension build is connected so
  // `interceptor diagnose` can show a stale snapshot next to the CLI version;
  // extensionId + installType say which copy (store or unpacked) it is.
  const identity = await extensionIdentity()
  // Last, so that it is the newest one: a pong may come during the lookup above.
  const proof = await currentProof(hasNativeMessaging() ? FIRST_PONG_WAIT_MS : 0)
    ?? (globalThis as { INTERCEPTOR_BROWSER_PROOF?: unknown }).INTERCEPTOR_BROWSER_PROOF
  // A newer registration (a context rename or a new proof meanwhile) owns
  // the socket now; leave the send to it so the daemon never maps the socket
  // back to a stale context id. The socket itself is still being registered.
  if (seq !== wsRegistrationSeq) return true
  if (wsChannel !== ws || ws.readyState !== WebSocketImpl.OPEN) return false
  try {
    ws.send(JSON.stringify({ type: "extension", contextId, ...identity, proof }))
    registered = { ws, proof }
    return true
  } catch (err) {
    console.error("ws context registration send error:", err)
    return false
  }
}

function registerAgain(channel: WebSocket, contextId: string): void {
  void sendWsRegistration(channel, contextId).then((ok) => { if (!ok) closeWsForReconnect(channel) })
}

function closeWsForReconnect(ws: WebSocket): void {
  try { ws.close() } catch {}
  if (wsChannel !== ws) return
  stopWsKeepAlive()
  markWsUnregistered()
  wsChannel = null
  scheduleWsReconnect()
}

function enqueueOutboundRecovery(msg: unknown): HostDeliveryResult {
  if (outboundRecoveryQueue.length >= OUTBOUND_RECOVERY_QUEUE_CAP) {
    const dropped = outboundRecoveryQueue.shift()
    console.error("final delivery failure for queued outbound message:", describeMessage(dropped))
  }
  outboundRecoveryQueue.push(msg)
  return "queued"
}

function drainOutboundRecoveryQueue(): void {
  while (outboundRecoveryQueue.length > 0) {
    const msg = outboundRecoveryQueue[0]
    if (!sendWs(msg)) return
    outboundRecoveryQueue.shift()
  }
}

export function sendToHost(msg: unknown, forceWs?: boolean, allowQueue = false): HostDeliveryResult {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel()
    if (!safariNativeRelayClient) {
      return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
    }
    safariNativeRelayClient.enqueue(msg)
    return "queued"
  }
  if (forceWs) {
    if (sendWs(msg)) return "sent"
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
  }
  if (activeTransport === "native" && nativePort) {
    if (postNative(msg)) return "sent"
    // fall through to ws channel if native postMessage failed
  }
  if (activeTransport === "websocket" && wsReady && wsChannel) {
    if (sendWs(msg)) return "sent"
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
  }
  if (nativePort) {
    if (postNative(msg)) return "sent"
    // fall through to ws channel if native postMessage failed
  }
  if (wsReady && wsChannel) {
    if (sendWs(msg)) return "sent"
  }
  return allowQueue ? enqueueOutboundRecovery(msg) : "failed"
}

function scheduleWsReconnect(): void {
  if (wsReconnectTimer) return
  if (wsChannel && (wsChannel.readyState === WebSocketImpl.OPEN || wsChannel.readyState === WebSocketImpl.CONNECTING)) return
  const delay = delayWithJitter(wsReconnectDelay)
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null
    connectWsChannel()
  }, delay)
  wsReconnectDelay = nextReconnectDelay(wsReconnectDelay)
}

function scheduleNativeReconnect(): void {
  if (nativeReconnectTimer) return
  if (nativePort || isConnecting) return
  const delay = delayWithJitter(nativeReconnectDelay)
  nativeReconnectTimer = setTimeout(() => {
    nativeReconnectTimer = null
    connectToHost()
  }, delay)
  nativeReconnectDelay = nextReconnectDelay(nativeReconnectDelay)
}

export function connectToHost(): void {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel()
    return
  }
  if (!hasNativeMessaging()) {
    if (isWsOpen()) markTransportSucceeded("websocket")
    else connectWsChannel()
    return
  }
  if (nativePort || isConnecting) return
  isConnecting = true

  let port: chrome.runtime.Port
  try {
    port = chrome.runtime.connectNative("com.interceptor.host")
  } catch (error) {
    lastNativeError = nativeErrorMessage(error)
    isConnecting = false
    settleProof()
    scheduleNativeReconnect()
    return
  }

  const handshakeTimer = setTimeout(() => {
    console.error("native host handshake timeout (10s)")
    lastNativeError = "Native host handshake timed out."
    disconnectNativePort(port)
    scheduleNativeReconnect()
  }, 10000)

  port.onMessage.addListener((msg: {
    id?: string; type?: string
    action?: { type: string; [key: string]: unknown }
    tabId?: number
  }) => {
    if (msg.type === "pong") {
      lastNativeActivityAt = Date.now()
      adoptWsPort((msg as { wsPort?: unknown }).wsPort)
      const proof = adoptProof((msg as { proof?: unknown }).proof), channel = wsChannel
      if (proof && channel && registered?.ws === channel && registered.proof !== proof) {
        void getOrCreateContextId().then((contextId) => { if (wsChannel === channel) registerAgain(channel, contextId) })
      }
      if (pendingHandshakePort === port) {
        clearTimeout(handshakeTimer)
        pendingHandshakePort = null
        markTransportSucceeded("native")
        nativeReconnectDelay = INITIAL_RECONNECT_DELAY_MS
        if (nativeReconnectTimer) {
          clearTimeout(nativeReconnectTimer)
          nativeReconnectTimer = null
        }
        isConnecting = false
        console.log("native host connected (pong received)")
        void extensionIdentity().then((identity) => {
          // The identity lookup is async: report the connection only while this
          // port still owns the native transport, so the event cannot fall back
          // to the WebSocket after a disconnect and read as a native connection.
          if (nativePort === port && activeTransport === "native") emitEvent("connection_established", identity)
        })
        drainMessageQueue()
      }
      if (keepalivePongTimer) {
        clearTimeout(keepalivePongTimer)
        keepalivePongTimer = null
      }
      return
    }
    lastNativeActivityAt = Date.now()
    handleDaemonMessage(msg)
  })

  port.onDisconnect.addListener(() => {
    const disconnectedPort = port
    // A look for a native host that found none (or one that closed before its handshake) carried none of the requests in flight.
    const neverConnected = pendingHandshakePort === port
    clearTimeout(handshakeTimer)
    isConnecting = false
    const lastError = chrome.runtime.lastError
    lastNativeError = nativeErrorMessage(lastError)
    if (lastError) console.error("native host disconnected:", lastError.message)
    console.log("connection_lost", lastError?.message)
    clearNativeStateFor(disconnectedPort)
    if (isWsOpen()) {
      markTransportSucceeded("websocket")
      if (neverConnected) {
        scheduleNativeReconnect()
        return
      }
      console.log("native host down but ws channel active, switching to websocket")
      recoverPendingRequestsAfterNativeDisconnect(
        pendingRequests,
        (msg) => sendToHost(msg, true, true)
      )
      pendingRequests.clear()
      scheduleNativeReconnect()
      return
    }
    recoverPendingRequestsAfterNativeDisconnect(
      pendingRequests,
      (msg) => sendToHost(msg, true, true)
    )
    pendingRequests.clear()
    scheduleNativeReconnect()
  })

  nativePort = port
  pendingHandshakePort = port
  const ping = safeNativePortPing(port)
  if (!ping.posted) {
    lastNativeError = nativeErrorMessage(ping.error)
    clearTimeout(handshakeTimer)
    clearNativeStateFor(port)
    isConnecting = false
    scheduleNativeReconnect()
  }
}

function handleControlPlaneMessage(
  rawMessage: unknown,
  transport: "websocket" | "safari-native",
): void {
  if (!rawMessage || typeof rawMessage !== "object") return
  const msg = rawMessage as {
    id?: string
    type?: string
    contextId?: string
    action?: { type: string; [key: string]: unknown }
    tabId?: number
    _viaWs?: boolean
  }
  const controlType = registrationControlType(msg)
  if (controlType === "context_conflict") {
    if (transport === "websocket") markWsUnregistered()
    else {
      safariNativeConnecting = false
      if (activeTransport === "safari-native") activeTransport = "none"
    }
    console.error(`[interceptor] context name conflict: '${msg.contextId}' is already registered. Change the context ID in the extension popup.`)
    setContextConflictBadge(chrome)
    return
  }
  if (controlType === "context_registered") {
    hearSetupWord(transport === "websocket" ? wsChannel : safariNativeRelayClient, (msg as { setup?: unknown }).setup)
    if (transport === "websocket") {
      markWsRegistered()
    } else {
      markTransportSucceeded("safari-native")
      safariNativeConnecting = false
      clearContextConflictBadge(chrome)
      drainMessageQueue()
      while (outboundRecoveryQueue.length > 0) {
        safariNativeRelayClient?.enqueue(outboundRecoveryQueue.shift())
      }
    }
    return
  }
  if (msg.type === "setup_result") {
    if (msg.id) setupWaiting.get(msg.id)?.((msg as { result?: SetupAnswer["result"] }).result ?? null)
    return
  }
  if (msg.id && msg.action) {
    // The daemon-facing leg is still its WebSocket; responses must return over
    // the same connection even though JS reaches it through the native appex.
    msg._viaWs = true
    void handleDaemonMessage(msg)
  }
}

export function connectSafariNativeRelayChannel(): void {
  if (!safariNativeRelayEnabled) return
  if (safariNativeRelayClient) {
    safariNativeRelayClient.start()
    return
  }
  const contextId = configuredContextId
  if (!contextId) {
    console.error("Safari native relay requires an explicit context id")
    return
  }
  const runtime = (chrome as unknown as { runtime?: SafariNativeRelayRuntime }).runtime
  if (!runtime) {
    console.error("Safari native relay requires chrome.runtime")
    return
  }
  safariNativeRelayClient = new SafariNativeRelayClient({
    runtime,
    contextId,
    onMessage: (message) => handleControlPlaneMessage(message, "safari-native"),
    onConnectionChange: (connected) => {
      if (!connected) {
        safariNativeConnecting = false
        if (activeTransport === "safari-native") activeTransport = "none"
      }
    },
    onError: (error) => {
      safariNativeConnecting = false
      // A warning, not an error: the loop retries on its own, and WebKit on
      // macOS 27 records every background console.error as an extension error,
      // which failed the packaging bootstrap check with no native host present.
      console.warn("Safari native relay:", error.message)
    },
  })
  safariNativeConnecting = true
  safariNativeRelayClient.start()
}

// Half-open detection state, threaded through pure reducers so every
// transition is testable without a live socket.
export type WsKeepaliveState = { keepalivesSinceAck: number; ackSupported: boolean }

// A fresh socket: no unacked keepalives, and `ackSupported` re-learned from
// THIS connection's first ack rather than inherited. Resetting ackSupported per
// connection is what keeps the gate honest — a daemon that acked on a prior
// socket but was replaced by a non-acking build won't leave the flag latched
// true and false-positive-reconnect a healthy but unacked connection.
export function wsStateOnOpen(): WsKeepaliveState {
  return { keepalivesSinceAck: 0, ackSupported: false }
}

// A keepalive just went out with no reply yet.
export function wsStateOnKeepaliveSent(state: WsKeepaliveState): WsKeepaliveState {
  return { ...state, keepalivesSinceAck: state.keepalivesSinceAck + 1 }
}

// Any inbound frame proves the read side is alive — clear the staleness count.
export function wsStateOnInboundFrame(state: WsKeepaliveState): WsKeepaliveState {
  return { ...state, keepalivesSinceAck: 0 }
}

// A keepalive_ack: this daemon supports acks, so arm half-open detection.
export function wsStateOnAck(state: WsKeepaliveState): WsKeepaliveState {
  return { ...state, ackSupported: true }
}

/**
 * Decide, from inside the outbound keepalive timer, whether the ws is half-open
 * (OPEN at the OS layer but its read side is silently severed — the post-MV3-
 * hibernation failure mode). The outbound setInterval is the one callback that
 * keeps firing while ws.onmessage is wedged, so it must be the detector. Gated
 * on `ackSupported` (set only after this connection's first keepalive_ack)
 * so a daemon that never acks can't trip a permanent false-positive reconnect
 * loop. Pure so the gate is unit-testable.
 */
export function shouldForceWsReconnect(
  ackSupported: boolean,
  keepalivesSinceAck: number,
  missLimit: number,
): boolean {
  return ackSupported && keepalivesSinceAck >= missLimit
}

function startWsKeepAlive(): void {
  if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
  wsKeepAliveTimer = setInterval(() => {
    const channel = wsChannel
    if (!channel || channel.readyState !== WebSocketImpl.OPEN) {
      if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
      wsKeepAliveTimer = null
      return
    }
    if (shouldForceWsReconnect(wsKeepalive.ackSupported, wsKeepalive.keepalivesSinceAck, WS_KEEPALIVE_MISS_LIMIT)) {
      console.error(`ws inbound stale (${wsKeepalive.keepalivesSinceAck} unacked keepalives) — forcing reconnect`)
      // Route through the shared teardown so onclose/backoff/reconnect run
      // exactly as they do for a clean close — no bespoke reconnect timer.
      closeWsForReconnect(channel)
      return
    }
    try {
      channel.send(JSON.stringify({ type: "keepalive", timestamp: Date.now() }))
      wsKeepalive = wsStateOnKeepaliveSent(wsKeepalive)
    } catch {}
  }, 20_000)
}

function stopWsKeepAlive(): void {
  if (wsKeepAliveTimer) clearInterval(wsKeepAliveTimer)
  wsKeepAliveTimer = null
}

async function getOrCreateContextId(): Promise<string> {
  const legacyConfigured = (globalThis as { INTERCEPTOR_APP_CONTEXT_ID?: unknown }).INTERCEPTOR_APP_CONTEXT_ID
  const configured = configuredContextId ?? legacyConfigured
  const storage = (chrome as unknown as {
    storage?: { local?: Pick<typeof chrome.storage.local, "get" | "set"> }
  }).storage?.local
  if (typeof configured === "string" && configured.length > 0) {
    // The fixed Safari identity is sufficient to register. Storage is only a
    // convenience here and must not become a control-plane dependency.
    try { await storage?.set({ contextId: configured }) } catch {}
    return configured
  }
  const stored = storage
    ? await storage.get("contextId") as { contextId?: string }
    : {}
  if (stored?.contextId) return stored.contextId
  const id = crypto.randomUUID()
  try { await storage?.set({ contextId: id }) } catch {}
  return id
}

export function connectWsChannel(): void {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel()
    return
  }
  if (wsChannel && (wsChannel.readyState === WebSocketImpl.OPEN || wsChannel.readyState === WebSocketImpl.CONNECTING)) return
  try {
    const ws = new WebSocketImpl(wsEndpoint())
    wsChannel = ws
    ws.onopen = async () => {
      if (wsChannel !== ws) {
        try { ws.close() } catch {}
        return
      }
      markWsUnregistered()
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer)
        wsReconnectTimer = null
      }
      // Fresh socket: reset staleness AND re-learn ack support from this
      // connection's first ack (see wsStateOnOpen — don't inherit a prior
      // socket's capability flag).
      wsKeepalive = wsStateOnOpen()
      startWsKeepAlive()
      const contextId = await getOrCreateContextId()
      if (wsChannel !== ws) {
        try { ws.close() } catch {}
        return
      }
      if (ws.readyState !== WebSocketImpl.OPEN) return
      if (!(await sendWsRegistration(ws, contextId))) {
        closeWsForReconnect(ws)
        return
      }
      console.log("ws channel connected; context registration requested")
    }
    ws.onmessage = (event) => {
      if (wsChannel !== ws) return
      // Any inbound frame proves the read side is alive — clear the half-open
      // counter regardless of the frame's kind.
      wsKeepalive = wsStateOnInboundFrame(wsKeepalive)
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : "")
        if (msg?.type === "keepalive_ack") {
          // First ack on this connection: arm half-open detection.
          wsKeepalive = wsStateOnAck(wsKeepalive)
          return
        }
        console.log("ws onmessage:", describeMessage(msg))
        handleControlPlaneMessage(msg, "websocket")
      } catch (err) {
        console.error("ws onmessage error:", err)
      }
    }
    ws.onclose = () => {
      if (wsChannel !== ws) return
      stopWsKeepAlive()
      markWsUnregistered()
      wsChannel = null
      scheduleWsReconnect()
    }
    ws.onerror = () => {
      if (wsChannel !== ws) return
      stopWsKeepAlive()
      markWsUnregistered()
      wsChannel = null
      scheduleWsReconnect()
    }
  } catch {
    markWsUnregistered()
    wsChannel = null
    scheduleWsReconnect()
  }
}

// --- The popup's AI apps: which of them lack Interceptor, and adding it to one ---
const SETUP_WAIT_MS = 25_000
/** What the daemon said about installs, and the connection it said it on. It counts for that one only. */
let setupWord: { on: unknown; word: unknown } | undefined
const setupWaiting = new Map<string, (result: SetupAnswer["result"]) => void>()

function hearSetupWord(on: unknown, word: unknown): void {
  // An answer that was still to come went down with the connection it was asked on.
  if (setupWord?.on !== on) for (const answer of [...setupWaiting.values()]) answer(null)
  setupWord = { on, word }
}

function setupState(): SetupAnswer["state"] {
  // A copy in a desktop app, or a host with no native messaging, can never show what it is.
  if (!safariNativeRelayEnabled && !hasNativeMessaging()) return "none"
  const on = safariNativeRelayEnabled ? activeTransport === "safari-native" && safariNativeRelayClient : isWsOpen() && wsChannel
  if (!on || setupWord?.on !== on) return "connecting"
  const word = setupWord.word
  return word === undefined ? "old" : word === "ready" || word === "unconfirmed" ? word : "unavailable"
}

/** Sent once and never queued: an install whose answer is lost is not repeated. Null: no answer. */
function askSetup(install: string | undefined): Promise<SetupAnswer["result"]> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID(), message = { type: "setup", id, install }
    const done = (result: SetupAnswer["result"]) => { clearTimeout(limit); setupWaiting.delete(id); resolve(result) }
    const limit = setTimeout(() => done(null), SETUP_WAIT_MS)
    setupWaiting.set(id, done)
    if (safariNativeRelayEnabled) safariNativeRelayClient!.sendOnce(message, () => done(null))
    else if (!sendWs(message)) done(null)
  })
}

/** Our own popup, and nothing that only looks like it: a page, a content script, another extension, or popup.html in a tab. */
function isOwnPopup(sender: chrome.runtime.MessageSender | undefined): boolean {
  return !!sender && sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL("popup.html")
}

async function answerPopup(install: unknown): Promise<SetupAnswer> {
  const state = setupState()
  if (state !== "ready") return { state }
  return { state, result: await askSetup(typeof install === "string" ? install : undefined) }
}

// --- SW Keepalive responder (content script heartbeat) ---
let lastSwKeepalive = 0

export function registerSwKeepaliveListener(): void {
  const onMessage = (chrome as unknown as {
    runtime?: { onMessage?: typeof chrome.runtime.onMessage }
  }).runtime?.onMessage
  if (!onMessage?.addListener) return
  onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "interceptor_connection_status") {
      sendResponse(connectionSnapshot())
      return false
    }
    // Which AI apps a person has is nobody else's business, so asking takes the same as adding.
    if (msg?.type === "interceptor_setup") {
      if (!isOwnPopup(sender)) return false
      void answerPopup(msg.install).then(sendResponse)
      return true
    }
    if (msg?.type !== "sw_keepalive") return false
    const now = Date.now()
    if (now - lastSwKeepalive < 20_000) {
      sendResponse({ leader: false })
    } else {
      lastSwKeepalive = now
      sendResponse({ leader: true })
    }
    return false
  })
}

export function registerStorageContextListener(): void {
  const onChanged = (chrome as unknown as {
    storage?: { onChanged?: typeof chrome.storage.onChanged }
  }).storage?.onChanged
  if (!onChanged?.addListener) return
  onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.contextId) return
    const newId = changes.contextId.newValue
    if (typeof newId !== "string" || newId.length === 0) return
    if (!newId || !wsChannel || wsChannel.readyState !== WebSocketImpl.OPEN) return
    registerAgain(wsChannel, newId)
  })
}

export function registerAlarmListener(): void {
  const alarms = (chrome as unknown as { alarms?: typeof chrome.alarms }).alarms
  if (typeof alarms?.create !== "function" || !alarms.onAlarm?.addListener) return
  const creation = alarms.create("keepalive", { periodInMinutes: 1 })
  if (creation && typeof (creation as Promise<void>).catch === "function") {
    ;(creation as Promise<void>).catch((err) => console.warn("keepalive alarm unavailable:", err))
  }
  alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== "keepalive") return
    if (!nativePort) connectToHost()
    if (!wsChannel || wsChannel.readyState === WebSocket.CLOSED) connectWsChannel()
    if (activeTransport === "native" && nativePort) {
      if (shouldSkipNativeKeepalive(Date.now(), lastNativeActivityAt, RECENT_NATIVE_ACTIVITY_GRACE_MS)) return
      const port = nativePort
      const res = safeNativePortPing(port)
      if (!res.posted) {
        console.error("native keepalive ping failed:", res.error)
        clearNativeStateFor(port)
        return
      }
      keepalivePongTimer = setTimeout(() => {
        console.error(`keepalive pong timeout (${NATIVE_KEEPALIVE_PONG_TIMEOUT_MS / 1000}s) — forcing reconnect`)
        disconnectNativePort(port)
      }, NATIVE_KEEPALIVE_PONG_TIMEOUT_MS)
    }
  })
}
