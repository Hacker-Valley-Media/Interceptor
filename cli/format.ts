/**
 * cli/format.ts — output formatting helpers
 */

import { normalizeRefArg } from "./parse"
import type { DaemonResult } from "./transport"

// Replace CSP-blocked-eval errors with an actionable structured message and
// strip the leaked chrome-extension://<id> URL. Sites with strict CSPs that
// block unsafe-eval (LinkedIn, github.com, banking portals, most SaaS
// dashboards) hit this path routinely; the raw Chrome error is verbose and
// gives no guidance.
export function rewriteCspEvalError(raw: string | undefined): string | undefined {
  if (!raw) return raw
  const cspPatterns = [
    /content security policy.*(?:script-src|unsafe-eval|eval)/i,
    /(?:'unsafe-eval'|unsafe-eval).*not.*allowed.*source.*script/i,
    /refused to (?:create|evaluate).*string.*javascript/i,
    /(?:eval|evaluating a string).*(?:not.*allowed|content security)/i,
  ]
  if (!cspPatterns.some(re => re.test(raw))) return raw
  return [
    "page CSP blocks eval.",
    "Use 'interceptor html <ref>', 'interceptor read', 'interceptor text <ref>',",
    "or 'interceptor find \"<query>\"' for structured-tree access instead.",
  ].join("\n  ")
}

// Chrome's messaging errors leak through when a click starts a navigation (the
// content script that would answer is torn down with the old document) or when
// the extension's service worker was replaced mid-request. 276 agent results in
// the 2026-09-10 session review carried the raw text. Substitute the fragment
// (composed messages keep their context) and name the recovery once.
const CHROME_MESSAGING_FRAGMENTS: Array<[RegExp, string]> = [
  [/\bThe message port closed before a response was received\.?/i, "the page navigated or reloaded before it answered"],
  [/\bA listener indicated an asynchronous response by returning true, but the message channel closed before a response was received\.?/i, "the page navigated or reloaded before it answered"],
  [/\bmessage channel is closed\.?/i, "the page navigated or reloaded before it answered"],
  [/\bCould not establish connection\. Receiving end does not exist\.?/i, "no content script answered in that tab (still loading, or a page Interceptor cannot inject into)"],
]

export function isChromeMessagingError(raw: string | undefined): boolean {
  return !!raw && CHROME_MESSAGING_FRAGMENTS.some(([re]) => re.test(raw))
}

export function rewriteChromeMessagingError(raw: string | undefined): string | undefined {
  if (!raw) return raw
  let out = raw
  let hit = false
  for (const [re, text] of CHROME_MESSAGING_FRAGMENTS) {
    if (re.test(out)) { out = out.replace(re, text); hit = true }
  }
  if (!hit) return raw
  return `${out.replace(/[.\s]+$/, "")}. Run 'interceptor read' for the current page state before retrying.`
}

// A CDP selector can travel in ref. Only correct a page refusal naming that same target.
export function explainInvalidRef(result: DaemonResult, ref: unknown): boolean {
  const raw = result.error
  if (result.success || typeof ref !== "string" || typeof raw !== "string") return false
  const label = /^stale element \[(.+)\] \u2014 (?:run interceptor state to refresh|it is no longer in the DOM, so nothing was [a-z -]+\. Run 'interceptor read' for fresh refs\.)$/s.exec(raw)?.[1]
  if (label !== ref || /^(?:e\d+(?:_\d+)?|-?\d+)$/.test(normalizeRefArg(label))) return false
  result.error = `'${label}' is not an element ref. Copy a ref from the tree without brackets (e5). ` +
    'Use role:name where supported. Find a ref with interceptor find "<text>" or interceptor query "<css>".'
  const diagnostics = (result.data as { diagnostics?: { reason?: unknown; suggestion?: unknown } } | undefined)?.diagnostics
  if (diagnostics?.reason === raw) {
    diagnostics.reason = result.error
    if (diagnostics.suggestion === "try: interceptor click --trusted " + ref) {
      diagnostics.suggestion = 'try: interceptor find "<text>"'
    }
  }
  return true
}

export function humanizeError(raw: string | undefined): string | undefined {
  return rewriteChromeMessagingError(rewriteCspEvalError(raw))
}

export function formatState(data: {
  url: string
  title: string
  elementTree: string
  focused?: string
  staticText?: string
  scrollPosition: { y: number; height: number; viewportHeight: number }
  tabId: number
}) {
  const scroll = data.scrollPosition
  let out = `url: ${data.url}\ntitle: ${data.title}\nscroll: ${scroll.y}/${scroll.height} (vh:${scroll.viewportHeight})\ntab: ${data.tabId}\nfocused: ${data.focused || "none"}\n\n${data.elementTree}`
  if (data.staticText) {
    out += `\n---\n${data.staticText}`
  }
  return out
}

