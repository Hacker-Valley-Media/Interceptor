import { CH } from "../page-channel"
import { isSensitive, SECURE_MASK } from "./sensitive"
import { getOrAssignRef } from "./ref-registry"
import { getEffectiveRole, getAccessibleName } from "./a11y-tree"
import { maskUrl } from "../../../shared/mask"
import { ENTER_SENDS } from "./actions/type"
import { forgetTarget, replayEdit, replayKey, replayTarget, REPLAY_VALUE_MAX } from "./monitor-replay"

type MonEvent = {
  t: number
  s: number
  k: string
  sid: string
  [key: string]: unknown
}

type UserActionRef = { s: number; t: number }
type MutationBatch = {
  add: number
  rem: number
  attr: number
  txt: number
  targets: Set<string>
}

let armed = false
let sessionId = ""
let seq = 0
const recentUserActions: UserActionRef[] = []
const RECENT_CAP = 16
const CAUSE_WINDOW_MS = 500

let mutationBatch: MutationBatch | null = null
let mutationFlushTimer: ReturnType<typeof setTimeout> | null = null
const MUTATION_DEBOUNCE_MS = 50
const MUTATION_TARGET_CAP = 5

let scrollLastEmit = 0
let scrollAccX = 0
let scrollAccY = 0
let scrollFlushTimer: ReturnType<typeof setTimeout> | null = null
const SCROLL_THROTTLE_MS = 100

let mutationObserver: MutationObserver | null = null

const NET_BODY_PREVIEW_CAP_DEFAULT = 64 * 1024
// When --persist-bodies is on, the session widens the cap and bypasses the
// cause + MIME-allowlist gates.
let netBodyCap = NET_BODY_PREVIEW_CAP_DEFAULT
let persistBodiesAlways = false
/** Set while a macro is recorded: targets are described so that they can be found again, requests only when asked for. */
let macro: { network: boolean } | null = null
let pendingEnter: { form: HTMLFormElement; seq: number; key: KeyboardEvent; press?: KeyboardEvent; refused?: true } | null = null
/** The browser itself goes on with that Enter: no listener is running or has cancelled it. */
const browsersTurn = (enter: typeof pendingEnter): boolean => !!enter?.press
  && enter.press.eventPhase === Event.NONE && !enter.press.defaultPrevented && !enter.key.defaultPrevented
const valueMax = (): number => macro ? REPLAY_VALUE_MAX : 120

type CapturedListener = { type: string; fn: EventListener; opts: AddEventListenerOptions }
const attachedListeners: CapturedListener[] = []

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn() } catch { return fallback }
}

function emit(evt: Partial<MonEvent>): void {
  if (!armed) return
  try {
    const full: MonEvent = {
      t: Date.now(),
      s: seq++,
      k: evt.k || "unknown",
      sid: sessionId,
      ...evt,
    } as MonEvent
    chrome.runtime.sendMessage({ type: "mon_evt", obj: full }).catch(() => {})
  } catch {}
}

function pushUserAction(s: number, t: number): void {
  recentUserActions.push({ s, t })
  if (recentUserActions.length > RECENT_CAP) recentUserActions.shift()
}

function findCause(eventT: number): number | undefined {
  for (let i = recentUserActions.length - 1; i >= 0; i--) {
    const ua = recentUserActions[i]
    if (eventT - ua.t <= CAUSE_WINDOW_MS) return ua.s
    if (eventT - ua.t > CAUSE_WINDOW_MS) return undefined
  }
  return undefined
}

function describeTarget(target: EventTarget | null): Record<string, unknown> {
  if (macro) return safe(() => replayTarget(target), {})
  if (!target || !(target instanceof Element)) return {}
  const el = target
  const out: Record<string, unknown> = {}
  out.ref = safe(() => getOrAssignRef(el), "")
  const role = safe(() => getEffectiveRole(el), "")
  if (role) out.r = role
  const name = safe(() => getAccessibleName(el), "")
  if (name) out.n = name.slice(0, 80)
  const tag = safe(() => el.tagName.toLowerCase(), "")
  if (tag && !role) out.tg = tag
  return out
}

function isPasswordLike(el: Element): boolean {
  // issue #244: a field that received a vault secret is masked regardless of type.
  if (isSensitive(el)) return true
  if (!(el instanceof HTMLInputElement)) return false
  const type = (el.type || "").toLowerCase()
  if (type === "password") return true
  const autocomplete = (el.autocomplete || "").toLowerCase()
  if (autocomplete.startsWith("cc-")) return true
  const name = (el.name || "").toLowerCase()
  if (/card|cvv|cvc|credit/.test(name)) return true
  return false
}

