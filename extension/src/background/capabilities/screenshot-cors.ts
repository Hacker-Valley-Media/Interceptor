// screenshot-cors.ts
//
// Session DNR rule that grants CORS clearance to subresource fetches while a
// DOM-render screenshot is in flight. Same shape as the CSP bypass rule in
// evaluate.ts: ONE rule with a fixed id whose `condition.tabIds` lists every
// tab with a capture in progress (issue #357). The old per-tab id
// `920_000 + tabId` left the signed 32-bit range Chrome accepts once tab ids
// passed 2,146,563,647, and Chromium tab ids start at a random point and only
// grow, so some users crossed it for good.
//
// Lifecycle:
//   await installScreenshotCorsRule(tabId)
//   try { ... do the screenshot ... }
//   finally { await uninstallScreenshotCorsRule(tabId) }
//
// Blast radius:
//   - tabIds: only the tabs being screenshotted are affected, only while
//     their capture runs.
//   - resourceTypes: image, font, media, stylesheet, xmlhttprequest — only
//     subresources the screenshot library re-fetches. main_frame and sub_frame
//     are intentionally excluded so the page's own CSP / COEP / frame-options
//     behavior is not modified.
//   - Session rule (not dynamic): in memory only, gone when the browser quits.
//     session-rules.ts removes it (and per-tab rules from 2.1.18 and earlier)
//     at service-worker start and drops closed tabs from it.
//   - Safari: no rule at all. WebKit does not enforce tabIds and does not
//     apply response-header edits (tabScopedSessionRulesSupported()).
//
// Tradeoff:
//   - `Access-Control-Allow-Credentials` is removed (not set to "false")
//     because spec-compliant browsers reject `ACAO: *` paired with
//     `ACAC: true`. Sites with credentialed cross-origin XHRs in flight
//     during the screenshot will see those requests behave as Origin-
//     restricted for the duration of the capture.

import { SCREENSHOT_CORS_RULE_ID, tabScopedSessionRulesSupported, withSessionRules } from "../session-rules"

export { SCREENSHOT_CORS_RULE_ID }

export function buildScreenshotCorsRule(tabIds: number[]): chrome.declarativeNetRequest.Rule {
  return {
    id: SCREENSHOT_CORS_RULE_ID,
    priority: 10,
    action: {
      type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
      responseHeaders: [
        { header: "access-control-allow-origin", operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value: "*" },
        { header: "access-control-allow-credentials", operation: "remove" as chrome.declarativeNetRequest.HeaderOperation },
        { header: "cross-origin-resource-policy", operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value: "cross-origin" }
      ]
    },
    condition: {
      tabIds,
      resourceTypes: [
        "image" as chrome.declarativeNetRequest.ResourceType,
        "font" as chrome.declarativeNetRequest.ResourceType,
        "media" as chrome.declarativeNetRequest.ResourceType,
        "stylesheet" as chrome.declarativeNetRequest.ResourceType,
        "xmlhttprequest" as chrome.declarativeNetRequest.ResourceType
      ]
    }
  }
}

/**
 * Add or remove one tab from the shared rule. Runs inside withSessionRules and
 * reads the stored rule every time, so a tab another writer removed (a closed
 * tab) is never written back from stale memory. The rule is deleted when its
 * last tab leaves (DNR rejects an empty tabIds list).
 */
function setMembership(tabId: number, member: boolean): Promise<void> {
  return withSessionRules(async () => {
    const dnr = chrome.declarativeNetRequest
    // Same fallback as the CSP rule: a runtime without getSessionRules gets a
    // rule for this tab alone.
    const rules = typeof dnr.getSessionRules === "function" ? await dnr.getSessionRules() : []
    const current = rules.find(rule => rule.id === SCREENSHOT_CORS_RULE_ID)?.condition?.tabIds ?? []
    if (current.includes(tabId) === member) return
    const next = member ? [...current, tabId] : current.filter(id => id !== tabId)
    await dnr.updateSessionRules({
      removeRuleIds: [SCREENSHOT_CORS_RULE_ID],
      addRules: next.length ? [buildScreenshotCorsRule(next)] : []
    })
  })
}

// Per-tab refcount. Two concurrent screenshots of the SAME tab share its
// membership; without the count, the first to finish would remove the tab
// while the second still fetches subresources, and that render would lose
// ACAO:*. `ready` is the first acquire's write: a second acquire waits for it
// instead of rendering before the rule exists. Different tabs are independent.
const corsRuleRefs = new Map<number, { count: number; ready: Promise<void> }>()

export async function installScreenshotCorsRule(tabId: number): Promise<void> {
  if (!tabScopedSessionRulesSupported()) return
  let entry = corsRuleRefs.get(tabId)
  if (entry) entry.count++
  else corsRuleRefs.set(tabId, entry = { count: 1, ready: setMembership(tabId, true) })
  try {
    await entry.ready
  } catch (err) {
    // Undo only THIS acquire. Callers place install outside their
    // try/finally, so a throw here means uninstall won't run for it.
    if (--entry.count <= 0 && corsRuleRefs.get(tabId) === entry) corsRuleRefs.delete(tabId)
    throw err
  }
}

export async function uninstallScreenshotCorsRule(tabId: number): Promise<void> {
  if (!tabScopedSessionRulesSupported()) return
  const entry = corsRuleRefs.get(tabId)
  if (!entry) return
  // Only the LAST concurrent operation on this tab removes it from the rule.
  if (--entry.count > 0) return
  corsRuleRefs.delete(tabId)
  try {
    await setMembership(tabId, false)
  } catch {
    // best-effort teardown — never let a cleanup failure mask the original
    // screenshot result
  }
}
