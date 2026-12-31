import {
  unlinkSync, existsSync, appendFileSync, statSync, readFileSync, writeFileSync,
  mkdirSync, openSync, readSync, writeSync, closeSync, renameSync,
} from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { validateBinarySinkPath, binarySinkIntegrityError } from "./binary-sink"
import { osClick, osKey, osType, osMove, generateBezierPath, translateCoords } from "./os-input-loader"
import { BACKGROUND_OS_ACTIONS, confirmDelivery, deliverInBackground, deliverInOwnWindow, type BackgroundTarget } from "./os-background"
import { IS_WIN, SOCKET_PATH, IPC_PORT, PID_PATH, LOCK_PATH, LOG_PATH, EVENTS_PATH, WS_PORT, EVENTS_MAX_SIZE, MAX_UPLOAD_FRAME_BYTES, transportLabel } from "../shared/platform"
import {
  MONITOR_EVENT_NAMES,
  appendSessionEvent,
  appendSessionNetArtifact,
  type MonitorAttachmentMeta,
  type MonitorEvent,
  type MonitorSessionMeta,
  MACRO_RECORDING,
  readSessionMeta,
  updateSessionMeta,
} from "../shared/monitor-artifacts"
import { applyDefaultContext, chooseOutboundTransport, isRelayPing, MAX_RESPONSE_CHARS, relaySlotAfterClose, responseCapFor, truncateResponse, validateContextRouting } from "./outbound-routing"
import { interceptorCli, runSetup } from "./setup"
import { APP_CONTEXT_PREFIX } from "../shared/cdp-app"
import { SETUP_APP_IDS, type SetupWord } from "../shared/setup-apps"
import { claimContextId, describeContexts, isSafariHandler, ProvenNames, recordExtensionIdentity, type ContextSocket } from "./context-registration"
import { extensionIdFromOrigin, installTypeLabel, isAllowedWsOrigin, isOwnExtensionOrigin } from "../shared/extension-identity"
import { bridgePidPath, bridgeSocketPath } from "../shared/bridge-paths"
import { failPendingBridgeRequests, formatBridgeUnavailableError, getBridgeRecoveryActions, getBridgeRecoveryLayout } from "./bridge-recovery"
import { consoleUser, currentUserName, probeGuiSession, type BridgeLaunchOpts } from "../shared/gui-session"
import { socketWriteAll, drainSocketQueue, releaseSocketQueue } from "./socket-write"
import { callDesktopProvider, watchDesktopProviderReconnect } from "./desktop-provider"
import { desktopProviderBinary } from "../shared/desktop-provider"
import { browserOsInputSupport } from "./browser-os-input"
import { createBrowserOsInputCache, needsBrowserOsInput } from "./browser-os-input-cache"
import { claimOsInputPlan } from "./os-input-plan"
import {desktopContainerActionError,desktopContainerDeadline} from "../shared/desktop-container-validation"
import {callNativeRegistration} from './native-registration'
import {bindNativeSecretTarget,bindMacAuthDialogTarget,bindNativeAuthDialogTarget} from './native-secret-delivery'
import { macosAction, isDesktopActionType } from "../shared/desktop-contract"
import { captureSpinSample, spinWatchdogStep, SPIN_EXIT_TICKS, type SpinWatchdogState } from "./spin-watchdog"
import { browserProof, cleanupOwnedRuntimeFiles, clearDaemonRuntimeFiles, constantTimeTokenEquals, decideDaemonStartupRole, decideSingletonGate, defaultLifecycleDeps, generateShutdownToken, parseDaemonPidFile, readLockFile, readPidState, spawnDetachedStandaloneDaemon, writeLockFile, wsCommandToken } from "./lifecycle"
import { DAEMON_HEALTH_SERVICE, LEGACY_HEALTH_BODY, probeDaemonHealth } from "../shared/daemon-health"
import { assertNoInstallMaintenance } from "../shared/install-maintenance"
import { VERSION } from "../cli/version"
import { handleMacroOp, CLI_MACRO_OPS } from "./macro-ops"
import { MacroRuns } from "./macro-runs"
import { actionLogSummary, inboundLogSummary, outboundLogSummary, isSecretBearing, keyForLog } from "./redact"
import * as secrets from "./secrets"
import { ARMED_MS, Ceremonies, readPasskey, storedPasskey } from "./passkeys"
import { isOtpauthUri, keyWarning } from "./totp"
import {desktopSecretActionError,desktopSecretResultError} from "../shared/desktop-secret-validation"
import * as browserCreds from "./browser-creds"
import { CdpManager, CDP_ACTION_TYPES } from "./cdp/manager"
import { CDP_CONTEXT_PREFIX } from "../shared/cdp-app"
import { IosManager, type RunnerRegistration } from "./ios/manager"
import { createRunnerListener } from "./ios/runner-listener"
import { remoteDialBack } from "./ios/ws-host"
import { anyRunnerSecret } from "./ios/state"
import { IosWebManager } from "./ios/web-manager"
import { IosDeviceServiceManager } from "./ios/service-manager"
import { IosDevServiceManager } from "./ios/dev-manager"
import { IOS_ACTION_TYPES, IOS_CONTEXT_PREFIX, IOS_REGISTER_TYPE, IOS_VERB_TYPES } from "../shared/ios-device"
import { IOS_WEB_ACTION_TYPES } from "../shared/ios-web"
import { IOS_SVC_ACTION_TYPES } from "../shared/ios-service"
import { IOS_DEV_ACTION_TYPES } from "../shared/ios-dev"
import {
  NATIVE_REGISTER_TYPE, NATIVE_DELEGATE_TYPE, NATIVE_CONTEXT_PREFIX,
  type NativeAgentState, type CodeSlice, type NativeWayIn,
} from "../shared/native-agent"

// Legacy experiment: older packages could run this binary as the
// com.interceptor.ios-tunnel root helper. Current packages remove that helper;
// keep the branch only so old installs fail predictably instead of falling into
// normal daemon startup.
if (process.argv.includes("--ios-tunnel-helper")) {
  const { runTunnelHelper } = await import("./ios/tunnel-helper/helper")
  await runTunnelHelper()
}

// ── Native Bridge (interceptor-bridge) connection ────────────────────────────────
// Per-user runtime files (shared/bridge-paths.ts mirrors the bridge's
// Platform.runtimeDir). The daemon and bridge install together, so the daemon
// looks only at the current layout; user-facing detection (status, diagnose,
// preflight) is what falls back to the legacy /tmp paths.
const BRIDGE_SOCKET_PATH = bridgeSocketPath()
const BRIDGE_PID_PATH = bridgePidPath()
const BRIDGE_RECONNECT_MS = 2000
const BRIDGE_CONNECT_TIMEOUT_MS = 5000
const BRIDGE_RECOVERY_ACTION_TIMEOUT_MS = 1500

let bridgeSocket: ReturnType<typeof Bun.connect> extends Promise<infer T> ? T | null : never = null as any
let bridgeBuffer = Buffer.alloc(0)
let bridgeConnect: Promise<boolean> | null = null
let bridgeSpawnAttempted = false
const bridgePending = new Map<string, {
  resolve: (response: string) => void
  timer: ReturnType<typeof setTimeout>
  cliSocket: { write: (data: Buffer | string) => number }
  startTime: number
  actionType: string
}>()

function isBridgeAlive(): boolean {
  try {
    const pid = parseInt(readFileSync(BRIDGE_PID_PATH, "utf-8").trim())
    if (isNaN(pid)) return false
    process.kill(pid, 0)
    return true
  } catch { return false }
}

function readBridgeRecoveryLayout() {
  return getBridgeRecoveryLayout({
    exists: existsSync,
    home: process.env.HOME ?? "",
    importMetaUrl: import.meta.url,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
  })
}

// Probe whether the bridge LaunchAgent is actually bootstrapped into the
// user's GUI domain. A plist file existing on disk doesn't mean it's loaded —
// pkg postinstalls can (and do) fail the bootstrap call silently, leaving the
// agent unregistered. Distinguishes "user should kickstart" from "user must
// bootstrap first". Returns false on non-darwin or when the probe fails.
function isLaunchAgentBootstrapped(): boolean {
  if (process.platform !== "darwin") return false
  if (typeof process.getuid !== "function") return false
  try {
    const result = spawnSync("launchctl", ["print", `gui/${process.getuid()}/com.interceptor.bridge`], {
      encoding: "utf-8",
      stdio: ["ignore", "ignore", "ignore"],
    })
    return result.status === 0
  } catch {
    return false
  }
}

// What the bridge hint and the recovery ladder need to know about this
// account's launchd state. An ssh session or a service account has no
// gui/<uid> domain, so no bootstrap can help; the honest answer names the
// account and who owns the screen (shared/gui-session.ts).
function bridgeLaunchState(): BridgeLaunchOpts {
  const uid = typeof process.getuid === "function" ? process.getuid() : null
  const guiSession = uid === null ? "unknown" : probeGuiSession(uid)
  return {
    launchAgentLoaded: isLaunchAgentBootstrapped(),
    guiSession,
    consoleUser: guiSession === "absent" ? consoleUser() : null,
    user: currentUserName(),
    uid,
  }
}

async function waitForBridgeSocket(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(BRIDGE_SOCKET_PATH)) return true
    await Bun.sleep(100)
  }
  return existsSync(BRIDGE_SOCKET_PATH)
}

async function spawnBridge(): Promise<boolean> {
  if (bridgeSpawnAttempted) return false
  bridgeSpawnAttempted = true
  try {
    const layout = readBridgeRecoveryLayout()
    const state = bridgeLaunchState()
    if (state.guiSession === "absent") {
      log(`bridge not started: ${state.user ?? "this account"} (uid ${state.uid}) has no GUI login on this Mac${state.consoleUser ? ` (the screen belongs to ${state.consoleUser})` : ""}`)
      return false
    }
    const actions = getBridgeRecoveryActions(layout, existsSync, state)
    if (actions.length === 0) {
      log("bridge binary not found — cannot auto-spawn")
      return false
    }

    for (const action of actions) {
      try {
        log(`bridge recovery attempt: ${action.kind}`)
        const child = spawn(action.command, action.args, { detached: true, stdio: "ignore" })
        child.unref()
      } catch (err) {
        log(`bridge recovery launch failed (${action.kind}): ${(err as Error).message}`)
        continue
      }

      if (await waitForBridgeSocket(BRIDGE_RECOVERY_ACTION_TIMEOUT_MS)) return true
    }

    return existsSync(BRIDGE_SOCKET_PATH)
  } finally {
    setTimeout(() => { bridgeSpawnAttempted = false }, 10000)
  }
}

// One connection, one attempt at a time: the timers and every request share it. The pending
// map and receive buffer below belong to that single connection.
function connectBridge(): Promise<boolean> {
  if (bridgeSocket) return Promise.resolve(true)
  return bridgeConnect ??= openBridge().finally(() => { bridgeConnect = null })
}

async function openBridge(): Promise<boolean> {
  if (!existsSync(BRIDGE_SOCKET_PATH)) {
    if (!isBridgeAlive()) {
      const recovered = await spawnBridge()
      if (!recovered || !existsSync(BRIDGE_SOCKET_PATH)) return false
    } else {
      return false
    }
  }
  try {
    const sock = await Bun.connect({
      unix: BRIDGE_SOCKET_PATH,
      socket: {
        open(socket) {
          log("bridge connected")
          browserInputCache.invalidate()
          bridgeSocket = socket as any
          bridgeBuffer = Buffer.alloc(0)
        },
        data(_socket, raw) {
          bridgeBuffer = Buffer.concat([bridgeBuffer, Buffer.from(raw)])
          processBridgeBuffer()
        },
        drain(socket) {
          // Issue #229: flush frame tails the 8 KiB unix send buffer rejected.
          drainSocketQueue(socket as any)
        },
        close(socket) {
          // Issue #222: fail in-flight requests now, not at the CLI's timeout.
          const failed = failPendingBridgeRequests(bridgePending)
          log(`bridge disconnected${failed ? ` (failed ${failed} in-flight request(s))` : ""}`)
          releaseSocketQueue(socket as any)
          bridgeSocket = null as any
          browserInputCache.invalidate()
          // Schedule reconnect
          setTimeout(() => connectBridge(), BRIDGE_RECONNECT_MS)
        },
        error(_socket, err) {
          log(`bridge socket error: ${err.message}`)
        }
      }
    })
    bridgeSocket = sock as any
    return true
  } catch (err) {
    log(`bridge connect failed: ${(err as Error).message}`)
    if (!isBridgeAlive()) {
      const recovered = await spawnBridge()
      if (recovered && existsSync(BRIDGE_SOCKET_PATH)) return openBridge()
    }
    return false
  }
}

function processBridgeBuffer(): void {
  while (bridgeBuffer.length >= 4) {
    const msgLen = bridgeBuffer.readUInt32LE(0)
    if (msgLen === 0 || msgLen > 10 * 1024 * 1024) {
      log(`bridge: invalid message length: ${msgLen}`)
      bridgeBuffer = Buffer.alloc(0)
      return
    }
    if (bridgeBuffer.length < 4 + msgLen) return
    const jsonBuf = bridgeBuffer.subarray(4, 4 + msgLen)
    bridgeBuffer = bridgeBuffer.subarray(4 + msgLen)
    try {
      const msg = JSON.parse(jsonBuf.toString("utf-8")) as { id?: string; result?: unknown }
      if (msg.id) {
        const pending = bridgePending.get(msg.id)
        if (pending) {
          clearTimeout(pending.timer)
          const duration = Date.now() - pending.startTime
          const result = msg.result as { success?: boolean } | undefined
          log(`bridge resp [${msg.id.slice(0, 8)}] ${result?.success ? "ok" : "err"} ${pending.actionType} ${duration}ms`)
          emitEvent("request_complete", { requestId: msg.id, action: pending.actionType, duration, success: result?.success ?? false })
          pending.resolve(JSON.stringify(msg))
          bridgePending.delete(msg.id)
        }
      }
    } catch (err) {
      log(`bridge: json parse error: ${(err as Error).message}`)
    }
  }
}

function sendToBridge(id: string, action: Record<string, unknown>, cliSocket: { write: (data: Buffer | string) => number }, actionType: string, answered?: Answered): void {
  const payload = JSON.stringify({ id, action })
  const encoded = Buffer.from(payload, "utf-8")
  const header = Buffer.alloc(4)
  header.writeUInt32LE(encoded.byteLength, 0)
  const frame = Buffer.concat([header, encoded])
  try {
    // Issue #229: a bare write() truncated any frame > 8 KiB and desynced the
    // bridge's framing; queue the tail and let the drain handler finish it.
    socketWriteAll(bridgeSocket as any, frame)
  } catch (err) {
    log(`bridge write error: ${(err as Error).message}`)
    socketWriteFramed(cliSocket, JSON.stringify({ id, result: { success: false, code: "bridge_lost", error: "bridge connection lost" } }))
    return
  }
  const timer = setTimeout(() => {
    bridgePending.delete(id)
    log(`bridge request timeout: ${id}`)
    socketWriteFramed(cliSocket, JSON.stringify({ id, result: { success: false, error: "bridge timeout" } }))
  }, actionType === 'desktop_container_run' && !desktopContainerActionError(action) ? Math.max(REQUEST_TIMEOUT_MS,desktopContainerDeadline(action)) : REQUEST_TIMEOUT_MS)
  bridgePending.set(id, {
    resolve: (response: string) => {
      clearTimeout(timer)
      answered?.(JSON.parse(response).result)
      socketWriteFramed(cliSocket, response, responseCapFor(action))
    },
    timer,
    cliSocket: cliSocket,
    startTime: Date.now(),
    actionType
  })
}

// Runtime Agent surface: forward a `delegate` frame from an in-process
// agent to the Swift bridge (a macos_* action), then send the bridge's
// {id,result} back to the agent's WebSocket. This is how the injected agent
// piggybacks on the bridge's already-granted TCC (Accessibility / Screen
// Recording / Apple Events) instead of the re-signed target's reset grants.
function forwardDelegateToBridge(
  id: string,
  action: Record<string, unknown>,
  agentWs: { send: (data: string) => void },
  contextId: string,
): void {
  const actionType = (action?.type as string) || "unknown"
  emitEvent("native_delegate", { contextId, action: actionType, requestId: id })
  const fail = (error: string, code?: string) => {
    try { agentWs.send(JSON.stringify({ id, result: { success: false, code, error } })) } catch {}
  }
  const dispatch = () => {
    const payload = JSON.stringify({ id, action })
    const encoded = Buffer.from(payload, "utf-8")
    const header = Buffer.alloc(4)
    header.writeUInt32LE(encoded.byteLength, 0)
    try {
      socketWriteAll(bridgeSocket as any, Buffer.concat([header, encoded]))
    } catch {
      fail("bridge connection lost", "bridge_lost")
      return
    }
    const timer = setTimeout(() => {
      bridgePending.delete(id)
      fail("bridge timeout")
    }, REQUEST_TIMEOUT_MS)
    bridgePending.set(id, {
      resolve: (response: string) => { clearTimeout(timer); try { agentWs.send(response) } catch {} },
      timer,
      cliSocket: { write: () => 0 } as any,
      startTime: Date.now(),
      actionType,
    })
  }
  if (bridgeSocket) dispatch()
  else connectBridge().then((ok) => { (ok && bridgeSocket) ? dispatch() : fail("bridge unavailable for delegation", "bridge_unreachable") })
}

// Route a macos_ action to the bridge, connecting first when needed.
function routeToBridge(id: string, action: Record<string, unknown>, socket: { write: (data: Buffer | string) => number }, actionType: string, answered?: Answered): void {
  if (process.platform !== "darwin") {
    callDesktopProvider(action).then(result => { answered?.({ ...result }); socketWriteFramed(socket, JSON.stringify({ id, result })) })
    return
  }
  if (bridgeSocket) {
    sendToBridge(id, action, socket, actionType, answered)
    return
  }
  connectBridge().then((connected) => {
    if (connected && bridgeSocket) {
      sendToBridge(id, action, socket, actionType, answered)
    } else {
      answered?.({ success: false, delivered: false })
      socketWriteFramed(socket, JSON.stringify({
        id,
        result: { success: false, code: "bridge_unreachable", error: formatBridgeUnavailableError(readBridgeRecoveryLayout(), bridgeLaunchState()) },
      }))
    }
  })
}

// ── issue #244: secret vault plumbing ───────────────────────────────────────────
//
// The daemon is the only process that ever holds a resolved secret. Every
// entry point below logs the action first (name only, see daemon/redact.ts),
// then resolves, then hands the value to exactly one delivery leg.

type DaemonResult = { success: boolean; error?: string; data?: unknown; [k: string]: unknown }
/** Hears what the receiver of a value says. It is not called when no answer comes. */
type Answered = (result: DaemonResult | undefined) => void
type CliRequest = { id?: string; action?: unknown; tabId?: number; contextId?: string; defaultContextId?: string }