function maskedValue(el: HTMLInputElement): string {
  if (isSensitive(el)) return SECURE_MASK
  const len = (el.value || "").length
  return `***${len}***`
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + "…"
}

function shouldPersistBody(contentType: string, body: string): boolean {
  const ct = (contentType || "").toLowerCase()
  if (ct.includes("application/json")) return true
  if (ct.includes("+json")) return true
  if (ct.startsWith("text/")) return true
  if (ct.includes("xml")) return true
  if (ct.includes("javascript")) return true
  if (!ct && /^[\[{]/.test(body.trim())) return true
  return false
}

function redactSensitiveText(text: string): string {
  return text
    .replace(/("?(authorization|cookie|set-cookie|access[_-]?token|refresh[_-]?token|csrf|session(id)?|jwt)"?\s*[:=]\s*"?)([^"\s,&}]+)/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9._-]{20,}\b/g, "[REDACTED_JWT]")
}

function buildBodyPreview(contentType: string, body: string): { preview: string; bytes: number; truncated: boolean } | null {
  if (!body) return null
  // When --persist-bodies is off, keep the original MIME allowlist.
  // When on, persist everything (still redacted, still capped).
  if (!persistBodiesAlways && !shouldPersistBody(contentType, body)) return null
  const redacted = redactSensitiveText(body)
  const truncated = redacted.length > netBodyCap
  const preview = truncated ? redacted.slice(0, netBodyCap) : redacted
  return { preview, bytes: body.length, truncated }
}

function targetFromEvent(e: Event): EventTarget | null {
  try {
    const path = (e.composedPath && e.composedPath()) || []
    if (path.length > 0) return path[0] ?? null
  } catch {}
  return e.target
}

// -----------------------------------------------------------------------------
// User action listeners
// -----------------------------------------------------------------------------

function makeClickHandler(kind: "click" | "dblclick" | "rclick") {
  return (e: Event) => {
    try {
      const me = e as MouseEvent
      const target = targetFromEvent(e)
      const info = describeTarget(target)
      const t = Date.now()
      const sSnapshot = seq
      emit({
        k: kind,
        ...info,
        x: me.clientX,
        y: me.clientY,
        tr: me.isTrusted,
        ic: (e as Event & { composed?: boolean }).composed === true,
        // The browser presses the form's button for an Enter.
        ...(kind === "click" && me.detail === 0 && me.isTrusted && browsersTurn(pendingEnter) ? { enter: pendingEnter!.seq } : {}),
      })
      pushUserAction(sSnapshot, t)
    } catch {}
  }
}

function handleInput(e: Event) {
  try {
    const target = targetFromEvent(e)
    if (!(target instanceof Element)) return
    const info = describeTarget(target)
    let v = ""
    // A field that received a vault secret is masked whatever its kind
    // (input, textarea, contenteditable) — before any value is read.
    if (isSensitive(target)) {
      v = SECURE_MASK
    } else if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      if (target instanceof HTMLInputElement && isPasswordLike(target)) {
        v = maskedValue(target)
      } else {
        v = truncate(target.value || "", valueMax())
      }
    } else if ((target as HTMLElement).isContentEditable) {
      v = truncate(((target as HTMLElement).textContent || ""), valueMax())
    }
    const t = Date.now()
    const sSnapshot = seq
    emit({
      k: "input",
      ...info,
      v,
      ...(macro ? replayEdit(target) : {}),
      tr: (e as Event).isTrusted,
    })
    pushUserAction(sSnapshot, t)
  } catch {}
}

function handleChange(e: Event) {
  try {
    const target = targetFromEvent(e)
    if (!(target instanceof Element)) return
    const info = describeTarget(target)
    let v = ""
    if (isSensitive(target)) {
      v = SECURE_MASK
    } else if (target instanceof HTMLInputElement) {
      if (isPasswordLike(target)) {
        v = maskedValue(target)
      } else if (target.type === "checkbox" || target.type === "radio") {
        v = target.checked ? "true" : "false"
      } else {
        v = truncate(target.value || "", valueMax())
      }
    } else if (target instanceof HTMLSelectElement) {
      v = truncate(target.value || "", valueMax())
    } else if (target instanceof HTMLTextAreaElement) {
      v = truncate(target.value || "", valueMax())
    }
    const t = Date.now()
    const sSnapshot = seq
    emit({
      k: "change",
      ...info,
      v,
      ...(macro ? replayEdit(target) : {}),
      tr: (e as Event).isTrusted,
    })
    pushUserAction(sSnapshot, t)
  } catch {}
}

