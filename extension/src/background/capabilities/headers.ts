import { withSessionRules } from "../session-rules"

type ActionResult = { success: boolean; error?: string; data?: unknown; tabId?: number }
type HeaderRule = { operation: string; header: string; value?: string }

// Header rules live in dynamic rule ids 1..100: `headers clear` removes exactly those,
// in this version and in every earlier one. Rules for every site count up from 1.
// Rules for one host take 51..100 and never go lower, so the two kinds cannot land on one id.
const HEADER_RULE_IDS = 100
const SCOPED_FIRST_ID = 51
// One or more labels of letters, digits and hyphens, joined by single dots.
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
// resourceTypes must be explicit: when omitted, DNR excludes main_frame, so a
// header rule silently never applies to top-level navigations (Chrome + Safari
// both). List Safari's full supported set (also valid in Chrome).
const RESOURCE_TYPES = [
  "main_frame", "sub_frame", "stylesheet", "script", "image",
  "font", "xmlhttprequest", "ping", "media", "websocket", "other"
] as chrome.declarativeNetRequest.ResourceType[]

function requestHeaders(r: HeaderRule): chrome.declarativeNetRequest.ModifyHeaderInfo[] {
  return [{
    header: r.header,
    operation: r.operation === "remove"
      ? "remove" as chrome.declarativeNetRequest.HeaderOperation
      : "set" as chrome.declarativeNetRequest.HeaderOperation,
    value: r.value
  }]
}

/** One at a time: a host rule picks a free id from a listing, so two at once would pick the same one. */
export function handleHeaderActions(action: { type: string; [key: string]: unknown }, _tabId: number): Promise<ActionResult> {
  return withSessionRules(() => applyHeaderAction(action))
}

async function applyHeaderAction(action: { type: string; [key: string]: unknown }): Promise<ActionResult> {
  // A scoped rule is its own action type, so an extension from before it
  // answers "unknown action" instead of installing the rule for every site.
  if (action.type === "headers_modify_scoped") return setScopedRules(action.domain, action.rules)
  if (action.type !== "headers_modify") {
    return { success: false, error: `unknown header action: ${action.type}` }
  }
  const rules = action.rules as HeaderRule[] | undefined
  if (!rules || rules.length === 0) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: Array.from({ length: HEADER_RULE_IDS }, (_, i) => i + 1)
    })
    return { success: true, data: "all header rules cleared" }
  }
  // Only an action carrying 51 or more rules reaches the ids of host rules (no command sends more
  // than one). It must not delete them unseen.
  if (rules.length >= SCOPED_FIRST_ID) {
    let held: number
    try { held = (await chrome.declarativeNetRequest.getDynamicRules()).filter(r => r.id >= SCOPED_FIRST_ID && r.id <= rules.length && r.condition.requestDomains?.length).length }
    catch (err) { return { success: false, error: `could not check for header rules on single hosts before setting ${rules.length} rules; nothing was changed (${(err as Error).message})` } }
    if (held) return { success: false, error: `${held} header rules for single hosts would be replaced; nothing was changed (run 'interceptor headers clear' first)` }
  }
  // Every site, ids counted up from 1, each call replacing the ids it uses: as always.
  const dnrRules: chrome.declarativeNetRequest.Rule[] = rules.map((r, i) => ({
    id: i + 1,
    priority: 1,
    action: { type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType, requestHeaders: requestHeaders(r) },
    condition: { urlFilter: "*", resourceTypes: RESOURCE_TYPES }
  }))
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: dnrRules.map(r => r.id),
    addRules: dnrRules
  })
  return { success: true }
}

/**
 * Rules for one host and its subdomains. They take free ids from 100 down to
 * 51, so a rule for every site (ids from 1) and a rule for another host both
 * stay. Only a rule for the same host and header is replaced.
 * Anything that cannot be scoped is refused: it never becomes a rule for
 * every site, and it never clears anything.
 */
async function setScopedRules(rawDomain: unknown, rawRules: unknown): Promise<ActionResult> {
  const domain = typeof rawDomain === "string" ? rawDomain.trim().toLowerCase() : ""
  if (!HOST.test(domain)) {
    return { success: false, error: "a scoped header rule needs a host name, such as api.example.com" }
  }
  const rules = Array.isArray(rawRules) ? rawRules as HeaderRule[] : []
  if (rules.length === 0) {
    return { success: false, error: "a scoped header action needs a rule; nothing was changed ('interceptor headers clear' removes every header rule)" }
  }
  for (const r of rules) {
    if (typeof r?.header !== "string" || !r.header.trim()) return { success: false, error: "a header rule needs a header name; nothing was changed" }
    if (r.operation !== "remove" && typeof r.value !== "string") return { success: false, error: `a header rule that sets ${r.header} needs a value; nothing was changed` }
  }
  try {
    const existing = (await chrome.declarativeNetRequest.getDynamicRules()).filter(r => r.id >= 1 && r.id <= HEADER_RULE_IDS)
    const free = HEADER_RULE_IDS - SCOPED_FIRST_ID + 1
    const used = new Set(existing.map(r => r.id))
    const removeRuleIds: number[] = []
    const addRules: chrome.declarativeNetRequest.Rule[] = []
    for (const r of rules) {
      const header = r.header.trim().toLowerCase()
      const same = existing.find(e => e.condition.requestDomains?.length === 1 && e.condition.requestDomains[0] === domain
        && e.action.requestHeaders?.[0]?.header.toLowerCase() === header && !addRules.some(a => a.id === e.id))
      let id = same?.id
      for (let i = HEADER_RULE_IDS; id === undefined && i >= SCOPED_FIRST_ID; i--) if (!used.has(i)) id = i
      if (id === undefined) return { success: false, error: `${free} header rules for single hosts are already set; nothing was changed (run 'interceptor headers clear' first)` }
      used.add(id)
      if (same) removeRuleIds.push(id)
      addRules.push({
        id,
        // Above a rule for every site, so the rule that names the host decides there.
        priority: 2,
        action: { type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType, requestHeaders: requestHeaders({ ...r, header: r.header.trim() }) },
        condition: { requestDomains: [domain], resourceTypes: RESOURCE_TYPES }
      })
    }
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules })
  } catch (err) {
    // A browser that cannot scope a rule must not fall back to every site.
    return { success: false, error: `this browser could not scope a header rule to ${domain}; no rule was set (${(err as Error).message})` }
  }
  return { success: true, data: `header rule set for ${domain} and its subdomains` }
}