/** Ask the bridge and await its result as a promise (same framing as sendToBridge). */
function bridgeCall(action: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<DaemonResult> {
  if (process.platform !== "darwin") return callDesktopProvider(action, timeoutMs).then(result => ({ ...result }))
  return new Promise((resolve) => {
    const id = crypto.randomUUID()
    const actionType = String(action.type ?? "unknown")
    const fail = (error: string, code?: string) => resolve({ success: false, code, error })
    const dispatch = () => {
      const encoded = Buffer.from(JSON.stringify({ id, action }), "utf-8")
      const header = Buffer.alloc(4)
      header.writeUInt32LE(encoded.byteLength, 0)
      try { socketWriteAll(bridgeSocket as any, Buffer.concat([header, encoded])) } catch { fail("bridge connection lost", "bridge_lost"); return }
      const timer = setTimeout(() => { bridgePending.delete(id); fail("bridge timeout") }, timeoutMs)
      bridgePending.set(id, {
        resolve: (response: string) => {
          clearTimeout(timer)
          try {
            const parsed = JSON.parse(response) as { result?: DaemonResult }
            resolve(parsed.result ?? { success: false, error: "empty bridge result" })
          } catch { fail("bridge response parse error") }
        },
        timer,
        cliSocket: { write: () => 0 } as any,
        startTime: Date.now(),
        actionType,
      })
    }
    if (bridgeSocket) dispatch()
    else connectBridge().then((ok) => {
      if (ok && bridgeSocket) dispatch()
      else fail(formatBridgeUnavailableError(readBridgeRecoveryLayout(), bridgeLaunchState()), "bridge_unreachable")
    })
  })
}

/** Names that were asked for by a browser that could not prove itself while they belong to one that did. */
const refusedNames = new Set<string>()

function checkRouting(contextId?: string, fromDefault = false) {
  const checked = validateContextRouting({
    contextId,
    fromDefault,
    connectedContexts: [...extensionWsMap.keys()],
    nativeRelayAvailable: !!nativeRelaySocket,
    cdpContexts: cdpManager.contextIds(),
    iosContexts: iosManager.contextIds(),
    onlyByName: provenNames.known ? [...extensionWsMap].filter(([, ws]) => !ws.__proven).map(([id]) => id) : [],
  })
  if (!checked.ok && contextId && refusedNames.has(contextId)) checked.error += "; a browser asked for this name and could not prove that it runs Interceptor's extension: reload or update the extension there"
  return checked
}

/** The connection that a browser command with this context goes to. */
type BrowserLink = { contextId?: string; socket: object; proven: boolean }
function browserLink(contextId?: string): BrowserLink | undefined {
  const ws = resolveExtensionWs(contextId)
  if (ws) return { contextId, socket: ws, proven: ws.__proven === true }
  if (nativeRelaySocket) return { contextId, socket: nativeRelaySocket, proven: isOwnExtensionOrigin(nativeRelayOrigin) }
  if (!STANDALONE && stdinAlive) return { contextId, socket: process.stdin, proven: isOwnExtensionOrigin(nativeCallerOrigin()) }
  return undefined
}
const BROWSER_CHANGED = "the browser that said which page it shows is not connected any more; nothing was sent, run the command again"
const sameBrowser = (link: BrowserLink): boolean => browserLink(link.contextId)?.socket === link.socket
/** What the person is told before a saved value goes to a browser that could not prove itself. Anybody can choose a name. */
function doubtAbout(link: BrowserLink): string | undefined {
  if (link.proven) return undefined
  const name = ((link.socket as ContextSocket).__contextId ?? "unnamed").replace(/[^\w .:@-]/g, "?").slice(0, 40)
  return `The browser "${name}" could not prove that it runs Interceptor's extension, so it may not really show that page.`
}

/** Ask the extension (one tab) and await its result as a promise. With `link` it goes to that connection or nowhere. */
function extensionCall(action: Record<string, unknown>, contextId?: string, tabId?: number, timeoutMs = 15_000, osRoute?: OsRoute, link = osRoute?.link): Promise<DaemonResult> {
  return new Promise((resolve) => {
    const validation = checkRouting(contextId)
    if (!validation.ok) { resolve({ success: false, code: validation.code, error: validation.error }); return }
    const id = crypto.randomUUID()
    const timer = setTimeout(() => { pendingRequests.delete(id); resolve({ success: false, error: "timeout" }) }, timeoutMs)
    pendingRequests.set(id, {
      resolve: (response: string) => {
        clearTimeout(timer)
        try {
          const parsed = JSON.parse(response) as { result?: DaemonResult }
          resolve(parsed.result ?? { success: false, error: "empty result" })
        } catch { resolve({ success: false, error: "response parse error" }) }
      },
      timer,
      socket: { write: () => 0, remoteAddress: "daemon" } as any,
      startTime: Date.now(),
      actionType: String(action.type ?? "unknown"),
      sensitiveText: osRoute?.sensitiveText,
      link,
      osRoute,
    })
    void sendBrowserRequest(id, action, tabId, contextId)
  })
}

/** The extension dispatch tail: context validation, timeout, pending entry, send. */
function dispatchToExtension(id: string, request: CliRequest, socket: Bun.Socket<undefined>, actionType: string, sensitiveText?: string, link?: BrowserLink, answered?: Answered): void {
  const routed = applyDefaultContext(request.contextId, request.defaultContextId, [...extensionWsMap.keys()])
  request.contextId = routed.contextId
  const contextValidation = checkRouting(routed.contextId, routed.fromDefault)
  if (!contextValidation.ok) {
    answered?.({ success: false, delivered: false })
    socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, code: contextValidation.code, error: contextValidation.error } }))
    return
  }

  const timer = setTimeout(() => {
    pendingRequests.delete(id)
    timedOutRequests.add(id)
    setTimeout(() => timedOutRequests.delete(id), 60_000)
    log(`request timeout: ${id}`)
    emitEvent("request_timeout", { requestId: id, action: actionType })
    socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: "timeout" } }))
  }, requestTimeoutForAction(actionType))
  pendingRequests.set(id, {
    resolve: (response: string) => {
      clearTimeout(timer)
      answered?.(JSON.parse(response).result)
      socketWriteFramed(socket, response, responseCapFor(request.action))
    },
    timer,
    socket,
    startTime: Date.now(),
    actionType,
    sensitiveText,
    link,
  })

  void sendBrowserRequest(id, request.action as Record<string, unknown>, request.tabId, request.contextId)
}

const browserInputCache = createBrowserOsInputCache(() => {
  const full = process.platform === "darwin" ? readBridgeRecoveryLayout().mode !== "browser-only" : !!desktopProviderBinary()
  return browserOsInputSupport(full, action => bridgeCall(action, 600))
})
watchDesktopProviderReconnect(() => browserInputCache.invalidate())

/** IPC, WebSocket and internal retries use the same host qualification. */
async function sendBrowserRequest(id: string, original: Record<string, unknown>, tabId?: number, contextId?: string): Promise<void> {
  try {
    let action = original
    const type = String(action.type)
    if (needsBrowserOsInput(action)) {
      const osInput = await browserInputCache.get()
      const op = osInput[(type.startsWith("os_") ? type.slice(3) : "click") as "click" | "key" | "type" | "move"]
      if (type.startsWith("os_") && !op.available) {
        handleNativeMessage({ id, result: { success: false, delivered: false, error: op.reason } })
        return
      }
      action = { ...action, osInput, backgroundOk: type !== "os_move" && op.background,
        nativeInput: process.platform !== "darwin" || !op.foreground ? process.platform : undefined }
      const pending = pendingRequests.get(id)
      if (pending) pending.osRequested = type === "scene_click" && action.os === true
      if (pending && type !== "capabilities" && type !== "os_move" && op.available) {
        pending.osRoute = { action, contextId, sensitiveText: pending.sensitiveText, link: pending.link, ...pending.osRoute }
      }
    }
    const pending = pendingRequests.get(id)
    if (!pending) return
    if (pending.link && !(pending.link.contextId === contextId && sameBrowser(pending.link))) {
      handleNativeMessage({ id, result: { success: false, code: "target_gone", error: BROWSER_CHANGED } })
      return
    }
    pending.asked = { action, contextId }
    sendNativeMessage({ id, action, tabId }, contextId)
  } catch (error) {
    handleNativeMessage({ id, result: { success: false, error: `OS input qualification failed before delivery: ${String(error)}` } })
  }
}

const SECRET_DELIVERY_TYPES = new Set(["desktop_type", "macos_type", "macos_authdialog", "desktop_authdialog", "input_text", "find_and_type", "os_type", "ios_type", "ios_keys", "ios_unlock", "macos_sudo"])
// issue #248: browser saved-login fills go to browser input legs only.
const BROWSER_LOGIN_TYPES = new Set(["input_text", "find_and_type", "os_type"])

const bunVault = new secrets.BunSecretsVault()

/** Items in the data protection keychain owned by the signed bridge. */
class BridgeVault implements secrets.Vault {
  readonly backend = "data-protection-keychain"
  async set(name: string, value: string): Promise<void> {
    const r = await bridgeCall({ type: "macos_secrets", sub: "set", name, value }, 20_000)
    if (!r.success) throw new Error(r.error || "bridge keychain write failed")
  }
  async get(name: string): Promise<string | null> {
    const r = await bridgeCall({ type: "macos_secrets", sub: "get", name }, 20_000)
    if (!r.success) {
      if (/not found/i.test(r.error || "")) return null
      throw new Error(r.error || "bridge keychain read failed")
    }
    const d = r.data as { value?: unknown } | undefined
    return typeof d?.value === "string" ? d.value : null
  }
  async delete(name: string): Promise<boolean> {
    const r = await bridgeCall({ type: "macos_secrets", sub: "delete", name }, 20_000)
    if (r.success) return true
    if (r.error === `secret '${name}' not found`) return false
    throw new Error(r.error || "bridge keychain delete failed")
  }
}

/** Writes go to the bridge; reads fall back to the login keychain (v1 items); deletes clear both. */
class LayeredVault implements secrets.Vault {
  readonly backend = "data-protection-keychain"
  constructor(private primary: BridgeVault, private fallback: secrets.BunSecretsVault) {}
  async set(name: string, value: string): Promise<void> {
    await this.primary.set(name, value)
    await this.fallback.delete(name)
  }
  async get(name: string): Promise<string | null> {
    const v = await this.primary.get(name)
    if (v !== null) return v
    return this.fallback.get(name)
  }
  async delete(name: string): Promise<boolean> {
    const a = await this.primary.delete(name)
    const b = await this.fallback.delete(name)
    return a || b
  }
}

let vaultProbe: { dataProtection: boolean; checkedAt: number } | null = null

async function bridgeDataProtection(force = false): Promise<boolean> {
  if (!force && vaultProbe && Date.now() - vaultProbe.checkedAt < 60_000) return vaultProbe.dataProtection
  const r = await bridgeCall({ type: "macos_secrets", sub: "status" }, 10_000)
  const dp = r.success && (r.data as { dataProtection?: unknown } | undefined)?.dataProtection === true
  vaultProbe = { dataProtection: dp, checkedAt: Date.now() }
  return dp
}

async function activeVault(): Promise<secrets.Vault> {
  if (process.platform !== "darwin") return bunVault
  return (await bridgeDataProtection()) ? new LayeredVault(new BridgeVault(), bunVault) : bunVault
}

const gateViaBridge: secrets.GateFn = async ({ reason, policy, reuseSeconds }) => {
  const action={type:process.platform === "darwin"?"macos_auth":"desktop_auth",sub:"confirm",reason,policy:policy === "biometry"?"biometry":"any",reuse_seconds:Math.min(300,reuseSeconds)}
  const r = process.platform === "darwin"?await bridgeCall(action,180_000):await callDesktopProvider(action,180_000)
  if (!r.success) return { ok: false, error: r.error || "authentication prompt failed" }
  const d = r.data as { ok?: boolean; error?: string } | undefined
  return d?.ok === true ? { ok: true } : { ok: false, error: d?.error || "not approved" }
}

function sessionLabel(action: Record<string, unknown>): string | undefined {
  return typeof action.group === "string" && action.group.length > 0 ? action.group : undefined
}

const keyDoubt = (meta: secrets.SecretMeta, key: string): { warning?: string } => {
  const warning = meta.kind === "totp" ? keyWarning(key) : ""
  return warning ? { warning } : {}
}

async function handleSecretAction(action: Record<string, unknown>, request: CliRequest): Promise<DaemonResult> {
  const neutral = action.type === "desktop_secret"
  if (neutral) {
    const error = desktopSecretActionError(action)
    if (error) return {success:false,code:"invalid_request",error}
  }
  const sub = String(action.sub ?? "")
  const session = sessionLabel(action)
  try {
    switch (sub) {
      case "status": {
        if (process.platform !== "darwin") {
          const auth=await callDesktopProvider({type:"desktop_auth",sub:"status"},15_000)
          return {success:true,data:{backend:bunVault.backend,dataProtection:false,bridge:{available:false},auth:auth.success?auth.data:{available:false,error:auth.error,code:auth.code},secrets:secrets.listSecrets().length,unlocked:secrets.openUnlocks().map(u=>({name:u.name,until:new Date(u.until).toISOString()})),metadata:secrets.metadataPath(),runtime:Bun.version,qualification:"Native API backend is identified; status does not prove collection availability or unlock permission."}}
        }
        const bridgeStatus = await bridgeCall({ type: "macos_secrets", sub: "status" }, 10_000)
        const auth = await bridgeCall({ type: "macos_auth", sub: "status" }, 10_000)
        const dp = await bridgeDataProtection(true)
        return {
          success: true,
          data: {
            backend: dp ? "data-protection-keychain" : "login-keychain",
            dataProtection: dp,
            bridge: bridgeStatus.success ? bridgeStatus.data : { error: bridgeStatus.error },
            auth: auth.success ? auth.data : { error: auth.error },
            secrets: secrets.listSecrets().length,
            unlocked: secrets.openUnlocks().map((u) => ({ name: u.name, until: new Date(u.until).toISOString() })),
            metadata: secrets.metadataPath(),
          },
        }
      }
      case "list":
        return { success: true, data: { backend: (await activeVault()).backend, secrets: secrets.listSecrets() } }
      case "register": {
        const name = secrets.assertName(action.name)
        const gate = secrets.parseGate(action.gate)
        const targets = secrets.parseTargets(action.targets)
        if (action.totp === true) secrets.assertTotpTargets(action.targets)
        const r = process.platform === 'darwin' ? await bridgeCall({
          type: "macos_secrets", sub: "register", name, gate, targets,
          reuse_seconds: typeof action.reuseSeconds === "number" ? action.reuseSeconds : 0,
          session: session ?? "",
        }, 600_000) : await callNativeRegistration({name,gate,targets,session:session??''})
        if (!r.success) return { success: false, ...(neutral ? {code:r.code??"provider_failed"} : {}), error: r.error }
        const d = r.data as { cancelled?: boolean; value?: unknown; gate?: unknown; targets?: unknown } | undefined
        if (!d || d.cancelled === true || typeof d.value !== "string") return { success: false, ...(neutral ? {code:"permission_denied"} : {}), error: "registration cancelled" }
        const vault = await activeVault()
        const chosen = d.targets ?? targets
        // The box answers `any` for an emptied field too, so only the command can choose it for an authenticator secret.
        const askedAny = action.targets !== undefined && targets.includes("any")
        if (!askedAny && (action.totp === true || isOtpauthUri(d.value)) && secrets.parseTargets(chosen).includes("any")) secrets.assertTotpTargets(undefined)
        const meta = await secrets.storeSecret(vault, name, d.value, { totp: action.totp, gate: d.gate ?? gate, targets: chosen, reuseSeconds: action.reuseSeconds })
        emitEvent("secret_stored", { name, gate: meta.gate, targets: meta.targets, via: "register", backend: vault.backend })
        return { success: true, ...keyDoubt(meta, d.value), data: { stored: true, name, ...(meta.kind ? { kind: meta.kind } : {}), gate: meta.gate, targets: meta.targets, backend: vault.backend } }
      }
      case "set": {
        const name = secrets.assertName(action.name)
        if (typeof action.value !== "string" || action.value.length === 0) return { success: false, error: "secret set needs a value on stdin (or the hidden prompt); never on argv" }
        const vault = await activeVault()
        const meta = await secrets.storeSecret(vault, name, action.value, { totp: action.totp, gate: action.gate, targets: action.targets, reuseSeconds: action.reuseSeconds })
        emitEvent("secret_stored", { name, gate: meta.gate, targets: meta.targets, via: "set", backend: vault.backend })
        return { success: true, ...keyDoubt(meta, action.value), data: { stored: true, name, ...(meta.kind ? { kind: meta.kind } : {}), gate: meta.gate, targets: meta.targets, backend: vault.backend } }
      }
      case "rm": {
        const name = secrets.assertName(action.name)
        const removed = await secrets.removeSecret(await activeVault(), name)
        emitEvent("secret_removed", { name, removed })
        return removed ? { success: true, data: { removed: true, name } } : { success: false, ...(neutral ? {code:"target_gone"} : {}), error: `no secret named '${name}'` }
      }
      case "unlock": {
        const name = secrets.assertName(action.name)
        const seconds = secrets.parseDuration(action.forSeconds ?? action.for)
        const meta = secrets.loadMeta().secrets[name]
        if (!meta) return { success: false, ...(neutral ? {code:"target_gone"} : {}), error: `no secret named '${name}'` }
        const res = await gateViaBridge({
          reason: `Interceptor: unlock "${name}" for ${seconds}s${session ? ` (session ${session})` : ""}`,
          policy: meta.gate === "biometry" ? "biometry" : "any",
          reuseSeconds: 0,
        })
        if (!res.ok) return { success: false, ...(neutral ? {code:"permission_denied"} : {}), error: res.error }
        const until = secrets.openUnlock(name, seconds)
        emitEvent("secret_unlock", { name, seconds })
        return { success: true, data: { unlocked: true, name, until: new Date(until).toISOString(), seconds } }
      }
      case "lock": {
        const names = secrets.lock(typeof action.name === "string" ? action.name : undefined)
        emitEvent("secret_lock", { names })
        return { success: true, data: { locked: names } }
      }
      case "reveal": {
        const name = secrets.assertName(action.name)
        const vault = await activeVault()
        const res = await secrets.resolveSecret(vault, name, { kind: "reveal" }, { gate: gateViaBridge, session, alwaysGate: true })
        emitEvent("secret_release", { name, target: "reveal", action: "macos_secret", outcome: "released", gated: true })
        return { success: true, data: { name, value: res.value } }
      }
      default:
        return { success: false, error: `unknown secret verb '${sub}' (register|set|list|rm|status|unlock|lock|reveal)` }
    }
  } catch (err) {
    const e = err as secrets.SecretError
    if (neutral) {
      const codes:Record<string,string>={invalid_name:"invalid_request",invalid_target:"invalid_request",invalid_gate:"invalid_request",invalid_totp:"invalid_request",not_found:"target_gone",target_denied:"permission_denied",gate_denied:"permission_denied",vault_error:"provider_failed"}
      return {success:false,code:codes[e.code]??"provider_failed",error:e instanceof secrets.SecretError?e.message:"Native credential store operation failed; check the current user's credential service and unlock state."}
    }
    return { success: false, error: e.message, code: e.code }
  }
}

/**
 * issue #248: read-only browser saved-login enumeration across the installed
 * Chromium browsers (or one named browser). Exposes host + username + browser
 * only — never the decrypted password. The model-caller refusal lives in the
 * CLI parser (cli/commands/browser.ts), where the INTERCEPTOR_MCP marker
 * actually lands; the daemon never receives it. The fill path
 * (`type --browser-login`) is unaffected because it never returns the value.
 */
