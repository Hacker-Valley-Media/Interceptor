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

/**
 * Runs in the page's own world. Self-contained: it is serialized into the page.
 *
 * `expiresAt`, here and in the two below: when the arming this belongs to ends, by the clock of the world it runs in.
 * A busy page can run a script long after it was sent, and by then a newer action may have armed the same page.
 * Past its end each does nothing.
 */
export function armDialogsInPage(policy: "accept" | "dismiss", text: string | null, eventName: string, offEventName: string, ttlMs: number, expiresAt = Infinity): boolean {
  const left = Math.min(ttlMs, expiresAt - Date.now())
  if (left <= 0) return false
  // One arming per document: an earlier one goes first. The relay, already in place for this one, stays.
  document.dispatchEvent(new CustomEvent(offEventName, { detail: "rearm" }))
  const original = { confirm: window.confirm, prompt: window.prompt, alert: window.alert }
  // A page can cache a handler or freeze the property before collection.
  let restored = false
  const expires = Date.now() + left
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
  setTimeout(() => { if (!restored) document.dispatchEvent(new Event(offEventName)) }, left)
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
export function relayDialogsInPage(eventName: string, offEventName: string, expiresAt = Infinity): boolean {
  if (Date.now() >= expiresAt) return false
  const onDialog = (event: Event) => {
    try { void chrome.runtime.sendMessage({ type: "interceptor_dialog", record: (event as CustomEvent).detail }) } catch {}
  }
  const off = (event: Event) => {
    if ((event as CustomEvent).detail === "rearm") return
    document.removeEventListener(eventName, onDialog)
    document.removeEventListener(offEventName, off)
  }
  document.addEventListener(eventName, onDialog)
  document.addEventListener(offEventName, off)
  return true
}

/** Runs in the page's own world: takes the arming, and its relay, back out. Returns the page's clock, which a page can set. */
export function disarmDialogsInPage(offEventName: string, expiresAt = Infinity): number {
  if (Date.now() < expiresAt) document.dispatchEvent(new Event(offEventName))
  return Date.now()
}

export function createDialogLog() {
  const byTab = new Map<number, DialogRecord[]>()
  const more = new Map<number, number>()
  return {
    add(tabId: number, raw: unknown): void {
      let record: Partial<DialogRecord> | null = null
      try { record = typeof raw === "string" ? JSON.parse(raw) : null } catch {}
      if (!record || (record.kind !== "confirm" && record.kind !== "prompt" && record.kind !== "alert")) return
      const list = byTab.get(tabId) ?? []
      if (list.length >= MAX_RECORDS) { more.set(tabId, (more.get(tabId) ?? 0) + 1); return }
      const answer = typeof record.answer === "boolean" || typeof record.answer === "string" ? record.answer : null
      list.push({ kind: record.kind, message: String(record.message ?? "").slice(0, 500), answer })
      byTab.set(tabId, list)
    },
    take(tabId: number): DialogRecord[] {
      const list = byTab.get(tabId) ?? []
      byTab.delete(tabId)
      return list
    },
    /** How many came after the last one kept. */
    more(tabId: number): number { return more.get(tabId) ?? 0 },
  }
}

// Each arming keeps its own records, so an older action that answers late can neither take nor clear a newer one's.
type Arming = { id: string; frameId: number; target: chrome.scripting.InjectionTarget; expires: number; /** How far the page's clock is from this one. */ skew: number; log: ReturnType<typeof createDialogLog>; closed?: true }
const armed = new Map<number, Arming>()

/** Whether `id` is the arming this tab holds. Only the action that armed it was told the id. */
export function holdsDialogAction(tabId: number, id: unknown): boolean {
  return typeof id === "string" && armed.get(tabId)?.id === id
}

export function registerDialogRelay(): void {
  chrome.runtime.onMessage.addListener((message: { type?: string; record?: unknown } | undefined, sender) => {
    if (message?.type !== "interceptor_dialog" || typeof sender.tab?.id !== "number") return undefined
    const arming = armed.get(sender.tab.id)
    if (arming?.frameId === sender.frameId) arming?.log.add(sender.tab.id, message.record)
    return undefined
  })
  // A page can answer a dialog and close its own tab. What was answered is kept until it is collected or the arming ends.
  chrome.tabs.onRemoved.addListener((tabId) => {
    const arming = armed.get(tabId)
    if (!arming) return
    arming.closed = true
    setTimeout(() => { if (armed.get(tabId) === arming) armed.delete(tabId) }, Math.max(0, arming.expires - Date.now()))
  })
}

type ActionResult = { success: boolean; error?: string; data?: unknown }

export async function handleDialogActions(action: { type: string; [key: string]: unknown }, tabId: number): Promise<ActionResult> {
  const scripting = (chrome as unknown as { scripting?: typeof chrome.scripting }).scripting
  if (typeof scripting?.executeScript !== "function") return { success: false, error: "this browser cannot answer page dialogs" }
  const frameId = action.frameId === undefined ? 0 : Number(action.frameId)
  if (!Number.isSafeInteger(frameId) || frameId < 0) return { success: false, error: "invalid dialog frame" }
  const active = armed.get(tabId)
  const disarm = async ({ target, expires, skew }: Arming): Promise<unknown> => {
    const [result] = await scripting.executeScript({ target, world: "MAIN" as chrome.scripting.ExecutionWorld, func: disarmDialogsInPage, args: [CH.dialogOff, expires + skew] })
    const clock: unknown = result?.result
    if (clock === undefined || clock === null || clock === false) throw new Error("could not confirm dialog cleanup")
    return clock
  }
  if (action.type === "dialog_arm") {
    const policy = action.policy === "accept" || action.policy === "dismiss" ? action.policy : null
    if (!policy) return { success: false, error: "dialog_arm needs policy accept or dismiss" }
    const text = typeof action.text === "string" ? action.text : null
    if (active && active.expires > Date.now()) return { success: false, error: "another dialog action is active on this tab" }
    const target: chrome.scripting.InjectionTarget = { tabId }
    const mine: Arming = { id: crypto.randomUUID(), frameId, target, expires: Date.now() + ARM_TTL_MS, skew: 0, log: createDialogLog() }
    armed.set(tabId, mine)
    // A step that comes back after a newer arming took the tab stops here and leaves that one alone.
    const stillMine = () => { if (armed.get(tabId) !== mine) throw new Error("this dialog action is no longer the tab's current one") }
    let attempted = false
    try {
      if (frameId !== 0) {
        const [top, child] = await Promise.all([0, frameId].map(id => chrome.webNavigation.getFrame({ tabId, frameId: id })))
        if (!top || !child?.documentId || new URL(top.url).origin === "null" || new URL(top.url).origin !== new URL(child.url).origin) {
          throw new Error("dialog answers require a verified same-origin frame")
        }
        // Bind the check to this document even if the frame navigates before injection.
        target.documentIds = [child.documentId]
        stillMine()
      }
      attempted = true
      // An earlier arming and its relay go first. Then the relay, then the answers: a dialog the
      // page raises the moment they are in place is reported too.
      const pageClock = await disarm(mine)
      if (typeof pageClock === "number") mine.skew = pageClock - Date.now()
      stillMine()
      const [relay] = await scripting.executeScript({ target, func: relayDialogsInPage, args: [CH.dialog, CH.dialogOff, mine.expires] })
      if (relay?.result !== true) throw new Error("could not confirm dialog relay")
      stillMine()
      // The answers go into the document the relay is in, or nowhere. (A browser that names no document keeps the tab as the target.)
      if (relay.documentId) target.documentIds = [relay.documentId]
      const [page] = await scripting.executeScript({ target, world: "MAIN" as chrome.scripting.ExecutionWorld, func: armDialogsInPage, args: [policy, text, CH.dialog, CH.dialogOff, ARM_TTL_MS, mine.expires + mine.skew] })
      if (page?.result !== true) throw new Error("could not confirm dialog setup")
      stillMine()
      return { success: true, data: { armed: policy, id: mine.id } }
    } catch (err) {
      let error = (err as Error).message || String(err)
      if (attempted && armed.get(tabId) === mine) {
        try { await disarm(mine) } catch { error += ". Dialog cleanup unverified until the 30 s timeout" }
      }
      if (armed.get(tabId) === mine) armed.delete(tabId)
      return { success: false, error }
    }
  }
  if (!active || active.frameId !== frameId || (action.id !== undefined && action.id !== active.id)) return { success: false, error: "no matching dialog action to collect" }
  // A document that is gone took its answers with it, and what it asked was reported as it was asked: nothing to clean up.
  // Asked again when the cleanup fails, since a navigation the action started often lands at this moment. A browser that
  // names no document cannot say, and the cleanup answers for itself, as before.
  const replaced = async () => {
    const bound = active.target.documentIds?.[0]
    const frame = bound ? await chrome.webNavigation?.getFrame({ tabId, frameId }).catch(() => undefined) : undefined
    // A tab always has a main frame: with none, the tab itself is gone, and no page took this one's place.
    if (frame === null && frameId === 0) active.closed = true
    return !active.closed && (frame === null || (frame?.documentId !== undefined && frame.documentId !== bound))
  }
  let cleanup: string | undefined
  let pageReplaced = await replaced()
  // This action may have expired during that look and a newer one be armed by now. Its arming already took these
  // answers out, and a cleanup sent now would take out its own.
  const newer = armed.has(tabId) && armed.get(tabId) !== active
  if (!pageReplaced && !newer && !active.closed) try { await disarm(active) } catch (err) {
    pageReplaced = await replaced()
    if (!pageReplaced && !active.closed) cleanup = (err as Error).message || String(err)
  }
  if (!cleanup && active.expires <= Date.now()) cleanup = "dialog policy expired"
  if (armed.get(tabId) === active) armed.delete(tabId)
  const more = active.log.more(tabId), dialogs = active.log.take(tabId)
  // With nothing recorded, a failed cleanup or a closed tab leaves it open whether a dialog appeared: that is no report.
  const unknown = cleanup ?? (active.closed ? "the tab closed before its dialogs were collected" : undefined)
  if (unknown && !dialogs.length) return { success: false, error: unknown }
  return { success: true, data: { dialogs, ...(more ? { more } : {}), ...(pageReplaced ? { pageReplaced } : {}), ...(cleanup ? { cleanup } : {}) } }
}
