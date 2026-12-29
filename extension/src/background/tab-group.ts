import { getTabGroupTitle, getTabGroupColor, getCandidateTitles, normalizeColor, VALID_COLORS, type TabGroupColor } from "./brand-tab-group"

export let interceptorGroupId: number | null = null

export function hasTabGroupApi(): boolean {
  return !!chrome.tabGroups && typeof chrome.tabGroups.query === "function"
}

/**
 * True when a tab lives in a normal (groupable) window. Tab groups are
 * window-scoped and chrome.tabs.group rejects with "Tabs can only be moved to
 * and from normal windows" for popup/devtools/app windows. Grouping is a UX
 * nicety, not a hard requirement — so when we can't confirm a normal window
 * (lookup throws, or chrome.windows is unavailable in MV2/Electron) we assume
 * groupable and let the guarded chrome.tabs.group call be the final arbiter.
 */
async function isTabInNormalWindow(tabId: number): Promise<boolean> {
  if (!chrome.windows || typeof chrome.windows.get !== "function") return true
  try {
    const tab = await chrome.tabs.get(tabId)
    if (tab.windowId === undefined) return true
    const win = await chrome.windows.get(tab.windowId)
    return win.type === undefined || win.type === "normal"
  } catch {
    return true
  }
}

/**
 * Mint a new group holding `tabId` in the TAB'S OWN window. Without
 * `createProperties.windowId`, chrome.tabs.group puts the new group in the
 * "current" window (for a service worker: the last active window, per the
 * windows API docs) and moves the tab there — which yanks the first tab out of
 * a freshly created background window (collapsing it) and lands agent groups in
 * whichever window the user last touched.
 */
async function createGroupInTabWindow(tabId: number): Promise<number> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return chrome.tabs.group(
    tab?.windowId !== undefined
      ? { tabIds: tabId, createProperties: { windowId: tab.windowId } }
      : { tabIds: tabId }
  )
}

// --- Named per-agent groups ------------------------------------------------
// Registry of label -> live groupId, mirrored to chrome.storage.session
// ("namedTabGroups"). session lifetime matches tab-group-id lifetime exactly:
// both survive SW restarts and both die on browser restart, so the registry
// can never resurrect a stale-but-valid-looking id.

export const GROUP_LABEL_RE = /^[A-Za-z0-9_-]{1,32}$/
const SESSION_NAMED_GROUPS_KEY = "namedTabGroups"
const SESSION_RETAINED_TABS_KEY = "failedTransferTabs"

export const namedGroups = new Map<string, number>()
const transferringGroups = new Set<string>()
const transferringTabs = new Map<number, string>()

export function transferringTabOwner(tabId: number): string | undefined {
  return transferringTabs.get(tabId)
}
let namedGroupsHydrated = false

function sessionArea(): chrome.storage.StorageArea | undefined {
  const storage = chrome.storage as typeof chrome.storage & { session?: chrome.storage.StorageArea }
  return storage.session
}

export async function hydrateNamedGroups(): Promise<void> {
  if (namedGroupsHydrated) return
  namedGroupsHydrated = true
  try {
    const area = sessionArea()
    if (!area) return
    const stored = (await area.get([SESSION_NAMED_GROUPS_KEY, SESSION_RETAINED_TABS_KEY])) as Record<string, unknown>
    const raw = stored?.[SESSION_NAMED_GROUPS_KEY]
    if (raw && typeof raw === "object") {
      for (const [label, gid] of Object.entries(raw as Record<string, unknown>)) {
        if (GROUP_LABEL_RE.test(label) && typeof gid === "number") namedGroups.set(label, gid)
      }
    }
    const retained = stored?.[SESSION_RETAINED_TABS_KEY]
    if (retained && typeof retained === "object") {
      for (const [id, label] of Object.entries(retained)) {
        if (!/^[0-9]+$/.test(id) || typeof label !== "string" || !GROUP_LABEL_RE.test(label)) continue
        const tab = await chrome.tabs.get(Number(id)).catch(() => null)
        if (tab?.groupId === -1) transferringTabs.set(Number(id), label)
      }
    }
  } catch {}
}