async function handleBrowserCredsAction(action: Record<string, unknown>): Promise<DaemonResult> {
  const sub = typeof action.sub === "string" ? action.sub : "list"
  const browserKey = typeof action.browser === "string" && action.browser ? action.browser : undefined
  try {
    if (sub === "status") {
      // Which installed Chromium browsers hold a Login Data store, with their
      // profiles. Dynamic — nothing is hardcoded as "the" browser.
      const browsers = browserKey ? [browserCreds.browserByKey(browserKey)] : browserCreds.detectInstalledBrowsers()
      const data = browsers.map((b) => ({ browser: b.key, label: b.label, profiles: browserCreds.listProfiles(b) }))
      return { success: true, data: { browsers: data, count: data.length } }
    }
    if (sub === "list") {
      const host = typeof action.host === "string" && action.host ? action.host : undefined
      const rows = browserCreds.listLogins(host, browserKey)
      const data = rows.map((r) => ({ browser: r.browser, profile: r.profile, host: r.host, username: r.username, hasPassword: r.hasPassword }))
      return { success: true, data }
    }
    return { success: false, error: `unknown browser creds verb '${sub}' (list|status)` }
  } catch (err) {
    const e = err as browserCreds.BrowserCredsError
    return { success: false, error: e.message, code: e.code }
  }
}

function parseAppsList(data: unknown): Array<{ pid: number; name: string; bundleId: string }> {
  if (!Array.isArray(data)) return []
  return data.filter(row => typeof row?.pid === "number" && typeof row.name === "string")
    .map(row => ({ pid: row.pid, name: row.name, bundleId: typeof row.bundleId === "string" ? row.bundleId : "" }))
}

/** Where a delivery lands, for the per-secret allowlist. A browser says itself which page it shows in which tab, so `link` is who said it. */
async function targetForAction(action: Record<string, unknown>, actionType: string, request: CliRequest): Promise<secrets.SecretTarget & { link?: BrowserLink; tab?: number }> {
  switch (actionType) {
    case "macos_sudo": return { kind: "sudo" }
    case "macos_authdialog": return { kind: "macos", id: "com.apple.SecurityAgent" }
    case "desktop_type":
    case "macos_type": {
      const app = typeof action.app === "string" ? action.app : undefined
      const pid = typeof action.pid === "number" ? action.pid : undefined
      if (app !== undefined || pid !== undefined) {
        const r = await bridgeCall({ type: "macos_apps" }, 10_000)
        const match = parseAppsList(r.data).find((a) => (pid !== undefined && a.pid === pid) || (app !== undefined && (a.name.toLowerCase() === app.toLowerCase() || a.bundleId.toLowerCase() === app.toLowerCase())))
        if (!match || !match.bundleId) throw new Error(`could not resolve the bundle id of ${app ?? `pid ${pid}`} for the target check`)
        return { kind: "macos", id: match.bundleId }
      }
      // --window alone delivers to that window's app, which is not
      // necessarily the frontmost one the check below reads.
      if (action.window !== undefined || action.windowBounds !== undefined) throw new Error("--secret with --window also needs --app or --pid, so the target check names the app that receives the secret")
      const fm = await bridgeCall({ type: "macos_frontmost" }, 10_000)
      const bid = (fm.data as { bundleId?: unknown } | undefined)?.bundleId
      if (!fm.success || typeof bid !== "string" || !bid) throw new Error(`could not read the frontmost app for the target check: ${fm.error ?? "no bundle id"}`)
      return { kind: "macos", id: bid }
    }
    case "input_text":
    case "find_and_type":
    case "os_type": {
      // Same tab as the delivery: what chooses the tab rides inside the action, so
      // the page_info probe carries it too (else the extension answers for the
      // active tab, which may sit outside the caller's group). A look moves no target.
      const probe: Record<string, unknown> = { type: "page_info", sensitive: true, keepTarget: true }
      for (const k of ["group", "groupSoft", "groupColor", "anyTab", "tabId"]) if (action[k] !== undefined) probe[k] = action[k]
      const { contextId } = applyDefaultContext(request.contextId, request.defaultContextId, [...extensionWsMap.keys()])
      const link = browserLink(contextId)
      const info = await extensionCall(probe, contextId, request.tabId)
      const url = (info.data as { url?: unknown } | undefined)?.url
      if (!info.success || typeof url !== "string") throw new Error(`could not read the page URL for the target check: ${info.error ?? "no url"}`)
      const older = (data: unknown) => {
        if ((data as { origin?: unknown } | undefined)?.origin === undefined) throw new Error("the extension in this browser is older than this program, so the target check cannot be made; run 'interceptor reload' or update the extension. Nothing was sent")
      }
      // An older extension does not keep a secret out of another agent's group.
      if (action.anyTab === true) older(info.data)
      const siteOf = (address: unknown) => { try { return new URL(String(address)).hostname } catch { return "" } }
      const id = siteOf(url) || url, tab = typeof info.tabId === "number" ? info.tabId : undefined
      if (!action.frameId) return { kind: "browser", id, link, tab }
      // A frame without an address of its own (about:blank, srcdoc) has the origin of the page that made it.
      const inner = await extensionCall({ ...probe, frameId: action.frameId, checkedTab: tab }, contextId, request.tabId)
      if (!inner.success) throw new Error(`could not read the frame's site for the target check: ${inner.error ?? "no answer"}`)
      older(inner.data)
      const frame = siteOf((inner.data as { origin?: unknown }).origin)
      return { kind: "browser", id, link, tab, ...(frame === id ? {} : { frame }) }
    }
    default:
      return { kind: "ios" }
  }
}

/** The receiver says that nothing of a value arrived. An answer that leaves it open is not that. */
const tookNothing = (result: DaemonResult) => {
  const details = result.details as { delivered?: unknown; dispatched?: unknown } | undefined
  return !result.success && (result.delivered === false || (details?.delivered === 0 && details.dispatched !== true) || /\bnothing (was )?(clicked or )?(typed|sent|delivered|changed)\b|\btarget is read-only\b/i.test(result.error ?? ""))
}

type Destination = Awaited<ReturnType<typeof targetForAction>>
/**
 * What has to hold until a value goes out. The browser is the connection that said which page it shows. A prompt, a
 * vault read or the wait for a new code can take long enough for the page to navigate or another app to come forward,
 * so after them it is asked again.
 */
function holdDestination(target: Destination, look: () => Promise<Destination>) {
  const { link } = target
  const beforeRead = async () => { if (link && !sameBrowser(link)) throw Object.assign(new Error(BROWSER_CHANGED), { code: "target_gone" }) }
  const beforeRelease = async () => {
    await beforeRead()
    const now = await look()
    if (now.tab !== target.tab) throw new secrets.SecretError("target_denied", `the destination changed from tab ${target.tab} to tab ${now.tab}; nothing was sent`)
    if (now.kind !== target.kind || now.id !== target.id || now.frame !== target.frame) throw new secrets.SecretError("target_denied", `the destination changed from ${secrets.describeTarget(target)} to ${secrets.describeTarget(now)}; nothing was sent`)
    await beforeRead()
  }
  return { beforeRead, beforeRelease }
}

/** Resolve `secret` on an action and hand the value to its delivery leg. */
async function deliverWithSecret(id: string, action: Record<string, unknown>, request: CliRequest, socket: Bun.Socket<undefined>, actionType: string): Promise<void> {
  const reply = (result: DaemonResult) => socketWriteFramed(socket, JSON.stringify({ id, result }))
  if (!SECRET_DELIVERY_TYPES.has(actionType)) { reply({ success: false, error: `--secret is not supported for '${actionType}'` }); return }
  const name = action.secret
  if (typeof name !== "string") { reply({ success: false, error: "macos sudo requires --secret <name>" }); return }
  const literal = typeof action.text === "string" ? action.text : typeof action.inputText === "string" ? action.inputText : ""
  if (literal.length > 0) { reply({ success: false, error: "--secret and literal text are mutually exclusive" }); return }
  const session = sessionLabel(action)

  let target: Destination
  let nativeBinding: Awaited<ReturnType<typeof bindNativeSecretTarget>> | undefined
  let macDialogBinding: Awaited<ReturnType<typeof bindMacAuthDialogTarget>> | undefined
  let iosBeforeRead: (() => Promise<void>) | undefined
  try {
    if (actionType === "ios_type" && typeof action.ref === "string") {
      iosBeforeRead = await iosManager.bindTypeBundle(request.contextId, action, socket)
    } else if(actionType==='macos_authdialog'&&process.platform==='darwin') {
      macDialogBinding=await bindMacAuthDialogTarget(action,async probe=>bridgeCall(probe,10_000))
      action={...action,bindingToken:macDialogBinding.bindingToken,secretBindingName:name}
    } else if(['macos_authdialog','desktop_authdialog'].includes(actionType)&&process.platform!=='darwin') {
      if(process.platform!=='win32'&&process.platform!=='linux')throw new Error('native authentication delivery is unavailable on this host')
      const binding=await bindNativeAuthDialogTarget(action,process.platform==='win32'?'windows':'linux',callDesktopProvider)
      nativeBinding=binding
      action={...action,dialogRef:binding.dialogRef,expectedIdentity:binding.identity,secretBindingName:name,backgroundOnly:true}
    } else if(actionType==='desktop_type'&&process.platform!=='darwin') {
      if(process.platform!=='win32'&&process.platform!=='linux')throw new Error('native named-secret delivery is unavailable on this host')
      nativeBinding=await bindNativeSecretTarget(action,process.platform==='win32'?'windows':'linux',callDesktopProvider)
      action={...action,expectedIdentity:nativeBinding.identity,secretBindingName:name,backgroundOnly:true}
    }
    target=macDialogBinding?.target??nativeBinding?.target??await targetForAction(action,actionType,request)
  }
  catch (err) { reply({ success: false, error: (err as Error).message,code:(err as {code?:string}).code }); return }

  const { link } = target
  let answered: Answered
  const bound=macDialogBinding?.beforeRead??nativeBinding?.beforeRead??iosBeforeRead
  let value: string
  try {
    const res = await secrets.resolveSecret(await activeVault(), name, target, { gate: gateViaBridge, session, doubt: link && doubtAbout(link), ...(bound ? { beforeRead: bound, afterWait: bound } : holdDestination(target, () => targetForAction(action, actionType, request))) })
    value = res.value
    emitEvent("secret_release", { requestId: id, name, target: secrets.describeTarget(target), action: actionType, outcome: "released", gated: res.gated })
    answered = (result) => {
      if (!result || !tookNothing(result)) return
      res.refused()
      emitEvent("secret_release", { requestId: id, name, target: secrets.describeTarget(target), action: actionType, outcome: "refused" })
    }
  } catch (err) {
    const e = err as secrets.SecretError
    emitEvent("secret_release", { requestId: id, name, target: secrets.describeTarget(target), action: actionType, outcome: "denied", code: e.code })
    reply({ success: false, error: e.message, code: e.code })
    return
  }

  await deliverResolvedValue(id, action, request, socket, actionType, value, ["secret"], target, answered)
}

/**
 * Hand a resolved credential value to the delivery leg for `actionType`. The
 * delivered action carries `sensitive:true` (redaction) and never the source
 * field, so the value only ever appears in-process. `stripFields` names the
 * source markers to remove from the outgoing action (e.g. "secret",
 * "browserLogin").
 */
async function deliverResolvedValue(id: string, action: Record<string, unknown>, request: CliRequest, socket: Bun.Socket<undefined>, actionType: string, value: string, stripFields: string[], { link, tab, kind, id: site, frame }: Destination, answered?: Answered): Promise<void> {
  const reply = (result: DaemonResult) => socketWriteFramed(socket, JSON.stringify({ id, result }))
  // The extension finds the tab as for any other text. It has to be the one that was checked, and the page in it has to be
  // on the site that was checked, or nothing is typed.
  const delivered: Record<string, unknown> = { ...action, sensitive: true, ...(tab !== undefined ? { checkedTab: tab } : {}), ...(kind === "browser" ? { checkedSite: frame ?? site } : {}) }
  for (const f of stripFields) delete delivered[f]
  switch (actionType) {
    case 'desktop_type':
      delivered.text=value
      routeToBridge(id,delivered,socket,actionType,answered)
      return
    case "macos_type":
    case "macos_authdialog":
    case "desktop_authdialog":
      delivered.text = value
      routeToBridge(id, delivered, socket, actionType, answered)
      return
    case "input_text":
      delivered.text = value
      dispatchToExtension(id, { ...request, action: delivered }, socket, actionType, undefined, link, answered)
      return
    case "find_and_type":
      delivered.inputText = value
      dispatchToExtension(id, { ...request, action: delivered }, socket, actionType, undefined, link, answered)
      return
    case "os_type":
      // The extension only focuses the target; the text is posted by the
      // daemon from the pending entry, so the value never leaves this process.
      dispatchToExtension(id, { ...request, action: delivered }, socket, actionType, value, link, answered)
      return
    case "ios_type":
    case "ios_keys":
      delivered.text = value
      iosManager.executeVerb(request.contextId ?? "", delivered as { type: string; [k: string]: unknown }, socket)
        .then((result) => { answered?.(result); reply(result) })
        .catch((err) => reply({ success: false, error: `ios verb failed: ${(err as Error).message}` }))
      return
    case "ios_unlock":
      delivered.passcode = value
      iosManager.executeVerb(request.contextId ?? "", delivered as { type: string; [k: string]: unknown }, socket)
        .then((result) => { answered?.(result); reply(result) })
        .catch((err) => reply({ success: false, error: `ios verb failed: ${(err as Error).message}` }))
      return
    case "macos_sudo":
      reply(await secrets.runSudo(value, action.cmd as string[], { keep: action.keep === true }))
      return
  }
}

const passkeys = new Ceremonies((c) => { void extensionCall({ type: "passkey_detach" }, c.contextId) })

/**
 * Passkeys: `enroll` and `use` make the browser hand its WebAuthn requests to
 * this process for one ceremony, and `save` stores what `enroll` created. The
 * private key stays here: the extension carries requests and answers only.
 */
async function handlePasskeyAction(id: string, action: Record<string, unknown>, request: CliRequest): Promise<DaemonResult> {
  const connected = [...extensionWsMap.keys()]
  // The only browser is the chosen one, so a ceremony is under its name whether or not a command gives it.
  const routed = applyDefaultContext(request.contextId, request.defaultContextId, connected)
  const contextId = routed.contextId ?? (connected.length === 1 ? connected[0] : undefined)
  const page = async () => (await targetForAction(action, "input_text", request)) as Destination & { id: string }
  const check = (create: boolean) => {
    const inner: Record<string, unknown> = { type: "passkey_check", create }
    for (const k of ["group", "groupSoft", "groupColor", "anyTab"]) if (action[k] !== undefined) inner[k] = action[k]
    return extensionCall(inner, contextId, request.tabId)
  }
  const arm = async (link: BrowserLink | undefined, fields: { name: string; host: string; mode: "enroll" | "use"; passkey?: ReturnType<typeof readPasskey> }) => {
    // Asked again here: two commands can come this far together.
    const busy = passkeys.busy(contextId, fields.name)
    if (busy) return { success: false, error: busy }
    const ceremony = passkeys.start({ contextId, ...fields })
    const attached = await extensionCall({ type: "passkey_attach", token: ceremony.token, ms: ARMED_MS }, link ? link.contextId : contextId, undefined, undefined, undefined, link)
    if (!attached.success) passkeys.end(contextId)
    return attached
  }
  const taken = (name: string): DaemonResult => ({ success: false, error: `a secret named '${name}' already exists; choose another name or remove it first` })
  const sub = String(action.sub ?? "")
  const seconds = ARMED_MS / 1000
  try {
    if (sub === "done") {
      // Naming the only browser here must not choose one that has to be named by the caller.
      const route = checkRouting(routed.contextId, routed.fromDefault)
      if (!route.ok) return { success: false, code: route.code, error: route.error }
      const last = passkeys.end(contextId)
      const detached = await extensionCall({ type: "passkey_detach" }, contextId)
      if (!detached.success || !last) return detached.success ? { success: true, data: { outcome: "none" } } : detached
      return { success: true, data: { name: last.name, outcome: last.outcome, ...(last.refused ? { refused: last.refused } : {}) } }
    }
    const name = secrets.assertName(action.name)
    if (sub === "save") {
      const made = request.contextId ? passkeys.get(request.contextId) : passkeys.enrolling(name)
      // The name of the enrollment can go to another secret meanwhile. With the browser named, the passkey is saved under a new one.
      const renamed = !!request.contextId && !!made?.passkey && made.name in secrets.loadMeta().secrets
      const several = made ? [] : passkeys.enrollments(name).map((c) => c.contextId)
      if (!request.contextId && several.length > 1) return { success: false, error: `more than one browser is enrolling a passkey as '${name}' (${several.join(", ")}); say which one: interceptor passkey save ${name} --context <browser>` }
      if (made?.mode !== "enroll" || (made.name !== name && !renamed)) return { success: false, error: `no passkey is being enrolled as '${name}'; run 'interceptor passkey enroll ${name}' first` }
      if (!made.passkey) return { success: false, error: `the page has not created a passkey${made.outcome === "expired" ? " in time; enroll again" : "; click its create-passkey control, then save again"}${made.refused ? ` (${made.refused})` : ""}` }
      const vault = await activeVault()
      let meta: secrets.SecretMeta
      try { meta = await secrets.storeSecret(vault, name, storedPasskey(made.passkey), { passkey: true, fresh: true, gate: action.gate, targets: [`browser:${made.passkey.rpId}`] }) }
      catch (err) {
        if ((err as secrets.SecretError).code !== "name_taken") throw err
        return { success: false, error: `a secret named '${name}' already exists. The new passkey is still here: save it with 'interceptor passkey save <another name> --context ${made.contextId ?? "<browser>"}'` }
      }
      // Another one may have begun in this browser while the vault was writing.
      if (passkeys.get(made.contextId) === made) passkeys.end(made.contextId)
      emitEvent("secret_stored", { name, gate: meta.gate, targets: meta.targets, via: "passkey", backend: vault.backend })
      return { success: true, data: { stored: true, name, kind: meta.kind, gate: meta.gate, targets: meta.targets, backend: vault.backend } }
    }
    if (sub !== "enroll" && sub !== "use") return { success: false, error: `unknown passkey verb '${sub}' (enroll|save|use|done)` }
    const host = await page()
    // Before any approval prompt: a person should not approve a ceremony that cannot start.
    const busy = passkeys.busy(contextId, name)
    if (busy) return { success: false, error: busy }
    const ready = await check(sub === "enroll")
    if (!ready.success) return ready
    if (sub === "enroll") {
      if (secrets.loadMeta().secrets[name]) return taken(name)
      const armed = await arm(host.link, { name, host: host.id, mode: "enroll" })
      return armed.success ? { success: true, data: { ready: true, name, seconds, next: `click the page's create-passkey control, wait for the site to confirm it, then run 'interceptor passkey save ${name}'` } } : armed
    }
    const { value, gated, refused } = await secrets.resolveSecret(await activeVault(), name, host, { gate: gateViaBridge, session: sessionLabel(action), passkey: true, doubt: host.link && doubtAbout(host.link), ...holdDestination(host, page) })
    const armed = await arm(host.link, { name, host: host.id, mode: "use", passkey: readPasskey(value) })
    if (!armed.success) refused()
    emitEvent("secret_release", { requestId: id, name, target: secrets.describeTarget(host), action: "passkey", outcome: armed.success ? "armed" : "failed", gated })
    return armed.success ? { success: true, data: { ready: true, name, seconds, next: "click the page's passkey sign-in control" } } : armed
  } catch (err) {
    return { success: false, error: (err as Error).message, code: (err as { code?: string }).code }
  }
}

