/**
 * cli/commands/compound.ts — interceptor open, read, act, inspect
 *
 * Compound commands that collapse multi-step patterns into single CLI invocations.
 * Each command issues multiple sequential daemon requests via sendCommand() and
 * combines the results into a single output.
 */

import { ActionValidationError, sendCommand, sendCommandWs, type DaemonResponse } from "../transport"
import { humanizeError, isChromeMessagingError } from "../format"
import { parseElementTarget } from "../parse"
import { hasTrustedFlag } from "./flags"
import { FLAG_INVENTORY, normalizeArgsSplit } from "../normalize"
import { maybeEmitResearchHint } from "./research"

type Action = { type: string; [key: string]: unknown }
// `delivered: false` rides back from the content script when it refused before
// touching the page (stale element); `deliveryAttempted: false` is the CLI-side
// equivalent for validation failures. Neither gets the "delivery is unverified"
// caveat: nothing happened, and saying otherwise sent agents re-reading a page
// that never changed.
type Result = { success: boolean; error?: string; data?: unknown; tabId?: number; deliveryAttempted?: boolean; delivered?: boolean; treeAdded?: unknown }
type ReadAggregate = {
  success: boolean
  tree?: string
  text?: string
  error?: string
  warnings?: string[]
}

function unwrap(resp: DaemonResponse): Result {
  return resp.result
}

function textData(result: Result): string {
  if (!result.success) return ""
  if (typeof result.data === "string") return result.data
  if (result.data === undefined || result.data === null) return ""
  return JSON.stringify(result.data, null, 2)
}

// Output budget. Agent harnesses truncate large tool results themselves
// (1,282 Codex results at a median of 12.6k tokens in the 2026-09-10 review,
// most of them bare `open`), and a truncated result hides the marker that
// says how to scope. Two knobs, set once per lane; defaults unchanged.
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  const n = raw ? parseInt(raw, 10) : NaN
  return Number.isFinite(n) && n > 0 ? n : fallback
}
export const TREE_MAX_CHARS = envInt("INTERCEPTOR_TREE_MAX_CHARS", 50_000)
export const TEXT_MAX_CHARS = envInt("INTERCEPTOR_TEXT_MAX_CHARS", 8_000)

// --full (or INTERCEPTOR_TEXT_MAX_CHARS above the
// daemon's 50K default cut) asks for the extension's whole 200K page text;
// the daemon sizes its cut to the request's maxChars.
const FULL_TEXT_CHARS = 200_000
export function textCap(full: boolean): { maxChars?: number } {
  return full || TEXT_MAX_CHARS > 50_000 ? { maxChars: FULL_TEXT_CHARS } : {}
}