async function persistNamedGroups(): Promise<void> {
  try {
    const area = sessionArea()
    if (!area) return
    await area.set({ [SESSION_NAMED_GROUPS_KEY]: Object.fromEntries(namedGroups), [SESSION_RETAINED_TABS_KEY]: Object.fromEntries(transferringTabs) })
  } catch {}
}

/** Tab-strip title for a named group, composed with the runtime brand title. */
export function groupTitleFor(label: string): string {
  return `${getTabGroupTitle()}-${label}`
}

/**
 * Deterministic color for a label: stable across restarts so an agent's group
 * keeps its color. Plain string hash into the closed Chrome color enum.
 */
// ponytail: label-hash can collide with the brand color; acceptable — groupColor overrides
export function colorForLabel(label: string): TabGroupColor {
  let h = 0
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) >>> 0
  return VALID_COLORS[h % VALID_COLORS.length]
}

async function purgeNamedGroupEntry(label: string): Promise<void> {
  namedGroups.delete(label)
  await persistNamedGroups()
  try {
    const area = sessionArea()
    if (area) await area.remove(`activeTabId:${label}`)
  } catch {}
}

/**
 * Resolve a named group's live id: registry id (validated) first, then exact-title
 * re-discovery over query({}) — NEVER query({title}) which is pattern-matching per
 * the tabGroups docs and would collide "…-ai1" with "…-ai134". Returns -1 when the
 * group does not exist (creation happens in addTabToNamedGroup — Chrome cannot
 * create an empty group).
 */
export async function ensureNamedGroup(label: string): Promise<number> {
  if (transferringGroups.has(label)) throw new Error(`group '${label}' transfer in progress; retry after it completes`)
  if (!hasTabGroupApi()) return -1
  await hydrateNamedGroups()
  const known = namedGroups.get(label)
  if (known !== undefined) {
    try {
      await chrome.tabGroups.get(known)
      return known
    } catch {
      await purgeNamedGroupEntry(label)
    }
  }
  const title = groupTitleFor(label)
  // A profile with zero windows makes chrome.tabGroups.query reject with
  // "No current window". No windows means no groups, so treat it as an empty
  // result instead of letting it escape tab_create before the create-a-window
  // branch runs (issue #162: `open` failed on a windowless profile).
  const groups = await chrome.tabGroups.query({}).catch(() => [])
  const match = groups.find((g) => g.title === title)
  if (match) {
    namedGroups.set(label, match.id)
    await persistNamedGroups()
    return match.id
  }
  return -1
}

/**
 * Re-register named groups the registry lost. A group moved to another window,
 * re-created by the browser's own restore, or restored after a restart comes
 * back under a new id, and tabGroups.onRemoved already dropped the old entry.
 * Exact match on the brand-composed `<brand>-<label>` title.
 */
// ponytail: current brand prefix only; a pre-rebrand title is re-adopted on the next brand change
export async function readoptNamedGroups(live?: chrome.tabGroups.TabGroup[]): Promise<void> {
  if (!hasTabGroupApi()) return
  await hydrateNamedGroups()
  const groups = live ?? await chrome.tabGroups.query({}).catch(() => []) // windowless profile → no groups (issue #162)
  const prefix = groupTitleFor("")
  for (const g of groups) {
    if (typeof g.title !== "string" || !g.title.startsWith(prefix)) continue
    const label = g.title.slice(prefix.length)
    if (GROUP_LABEL_RE.test(label) && !transferringGroups.has(label) && labelForGroupId(g.id) === null && g.id !== interceptorGroupId) {
      await ensureNamedGroup(label)
    }
  }
}

export function addTabToNamedGroup(
  tabId: number,
  label: string,
  colorOverride?: unknown
): Promise<number> {
  return serializeGroupAdd(label, () => addTabToNamedGroupSerialized(tabId, label, colorOverride))
}