/** One WebAuthn request the extension relayed from the browser. */
function answerPasskeyRequest(msg: Record<string, unknown>): void {
  const answered = passkeys.answer(msg)
  if (!answered) return
  const { ceremony, reply, done } = answered
  emitEvent("passkey_request", { name: ceremony.name, host: ceremony.host, kind: msg.kind, outcome: done ? "answered" : "refused", ...(done ? {} : { reason: ceremony.refused }) })
  void extensionCall({ type: "passkey_reply", kind: msg.kind, requestId: msg.requestId, reply, done }, ceremony.contextId)
}

/**
 * issue #248: resolve a Chrome saved login and hand it to a browser delivery
 * leg. The credential can only be filled into the page it belongs to: the
 * requested host must match the live page host, and the resolved credential's
 * own origin host must match too. This is the whole allowlist — an agent on
 * one site can never pull another site's saved password.
 */
async function deliverWithBrowserLogin(id: string, action: Record<string, unknown>, request: CliRequest, socket: Bun.Socket<undefined>, actionType: string): Promise<void> {
  const reply = (result: DaemonResult) => socketWriteFramed(socket, JSON.stringify({ id, result }))
  if (!BROWSER_LOGIN_TYPES.has(actionType)) { reply({ success: false, error: `--browser-login is not supported for '${actionType}'` }); return }
  const spec = action.browserLogin as { host?: unknown; field?: unknown; browser?: unknown } | undefined
  const host = spec && typeof spec.host === "string" ? spec.host : ""
  const field: browserCreds.BrowserLoginField = spec && spec.field === "user" ? "user" : "pass"
  const browserKey = spec && typeof spec.browser === "string" && spec.browser ? spec.browser : undefined
  if (!host) { reply({ success: false, error: "--browser-login requires a host" }); return }

  // Bind the fill to the live page. The delivery target derivation already
  // resolves the tab's host for the browser surface.
  let pageHost = ""
  let target: Destination
  try {
    target = await targetForAction(action, actionType, request)
    if (target.kind !== "browser") { reply({ success: false, error: "--browser-login only fills browser fields" }); return }
    pageHost = (target.id ?? "").toLowerCase()
  } catch (err) { reply({ success: false, error: (err as Error).message }); return }

  const wrong = [pageHost, target.frame].find((it) => it !== undefined && !browserCreds.hostMatches(it, host))
  if (wrong !== undefined) {
    emitEvent("browser_login", { requestId: id, host, pageHost, field, browser: browserKey, action: actionType, outcome: "denied", code: "host_mismatch" })
    reply({ success: false, error: `--browser-login host '${host}' does not match the current ${wrong === pageHost ? "page" : "frame"} host '${wrong}'`, code: "host_mismatch" })
    return
  }

  const { link } = target
  const doubt = link && doubtAbout(link)
  if (doubt) {
    const res = await gateViaBridge({ reason: `Interceptor: fill the saved login for ${host}. ${doubt}`, policy: "any", reuseSeconds: 0 })
    if (!res.ok) {
      emitEvent("browser_login", { requestId: id, host, pageHost, field, browser: browserKey, action: actionType, outcome: "denied", code: "gate_denied" })
      reply({ success: false, error: `${doubt} The person has to approve it: ${res.error}`, code: "gate_denied" })
      return
    }
  }
  if (link && !sameBrowser(link)) { reply({ success: false, error: BROWSER_CHANGED, code: "target_gone" }); return }

  let value: string
  let resolvedOrigin: string
  let resolvedBrowser: string
  try {
    const res = browserCreds.resolveLogin(host, field, browserKey)
    value = res.value
    resolvedOrigin = res.originUrl
    resolvedBrowser = res.browser
  } catch (err) {
    const e = err as browserCreds.BrowserCredsError
    emitEvent("browser_login", { requestId: id, host, field, browser: browserKey, action: actionType, outcome: "denied", code: e.code ?? "error" })
    reply({ success: false, error: e.message, code: e.code })
    return
  }

  // Defense in depth: the credential's own origin must also match the page.
  let originHost = ""
  try { originHost = new URL(resolvedOrigin).hostname.toLowerCase() } catch {}
  if (originHost && !browserCreds.hostMatches(pageHost, originHost) && !browserCreds.hostMatches(originHost, pageHost)) {
    emitEvent("browser_login", { requestId: id, host, pageHost, field, browser: resolvedBrowser, action: actionType, outcome: "denied", code: "origin_mismatch" })
    reply({ success: false, error: `resolved credential origin '${originHost}' does not match the page host '${pageHost}'`, code: "origin_mismatch" })
    return
  }
  if (field === "pass" && value.length === 0) {
    reply({ success: false, error: `saved login for '${host}' has an empty password`, code: "not_found" })
    return
  }
  try { await holdDestination(target, () => targetForAction(action, actionType, request)).beforeRelease() }
  catch (err) {
    const e = err as secrets.SecretError
    emitEvent("browser_login", { requestId: id, host, pageHost, field, browser: resolvedBrowser, action: actionType, outcome: "denied", code: e.code ?? "error" })
    reply({ success: false, error: e.message, code: e.code })
    return
  }

  emitEvent("browser_login", { requestId: id, host, pageHost, field, browser: resolvedBrowser, action: actionType, outcome: "released" })
  await deliverResolvedValue(id, action, request, socket, actionType, value, ["browserLogin"], target)
}

// Start bridge connection on daemon startup
if (process.platform === "darwin") setTimeout(() => connectBridge(), 500)

// True only after this process wins the singleton gate below: the runtime
// files (socket, pid, lock) describe the gate winner, so only the winner may
// write, restore, or remove them.
let ownsRuntimeFiles = false

function log(msg: string) {
  const mode = process.argv.includes("--standalone") ? "standalone" : "native-messaging"
  const line = `[${new Date().toISOString()} pid:${process.pid} mode:${mode}] ${msg}\n`
  try { appendFileSync(LOG_PATH, line) } catch {}
  if (ownsRuntimeFiles) limitLog(EVENTS_MAX_SIZE / 2)
}

/** Over the limit, only the last `keep` bytes stay. For the owner alone: every browser's native host appends to the same file. */
function limitLog(keep: number) {
  try {
    const { size } = statSync(LOG_PATH)
    if (size <= EVENTS_MAX_SIZE) return
    const tail = Buffer.alloc(keep)
    const fd = openSync(LOG_PATH, "r")
    let read = 0
    try { read = readSync(fd, tail, 0, keep, size - keep) } finally { closeSync(fd) }
    writeFileSync(LOG_PATH, tail.subarray(tail.indexOf("\n") + 1, read))
  } catch {}
}

/** Whether these events are what a person does while a macro is recorded. The page's recorder says so with each one, the Mac's with its first, and after a restart the saved session does. */
const macroSids = new Map<string, boolean>()
function ofMacro(sid: string, data: Record<string, unknown>): boolean {
  if (data.macro === true) { macroSids.set(sid, true); return true }
  const known = macroSids.get(sid)
  if (known !== undefined) return known
  let says: unknown, started = data.event === "mon_start" || data.ins !== undefined
  try { const saved = started ? undefined : readSessionMeta(sid); started ||= !!saved; says = data.ins ?? saved?.instruction } catch {}
  // One that has not said what it is for is asked again at its next event.
  if (started) macroSids.set(sid, says === MACRO_RECORDING)
  return says === MACRO_RECORDING
}

function emitEvent(event: string, data: Record<string, unknown> = {}) {
  const eventObj = { timestamp: new Date().toISOString(), event, ...data }
  const entry = JSON.stringify(eventObj)
  // Never in the shared file: discarding a recording deletes its session, and that is all there may be.
  if (typeof data.sid !== "string" || !ofMacro(data.sid, data)) try {
    appendFileSync(EVENTS_PATH, entry + "\n")
    const stat = statSync(EVENTS_PATH)
    if (stat.size > EVENTS_MAX_SIZE) {
      const content = readFileSync(EVENTS_PATH, "utf-8")
      const lines = content.split("\n")
      const half = lines.slice(Math.floor(lines.length / 2)).join("\n")
      writeFileSync(EVENTS_PATH, half)
    }
  } catch {}

  const sid = typeof data.sid === "string" ? data.sid : undefined
  if (sid && MONITOR_EVENT_NAMES.has(event)) {
    try {
      appendSessionEvent(sid, eventObj as MonitorEvent)
      syncSessionMetaFromEvent(eventObj as MonitorEvent)
    } catch {}
  }
}

function attachmentFromEvent(ev: MonitorEvent): MonitorAttachmentMeta | null {
  const tabId = typeof ev.tid === "number" ? ev.tid : undefined
  if (tabId === undefined) return null
  const doc = typeof ev.doc === "string" ? ev.doc : undefined
  return {
    key: `${tabId}:${doc || "unknown"}`,
    tabId,
    documentId: doc,
    frameId: typeof ev.fid === "number" ? ev.fid : 0,
    url: typeof ev.u === "string" ? ev.u : undefined,
    openerTabId: typeof ev.openerTid === "number" ? ev.openerTid : undefined,
    attachedAt: typeof ev.t === "number" ? ev.t : Date.now(),
    detachedAt: undefined,
    lifecycle: typeof ev.lif === "string" ? ev.lif : undefined,
    reason: typeof ev.reason === "string" ? ev.reason : undefined
  }
}

function syncSessionMetaFromEvent(ev: MonitorEvent): void {
  if (!ev.sid) return

  updateSessionMeta(ev.sid, (current): MonitorSessionMeta => {
    const base: MonitorSessionMeta = current || {
      artifactVersion: 2,
      surface: "browser",
      sessionId: ev.sid!,
      taskId: typeof ev.taskId === "string" ? ev.taskId : undefined,
      startedAt: typeof ev.t === "number" ? ev.t : Date.now(),
      status: ev.event === "mon_stop" ? "stopped" : "active",
      paused: false,
      rootTabId: typeof ev.tid === "number" ? ev.tid : undefined,
      instruction: typeof ev.ins === "string" ? ev.ins : undefined,
      url: typeof ev.url === "string" ? ev.url : (typeof ev.u === "string" ? ev.u : undefined),
      activeAttachmentKey: undefined,
      counts: undefined,
      stopReason: undefined,
      attachments: []
    }

    if (ev.event === "mon_start") {
      base.surface = "browser"
      base.taskId = typeof ev.taskId === "string" ? ev.taskId : base.taskId
      base.startedAt = typeof ev.t === "number" ? ev.t : base.startedAt
      base.status = "active"
      base.paused = false
      base.rootTabId = typeof ev.tid === "number" ? ev.tid : base.rootTabId
      base.instruction = typeof ev.ins === "string" ? ev.ins : base.instruction
      base.url = typeof ev.url === "string" ? ev.url : base.url
    } else if (ev.event === "mon_pause") {
      base.paused = true
    } else if (ev.event === "mon_resume") {
      base.paused = false
    } else if (ev.event === "mon_stop") {
      base.status = "stopped"
      base.paused = false
      base.endedAt = typeof ev.t === "number" ? ev.t : base.endedAt
      base.stopReason = typeof ev.reason === "string" ? ev.reason : base.stopReason
      base.counts = {
        evt: typeof ev.evt === "number" ? ev.evt : base.counts?.evt || 0,
        mut: typeof ev.mut === "number" ? ev.mut : base.counts?.mut || 0,
        net: typeof ev.net === "number" ? ev.net : base.counts?.net || 0,
        nav: typeof ev.nav === "number" ? ev.nav : base.counts?.nav || 0,
      }
    } else if (ev.event === "mon_attach") {
      const attachment = attachmentFromEvent(ev)
      if (attachment) {
        const idx = base.attachments.findIndex((item) => item.key === attachment.key)
        if (idx === -1) base.attachments.push(attachment)
        else base.attachments[idx] = { ...base.attachments[idx], ...attachment }
        base.activeAttachmentKey = attachment.key
      }
    } else if (ev.event === "mon_detach") {
      const attachment = attachmentFromEvent(ev)
      if (attachment) {
        const idx = base.attachments.findIndex((item) => item.key === attachment.key)
        if (idx === -1) {
          base.attachments.push({ ...attachment, detachedAt: typeof ev.t === "number" ? ev.t : Date.now() })
        } else {
          base.attachments[idx] = {
            ...base.attachments[idx],
            detachedAt: typeof ev.t === "number" ? ev.t : Date.now(),
            reason: attachment.reason || base.attachments[idx].reason,
            lifecycle: attachment.lifecycle || base.attachments[idx].lifecycle,
            url: attachment.url || base.attachments[idx].url,
          }
        }
        if (base.activeAttachmentKey === attachment.key) base.activeAttachmentKey = undefined
      }
    }

    return base
  })
}

function persistNetArtifactFromEvent(ev: Record<string, unknown>): void {
  if (typeof ev.sid !== "string") return
  const event = typeof ev.event === "string" ? ev.event : ""
  let kind: "fetch" | "xhr" | "sse" | "ws" | "beacon" | "broadcast" | undefined
  if (event === "fetch" || event === "xhr" || event === "sse") kind = event
  else if (event.startsWith("ws_")) kind = "ws"
  else if (event === "beacon" || event === "beacon_error") kind = "beacon"
  else if (event.startsWith("broadcast_")) kind = "broadcast"
  if (!kind) return
  if ((kind === "fetch" || kind === "xhr" || kind === "sse") && (typeof ev.bp !== "string" || !ev.bp)) return

  appendSessionNetArtifact(ev.sid, {
    sid: ev.sid,
    seq: typeof ev.s === "number" ? ev.s : undefined,
    tid: typeof ev.tid === "number" ? ev.tid : undefined,
    doc: typeof ev.doc === "string" ? ev.doc : undefined,
    cause: typeof ev.cause === "number" ? ev.cause : undefined,
    kind,
    url: typeof ev.u === "string" ? ev.u : "",
    method: typeof ev.m === "string" ? ev.m : undefined,
    status: typeof ev.st === "number" ? ev.st : undefined,
    contentType: typeof ev.ct === "string" ? ev.ct : undefined,
    truncated: ev.trn === true,
    bodyBytes: typeof ev.bt === "number" ? ev.bt : undefined,
    bodyPreview: typeof ev.bp === "string" ? ev.bp : "",
    direction: typeof ev.dir === "string" ? ev.dir : undefined,
    payloadKind: typeof ev.pk === "string" ? ev.pk : undefined,
    payloadEncoding: typeof ev.enc === "string" ? ev.enc : undefined,
    socketId: typeof ev.skt === "string" ? ev.skt : undefined,
    channelId: typeof ev.ch === "string" ? ev.ch : undefined,
    channelName: typeof ev.cn === "string" ? ev.cn : undefined,
    returnValue: typeof ev.rv === "boolean" ? ev.rv : undefined
  })
}

const STANDALONE = process.argv.includes("--standalone")
const NATIVE_STANDALONE_BOOT_TIMEOUT_MS = 5_000

// Chrome passes the caller's origin (chrome-extension://<id>/) as the native
// host's first argument, so a daemon or relay spawned by native messaging knows
// which extension copy opened the port.
function nativeCallerOrigin(): string | undefined {
  return process.argv.find((arg) => arg.startsWith("chrome-extension://"))
}

log(`daemon starting (mode: ${STANDALONE ? "standalone" : "native-messaging"})`)

try {
  assertNoInstallMaintenance()
} catch (error) {
  log((error as Error).message)
  process.exit(20)
}

// ── Native Relay ─────────────────────────────────────────────────────────────
// When Chrome spawns a new daemon (native-messaging mode) and a singleton is
// already running, the new process becomes a transparent stdio↔IPC bridge
// instead of exiting. This prevents the "native host disconnected" error cycle
// that occurs every ~30s due to MV3 service worker reconnects.
async function startNativeRelay(existingPid: number | null): Promise<never> {
  log(`relay mode: bridging native messaging to singleton (pid ${existingPid ?? "unknown, port held"})`)

  let singletonSocket: Bun.Socket<undefined> | null = null

  try {
    const relaySocketHandlers: Bun.SocketHandler<undefined> = {
      open(socket: Bun.Socket<undefined>) {
        // Register as native relay — singleton routes traffic to handleNativeMessage
        const reg = JSON.stringify({ type: "native-relay", origin: nativeCallerOrigin() })
        const encoded = Buffer.from(reg, "utf-8")
        const header = Buffer.alloc(4)
        header.writeUInt32LE(encoded.byteLength, 0)
        socketWriteAll(socket, Buffer.concat([header, encoded]))
        log("relay: registered with singleton")
      },
      data(_socket: Bun.Socket<undefined>, raw: Buffer<ArrayBufferLike>) {
        // Singleton → stdout (Chrome)
        process.stdout.write(Buffer.from(raw))
      },
      drain(socket: Bun.Socket<undefined>) {
        // Issue #229: Chrome→singleton chunks can exceed the 8 KiB unix send
        // buffer; flush the queued tail or the singleton's framing desyncs.
        drainSocketQueue(socket)
      },
      close() {
        log("relay: singleton disconnected — exiting")
        process.exit(0)
      },
      error(_socket: Bun.Socket<undefined>, err: Error) {
        log(`relay: socket error — ${err.message}`)
        process.exit(1)
      }
    }

    singletonSocket = IS_WIN
      ? await Bun.connect<undefined>({
        hostname: "127.0.0.1",
        port: IPC_PORT,
        socket: relaySocketHandlers
      })
      : await Bun.connect<undefined>({
        unix: SOCKET_PATH,
        socket: relaySocketHandlers
      })
  } catch (err) {
    log(`relay: failed to connect to singleton — exiting: ${(err as Error).message}`)
    process.exit(1)
  }

  // Chrome stdin → singleton IPC socket
  process.stdin.on("data", (chunk: Buffer) => {
    if (singletonSocket) socketWriteAll(singletonSocket, chunk)
  })
  process.stdin.on("end", () => {
    log("relay: stdin ended (Chrome disconnected) — exiting")
    process.exit(0)
  })
  process.stdin.resume()

  // Keep alive — Bun exits when event loop is empty
  while (true) await Bun.sleep(30_000)
}

function lifecycleDeps() {
  return {
    ...defaultLifecycleDeps({ pidPath: PID_PATH, lockPath: LOCK_PATH, socketPath: SOCKET_PATH, isWin: IS_WIN }),
    log,
  }
}

async function bootstrapDaemonRole(): Promise<void> {
  const deps = lifecycleDeps()
  const state = readPidState(deps)
  // The port, not the pid file, says whether a singleton is serving. Probing
  // it also makes a live owner restore any runtime files that went missing,
  // so a relay decided below finds the socket it needs.
  const probe = await probeDaemonHealth(WS_PORT)
  if (probe.state === "interceptor" && probe.healed.length) log(`singleton pid ${probe.pid} restored runtime files on probe: ${probe.healed.join(", ")}`)
  if (probe.state !== "free") log(`singleton port ${WS_PORT} is held (${probe.state}); pid file state: ${state.status}`)
  const decision = decideDaemonStartupRole(STANDALONE, state, probe.state !== "free")

  if (decision.action === "exit") {
    log(`another daemon already running (pid ${decision.pid ?? "unknown, port held"}) — exiting`)
    process.exit(0)
  }

  if (decision.action === "relay") {
    await startNativeRelay(decision.pid)
  }

  if (decision.action === "clear-and-continue" || decision.action === "clear-and-spawn") {
    clearDaemonRuntimeFiles(deps, decision.reason)
  }

  if (decision.action === "spawn" || decision.action === "clear-and-spawn") {
    const standalonePid = await spawnDetachedStandaloneDaemon(deps, NATIVE_STANDALONE_BOOT_TIMEOUT_MS)
    if (standalonePid) {
      await startNativeRelay(standalonePid)
    }
    log("native bootstrap failed to start detached singleton — falling back to in-process singleton")
  }
}