function handleSubmit(e: Event) {
  try {
    const target = targetFromEvent(e)
    const info = describeTarget(target)
    const enter = pendingEnter
    pendingEnter = null
    // A requestSubmit() from inside a key listener can also emit a trusted submit.
    const implicit = enter && target === enter.form && e instanceof SubmitEvent && e.isTrusted && !e.submitter
      && browsersTurn(enter) && ["text", "search"].includes((enter.key.target as HTMLInputElement).type)
    const t = Date.now()
    const sSnapshot = seq
    emit({
      k: "submit",
      ...info,
      ...(implicit ? { enter: enter.seq } : {}),
      tr: (e as Event).isTrusted,
    })
    pushUserAction(sSnapshot, t)
  } catch {}
}

/** The form did not take the Enter: a field in it is not filled in as it has to be. */
function handleInvalid(e: Event) {
  try {
    const enter = pendingEnter
    if (!enter || enter.refused || !e.isTrusted || !browsersTurn(enter) || (targetFromEvent(e) as HTMLInputElement | null)?.form !== enter.form) return
    enter.refused = true
    emit({ k: "invalid", enter: enter.seq, tr: true })
  } catch {}
}

function handleKeydown(e: Event) {
  try {
    const ke = e as KeyboardEvent
    const parts: string[] = []
    if (ke.ctrlKey) parts.push("Control")
    if (ke.shiftKey) parts.push("Shift")
    if (ke.altKey) parts.push("Alt")
    if (ke.metaKey) parts.push("Meta")
    parts.push(ke.key)
    const target = targetFromEvent(e)
    const info = describeTarget(target)
    const t = Date.now()
    const sSnapshot = seq
    pendingEnter = macro && ke.isTrusted && !ke.isComposing && parts.length === 1 && ke.key === "Enter"
      && target instanceof HTMLInputElement && target.form && ENTER_SENDS.has(target.type)
      ? { form: target.form, seq: sSnapshot, key: ke }
      : null
    // A character typed into a field that masks its value (a password, a card number) is not recorded:
    // the keystrokes would spell the value the input event hides.
    // Alt (Option on a Mac) and AltGraph (reported as Control+Alt) produce characters such as "å" or "@", so they count as typed.
    const typedCharacter = [...ke.key].length === 1 && !ke.metaKey && (!ke.ctrlKey || ke.altKey)
    const hidden = typedCharacter && target instanceof Element && isPasswordLike(target)
    emit({
      k: "key",
      ...info,
      ...(hidden ? {} : { kc: parts.join("+") }),
      // Decided here, where the field is known. A reader takes keys only out of a recording that does not say this.
      safe: true,
      ...(macro ? replayKey(ke.key, target) : {}),
      tr: ke.isTrusted,
    })
    // Only keys like Enter/Tab/Escape/Arrow are interesting as causes; char keys will be followed by input events
    if (ke.key === "Enter" || ke.key === "Tab" || ke.key === "Escape" || ke.key.startsWith("Arrow")) {
      pushUserAction(sSnapshot, t)
    }
  } catch {}
}

function handleEnterKeypress(e: Event) {
  const enter = pendingEnter
  const key = e as KeyboardEvent
  if (!enter || !key.isTrusted || key.key !== "Enter" || targetFromEvent(e) !== enter.key.target) return
  enter.press = key
  setTimeout(() => { if (pendingEnter === enter) pendingEnter = null }, 0)
}

function handleFocusEvent(kind: "focus" | "blur") {
  return (e: Event) => {
    try {
      const target = targetFromEvent(e)
      const info = describeTarget(target)
      emit({
        k: kind,
        ...info,
        tr: (e as Event).isTrusted,
      })
    } catch {}
  }
}

function handleCopyPaste(kind: "copy" | "paste") {
  return (e: Event) => {
    try {
      const target = targetFromEvent(e)
      const info = describeTarget(target)
      emit({
        k: kind,
        ...info,
        tr: (e as Event).isTrusted,
      })
    } catch {}
  }
}