async function addTabToNamedGroupSerialized(
  tabId: number,
  label: string,
  colorOverride?: unknown
): Promise<number> {
  if (!hasTabGroupApi() || typeof chrome.tabs.group !== "function") return -1
  // Skip grouping for non-normal windows rather than let chrome.tabs.group
  // throw out of tab_create. The tab is still fully functional ungrouped.
  if (!(await isTabInNormalWindow(tabId))) return -1
  let groupId = await ensureNamedGroup(label)
  try {
    if (groupId === -1) {
      groupId = await createGroupInTabWindow(tabId)
      const color = typeof colorOverride === "string" && (VALID_COLORS as readonly string[]).includes(colorOverride)
        ? normalizeColor(colorOverride)
        : colorForLabel(label)
      await chrome.tabGroups.update(groupId, {
        title: groupTitleFor(label),
        color: color as `${chrome.tabGroups.Color}`,
      })
      namedGroups.set(label, groupId)
      await persistNamedGroups()
    } else {
      await chrome.tabs.group({ tabIds: tabId, groupId })
    }
  } catch (err) {
    console.warn(`addTabToNamedGroup: skipping group '${label}' (tab=${tabId}):`, err)
    return -1
  }
  return groupId
}

/**
 * Moves a named group and its tabs into `windowId`. A group lives in one
 * window, so adding a tab from another window to it pulls that tab back to the
 * group's window. No-op when the group does not exist or is already there.
 */
export async function moveNamedGroupToWindow(label: string, windowId: number): Promise<void> {
  if (!hasTabGroupApi() || ![chrome.tabs.ungroup, chrome.tabs.move, chrome.tabs.group].every(fn => typeof fn === "function")) return
  await serializeGroupAdd(label, async () => {
    const groupId = await ensureNamedGroup(label)
    if (groupId === -1) return -1
    let ids: number[] = []
    let replacement = groupId
    let group: chrome.tabGroups.TabGroup | undefined
    try {
      group = await chrome.tabGroups.get(groupId)
      if (group.windowId === windowId) return groupId
      const destination = await chrome.windows.get(windowId)
      if (destination.type !== "normal") throw new Error("the destination must be a normal window")
      ids = (await chrome.tabs.query({ groupId })).sort((a, b) => a.index - b.index)
        .map(tab => tab.id).filter((id): id is number => typeof id === "number")
      if (ids.length === 0) return groupId
      // Native group moves leave Chromium state that can crash on close (#336).
      // Drop the old id before ungrouping so onRemoved cannot purge its auto-target.
      transferringGroups.add(label)
      for (const id of ids) transferringTabs.set(id, label)
      namedGroups.delete(label)
      await chrome.tabs.ungroup(ids as [number, ...number[]])
      await chrome.tabs.move(ids, { windowId, index: -1 })
      replacement = await chrome.tabs.group({ tabIds: ids as [number, ...number[]], createProperties: { windowId } })
      namedGroups.set(label, replacement)
      await chrome.tabGroups.update(replacement, { title: group.title, color: group.color, collapsed: group.collapsed })
      await persistNamedGroups()
      return replacement
    } catch (err) {
      const recovered: string[] = []
      if (await chrome.tabGroups.get(replacement).catch(() => null)) {
        namedGroups.set(label, replacement)
        if (group) await chrome.tabGroups.update(replacement, { title: group.title, color: group.color, collapsed: group.collapsed }).catch(() => {})
      }
      else if (group && ids.length) {
        const survivors = (await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)))).filter((tab): tab is chrome.tabs.Tab => !!tab)
        const host = survivors.some(tab => tab.windowId === windowId) ? windowId : group.windowId
        try {
          const members = survivors.map(tab => tab.id!)
          if (members.length) {
            const id = await chrome.tabs.group({ tabIds: members as [number, ...number[]], createProperties: { windowId: host } })
            namedGroups.set(label, id)
            await chrome.tabGroups.update(id, { title: group.title, color: group.color, collapsed: group.collapsed })
            recovered.push(`${label}:window ${host}`)
          }
        } catch (recoveryError) { recovered.push(`regroup failed: ${String(recoveryError)}`) }
      }
      await persistNamedGroups()
      const placement = await Promise.all(ids.map(async id => {
        const tab = await chrome.tabs.get(id).catch(() => null)
        return tab ? `${id}:window ${tab.windowId}, group ${tab.groupId}` : `${id}:unavailable`
      }))
      throw new Error(`group '${label}' transfer to window ${windowId} failed: ${String(err)}; no tabs were closed; ${recovered.join("; ")}; ${placement.length ? placement.join(", ") : "read window list for current placement"}`)
    } finally {
      transferringGroups.delete(label)
      for (const id of ids) {
        const tab = await chrome.tabs.get(id).catch(() => null)
        // Failed regrouping must not release surviving tabs to another session.
        if (!tab || tab.groupId === namedGroups.get(label)) transferringTabs.delete(id)
      }
      await persistNamedGroups()
    }
  })
}