await bootstrapDaemonRole()

// Singleton election (atomic): the WebSocket port is the one OS-exclusive token that both
// the CLI socket and the extension channel must agree on. Bind it BEFORE claiming the CLI
// socket, so two daemons can never split-brain (one owning the socket, another the WS port).
// Losing this race is fatal: exit instead of becoming a second, extension-less singleton.
let wsServer: ReturnType<typeof Bun.serve> | null = null
let wsBindError: Error | null = null
let shuttingDown = false
try {
  assertNoInstallMaintenance()
} catch (error) {
  log((error as Error).message)
  process.exit(20)
}
try {
  wsServer = startWsServer()
} catch (err) {
  wsBindError = err as Error
}
const singletonGate = decideSingletonGate({ wsPortAcquired: wsServer !== null, standalone: STANDALONE })
if (singletonGate.action === "exit") {
  log(`ws port ${WS_PORT} already held by another daemon — ${singletonGate.reason}${wsBindError ? ` (${wsBindError.message})` : ""}`)
  process.exit(singletonGate.exitCode)
}
// Begun anew, not cut: what an older version wrote there can hold typed text.
limitLog(0)
ownsRuntimeFiles = true
log(`ws server listening on 127.0.0.1:${WS_PORT}`)

// Write lock file — metadata record of this instance, read by `interceptor
// diagnose` for binary-mismatch detection. Written only after winning the
// singleton gate so a losing duplicate can never clobber the winner's record.
// Duplicate *prevention* is the WS-port gate above, not this file.
// A non-standalone process only reaches here via the spawn-failure fallback,
// where it serves as the daemon in-process — hence "native-singleton".
const daemonIdentity = {
  pid: process.pid,
  version: VERSION,
  execPath: process.execPath,
  startedAt: new Date().toISOString(),
  socketPath: SOCKET_PATH,
  wsPort: WS_PORT,
  mode: (STANDALONE ? "standalone" : "native-singleton") as "standalone" | "native-singleton",
  shutdownProtocolVersion: 1 as const,
  shutdownToken: generateShutdownToken(),
}
const WS_COMMAND_TOKEN = wsCommandToken(daemonIdentity.shutdownToken)
const BROWSER_PROOF = browserProof(daemonIdentity.shutdownToken)
/**
 * The answer to an extension's ping. The native host runs as the browsing user, so it is how the extension learns this
 * user's WebSocket port (shared/platform.ts derivePorts), and what it shows there to prove itself.
 */
const pongFor = (origin: string | undefined): string => JSON.stringify({ type: "pong", wsPort: WS_PORT, ...(isOwnExtensionOrigin(origin) ? { proof: BROWSER_PROOF } : {}) })
try {
  writeLockFile(LOCK_PATH, daemonIdentity)
} catch (error) {
  log(`daemon lock-file setup failed: ${error instanceof Error ? error.message : String(error)}`)
  throw error
}
// Lock cleanup rides the existing shutdown paths (gracefulShutdown + the
// process "exit" listener below) — a separate signal handler here would
// register first and its process.exit(0) would stop gracefulShutdown from
// ever running, skipping the CDP/iOS manager teardown.

type PendingRequest = {
  resolve: (v: string) => void
  timer: ReturnType<typeof setTimeout>
  // issue #244: a resolved secret for os_type stays here, never in the extension
  // round trip, and is dropped with the entry.
  sensitiveText?: string
  /** Set for a saved value: it goes to this connection or nowhere. */
  link?: BrowserLink
  osRoute?: OsRoute
  osDelivering?: boolean
  osRequested?: boolean
  socket: { write: (data: Buffer | string) => number; readonly remoteAddress: string }
  startTime: number
  actionType: string
  /** What was sent on, once it was. */
  asked?: { action: Record<string, unknown>; contextId?: string }
}

const pendingRequests = new Map<string, PendingRequest>()

/** Whether a command of this type was sent on and has no answer yet. */
const waitsFor = (type: string, matches: (asked: NonNullable<PendingRequest["asked"]>) => boolean): boolean =>
  [...pendingRequests.values()].some(({ asked }) => asked?.action.type === type && matches(asked))

const socketBuffers = new Map<object, Buffer>()

const LARGE_PAYLOAD_THRESHOLD = 16 * 1024
const NATIVE_HOST_TO_CHROME_MAX_BYTES = 1024 * 1024

function socketWriteFramed(socket: { write: (data: Buffer | string) => number }, json: string, maxChars = MAX_RESPONSE_CHARS): boolean {
  try {
    const payload = truncateResponse(json, maxChars)

    const encoded = Buffer.from(payload, "utf-8")

    if (encoded.byteLength > LARGE_PAYLOAD_THRESHOLD) {
      const sink = new Bun.ArrayBufferSink()
      sink.start({ asUint8Array: true, highWaterMark: 65536 })
      const header = new Uint8Array(4)
      new DataView(header.buffer).setUint32(0, encoded.byteLength, true)
      sink.write(header)
      sink.write(encoded)
      const frame = sink.end() as Uint8Array
      socketWriteAll(socket, Buffer.from(frame))
    } else {
      const header = Buffer.alloc(4)
      header.writeUInt32LE(encoded.byteLength, 0)
      socketWriteAll(socket, Buffer.concat([header, encoded]))
    }
    return true
  } catch (err) {
    log(`socket write error: ${(err as Error).message}`)
    return false
  }
}

const timedOutRequests = new Set<string>()

let stdinBuffer = Buffer.alloc(0)

function processStdinBuffer() {
  while (stdinBuffer.length >= 4) {
    const msgLen = stdinBuffer.readUInt32LE(0)
    // Same cap as the relay socket and as Chrome's own extension-to-host limit (64 MiB).
    if (msgLen === 0 || msgLen > MAX_UPLOAD_FRAME_BYTES) {
      log(`invalid message length: ${msgLen}, discarding buffer`)
      stdinBuffer = Buffer.alloc(0)
      return
    }
    if (stdinBuffer.length < 4 + msgLen) return
    const jsonBuf = stdinBuffer.subarray(4, 4 + msgLen)
    stdinBuffer = stdinBuffer.subarray(4 + msgLen)
    try {
      const msg = JSON.parse(jsonBuf.toString("utf-8"))
      log(`received: ${inboundLogSummary(msg)}`)
      // Like a relay's, answered where it came from: the proof in it is for this caller alone.
      if (isRelayPing(msg)) { writeNativeStdio(pongFor(nativeCallerOrigin())); emitEvent("keepalive_ping") }
      else handleNativeMessage(msg)
    } catch (err) {
      log(`json parse error: ${(err as Error).message}`)
    }
  }
}

function writeNativeStdio(json: string): void {
  const encoded = Buffer.from(json, "utf-8")
  const header = Buffer.alloc(4)
  header.writeUInt32LE(encoded.byteLength, 0)
  process.stdout.write(Buffer.concat([header, encoded]))
}

function handleNativeMessage(msg: { id?: string; type?: string; [key: string]: unknown }) {
  if (msg.type === "event") {
    if (msg.event === "passkey_request") { answerPasskeyRequest(msg); return }
    const eventName = msg.event as string || "extension_event"
    const eventPayload = { ...msg } as Record<string, unknown>
    if (eventName === "connection_established") {
      const id = typeof eventPayload.extensionId === "string" ? eventPayload.extensionId : "unknown id"
      log(`native extension connected: ${installTypeLabel(eventPayload.installType as string | undefined)} ${eventPayload.version ?? ""} (${id})`)
    }
    if (typeof eventPayload.sid === "string") {
      try { persistNetArtifactFromEvent({ event: eventName, ...eventPayload }) } catch {}
      delete eventPayload.bp
      delete eventPayload.bt
      delete eventPayload.trn
      delete eventPayload.ct
    }
    emitEvent(eventName, eventPayload)
    return
  }

  if (msg.id) {
    const pending = pendingRequests.get(msg.id)
    if (pending) {
      const requestId = msg.id
      clearTimeout(pending.timer)
      const duration = Date.now() - pending.startTime
      const result = (msg as { result?: { success?: boolean; data?: Record<string, unknown> } }).result
      const success = result?.success ?? true

      if (success && result?.data) {
        const data = result.data as Record<string, unknown>
        if (pending.osDelivering) return
        const inputType = claimOsInputPlan(pending, data)
        if (inputType) {
          const enrichedAction: Record<string, unknown> = { type: inputType }
          if (data.windowBounds) {
            Object.assign(enrichedAction, data.screenTarget as Record<string, unknown> || {})
            enrichedAction.windowBounds = data.windowBounds
            enrichedAction.chromeUiHeight = data.chromeUiHeight
          }
          if (data.background) enrichedAction.background = data.background
          if (inputType === "os_click") {
            enrichedAction.button = data.button || "left"
            enrichedAction.clickCount = data.clickCount || 1
          }
          if (inputType === "os_key") {
            enrichedAction.key = data.key
            enrichedAction.modifiers = data.modifiers
          }
          if (inputType === "os_type") {
            enrichedAction.text = pending.sensitiveText ?? data.text
            if (pending.sensitiveText !== undefined) enrichedAction.sensitive = true
          }
          if (inputType === "os_move") {
            enrichedAction.path = data.path
            enrichedAction.duration = data.duration
          }
          log(`[${requestId.slice(0, 8)}] posting OS event for ${pending.actionType}`)
          handleOsAction(requestId, enrichedAction, pending.osRoute).then((osResult) => {
            if (!osResult?.success) browserInputCache.invalidate()
            settleOsAction(requestId, pending, osResult || { success: false, error: "os action failed" })
          })
          return
        }
      }

      // A tab that is not showing: the gate refused and named the tab to move.
      if (!success && moveTargetOf(pending, result as DaemonResult) !== undefined) {
        settleOsAction(requestId, pending, result as DaemonResult)
        return
      }

      log(`[${msg.id.slice(0, 8)}] resp ${success ? "ok" : "err"} ${pending.actionType} ${duration}ms`)
      emitEvent("request_complete", { requestId: msg.id, action: pending.actionType, duration, success })
      pending.resolve(JSON.stringify(msg))
      pendingRequests.delete(msg.id)
    } else if (timedOutRequests.has(msg.id)) {
      log(`late response for timed-out request: ${msg.id}`)
      timedOutRequests.delete(msg.id)
    }
  }
}

const extensionWsMap = new Map<string, ContextSocket>()
const provenNames = new ProvenNames(join(process.env.INTERCEPTOR_DATA_DIR || join(homedir(), ".interceptor"), "browsers.json"), log)

// Macro runs execute in `interceptor macro run` processes; the daemon keeps their rows.
const macroRuns = new MacroRuns()
const macroDeps = { runs: macroRuns }

/**
 * The answer to a request of a macro run that was asleep until another run took its tab group: it would act on that
 * run's page. An id this daemon does not know, as after a restart, is served.
 */
function lateMacroRequest(request: { macroRun?: unknown }): DaemonResult | undefined {
  if (typeof request.macroRun !== "string" || !macroRuns.get(request.macroRun)?.replaced) return undefined
  log(`request refused: another macro run has the tab group of run ${request.macroRun}`)
  return { success: false, code: "macro_run_replaced", error: "another macro run has this tab group now; this request was not sent" }
}
// Runtime Agent surface: per-agent metadata for `macos runtime status`.
// The agent's ws is stored in extensionWsMap under its runtime:<app> contextId so the
// normal verb-routing / contexts / disambiguation paths work unchanged; this map
// only adds the descriptive metadata those paths don't carry.
const nativeAgentMeta = new Map<string, NativeAgentState>()
let nativeRelaySocket: Bun.Socket<undefined> | null = null
// Origin the current relay was spawned for; the daemon's own argv when Chrome
// spawned this process directly. Drives the per-context `native` flag.
let nativeRelayOrigin: string | undefined
function nativeExtensionId(): string | undefined {
  if (nativeRelaySocket && nativeRelayOrigin) return extensionIdFromOrigin(nativeRelayOrigin)
  if (!STANDALONE && stdinAlive) return extensionIdFromOrigin(nativeCallerOrigin())
  return undefined
}
const wsOutboundQueues = new Map<string, string[]>()
const WS_QUEUE_CAP = 50

function resolveExtensionWs(contextId?: string): ContextSocket | null {
  if (contextId) return extensionWsMap.get(contextId) ?? null
  if (extensionWsMap.size === 1) return [...extensionWsMap.values()][0]
  return null
}

// Resolve where the MV2 sibling extension (loaded into Electron apps) lives.
function resolveMv2ExtDir(): string {
  const env = process.env.INTERCEPTOR_MV2_EXT_DIR
  if (env) return env
  const candidates = [
    `${import.meta.dir}/../extension/dist-mv2`,
    `${process.env.HOME ?? ""}/.interceptor/extension-mv2`,
    "/Library/Application Support/Interceptor/extension-mv2",
  ]
  for (const c of candidates) {
    try { if (existsSync(c)) return c } catch {}
  }
  return candidates[0]
}

// CDP-app surface: direct CDP (cdp:) contexts live here; inspector
// bootstrap loads the MV2 extension which registers as an app: extension context.
const cdpManager = new CdpManager({
  emit: (event, data) => emitEvent(event, data || {}),
  hasExtensionContext: (ctxId: string) => extensionWsMap.has(ctxId),
  dropExtensionContext: (ctxId: string) => {
    const socket = extensionWsMap.get(ctxId)
    extensionWsMap.delete(ctxId)
    socket?.close?.(1000, "app context detached")
  },
  mv2ExtensionDir: resolveMv2ExtDir,
  browserProof: BROWSER_PROOF,
})

// iOS device surface: our own on-device InterceptorRunner (XCUITest)
// dials INTO this daemon WS and registers {type:"ios"}, exactly like the browser
// extension and the in-process native agent. The manager drives it over that
// socket (RunnerChannel) — no WebDriverAgent. Keyed by ios:<udid>, parallel to
// cdpManager. A legacy --wda-url HTTP path remains as a deprecated escape hatch.
// The main WS server binds loopback, so a phone reaches this daemon through a
// runner-only listener on the LAN or Tailscale address it was handed
// (daemon/ios/runner-listener.ts), served by the same handlers.
const ensureRunnerListener = createRunnerListener({
  port: WS_PORT,
  maxPayloadLength: MAX_UPLOAD_FRAME_BYTES,
  allowOrigin: isAllowedWsOrigin,
  runnerFrame: (ws, frame) => Buffer.isBuffer(frame)
    ? iosManager.handleRunnerFrame(ws as any, frame)
    : iosManager.handleRunnerMessage(ws as any, frame as { id?: string }),
  register: (ws, msg) => registerIosRunner(ws, msg as RunnerRegistration),
  close: handleWsClose,
  log,
})
const iosManager = new IosManager({
  emit: (event, data) => emitEvent(event, data || {}),
  wsPort: WS_PORT,
  listenRunner: (host) => { ensureRunnerListener(host) },
})
// The Mac's Tailscale address, now and after Tailscale comes up later, so a
// runner opened on the phone away from home reaches this daemon. Only once a
// runner was launched with a device secret: a Mac that never drove an iPhone
// opens nothing on the tailnet.
const listenOnVpn = () => {
  if (!anyRunnerSecret()) return
  const vpn = remoteDialBack(WS_PORT)
  if (vpn) ensureRunnerListener(vpn.host)
}
listenOnVpn()
setInterval(listenOnVpn, 60_000).unref()

// web lane. Reuses iosManager's runner for native-lane work (screenshot,
// native input) but the web lane itself needs no runner / Developer Mode.
const iosWebManager = new IosWebManager({
  nativeLane: {
    isAvailable: (ctx) => iosManager.contextIds().includes(ctx),
    screenshot: (ctx, max) => iosManager.executeVerb(ctx, { type: "ios_screenshot", targetMaxLongEdge: max }),
    tap: (ctx, x, y) => iosManager.executeVerb(ctx, { type: "ios_click", x, y }),
    type: (ctx, text) => iosManager.executeVerb(ctx, { type: "ios_type", text }),
    keys: (ctx, text) => iosManager.executeVerb(ctx, { type: "ios_keys", text }),
    tree: (ctx) => iosManager.executeVerb(ctx, { type: "ios_tree" }),
  },
  managerDescriptors: () => iosManager.contextIds()
    .filter((c) => c.startsWith(IOS_CONTEXT_PREFIX))
    .map((c) => ({ udid: c.slice(IOS_CONTEXT_PREFIX.length), contextId: c })),
})

// device-service introspection lane. Runner-free classic Lockdown
// (diagnostics/logs/filesystem/crashes/profiles/notifications/springboard).
const iosServiceManager = new IosDeviceServiceManager({
  managerDescriptors: () => iosManager.contextIds()
    .filter((c) => c.startsWith(IOS_CONTEXT_PREFIX))
    .map((c) => ({ udid: c.slice(IOS_CONTEXT_PREFIX.length), contextId: c })),
})

// Instruments/DTX + telemetry + developer-service lanes. Runner-free by
// default; `shot`/`screen` fall back to the on-device XCUITest runner via runnerVerb.
const iosDevManager = new IosDevServiceManager({
  managerDescriptors: () => iosManager.contextIds()
    .filter((c) => c.startsWith(IOS_CONTEXT_PREFIX))
    .map((c) => ({ udid: c.slice(IOS_CONTEXT_PREFIX.length), contextId: c })),
  runnerVerb: (contextId, action) => iosManager.executeVerb(contextId, action),
})

function drainWsOutboundQueue(ctxId: string): void {
  const ws = extensionWsMap.get(ctxId)
  if (!ws) return
  // What was sent to no browser by name waits for one that would have been chosen (checkRouting).
  for (const key of ws.__proven || !provenNames.known ? [ctxId, "default"] : [ctxId]) {
    const queue = wsOutboundQueues.get(key)
    if (!queue) continue
    while (queue.length > 0) {
      const msg = queue.shift()!
      log(`draining queued ws message [${key}]: ${(() => { try { return outboundLogSummary(JSON.parse(msg)).slice(0, 100) } catch { return "not JSON" } })()}`)
      try { ws.send(msg) } catch (err) { log(`ws drain error: ${(err as Error).message}`) }
    }
    wsOutboundQueues.delete(key)
  }
}

