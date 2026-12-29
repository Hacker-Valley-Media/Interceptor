import { APP_CONTEXT_PREFIX, CDP_CONTEXT_PREFIX } from "../shared/cdp-app"
import { IOS_CONTEXT_PREFIX } from "../shared/ios-device"
import { NATIVE_CONTEXT_PREFIX } from "../shared/native-agent"

export type OutboundTransport = "relay" | "ws" | "native" | "queue"
export type ContextRoutingValidation =
  | { ok: true }
  | { ok: false; error: string; code: "target_gone" | "target_ambiguous" }

export function isControlMessage(msg: unknown): boolean {
  const candidate = msg as { type?: unknown }
  return candidate?.type === "ping" || candidate?.type === "pong"
}

/** Keepalive ping arriving over a registered native relay socket. Answered
 *  directly on the originating socket so liveness never depends on the
 *  relay-slot routing state. */
export function isRelayPing(msg: unknown): boolean {
  return (msg as { type?: unknown } | null)?.type === "ping"
}

/** Identity-checked relay-slot release: only the CURRENT relay's close frees
 *  the slot. A superseded relay's lingering process closing later must not
 *  unregister the live relay — that clobber turned any transient reconnect
 *  into a permanent pong-timeout loop. */
export function relaySlotAfterClose<S>(current: S | null, closing: S): { slot: S | null; released: boolean } {
  if (current === closing) return { slot: null, released: true }
  return { slot: current, released: false }
}

export function chooseOutboundTransport(
  msg: unknown,
  state: {
    nativeRelayAvailable: boolean
    extensionWsAvailable: boolean
    stdinAlive: boolean
    standalone: boolean
  }
): OutboundTransport {
  if (isControlMessage(msg)) {
    if (state.nativeRelayAvailable) return "relay"
    if (!state.standalone && state.stdinAlive) return "native"
    return "queue"
  }

  if (state.extensionWsAvailable) return "ws"
  if (state.nativeRelayAvailable) return "relay"
  if (!state.standalone && state.stdinAlive) return "native"
  return "queue"
}

/**
 * The person's saved default context (sent by the CLI as
 * `defaultContextId`) applies only when the call named no context and more
 * than one extension context is connected, or the only one is the one it
 * names. Any other single context keeps routing to it, whatever the default says.
 */
export function applyDefaultContext(contextId: string | undefined, defaultContextId: string | undefined, connectedContexts: string[]): { contextId: string | undefined; fromDefault: boolean } {
  if (contextId || !defaultContextId || connectedContexts.length <= 1 && connectedContexts[0] !== defaultContextId) return { contextId, fromDefault: false }
  return { contextId: defaultContextId, fromDefault: true }
}

/** Contexts that are not browser profiles; a browser context may still have a colon in its name. */
const NOT_A_PROFILE = [APP_CONTEXT_PREFIX, CDP_CONTEXT_PREFIX, IOS_CONTEXT_PREFIX, NATIVE_CONTEXT_PREFIX]

/**
 * The id as one shell word. On Windows the shell may be PowerShell, cmd or Git
 * Bash: double quotes read the same in all three unless the id holds one of
 * `"$` and backtick, and then PowerShell's single quotes (a quote doubled) are used.
 */