export async function isTabInNamedGroup(tabId: number, label: string): Promise<boolean> {
  if (!hasTabGroupApi()) return true
  const groupId = await ensureNamedGroup(label)
  if (groupId === -1) return false
  const tab = await chrome.tabs.get(tabId)
  return tab.groupId === groupId
}

/** Membership in the default brand group OR any registered named group. */
export async function isTabInAnyManagedGroup(tabId: number): Promise<boolean> {
  if (!hasTabGroupApi()) return true
  const tab = await chrome.tabs.get(tabId)
  if (interceptorGroupId === null) await ensureInterceptorGroup()
  if (interceptorGroupId !== null && tab.groupId === interceptorGroupId) return true
  await hydrateNamedGroups()
  for (const gid of namedGroups.values()) {
    if (tab.groupId === gid) return true
  }
  return false
}

/** True when at least one managed group (default or named) is known to exist. */
export function anyManagedGroupKnown(): boolean {
  return interceptorGroupId !== null || namedGroups.size > 0 || transferringGroups.size > 0 || transferringTabs.size > 0
}

/**
 * Where managed groups live right now. `hosting` maps windowId → number of
 * managed groups in that window (the default brand group, registered named
 * groups, or any `<brand>-<label>` titled group — the same heuristic group_list
 * uses). `own` is the window of the caller's target group (named `label`, else
 * the default group) when it already exists. Never throws; empty without the
 * group API. Used by tab_create to keep agent tabs in the window that already
 * holds Interceptor groups instead of following the user's focus.
 */
export async function managedGroupWindows(label?: string): Promise<{ own?: number; hosting: Map<number, number> }> {
  const hosting = new Map<number, number>()
  let own: number | undefined
  if (!hasTabGroupApi()) return { hosting }
  try {
    await hydrateNamedGroups()
    const candidates = await getCandidateTitles()
    const prefix = groupTitleFor("")
    const groups = await chrome.tabGroups.query({}).catch(() => [])
    for (const g of groups) {
      const title = typeof g.title === "string" ? g.title : ""
      const isDefault = g.id === interceptorGroupId || candidates.includes(title)
      const isNamed = labelForGroupId(g.id) !== null
        || (title.startsWith(prefix) && GROUP_LABEL_RE.test(title.slice(prefix.length)))
      if (!isDefault && !isNamed) continue
      hosting.set(g.windowId, (hosting.get(g.windowId) ?? 0) + 1)
      const isOwn = label
        ? namedGroups.get(label) === g.id || title === groupTitleFor(label)
        : isDefault
      if (isOwn && own === undefined) own = g.windowId
    }
  } catch {
    // grouping is a UX nicety — placement falls back to the plain window pick
  }
  return { own, hosting }
}

/**
 * Retitle every named group to `${newBrandTitle}-${label}` after a brand change.
 * Ids never change, so a brand retitle cannot orphan a named group.
 */
export async function retitleNamedGroupsForBrand(): Promise<void> {
  if (!hasTabGroupApi()) return
  await hydrateNamedGroups()
  for (const [label, gid] of namedGroups) {
    try {
      await chrome.tabGroups.update(gid, { title: groupTitleFor(label) })
    } catch {
      // group vanished — onRemoved listener purges it; never break the brand change.
    }
  }
}

/** Reverse lookup: the label owning a live groupId, or null (default/unmanaged). */
export function labelForGroupId(groupId: number): string | null {
  for (const [label, gid] of namedGroups) {
    if (gid === groupId) return label
  }
  return null
}