export function formatTabs(tabs: { id: number; url: string; title: string; active: boolean }[]) {
  return tabs.map(t => `${t.active ? "*" : " "} ${t.id}  ${t.url}  ${t.title}`).join("\n")
}

export function formatCookies(cookies: { name: string; value: string; domain: string; path: string }[]) {
  return cookies.map(c => `${c.domain}${c.path}  ${c.name}=${c.value}`).join("\n")
}

export function formatFind(data: {
  text?: { total: number; returned: number; truncated?: boolean; matches: Array<{ frameId?: number; start: number; matchedText: string; snippet: string }> }
  elements?: { total: number; returned: number; truncated?: boolean; matches: Array<{ frameId?: number; refId: string; role: string; name: string; score: number }> }
  frames?: Array<{ frameId: number; opaque?: true; error?: string }>
}): string {
  const lines: string[] = []
  if (data.text) {
    lines.push(`TEXT (${data.text.returned}/${data.text.total}${data.text.truncated ? ", truncated, raise --limit N" : ""})`)
    for (const match of data.text.matches) {
      const frame = match.frameId !== undefined ? ` frame=${match.frameId}` : ""
      lines.push(`- [${match.start}]${frame} ${match.snippet}`)
    }
    if (data.text.returned === 0) lines.push("- no matches")
  }
  if (data.elements) {
    if (lines.length) lines.push("")
    lines.push(`ELEMENTS (${data.elements.returned}/${data.elements.total}${data.elements.truncated ? ", truncated, raise --limit N" : ""})`)
    for (const match of data.elements.matches) {
      const frame = match.frameId !== undefined ? ` frame=${match.frameId}` : ""
      lines.push(`- [${match.refId}] ${match.role} \"${match.name}\" score=${match.score}${frame}`)
    }
    if (data.elements.returned === 0) lines.push("- no matches")
    if (data.text?.total && data.elements.total === 0) lines.push('Get a ref with interceptor query "<css>".')
  }
  const opaque = data.frames?.filter(frame => frame.opaque) || []
  if (opaque.length) {
    if (lines.length) lines.push("")
    lines.push("UNREACHABLE FRAMES")
    for (const frame of opaque) lines.push(`- frame=${frame.frameId}: ${frame.error || "unreachable"}`)
  }
  return lines.join("\n") || "no matches"
}

export function formatResult(result: { success: boolean; error?: string; data?: unknown; warning?: string }, jsonMode: boolean): string {
  if (jsonMode) return JSON.stringify(result, null, 2)

  if (!result.success) {
    const cleaned = humanizeError(result.error)
    const lines = [`error: ${cleaned}`]
    // A refusal's `data.hint` is the actionable part (the trusted-input
    // foreground guard names the background-safe path there); text mode is
    // what agents read, so it must not stay JSON-only.
    const hint = (result.data as { hint?: unknown } | undefined)?.hint
    if (typeof hint === "string" && hint.length > 0) lines.push(`hint: ${hint}`)
    // A failed result can carry a side-effect disclosure too (the CSP recovery
    // that reloaded the tab and still failed); it is as important as on success.
    if (result.warning) lines.push(`warning: ${result.warning}`)
    return lines.join("\n")
  }
  let body: string
  if (result.data === undefined || result.data === null) body = "ok"
  else if (typeof result.data === "string") body = result.data
  else if (typeof result.data === "number" || typeof result.data === "boolean") body = String(result.data)
  else body = JSON.stringify(result.data, null, 2)
  // Handlers put actionable hints (trusted-retry suggestions, side-effect
  // disclosures) in `warning`; dropping it in text mode hid them from every
  // non-JSON caller.
  return result.warning ? `${body}\nwarning: ${result.warning}` : body
}

/**
 * On success, stdout carries only the value and the
 * warning goes to stderr, so a caller that reads stdout never gets
 * "warning: …" mixed into a value it types back. Errors keep their block on
 * stdout, and --json keeps the warning inside the object.
 */
export function printResult(result: { success: boolean; error?: string; data?: unknown; warning?: string }, jsonMode: boolean): void {
  if (!jsonMode && result.success && result.warning) {
    console.log(formatResult({ ...result, warning: undefined }, false))
    console.error(`warning: ${result.warning}`)
    return
  }
  console.log(formatResult(result, jsonMode))
}