export function shellWord(value: string, platform: string = process.platform): string {
  if (/^[\w.@+-]+$/.test(value)) return value
  if (platform !== "win32") return `'${value.replace(/'/g, "'\\''")}'`
  return /["$`]/.test(value) ? `'${value.replace(/'/g, "''")}'` : `"${value}"`
}

/**
 * A browser context drops when its profile closes (the profile's last window
 * went); `contexts open` brings it back. Not for app:/cdp:/ios:/runtime:
 * contexts or Safari, which are not Chromium profiles.
 */
export function reopenHint(contextId: string, platform: string = process.platform): string {
  if (contextId === "safari" || NOT_A_PROFILE.some((prefix) => contextId.startsWith(prefix))) return ""
  // An id that starts with "--" would read as a flag: it goes in the environment instead.
  if (contextId.startsWith("--")) {
    const command = platform === "win32"
      ? `$env:INTERCEPTOR_CONTEXT='${contextId.replace(/'/g, "''")}'; interceptor contexts open` // PowerShell: a bare --work would parse as an operator
      : `INTERCEPTOR_CONTEXT=${shellWord(contextId, platform)} interceptor contexts open`
    return `; if its browser profile closed, reopen it: ${command}`
  }
  return `; if its browser profile closed, reopen it: interceptor contexts open ${shellWord(contextId, platform)}`
}

export function validateContextRouting(input: {
  contextId?: string
  /** The contextId came from the saved default (applyDefaultContext). */
  fromDefault?: boolean
  connectedContexts: string[]
  nativeRelayAvailable: boolean
  /** CDP-app contexts. Verbs for these are routed before this check,
   *  but they participate in disambiguation messages so the operator is told to
   *  use --context when only a CDP context exists. */
  cdpContexts?: string[]
  /** iOS device contexts (ios:<udid>). Like cdpContexts, verbs for these are
   *  routed before this check; they participate in disambiguation so the operator
   *  is told to use --context when only an iOS context exists. */
  iosContexts?: string[]
  /** Connected contexts that are used only when they are named: they could not prove that they run our extension, and
   *  this computer knows browsers that did. */
  onlyByName?: string[]
}): ContextRoutingValidation {
  const { contextId, connectedContexts, nativeRelayAvailable } = input
  const cdpContexts = input.cdpContexts ?? []
  const iosContexts = input.iosContexts ?? []
  const auxContexts = [...cdpContexts, ...iosContexts]

  if (contextId && input.fromDefault) {
    if (connectedContexts.includes(contextId)) return { ok: true }
    return { ok: false, code: "target_gone", error: `your saved default context '${contextId}' is not connected (connected: ${[...connectedContexts, ...auxContexts].join(", ")}); pass --context <id>, or change the default: interceptor contexts default <name>${reopenHint(contextId)}` }
  }

  if (contextId) {
    if (connectedContexts.includes(contextId)) return { ok: true }
    if (auxContexts.includes(contextId)) return { ok: true }
    const all = [...connectedContexts, ...auxContexts]
    const hint = all.length > 0
      ? ` (connected: ${all.join(", ")})`
      : " (no contexts connected)"
    return { ok: false, code: "target_gone", error: `context '${contextId}' not found${hint}${reopenHint(contextId)}` }
  }

  if (connectedContexts.length === 1) {
    const [only] = connectedContexts
    if (!input.onlyByName?.includes(only)) return { ok: true }
    return { ok: false, code: "target_ambiguous", error: `the only connected browser, '${only}', could not prove that it runs Interceptor's extension, so nothing was sent; if it is yours, name it with --context, or update its extension (interceptor diagnose says how)` }
  }
  if (connectedContexts.length === 0 && nativeRelayAvailable) return { ok: true }
  if (connectedContexts.length === 0) {
    if (auxContexts.length > 0) {
      const label = cdpContexts.length && iosContexts.length ? "CDP/iOS"
        : iosContexts.length ? "iOS device" : "CDP app"
      return { ok: false, code: "target_ambiguous", error: `no extensions connected; a ${label} context exists — use --context ${auxContexts.length === 1 ? auxContexts[0] : "<id>"} (${auxContexts.join(", ")})` }
    }
    return { ok: false, code: "target_gone", error: "no extensions connected; if a browser profile closed, reopen it: interceptor contexts open" }
  }

  return {
    ok: false,
    code: "target_ambiguous",
    error: `multiple extensions connected, use --context <id> or set INTERCEPTOR_CONTEXT=<id> (connected: ${[...connectedContexts, ...auxContexts].join(", ")}); the person can save a default once: interceptor contexts default <name>`,
  }
}

/** The daemon's default cut for one CLI response string. */
export const MAX_RESPONSE_CHARS = 50_000
/** Eval answers up to the documented `--full` size. */
export const EVAL_RESPONSE_CHARS = 200_000

/**
 * The cut never undercuts what the request asked for.
 * `evaluate` gets 200K; an action whose `maxChars` is above the default gets
 * that, plus room for the extension's own marker; everything else keeps 50K,
 * so plain `text` and `html` output do not grow.
 */
export function responseCapFor(action: unknown): number {
  const a = action as { type?: unknown; maxChars?: unknown } | null | undefined
  if (a?.type === "evaluate") return EVAL_RESPONSE_CHARS
  if (typeof a?.maxChars === "number" && a.maxChars > MAX_RESPONSE_CHARS) return a.maxChars + 2_000
  return MAX_RESPONSE_CHARS
}

/** Cut an over-long string result and say so, in the text and in `truncated`. */
export function truncateResponse(payload: string, cap = MAX_RESPONSE_CHARS): string {
  if (payload.length <= cap) return payload
  try {
    const parsed = JSON.parse(payload)
    const data = parsed.result?.data
    if (typeof data === "string" && data.length > cap) {
      parsed.result.data = `${data.slice(0, cap)}\n... (truncated: showed ${cap} of ${data.length} chars)`
      parsed.result.truncated = { shown: cap, total: data.length }
      return JSON.stringify(parsed)
    }
  } catch {}
  return payload
}