export async function ensureInterceptorGroup(): Promise<number> {
  if (!hasTabGroupApi()) return -1
  if (interceptorGroupId !== null) {
    try {
      await chrome.tabGroups.get(interceptorGroupId)
      return interceptorGroupId
    } catch {
      interceptorGroupId = null
    }
  }
  // Re-discover by the CANDIDATE TITLE SET (resolved brand + previous + default "interceptor"),
  // not a single hardcoded title, so a group created under the default or a prior brand is re-adopted
  // rather than orphaned after a retitle + SW restart.
  const candidates = await getCandidateTitles()
  const groups = await chrome.tabGroups.query({}).catch(() => [])
  const match = groups.find((g) => typeof g.title === "string" && candidates.includes(g.title))
  if (match) {
    interceptorGroupId = match.id
    return interceptorGroupId
  }
  return -1
}

// Group creation is check-then-act (miss the registry -> chrome.tabs.group mints a
// NEW group): N concurrent adds for the same group each miss and create N duplicate
// groups (found by stress testing — 9 parallel opens over 3 labels produced
// 9 groups). Serialize adds per group key ("" = the default group); the first
// creates, the rest join it via the registry.
const groupAddChains = new Map<string, Promise<number>>()

export function serializeGroupAdd(key: string, op: () => Promise<number>): Promise<number> {
  const prev = groupAddChains.get(key) ?? Promise.resolve(-1)
  const next = prev.then(op, op)
  groupAddChains.set(key, next)
  void next.finally(() => {
    if (groupAddChains.get(key) === next) groupAddChains.delete(key)
  }).catch(() => {})
  return next
}

export function addTabToInterceptorGroup(tabId: number): Promise<number> {
  return serializeGroupAdd("", () => addTabToInterceptorGroupSerialized(tabId))
}

async function addTabToInterceptorGroupSerialized(tabId: number): Promise<number> {
  let groupId = await ensureInterceptorGroup()
  if (groupId === -1 && (!hasTabGroupApi() || typeof chrome.tabs.group !== "function")) return -1
  // Skip grouping for non-normal windows rather than let chrome.tabs.group
  // throw out of tab_create. The tab is still fully functional ungrouped.
  if (!(await isTabInNormalWindow(tabId))) return -1
  try {
    if (groupId === -1) {
      groupId = await createGroupInTabWindow(tabId)
      await chrome.tabGroups.update(groupId, {
        title: getTabGroupTitle(),
        color: getTabGroupColor() as `${chrome.tabGroups.Color}`,
      })
      interceptorGroupId = groupId
    } else {
      await chrome.tabs.group({ tabIds: tabId, groupId })
    }
  } catch (err) {
    // Cross-window group mismatch or transient failure — grouping is a UX
    // nicety, so keep tab_create successful and skip the group.
    console.warn(`addTabToInterceptorGroup: skipping group (tab=${tabId}):`, err)
    return -1
  }
  return groupId
}

/**
 * Ungroup the tabs of every managed group that closing `tabIds` would empty.
 * Chrome saves every tab group, and a group whose last tabs are closed with
 * chrome.tabs.remove (or with their window) is kept as a CLOSED saved group: a
 * chip on the bookmarks bar and a row in the Tab groups menu, synced to every
 * profile on the account, and out of reach of chrome.tabGroups for good. One
 * piled up per agent session (issue #301). A group emptied by ungrouping is
 * deleted instead, so every close path calls this right before it closes.
 *
 * A group that keeps a tab is left alone, and so is a group Interceptor does not
 * manage. Best effort: a failure here must not stop the close.
 */
export async function ungroupBeforeClose(tabIds: number[]): Promise<void> {
  if (tabIds.length === 0 || !hasTabGroupApi() || typeof chrome.tabs.ungroup !== "function") return
  try {
    await ensureInterceptorGroup()
    // A group moved to another window or restored by the browser comes back
    // under a new id; without this its registry entry is gone and it is missed.
    await readoptNamedGroups()
    const managed = new Set(namedGroups.values())
    if (interceptorGroupId !== null) managed.add(interceptorGroupId)
    const closing = new Set(tabIds)
    const emptied: number[] = []
    const groups = await Promise.all([...managed].map((groupId) => chrome.tabs.query({ groupId })))
    for (const group of groups) {
      const members = group.map((t) => t.id).filter((id): id is number => typeof id === "number")
      if (members.length > 0 && members.every((id) => closing.has(id))) emptied.push(...members)
    }
    if (emptied.length > 0) await chrome.tabs.ungroup(emptied as [number, ...number[]])
  } catch (err) {
    console.warn("ungroupBeforeClose: the closed group may stay behind as a saved group:", err)
  }
}