function sendNativeMessage(msg: unknown, contextId?: string): void {
  const json = JSON.stringify(msg)
  const resolvedWs = resolveExtensionWs(contextId)
  const preferred = chooseOutboundTransport(msg, {
    nativeRelayAvailable: !!nativeRelaySocket,
    extensionWsAvailable: !!resolvedWs,
    stdinAlive,
    standalone: STANDALONE
  })
  const byteLength = Buffer.byteLength(json, "utf-8")

  function failOversizedNativeMessage(transport: string): boolean {
    if (byteLength <= NATIVE_HOST_TO_CHROME_MAX_BYTES) return false
    const id = (msg as { id?: unknown } | null)?.id
    const error = `native message too large for ${transport}: ${byteLength} bytes exceeds ${NATIVE_HOST_TO_CHROME_MAX_BYTES}`
    log(error)
    if (typeof id === "string") {
      handleNativeMessage({ id, result: { success: false, error } })
    }
    return true
  }

  if (preferred === "ws" && resolvedWs) {
    log(`forwarding via ws: ${outboundLogSummary(msg)}`)
    try {
      resolvedWs.send(json)
      return
    } catch (err) {
      log(`ws send error: ${(err as Error).message}`)
    }
  }

  if (preferred === "relay" && nativeRelaySocket) {
    if (failOversizedNativeMessage("native relay")) return
    log(`forwarding via relay: ${outboundLogSummary(msg)}`)
    const relayAtSend = nativeRelaySocket
    try {
      socketWriteFramed(relayAtSend, json)
      return
    } catch (err) {
      log(`relay send error: ${(err as Error).message}`)
      // Identity-checked release. This block is synchronous (no yield between
      // capture and check), so unlike the close handler this guard is
      // belt-and-suspenders, not a race fix — kept so the invariant
      // "only the owner releases the slot" holds at every release site.
      if (nativeRelaySocket === relayAtSend) nativeRelaySocket = null
    }
  }

  if (preferred === "native" && !STANDALONE && stdinAlive) {
    if (failOversizedNativeMessage("native stdio")) return
    log(`forwarding via runtime agent: ${outboundLogSummary(msg)}`)
    writeNativeStdio(json)
    return
  }

  if (resolvedWs) {
    log(`fallback via ws: ${outboundLogSummary(msg)}`)
    try {
      resolvedWs.send(json)
      return
    } catch (err) {
      log(`fallback ws send error: ${(err as Error).message}`)
    }
  }

  if (nativeRelaySocket) {
    if (failOversizedNativeMessage("fallback native relay")) return
    log(`fallback via relay: ${outboundLogSummary(msg)}`)
    const relayAtSend = nativeRelaySocket
    try {
      socketWriteFramed(relayAtSend, json)
      return
    } catch (err) {
      log(`fallback relay send error: ${(err as Error).message}`)
      if (nativeRelaySocket === relayAtSend) nativeRelaySocket = null
    }
  }

  if (!STANDALONE && stdinAlive) {
    if (failOversizedNativeMessage("fallback native stdio")) return
    log(`fallback via runtime agent: ${outboundLogSummary(msg)}`)
    writeNativeStdio(json)
    return
  }

  const queueKey = contextId ?? "default"
  if (!wsOutboundQueues.has(queueKey)) wsOutboundQueues.set(queueKey, [])
  const queue = wsOutboundQueues.get(queueKey)!
  if (queue.length >= WS_QUEUE_CAP) queue.shift()
  queue.push(json)
  log(`queued for ws [${queueKey}] (${queue.length} pending): ${outboundLogSummary(msg).slice(0, 100)}`)
}

let stdinAlive = !STANDALONE

if (!STANDALONE) {
  process.stdin.on("data", (chunk: Buffer) => {
    stdinBuffer = Buffer.concat([stdinBuffer, chunk])
    processStdinBuffer()
  })

  process.stdin.on("end", () => {
    stdinAlive = false
    log("stdin ended (native port disconnected) — daemon continues in standalone mode")
  })

  process.stdin.on("error", (err) => {
    log(`stdin error: ${err.message}`)
  })

  process.stdin.resume()
} else {
  log("standalone mode — no native messaging stdin")
}

const REQUEST_TIMEOUT_MS = 180_000
const LONG_REQUEST_TIMEOUT_MS = 600_000
const BINARY_SINK_MAGIC = Buffer.from("IBS1")
const BINARY_SINK_MAX_HEADER_BYTES = 64 * 1024

type BinarySinkState = {
  fd: number
  finalPath: string
  tempPath: string
  expectedBytes?: number
  mime?: string
  sourceUrl?: string
  bytes: number
  chunks: number
  lastSeq: number
  hash: ReturnType<typeof createHash>
  startedAt: number
}

const binarySinks = new Map<string, BinarySinkState>()

function requestTimeoutForAction(actionType: string): number {
  if (actionType === "binary_sink_save") return LONG_REQUEST_TIMEOUT_MS
  // iOS XCUITest AX ops (element-tree snapshot, app activate/launch) are slow —
  // the FIRST snapshot initializes the on-device accessibility bridge and waits
  // for app quiescence, which routinely exceeds the generic 15s budget.
  if (actionType.startsWith("ios_")) return 60_000
  return REQUEST_TIMEOUT_MS
}

function sendWsResult(ws: { send: (data: string) => unknown }, id: unknown, result: Record<string, unknown>) {
  if (typeof id !== "string" || id.length === 0) return
  try { ws.send(JSON.stringify({ id, result })) } catch {}
}

// validateBinarySinkPath + binarySinkIntegrityError live in ./binary-sink so the
// path policy and the close-time integrity rule are unit-testable.

function handleBinarySinkOpen(
  ws: { send: (data: string) => unknown },
  request: { id?: string; sinkId?: unknown; path?: unknown; expectedBytes?: unknown; mime?: unknown; sourceUrl?: unknown }
): boolean {
  const id = request.id
  const sinkId = typeof request.sinkId === "string" && request.sinkId.length > 0
    ? request.sinkId
    : crypto.randomUUID()
  const validated = validateBinarySinkPath(request.path)
  if (!validated.path) {
    sendWsResult(ws, id, { success: false, error: validated.error || "invalid path" })
    return true
  }

  // The sink writes wherever this account can, so only to the file that a save which still runs was asked for.
  if (!waitsFor("binary_sink_save", ({ action }) => action.out === request.path)) {
    sendWsResult(ws, id, { success: false, code: "permission_denied", error: "binary_sink_open: no running save asked for this file" })
    return true
  }

  if (binarySinks.has(sinkId)) {
    sendWsResult(ws, id, { success: false, error: `binary_sink_open: duplicate sinkId ${sinkId}` })
    return true
  }

  const tempPath = `${validated.path}.interceptor-${sinkId}.tmp`
  try {
    mkdirSync(dirname(validated.path), { recursive: true, mode: 0o700 })
    const fd = openSync(tempPath, "w", 0o600)
    binarySinks.set(sinkId, {
      fd,
      finalPath: validated.path,
      tempPath,
      expectedBytes: typeof request.expectedBytes === "number" ? request.expectedBytes : undefined,
      mime: typeof request.mime === "string" ? request.mime : undefined,
      sourceUrl: typeof request.sourceUrl === "string" ? request.sourceUrl : undefined,
      bytes: 0,
      chunks: 0,
      lastSeq: -1,
      hash: createHash("sha256"),
      startedAt: Date.now(),
    })
    sendWsResult(ws, id, { success: true, data: { sinkId, path: validated.path, tempPath } })
  } catch (err) {
    sendWsResult(ws, id, { success: false, error: `binary_sink_open failed: ${(err as Error).message}` })
  }
  return true
}

function closeBinarySink(sinkId: string): { success: boolean; error?: string; data?: Record<string, unknown> } {
  const sink = binarySinks.get(sinkId)
  if (!sink) return { success: false, error: `binary sink not found: ${sinkId}` }
  binarySinks.delete(sinkId)

  try {
    closeSync(sink.fd)
    // Integrity gate: never promote a short / truncated temp file to the final
    // path. When the source size is known (expectedBytes), require an exact byte
    // match before the atomic rename; otherwise discard the partial file and
    // fail. This closes the silent-truncation hole where a mid-stream write
    // error — whose error frame the streamer cannot ack — would still rename a
    // partial file as a successful save.
    const integrityError = binarySinkIntegrityError(sink.expectedBytes, sink.bytes)
    if (integrityError) {
      try { if (existsSync(sink.tempPath)) unlinkSync(sink.tempPath) } catch {}
      return { success: false, error: integrityError }
    }
    renameSync(sink.tempPath, sink.finalPath)
    const sha256 = sink.hash.digest("hex")
    return {
      success: true,
      data: {
        sinkId,
        path: sink.finalPath,
        bytes: sink.bytes,
        chunks: sink.chunks,
        sha256,
        mime: sink.mime,
        expectedBytes: sink.expectedBytes,
        durationMs: Date.now() - sink.startedAt,
      }
    }
  } catch (err) {
    try { closeSync(sink.fd) } catch {}
    try { if (existsSync(sink.tempPath)) unlinkSync(sink.tempPath) } catch {}
    return { success: false, error: `binary_sink_close failed: ${(err as Error).message}` }
  }
}

function abortBinarySink(sinkId: string): { success: boolean; error?: string } {
  const sink = binarySinks.get(sinkId)
  if (!sink) return { success: true }
  binarySinks.delete(sinkId)
  try { closeSync(sink.fd) } catch {}
  try { if (existsSync(sink.tempPath)) unlinkSync(sink.tempPath) } catch {}
  return { success: true }
}

function handleBinarySinkControl(
  ws: { send: (data: string) => unknown },
  request: { id?: string; type?: string; sinkId?: unknown; [key: string]: unknown }
): boolean {
  if (request.type === "binary_sink_open") {
    return handleBinarySinkOpen(ws, request)
  }
  if (request.type === "binary_sink_close") {
    const sinkId = typeof request.sinkId === "string" ? request.sinkId : ""
    sendWsResult(ws, request.id, closeBinarySink(sinkId))
    return true
  }
  if (request.type === "binary_sink_abort") {
    const sinkId = typeof request.sinkId === "string" ? request.sinkId : ""
    sendWsResult(ws, request.id, abortBinarySink(sinkId))
    return true
  }
  return false
}

function handleBinarySinkFrame(ws: { send: (data: string) => unknown }, raw: Buffer): boolean {
  if (raw.byteLength < 8) return false
  if (!raw.subarray(0, 4).equals(BINARY_SINK_MAGIC)) return false

  const headerLen = raw.readUInt32LE(4)
  if (headerLen <= 0 || headerLen > BINARY_SINK_MAX_HEADER_BYTES || raw.byteLength < 8 + headerLen) {
    try { ws.send(JSON.stringify({ result: { success: false, error: "invalid binary sink frame header" } })) } catch {}
    return true
  }

  let header: { sinkId?: unknown; seq?: unknown; id?: unknown }
  try {
    header = JSON.parse(raw.subarray(8, 8 + headerLen).toString("utf-8"))
  } catch {
    try { ws.send(JSON.stringify({ result: { success: false, error: "invalid binary sink frame JSON" } })) } catch {}
    return true
  }

  const sinkId = typeof header.sinkId === "string" ? header.sinkId : ""
  const sink = binarySinks.get(sinkId)
  if (!sink) {
    sendWsResult(ws, header.id, { success: false, error: `binary sink not found: ${sinkId}` })
    return true
  }

  const seq = typeof header.seq === "number" ? header.seq : sink.lastSeq + 1
  if (seq !== sink.lastSeq + 1) {
    sendWsResult(ws, header.id, { success: false, error: `binary sink sequence mismatch: expected ${sink.lastSeq + 1}, got ${seq}` })
    return true
  }

  const payload = raw.subarray(8 + headerLen)
  try {
    writeSync(sink.fd, payload)
    sink.hash.update(payload)
    sink.bytes += payload.byteLength
    sink.chunks += 1
    sink.lastSeq = seq
  } catch (err) {
    // A write failure aborts the whole sink: close the fd, discard the temp
    // file, and drop it from the registry so a later close() cannot promote a
    // truncated file (and so the fd / temp file are not leaked). The subsequent
    // close() will report "binary sink not found", surfacing the failure.
    binarySinks.delete(sinkId)
    try { closeSync(sink.fd) } catch {}
    try { if (existsSync(sink.tempPath)) unlinkSync(sink.tempPath) } catch {}
    sendWsResult(ws, header.id, { success: false, error: `binary sink write failed: ${(err as Error).message}` })
  }
  return true
}

// What a trusted browser action needs in order to be sent again.
type OsRoute = { action: Record<string, unknown>; contextId?: string; sensitiveText?: string; link?: BrowserLink; retried?: boolean }

// Calls the daemon makes for a request that already passed the extension's
// group gate. They are not the caller's: they never change its stored target.
function routeScope(route: OsRoute | undefined): Record<string, unknown> {
  return { group: route?.action.group, groupSoft: route?.action.groupSoft, anyTab: true, keepTarget: true }
}

function moveTargetOf(pending: { osRoute?: OsRoute }, result: DaemonResult): number | undefined {
  if (!pending.osRoute || pending.osRoute.retried) return undefined
  const moveTabId = (result.data as { moveTabId?: unknown } | undefined)?.moveTabId
  return typeof moveTabId === "number" ? moveTabId : undefined
}

function settleOsAction(requestId: string, pending: PendingRequest, result: DaemonResult): void {
  const finish = (final: DaemonResult) => {
    emitEvent("request_complete", { requestId, action: pending.actionType, duration: Date.now() - pending.startTime, success: final.success })
    pending.resolve(JSON.stringify({ id: requestId, result: final }))
    pendingRequests.delete(requestId)
  }
  const moveTabId = result.success ? undefined : moveTargetOf(pending, result)
  if (moveTabId === undefined) return finish(result)
  const route = pending.osRoute!
  log(`[${requestId.slice(0, 8)}] ${pending.actionType} → tab ${moveTabId} gets a background window of its own`)
  void deliverInOwnWindow(
    result,
    (action) => extensionCall({ ...action, ...routeScope(route) }, route.contextId, moveTabId, 10_000),
    () => extensionCall({ ...route.action, ...routeScope(route) }, route.contextId, moveTabId, 15_000, { ...route, retried: true }),
  ).then(finish)
}

async function handleOsAction(
  id: string,
  action: { type?: string; [key: string]: unknown } | undefined,
  route?: OsRoute
): Promise<DaemonResult | null> {
  if (!action) return null
  const startTime = Date.now()

  if (process.platform !== "darwin" && action.type === "os_move") {
    return { success: false, delivered: false, error: "No safe pointer-path route in the native browser input provider" }
  }
  if (process.platform !== "darwin" && BACKGROUND_OS_ACTIONS.has(String(action.type)) && !action.background) {
    return { success: false, delivered: false, error: "Native browser input requires the resolved browser window target" }
  }

  // The tab is visible in a window that is not OS-focused: the HID tap below
  // would hit whatever is frontmost, so the bridge delivers to that window.
  if (action.background) {
    log(`[${id.slice(0, 8)}] ${action.type} → bridge (window not OS-focused)`)
    const result = await deliverInBackground(action, (nativeAction) => process.platform === "darwin" ? bridgeCall(nativeAction) : callDesktopProvider(nativeAction), process.platform)
    const target = action.background as BackgroundTarget
    const confirmed = await confirmDelivery(result, target, () =>
      extensionCall({ type: "os_receipt", frameId: target.frameId, ...routeScope(route) }, route?.contextId, target.tabId, 3_000))
    emitEvent("os_action", { requestId: id, action: action.type, duration: Date.now() - startTime, success: confirmed.success, background: true })
    return confirmed
  }

  switch (action.type) {
    case "os_click": {
      const windowBounds = action.windowBounds as { left: number; top: number; width: number; height: number } | undefined
      const pageX = action.pageX as number | undefined
      const pageY = action.pageY as number | undefined
      if (!windowBounds || pageX === undefined || pageY === undefined) {
        return { success: false, error: "os_click requires windowBounds, pageX, pageY" }
      }
      const chromeUiHeight = (action.chromeUiHeight as number) || 88
      const { screenX, screenY } = translateCoords(pageX, pageY, windowBounds, chromeUiHeight)
      const button = (action.button as "left" | "right") || "left"
      const clickCount = (action.clickCount as number) || 1
      log(`[${id.slice(0, 8)}] os_click screen(${screenX},${screenY}) button=${button} clicks=${clickCount}`)
      const result = await osClick(screenX, screenY, button, clickCount)
      emitEvent("os_action", { requestId: id, action: "os_click", duration: Date.now() - startTime, success: result.success })
      return result
    }

    case "os_key": {
      const key = action.key as string
      const modifiers = (action.modifiers as string[]) || []
      if (!key) return { success: false, error: "os_key requires key" }
      log(`[${id.slice(0, 8)}] os_key ${[...modifiers, key].map(keyForLog).join("+")}`)
      const result = await osKey(key, modifiers)
      emitEvent("os_action", { requestId: id, action: "os_key", duration: Date.now() - startTime, success: result.success })
      return result
    }

    case "os_type": {
      const text = action.text as string
      if (!text) return { success: false, error: "os_type requires text" }
      log(`[${id.slice(0, 8)}] os_type <redacted>`)
      const result = await osType(text)
      emitEvent("os_action", { requestId: id, action: "os_type", duration: Date.now() - startTime, success: result.success })
      return result
    }

    case "os_move": {
      const path = action.path as Array<{ x: number; y: number }> | undefined
      const windowBounds = action.windowBounds as { left: number; top: number; width: number; height: number } | undefined
      if (!path || !windowBounds) return { success: false, error: "os_move requires path and windowBounds" }
      const chromeUiHeight = (action.chromeUiHeight as number) || 88
      const screenPath = path.map(p => translateCoords(p.x, p.y, windowBounds, chromeUiHeight))
        .map(p => ({ x: p.screenX, y: p.screenY }))
      const duration = (action.duration as number) || 100
      log(`[${id.slice(0, 8)}] os_move ${screenPath.length} points`)
      const result = await osMove(screenPath, duration)
      emitEvent("os_action", { requestId: id, action: "os_move", duration: Date.now() - startTime, success: result.success })
      return result
    }

    default:
      return null
  }
}

let socketServer: Bun.TCPSocketListener<undefined> | Bun.UnixSocketListener<undefined> | null = null