function flushScroll() {
  if (!armed) return
  if (scrollAccX === 0 && scrollAccY === 0) return
  emit({
    k: "scroll",
    sx: scrollAccX,
    sy: scrollAccY,
  })
  scrollAccX = 0
  scrollAccY = 0
  scrollLastEmit = Date.now()
}

function handleScroll(_e: Event) {
  try {
    const now = Date.now()
    scrollAccX = window.scrollX
    scrollAccY = window.scrollY
    if (now - scrollLastEmit >= SCROLL_THROTTLE_MS) {
      flushScroll()
    } else if (!scrollFlushTimer) {
      scrollFlushTimer = setTimeout(() => {
        scrollFlushTimer = null
        flushScroll()
      }, SCROLL_THROTTLE_MS)
    }
  } catch {}
}

// -----------------------------------------------------------------------------
// Mutation batching
// -----------------------------------------------------------------------------

function ensureMutationBatch(): MutationBatch {
  if (!mutationBatch) {
    mutationBatch = { add: 0, rem: 0, attr: 0, txt: 0, targets: new Set() }
  }
  return mutationBatch
}

function flushMutationBatch() {
  if (!armed) return
  if (!mutationBatch) return
  const batch = mutationBatch
  mutationBatch = null
  if (mutationFlushTimer) {
    clearTimeout(mutationFlushTimer)
    mutationFlushTimer = null
  }
  const total = batch.add + batch.rem + batch.attr + batch.txt
  if (total === 0) return
  const now = Date.now()
  const cause = findCause(now)
  emit({
    k: "mut",
    c: total,
    add: batch.add,
    rem: batch.rem,
    attr: batch.attr,
    txt: batch.txt,
    tgts: Array.from(batch.targets).slice(0, MUTATION_TARGET_CAP),
    ...(cause !== undefined ? { cause } : {}),
  })
}

function scheduleMutationFlush() {
  if (mutationFlushTimer) return
  mutationFlushTimer = setTimeout(() => {
    mutationFlushTimer = null
    flushMutationBatch()
  }, MUTATION_DEBOUNCE_MS)
}

function onMutations(mutations: MutationRecord[]) {
  if (!armed) return
  try {
    const batch = ensureMutationBatch()
    for (const m of mutations) {
      if (m.type === "childList") {
        batch.add += m.addedNodes.length
        batch.rem += m.removedNodes.length
      } else if (m.type === "attributes") {
        batch.attr += 1
      } else if (m.type === "characterData") {
        batch.txt += 1
      }
      if (batch.targets.size < MUTATION_TARGET_CAP) {
        const t = m.target
        if (t instanceof Element) {
          const ref = safe(() => getOrAssignRef(t), "")
          if (ref) batch.targets.add(ref)
        }
      }
    }
    scheduleMutationFlush()
  } catch {}
}

// -----------------------------------------------------------------------------
// CH.net subscription (network correlation)
// -----------------------------------------------------------------------------

function onInterceptorNet(e: Event) {
  if (!armed) return
  try {
    const detail = (e as CustomEvent).detail as {
      url: string
      method: string
      status: number
      body: string
      type: string
      timestamp: number
      contentType?: string
      truncated?: boolean
    }
    if (!detail) return
    const bodyLen = typeof detail.body === "string" ? detail.body.length : 0
    const now = Date.now()
    const cause = findCause(now)
    if (macro) {
      // Method, address and status only. A body or a header value is never written down.
      if (macro.network) emit({ k: detail.type === "xhr" ? "xhr" : "fetch", u: truncate(maskUrl((detail.url || "").slice(0, 2000)), 512), m: detail.method || "GET", st: detail.status, ...(cause !== undefined ? { cause } : {}) })
      return
    }
    const contentType = truncate(detail.contentType || "", 120)
    // When --persist-bodies is on, build a preview for every captured request,
    // not just cause-tracked ones. Otherwise keep the original cause-gate so
    // disk usage stays bounded for long sessions.
    const preview = (persistBodiesAlways || cause !== undefined)
      ? buildBodyPreview(detail.contentType || "", detail.body || "")
      : null
    emit({
      k: detail.type === "xhr" ? "xhr" : "fetch",
      u: truncate(detail.url || "", 512),
      m: detail.method || "GET",
      st: detail.status,
      bz: bodyLen,
      ...(contentType ? { ct: contentType } : {}),
      ...(preview ? { bp: preview.preview, bt: preview.bytes, trn: preview.truncated || detail.truncated === true } : {}),
      ...(cause !== undefined ? { cause } : {}),
    })
  } catch {}
}