// ── Never take a profile's last window ──────────────────────────────────────
// When a profile's last window closes, Chrome unloads the profile: its
// extensions stop, so the context drops from the daemon until a person opens
// that profile again (`interceptor contexts open <id>`). Seen in a throwaway
// Chrome: the profile's keep-alive list emptied and the extension's socket
// closed 6 ms after chrome.tabs.remove took its last tab, with another profile
// still open and also when it was the last profile in use. On Windows and
// Linux the last window of the last profile quits the browser. So a close that
// would leave the profile no tab in a normal window first opens a blank one.

export type ProfileTab = { id: number; windowId: number; normal: boolean; incognito: boolean }
export type SurvivorPlan = { kind: "none" } | { kind: "tab"; windowId: number } | { kind: "window" }

/** Shown with a close that left a blank tab behind. */
export const KEPT_WINDOW_NOTE = "these were the profile's last tabs, so a blank tab keeps its window open and the context connected"

/**
 * What keeps the profile open when the `closing` tabs go. Only a regular
 * (not incognito) tab in a normal window counts as left: groups and agent tabs
 * live there, and a popup or app window is no place to work. The blank tab
 * goes in the window of a closing normal tab, so that window is the one that
 * stays; with none (only popup tabs close) a new window is opened, unless
 * another window still holds the profile.
 */
export function planProfileSurvivor(tabs: ProfileTab[], closing: ReadonlySet<number>, leaving: ReadonlySet<number> = new Set()): SurvivorPlan {
  const going = tabs.filter((t) => closing.has(t.id))
  if (going.length === 0) return { kind: "none" } // nothing to close exists; tabs.remove reports it
  // `leaving`: tabs another close is still removing. They may go any moment, so they do not count as staying.
  const staying = tabs.filter((t) => !closing.has(t.id) && !leaving.has(t.id) && !t.incognito)
  if (staying.some((t) => t.normal)) return { kind: "none" }
  const home = going.find((t) => t.normal && !t.incognito)
  if (home) return { kind: "tab", windowId: home.windowId }
  return staying.length > 0 ? { kind: "none" } : { kind: "window" }
}

/** planProfileSurvivor over the profile's live tabs. MV2/Electron (no windows API) owns its one window: never. */
export async function profileSurvivorPlan(tabIds: number[]): Promise<SurvivorPlan> {
  if (!chrome.windows || typeof chrome.windows.getAll !== "function") return { kind: "none" }
  const [all, normal] = await Promise.all([chrome.tabs.query({}), chrome.tabs.query({ windowType: "normal" })])
  const normalIds = new Set(normal.map((t) => t.id))
  const tabs = all
    .filter((t): t is chrome.tabs.Tab & { id: number } => typeof t.id === "number" && typeof t.windowId === "number")
    .map((t) => ({ id: t.id, windowId: t.windowId, normal: normalIds.has(t.id), incognito: t.incognito === true }))
  const leaving = tabs.filter((t) => removingTabs.has(t.id) || removingWindows.has(t.windowId)).map((t) => t.id)
  return planProfileSurvivor(tabs, new Set(tabIds), new Set(leaving))
}

/** A close's turn in the queue. `timedOut` turns true once it ran past its run limit and the queue moved on. */
export type CloseTurn = { readonly timedOut: boolean }

// Tabs and windows a close committed to removing whose removal has not settled,
// with how many closes hold each. Closes run one at a time, so this matters only
// once a close ran past its limit after it committed: those tabs and windows may
// still go, so no later close may count them as what keeps the profile open.
const removingTabs = new Map<number, number>()
const removingWindows = new Map<number, number>()

function hold(map: Map<number, number>, ids: number[]): void {
  for (const id of ids) map.set(id, (map.get(id) ?? 0) + 1)
}

function release(map: Map<number, number>, ids: number[]): void {
  for (const id of ids) {
    const left = (map.get(id) ?? 1) - 1
    if (left > 0) map.set(id, left)
    else map.delete(id)
  }
}