const socketHandlers: Bun.SocketHandler<undefined> = {
      open(socket: Bun.Socket<undefined>) {
        socketBuffers.set(socket, Buffer.alloc(0))
        log("cli connected via socket")
      },
      data(socket: Bun.Socket<undefined>, raw: Buffer<ArrayBufferLike>) {
        if ((socket as any).__framingBroken) return
        let buf = Buffer.concat([socketBuffers.get(socket) || Buffer.alloc(0), Buffer.from(raw)])

        while (buf.length >= 4) {
          const msgLen = buf.readUInt32LE(0)
          if (msgLen === 0 || msgLen > MAX_UPLOAD_FRAME_BYTES) {
            // Oversized/corrupt frame. Recover the request id from the buffered
            // prefix — it sits at the front of the JSON ({"id":"…","action":…}) —
            // so the CLI gets an honest error instead of a silent 15s timeout.
            // Where the next frame begins is not known any more, so nothing else
            // is read from this connection and it is closed. A command gets a
            // moment to read its answer; a relay is replaced as soon as it is gone.
            let recoveredId: string | undefined
            try {
              const prefix = buf.subarray(4, Math.min(buf.length, 4 + 256)).toString("utf-8")
              const m = prefix.match(/"id"\s*:\s*"([^"]+)"/)
              if (m) recoveredId = m[1]
            } catch {}
            log(`oversized socket frame: ${msgLen} bytes exceeds ${MAX_UPLOAD_FRAME_BYTES}, discarding${recoveredId ? ` (id ${recoveredId})` : ""}`)
            if (recoveredId) {
              socketWriteFramed(socket, JSON.stringify({ id: recoveredId, result: { success: false, error: `payload too large: ${msgLen} bytes exceeds transport limit ${MAX_UPLOAD_FRAME_BYTES} — split the upload or use a smaller file` } }))
            }
            ;(socket as any).__framingBroken = true
            setTimeout(() => socket.end(), recoveredId && !(socket as any).__nativeRelay ? 1000 : 0)
            buf = Buffer.alloc(0)
            break
          }
          if (buf.length < 4 + msgLen) break

          const jsonBuf = buf.subarray(4, 4 + msgLen)
          buf = buf.subarray(4 + msgLen)

          let request: { id?: string; action?: unknown; tabId?: number; contextId?: string; type?: string; vaultToken?: unknown; macroRun?: unknown }
          try {
            request = JSON.parse(jsonBuf.toString("utf-8"))
          } catch {
            socketWriteFramed(socket, JSON.stringify({ error: "invalid JSON" }))
            continue
          }

          // Native relay registration — relay process identifies itself
          if (request.type === "native-relay") {
            ;(socket as any).__nativeRelay = true
            if (nativeRelaySocket && nativeRelaySocket !== socket) {
              log("native relay superseded — previous registration replaced (reconnect or second browser)")
            }
            nativeRelaySocket = socket
            const origin = (request as { origin?: unknown }).origin
            nativeRelayOrigin = typeof origin === "string" ? origin : undefined
            ;(socket as any).__relayOrigin = nativeRelayOrigin
            log(`native relay registered via IPC socket${nativeRelayOrigin ? ` (origin ${nativeRelayOrigin})` : ""}`)
            continue
          }

          // Native relay message forwarding — route to extension protocol handler
          if ((socket as any).__nativeRelay) {
            // Keepalive pings are answered directly on the originating socket:
            // the extension's pong timer must measure THIS link, not the
            // relay-slot routing state (a superseded slot starved pongs and
            // forced endless 15s-timeout reconnects).
            if (isRelayPing(request)) {
              log(`received ping (relay), sending pong to origin (wsPort ${WS_PORT})`)
              socketWriteFramed(socket, pongFor((socket as any).__relayOrigin))
              emitEvent("keepalive_ping")
              continue
            }
            handleNativeMessage(request as any)
            continue
          }

          const id = request.id ?? crypto.randomUUID()
          const late = lateMacroRequest(request)
          if (late) { socketWriteFramed(socket, JSON.stringify({ id, result: late })); continue }
          let action = request.action as { type?: string; [key: string]: unknown } | undefined
          if (isSecretBearing(action) && !constantTimeTokenEquals(request.vaultToken, daemonIdentity.shutdownToken)) {
            socketWriteFramed(socket, JSON.stringify({id,result:{success:false,code:"permission_denied",error:"authenticated local vault request required"}}))
            continue
          }
          if (process.platform !== "darwin" && action?.type === "macos_secret") {
            socketWriteFramed(socket, JSON.stringify({id,result:{success:false,code:"unsupported_operation",error:"Use the authenticated desktop secret surface on this host."}}))
            continue
          }
          // sudo is daemon-owned (vault value -> `sudo -S` stdin), like the vault itself. Windows
          // elevation is UAC consent on the secure desktop, which no process can drive.
          if (action?.type === "desktop_sudo") { action = { ...action, type: "macos_sudo" }; request.action = action }
          if (process.platform === "win32" && action?.type === "macos_sudo") {
            socketWriteFramed(socket, JSON.stringify({id,result:{success:false,code:"unsupported_operation",error:"Windows has no sudo: elevation needs UAC consent on the secure desktop, which cannot be driven"}}))
            continue
          }
          const nativeCredentialDelivery=process.platform!=='darwin'&&(action?.type==='desktop_type'&&typeof action.secret==='string'&&typeof action.secretLease==='string'||action?.type==='macos_sudo')
          // CDP verbs run in this daemon (its CdpManager has Windows and Linux paths); they carry no
          // native-provider authority, so the session-authenticated provider rule does not apply.
          const daemonCdp = !!action?.type && CDP_ACTION_TYPES.has(action.type)
          if (process.platform !== "darwin" && isDesktopActionType(action?.type) && action?.type !== "desktop_secret"&&!nativeCredentialDelivery&&!daemonCdp) {
            socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, code: "permission_denied", error: "native desktop control requires direct session-authenticated provider access; daemon IPC cannot proxy native authority" } }))
            continue
          }
          if (action?.type?.startsWith("desktop_") && action.type !== "desktop_secret"&&!nativeCredentialDelivery) {
            try { action = macosAction(action); request.action = action } catch {
              socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, code: "invalid_request", error: "invalid desktop action" } }))
              continue
            }
          }
          const actionType = action?.type || "unknown"
          log(`cli request: ${id} ${actionLogSummary(request.action)}`)
          emitEvent("request_received", { requestId: id, action: actionType })

          if (action?.type === "daemon_shutdown") {
            const valid = action.protocolVersion === 1 && constantTimeTokenEquals(action.token, daemonIdentity.shutdownToken)
            if (!valid) {
              socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: "authenticated daemon shutdown rejected" } }))
              emitEvent("daemon_shutdown_rejected", { requestId: id })
              continue
            }
            socketWriteFramed(socket, JSON.stringify({
              id,
              result: {
                success: true,
                data: {
                  accepted: true,
                  protocolVersion: 1,
                  pid: daemonIdentity.pid,
                  execPath: daemonIdentity.execPath,
                  startedAt: daemonIdentity.startedAt,
                },
              },
            }))
            emitEvent("daemon_shutdown_accepted", { requestId: id, reason: typeof action.reason === "string" ? action.reason.slice(0, 64) : "unspecified" })
            setTimeout(() => gracefulShutdown("authenticated shutdown"), 50)
            continue
          }

          if (action?.type === "contexts") {
            const ids = [...extensionWsMap.keys(), ...cdpManager.contextIds(), ...iosManager.contextIds()]
            const list = action.verbose === true
              ? describeContexts(ids, (c) => extensionWsMap.get(c), { runtime: NATIVE_CONTEXT_PREFIX, cdp: CDP_CONTEXT_PREFIX, ios: IOS_CONTEXT_PREFIX }, nativeExtensionId())
              : ids
            socketWriteFramed(socket, JSON.stringify({ id, result: { success: true, data: list } }))
            continue
          }

          if (action?.type === "macro") {
            const { op, ...rest } = action as { op?: unknown; [k: string]: unknown }
            handleMacroOp(String(op ?? ""), rest, macroDeps, CLI_MACRO_OPS).then((reply) => {
              socketWriteFramed(socket, JSON.stringify({ id, result: reply }))
            })
            continue
          }

          // Runtime Agent surface: list connected in-process agents.
          if (action?.type === "native_status") {
            socketWriteFramed(socket, JSON.stringify({ id, result: { success: true, data: [...nativeAgentMeta.values()] } }))
            continue
          }

          // issue #244: vault verbs and secret-bearing deliveries resolve here,
          // before any surface dispatch. The log line above carried the name
          // only (daemon/redact.ts).
          if (action?.type === "macos_secret" || action?.type === "desktop_secret") {
            handleSecretAction(action, request).then((result) => {
              const message=JSON.stringify({id,result})
              if(result.success&&desktopSecretResultError(action,JSON.parse(message).result.data)) {
                const code=['status','list'].includes(String(action.sub))?'provider_failed':'timeout_unknown_outcome'
                socketWriteFramed(socket,JSON.stringify({id,result:{success:false,code,error:'Native vault returned an invalid reply. The operation may have completed; inspect the vault before retrying.'}}))
              }else socketWriteFramed(socket,message)
            })
            continue
          }
          if (action && (action.type === "macos_sudo" || typeof action.secret === "string")) {
            deliverWithSecret(id, action, request, socket, actionType).catch((err) => {
              socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `secret delivery failed: ${(err as Error).message}` } }))
            })
            continue
          }
          // The extension's own passkey actions answer for the vault, so only
          // this daemon may send them; clients get the four verbs.
          if (action?.type?.startsWith("passkey_")) {
            socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, code: "permission_denied", error: "use interceptor passkey enroll|save|use|done" } }))
            continue
          }
          if (action?.type === "passkey") {
            handlePasskeyAction(id, action, request).then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
            continue
          }
          // issue #248: read-only browser credential enumeration, and the
          // `type --browser-login` fill that resolves a saved password here.
          if (action?.type === "browser_creds") {
            handleBrowserCredsAction(action).then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
            continue
          }
          if (action && action.browserLogin && typeof action.browserLogin === "object") {
            deliverWithBrowserLogin(id, action, request, socket, actionType).catch((err) => {
              socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `browser-login delivery failed: ${(err as Error).message}` } }))
            })
            continue
          }

          // CDP-app surface: lifecycle actions → manager; verbs for
          // cdp: contexts → manager (app: contexts are extensions, handled below).
          if (action?.type && CDP_ACTION_TYPES.has(action.type)) {
            cdpManager.handle(action as { type: string; [k: string]: unknown })
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `cdp dispatch failed: ${(err as Error).message}` } })))
            continue
          }
          if (request.contextId && request.contextId.startsWith(CDP_CONTEXT_PREFIX)) {
            cdpManager.executeVerb(request.contextId, (action as { type: string; [k: string]: unknown }) ?? { type: "unknown" })
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `cdp verb failed: ${(err as Error).message}` } })))
            continue
          }

          // iOS device surface: lifecycle actions → manager; verbs for ios: contexts → manager.
          if (action?.type && IOS_ACTION_TYPES.has(action.type)) {
            iosManager.handle(action as { type: string; [k: string]: unknown }, socket)
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `ios dispatch failed: ${(err as Error).message}` } })))
            continue
          }
          // iOS WEB lane: MUST be tested before the broad `ios:` fallback
          // below so a web action never reaches ensureRunner just for carrying a
          // device context. The web lane needs no runner / Developer Mode.
          if (action?.type && IOS_WEB_ACTION_TYPES.has(action.type)) {
            iosWebManager.handle(action as { type: string; [k: string]: unknown }, request.contextId, socket)
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `ios web dispatch failed: ${(err as Error).message}` } })))
            continue
          }
          // iOS device-service introspection lane: tested before the
          // broad `ios:` fallback so service actions never reach ensureRunner.
          if (action?.type && IOS_SVC_ACTION_TYPES.has(action.type)) {
            iosServiceManager.handle(action as { type: string; [k: string]: unknown }, request.contextId)
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `ios svc dispatch failed: ${(err as Error).message}` } })))
            continue
          }
          // iOS Instruments/DTX + telemetry + developer-service lanes:
          // tested before the broad `ios:` fallback so they never reach ensureRunner.
          if (action?.type && IOS_DEV_ACTION_TYPES.has(action.type)) {
            iosDevManager.handle(action as { type: string; [k: string]: unknown }, request.contextId, socket)
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `ios dev dispatch failed: ${(err as Error).message}` } })))
            continue
          }
          if ((action?.type && IOS_VERB_TYPES.has(action.type)) || (request.contextId && request.contextId.startsWith(IOS_CONTEXT_PREFIX))) {
            iosManager.executeVerb(request.contextId ?? "", (action as { type: string; [k: string]: unknown }) ?? { type: "unknown" }, socket)
              .then((result) => socketWriteFramed(socket, JSON.stringify({ id, result })))
              .catch((err) => socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: `ios verb failed: ${(err as Error).message}` } })))
            continue
          }

          if (action?.type?.startsWith("os_") && action.windowBounds && action.pageX !== undefined) {
            handleOsAction(id, action).then((osResult) => {
              if (osResult) {
                socketWriteFramed(socket, JSON.stringify({ id, result: osResult }))
              } else {
                socketWriteFramed(socket, JSON.stringify({ id, result: { success: false, error: "unhandled os action" } }))
              }
            })
            continue
          }

          // Route macos_ actions to the native bridge (desktop_stream keeps its type; see macosAction)
          if (action?.type?.startsWith("macos_") || action?.type === "desktop_stream") {
            routeToBridge(id, action, socket, actionType)
            continue
          }

          dispatchToExtension(id, request, socket, actionType)
        }

        socketBuffers.set(socket, buf)
      },
      drain(socket: Bun.Socket<undefined>) {
        drainSocketQueue(socket)
      },
      close(socket: Bun.Socket<undefined>) {
        if ((socket as any).__nativeRelay) {
          const { slot, released } = relaySlotAfterClose(nativeRelaySocket, socket)
          nativeRelaySocket = slot
          if (released) {
            nativeRelayOrigin = undefined
            log("native relay disconnected")
          } else {
            log("stale native relay closed — current relay registration kept")
          }
        }
        socketBuffers.delete(socket)
        releaseSocketQueue(socket)
        log("cli disconnected")
      },
      error(_socket: Bun.Socket<undefined>, err: Error) {
        log(`socket error: ${err.message}`)
      }
    }

function listenCliSocket(): Bun.TCPSocketListener<undefined> | Bun.UnixSocketListener<undefined> {
  if (IS_WIN) return Bun.listen({ hostname: "127.0.0.1", port: IPC_PORT, socket: socketHandlers })
  // We hold the WS port (the singleton token), so any leftover socket file is ours to clear.
  try { if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH) } catch {}
  return Bun.listen({ unix: SOCKET_PATH, socket: socketHandlers })
}

function writePidFile(): void {
  writeFileSync(PID_PATH, `${process.pid}\n${transportLabel()}\n`)
}

try {
  socketServer = listenCliSocket()
  log(`socket listening on ${transportLabel()}`)
} catch (err) {
  log(`socket listen failed: ${(err as Error).message}`)
  if (wsServer) wsServer.stop(true)
  process.exit(1)
}

// Synchronous so no reader ever sees a truncated pid file (the "invalid" branch).
writePidFile()
log(`pid file written: ${process.pid}`)

