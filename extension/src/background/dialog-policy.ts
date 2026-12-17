import { CH } from "../page-channel"

/**
 * `act --dialog accept|dismiss`: answer the confirm(), prompt() or alert() one
 * action triggers, and report what was asked.
 *
 * Chrome answers these itself in a tab that is not the front tab of the last
 * used window: confirm() is false, prompt() is null, alert() returns at once
 * (measured 2026-11-25, Brave 158). A "Delete?" guard was cancelled for the
 * agent with no trace. Nothing here runs unless the flag is passed, and what it
 * installs is removed when the action's result is collected.
 */
export type DialogRecord = { kind: "confirm" | "prompt" | "alert"; message: string; answer: boolean | string | null }

// If the collecting call never comes (the CLI died), the page gets its own dialogs back.
const ARM_TTL_MS = 30_000
const MAX_RECORDS = 20

/** Runs in the page's own world. Self-contained: it is serialized into the page. */
export function armDialogsInPage(policy: "accept" | "dismiss", text: string | null, eventName: string, offEventName: string, ttlMs: number): boolean {
  // One arming per document: an earlier one, and its relay, go first.
  document.dispatchEvent(new Event(offEventName))
  const original = { confirm: window.confirm, prompt: window.prompt, alert: window.alert }
  // A page can cache a handler or freeze the property before collection.
  let restored = false
  const expires = Date.now() + ttlMs
  const report = (kind: string, message: unknown, answer: boolean | string | null) => {
    try {
      const detail = JSON.stringify({ kind, message: String(message ?? "").slice(0, 500), answer })
      document.dispatchEvent(new CustomEvent(eventName, { detail }))
    } catch {}
  }
  const confirm = function (message?: unknown) {
    if (restored || Date.now() >= expires) return Reflect.apply(original.confirm, window, arguments)
    const answer = policy === "accept"
    report("confirm", message, answer)
    return answer
  } as typeof window.confirm
  const prompt = function (message?: unknown, fallback?: unknown) {
    if (restored || Date.now() >= expires) return Reflect.apply(original.prompt, window, arguments)
    const answer = policy === "accept" ? (text ?? (fallback === undefined || fallback === null ? "" : String(fallback))) : null
    report("prompt", message, answer)
    return answer
  } as typeof window.prompt
  const alert = function (message?: unknown) {
    if (restored || Date.now() >= expires) return Reflect.apply(original.alert, window, arguments)
    report("alert", message, null)
  } as typeof window.alert
  const answers = { confirm, prompt, alert }
  const names = ["confirm", "prompt", "alert"] as const
  const restore = () => {
    if (restored) return
    restored = true
    for (const name of names) {
      try { if (window[name] === answers[name]) Reflect.set(window, name, original[name]) } catch {}
    }
    document.removeEventListener(offEventName, restore)
    window.removeEventListener("pagehide", restore)
  }
  document.addEventListener(offEventName, restore)
  window.addEventListener("pagehide", restore)
  setTimeout(() => { if (!restored) document.dispatchEvent(new Event(offEventName)) }, ttlMs)
  try {
    for (const name of names) {
      if (!Reflect.set(window, name, answers[name]) || window[name] !== answers[name]) throw new Error("cannot override " + name)
    }
  } catch (err) {
    restore()
    throw err
  }
  return true
}

/** Runs in the extension's isolated world: passes each report on, since the page's world cannot reach the extension. */
export function relayDialogsInPage(eventName: string, offEventName: string): boolean {
  const onDialog = (event: Event) => {
    try { void chrome.runtime.sendMessage({ type: "interceptor_dialog", record: (event as CustomEvent).detail }) } catch {}
  }
  const off = () => {
    document.removeEventListener(eventName, onDialog)
    document.removeEventListener(offEventName, off)
  }
  document.addEventListener(eventName, onDialog)
  document.addEventListener(offEventName, off)
  return true
}

/** Runs in the page's own world: takes the arming, and its relay, back out. */
export function disarmDialogsInPage(offEventName: string): boolean {
  document.dispatchEvent(new Event(offEventName))
  return true
}

export function createDialogLog() {
  const byTab = new Map<number, DialogRecord[]>()
  return {
    add(tabId: number, raw: unknown): void {
      let record: Partial<DialogRecord> | null = null
      try { record = typeof raw === "string" ? JSON.parse(raw) : null } catch {}
      if (!record || (record.kind !== "confirm" && record.kind !== "prompt" && record.kind !== "alert")) return
      const list = byTab.get(tabId) ?? []
      if (list.length >= MAX_RECORDS) return
      const answer = typeof record.answer === "boolean" || typeof record.answer === "string" ? record.answer : null
      list.push({ kind: record.kind, message: String(record.message ?? "").slice(0, 500), answer })
      byTab.set(tabId, list)
    },
    take(tabId: number): DialogRecord[] {
      const list = byTab.get(tabId) ?? []
      byTab.delete(tabId)
      return list
    },
    clear(tabId: number): void { byTab.delete(tabId) },
  }
}

