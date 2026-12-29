import { sendToHost } from "../transport"
import { tabVisibilityState } from "./screenshot"

type ActionResult = { success: boolean; error?: string; data?: unknown; tabId?: number }
type Kind = "create" | "get"
type Reply = { responseJson?: string; error?: { name: string; message: string } }

// This side is a relay: Chrome's request goes to the daemon as JSON and the
// daemon's answer goes back. No key ever reaches the extension.
//
// The attachment covers the whole profile, and Chrome holds it, not this
// worker. The daemon ends it as soon as a request is answered and owns the time
// limit; the alarm is for a daemon that went away in between.
const ARMED_KEY = "passkeyArmed"
const RELEASE_ALARM = "passkeyRelease"

type Armed = { token: string; until: number }

const proxy = (): typeof chrome.webAuthenticationProxy | undefined => chrome.webAuthenticationProxy

async function armedNow(): Promise<Armed | undefined> {
  const armed = (await chrome.storage.session.get(ARMED_KEY))[ARMED_KEY] as Armed | undefined
  return armed && armed.until > Date.now() ? armed : undefined
}

async function release(): Promise<void> {
  await chrome.storage.session.remove(ARMED_KEY)
  await chrome.alarms.clear(RELEASE_ALARM)
  // Rejects when nothing is attached, which is what is wanted.
  await proxy()?.detach().catch(() => undefined)
}

async function attach(token: string, ms: number): Promise<string | undefined> {
  await release()
  const until = Date.now() + ms
  await chrome.storage.session.set({ [ARMED_KEY]: { token, until } })
  await chrome.alarms.create(RELEASE_ALARM, { when: until })
  const error = await proxy()!.attach()
  if (error) await release()
  return error || undefined
}

async function complete(kind: Kind, requestId: number, reply: Reply): Promise<void> {
  if (kind === "create") await proxy()!.completeCreateRequest({ requestId, ...reply })
  else await proxy()!.completeGetRequest({ requestId, ...reply })
}

async function relay(kind: Kind, request: { requestId: number; requestDetailsJson: string }): Promise<void> {
  const armed = await armedNow()
  const sent = armed && sendToHost({ type: "event", event: "passkey_request", token: armed.token, kind, requestId: request.requestId, details: request.requestDetailsJson }, undefined, true)
  if (sent && sent !== "failed") return
  await complete(kind, request.requestId, { error: { name: "NotAllowedError", message: "Interceptor is not waiting for a passkey" } }).catch(() => undefined)
  await release()
}

/** Chrome refuses to create a passkey in a tab that is not showing. The window itself may stay in the background, but not wholly covered. */
async function notShowing(tabId: number): Promise<string | undefined> {
  const tab = await chrome.tabs.get(tabId)
  if (tab.active && (await chrome.windows.get(tab.windowId)).state !== "minimized") {
    if (await tabVisibilityState(tabId) !== "hidden") return undefined
    return "Chrome refuses to create a passkey in a window that other windows cover completely. A part of it has to be visible on the screen"
  }
  return `Chrome refuses to create a passkey in a tab that is not showing. Give it its own background window first: interceptor window new --tab ${tabId}`
}

export function registerPasskeyListeners(): void {
  const api = proxy()
  if (!api) return
  api.onCreateRequest.addListener((request) => { void relay("create", request) })
  api.onGetRequest.addListener((request) => { void relay("get", request) })
  api.onIsUvpaaRequest.addListener((request) => { void api.completeIsUvpaaRequest({ requestId: request.requestId, isUvpaa: true }) })
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === RELEASE_ALARM) void release() })
  // A worker that starts because of a request must keep the attachment it is answering for.
  void armedNow().then((armed) => { if (!armed) return release() })
}

export async function handlePasskeyActions(action: { type: string; [key: string]: unknown }, tabId: number): Promise<ActionResult> {
  if (!proxy()) return { success: false, error: "passkeys need a Chromium browser with the current Interceptor extension; Safari has no way for an extension to answer passkey requests" }
  try {
    switch (action.type) {
      case "passkey_check": {
        const error = action.create === true ? await notShowing(tabId) : undefined
        return error ? { success: false, error } : { success: true }
      }
      case "passkey_attach": {
        const error = await attach(action.token as string, action.ms as number)
        return error ? { success: false, error: `the browser would not hand over passkey requests: ${error}` } : { success: true }
      }
      case "passkey_reply":
        try { await complete(action.kind as Kind, action.requestId as number, action.reply as Reply) }
        finally { if (action.done === true) await release() }
        return { success: true }
      case "passkey_detach":
        await release()
        return { success: true }
    }
  } catch (err) {
    return { success: false, error: `passkey: ${(err as Error).message}` }
  }
  return { success: false, error: `unknown passkey action: ${action.type}` }
}