/** Whether a close is still removing `windowId`: it may go any moment, so it does not hold the profile. */
export function windowIsGoing(windowId: number): boolean {
  return removingWindows.has(windowId)
}

/** Throws when `turn` ran out: a close past its limit must change nothing more, since later closes have planned without it. */
function stillOurTurn(turn: CloseTurn | undefined): void {
  if (turn?.timedOut) throw new Error("this close ran past its time limit and stopped before changing anything more")
}

/**
 * A close's point of no return. Unless `turn` already ran out, the tabs and
 * windows in `going` count as gone for every other close from here until
 * `steps` settle, and `steps` (ungroup, then remove) run to the end even past
 * the turn's limit: stopping between the ungroup and the remove would leave the
 * tabs open outside their group, where `group close` can no longer find them.
 */
export async function commitRemoval<T>(turn: CloseTurn | undefined, going: { tabs?: number[]; windows?: number[] }, steps: () => Promise<T>): Promise<T> {
  stillOurTurn(turn)
  const tabs = going.tabs ?? []
  const windows = going.windows ?? []
  hold(removingTabs, tabs)
  hold(removingWindows, windows)
  try {
    return await steps()
  } finally {
    release(removingTabs, tabs)
    release(removingWindows, windows)
  }
}

export type CloseResult = { keptBlankTab?: number }

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** The unqueued close: blank tab first when needed, then ungroup and remove. Callers hold the close queue and pass its turn. */
export async function removeKeepingProfile(tabIds: number[], turn?: CloseTurn): Promise<CloseResult> {
  let plan: SurvivorPlan
  try {
    plan = await profileSurvivorPlan(tabIds)
  } catch (err) {
    throw new Error(`nothing was closed: the profile's tabs could not be read to check whether these are its last (${messageOf(err)}). Retry.`)
  }
  stillOurTurn(turn)
  let keptBlankTab: number | undefined
  if (plan.kind !== "none") {
    try {
      keptBlankTab = plan.kind === "tab"
        ? (await chrome.tabs.create({ windowId: plan.windowId, active: false })).id
        : (await chrome.windows.create({ focused: false }))?.tabs?.[0]?.id
    } catch (err) {
      throw new Error(`nothing was closed: these are the profile's last tabs, and the blank tab that keeps its window open could not be opened (${messageOf(err)})`)
    }
  }
  try {
    await commitRemoval(turn, { tabs: tabIds }, async () => {
      await ungroupBeforeClose(tabIds)
      await chrome.tabs.remove(tabIds)
    })
  } catch (err) {
    if (keptBlankTab === undefined) throw err
    throw new Error(`${messageOf(err)} (blank tab ${keptBlankTab} was opened first to keep the profile open)`)
  }
  return keptBlankTab === undefined ? {} : { keptBlankTab }
}

// One close at a time: two agents closing the profile's last two groups at once
// would each count the other's tabs as the ones that stay. A close waits at most
// CLOSE_QUEUE_WAIT_MS for its turn; past that it is refused and never runs, and
// the queue stays behind the close still running, so none can overtake it. A
// close holds the queue at most CLOSE_RUN_LIMIT_MS: a chrome.* call can hang for
// good in a long-lived MV3 worker (capabilities/windows.ts), and a hung close
// must not refuse every later one. Wait plus run stays inside the CLI's 15 s.
// A close past its limit is not cancelled, so it must not overlap the next: its
// turn is marked timed out and it stops before its next change (stillOurTurn),
// unless it already committed to removing (commitRemoval): then it finishes,
// and its tabs and windows count as going until it does.
export const CLOSE_QUEUE_WAIT_MS = 5_000
export const CLOSE_RUN_LIMIT_MS = 8_000
let closeQueue: Promise<unknown> = Promise.resolve()