// Restore whichever runtime files no longer describe this process. Anything
// can remove files under /tmp (a stale-pid guess by an older build, a pkg
// postinstall, a tmp cleaner, a user); the daemon is still the port owner, so
// it rebuilds them instead of stranding every CLI verb on "daemon failed to
// start". Runs on every GET /health (the CLI and a starting native host probe
// that before deciding anything) and on the keepalive tick.
function healRuntimeFiles(reason: string): string[] {
  if (!ownsRuntimeFiles || shuttingDown || !socketServer) return []
  const healed: string[] = []
  // Each step is contained: a transient write/rename/listen failure must not
  // turn /health into a 500 (the probe would then classify the live owner as
  // foreign and the CLI would fail closed) or reject the keepalive loop.
  const attempt = (name: string, fn: () => void) => {
    try {
      fn()
      healed.push(name)
    } catch (err) {
      log(`could not restore ${name} (${reason}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // The lock is derived from daemonIdentity; any drifted field (pid, port,
  // shutdown protocol, or token) makes the CLI's authenticated readiness and
  // `daemon stop` fail, so compare the whole identity, not only the pid.
  let lockMatches = false
  try {
    const lock = readLockFile(LOCK_PATH)
    lockMatches = !!lock
      && lock.pid === daemonIdentity.pid
      && lock.wsPort === daemonIdentity.wsPort
      && lock.shutdownProtocolVersion === daemonIdentity.shutdownProtocolVersion
      && lock.shutdownToken === daemonIdentity.shutdownToken
  } catch {}
  if (!lockMatches) attempt("lock", () => writeLockFile(LOCK_PATH, daemonIdentity))
  let pidOnDisk: number | null = null
  try { pidOnDisk = parseDaemonPidFile(readFileSync(PID_PATH, "utf-8")) } catch {}
  if (pidOnDisk !== process.pid) attempt("pid", writePidFile)
  if (!IS_WIN && !existsSync(SOCKET_PATH)) {
    // Stop the orphaned listener first (without closing its in-flight
    // connections), then listen anew. Newer Bun releases unlink the listener's
    // socket path on stop(), which would delete a freshly created file if the
    // new listener came first; the path is already gone here, so stopping
    // first is safe on every Bun.
    attempt("socket", () => {
      try { socketServer!.stop() } catch {}
      socketServer = listenCliSocket()
    })
  }
  if (healed.length) log(`restored runtime files (${reason}): ${healed.join(", ")}`)
  return healed
}

/** Who opened a WebSocket connection, as far as the handshake tells. */
type WsPeer = { origin: string | null; port?: number }

/** What a registered browser hears about installs, for its popup. The copy of the extension in an app hears nothing. */
function setupWord(sock: ContextSocket): SetupWord | undefined {
  if (!sock.__contextId || extensionWsMap.get(sock.__contextId) !== sock || sock.__contextId.startsWith(APP_CONTEXT_PREFIX)) return undefined
  return !sock.__proven ? "unconfirmed" : interceptorCli() ? "ready" : "unavailable"
}

/** The popup asks which AI apps lack Interceptor, or to add it to one. Told to a browser that has proven itself, and to that connection only. */
async function answerSetup(ws: Bun.ServerWebSocket<WsPeer>, { id, install }: { id?: unknown; install?: unknown }): Promise<void> {
  const app = SETUP_APP_IDS.find(known => known === install), cli = interceptorCli()
  const may = setupWord(ws as ContextSocket) === "ready" && (install === undefined || app !== undefined)
  if (!may) log("setup refused: not a proven browser, or not an app we know")
  else log(`setup: ${app ? `install ${app}` : "status"}`)
  const result = may ? await runSetup(cli!, app) : { success: false, error: "refused" }
  try { ws.send(JSON.stringify({ type: "setup_result", id, result })) } catch {}
}

function registerExtension(ws: Bun.ServerWebSocket<WsPeer>, request: { contextId?: unknown } & Parameters<typeof recordExtensionIdentity>[1], proven: boolean): void {
  const ctxId = typeof request.contextId === "string" ? request.contextId : "default"
  if (!cdpManager.acceptsAppRegistration(ctxId)) {
    ws.send(JSON.stringify({ type: "context_conflict", contextId: ctxId, error: "app context was detached; explicitly attach it before reconnecting" }))
    ws.close(1000, "app context detached")
    return
  }
  const sock = ws as ContextSocket
  sock.__proven = proven
  const claim = claimContextId(extensionWsMap, sock, ctxId, provenNames)
  ws.send(JSON.stringify(claim.status === "registered" ? { ...claim.message, setup: setupWord(sock) } : claim.message))
  if (claim.status === "conflict") {
    const inUse = extensionWsMap.has(ctxId)
    if (!inUse) refusedNames.add(ctxId)
    log(`ws extension refused [context: ${ctxId}] ${inUse ? "the name is in use" : "the name belongs to a browser that proved itself, and this one did not"}`)
    return
  }
  refusedNames.delete(ctxId)
  // 0.24.x extensions send version only and older ones nothing; every
  // identity field is optional so they register exactly as before.
  recordExtensionIdentity(sock, request)
  const detail = [
    sock.__version ? `extension ${sock.__version}` : "",
    sock.__installType ? installTypeLabel(sock.__installType) : "",
    sock.__extensionId ? `id ${sock.__extensionId}` : "",
    proven ? "proven" : "unproven",
  ].filter(Boolean).join(", ")
  log(`ws extension registered [context: ${ctxId}] ${detail}`)
  drainWsOutboundQueue(ctxId)
}

function startWsServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve<WsPeer>({
    // Loopback only: the port pair is per OS user now, and Bun.serve binds
    // 0.0.0.0 by default (issue #274 reported the LAN exposure).
    hostname: "127.0.0.1",
    port: WS_PORT,
    fetch(req, server) {
      // A web page can reach a loopback port, and a WebSocket handshake is not
      // held to the same-origin policy. Only Interceptor's own extension and
      // local programs are served (issue #274).
      const origin = req.headers.get("origin")
      if (!isAllowedWsOrigin(origin)) {
        log(`ws request refused: origin ${String(origin).slice(0, 120)}`)
        return new Response("forbidden: origin not allowed", { status: 403 })
      }
      if (server.upgrade(req, { data: { origin, port: server.requestIP(req)?.port } })) return
      if (new URL(req.url).pathname === "/health") {
        return Response.json({ service: DAEMON_HEALTH_SERVICE, pid: process.pid, version: VERSION, wsPort: WS_PORT, healed: healRuntimeFiles("health probe") })
      }
      return new Response(LEGACY_HEALTH_BODY, { status: 200 })
    },
    websocket: {
      // Bun's default maxPayloadLength is 16 MiB and the server responds to a
      // larger message by CLOSING the connection — killing every in-flight
      // request on that socket (verified live: 15 MiB accepted, 17 MiB →
      // close 1006). This is the transport screenshots/save are auto-routed
      // to precisely because it carries large payloads, so align its ceiling
      // with the unix-socket transport's frame cap.
      maxPayloadLength: MAX_UPLOAD_FRAME_BYTES,
      open(ws) {
        log(`ws client connected`)
      },
      message(ws, raw) {
        if (typeof raw !== "string") {
          const bytes = Buffer.from(raw)
          // A registered iOS runner sends binary frames only for its JPEG stream;
          // they never carry the binary-sink header, so route them by socket first.
          if (iosManager.isRunnerSocket(ws as any)) { iosManager.handleRunnerFrame(ws as any, bytes); return }
          if (handleBinarySinkFrame(ws, bytes)) return
        }
        const rawStr = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8")
        log(`ws recv: ${rawStr.length} bytes`)
        let request: { id?: string; action?: unknown; tabId?: number; contextId?: string; defaultContextId?: string; type?: string; result?: unknown; macroRun?: unknown; token?: unknown; proof?: unknown }
        try {
          request = JSON.parse(rawStr)
        } catch {
          ws.send(JSON.stringify({ error: "invalid JSON" }))
          return
        }

        const credentialAction = request.action as Record<string, unknown> | undefined
        const credentialType = typeof credentialAction?.type === "string" ? credentialAction.type : ""
        // Check before delegation, registration and generic command routing.
        // A delegate envelope must not turn WebSocket access into vault access.
        if (isSecretBearing(credentialAction) || credentialAction?.secret !== undefined || /^(?:macos|desktop)_(?:secret|secrets|sudo|authdialog)(?:_|$)/.test(credentialType)) {
          ws.send(JSON.stringify({ id: request.id, result: { success: false, code: "permission_denied", error: "credential actions require local IPC" } }))
          return
        }

        if (process.platform !== "darwin" && isDesktopActionType((request.action as { type?: unknown })?.type)) {
          ws.send(JSON.stringify({ id: request.id, result: { success: false, code: "permission_denied", error: "native desktop control requires authenticated local IPC in the interactive user session" } }))
          return
        }

        if (handleBinarySinkControl(ws, request as any)) {
          return
        }

        // iOS InterceptorRunner: once a socket has registered as a
        // runner, all its frames are {id,result} verb replies — route them to the
        // manager's RunnerChannel before any generic {id,result} handling.
        if (iosManager.isRunnerSocket(ws as any)) {
          iosManager.handleRunnerMessage(ws as any, request as { id?: string; result?: { success: boolean; data?: unknown; error?: string } })
          return
        }

        if (request.type === "extension") {
          const proven = constantTimeTokenEquals(request.proof, BROWSER_PROOF)
          if (proven || request.contextId !== "safari" || ws.data.origin) { registerExtension(ws, request, proven); return }
          void isSafariHandler(ws.data.port).then((ours) => {
            if (ws.readyState !== WebSocket.OPEN) return
            // Its handler connects again by itself, and the question is asked again.
            if (ours === undefined) ws.close(1013, "could not find out who is connecting")
            else registerExtension(ws, request, ours)
          })
          return
        }

        if (request.type === "setup") { void answerSetup(ws, request); return }

        // Runtime Agent surface: an in-process agent dylib registers
        // here. We store it in extensionWsMap under its runtime:<app> contextId
        // so verb routing / contexts / disambiguation all work unchanged, plus
        // nativeAgentMeta for `macos runtime status`.
        if (request.type === NATIVE_REGISTER_TYPE) {
          const r = request as { contextId?: string; pid?: number; slice?: string; appName?: string; frameworks?: string[]; wayIn?: string }
          const ctxId = r.contextId && r.contextId.startsWith(NATIVE_CONTEXT_PREFIX) ? r.contextId : NATIVE_CONTEXT_PREFIX + (r.contextId ?? "app")
          const claim = claimContextId(extensionWsMap, ws as ContextSocket, ctxId)
          ws.send(JSON.stringify(claim.message))
          if (claim.status === "conflict") {
            return
          }
          if (claim.previousContextId) {
            nativeAgentMeta.delete(claim.previousContextId)
          }
          ;(ws as any).__native = true
          nativeAgentMeta.set(ctxId, {
            contextId: ctxId,
            appName: r.appName ?? ctxId.slice(NATIVE_CONTEXT_PREFIX.length),
            pid: typeof r.pid === "number" ? r.pid : undefined,
            slice: (r.slice as CodeSlice) ?? "unknown",
            wayIn: r.wayIn as NativeWayIn | undefined,
            frameworks: Array.isArray(r.frameworks) ? r.frameworks : undefined,
            registeredAt: Date.now(),
            connection: "connected",
          })
          log(`ws native agent registered [context: ${ctxId} pid: ${r.pid ?? "?"} slice: ${r.slice ?? "?"}]`)
          emitEvent("native_agent_registered", { contextId: ctxId, pid: r.pid, slice: r.slice, appName: r.appName })
          drainWsOutboundQueue(ctxId)
          return
        }

        // Runtime Agent surface: the agent delegates a TCC-gated /
        // OS-level op to the bridge. Routes the macos_* action to the bridge and
        // returns {id,result} back to the agent's ws.
        if (request.type === NATIVE_DELEGATE_TYPE) {
          const id = request.id ?? crypto.randomUUID()
          const action = (request.action as Record<string, unknown> | undefined) ?? { type: "unknown" }
          const ctxId = (ws as any).__contextId
          if (!(ws as any).__native || !waitsFor("native_delegate", ({ contextId }) => contextId === ctxId)) {
            log("ws delegate refused: no command asked this connection for one")
            ws.send(JSON.stringify({ id, result: { success: false, code: "permission_denied", error: "only a runtime agent that a command asked to delegate may do so" } }))
            return
          }
          forwardDelegateToBridge(id, action, ws, ctxId)
          return
        }

        // iOS device surface: the on-device InterceptorRunner dials in
        // and registers {type:"ios", udid, token}. The manager validates the
        // per-session token, binds the socket to a RunnerChannel, and the daemon
        // tags it so subsequent frames route to handleRunnerMessage (above).
        if (request.type === IOS_REGISTER_TYPE) {
          if (!registerIosRunner(ws, request as RunnerRegistration)) ws.close(1008, "runner registration refused")
          return
        }

        if (request.type === "keepalive") {
          log("ws keepalive")
          // Ack so the extension can detect a half-open socket. After MV3 SW
          // hibernation the OS socket can wedge OPEN-but-dead: the extension's
          // outbound keepalives keep flowing while its ws.onmessage is silently
          // severed. The ack is the inbound frame the extension watches for; N
          // consecutive unacked keepalives means the read side is gone and it
          // must force a reconnect. Older extensions ignore this frame.
          //
          // This app-level ack is NOT redundant with Bun's protocol-level pings
          // (sendPings, on by default): those are RFC 6455 control frames the
          // browser's ws stack answers internally — extension JS never sees
          // them, so they can't drive half-open detection on the client side.
          //
          // Bun's ServerWebSocket.send() reports failure via return value, not
          // exceptions: -1 = enqueued with backpressure, 0 = dropped due to a
          // connection issue, 1+ = bytes sent.
          const ackSent = ws.send(JSON.stringify({ type: "keepalive_ack", timestamp: Date.now() }))
          if (ackSent === 0) log("ws keepalive_ack dropped (connection issue) — extension will detect via miss limit")
          return
        }

        if (request.type === "event") {
          // Extension-originated event stream (monitor, keepalive_ping, etc.)
          handleNativeMessage(request as any)
          return
        }

        if ((request as any).id && (request as any).result !== undefined) {
          handleNativeMessage(request as any)
          return
        }

        const id = request.id ?? crypto.randomUUID()
        // An Origin can be left out or made up, so a command also needs what only this account can read.
        if (!constantTimeTokenEquals(request.token, WS_COMMAND_TOKEN)) {
          log("ws command refused: no valid proof")
          ws.send(JSON.stringify({ id, result: { success: false, code: "permission_denied", error: "this command carries no valid proof that it comes from the interceptor command; use the installed interceptor command, which takes the proof from the daemon's lock file" } }))
          return
        }
        const late = lateMacroRequest(request)
        if (late) { ws.send(JSON.stringify({ id, result: late })); return }
        log(`ws request: ${id} ${actionLogSummary(request.action)}`)

        const actionType = (request.action as { type?: string })?.type || "unknown"
        if (actionType.startsWith("desktop_") || actionType.startsWith("macos_")) {
          const action = request.action as Record<string, unknown>
          let nativeAction: Record<string, unknown>
          try { nativeAction = macosAction(action) } catch {
            ws.send(JSON.stringify({ id, result: { success: false, code: "invalid_request", error: "invalid desktop action" } }))
            return
          }
          bridgeCall(nativeAction).then(result => { try { ws.send(JSON.stringify({ id, result })) } catch {} })
          return
        }

        if (actionType === "daemon_shutdown") {
          ws.send(JSON.stringify({ id, result: { success: false, error: "daemon shutdown is accepted only on the local IPC transport" } }))
          return
        }

        // CDP-app surface over the WebSocket transport (screenshot etc.).
        if (CDP_ACTION_TYPES.has(actionType)) {
          cdpManager.handle(request.action as { type: string; [k: string]: unknown })
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `cdp dispatch failed: ${(err as Error).message}` } })) } catch {} })
          return
        }
        if (request.contextId && request.contextId.startsWith(CDP_CONTEXT_PREFIX)) {
          cdpManager.executeVerb(request.contextId, (request.action as { type: string; [k: string]: unknown }) ?? { type: "unknown" })
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `cdp verb failed: ${(err as Error).message}` } })) } catch {} })
          return
        }

        // iOS device surface over the WebSocket transport (screenshot etc.).
        if (IOS_ACTION_TYPES.has(actionType)) {
          iosManager.handle(request.action as { type: string; [k: string]: unknown }, ws)
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `ios dispatch failed: ${(err as Error).message}` } })) } catch {} })
          return
        }
        // iOS WEB lane: tested before the broad `ios:` fallback below.
        if (IOS_WEB_ACTION_TYPES.has(actionType)) {
          iosWebManager.handle(request.action as { type: string; [k: string]: unknown }, request.contextId, ws)
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `ios web dispatch failed: ${(err as Error).message}` } })) } catch {} })
          return
        }
        // iOS device-service introspection lane: before the broad `ios:` fallback.
        if (IOS_SVC_ACTION_TYPES.has(actionType)) {
          iosServiceManager.handle(request.action as { type: string; [k: string]: unknown }, request.contextId)
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `ios svc dispatch failed: ${(err as Error).message}` } })) } catch {} })
          return
        }
        // iOS Instruments/DTX + telemetry + developer-service lanes: before the broad `ios:` fallback.
        if (IOS_DEV_ACTION_TYPES.has(actionType)) {
          iosDevManager.handle(request.action as { type: string; [k: string]: unknown }, request.contextId, ws)
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `ios dev dispatch failed: ${(err as Error).message}` } })) } catch {} })
          return
        }
        if ((IOS_VERB_TYPES.has(actionType)) || (request.contextId && request.contextId.startsWith(IOS_CONTEXT_PREFIX))) {
          iosManager.executeVerb(request.contextId ?? "", (request.action as { type: string; [k: string]: unknown }) ?? { type: "unknown" }, ws)
            .then((result) => ws.send(JSON.stringify({ id, result })))
            .catch((err) => { try { ws.send(JSON.stringify({ id, result: { success: false, error: `ios verb failed: ${(err as Error).message}` } })) } catch {} })
          return
        }

        const routed = applyDefaultContext(request.contextId, request.defaultContextId, [...extensionWsMap.keys()])
        request.contextId = routed.contextId
        const contextValidation = checkRouting(routed.contextId, routed.fromDefault)
        if (!contextValidation.ok) {
          ws.send(JSON.stringify({ id, result: { success: false, code: contextValidation.code, error: contextValidation.error } }))
          return
        }

        const timer = setTimeout(() => {
          pendingRequests.delete(id)
          timedOutRequests.add(id)
          setTimeout(() => timedOutRequests.delete(id), 60_000)
          log(`ws request timeout: ${id}`)
          ws.send(JSON.stringify({ id, result: { success: false, error: "timeout" } }))
        }, requestTimeoutForAction(actionType))

        pendingRequests.set(id, {
          resolve: (response: string) => {
            clearTimeout(timer)
            ws.send(response)
          },
          timer,
          socket: { write: () => 0, remoteAddress: "ws" } as any,
          startTime: Date.now(),
          actionType
        })

        void sendBrowserRequest(id, request.action as Record<string, unknown>, request.tabId, request.contextId)
      },
      close: handleWsClose,
    }
  })
}

/**
 * `{type:"ios"}` from an InterceptorRunner: register it, send the ack, log.
 * Shared by the main server and the runner-only listeners. True when accepted.
 */
function registerIosRunner(ws: { send: (data: string) => unknown }, r: RunnerRegistration): boolean {
  const ack = iosManager.registerRunner(ws as any, r)
  try { ws.send(JSON.stringify({ type: IOS_REGISTER_TYPE, ...ack })) } catch {}
  const how = r.launchedBy === "device" ? ` launchedBy: device` : ""
  const via = typeof r.url === "string" && r.url ? ` url: ${r.url}` : ""
  if (ack.ok) log(`ws ios runner registered [context: ${ack.contextId}${how}${via}]`)
  else log(`ws ios runner registration rejected: ${ack.error}`)
  return ack.ok
}

/** WebSocket close, shared by the main server and the runner-only listeners. */
function handleWsClose(ws: object, code: number, reason: string): void {
  // A 1009 here means a client message exceeded maxPayloadLength and
  // Bun killed the connection — log it so the failure is diagnosable
  // from the daemon log instead of surfacing only as a CLI timeout.
  if (code !== 1000 && code !== 1001) {
    log(`ws client closed: code ${code}${reason ? ` reason ${reason}` : ""}`)
  }
  // iOS InterceptorRunner socket closed → drop its channel + context.
  if (iosManager.isRunnerSocket(ws as any)) {
    iosManager.handleRunnerClose(ws as any)
  }
  const ctxId = (ws as any).__contextId
  if (ctxId && extensionWsMap.get(ctxId) === ws) {
    extensionWsMap.delete(ctxId)
  }
  if (ctxId && nativeAgentMeta.has(ctxId)) {
    nativeAgentMeta.delete(ctxId)
    emitEvent("native_agent_disconnected", { contextId: ctxId })
  }
  log(`ws client disconnected [context: ${ctxId ?? "unknown"}]`)
}

function gracefulShutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  log(`${signal} received, draining ${pendingRequests.size} pending requests`)
  for (const [id, req] of pendingRequests) {
    clearTimeout(req.timer)
    socketWriteFramed(req.socket, JSON.stringify({ id, result: { success: false, error: "daemon shutting down" } }))
  }
  pendingRequests.clear()
  try { cdpManager.shutdown() } catch {} // close outbound CDP sockets + disable Fetch/Network on targets
  try { iosManager.shutdown() } catch {} // close WDA sessions + kill tunnel/forward/runner processes
  if (socketServer) {
    socketServer.stop(true)
    socketServer = null
  }
  if (wsServer) wsServer.stop(true)
  cleanupOwnedRuntimeFiles(lifecycleDeps(), ownsRuntimeFiles)
  log("shutdown complete")
  process.exit(0)
}

process.on("exit", (code) => {
  log(`exiting with code ${code}`)
  cleanupOwnedRuntimeFiles(lifecycleDeps(), ownsRuntimeFiles)
})
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"))
process.on("SIGINT", () => gracefulShutdown("SIGINT"))
process.on("SIGHUP", () => gracefulShutdown("SIGHUP"))
process.on("uncaughtException", (err) => {
  log(`uncaught exception: ${err.message}\n${err.stack}`)
})
process.on("unhandledRejection", (reason) => {
  log(`unhandled rejection: ${reason}`)
})

// Issue #216 — idle-spin watchdog (see daemon/spin-watchdog.ts for the
// rationale and the limit: it cannot see a blocked main thread). "Idle" means
// nothing is connected and nothing is in flight; the bridge is our own outbound
// link, not a client, so it does not count.
function daemonIsIdle(): boolean {
  return socketBuffers.size === 0
    && extensionWsMap.size === 0
    && !nativeRelaySocket
    && pendingRequests.size === 0
    && bridgePending.size === 0
    && cdpManager.contextIds().length === 0
    && iosManager.contextIds().length === 0
}
let spinState: SpinWatchdogState = { busyIdleTicks: 0 }
let spinCpu = process.cpuUsage()
let spinWall = Date.now()
let spinSampleAttempted = false
function spinWatchdogTick(): void {
  if (process.env.INTERCEPTOR_SPIN_WATCHDOG === "off") return
  const now = Date.now()
  const wallMs = now - spinWall
  const cpu = process.cpuUsage(spinCpu)
  const step = spinWatchdogStep(spinState, { cpuMicros: cpu.user + cpu.system, wallMs, idle: daemonIsIdle() })
  spinCpu = process.cpuUsage()
  spinWall = now
  spinState = step.state
  if (step.verdict === "ok") return
  const pct = Math.round(step.busyFraction * 100)
  const rssMb = Math.round(process.memoryUsage().rss / 1048576)
  log(`spin watchdog: ${pct}% CPU over the last ${Math.round(wallMs / 1000)}s with no clients or in-flight requests (tick ${step.state.busyIdleTicks}/${SPIN_EXIT_TICKS}, rss ${rssMb} MiB) — issue #216`)
  emitEvent("daemon_spin_detected", { busyFraction: step.busyFraction, ticks: step.state.busyIdleTicks, rssMb })
  if (!spinSampleAttempted) {
    spinSampleAttempted = true
    void captureSpinSample().then(result => {
      log(`spin watchdog sample: ${JSON.stringify(result)}`)
      emitEvent("daemon_spin_sample", result)
    })
  }
  if (step.verdict !== "exit") return
  log("spin watchdog: exiting so the next CLI call respawns a fresh daemon (INTERCEPTOR_SPIN_WATCHDOG=off disables this)")
  emitEvent("daemon_spin_exit", { busyFraction: step.busyFraction, ticks: step.state.busyIdleTicks, rssMb })
  // gracefulShutdown ends in process.exit(0); if whatever is spinning keeps it
  // from getting there, force the exit.
  setTimeout(() => process.exit(21), 2000)
  gracefulShutdown("spin watchdog")
}

// Global keepalive — prevent Bun from exiting when stdin closes.
// Bun compiled binaries exit when the event loop is empty.
// An infinite async loop guarantees the process stays alive.
async function keepAliveForever() {
  while (true) {
    await Bun.sleep(10_000)
    try { healRuntimeFiles("keepalive tick") } catch (err) { log(`keepalive heal failed: ${err instanceof Error ? err.message : String(err)}`) }
    try { spinWatchdogTick() } catch (err) { log(`spin watchdog failed: ${err instanceof Error ? err.message : String(err)}`) }
  }
}
keepAliveForever()

log("daemon ready, waiting for native messages")
