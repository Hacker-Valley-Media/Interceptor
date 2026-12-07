// Session-scoped declarativeNetRequest rules (the CSP bypass, the screenshot
// CORS rule) target tabs by `condition.tabIds`. Session rules live until the
// browser quits, and an unpacked reload, even one that changes the version,
// keeps them (issue #317). So the extension removes closed tabs from them
// itself: when a tab closes, and at every service-worker start for anything a
// dropped event or an older version left behind. Every write to these rules
// goes through withSessionRules.

type Rule = chrome.declarativeNetRequest.Rule

/**
 * The screenshot CORS rule (capabilities/screenshot-cors.ts). One fixed id with
 * a tab list (issue #357): `920_000 + tabId`, used through 2.1.18, left the
 * signed 32-bit range DNR accepts once tab ids passed 2,146,563,647.
 */
export const SCREENSHOT_CORS_RULE_ID = 920_000

let queue: Promise<unknown> = Promise.resolve()

// WebKit (Safari) echoes `condition.tabIds` back from getSessionRules but does
// not enforce it, and it accepts response-header edits without applying them
// (measured on macOS 27 WebKit). A rule meant for one tab is either inert or
// acts on every tab, so the Safari worker turns tab-scoped session rules off
// at startup.
let tabScopedRules = true

/** Called by the Safari worker before the action router starts. */
export function disableTabScopedSessionRules(): void {
  tabScopedRules = false
}

/** False where the browser does not honor `condition.tabIds` (Safari). */
export function tabScopedSessionRulesSupported(): boolean {
  return tabScopedRules
}

/** Run session-rule read-modify-write steps one at a time, so two of them never write from the same stale read. */
export function withSessionRules<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn)
  queue = run.catch(() => undefined)
  return run
}

/** Drop tab ids that fail `isOpen` from every rule that lists tabs; a rule left with none is removed. */
export function planSessionRulePrune(rules: Rule[], isOpen: (tabId: number) => boolean): { removeRuleIds: number[]; addRules: Rule[] } {
  const removeRuleIds: number[] = []
  const addRules: Rule[] = []
  for (const rule of rules) {
    const tabIds = rule.condition?.tabIds
    if (!tabIds?.length) continue
    // Negative ids (tabs.TAB_ID_NONE) are not tabs and never close.
    const keep = tabIds.filter(id => id < 0 || isOpen(id))
    if (keep.length === tabIds.length) continue
    removeRuleIds.push(rule.id)
    if (keep.length) addRules.push({ ...rule, condition: { ...rule.condition, tabIds: keep } })
  }
  return { removeRuleIds, addRules }
}

async function applyPrune(rules: Rule[], isOpen: (tabId: number) => boolean): Promise<void> {
  const plan = planSessionRulePrune(rules, isOpen)
  if (plan.removeRuleIds.length) await chrome.declarativeNetRequest.updateSessionRules(plan)
}

export function pruneClosedTab(tabId: number): Promise<void> {
  return withSessionRules(async () => applyPrune(await chrome.declarativeNetRequest.getSessionRules(), id => id !== tabId))
}

/**
 * A screenshot CORS rule no capture owns. At service-worker start nothing is
 * in flight (a capture dies with the worker that ran it), so the shared rule
 * and the per-tab rules of 2.1.18 and earlier are all abandoned, even on open
 * tabs. A per-tab rule is recognized by its whole shape, not its id alone: an
 * old `910_000 + tabId` CSP rule can land on the same number.
 */
export function isAbandonedScreenshotRule(rule: Rule): boolean {
  if (rule.id === SCREENSHOT_CORS_RULE_ID) return true
  const tabIds = rule.condition?.tabIds
  return tabIds?.length === 1
    && rule.id - tabIds[0] === SCREENSHOT_CORS_RULE_ID
    && rule.action?.type === "modifyHeaders"
    && (rule.action.responseHeaders ?? []).some(h => h.header.toLowerCase() === "access-control-allow-origin" && h.operation === "set")
}

/**
 * Service-worker start only (it removes the live screenshot rule). Runs first
 * in the queue, before any capture can add to it. Rules are read before tabs:
 * a rule in that read names a tab that existed then, so a missing tab really
 * closed.
 */
export function pruneSessionRulesForClosedTabs(): Promise<void> {
  return withSessionRules(async () => {
    const all = await chrome.declarativeNetRequest.getSessionRules()
    const abandoned = all.filter(isAbandonedScreenshotRule).map(rule => rule.id)
    const rules = all.filter(rule => !abandoned.includes(rule.id))
    const open = new Set((await chrome.tabs.query({})).map(tab => tab.id))
    const plan = planSessionRulePrune(rules, id => open.has(id))
    const removeRuleIds = [...abandoned, ...plan.removeRuleIds]
    if (removeRuleIds.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: plan.addRules })
  })
}

/** Best effort in every runtime: Electron's shim throws for declarativeNetRequest, and none of this may break startup. */
export function registerSessionRuleCleanup(): void {
  try {
    chrome.tabs?.onRemoved?.addListener((tabId) => {
      void pruneClosedTab(tabId).catch(() => undefined)
    })
    void pruneSessionRulesForClosedTabs().catch(() => undefined)
  } catch {}
}