const log = createDialogLog()
const armed = new Map<number, { frameId: number; target: chrome.scripting.InjectionTarget; expires: number }>()

export function registerDialogRelay(): void {
  chrome.runtime.onMessage.addListener((message: { type?: string; record?: unknown } | undefined, sender) => {
    if (message?.type !== "interceptor_dialog" || typeof sender.tab?.id !== "number") return undefined
    if (armed.get(sender.tab.id)?.frameId !== sender.frameId) return undefined
    log.add(sender.tab.id, message.record)
    return undefined
  })
  chrome.tabs.onRemoved.addListener((tabId) => { log.clear(tabId); armed.delete(tabId) })
}

type ActionResult = { success: boolean; error?: string; data?: unknown }

export async function handleDialogActions(action: { type: string; [key: string]: unknown }, tabId: number): Promise<ActionResult> {
  const scripting = (chrome as unknown as { scripting?: typeof chrome.scripting }).scripting
  if (typeof scripting?.executeScript !== "function") return { success: false, error: "this browser cannot answer page dialogs" }
  const frameId = action.frameId === undefined ? 0 : Number(action.frameId)
  if (!Number.isSafeInteger(frameId) || frameId < 0) return { success: false, error: "invalid dialog frame" }
  const active = armed.get(tabId)
  const disarm = async (target: chrome.scripting.InjectionTarget) => {
    const [result] = await scripting.executeScript({ target, world: "MAIN" as chrome.scripting.ExecutionWorld, func: disarmDialogsInPage, args: [CH.dialogOff] })
    if (result?.result !== true) throw new Error("could not confirm dialog cleanup")
  }
  if (action.type === "dialog_arm") {
    const policy = action.policy === "accept" || action.policy === "dismiss" ? action.policy : null
    if (!policy) return { success: false, error: "dialog_arm needs policy accept or dismiss" }
    const text = typeof action.text === "string" ? action.text : null
    if (active && active.expires > Date.now()) return { success: false, error: "another dialog action is active on this tab" }
    const target: chrome.scripting.InjectionTarget = { tabId }
    armed.set(tabId, { frameId, target, expires: Date.now() + ARM_TTL_MS })
    let attempted = false
    try {
      if (frameId !== 0) {
        const [top, child] = await Promise.all([0, frameId].map(id => chrome.webNavigation.getFrame({ tabId, frameId: id })))
        if (!top || !child?.documentId || new URL(top.url).origin === "null" || new URL(top.url).origin !== new URL(child.url).origin) {
          throw new Error("dialog answers require a verified same-origin frame")
        }
        // Bind the check to this document even if the frame navigates before injection.
        target.documentIds = [child.documentId]
      }
      log.clear(tabId)
      // The page-world arming clears any earlier one first, so the relay goes in after it.
      attempted = true
      const [page] = await scripting.executeScript({ target, world: "MAIN" as chrome.scripting.ExecutionWorld, func: armDialogsInPage, args: [policy, text, CH.dialog, CH.dialogOff, ARM_TTL_MS] })
      if (page?.result !== true) throw new Error("could not confirm dialog setup")
      const [relay] = await scripting.executeScript({ target, func: relayDialogsInPage, args: [CH.dialog, CH.dialogOff] })
      if (relay?.result !== true) throw new Error("could not confirm dialog relay")
      return { success: true, data: { armed: policy } }
    } catch (err) {
      let error = (err as Error).message || String(err)
      if (attempted) {
        try { await disarm(target) } catch { error += ". Dialog cleanup unverified until the 30 s timeout" }
      }
      armed.delete(tabId)
      log.clear(tabId)
      return { success: false, error }
    }
  }
  if (!active || active.frameId !== frameId) return { success: false, error: "no matching dialog action to collect" }
  try {
    await disarm(active.target)
    if (active.expires <= Date.now()) throw new Error("dialog policy expired")
    return { success: true, data: { dialogs: log.take(tabId) } }
  } catch (err) {
    return { success: false, error: (err as Error).message || String(err) }
  } finally {
    armed.delete(tabId)
    log.clear(tabId)
  }
}