// -----------------------------------------------------------------------------
// CH.sse subscription (SSE stream correlation)
// -----------------------------------------------------------------------------

function onInterceptorSse(e: Event) {
  if (!armed || macro) return
  try {
    const detail = (e as CustomEvent).detail as {
      url: string
      chunk: string
      seq: number
      timestamp: number
    }
    if (!detail) return
    const chunkLen = typeof detail.chunk === "string" ? detail.chunk.length : 0
    const now = Date.now()
    const cause = findCause(now)
    emit({
      k: "sse",
      u: truncate(detail.url || "", 512),
      bz: chunkLen,
      ...(cause !== undefined ? { cause } : {}),
    })
  } catch {}
}

function onInterceptorPageComm(e: Event) {
  if (!armed) return
  try {
    emitPageCommDetail((e as CustomEvent).detail)
  } catch {}
}

function emitPageCommDetail(rawDetail: unknown): void {
  if (!armed || macro) return
  const detail = rawDetail as {
    type?: string
    event?: string
    url?: string
    method?: string
    direction?: string
    socketId?: string
    channelId?: string
    channelName?: string
    payloadKind?: string
    payloadPreview?: string
    payloadBytes?: number
    payloadEncoding?: string
    returnValue?: boolean
    truncated?: boolean
    code?: number
    reason?: string
    wasClean?: boolean
    readyState?: number
    error?: string
  } | undefined
  if (!detail) return
  const now = Date.now()
  const cause = findCause(now)
  const kind = detail.event || detail.type || "page_comm"
  const payloadPreview = typeof detail.payloadPreview === "string"
    ? truncate(detail.payloadPreview, netBodyCap)
    : undefined
  emit({
    k: kind,
    ...(detail.url ? { u: truncate(detail.url, 512) } : {}),
    ...(detail.method ? { m: detail.method } : {}),
    ...(detail.direction ? { dir: detail.direction } : {}),
    ...(detail.socketId ? { skt: detail.socketId } : {}),
    ...(detail.channelId ? { ch: detail.channelId } : {}),
    ...(detail.channelName ? { cn: truncate(detail.channelName, 160) } : {}),
    ...(detail.payloadKind ? { pk: detail.payloadKind } : {}),
    ...(payloadPreview !== undefined ? { bp: payloadPreview } : {}),
    ...(typeof detail.payloadBytes === "number" ? { bt: detail.payloadBytes } : {}),
    ...(detail.payloadEncoding ? { enc: detail.payloadEncoding } : {}),
    ...(detail.returnValue !== undefined ? { rv: detail.returnValue } : {}),
    ...(detail.truncated === true || (payloadPreview && payloadPreview.length >= netBodyCap) ? { trn: true } : {}),
    ...(typeof detail.code === "number" ? { code: detail.code } : {}),
    ...(detail.reason ? { reason: truncate(detail.reason, 240) } : {}),
    ...(typeof detail.wasClean === "boolean" ? { clean: detail.wasClean } : {}),
    ...(typeof detail.readyState === "number" ? { rs: detail.readyState } : {}),
    ...(detail.error ? { err: truncate(detail.error, 240) } : {}),
    ...(cause !== undefined ? { cause } : {}),
    tr: false
  })
}

function drainBufferedPageComm(startedAt: number): void {
  const pageCommSnapshot = (globalThis as typeof globalThis & {
    __interceptorPageCommSnapshot?: () => Array<{ timestamp?: number; [key: string]: unknown }>
  }).__interceptorPageCommSnapshot
  if (typeof pageCommSnapshot !== "function") return
  for (const entry of pageCommSnapshot()) {
    if (typeof entry.timestamp === "number" && entry.timestamp < startedAt) continue
    emitPageCommDetail(entry)
  }
}

// -----------------------------------------------------------------------------
// arm / disarm
// -----------------------------------------------------------------------------

function attach(type: string, fn: EventListener, opts: AddEventListenerOptions) {
  document.addEventListener(type, fn, opts)
  attachedListeners.push({ type, fn, opts })
}

