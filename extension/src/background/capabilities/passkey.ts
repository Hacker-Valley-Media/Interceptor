import { debuggerAttached } from "../cdp"
import { ensureDebuggerSession, fetchInterceptionEnabled, networkCaptureConfigs } from "../network-capture"

type ActionResult = { success: boolean; error?: string; data?: unknown; tabId?: number }
type Armed = { authenticatorId: string; signIn: boolean; attachedHere: boolean; timer: ReturnType<typeof setTimeout> }

// While a tab is armed, Chrome sends its WebAuthn requests to the virtual
// authenticator, so the person's own Touch ID passkeys do not answer there.
// Keep that short: a sign-in disarms itself, and everything ends at the limit.
const ARMED_LIMIT_MS = 5 * 60_000
const armed = new Map<number, Armed>()

const send = (tabId: number, method: string, params?: Record<string, unknown>) =>
  chrome.debugger.sendCommand({ tabId }, method, params) as Promise<Record<string, unknown> | undefined>

async function release(tabId: number, attachedHere: boolean): Promise<void> {
  try { await send(tabId, "WebAuthn.disable") } catch {}
  if (!attachedHere || networkCaptureConfigs.get(tabId)?.enabled || fetchInterceptionEnabled.has(tabId)) return
  try { await chrome.debugger.detach({ tabId }) } catch {}
  debuggerAttached.delete(tabId)
}

async function disarm(tabId: number): Promise<boolean> {
  const entry = armed.get(tabId)
  if (!entry) return false
  armed.delete(tabId)
  clearTimeout(entry.timer)
  await release(tabId, entry.attachedHere)
  return true
}

async function arm(tabId: number, credential?: Record<string, unknown>): Promise<void> {
  await disarm(tabId)
  const attachedHere = !debuggerAttached.has(tabId)
  await ensureDebuggerSession(tabId)
  try {
    await send(tabId, "WebAuthn.enable")
    const created = await send(tabId, "WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    } })
    const authenticatorId = String(created?.authenticatorId)
    if (credential) await send(tabId, "WebAuthn.addCredential", { authenticatorId, credential })
    armed.set(tabId, { authenticatorId, signIn: !!credential, attachedHere, timer: setTimeout(() => { void disarm(tabId) }, ARMED_LIMIT_MS) })
  } catch (err) {
    await release(tabId, attachedHere)
    throw err
  }
}

/** Chrome refuses WebAuthn in a tab that is not showing. The window itself may stay in the background. */
async function notShowing(tabId: number): Promise<string | undefined> {
  const tab = await chrome.tabs.get(tabId)
  if (tab.active && (await chrome.windows.get(tab.windowId)).state !== "minimized") return undefined
  return `Chrome refuses passkeys in a tab that is not showing. Give it its own background window first: interceptor window new --tab ${tabId}`
}

export function registerPasskeyListeners(): void {
  chrome.debugger.onEvent.addListener((source, method) => {
    if (method === "WebAuthn.credentialAsserted" && source.tabId && armed.get(source.tabId)?.signIn) void disarm(source.tabId)
  })
  chrome.debugger.onDetach.addListener((source) => {
    const entry = source.tabId ? armed.get(source.tabId) : undefined
    if (entry) { clearTimeout(entry.timer); armed.delete(source.tabId!) }
  })
}

export async function handlePasskeyActions(action: { type: string; [key: string]: unknown }, tabId: number): Promise<ActionResult> {
  if (typeof chrome.debugger === "undefined") return { success: false, error: "passkeys need a Chromium browser; Safari has no virtual authenticator for extensions" }
  try {
    switch (action.type) {
      case "passkey_check":
      case "passkey_arm": {
        const error = await notShowing(tabId)
        if (error) return { success: false, error }
        if (action.type === "passkey_check") return { success: true }
        await arm(tabId, action.credential as Record<string, unknown> | undefined)
        return { success: true, data: { armed: true } }
      }
      case "passkey_export": {
        const entry = armed.get(tabId)
        if (!entry || entry.signIn) return { success: false, error: "this tab is not enrolling a passkey; run 'interceptor passkey enroll <name>' first" }
        return { success: true, data: { credentials: (await send(tabId, "WebAuthn.getCredentials", { authenticatorId: entry.authenticatorId }))?.credentials ?? [] } }
      }
      case "passkey_disarm":
        return { success: true, data: { disarmed: await disarm(tabId) } }
    }
  } catch (err) {
    return { success: false, error: `passkey: ${(err as Error).message}` }
  }
  return { success: false, error: `unknown passkey action: ${action.type}` }
}