export function serializeClose<T>(close: (turn: CloseTurn) => Promise<T>, waitMs = CLOSE_QUEUE_WAIT_MS, runMs = CLOSE_RUN_LIMIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  const turn = closeQueue.then(() => {
    clearTimeout(timer)
    if (expired) throw new Error("nothing was closed: an earlier close is still running")
    const state = { timedOut: false }
    return new Promise<T>((resolve, reject) => {
      const limit = setTimeout(() => {
        state.timedOut = true // before the queue moves on, so the next close never plans around a step this one could still take
        reject(new Error(`the close did not finish within ${runMs / 1000} s (the browser may be stuck); it may still complete, so list the tabs before retrying`))
      }, runMs)
      close(state).then(resolve, reject).finally(() => clearTimeout(limit))
    })
  })
  closeQueue = turn.catch(() => {})
  const refused = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new Error(`nothing was closed: an earlier close was still running after ${waitMs / 1000} s. Retry.`))
    }, waitMs)
  })
  return Promise.race([turn, refused])
}

/**
 * chrome.tabs.remove that deletes, rather than saves, a managed group it
 * empties, and never closes the profile's last window. Every agent close goes
 * through here (tab close, group close, the idle sweep, the reopen race).
 */
export function removeTabsAndEmptiedGroups(
  tabIds: number[],
  /** Runs once the tabs are gone, also when that is after the caller stopped waiting (the run limit). */
  afterRemoval?: (result: CloseResult) => void | Promise<void>,
  runMs = CLOSE_RUN_LIMIT_MS,
): Promise<CloseResult> {
  return serializeClose(async (turn) => {
    const result = await removeKeepingProfile(tabIds, turn)
    try {
      await afterRemoval?.(result)
    } catch (err) {
      console.warn("removeTabsAndEmptiedGroups: the step after the close failed:", err)
    }
    return result
  }, CLOSE_QUEUE_WAIT_MS, runMs)
}

/** How long a close nobody waits on (removeTabsLater) waits for its turn. */
export const CLOSE_LATER_WAIT_MS = 60_000

/**
 * A queued close that no caller waits on, for cleanup that must not be dropped
 * when the queue is busy past CLOSE_QUEUE_WAIT_MS (the reopen race). It still
 * runs in the queue: a close outside it could count tabs that another close is
 * about to remove as the ones that stay.
 */
export function removeTabsLater(tabIds: number[], waitMs = CLOSE_LATER_WAIT_MS): void {
  void serializeClose((turn) => removeKeepingProfile(tabIds, turn), waitMs)
    .catch((err) => console.warn(`removeTabsLater: tab(s) ${tabIds.join(",")} were not closed:`, err))
}

export async function isTabInInterceptorGroup(tabId: number): Promise<boolean> {
  if (!hasTabGroupApi()) return true
  const tab = await chrome.tabs.get(tabId)
  if (interceptorGroupId === null) await ensureInterceptorGroup()
  return interceptorGroupId !== null && tab.groupId === interceptorGroupId
}

export const SENSITIVE_ACTIONS = new Set([
  "evaluate", "cookies_get", "cookies_set", "cookies_delete",
  "storage_read", "storage_write", "storage_delete"
])

export async function verifyTabUrl(tabId: number, expectedUrl?: string): Promise<string | null> {
  if (!expectedUrl) return null
  const tab = await chrome.tabs.get(tabId)
  if (tab.url && tab.url !== expectedUrl) {
    return `tab URL changed since last state read — expected ${expectedUrl}, got ${tab.url}`
  }
  return null
}

export function registerTabGroupListeners(): void {
  if (!hasTabGroupApi()) return
  chrome.tabs.onRemoved.addListener(async (_removedTabId) => {
    if (transferringTabs.delete(_removedTabId)) await persistNamedGroups()
    if (interceptorGroupId === null) return
    try {
      const tabs = await chrome.tabs.query({ groupId: interceptorGroupId })
      if (tabs.length === 0) interceptorGroupId = null
    } catch {
      interceptorGroupId = null
    }
  })
  // A group closed in the tab strip (user-closed, or auto-closed at zero tabs)
  // must not leave a stale registry entry or per-group auto-target behind —
  // that is the "human closes a leftover group" guarantee (issue #124).
  if (chrome.tabGroups.onRemoved) {
    chrome.tabGroups.onRemoved.addListener(async (group) => {
      if (interceptorGroupId === group.id) interceptorGroupId = null
      await hydrateNamedGroups()
      const label = labelForGroupId(group.id)
      if (label !== null) await purgeNamedGroupEntry(label)
    })
  }
}