export function arm(
  newSessionId: string,
  _startedAt: number,
  opts?: { persistBodies?: boolean; bodyCapBytes?: number; macro?: { network: boolean } },
): void {
  if (armed) return
  armed = true
  macro = opts?.macro ?? null
  forgetTarget()
  sessionId = newSessionId
  seq = 0
  recentUserActions.length = 0
  mutationBatch = null
  if (mutationFlushTimer) { clearTimeout(mutationFlushTimer); mutationFlushTimer = null }
  scrollAccX = 0
  scrollAccY = 0
  scrollLastEmit = 0
  persistBodiesAlways = Boolean(opts?.persistBodies)
  netBodyCap = typeof opts?.bodyCapBytes === "number" && opts.bodyCapBytes > 0
    ? opts.bodyCapBytes
    : NET_BODY_PREVIEW_CAP_DEFAULT

  const captureOpts: AddEventListenerOptions = { capture: true, passive: true }

  attach("click", makeClickHandler("click"), captureOpts)
  attach("dblclick", makeClickHandler("dblclick"), captureOpts)
  attach("contextmenu", makeClickHandler("rclick"), captureOpts)
  attach("input", handleInput, captureOpts)
  attach("change", handleChange, captureOpts)
  attach("submit", handleSubmit, captureOpts)
  attach("keydown", handleKeydown, captureOpts)
  if (macro) {
    attach("keypress", handleEnterKeypress, captureOpts)
    attach("invalid", handleInvalid, captureOpts)
  }
  attach("focus", handleFocusEvent("focus"), captureOpts)
  attach("blur", handleFocusEvent("blur"), captureOpts)
  attach("copy", handleCopyPaste("copy"), captureOpts)
  attach("paste", handleCopyPaste("paste"), captureOpts)
  // Scroll fires on document, capture phase
  attach("scroll", handleScroll, captureOpts)

  // CH.net events from the MAIN-world inject script
  document.addEventListener(CH.net, onInterceptorNet as EventListener)
  document.addEventListener(CH.sse, onInterceptorSse as EventListener)
  document.addEventListener(CH.pageComm, onInterceptorPageComm as EventListener)
  drainBufferedPageComm(_startedAt)

  // MutationObserver on documentElement so <html> attribute changes are seen
  mutationObserver = new MutationObserver(onMutations)
  if (document.documentElement) {
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
  }
}

export function disarm(): { evt: number; mut: number; net: number } {
  if (!armed) return { evt: 0, mut: 0, net: 0 }
  flushMutationBatch()
  flushScroll()

  for (const l of attachedListeners) {
    try { document.removeEventListener(l.type, l.fn, l.opts) } catch {}
  }
  attachedListeners.length = 0

  try { document.removeEventListener(CH.net, onInterceptorNet as EventListener) } catch {}
  try { document.removeEventListener(CH.sse, onInterceptorSse as EventListener) } catch {}
  try { document.removeEventListener(CH.pageComm, onInterceptorPageComm as EventListener) } catch {}

  if (mutationObserver) {
    try { mutationObserver.disconnect() } catch {}
    mutationObserver = null
  }
  if (mutationFlushTimer) { clearTimeout(mutationFlushTimer); mutationFlushTimer = null }
  if (scrollFlushTimer) { clearTimeout(scrollFlushTimer); scrollFlushTimer = null }

  const counts = { evt: seq, mut: 0, net: 0 }
  armed = false
  macro = null
  pendingEnter = null
  sessionId = ""
  seq = 0
  recentUserActions.length = 0
  return counts
}

export function isArmed(): boolean { return armed }
export function getSessionId(): string { return sessionId }

// -----------------------------------------------------------------------------
// Message handlers
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return
  if (msg.type === "monitor_arm") {
    try {
      arm(
        msg.sessionId as string,
        (msg.startedAt as number) || Date.now(),
        {
          persistBodies: msg.persistBodies === true,
          bodyCapBytes: typeof msg.bodyCapBytes === "number" ? msg.bodyCapBytes : undefined,
          macro: msg.macro && typeof msg.macro === "object" ? { network: msg.macro.network === true } : undefined,
        },
      )
      // hidesPasswords: a page that still runs an older recorder does not say this, and is not recorded as a macro.
      sendResponse({ success: true, armed: true, hidesPasswords: true })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "monitor_disarm") {
    try {
      const counts = disarm()
      sendResponse({ success: true, counts })
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
  if (msg.type === "monitor_ping") {
    sendResponse({ success: true, armed, sessionId })
    return true
  }
  // Do not return true for unhandled messages — let other listeners respond.
})