// A hidden background tab of a lazy SPA can render almost nothing until it
// reads as visible: YouTube gave 418 characters hidden and 2,857 after
// `tab keepalive`.
// A lazy page that painted nothing while hidden: no controls in its tree and
// almost no text. Text length alone fired on ordinary short pages in every
// hidden benchmark tab (345 and 109 characters, 2026-11-21), and on the
// 109-character one it sent the agent into a wasted keepalive. A page whose
// tree has refs rendered; without a tree read, only near-empty text counts.
export const THIN_TEXT_CHARS = 200
export const EMPTY_TEXT_CHARS = 40
export function hiddenThinHint(textResult: Result | undefined, tabId: number | undefined, tree?: string, waitedMs = 0): string | undefined {
  if (!textResult?.success || (textResult as { hidden?: unknown }).hidden !== true) return undefined
  const text = typeof textResult.data === "string" ? textResult.data.trim() : ""
  if (tree !== undefined && /\[e\d/.test(tree)) {
    // Controls and still no text at all after the wait below: a shell whose content has not arrived.
    if (!waitedMs || text.length > 0) return undefined
    return `this tab is hidden and its page has controls but no text after a ${(waitedMs / 1000).toFixed(1)} s wait; if more is expected, wait for it ('interceptor wait --text "<text>"' or 'interceptor wait --selector "<css>"') or run 'interceptor tab keepalive ${tabId ?? "<id>"}' and read again`
  }
  if (text.length >= (tree === undefined ? EMPTY_TEXT_CHARS : THIN_TEXT_CHARS)) return undefined
  return `this tab is hidden and returned only ${text.length} characters of text; if the page renders lazily, run 'interceptor tab keepalive ${tabId ?? "<id>"}' and read again`
}

// A hidden tab's timers tick about once a second, so `open`'s 200 ms of DOM
// quiet can arrive before the page has anything on it (YouTube 2026-12-15: four
// navigation controls, then 38 controls and the video links 1.5 s later), and a
// page that waits to be visible draws nothing (0 characters, 0 refs).
// Wait on the same tab for text to arrive, then the caller reads again and
// prints that. It only waits: keep-alive stays the caller's own command, named
// in the hint. A page with controls waits only while it has no text at all, so
// a finished page that is just small (a bare sign-in form) is not delayed.
export const HIDDEN_SHELL_WAIT_MS = 3000 // controls, no text yet
export const HIDDEN_EMPTY_WAIT_MS = 1500 // no controls and almost no text: usually a page that needs keep-alive
const HIDDEN_POLL_MS = 300

/** Milliseconds spent waiting; 0 when nothing was polled, so the first read stands as it is. */
export async function waitForHiddenText(o: {
  textResult: Result | undefined
  tree: string | undefined // undefined: no tree was read, so whether the page has controls is unknown
  deadline: number
  readText: () => Promise<Result>
  send: (action: Action) => Promise<Result>
}): Promise<number> {
  const drewNothing = o.tree !== undefined && !/\[e\d/.test(o.tree)
  const empty = (result: Result | undefined): boolean => {
    if (!result?.success || (result as { hidden?: unknown }).hidden !== true) return false
    // A JSON or plain-text reply runs no page script and has nothing left to draw.
    if ((result as { plainDocument?: unknown }).plainDocument === true) return false
    const length = (typeof result.data === "string" ? result.data.trim() : "").length
    return drewNothing ? length < EMPTY_TEXT_CHARS : length === 0
  }
  if (!empty(o.textResult)) return 0
  const started = Date.now()
  const end = Math.min(o.deadline, started + (drewNothing ? HIDDEN_EMPTY_WAIT_MS : HIDDEN_SHELL_WAIT_MS))
  // No poll starts at or after `end`. One already sent is awaited like any read:
  // the process would stay up for its reply anyway, so dropping it would save nothing.
  let polled = false
  while (Date.now() + HIDDEN_POLL_MS < end) {
    await Bun.sleep(HIDDEN_POLL_MS)
    if (Date.now() >= end) break
    const result = await o.readText().catch(() => undefined)
    polled = true
    // A poll that failed is not text; only a successful read that is no longer empty ends the wait.
    if (!result?.success || empty(result)) continue
    const left = end - Date.now()
    if (left >= 250) await o.send({ type: "wait_stable", ms: 200, timeout: left }).catch(() => undefined)
    break
  }
  return polled ? Math.max(1, Date.now() - started) : 0
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  // Explicit truncation marker so agents know to scope or widen instead of
  // escaping to ?action=raw / view-source when rendered text appears missing.
  return text.slice(0, maxChars) +
    `\n... (truncated: showed ${maxChars} of ${text.length} chars. Pass --full to see all, or 'read e<ref> --text-only' to scope, or 'find "<term>"' to jump; INTERCEPTOR_TEXT_MAX_CHARS raises the cap.)`
}

// --any-tab is a global modifier; single verbs get it stamped in cli/index.ts,
// compound sub-actions get it here (it was accepted and dropped before).
let anyTabForCompound = false

// A read that fell back to the user's tab, or ran on a group the idle timer
// had closed and the dispatcher reopened, says so once on
// stderr (compound verbs do not print their sub-actions' warnings).
let fallbackNoted = false
export function compoundNotice(warning: unknown): string | undefined {
  if (typeof warning !== "string") return undefined
  return warning.split("; ").find(part => part.startsWith("reading the active tab") || part.includes("was closed by the idle timer"))
}
function noteFallback(result: Result): void {
  const notice = result.success ? compoundNotice((result as { warning?: unknown }).warning) : undefined
  if (fallbackNoted || !notice) return
  fallbackNoted = true
  console.error(`warning: ${notice}`)
}

async function send(action: Action, tabId?: number, useWs = false, contextId?: string): Promise<Result> {
  if (anyTabForCompound) action.anyTab = true
  try {
    const resp = useWs
      ? await sendCommandWs(action, tabId, contextId)
      : await sendCommand(action, tabId, contextId)
    const result = unwrap(resp)
    noteFallback(result)
    return result
  } catch (err) {
    return { success: false, error: (err as Error).message, deliveryAttempted: !(err instanceof ActionValidationError) }
  }
}

export type DialogRecord = { kind: "confirm" | "prompt" | "alert"; message: string; answer: boolean | string | null }

/** What `act --dialog` prints: each dialog the action triggered and the answer it got. */
export function formatDialogs(dialogs: DialogRecord[]): string {
  if (!dialogs.length) return "--- dialogs ---\nnone appeared"
  const lines = dialogs.map((d) => {
    const asked = `${d.kind} ${JSON.stringify(d.message)}`
    if (d.kind === "alert") return `${asked} closed`
    if (d.kind === "confirm") return `${asked} answered ${d.answer === true ? "OK" : "Cancel"}`
    return `${asked} answered ${typeof d.answer === "string" ? JSON.stringify(d.answer) : "Cancel"}`
  })
  return ["--- dialogs ---", ...lines].join("\n")
}

export type NavInfo = { inFlight?: boolean; timedOut?: boolean; navigated?: boolean; url?: string; status?: number; netError?: string; errorPage?: boolean; /** The waited check did not come back as an answer; why. The CLI sets this, never a reply. */ unchecked?: string }

// How long `act` waits for a navigation it started and whose server has not answered.
const NAV_WAIT_MS = 10_000
// The daemon and the extension both give a request 180 s. A longer --timeout cannot make a wait longer than this.
export const NAV_WAIT_MAX_MS = 170_000
// How long a queued navigation gets to reach the browser before `act` looks again.
const NAV_START_GRACE_MS = 150

/** An answer to the navigation check: both of its booleans, and every other fact in its own type. */
function isNavAnswer(data: unknown): data is NavInfo {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const a = data as Record<string, unknown>
  const is = (key: string, type: string) => a[key] === undefined || typeof a[key] === type
  return typeof a.inFlight === "boolean" && typeof a.navigated === "boolean"
    && is("timedOut", "boolean") && is("errorPage", "boolean") && is("status", "number") && is("url", "string") && is("netError", "string")
}

/**
 * One `nav_status` request, read strictly: an answer, the reply of an extension too old to know the
 * question, or neither (with why). The answer returned holds the extension's facts and nothing else
 * the reply may carry.
 */
async function askNav(tabId: number | undefined, useWs: boolean, contextId: string | undefined, wait?: number): Promise<{ answer?: NavInfo; tooOld?: true; failure: string }> {
  try {
    const result = await send({ type: "nav_status", ...(wait ? { wait } : {}) }, tabId, useWs, contextId) as { success?: unknown; error?: unknown; data?: unknown }
    // An answer says success with the boolean true, whether a navigation is under way and whether one
    // happened (both versions of the extension always send both). Anything less is not one.
    if (result.success === true && isNavAnswer(result.data)) {
      const d = result.data
      return { failure: "", answer: {
        inFlight: d.inFlight, navigated: d.navigated,
        // A wait that ran out is a fact of a waited check only; a check made without a wait has none to report.
        ...(wait && d.timedOut !== undefined ? { timedOut: d.timedOut } : {}), ...(d.url !== undefined ? { url: d.url } : {}), ...(d.status !== undefined ? { status: d.status } : {}),
        ...(d.netError !== undefined ? { netError: d.netError } : {}), ...(d.errorPage !== undefined ? { errorPage: d.errorPage } : {}),
      } }
    }
    // An extension too old to know the question refuses it with exactly this reply and nothing else.
    // Only that is read as "nothing known", as before. A transport failure is not a reply, whatever its
    // text says (send() marks those with deliveryAttempted).
    const replied = !("deliveryAttempted" in result)
    if (replied && result.success === false && result.data === undefined && result.error === "unknown action type: nav_status") return { tooOld: true, failure: "" }
    return { failure: result.success === true ? "the answer said nothing about the tab"
      : result.success === false && typeof result.error === "string" && result.error ? result.error : "the answer was malformed" }
  } catch (err) {
    return { failure: (err as Error)?.message || "no answer" }
  }
}

/**
 * The tab's last main-document load. Without webRequest the extension can
 * still detect a pending tab, but has no HTTP status to report.
 * With `wait`, a load still waiting on its server is waited for first.
 *
 * A waited check that does not come back as an answer (refused, timed out, dropped, malformed: no matter
 * which, and no matter by whom) says so, with why. `act` then reads the page as 2.1.30 did after any
 * failed check, and says in one line that the check got no answer and that the page read may still be
 * the one from before the action. No reply is sorted by its text, a tab id or a routing code.
 * Callers have long worked from the read that follows a failed check (the extension can refuse the
 * check while reads of the same tab succeed), so the read is kept and the failure is said.
 */
async function navStatus(tabId: number | undefined, useWs: boolean, contextId?: string, wait?: number): Promise<NavInfo> {
  const reply = await askNav(tabId, useWs, contextId, wait)
  if (reply.answer) return reply.answer
  if (reply.tooOld || !wait) return {}
  return { unchecked: reply.failure }
}

/** Why the tab shows the browser's own error page, or undefined when a page loaded. */
export function loadFailure(nav: NavInfo, requested: string): string | undefined {
  const at = nav.url || requested
  const where = at ? ` (${at})` : ""
  if (nav.errorPage && typeof nav.status === "number" && nav.status >= 400) {
    return `the page answered HTTP ${nav.status} with nothing to show, so the browser displays its own error page${where}`
  }
  // No status came with it (a browser with no request events): the browser's own error text says
  // what is known, an HTTP error, with no number.
  if (nav.netError === "net::ERR_HTTP_RESPONSE_CODE_FAILURE") {
    return `the page answered with an HTTP error status and nothing to show, so the browser displays its own error page: ${nav.netError}${where}`
  }
  if (nav.errorPage || nav.netError) return `the page did not load: ${nav.netError || "the browser displays its own error page"}${where}`
  return undefined
}

/** A page that loaded and answered with an error status still prints; this is the note that goes with it. */
export function httpStatusNote(nav: NavInfo): string | undefined {
  return typeof nav.status === "number" && nav.status >= 400 ? `the page answered HTTP ${nav.status}` : undefined
}

/**
 * What a read says about the document it read: the page's own HTTP status and address, and an id
 * that differs for every document (an extension that knows `withPage`). The status of a page that
 * loaded comes from here and not from the worker's record of requests, so it is the status of the
 * page that was read.
 */
export type PageFacts = { status?: number; url?: string; id?: number }
export function pageOfRead(read: Result | undefined): PageFacts {
  if (!read?.success) return {}
  const facts = read as { httpStatus?: unknown; pageUrl?: unknown; pageId?: unknown }
  return {
    ...(typeof facts.httpStatus === "number" ? { status: facts.httpStatus } : {}),
    ...(typeof facts.pageUrl === "string" ? { url: facts.pageUrl } : {}),
    ...(typeof facts.pageId === "number" ? { id: facts.pageId } : {}),
  }
}

/**
 * The facts of the page a command read. A tree and a text are two reads; if the page changed between
 * them they are two documents, and then there is no one status or address to give: `split` says so.
 * The facts are one read's own, never a mix: the text's when it carries any, else the tree's.
 */
export function pageRead(tree: Result | undefined, text: Result | undefined): { page: PageFacts; split: boolean; named: boolean } {
  const a = pageOfRead(tree), b = pageOfRead(text)
  const known = (p: PageFacts) => p.id !== undefined || p.url !== undefined
  // `named`: some read said which document it read. An extension from before `withPage` never does.
  const named = known(a) || known(b)
  // A document keeps its id while its address changes (a fragment, a history entry): the id decides.
  // Only where an id is missing is the address all there is to go by.
  const two = a.id !== undefined && b.id !== undefined ? a.id !== b.id : a.url !== b.url
  if (known(a) && known(b) && two) return { page: {}, split: true, named }
  // Two reads of which only one says what it read: nothing shows they are one document, so no status is given.
  if (tree?.success && text?.success && known(a) !== known(b)) return { page: {}, split: false, named }
  return { page: known(b) ? b : a, split: false, named }
}
export const SPLIT_READ_NOTE = "the page changed while it was being read: the tree and the text are from two documents. Read it again."

/** Where a redirect landed, when that is not the address that was asked for. */
/** The title a read carried back (`withTitle`), from the same document as its text or tree. */
export function titleOfRead(read: Result | undefined): string | undefined {
  const title = (read as { title?: unknown } | undefined)?.title
  return read?.success && typeof title === "string" ? title : undefined
}

export function redirectedTo(requested: string, landed?: string): string | undefined {
  if (!landed) return undefined
  const plain = (u: string) => { try { const x = new URL(u); x.hash = ""; return x.href } catch { return u } }
  return plain(landed) === plain(requested) ? undefined : landed
}

export function aggregateReadResults(opts: {
  treeRequested: boolean
  textRequested: boolean
  treeResult?: Result
  textResult?: Result
  full?: boolean
}): ReadAggregate {
  const warnings: string[] = []
  let tree = ""
  let text = ""

  if (opts.treeRequested) {
    if (opts.treeResult?.success) tree = textData(opts.treeResult)
    else if (opts.treeResult?.error) warnings.push(`tree: ${opts.treeResult.error}`)
  }

  if (opts.textRequested) {
    if (opts.textResult?.success) {
      text = textData(opts.textResult)
      // Default text cap is 8,000 chars — large enough to fit a mid-sized
      // page intro without forcing --full. --full unlocks the full 200K
      // cap from the extension side.
      if (!opts.full) text = truncateText(text, TEXT_MAX_CHARS)
    } else if (opts.textResult?.error) {
      warnings.push(`text: ${opts.textResult.error}`)
    }
  }

  const anyRequested = opts.treeRequested || opts.textRequested
  const anySucceeded = (!!tree && opts.treeRequested) || (!!text && opts.textRequested)

  if (anyRequested && !anySucceeded && warnings.length > 0) {
    return { success: false, error: warnings.join("; "), warnings }
  }

  return { success: true, tree: tree || undefined, text: text || undefined, warnings }
}

type ReadTarget = ReturnType<typeof parseElementTarget> | Record<string, never>

export function buildReadTreeAction(opts: {
  target: ReadTarget
  filterMode: string
  includeStyle: boolean
  includeFrames: boolean
  treeFormat?: "verbose" | "compact"
  viewport?: boolean
}): Action {
  const base: Omit<Action, "type"> = {
    depth: 15,
    filter: opts.filterMode,
    maxChars: TREE_MAX_CHARS,
    includeStyle: opts.includeStyle,
    ...(opts.treeFormat === "compact" ? { treeFormat: "compact" } : {}),
    ...(opts.viewport ? { viewport: true } : {})
  }

  if (opts.includeFrames) {
    const action: Action = { type: "frames_read_tree", ...base }
    if ("frameId" in opts.target && typeof opts.target.frameId === "number") {
      action.frameId = opts.target.frameId
    } else if ("ref" in opts.target && typeof opts.target.ref === "string") {
      action.frameId = 0
    }
    if ("index" in opts.target && typeof opts.target.index === "number") action.index = opts.target.index
    if ("ref" in opts.target && typeof opts.target.ref === "string") action.ref = opts.target.ref
    return action
  }

  return { type: "get_a11y_tree", ...base, ...opts.target }
}

// ── interceptor open <url> ──────────────────────────────────────────────────────────

export type TabCreateAction = {
  type: "tab_create"
  url: string
  reuse?: boolean
  reusePolicy?: boolean
  active?: boolean
  prepareOnly?: boolean
}

export function buildTabCreateAction(
  filtered: string[],
  url: string,
  opts?: { policyDefault?: boolean }
): TabCreateAction {
  const action: TabCreateAction = { type: "tab_create", url }
  if (filtered.includes("--reuse") && filtered.includes("--no-reuse")) {
    console.error("error: --reuse conflicts with --no-reuse")
    process.exit(1)
  }
  // --reuse / --no-reuse are the explicit per-call decisions. Without either,
  // `open` (policyDefault) marks the action reuse-undecided via `reusePolicy`
  // and the extension's resolved tabLifecycle policy decides — named groups
  // only. `tab new` never sets policyDefault: it is the ⌘T verb and
  // always creates unless --reuse is passed.
  if (filtered.includes("--reuse")) action.reuse = true
  else if (filtered.includes("--no-reuse")) action.reuse = false
  else if (opts?.policyDefault) action.reusePolicy = true
  // --activate is the explicit opt-in for foregrounding the new tab.
  // Default is background-first; the extension's tab_create handler reads
  // `action.active === true` and only then passes `active: true` to
  // chrome.tabs.create.
  if (filtered.includes("--activate")) action.active = true
  return action
}

export async function runOpen(
  filtered: string[],
  globalTabId?: number,
  jsonMode = false,
  useWs = false,
  contextId?: string
): Promise<void> {
  const url = filtered[1]
  if (!url) {
    console.error("error: interceptor open requires a URL. Usage: interceptor open <url>")
    process.exit(1)
  }

  const treeOnly = filtered.includes("--tree-only")
  const textOnly = filtered.includes("--text-only")
  const markdown = filtered.includes("--markdown")
  const full = filtered.includes("--full")
  const noWait = filtered.includes("--no-wait")
  const wantTitle = filtered.includes("--title")
  const timeoutIdx = filtered.indexOf("--timeout")
  const timeout = timeoutIdx !== -1 ? parseInt(filtered[timeoutIdx + 1]) : 5000
  // `read` honored --tree-format; `open` (the skill's fast path) silently
  // ignored it, so the compact tree was never available where it mattered most.
  const openTreeFormatIdx = filtered.indexOf("--tree-format")
  const openTreeFormat: "verbose" | "compact" =
    openTreeFormatIdx !== -1 && filtered[openTreeFormatIdx + 1] === "compact" ? "compact" : "verbose"

  // Step 1: Create tab (or reuse an existing managed one when --reuse is set,
  // or by policy default for named-group calls)
  const createAction = buildTabCreateAction(filtered, url, { policyDefault: true })
  const createResult = await send(createAction, globalTabId, useWs, contextId)
  if (!createResult.success) {
    output(jsonMode, { success: false, error: createResult.error || "failed to create tab" })
    return
  }
  const dataObj = (typeof createResult.data === "object" && createResult.data) ? createResult.data as Record<string, unknown> : {}
  const tabId = (dataObj.tabId as number) || createResult.tabId || globalTabId
  const reused = dataObj.reused === true

  if (noWait) {
    output(jsonMode, { success: true, data: { tabId, url, reused, message: reused ? "tab reused (no-wait)" : "tab created (no-wait)" } })
    return
  }

  // Step 2: Wait for content script + DOM stability (retry for new tab load)
  const waitDeadline = Date.now() + timeout
  let waitOk = false
  let retryDelay = 50
  let nav: NavInfo | undefined
  while (Date.now() < waitDeadline) {
    try {
      const waitResult = await send({ type: "wait_stable", ms: 200, timeout: Math.min(3000, waitDeadline - Date.now()) }, tabId, useWs, contextId)
      if (waitResult.success) { waitOk = true; break }
    } catch {}
    // The browser's own error page never runs a content script, so the rest
    // of the timeout would be spent waiting for nothing.
    nav = await navStatus(tabId, useWs, contextId)
    if (!nav.inFlight && loadFailure(nav, url)) break
    await Bun.sleep(retryDelay)
    retryDelay = Math.min(retryDelay * 2, 500)
  }
  if (waitOk || !nav) nav = await navStatus(tabId, useWs, contextId)
  const failure = waitOk ? undefined : loadFailure(nav, url)
  if (failure) {
    output(jsonMode, {
      success: false, error: failure,
      data: { tabId, url, ...(nav.status !== undefined ? { status: nav.status } : {}), ...(nav.netError ? { netError: nav.netError } : {}) },
    } as Result)
    return
  }

  // Step 3 & 4: Get tree and/or text. With --title each read also carries the title of the document it read.
  // withPage: each read also carries its document's own HTTP status, address and id.
  const withTitle = wantTitle ? { withPage: true, withTitle: true } : { withPage: true }
  const parts: string[] = []
  let treeData = ""
  let textContent = ""
  let treeResult: Result | undefined
  let textResult: Result | undefined

  const readTree = () => send(
    { type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: TREE_MAX_CHARS, ...(openTreeFormat === "compact" ? { treeFormat: "compact" } : {}), ...(filtered.includes("--viewport") ? { viewport: true } : {}), ...withTitle },
    tabId, useWs, contextId
  )
  const readText = () => send({ type: markdown ? "extract_markdown" : "extract_text", ...textCap(full), ...withTitle }, tabId, useWs, contextId)
  if (!textOnly) treeResult = await readTree()
  if (!treeOnly) textResult = await readText()

  const waitedMs = await waitForHiddenText({
    textResult, tree: treeResult?.success ? textData(treeResult) : undefined, deadline: waitDeadline,
    readText, send: action => send(action, tabId, useWs, contextId),
  })
  // Past the command's own deadline nothing more is asked of the tab: the first read stands, as before.
  if (waitedMs && Date.now() < waitDeadline) {
    // A read that worked is never traded for one that failed.
    const tree = textOnly ? undefined : await readTree()
    if (tree?.success) treeResult = tree
    const text = Date.now() < waitDeadline ? await readText() : undefined
    if (text?.success) textResult = text
  }

  const aggregate = aggregateReadResults({
    treeRequested: !textOnly,
    textRequested: !treeOnly,
    treeResult,
    textResult,
    full
  })

  if (!aggregate.success) {
    output(jsonMode, { success: false, error: aggregate.error || "could not read page" })
    return
  }
  treeData = aggregate.tree || ""
  textContent = aggregate.text || ""

  // The page title, only with --title: a plain open sends and prints what it
  // always did. It comes from the last read, so text and title are one
  // document. An extension from before this leaves it out.
  const title = wantTitle ? titleOfRead(textResult?.success ? textResult : treeResult) : undefined
  // The page that was read says what it answered with and where it is.
  // A status and a landed address are given only when the navigation check answered that nothing is on
  // its way. While the page asked for is still coming, or when the check got no answer, the tab may hold
  // the page before it, and that page's status and address are not the answer to this open (2.1.30 gave
  // none there either). Two reads of two documents are reported as such whatever the check said.
  const read = pageRead(treeResult, textResult)
  const split = read.split
  // An extension from before `withPage` names no document in its reads; its navigation record is then
  // all there is, and it is used as 2.1.30 used it.
  const facts: PageFacts = read.named ? read.page : { ...(typeof nav.status === "number" ? { status: nav.status } : {}), ...(nav.url ? { url: nav.url } : {}) }
  const page: PageFacts = nav.inFlight === false ? facts : {}
  const statusNote = split ? SPLIT_READ_NOTE : httpStatusNote({ status: page.status })
  const finalUrl = redirectedTo(url, page.url)

  if (jsonMode) {
    const result: { success: boolean; data?: unknown; warning?: string } = {
      success: true,
      data: {
        tabId, url, reused, ...(title !== undefined ? { title } : {}), tree: treeData || undefined, text: textContent || undefined,
        ...(page.status !== undefined ? { status: page.status } : {}),
        ...(finalUrl ? { finalUrl } : {}),
      }
    }
    const jsonWarnings = [...(aggregate.warnings ?? []), ...(statusNote ? [statusNote] : [])]
    if (jsonWarnings.length) result.warning = jsonWarnings.join("; ")
    output(jsonMode, result)
    return
  }

  const openWarnings = [...(aggregate.warnings ?? []), ...(statusNote ? [statusNote] : [])]
  if (openWarnings.length) console.error(`warning: ${openWarnings.join("; ")}`)

  // Pretty output
  parts.push(`Tab: ${tabId} | ${url}${reused ? " (reused)" : ""}`)
  if (wantTitle && title !== undefined) parts.push(`Title: ${title || "(the page has no title)"}`)
  if (treeData) {
    parts.push("")
    parts.push(treeData)
  }
  if (textContent && treeData) {
    parts.push("")
    parts.push("---")
  }
  if (textContent) {
    parts.push(textContent)
  }
  console.log(parts.join("\n"))
  const thin = hiddenThinHint(textResult, tabId, textOnly ? undefined : treeData, waitedMs)
  if (thin) console.error(`hint: ${thin}`)

  // Layer C: one rate-limited, opt-out hint to stderr when an agent opens a
  // search engine and no research ledger is active. Information, not coercion —
  // it changes nothing about the command's behavior or output.
  maybeEmitResearchHint(url, filtered)
}

// ── interceptor websearch <query> ───────────────────────────────────────────

const WEBSEARCH_BOOLEAN_FLAGS = new Set([
  "--tree-only", "--text-only", "--markdown", "--full", "--reuse",
  "--no-reuse", "--activate", "--no-wait"
])

export const SEARCH_DEPRECATION_WARNING =
  "warning: 'interceptor search' is deprecated; use 'interceptor websearch' for the web or 'interceptor find' for the current page."

export function webSearchQuery(filtered: string[]): string {
  const parts: string[] = []
  for (let i = 1; i < filtered.length; i++) {
    const token = filtered[i]
    if (WEBSEARCH_BOOLEAN_FLAGS.has(token)) continue
    if (token === "--timeout") { i++; continue }
    if (token.startsWith("--")) continue
    parts.push(token)
  }
  const query = parts.join(" ")
  return query.trim() ? query : ""
}

function resultObject(result: Result): Record<string, unknown> {
  return typeof result.data === "object" && result.data
    ? result.data as Record<string, unknown>
    : {}
}

async function closeNewBlankSearchTab(
  tabId: number,
  useWs: boolean,
  contextId?: string
): Promise<void> {
  const tabsResult = await send({ type: "tab_list" }, undefined, useWs, contextId)
  const tabs = Array.isArray(tabsResult.data) ? tabsResult.data as Array<Record<string, unknown>> : []
  const target = tabs.find(tab => tab.id === tabId)
  const url = typeof target?.url === "string" ? target.url : ""
  if (shouldCloseFailedSearchTab(false, url)) {
    await send({ type: "tab_close", tabId }, tabId, useWs, contextId)
  }
}

export function shouldCloseFailedSearchTab(reused: boolean, url: string): boolean {
  if (reused) return false
  return url === "" || url === "about:blank" || url.startsWith("chrome://newtab")
}

export function webSearchTimeout(filtered: string[]): number | null {
  const timeoutIdx = filtered.indexOf("--timeout")
  if (timeoutIdx === -1) return 5000
  const raw = filtered[timeoutIdx + 1]
  if (!raw || !/^\d+$/.test(raw)) return null
  const timeout = Number(raw)
  return Number.isSafeInteger(timeout) ? timeout : null
}

export async function runWebsearch(
  filtered: string[],
  globalTabId?: number,
  jsonMode = false,
  useWs = false,
  contextId?: string
): Promise<void> {
  const query = webSearchQuery(filtered)
  if (!query) {
    console.error('error: interceptor websearch requires a non-empty query. Usage: interceptor websearch "<query>"')
    process.exit(1)
  }
  if (filtered[0] === "search") {
    console.error(SEARCH_DEPRECATION_WARNING)
  }

  // Check the target browser context before allocating anything. Provider
  // fallback would violate the configured-default-provider contract.
  const capability = await send({ type: "search_capability" }, undefined, useWs, contextId)
  const available = capability.success && resultObject(capability).available === true
  if (!available) {
    output(jsonMode, {
      success: false,
      error: capability.error || "websearch is unavailable in this browser context: chrome.search.query is not exposed; no fallback provider was used"
    })
    return
  }

  const createAction = buildTabCreateAction(filtered, "about:blank", { policyDefault: true })
  createAction.prepareOnly = true
  const createResult = await send(createAction, globalTabId, useWs, contextId)
  if (!createResult.success) {
    output(jsonMode, { success: false, error: createResult.error || "failed to allocate managed search tab" })
    return
  }
  const createData = resultObject(createResult)
  const tabId = (createData.tabId as number) || createResult.tabId || globalTabId
  if (!tabId) {
    output(jsonMode, { success: false, error: "managed search tab allocation returned no tab ID" })
    return
  }
  const reused = createData.reused === true
  const initialUrl = typeof createData.url === "string" ? createData.url : ""

  const searchResult = await send({ type: "search_query", query }, tabId, useWs, contextId)
  if (!searchResult.success) {
    if (!reused) await closeNewBlankSearchTab(tabId, useWs, contextId)
    output(jsonMode, { success: false, error: searchResult.error || "default-provider search failed" })
    return
  }

  const common: Record<string, unknown> = {
    tabId,
    groupId: createData.groupId,
    group: createData.group,
    reused
  }
  if (createData.groupWarning) common.groupWarning = createData.groupWarning

  if (filtered.includes("--no-wait")) {
    output(jsonMode, {
      success: true,
      data: { ...common, query, message: reused ? "search dispatched in reused managed tab (no-wait)" : "search dispatched in managed tab (no-wait)" }
    })
    return
  }

  const treeOnly = filtered.includes("--tree-only")
  const textOnly = filtered.includes("--text-only")
  const markdown = filtered.includes("--markdown")
  const full = filtered.includes("--full")
  const timeout = webSearchTimeout(filtered)
  if (timeout === null) {
    console.error("error: --timeout must be a non-negative integer")
    process.exit(1)
  }
  const deadline = Date.now() + timeout

  // Observe a navigation away from the allocator state when possible. This
  // avoids reading the prior document from a reused tab before the provider
  // navigation commits, while allowing an identical repeated query to proceed.
  const navigationDeadline = Math.min(deadline, Date.now() + 1500)
  while (Date.now() < navigationDeadline) {
    const state = await send({ type: "get_state" }, tabId, useWs, contextId)
    const url = typeof resultObject(state).url === "string" ? resultObject(state).url as string : ""
    if (state.success && url && url !== "about:blank" && url !== initialUrl) break
    await Bun.sleep(100)
  }

  while (Date.now() < deadline) {
    const stable = await send({ type: "wait_stable", ms: 200, timeout: Math.max(1, Math.min(3000, deadline - Date.now())) }, tabId, useWs, contextId)
    if (stable.success) break
    await Bun.sleep(250)
  }

  let treeResult: Result | undefined
  let textResult: Result | undefined
  if (!textOnly) {
    treeResult = await send({ type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: TREE_MAX_CHARS }, tabId, useWs, contextId)
  }
  if (!treeOnly) {
    textResult = await send({ type: markdown ? "extract_markdown" : "extract_text", ...textCap(full) }, tabId, useWs, contextId)
  }
  const aggregate = aggregateReadResults({
    treeRequested: !textOnly,
    textRequested: !treeOnly,
    treeResult,
    textResult,
    full
  })
  if (!aggregate.success) {
    output(jsonMode, { success: false, error: aggregate.error || "search completed but the provider page could not be read" })
    return
  }

  const stateResult = await send({ type: "get_state" }, tabId, useWs, contextId)
  const state = resultObject(stateResult)
  const url = typeof state.url === "string" ? state.url : initialUrl
  const title = typeof state.title === "string" ? state.title : ""
  const data = {
    ...common,
    query,
    url,
    title,
    tree: aggregate.tree,
    text: aggregate.text
  }

  if (jsonMode) {
    const result: { success: boolean; data: unknown; warning?: string } = { success: true, data }
    const warnings = [...(aggregate.warnings || [])]
    if (typeof createData.groupWarning === "string") warnings.unshift(createData.groupWarning)
    if (warnings.length) result.warning = warnings.join("; ")
    console.log(JSON.stringify(result, null, 2))
  } else {
    const warnings = [...(aggregate.warnings || [])]
    if (typeof createData.groupWarning === "string") warnings.unshift(createData.groupWarning)
    if (warnings.length) console.error(`warning: ${warnings.join("; ")}`)
    const parts = [`Tab: ${tabId} | ${title || url}${reused ? " (reused)" : ""}`, url]
    if (aggregate.tree) parts.push("", aggregate.tree)
    if (aggregate.tree && aggregate.text) parts.push("", "---")
    if (aggregate.text) parts.push(aggregate.text)
    console.log(parts.join("\n"))
  }

  maybeEmitResearchHint(url, filtered)
}

// ── interceptor read [ref] ──────────────────────────────────────────────────────────

export async function runRead(
  filtered: string[],
  globalTabId?: number,
  jsonMode = false,
  useWs = false,
  contextId?: string
): Promise<void> {
  const treeOnly = filtered.includes("--tree-only")
  const textOnly = filtered.includes("--text-only")
  const markdown = filtered.includes("--markdown")
  const full = filtered.includes("--full")
  const includeStyle = filtered.includes("--include-style")
  const includeFrames = filtered.includes("--include-frames")
  const filterIdx = filtered.indexOf("--filter")
  const filterMode = filterIdx !== -1 ? filtered[filterIdx + 1] : "interactive"
  const treeFormatIdx = filtered.indexOf("--tree-format")
  const treeFormat: "verbose" | "compact" =
    treeFormatIdx !== -1 && filtered[treeFormatIdx + 1] === "compact" ? "compact" : "verbose"
  const viewport = filtered.includes("--viewport")

  // Check for optional ref argument (skip flags)
  const refArg = filtered[1] && !filtered[1].startsWith("--") ? filtered[1] : undefined
  const target = refArg ? parseElementTarget(refArg) : {}

  const parts: string[] = []
  let treeData = ""
  let textContent = ""
  let treeResult: Result | undefined
  let textResult: Result | undefined
  const readTree = (tab = globalTabId) => send(buildReadTreeAction({ target, filterMode, includeStyle, includeFrames, treeFormat, viewport }), tab, useWs, contextId)
  const readText = (tab = globalTabId) => send({ type: markdown ? "extract_markdown" : "extract_text", ...target, ...textCap(full) }, tab, useWs, contextId)

  if (!textOnly) {
    if (includeFrames) {
      const framesResp = await send(
        buildReadTreeAction({ target, filterMode, includeStyle, includeFrames, treeFormat, viewport }),
        globalTabId, useWs, contextId
      )
      if (framesResp.success && framesResp.data && typeof framesResp.data === "object" && Array.isArray((framesResp.data as { frames?: unknown[] }).frames)) {
        type FrameEntry = { frameId: number; parentFrameId: number; url: string; opaque?: true; error?: string; tree?: string }
        const frames = (framesResp.data as { frames: FrameEntry[] }).frames
        const parts: string[] = []
        for (const frame of frames) {
          const header = frame.frameId === 0
            ? `# frame 0 (top): ${frame.url}`
            : `# frame ${frame.frameId} (parent=${frame.parentFrameId}): ${frame.url}`
          parts.push(header)
          if (frame.opaque) {
            parts.push(`  (opaque/cross-origin — ${frame.error || "unreachable"})`)
          } else if (frame.tree) {
            parts.push(frame.tree)
          }
          parts.push("")
        }
        treeResult = { success: true, data: parts.join("\n").trimEnd(), tabId: framesResp.tabId }
      } else {
        treeResult = framesResp
      }
    } else {
      treeResult = await readTree()
    }
  }

  // The text, the wait and any second read stay on the tab the tree answered
  // from, even if the group's current tab changes meanwhile.
  if (!treeOnly) textResult = await readText(treeResult?.tabId ?? globalTabId)
  const pinned = treeResult?.tabId ?? textResult?.tabId ?? globalTabId
  // Whole-page reads only: one element's own text can rightly be this short.
  const waitedMs = refArg || includeFrames ? 0 : await waitForHiddenText({
    textResult, tree: treeResult?.success ? textData(treeResult) : undefined, deadline: Infinity,
    readText: () => readText(pinned), send: action => send(action, pinned, useWs, contextId),
  })
  if (waitedMs) {
    // A read that worked is never traded for one that failed.
    const tree = textOnly ? undefined : await readTree(pinned)
    if (tree?.success) treeResult = tree
    const text = await readText(pinned)
    if (text.success) textResult = text
  }

  const aggregate = aggregateReadResults({
    treeRequested: !textOnly,
    textRequested: !treeOnly,
    treeResult,
    textResult,
    full
  })

  if (!aggregate.success) {
    output(jsonMode, { success: false, error: aggregate.error || "could not read page" })
    return
  }
  treeData = aggregate.tree || ""
  textContent = aggregate.text || ""

  if (jsonMode) {
    const result: { success: boolean; data?: unknown; warning?: string } = {
      success: true,
      data: { tree: treeData || undefined, text: textContent || undefined }
    }
    if (aggregate.warnings?.length) result.warning = aggregate.warnings.join("; ")
    output(jsonMode, result)
    return
  }

  if (aggregate.warnings?.length) console.error(`warning: ${aggregate.warnings.join("; ")}`)

  if (treeData) parts.push(treeData)
  if (textContent && treeData) {
    parts.push("")
    parts.push("---")
  }
  if (textContent) parts.push(textContent)
  console.log(parts.join("\n"))
  const thin = hiddenThinHint(textResult, treeResult?.tabId ?? textResult?.tabId ?? globalTabId, textOnly ? undefined : treeData, waitedMs)
  if (thin) console.error(`hint: ${thin}`)
}

// ── interceptor act <ref> [value] ───────────────────────────────────────────────────

export async function runAct(
  filtered: string[],
  globalTabId?: number,
  jsonMode = false,
  useWs = false,
  contextId?: string,
  positionalCount?: number
): Promise<void> {
  const normalized = positionalCount === undefined ? normalizeArgsSplit(filtered) : { argv: filtered, positionalCount }
  filtered = normalized.argv
  const positionalEnd = normalized.positionalCount + 1
  const flags = filtered.slice(positionalEnd)
  const ref = filtered[1]
  if (!ref) {
    console.error("error: interceptor act requires a ref. Usage: interceptor act <ref> [value]")
    process.exit(1)
  }

  if (["click", "type", "keys"].includes(ref) && /^e\d+(?:_\d+)?$/.test(filtered[2] ?? "")) {
    output(jsonMode, { success: false, error: `act takes the ref directly. Use interceptor act ${filtered[2]} [value]` })
    return
  }
  const useOs = hasTrustedFlag(flags)
  const append = flags.includes("--append")
  const submit = flags.includes("--submit")
  const noRead = flags.includes("--no-read")
  const wantTree = flags.includes("--tree")
  const untilIdx = flags.indexOf("--until")
  const until = untilIdx !== -1 ? flags[untilIdx + 1] : undefined
  if (untilIdx !== -1 && (until === undefined || until.startsWith("--"))) {
    output(jsonMode, { success: false, error: "act --until requires the text to wait for, e.g. interceptor act e5 --until \"Saved\"" })
    return
  }
  const keysIdx = flags.indexOf("--keys")
  if (keysIdx !== -1 && (flags[keysIdx + 1] === undefined || flags[keysIdx + 1].startsWith("--"))) {
    output(jsonMode, { success: false, error: "act --keys requires a key chord, e.g. interceptor act e5 --keys Enter" })
    return
  }
  // Every value given to --timeout. Another flag's value is that flag's, whatever it looks like
  // (--dialog-text=--timeout is a dialog text).
  const takesValue = new Set<string>([...(FLAG_INVENTORY.value.act ?? []), ...FLAG_INVENTORY.globalValue])
  const timeouts: string[] = []
  for (let i = 0; i < flags.length; i++) {
    if (!takesValue.has(flags[i])) continue
    if (flags[i] === "--timeout") timeouts.push(flags[i + 1] ?? "")
    i++
  }
  // Checked before anything is sent: every wait after the action is derived from it. Every one given
  // is checked, so a malformed one cannot ride in behind a good first one. Any whole number of
  // milliseconds is one, however large: every wait below has its own cap.
  if (timeouts.some(value => !/^\d+$/.test(value))) {
    output(jsonMode, { success: false, error: "act --timeout takes a whole number of milliseconds; nothing was sent" })
    return
  }
  const timeout = timeouts.length ? Number(timeouts[0]) : 2000
  // The page going quiet is waited for no longer than any other wait here.
  const quietTimeout = Math.min(timeout, NAV_WAIT_MAX_MS)
  // --tree-format was accepted here and ignored: the tree always came back verbose.
  const actTreeFormatIdx = flags.indexOf("--tree-format")
  const actTreeFormat = actTreeFormatIdx !== -1 ? flags[actTreeFormatIdx + 1] : undefined
  if (actTreeFormatIdx !== -1 && actTreeFormat !== "compact" && actTreeFormat !== "verbose") {
    output(jsonMode, { success: false, error: "act --tree-format takes compact or verbose" })
    return
  }
  // --dialog accept|dismiss answers a confirm/prompt/alert this action triggers.
  // A background tab gets Cancel from the browser with no trace otherwise.
  const dialogIdx = flags.indexOf("--dialog")
  const dialog = dialogIdx !== -1 ? flags[dialogIdx + 1] : undefined
  if (dialogIdx !== -1 && dialog !== "accept" && dialog !== "dismiss") {
    output(jsonMode, { success: false, error: "act --dialog takes accept or dismiss, e.g. interceptor act e5 --dialog accept" })
    return
  }
  const dialogTextIdx = flags.indexOf("--dialog-text")
  const dialogText = dialogTextIdx !== -1 ? flags[dialogTextIdx + 1] : undefined
  if (dialogTextIdx !== -1 && (dialog !== "accept" || dialogText === undefined)) {
    output(jsonMode, { success: false, error: "act --dialog-text <text> answers a prompt and goes with --dialog accept" })
    return
  }
  const valueArgs = filtered.slice(2, positionalEnd)
  const value = valueArgs.length > 0 ? valueArgs.join(" ") : undefined

  const target = parseElementTarget(ref)
  if (submit && keysIdx !== -1) {
    output(jsonMode, { success: false, error: "act takes --submit or --keys, not both; --submit already does what Enter would" })
    return
  }
  if (submit && target.semantic) {
    output(jsonMode, { success: false, error: "act --submit needs an element ref (e.g. e5); run 'interceptor find \"<label>\"' to get one" })
    return
  }

  if (dialog) {
    const armed = await send({ type: "dialog_arm", policy: dialog, frameId: target.frameId, ...(dialogText !== undefined ? { text: dialogText } : {}) }, globalTabId, useWs, contextId)
    if (!armed.success) {
      output(jsonMode, { success: false, error: `could not set the dialog answer, so nothing was clicked or typed: ${humanizeError(armed.error) ?? "unknown error"}` })
      return
    }
    globalTabId = armed.tabId ?? globalTabId
    if (globalTabId === undefined) {
      output(jsonMode, { success: false, error: "dialog setup did not identify its tab. No action sent. Cleanup unverified." })
      return
    }
  }

  // Step 1: Perform the action (may throw if click navigates the page)
  let actionResult: Result

  try {
  if (keysIdx !== -1) {
    const keys = flags[keysIdx + 1]
    if (useOs) {
      const keyParts = keys.split("+")
      const key = keyParts[keyParts.length - 1]
      const modifiers = keyParts.slice(0, -1)
      actionResult = await send({ type: "os_key", key, modifiers }, globalTabId, useWs, contextId)
    } else {
      // The ref names where the keys go (it used to be ignored).
      actionResult = await send({ type: "send_keys", keys, ...target }, globalTabId, useWs, contextId)
    }
  } else if (submit && value === undefined) {
    actionResult = await send({ type: "submit_form", ...target }, globalTabId, useWs, contextId)
  } else if (value !== undefined) {
    // Type
    if (useOs) {
      actionResult = await send({ type: "os_type", ...target, text: value }, globalTabId, useWs, contextId)
    } else if (target.semantic) {
      actionResult = await send(
        { type: "find_and_type", name: target.semantic.name, role: target.semantic.role, inputText: value, clear: !append },
        globalTabId, useWs, contextId
      )
    } else {
      actionResult = await send(
        { type: "input_text", ...target, text: value, clear: !append },
        globalTabId, useWs, contextId
      )
    }
  } else {
    // Click
    if (useOs) {
      actionResult = await send({ type: "os_click", ...target }, globalTabId, useWs, contextId)
    } else if (target.semantic) {
      actionResult = await send(
        { type: "find_and_click", name: target.semantic.name, role: target.semantic.role },
        globalTabId, useWs, contextId
      )
    } else {
      actionResult = await send({ type: "click", ...target }, globalTabId, useWs, contextId)
    }
  }

  // A group may choose another tab between steps. Submit and inspect only the one that answered.
  globalTabId ??= actionResult.tabId
  if (submit && value !== undefined && actionResult!.success) {
    actionResult = await send({ type: "submit_form", ...target }, globalTabId, useWs, contextId)
  }
  } catch (err) {
    actionResult = { success: false, error: (err as Error).message, deliveryAttempted: !(err instanceof ActionValidationError) }
  }

  // Restore page dialogs before waiting for navigation, even if delivery failed.
  let dialogs: DialogRecord[] | undefined
  let dialogWarning: string | undefined
  if (dialog) {
    const collected = await send({ type: "dialog_collect", frameId: target.frameId }, globalTabId, useWs, contextId)
    const list = (collected.data as { dialogs?: unknown } | undefined)?.dialogs
    if (collected.success && Array.isArray(list)) dialogs = list as DialogRecord[]
    else dialogWarning = `Dialog results and cleanup unverified: ${collected.error ?? "missing report"}. Check the page before retrying.`
  }
  const dialogData = dialogs ? { dialogs } : dialogWarning ? { dialogWarning } : {}

  if (!actionResult!.success) {
    const errMsg = [humanizeError(actionResult!.error) || "action failed", dialogWarning].filter(Boolean).join(". ")
    const nothingHappened = actionResult!.deliveryAttempted === false || actionResult!.delivered === false
    output(jsonMode, {
      success: false,
      error: nothingHappened ? errMsg : `${errMsg.replace(/[.\s]+$/, "")}. Delivery is unverified; read the target before retrying.`,
      ...(actionResult!.delivered === false ? { delivered: false } : {}),
      data: actionResult!.data,
    } as Result)
    return
  }

  // --until waits even with --no-read: that flag skips only the read after it.
  // The condition's own default is 10 s; an explicit --timeout wins.
  let untilNote: string | undefined
  if (until !== undefined) {
    try {
      // No longer than a request is kept alive: a longer wait would end as a transport error, not as "did not appear".
      const waited = await send({ type: "wait_condition", kind: "text", text: until, timeout: Math.min(timeouts.length ? timeout : 10_000, NAV_WAIT_MAX_MS) }, globalTabId, useWs, contextId)
      untilNote = waited.success ? `"${until}" appeared` : `"${until}" did not appear: ${humanizeError(waited.error) ?? "timed out"}`
    } catch (err) {
      untilNote = `"${until}" could not be checked: ${(err as Error).message}`
    }
  }

  if (noRead) {
    const data = jsonMode
      ? (!untilNote && !dialog ? "ok" : { action: "ok", ...(untilNote ? { until: untilNote } : {}), ...dialogData })
      : ["ok", ...(untilNote ? [`--- until: ${untilNote} ---`] : []), ...(dialogs ? [formatDialogs(dialogs)] : []), ...(dialogWarning ? [dialogWarning] : [])].join("\n")
    output(jsonMode, { success: true, data })
    return
  }

  // Typed into a field whose form is the obvious next step.
  const hint = value !== undefined && !submit && keysIdx === -1 && !useOs &&
    (actionResult!.data as { submittable?: unknown } | undefined)?.submittable === true
    ? `the field is in a form: add --submit to submit it (interceptor act ${ref} "<text>" --submit)`
    : undefined

  // Step 2: Wait for DOM stability (may fail if page navigated)
  let treeResult: Result = { success: false }
  let diffResult: Result = { success: false }
  let nav: NavInfo = {}
  // A navigation check that got no answer: the page is read all the same, as 2.1.30 read it, and this is
  // said once, at the moment it happens, so that no later outcome can drop it.
  let uncheckedNoted = false
  const noteUnchecked = (n: NavInfo) => {
    if (n.unchecked === undefined || uncheckedNoted) return
    uncheckedNoted = true
    console.error(`note: the navigation check got no answer (${humanizeError(n.unchecked) ?? n.unchecked}); this may still be the page from before the action`)
  }
  const navWait = Math.min(Math.max(timeout, NAV_WAIT_MS), NAV_WAIT_MAX_MS)
  const pendingNavigation = () => output(jsonMode, { success: true, data: {
    action: "delivered", verified: false, ...dialogData,
    note: "The navigation has not settled. Read the target before retrying.",
  } })
  try {
    await send({ type: "wait_stable", ms: 200, timeout: quietTimeout }, globalTabId, useWs, contextId)

    // The action may have started a navigation whose server has not answered
    // yet (a form submit, a slow link). The old page is quiet meanwhile, and a
    // read of it reported "same page" after a submit that navigated.
    nav = await navStatus(globalTabId, useWs, contextId, navWait)
    noteUnchecked(nav)
    if (nav.inFlight || nav.timedOut) return pendingNavigation()
    if (nav.navigated) await send({ type: "wait_stable", ms: 200, timeout: quietTimeout }, globalTabId, useWs, contextId)

    // Step 3: diff BEFORE the tree read. The tree read caches a fresh
    // snapshot, so a diff after it compared the page with itself and was
    // always empty. Now it compares with the agent's last
    // read of this page.
    diffResult = await send({ type: "diff" }, globalTabId, useWs, contextId)
    const readTree = () => send(
      { type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: TREE_MAX_CHARS, withPage: true, ...(actTreeFormat === "compact" ? { treeFormat: "compact" } : {}) },
      globalTabId, useWs, contextId
    )
    treeResult = await readTree()
    if (!treeResult.success && isChromeMessagingError(treeResult.error)) {
      // The action started a navigation: the old document's content script
      // answered for the last time and Chrome closed the channel. Wait for
      // the new document to settle and read it once more instead of handing
      // the agent Chrome's "message port closed" text (276 results, 2026-09-10).
      await send({ type: "wait_stable", ms: 200, timeout: quietTimeout }, globalTabId, useWs, contextId)
      treeResult = await readTree()
    }

    // A click that changed nothing may still have started a navigation: a
    // form's submit is queued, and on a page that was already quiet the check
    // above ran before the browser had the request. Look once more, a moment
    // later, before calling it the same page. Only this no-change case pays for it.
    const newRefs = Array.isArray(treeResult.treeAdded) && treeResult.treeAdded.length > 0
    if (treeResult.success && !newRefs && !nav.navigated && !opensNewPage(diffResult) && formatActChanges(diffResult)[0] === "no visible changes") {
      await Bun.sleep(NAV_START_GRACE_MS)
      const late = await navStatus(globalTabId, useWs, contextId, navWait)
      noteUnchecked(late)
      if (late.inFlight || late.timedOut) return pendingNavigation()
      if (late.navigated) {
        nav = late
        await send({ type: "wait_stable", ms: 200, timeout: quietTimeout }, globalTabId, useWs, contextId)
      }
      // Read again either way: a fast server may have finished the whole load inside that moment.
      diffResult = await send({ type: "diff" }, globalTabId, useWs, contextId)
      const reread = await readTree()
      if (reread.success || !isChromeMessagingError(reread.error)) treeResult = reread
      else {
        await send({ type: "wait_stable", ms: 200, timeout: quietTimeout }, globalTabId, useWs, contextId)
        treeResult = await readTree()
      }
    }
  } catch (err) {
    treeResult = { success: false, error: (err as Error).message }
  }
  if (!treeResult.success) {
    const failedLoad = nav.navigated ? loadFailure(nav, "") : undefined
    const reason = (humanizeError(treeResult.error) ?? "unknown error").replace(/[.\s]+$/, "")
    const note = failedLoad
      ? `The action was delivered and the page it led to did not load: ${failedLoad}.`
      : `Post-action read unavailable: ${reason}. Read the target to verify its state.`
    output(jsonMode, { success: true, data: { action: "delivered", verified: false, note, ...dialogData } })
    return
  }

  const treeData = textData(treeResult)
  const diffData = textData(diffResult)

  // A new page has no diff to show, so `act` reads it the way `open` does.
  const textRead = opensNewPage(diffResult)
    ? await send({ type: "extract_text", withPage: true, ...textCap(false) }, globalTabId, useWs, contextId)
    : undefined
  const textContent = textRead ? truncateText(textData(textRead), TEXT_MAX_CHARS) : ""
  // The page the action was waited onto says what it answered with: the note is that read's own.
  // If the tree and the text turn out to be two documents, there is no one status to report.
  const { page, split, named } = pageRead(treeResult, textRead)
  // (An extension from before `withPage` names no document; its navigation record's status is used, as in 2.1.30.)
  const actStatusNote = split ? SPLIT_READ_NOTE : nav.navigated ? httpStatusNote({ status: named ? page.status : nav.status }) : undefined
  if (actStatusNote) console.error(`warning: ${actStatusNote}`)

  if (jsonMode) {
    output(jsonMode, {
      success: true,
      data: { tree: treeData || undefined, diff: diffData || NO_DIFF, text: textContent || undefined, ...(untilNote ? { until: untilNote } : {}), ...dialogData },
      ...(hint ? { hint } : {}),
    } as Result)
    return
  }

  console.log(formatActOutput({
    treeData, diffResult, textContent, submit, wantTree,
    treeAdded: treeResult.treeAdded,
    untilNote,
  }))
  if (dialogs) console.log(`\n${formatDialogs(dialogs)}`)
  if (dialogWarning) console.error(`warning: ${dialogWarning}`)
  if (hint) console.error(`hint: ${hint}`)
}

/**
 * act's text output. A same-page action prints what changed and
 * the ref lines it revealed, not the whole tree (an act after a link click
 * used to return a 50K tree). The tree prints after a navigation, with --tree,
 * or when an older extension cannot say which lines are new.
 */
export function formatActOutput(o: {
  treeData: string
  diffResult: Result
  textContent: string
  submit: boolean
  wantTree: boolean
  treeAdded?: unknown
  untilNote?: string
}): string {
  const navigated = opensNewPage(o.diffResult)
  const added = Array.isArray(o.treeAdded) ? (o.treeAdded as unknown[]).map(String) : null
  const showTree = navigated || o.wantTree || added === null
  const parts: string[] = []
  if (showTree && o.treeData) parts.push(o.treeData, "")
  if (o.untilNote) parts.push(`--- until: ${o.untilNote} ---`)
  const changes = formatActChanges(o.diffResult)
  if (showTree && added?.length && changes[0] === "no visible changes") changes[0] = "accessibility tree changed"
  // submit_form returns before the server answers, so the old page can still be here.
  if (o.submit && changes[0] === "no visible changes") changes[0] = "no visible changes yet; the form may still be submitting, so read the page before submitting again"
  if (!showTree && added && added.length) {
    if (changes[0] === "no visible changes") changes.length = 0
    const changedRefs = new Set(changes.map(l => l.match(/^\s*~ (e\d+(?:_\d+)?)/)?.[1]).filter(Boolean))
    // A compact line starts with its depth markers (">>[e5|button|Save]").
    // A changed ref is listed above already, unless its line now says where to upload: that is what to do next.
    const fresh = added.filter(l => !changedRefs.has(l.match(/^>*\[(e\d+(?:_\d+)?)/)?.[1] ?? "") || / upload="|\|upload\]$/.test(l))
    if (fresh.length) {
      changes.push("new on the page:")
      for (const line of fresh.slice(0, ACT_CHANGE_LINES)) changes.push(`  ${line}`)
      if (fresh.length > ACT_CHANGE_LINES) changes.push(`  … ${fresh.length - ACT_CHANGE_LINES} more (interceptor read)`)
    }
    if (!changes.length) changes.push("no visible changes")
  }
  parts.push("--- changes ---", ...changes)
  if (!showTree) {
    // Only claim old refs still work when the action removed none of them:
    // a re-rendered list removes and re-adds its items under new refs.
    const removedRefs = Array.isArray((o.diffResult.data as { removed?: unknown } | undefined)?.removed) && ((o.diffResult.data as { removed: unknown[] }).removed.length > 0)
    parts.push("", removedRefs
      ? "(same page: refs listed as removed are gone, use the new ones above; pass --tree for the whole tree)"
      : "(same page: refs from your last read still work; pass --tree for the whole tree)")
  }
  if (o.textContent) parts.push("", "---", o.textContent)
  return parts.join("\n")
}

// No earlier read of this page, so nothing was compared. `changes: null` keeps
// the shape for scripts that parse it without claiming the page is unchanged.
const NO_DIFF = JSON.stringify({ changes: null, added: [], removed: [], changed: [], note: "no earlier read of this page to compare" }, null, 2)

function opensNewPage(diffResult: Result): boolean {
  return !(diffResult.success && diffResult.data && typeof diffResult.data === "object")
}

const ACT_CHANGE_LINES = 20

/**
 * `act`'s change report in plain lines (it was the
 * diff's JSON). Text lines come from extensions that report them; an older
 * extension shows element changes only.
 */
export function formatActChanges(diffResult: Result): string[] {
  const d = opensNewPage(diffResult) ? null : diffResult.data as Record<string, unknown>
  if (!d) return ["(no earlier read of this page to compare; the action may have opened a new page)"]
  const list = (k: string) => Array.isArray(d[k]) ? (d[k] as unknown[]).map(String) : []
  const out: string[] = []
  const group = (title: string, lines: string[], total: number, prefix = "") => {
    if (lines.length === 0) return
    out.push(`${title}:`)
    for (const line of lines.slice(0, ACT_CHANGE_LINES)) out.push(`  ${prefix}${line}`)
    if (total > ACT_CHANGE_LINES) out.push(`  … ${total - ACT_CHANGE_LINES} more`)
  }
  const textAdded = list("textAdded"), textRemoved = list("textRemoved")
  group("text added", textAdded, typeof d.textAddedTotal === "number" ? d.textAddedTotal : textAdded.length, "+ ")
  group("text removed", textRemoved, typeof d.textRemovedTotal === "number" ? d.textRemovedTotal : textRemoved.length, "- ")
  for (const [title, key] of [["elements added", "added"], ["elements removed", "removed"], ["changed", "changed"]] as const) {
    const lines = list(key)
    group(title, lines, lines.length)
  }
  return out.length ? out : ["no visible changes"]
}

// ── interceptor inspect ─────────────────────────────────────────────────────────────

export async function runInspect(
  filtered: string[],
  globalTabId?: number,
  jsonMode = false,
  useWs = false,
  contextId?: string
): Promise<void> {
  const netOnly = filtered.includes("--net-only")
  const limitIdx = filtered.indexOf("--limit")
  const limit = limitIdx !== -1 ? parseInt(filtered[limitIdx + 1]) : 10
  const filterIdx = filtered.indexOf("--filter")
  const filterPattern = filterIdx !== -1 ? filtered[filterIdx + 1] : undefined

  const parts: string[] = []
  let treeData = ""
  let textContent = ""

  // --tree-format was accepted here and ignored.
  const inspectTreeFormatIdx = filtered.indexOf("--tree-format")
  const inspectTreeFormat = inspectTreeFormatIdx !== -1 ? filtered[inspectTreeFormatIdx + 1] : undefined
  if (inspectTreeFormatIdx !== -1 && inspectTreeFormat !== "compact" && inspectTreeFormat !== "verbose") {
    output(jsonMode, { success: false, error: "inspect --tree-format takes compact or verbose" })
    return
  }

  if (!netOnly) {
    const treeResult = await send(
      { type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: TREE_MAX_CHARS, ...(inspectTreeFormat === "compact" ? { treeFormat: "compact" } : {}) },
      globalTabId, useWs, contextId
    )
    treeData = textData(treeResult)

    const textResult = await send({ type: "extract_text" }, globalTabId, useWs, contextId)
    textContent = truncateText(textData(textResult), 2000)
  }

  const netLogResult = await send(
    { type: "net_log", filter: filterPattern, limit },
    globalTabId, useWs, contextId
  )
  const netHeadersResult = await send(
    { type: "net_headers", filter: filterPattern },
    globalTabId, useWs, contextId
  )

  const netLogData = textData(netLogResult)
  const netHeadersData = textData(netHeadersResult)

  if (jsonMode) {
    output(jsonMode, {
      success: true,
      data: {
        tree: treeData || undefined,
        text: textContent || undefined,
        netLog: netLogResult.success ? netLogResult.data : undefined,
        netHeaders: netHeadersResult.success ? netHeadersResult.data : undefined
      }
    })
    return
  }

  if (treeData) parts.push(treeData)
  if (textContent) {
    parts.push("")
    parts.push("--- text ---")
    parts.push(textContent)
  }
  if (netLogData) {
    parts.push("")
    parts.push("--- network log ---")
    parts.push(netLogData)
  }
  if (netHeadersData) {
    parts.push("")
    parts.push("--- request headers ---")
    parts.push(netHeadersData)
  }
  console.log(parts.join("\n"))
}

// ── helpers ──────────────────────────────────────────────────────────────────

function output(jsonMode: boolean, result: { success: boolean; error?: string; data?: unknown }): void {
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2))
    // Issue #237: JSON callers get the envelope AND a non-zero exit on failure,
    // matching the text branch below and the generic-action path in cli/index.ts.
    if (!result.success) process.exitCode = 1
  } else if (!result.success) {
    console.error(`error: ${result.error}`)
    const hint = (result.data as { hint?: unknown } | undefined)?.hint
    if (typeof hint === "string" && hint) console.error(`hint: ${hint}`)
    process.exit(1)
  } else if (typeof result.data === "string") {
    console.log(result.data)
  } else if (result.data) {
    console.log(JSON.stringify(result.data, null, 2))
  } else {
    console.log("ok")
  }
}

// ── Dispatcher ───────────────────────────────────────────────────────────────

export async function runCompoundCommand(
  cmd: string,
  filtered: string[],
  opts: { jsonMode?: boolean; useWs?: boolean; globalTabId?: number; anyTab?: boolean; contextId?: string; positionalCount?: number }
): Promise<void> {
  anyTabForCompound = opts.anyTab === true
  switch (cmd) {
    case "open":    return runOpen(filtered, opts.globalTabId, opts.jsonMode, opts.useWs, opts.contextId)
    case "websearch":
    case "search":  return runWebsearch(filtered, opts.globalTabId, opts.jsonMode, opts.useWs, opts.contextId)
    case "read":    return runRead(filtered, opts.globalTabId, opts.jsonMode, opts.useWs, opts.contextId)
    case "act":     return runAct(filtered, opts.globalTabId, opts.jsonMode, opts.useWs, opts.contextId, opts.positionalCount)
    case "inspect":  return runInspect(filtered, opts.globalTabId, opts.jsonMode, opts.useWs, opts.contextId)
    default:
      console.error(`error: unknown compound command '${cmd}'`)
      process.exit(1)
  }
}
