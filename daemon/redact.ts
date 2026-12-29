/**
 * daemon/redact.ts — log-line redaction for the daemon (issue #244).
 *
 * The daemon logs the start of every request, forwarded message and answer.
 * What a caller typed must never reach those lines, whether or not it is known
 * to be a credential, so they show the fields named here and nothing else.
 * Kept in its own module so the rule is unit-testable without importing the
 * daemon entry.
 */

import { maskUrl } from "../shared/mask"

const HIDDEN = "<redacted>"
/** Hidden whatever they hold: a passcode can be a number, and a list of keys shows how many there are. */
const VALUE_FIELDS = ["value", "text", "inputText", "password", "pw", "passcode", "token", "secretLease", "bindingToken", "vaultToken", "keys"]
/** The only fields whose text is shown. A new field is hidden until it is named here. */
const SHOWN_FIELDS = ["type", "sub", "op", "kind", "phase", "id", "requestId", "sid", "sessionId", "runId", "taskId", "ref", "role", "name", "context", "contextId", "group", "bundleId", "udid", "on", "button", "direction", "method"]

/** What a ref and a subcommand look like. Where one was forgotten, the text itself stands in its place. */
const SHAPES: Record<string, RegExp> = { ref: /^e\d+(?:_\d+)?$/, sub: /^[a-z][a-z_-]*$/ }

export function isSecretBearing(action: unknown): boolean {
  if (!action || typeof action !== "object" || Array.isArray(action)) return false
  const a = action as Record<string, unknown>
  if ((a.type === 'macos_authdialog' || a.type === 'desktop_authdialog') && a.sub === 'fill') return true
  if (a.type === "macos_secret" || a.type === "macos_secrets" || a.type === "desktop_secret" || a.type === "browser_creds" || a.type === "ios_login") return true
  if (typeof a.type === "string" && /^passkey(_|$)/.test(a.type)) return true
  if (typeof a.secret === "string") return true
  if(a.secretLease!==undefined||a.secretBindingName!==undefined||a.bindingToken!==undefined)return true
  // issue #248: a browser saved-login fill; the delivered value rides text/inputText.
  if (a.browserLogin && typeof a.browserLogin === "object") return true
  if (a.sensitive === true) return true
  return false
}

/** An address without its query; anything else in its place is text like any other. */
function address(url: string): string {
  return /^[a-z][\w+.-]*:\/\//i.test(url) && URL.canParse(url) ? maskUrl(url.split(/[?#]/)[0]) : HIDDEN
}

/**
 * A copy of an action or of the message around it that is safe to log. Names count only on those two (`ours`):
 * further down a name can be the caller's own, as in `override … name=<text>` or `--env id=<text>`.
 */
export function redactAction(value: unknown, key = "action", ours = true): unknown {
  if (value === undefined) return value
  if (VALUE_FIELDS.includes(key)) return HIDDEN
  if (typeof value === "string") return ours && SHOWN_FIELDS.includes(key) && (SHAPES[key]?.test(value) ?? true) ? value : key === "url" ? address(value) : HIDDEN
  if (value === null || typeof value !== "object") return value
  const inner = ours && (key === "action" || key === "actions")
  if (Array.isArray(value)) return value.map(v => redactAction(v, key, inner))
  // Nothing to type: what was given as the field may be the text, as in `type <password>` or `type user:<password>`.
  const it = value as Record<string, unknown>, noText = ours && (it.text === "" || it.inputText === "")
  return Object.fromEntries(Object.entries(it).map(([k, v]) => [k, noText && ["index", "role", "name"].includes(k) ? HIDDEN : redactAction(v, k, inner)]))
}

/** One part of a key press: a key that has a name or a modifier. A character is what somebody types. */
export function keyForLog(key: unknown): string {
  return typeof key === "string" && /^(?:enter|tab|escape|backspace|delete|home|end|page(?:up|down)|arrow(?:up|down|left|right)|f\d{1,2}|shift|control|ctrl|alt|option|meta|command|cmd)$/i.test(key) ? key : HIDDEN
}

export function actionLogSummary(action: unknown): string {
  if (action && typeof action === "object" && !Array.isArray(action) && (action as { type?: string }).type === "daemon_shutdown") {
    const value = action as { type: string; protocolVersion?: unknown; reason?: unknown }
    return JSON.stringify({ type: value.type, protocolVersion: value.protocolVersion, reason: value.reason, token: "<redacted>" })
  }
  // A macro's messages carry what the person typed, in words: "Type Blue Bottle in Merchant".
  const it = action as Record<string, unknown> | undefined
  if (it?.type === "macos_macro") return JSON.stringify({ type: it.type, sub: it.sub, id: it.id, kind: it.kind, phase: it.phase })
  if (it?.type === "macro") return JSON.stringify({ type: it.type, op: it.op, runId: it.runId, step: it.step, total: it.total })
  return JSON.stringify(redactAction(action)).slice(0, 100)
}

/** Inbound native-messaging frames: responses and events. Only the shape is logged when a value could be inside. */
export function inboundLogSummary(msg: unknown): string {
  const it = msg as Record<string, unknown> | undefined
  // One event of a monitor session: what it holds is in the session's own file.
  if (it?.type === "event" && typeof it.sid === "string") return JSON.stringify({ type: it.type, event: it.event, sid: it.sid, s: it.s })
  // The token is what lets the extension ask for a signature.
  if (it?.type === "event" && it.event === "passkey_request") return JSON.stringify({ type: it.type, event: it.event, kind: it.kind, requestId: it.requestId })
  return JSON.stringify(redactAction(msg)).slice(0, 200)
}

/** Outbound frames (daemon → extension / relay / runtime agent), same rule. */
export function outboundLogSummary(msg: unknown): string {
  return JSON.stringify(redactAction(msg)).slice(0, 200)
}
